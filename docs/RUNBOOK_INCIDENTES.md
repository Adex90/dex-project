# Runbook de incidentes

Qué hacer, paso a paso, cuando algo falla en producción. Cada paso usa un endpoint, una variable o un comando que existe en este repositorio; lo que todavía no existe se dice.

**Antes de empezar**

- Los comandos son para un solo servidor. En AWS, donde dice `sudo scripts/db-client.sh -- -c "..."`, usa el túnel del DBA: `./scripts/db-tunnel.sh --outputs dba-tunnel.json --psql -- -c "..."` ([DEPLOYMENT.md](../DEPLOYMENT.md) §4.1).
- `C="sudo docker compose --env-file deploy/compose.env"`. En AWS, la bitácora del backend está en CloudWatch: `/ecs/<proyecto>-<entorno>/backend`.
- Los endpoints del personal piden una sesión con segundo factor. Están descritos en [openapi.json](openapi.json).

**Reglas para todos los incidentes**

1. Abre un ticket con la hora, quién atiende y qué se observó. Ahí va cada comando que se corrió.
2. **Nunca corrijas un saldo a mano.** Los ledgers son inmutables y están encadenados: se corrige con un movimiento nuevo, por las rutas de operación.
3. **Nunca le digas a un cliente que hay una alerta, una retención o una revisión de prevención de lavado.** Tampoco lo escribas en un motivo, una nota o un correo que pueda leer. Lo que se sabe se le dice a cumplimiento.
4. Escribir en la base de datos como dueño del esquema o superusuario exige el ticket y un segundo aprobador.
5. No pongas CLABE, RFC, CURP ni nombres en el ticket. Usa los identificadores.

| Incidente | Sección |
|---|---|
| El oro o el dólar no cotizan, o el precio está mal | [1](#1-congelar-el-precio-del-oro) |
| STP no responde o no llegan notificaciones | [2](#2-stp-no-responde) |
| La reserva no cuadra | [3](#3-la-reserva-no-cuadra) |
| La cuenta o la llave de alguien del personal está comprometida | [4](#4-una-cuenta-o-llave-del-personal-comprometida) |
| Conciliación diaria | [5](#5-conciliación-diaria-de-spei-y-lingotes) |
| Un cliente dice que su depósito no llegó | [6](#6-un-depósito-que-no-aparece) |
| Un cliente perdió todos sus accesos | [7](#7-un-cliente-perdió-sus-accesos) |

---

## 1. Congelar el precio del oro

**Cuándo.** El precio publicado se ve mal, el relevo se equivoca o hay que dejar de cotizar ya.

**Si solo falta el precio, el sistema ya se detuvo.** La bitácora repite cada 10 minutos `ALERTA: sin precio fresco del oráculo`, y las cotizaciones responden 503 `ORO_NO_DISPONIBLE`. No hay que congelar nada: ve al paso 4.

1. **Congela.** Detiene todas las cotizaciones, también las que ya se dieron:
   ```bash
   sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
     "UPDATE ifpe.precios_oro SET operable = false WHERE metal = 'XAU'"
   ```
   Debe responder `UPDATE 1`. El dólar tiene su propio interruptor, `operable` en `ifpe.tasas_cambio`, y solo importa con los módulos prototipo encendidos.
2. **Comprueba.** `GET /api/v1/ifpe/oro/cotizacion`, con la sesión de un cliente de prueba, responde 503 `ORO_NO_DISPONIBLE`. El oro de los clientes sigue en custodia y sus saldos no cambian. El cobro de la comisión de custodia espera.
3. **Mide el alcance.** Las conversiones hechas con el precio dudoso:
   ```sql
   SELECT id, creado_en, sentido, precio FROM ifpe.conversiones_oro
    WHERE creado_en >= '<desde>' ORDER BY creado_en;
   ```
   Qué hacer con ellas lo deciden negocio y Legal: no hay una reversión automática.
4. **Encuentra la causa.** Lo que se observó y lo que se rechazó:
   ```sql
   SELECT * FROM ifpe.observaciones_oraculo ORDER BY recibido_en DESC LIMIT 20;
   SELECT fuente, precio_en, antiguedad_maxima_seg, operable FROM ifpe.precios_oro;
   ```
   En la bitácora: `la base de datos rechazó la observación del oráculo` trae su código (`ORACULO_VENCIDO`, `ORACULO_INCOHERENTE`, `ORACULO_SALTO`); `no se obtuvo una observación del oráculo` significa que el relevo no contesta.
5. **Reabre** cuando el precio sea correcto y fresco, con la aprobación de tesorería: la misma sentencia con `operable = true`. Repite el paso 2: ahora debe responder 200.

Un movimiento real de más de 10 % también se rechaza (`ORACULO_SALTO`) mientras el precio anterior siga vigente. No hace falta forzarlo: al vencer ese precio, la siguiente observación fresca se acepta.

---

## 2. STP no responde

**Señales.** Órdenes que no se liquidan; `registraOrden con resultado desconocido` en la bitácora; o clientes que reportan depósitos que no llegan.

**Lo que hace el sistema solo.** Una orden con resultado desconocido se consulta antes de reenviarse y **nunca se reembolsa por eso**. Si no hay respuesta definitiva, pasa a revisión manual. No la reenvíes por otra vía: podría pagarse dos veces.

1. **¿Es STP o somos nosotros?**
   ```bash
   curl -sS https://<host>/salud                              # {"base_de_datos":"ok","estado":"ok"}
   $C logs backend | grep 'participante liquidador SPEI'      # pasarela=stp operativa=true
   $C logs --since 1h backend | grep -E 'registraOrden|despacho SPEI|webhook SPEI rechazado'
   ```
   Con STP en la terminal, pregunta por su estado antes de tocar nada.
2. **Mira la cola.** Con la sesión de un operador o auditor, `GET /api/v1/spei/conciliacion`: `ordenes_en_transito`, `ordenes_en_revision`, `pendiente_de_envio` y `enviado_sin_confirmar`.
3. **Si no llegan notificaciones**, revisa por qué se rechazan:
   - 401 `FIRMA_INVALIDA`: la llave no es la misma en los dos lados (¿una rotación a medias?), o los relojes difieren más de `SPEI_TOLERANCIA_FIRMA_SEG` (300 s);
   - 403: la dirección de origen no está en la lista permitida.

   Las notificaciones son idempotentes: se pueden volver a mandar todas las del periodo sin riesgo de duplicar.
4. **Si el corte es largo.** No hay un interruptor para apagar solo los retiros. Dejar `STP_*` vacías y reiniciar hace que respondan 503 `SPEI_NO_DISPONIBLE` antes de escribir nada, pero también detiene la consulta de las órdenes en camino. Es una decisión de tesorería, no un paso normal.
5. **Al volver.** El despachador retoma solo. Revisa `GET /api/v1/spei/en-revision` y, por cada orden en revisión manual, compárala con el portal de STP:
   - STP la liquidó o la devolvió: que reenvíe su notificación de estado;
   - STP no la tiene: `POST /api/v1/operaciones/spei/enviados/{id}/reembolso`. El sistema le pregunta a STP en ese momento y solo reembolsa si no existe. **El motivo es interno, pero escríbelo neutro.**
6. **Cierra** con la [conciliación diaria](#5-conciliación-diaria-de-spei-y-lingotes) de cada día afectado.

---

## 3. La reserva no cuadra

**Señales.** `SC_RESERVA_100`, `SC_RESERVA_ORO_100`, `SC_LINGOTES_RESPALDO_100`, `SC_CORTE_INVALIDO` o `SC_CORTE_INCOMPLETO` en la bitácora; `reserva_100: false` en `GET /api/v1/reserva/estado`; o un cliente cuya prueba no verifica.

**Qué significa.** Un código `SC_*` en la bitácora quiere decir que la base de datos **detuvo** la operación: se revirtió completa y no se movió nada. Es un incidente de integridad, no una pérdida. Trátalo como grave hasta demostrar lo contrario.

1. **Detén los cambios manuales.** Nadie captura depósitos, retira lingotes ni corre sentencias hasta terminar. Congela el oro si el problema es del oro ([sección 1](#1-congelar-el-precio-del-oro)).
2. **Guarda la evidencia** antes de investigar: la bitácora del periodo y un respaldo.
   ```bash
   $C logs --since 24h backend > incidente-backend.log
   sudo scripts/db-client.sh --tool pg_dump -- -Fc > incidente.dump
   ```
   El respaldo tiene datos de clientes: cífralo y guárdalo como tal.
3. **Mide la diferencia.** Las dos filas siempre deben tener importes iguales:
   ```sql
   SELECT pasivo_clientes, activo_reserva FROM ifpe.estado_reserva;
   SELECT pasivo_clientes_mg, activo_reserva_mg FROM ifpe.estado_reserva_oro;
   ```
   Y por fideicomiso, `clientes_mg` nunca mayor que `lingotes_mg`: la consulta está en DEPLOYMENT.md §10.11, paso 7.
4. **Verifica las cadenas** (operador o auditor): `GET /api/v1/auditoria/ledger/ifpe` y `GET /api/v1/auditoria/ledger/oro`. Dicen si cada hash corresponde y dónde se rompe.
5. **Compara con lo publicado.** `GET /api/v1/reserva/cortes` y `GET /api/v1/reserva/cortes/{id}` dan los cortes anteriores: sirven para saber desde cuándo.
6. **Encuentra la sentencia.** La línea de la bitácora trae el error de la base de datos. Causas ya conocidas: un lingote dado de baja o capturado a mano, y un backend viejo después de una migración (DEPLOYMENT.md §6.4).
7. **Avisa** a tesorería, al DBA y a la dirección. Si la reserva publicada llegó a mostrar una diferencia, Legal decide si hay que comunicarlo y a quién.
8. **Corrige hacia adelante.** Un movimiento nuevo por las rutas de operación, o una migración revisada. **Nunca** desactives un trigger ni edites un ledger o un corte.
9. **Cierra** publicando un corte nuevo, `POST /api/v1/reserva/cortes`, y verificando una prueba desde la página de la reserva.

---

## 4. Una cuenta o llave del personal comprometida

**Cuándo.** Alguien del personal perdió su teléfono o su equipo, cayó en un engaño o ve actividad que no es suya.

1. **Cierra sus sesiones, ya.** Un operador:
   `POST /api/v1/operaciones/usuarios/{id}/revocar-sesiones`. Cierra también el canal en vivo.
2. **Quítale el rol.** Revocar las sesiones no impide volver a entrar. El DBA, con un segundo aprobador:
   ```bash
   sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
     "UPDATE kyc.credenciales SET rol = 'CLIENTE', tokens_validos_desde = now()
       WHERE cliente_id = '<id>' AND rol <> 'CLIENTE'"
   ```
   Debe responder `UPDATE 1`.
3. **Revoca sus llaves de acceso:**
   ```bash
   sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
     "UPDATE kyc.credenciales_webauthn SET revocada_en = now()
       WHERE cliente_id = '<id>' AND revocada_en IS NULL"
   ```
4. **Revisa qué hizo** desde la última vez que la cuenta era confiable:
   ```sql
   SELECT * FROM kyc.eventos_autenticacion WHERE cliente_id = '<id>' ORDER BY ocurrido_en DESC LIMIT 100;
   SELECT id, creada_en, dispositivo, revocada_en FROM kyc.sesiones WHERE cliente_id = '<id>' ORDER BY creada_en DESC;
   ```
   - **Operador:** dictámenes en `kyc.kyc_historial`, resoluciones en `ifpe.spei_resoluciones`, aclaraciones en `ifpe.aclaraciones_pasos` y, sobre todo, **depósitos capturados a mano**: una sola persona puede capturarlos y se vuelven saldo disponible. Compara cada uno con el estado de cuenta del custodio.
     ```sql
     SELECT id, monto, clave_rastreo, fecha_operacion, recibido_en
       FROM ifpe.spei_inbound WHERE registrado_por = '<id>' ORDER BY recibido_en DESC;
     ```
     Uno falso se revierte con `POST /api/v1/operaciones/spei/recibidos/{id}/correccion`.
   - **Cumplimiento:** sus acciones están en la bitácora PLD, `aml.bitacora`. `GET /api/v1/aml/bitacora/verificacion` comprueba que nadie la alteró. Revisa las solicitudes que decidió: `GET /api/v1/aml/solicitudes`.
5. **Si pudo ver secretos del servidor**, rótalos (DEPLOYMENT.md §8.2; en AWS, §8.3). Cambiar la llave del JWT cierra **todas** las sesiones, también las de los clientes:
   ```bash
   sudo scripts/generate-secrets.sh --env-file deploy/compose.env --rotate jwt
   $C up -d --force-recreate backend
   ```
6. **Devuelve el acceso** cuando la persona se identifique por otro medio. Se le aprovisiona como si fuera nueva (DEPLOYMENT.md §10.3), con un segundo factor nuevo.

---

## 5. Conciliación diaria de SPEI y lingotes

Todos los días hábiles, tesorería. Tarda unos minutos y es lo que detecta casi todo lo anterior.

**Pesos**

1. `GET /api/v1/spei/conciliacion`. `saldo_esperado_custodio` debe ser igual al saldo en el estado de cuenta del custodio. Es la reserva contable más lo que todavía no sale.
2. `incidentes_conciliacion` en 0. Si no, `SELECT * FROM ifpe.spei_incidentes ORDER BY registrado_en DESC`.
3. `ordenes_en_revision` en 0, o cada una con un ticket ([sección 2](#2-stp-no-responde), paso 5).
4. `GET /api/v1/spei/en-revision`: las notificaciones retenidas. Cada una se resuelve:
   - es otro pago distinto: se captura con `distinto_de` en `POST /api/v1/operaciones/depositos`, y otro operador lo aprueba;
   - es un duplicado: `POST /api/v1/operaciones/spei/en-revision/{id}/descarte`.
5. Compara las órdenes del día en el portal de STP con `ifpe.spei_outbound` y `ifpe.verificaciones_clabe`: cada una debe tener su pareja y ninguna debe estar dos veces.

**Oro**

6. Las dos consultas de DEPLOYMENT.md §10.11, paso 7: lo que se debe igual a la reserva, y cada fideicomiso con lingotes de sobra.
7. Compara los lingotes en `GET /api/v1/operaciones/oro/fideicomisos` con la relación de la fiduciaria: serie, refinador y peso. `SELECT ifpe.hash_inventario_lingotes()` resume el inventario en un solo valor.

**Una diferencia que no se explica el mismo día es un incidente:** ve a la [sección 3](#3-la-reserva-no-cuadra).

---

## 6. Un depósito que no aparece

1. **Pide al cliente** los datos de su banco: clave de rastreo, fecha, importe y banco emisor. Nunca le pidas contraseñas ni códigos.
2. **El cliente lo busca** con `POST /api/v1/wealth/spei/missing-deposits`. Todavía no hay una pantalla: es solo por API. La respuesta trae una referencia `DF-…`. **No abre un caso: nadie se entera si el cliente no avisa.**
3. **Búscalo tú** en la base de datos y en la bitácora:
   ```sql
   SELECT id, estado, monto, fecha_operacion, recibido_en FROM ifpe.spei_inbound WHERE clave_rastreo = '<clave>';
   ```
   ```bash
   $C logs --since 72h backend | grep 'DF-<referencia>'
   ```
4. **Según lo que encuentres:**

   | Qué hay | Qué hacer | Qué decirle al cliente |
   |---|---|---|
   | Está abonado | Nada | Su fecha y hora: está en su actividad |
   | `retenido=true`, o aparece en `GET /api/v1/spei/en-revision` | Resuélvelo ([sección 5](#5-conciliación-diaria-de-spei-y-lingotes), paso 4) | Que lo estamos localizando. **Nunca que está retenido** |
   | Se devolvió al emisor | Nada | Que su banco lo recibió de vuelta |
   | No existe aquí, pero está en el portal de STP | Pide a STP que reenvíe la notificación. Si no se puede, captúralo con los datos de STP en la consola de operaciones, pestaña "Pagos capturados"; se abona cuando otro operador lo aprueba | Que ya lo localizamos |
   | No existe en ningún lado | Nada | Que pida a su banco el comprobante (CEP) y revise la CLABE |

5. **Nunca captures un depósito solo con lo que dice el cliente.** Debe estar en el estado de cuenta del custodio o en el portal de STP. Quien lo aprueba también lo busca ahí: no basta con lo que escribió quien lo capturó.

Las aclaraciones que abre el cliente sobre un SPEI suyo están en `GET /api/v1/operaciones/spei/aclaraciones`.

---

## 7. Un cliente perdió sus accesos

**Lo que puede resolver solo**

| Perdió | Qué hace |
|---|---|
| La contraseña | «¿Olvidaste tu contraseña?». El enlace dura 30 minutos, sirve una vez y cierra todas sus sesiones |
| Una llave de acceso, y tiene códigos de recuperación u otro factor | Entra, confirma con lo que le queda y la quita en Seguridad |
| Se equivocó varias veces | Espera: el bloqueo termina solo a los 15 minutos |

**Si perdió todas sus llaves de acceso y no tiene códigos de recuperación**

> La recuperación con espera de 24 horas, en la que un operador la pide, otro la aprueba y el titular puede cancelarla, **no está en producción**: existe solo en un borrador sin fusionar (PR #123, migración `0040`). Hasta entonces el procedimiento es manual, y las 24 horas las cuida una persona.

1. **Identifica a la persona por otro medio**, con al menos dos pruebas independientes: una llamada al teléfono registrado y una videollamada con su identificación, por ejemplo. Un correo no basta: puede ser lo que está comprometido.
2. **Avisa al correo registrado** que se pidió la recuperación y espera 24 horas. Si alguien contesta que no fue, detente y trátalo como un intento de robo de la cuenta. La espera es una medida de prudencia del procedimiento, no una función del sistema.
3. **Un segundo aprobador** revisa las pruebas y firma en el ticket.
4. **El DBA revoca las llaves de acceso.** El cliente lo verá en su bitácora de seguridad:
   ```bash
   sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
     "UPDATE kyc.credenciales_webauthn SET revocada_en = now()
       WHERE cliente_id = '<id>' AND revocada_en IS NULL"
   ```
5. **El cliente entra con su contraseña** y registra una llave nueva: se le envía un código a su correo.
6. **Revisa sus movimientos** de los días siguientes: cuentas vinculadas, beneficiarios y retiros.

Quitar un segundo factor (TOTP) solo lo puede hacer el dueño del esquema: DEPLOYMENT.md §10.3, «Lost or replaced phone».

---

## Después de cada incidente

1. Cierra el ticket con la causa, la duración, lo que se movió y lo que no.
2. Si se usó la cuenta del superusuario, rótala: `sudo scripts/generate-secrets.sh --env-file deploy/compose.env --rotate superuser`.
3. Si este documento no alcanzó o se equivocó, corrígelo el mismo día.
