-- =============================================================================
--  Pruebas de la migración 0033 (la regla completa de la nota para el cliente
--  y la retención de ISR de los intereses del plazo fijo). Corren en una
--  transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0033_retencion_isr_nota_neutral.sql
--
--  Lo que la base de datos garantiza:
--  - la nota para el cliente (`ifpe.nota_neutral`) rechaza también lavado,
--    ilícito, terrorismo, sanciones, OFAC, la Lista de Personas Bloqueadas,
--    monitoreo y restricciones, en español y en inglés, con acentos y en
--    mayúsculas; las notas neutrales pasan; la nota de una aclaración y el
--    motivo de un rechazo KYC de un operador la cumplen; la restricción de la
--    nota quedó validada sobre las notas existentes;
--  - los tramos de la retención por año calendario, con la tasa de cada
--    ejercicio; un año sin tasa publicada detiene la liquidación y la
--    proyección usa la última publicada (marcada); la retención en aritmética
--    entera a 10^-8, nunca mayor que el interés;
--  - la liquidación de un mutuo con interés: su RETENCION_ISR con el cálculo
--    de la base de datos deja su renglón en `sofom.isr_retenido`; con otro
--    monto, antes de vencer, dos veces, sin retención o con un retorno bruto,
--    no se liquida; la bóveda recibe principal + interés - ISR, la reserva
--    sigue 1:1 y las sombras cuadran; sin interés no hay retención;
--  - la liquidez: la caja cubre también el ISR por enterar;
--  - el entero al SAT: con su movimiento ENTERO_ISR, un OPERADOR declarado,
--    una referencia válida y sin exceder lo retenido en su periodo; el
--    movimiento sin su renglón no se acepta;
--  - el pasivo no se cambia, no se borra ni se trunca; una retención no se
--    escribe directo; el cliente lee solo sus retenciones y su actividad trae
--    el ISR retenido de cada vencimiento; nadie de la aplicación ejecuta las
--    funciones de los triggers.
--  backend/tests/puente.rs y backend/tests/impuestos.rs cubren la API.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;
\ir comun/fixtures_0040.sql

CREATE FUNCTION pg_temp.debe_fallar(prueba TEXT, sentencias TEXT[], patron TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    s TEXT;
BEGIN
    BEGIN
        FOREACH s IN ARRAY sentencias LOOP
            EXECUTE s;
        END LOOP;
        SET CONSTRAINTS ALL IMMEDIATE;
    EXCEPTION WHEN OTHERS THEN
        SET CONSTRAINTS ALL DEFERRED;
        IF strpos(SQLERRM, patron) = 0 THEN
            RAISE EXCEPTION 'FALLO [%]: error inesperado "%" (se esperaba "%")', prueba, SQLERRM, patron;
        END IF;
        RAISE NOTICE 'OK  rechazado  %', prueba;
        RETURN;
    END;
    RAISE EXCEPTION 'FALLO [%]: se esperaba "%" pero las sentencias se aceptaron', prueba, patron;
END
$$;

CREATE FUNCTION pg_temp.debe_pasar(prueba TEXT, sentencias TEXT[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    s TEXT;
BEGIN
    FOREACH s IN ARRAY sentencias LOOP
        EXECUTE s;
    END LOOP;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RAISE NOTICE 'OK  aceptado   %', prueba;
END
$$;

CREATE FUNCTION pg_temp.exigir(prueba TEXT, condicion BOOLEAN) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF condicion IS NOT TRUE THEN
        RAISE EXCEPTION 'FALLO [%]', prueba;
    END IF;
    RAISE NOTICE 'OK  estado     %', prueba;
END
$$;

-- Lo que ve sc_cliente con `consulta` (un valor) a nombre de `cliente`.
CREATE FUNCTION pg_temp.leer(cliente TEXT, consulta TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
    v TEXT;
BEGIN
    PERFORM set_config('sc.cliente_actual', cliente, true);
    SET LOCAL ROLE sc_cliente;
    EXECUTE consulta INTO v;
    RESET ROLE;
    PERFORM set_config('sc.cliente_actual', '', true);
    RETURN v;
END
$$;

-- Un depósito SPEI (como sc_spei, backend/src/spei/inbound.rs) con su registro.
CREATE FUNCTION pg_temp.depositar(tx TEXT, inbound TEXT, cuenta TEXT, clabe TEXT, monto TEXT, rastreo TEXT)
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_spei',
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, monto, cuenta),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               monto),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, referencia_externa)
                  VALUES (%L, 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'AHORRO',
                          'spei:40012:20261101:' || %L, '40012:20261101:' || %L)$q$,
               tx, cuenta, monto, rastreo, rastreo),
        'RESET ROLE',
        format($q$INSERT INTO ifpe.spei_inbound (id, institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe,
                                                  cuenta_id, monto, nombre_ordenante, cuenta_ordenante, concepto, estado,
                                                  transaccion_id, origen, raw_payload)
                  VALUES (%L, '40012', %L, '2026-11-01', %L, %L, %s, 'Remitente Prueba', '012180009876543210', 'AHORRO',
                          'ABONADO', %L, 'WEBHOOK', '{}')$q$,
               inbound, rastreo, clabe, cuenta, monto, tx)]
$$;

-- Un mutuo (como sc_puente, backend/src/sofom/puente.rs): PLD de la salida,
-- TRASPASO_A_SOFOM, el contrato y su APORTACION_MUTUO; luego, como el dueño
-- del esquema, su fecha de inicio (`current_date` no avanza en la prueba).
CREATE FUNCTION pg_temp.invertir(contrato TEXT, cliente TEXT, cuenta_ifpe TEXT, cuenta_sofom TEXT, tx_ifpe TEXT,
                                 tx_sofom TEXT, principal TEXT, tasa TEXT, plazo INTEGER, inicio DATE) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_puente',
        format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'INVERSION_MUTUO', %s, %L, %L, '{}')$q$,
               cliente, principal, tx_ifpe, 'mutuo-' || contrato),
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, principal, cuenta_ifpe),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               principal),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, ref_movimiento_espejo)
                  VALUES (%L, 'TRASPASO_A_SOFOM', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'Mutuo', %L, %L)$q$,
               tx_ifpe, cuenta_ifpe, principal, 'mutuo-' || contrato, tx_sofom),
        format($q$UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado + %s WHERE id = %L$q$, principal, cuenta_sofom),
        format($q$UPDATE sofom.caja SET saldo = saldo + %s WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$, principal),
        format($q$INSERT INTO sofom.contratos_mutuo (id, cliente_id, cuenta_sofom_id, cuenta_ifpe_origen_id,
                                                      tx_aportacion_ifpe_id, principal, tasa_anual, plazo_dias,
                                                      fecha_inicio, hash_terminos)
                  VALUES (%L, %L, %L, %L, %L, %s, %s, %s, current_date, repeat('a', 64))$q$,
               contrato, cliente, cuenta_sofom, cuenta_ifpe, tx_ifpe, principal, tasa, plazo),
        format($q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                                    ref_movimiento_espejo)
                  VALUES (%L, 'APORTACION_MUTUO', %L, %L, 'f0000000-0000-0000-0000-00000000000f', %s, %L, %L)$q$,
               tx_sofom, cuenta_sofom, contrato, principal, 'mutuo-' || contrato, tx_ifpe),
        'RESET ROLE',
        'SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED',
        'ALTER TABLE sofom.contratos_mutuo DISABLE TRIGGER trg_mutuo_proteger',
        format($q$UPDATE sofom.contratos_mutuo SET fecha_inicio = %L WHERE id = %L$q$, inicio, contrato),
        'SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED',
        'ALTER TABLE sofom.contratos_mutuo ENABLE TRIGGER trg_mutuo_proteger']
$$;

-- La liquidación (como sc_puente, puente.rs): la bóveda recibe `devuelto`
-- (RETORNO_DE_SOFOM), el contrato vence con su interés, el principal se
-- libera, entra el interés bruto, sale la retención `isr` (si no es NULL) y
-- regresa `devuelto` a la IFPE; el contrato queda LIQUIDADO.
CREATE FUNCTION pg_temp.liquidar(contrato TEXT, cuenta_ifpe TEXT, cuenta_sofom TEXT, n TEXT, principal TEXT,
                                 interes TEXT, isr TEXT, devuelto TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_puente',
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, devuelto, cuenta_ifpe),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               devuelto),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, ref_movimiento_espejo)
                  VALUES (('9c000000-0000-0000-0000-0000000000' || %L)::uuid, 'RETORNO_DE_SOFOM', %L,
                          'e0000000-0000-0000-0000-00000000000e', %s, 'Liquidación de mutuo', %L,
                          ('9d000000-0000-0000-0000-0000000000' || %L)::uuid)$q$,
               n, cuenta_ifpe, devuelto, 'liq-' || n || ':ifpe', n),
        format($q$UPDATE sofom.contratos_mutuo SET estado = 'VENCIDO', interes_pagado = %s WHERE id = %L$q$,
               interes, contrato),
        format($q$UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado - %s, saldo_disponible = saldo_disponible + %s
                   WHERE id = %L$q$, principal, principal, cuenta_sofom),
        format($q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
                  VALUES ('VENCIMIENTO_MUTUO', %L, %L, %s, %L)$q$,
               cuenta_sofom, contrato, principal, 'liq-' || n || ':vencimiento')]
    || CASE WHEN interes::numeric > 0 THEN ARRAY[
        format($q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, interes, cuenta_sofom),
        format($q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia)
                  VALUES ('PAGO_INTERES_MUTUO', %L, %L, 'f0000000-0000-0000-0000-00000000000f', %s, %L)$q$,
               cuenta_sofom, contrato, interes, 'liq-' || n || ':interes')] ELSE '{}'::text[] END
    || CASE WHEN isr IS NOT NULL THEN ARRAY[
        format($q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, isr, cuenta_sofom),
        format($q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
                  VALUES ('RETENCION_ISR', %L, %L, %s, %L)$q$,
               cuenta_sofom, contrato, isr, 'liq-' || n || ':isr')] ELSE '{}'::text[] END
    || ARRAY[
        format($q$UPDATE sofom.caja SET saldo = saldo - %s WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$, devuelto),
        format($q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, devuelto, cuenta_sofom),
        format($q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                                    ref_movimiento_espejo)
                  VALUES (('9d000000-0000-0000-0000-0000000000' || %L)::uuid, 'RETORNO_A_IFPE', %L, %L,
                          'f0000000-0000-0000-0000-00000000000f', %s, %L, ('9c000000-0000-0000-0000-0000000000' || %L)::uuid)$q$,
               n, cuenta_sofom, contrato, devuelto, 'liq-' || n || ':retorno', n),
        format($q$UPDATE sofom.contratos_mutuo SET estado = 'LIQUIDADO' WHERE id = %L$q$, contrato),
        'RESET ROLE']
$$;

-- Capital propio de la SOFOM (como sc_sofom, backend/src/sofom/credito.rs).
CREATE FUNCTION pg_temp.capital(monto TEXT, clave TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_sofom',
        format($q$UPDATE sofom.caja SET saldo = saldo + %s WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$, monto),
        format($q$INSERT INTO sofom.transacciones (tipo, caja_id, monto, clave_idempotencia)
                  VALUES ('APORTACION_CAPITAL', 'f0000000-0000-0000-0000-00000000000f', %s, %L)$q$, monto, clave),
        'RESET ROLE']
$$;

-- Un entero al SAT (como sc_sofom, el operador declarado en sc.operador_id):
-- el movimiento ENTERO_ISR y su renglón del pasivo.
CREATE FUNCTION pg_temp.enterar(operador TEXT, tx TEXT, periodo TEXT, monto TEXT, renglon TEXT, referencia TEXT)
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.operador_id', %L, true)$q$, coalesce(operador, '')),
        'SET LOCAL ROLE sc_sofom',
        format($q$UPDATE sofom.caja SET saldo = saldo - %s WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$, monto),
        format($q$INSERT INTO sofom.transacciones (id, tipo, caja_id, monto, clave_idempotencia)
                  VALUES (%L, 'ENTERO_ISR', 'f0000000-0000-0000-0000-00000000000f', %s, %L)$q$, tx, monto, 'entero-' || tx)]
    || CASE WHEN renglon IS NULL THEN '{}'::text[] ELSE ARRAY[
        format($q$INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, referencia_sat)
                  VALUES ('ENTERO', %L, %L, %s, %L)$q$, tx, periodo, renglon, referencia)] END
    || ARRAY['RESET ROLE', $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;

-- El periodo de lo retenido hoy (CDMX).
CREATE FUNCTION pg_temp.periodo() RETURNS TEXT
LANGUAGE sql AS $$ SELECT to_char(now() AT TIME ZONE 'America/Mexico_City', 'YYYY-MM') $$;

-- -----------------------------------------------------------------------------
-- Datos: el operador y una oficial de cumplimiento (personal); Ana y Beto
-- verificados, con sus bóvedas y cuentas SOFOM; la reserva y la caja.
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Operador', 'Sofom', 'operador@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0e000000-0000-0000-0000-0000000000e0', 'FISICA', 'Oficial', 'Cumplimiento', 'oficial@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana', 'Prueba', 'ana@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR'),
  ('0e000000-0000-0000-0000-0000000000e0', 'x', 'CUMPLIMIENTO'),
  ('a0000000-0000-0000-0000-00000000000a', 'x', 'CLIENTE'),
  ('b0000000-0000-0000-0000-00000000000b', 'x', 'CLIENTE');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020');
INSERT INTO sofom.caja (id, institucion, numero_cuenta) VALUES
  ('f0000000-0000-0000-0000-00000000000f', 'Banco Custodio SOFOM', 'SC-SOFOM-001');
INSERT INTO sofom.cuentas (id, cliente_id) VALUES
  ('2a000000-0000-0000-0000-00000000002a', 'a0000000-0000-0000-0000-00000000000a'),
  ('2b000000-0000-0000-0000-00000000002b', 'b0000000-0000-0000-0000-00000000000b');
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5e000000-0000-0000-0000-00000000000a', 'a0000000-0000-0000-0000-00000000000a', now() + interval '60 minutes', FALSE,
   'Chrome on macOS', '203.0.113.7');

SELECT pg_temp.debe_pasar('Ana deposita 400 000 y Beto 60 000 por SPEI (como sc_spei)',
  pg_temp.depositar('7d000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000001',
                    '1a000000-0000-0000-0000-00000000001a', '646180157000000017', '400000', 'ISR0001')
  || pg_temp.depositar('7d000000-0000-0000-0000-000000000002', 'd1000000-0000-0000-0000-000000000002',
                       '1b000000-0000-0000-0000-00000000001b', '646180157000000020', '60000', 'ISR0002'));

-- -----------------------------------------------------------------------------
-- 1. La nota para el cliente, completa (riesgo 56)
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la regla nueva rechaza cada término que solo la consola rechazaba, en español y en inglés', (
  SELECT bool_and(NOT ifpe.nota_neutral(n))
    FROM unnest(ARRAY[
      'Revisamos un posible lavado de dinero.', 'Possible money laundering.', 'LAVADO',
      'Detectamos una actividad ilícita.', 'ACTIVIDAD ILÍCITA', 'Operación ilicita.', 'An illicit transfer.',
      'Financiamiento al terrorismo.', 'Terrorist financing.', 'TERRORISMO',
      'Sujeto a sanciones.', 'Una sanción internacional.', 'SANCIÓN', 'SANCION', 'Sanctions screening.',
      'Coincidencia en OFAC.', 'ofac', 'Lista de Personas Bloqueadas.', 'Está en la LPB.', 'Blocked persons list.',
      'A blocked person.', 'personas   bloqueadas',
      'Tu cuenta está en monitoreo.', 'We monitored this transfer.', 'Ongoing monitoring.',
      'Tu cuenta tiene restricciones.', 'Cuenta restringida.', 'RESTRICCIÓN', 'A restricted account.']) AS n));

SELECT pg_temp.exigir('la regla anterior sigue igual (0025)', (
  SELECT bool_and(NOT ifpe.nota_neutral(n))
    FROM unnest(ARRAY['Alerta PLD.', 'Under compliance review.', 'Reportado a la UIF.', 'Cliente PEP.',
                      'Fondos congelados.', 'Frozen funds.', 'Medida preventiva.', 'Investigación abierta.',
                      'Riesgo alto.', 'High risk.', 'Fondos retenidos.', 'Operación inusual.', 'Sospechosa.']) AS n));

SELECT pg_temp.exigir('las notas neutrales pasan (sin falsos positivos por palabras parecidas)', (
  SELECT bool_and(ifpe.nota_neutral(n))
    FROM unnest(ARRAY[
      'The receiving bank confirmed the credit to your account. No further action is needed.',
      'We confirmed the details of this deposit with the sending bank; they match the transfer''s CEP receipt.',
      'El banco receptor confirmó el abono del 24 de noviembre.',
      'El emisor confirmó que envió 2 500; así llegó.',
      'Restauramos el abono a tu cuenta.', 'Your profile photo is clear now.', 'Lavanda y café.',
      'Professional offace.', 'Monitor de precios.', 'Sanchez confirmed it.', 'Clip bx 2 500.']) AS n));

SELECT pg_temp.exigir('la restricción de la nota existe de nuevo y quedó validada sobre lo existente', (
  SELECT convalidated FROM pg_constraint
   WHERE conrelid = 'ifpe.aclaraciones_spei'::regclass AND conname = 'ck_aclaracion_nota'));

SELECT pg_temp.debe_pasar('Ana abre una aclaración de su depósito (como sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.aclaraciones_spei (id, cliente_id, spei_inbound_id, motivo, descripcion, clave_idempotencia,
                                          sesion_id, ip, dispositivo)
     VALUES ('ac000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
             'd1000000-0000-0000-0000-000000000001', 'MONTO_INCORRECTO', 'Esperaba 401 000.', 'cli:a:aclaracion-1',
             '5e000000-0000-0000-0000-00000000000a', '203.0.113.7', 'Chrome on macOS')$q$,
  'RESET ROLE']);

CREATE FUNCTION pg_temp.cambiar(asignacion TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[$q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
                 'SET LOCAL ROLE sc_spei',
                 format($q$UPDATE ifpe.aclaraciones_spei SET %s WHERE id = 'ac000000-0000-0000-0000-000000000001'$q$,
                        asignacion),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;
SELECT pg_temp.debe_fallar('el operador no cierra una aclaración con una nota que nombra OFAC',
  pg_temp.cambiar($q$estado = 'RECHAZADA', nota_resolucion = 'No procede: coincidencia en la lista OFAC.'$q$),
  'SC_ACLARACION_NOTA');
SELECT pg_temp.debe_fallar('ni con una que nombra el monitoreo de la cuenta',
  pg_temp.cambiar($q$estado = 'RECHAZADA', nota_resolucion = 'Tu cuenta está en monitoreo; espera noticias.'$q$),
  'SC_ACLARACION_NOTA');
SELECT pg_temp.debe_fallar('ni el dueño del esquema la escribe directo (ck_aclaracion_nota)', ARRAY[
  'SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED',
  'ALTER TABLE ifpe.aclaraciones_spei DISABLE TRIGGER USER',
  $q$UPDATE ifpe.aclaraciones_spei SET nota_resolucion = 'Hay sanciones sobre el remitente.'
      WHERE id = 'ac000000-0000-0000-0000-000000000001'$q$],
  'ck_aclaracion_nota');
SELECT pg_temp.debe_pasar('con una nota neutral, sí',
  pg_temp.cambiar($q$estado = 'RESUELTA', nota_resolucion = 'El emisor confirmó que envió 400 000; así llegó.'$q$));

CREATE FUNCTION pg_temp.rechazar_kyc(motivo TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[$q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
                 'SET LOCAL ROLE sc_kyc_verificador',
                 format($q$UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = %L
                            WHERE cliente_id = 'c0000000-0000-0000-0000-00000000000c'$q$, motivo),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, nivel_riesgo_pld) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx', 'PENDIENTE', 'BAJO');
SELECT pg_temp.debe_fallar('un operador no rechaza un expediente nombrando la Lista de Personas Bloqueadas',
  pg_temp.rechazar_kyc('Apareces en la Lista de Personas Bloqueadas.'), 'SC_KYC_MOTIVO');
SELECT pg_temp.debe_fallar('ni en inglés, con «sanctions»',
  pg_temp.rechazar_kyc('Your file matched a sanctions list.'), 'SC_KYC_MOTIVO');
SELECT pg_temp.debe_pasar('con un motivo neutral, sí',
  pg_temp.rechazar_kyc('La foto de tu INE no es legible; envía una foto nítida.'));

-- -----------------------------------------------------------------------------
-- 2. Los tramos y la retención
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('un plazo dentro de 2026: un tramo con la tasa de la LIF 2026 (0.90%)',
  sofom.isr_tramos('2026-03-01', 28)
    = '[{"ejercicio": 2026, "dias": 28, "tasa": 0.9000, "publicada": true}]'::jsonb);
SELECT pg_temp.exigir('un plazo de diciembre de 2025 a marzo de 2026: 31 días al 0.50% y 60 al 0.90%',
  sofom.isr_tramos('2025-12-01', 91)
    = '[{"ejercicio": 2025, "dias": 31, "tasa": 0.5000, "publicada": true},
        {"ejercicio": 2026, "dias": 60, "tasa": 0.9000, "publicada": true}]'::jsonb);
SELECT pg_temp.debe_fallar('estricto: un año del plazo sin tasa publicada (2024) no se supone',
  ARRAY[$q$SELECT sofom.isr_tramos('2024-12-20', 28)$q$], 'SC_ISR_TASA_NO_PUBLICADA');
SELECT pg_temp.debe_fallar('ni uno futuro sin su tasa todavía (2099)',
  ARRAY[$q$SELECT sofom.isr_tramos('2099-12-20', 28)$q$], 'SC_ISR_TASA_NO_PUBLICADA');
SELECT pg_temp.exigir('la proyección usa la tasa publicada más cercana y lo marca',
  sofom.isr_tramos('2024-12-20', 28, false)
    = '[{"ejercicio": 2024, "dias": 12, "tasa": 0.5000, "publicada": false},
        {"ejercicio": 2025, "dias": 16, "tasa": 0.5000, "publicada": true}]'::jsonb
  AND sofom.isr_tramos('2099-12-20', 28, false)
    = '[{"ejercicio": 2099, "dias": 12, "tasa": 0.9000, "publicada": false},
        {"ejercicio": 2100, "dias": 16, "tasa": 0.9000, "publicada": false}]'::jsonb);
SELECT pg_temp.debe_fallar('un plazo de cero días no tiene tramos',
  ARRAY[$q$SELECT sofom.isr_tramos('2026-03-01', 0)$q$], 'SC_ISR_PLAZO_INVALIDO');
SELECT pg_temp.exigir('100 000 × 0.90% × 28 / 365 = 69.04109589; con dos tasas, 95.20547945; nunca más que el interés',
  sofom.isr_retencion(100000, sofom.isr_tramos('2026-03-01', 28), 350) = 69.04109589
  AND sofom.isr_retencion(50000, sofom.isr_tramos('2025-12-01', 91), 758.33) = 95.20547945
  AND sofom.isr_retencion(100000, sofom.isr_tramos('2026-03-01', 28), 7.78) = 7.78
  AND sofom.isr_retencion(100000, sofom.isr_tramos('2026-03-01', 28), 0) = 0
  -- a 10^-8, la mitad hacia arriba: 0.01 × 0.90% × 1 / 365 = 0.000000246... -> 0.00000025
  AND sofom.isr_retencion(0.01, sofom.isr_tramos('2026-03-01', 1), 1) = 0.00000025
  AND sofom.isr_retencion(0.00000001, sofom.isr_tramos('2026-03-01', 1), 1) = 0);

-- -----------------------------------------------------------------------------
-- 3. Los contratos: Ana 100 000 a 28 días al 4.5% (dentro de 2026), 100 000 a
--    28 días al 0.1% (interés menor que el ISR) y 100 000 que empezó en 2024
--    (sin tasa); Beto 50 000 a 91 días al 6% (2025-2026)
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('cuatro mutuos (como sc_puente) con su fecha de inicio',
  pg_temp.invertir('3a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
                   '1a000000-0000-0000-0000-00000000001a', '2a000000-0000-0000-0000-00000000002a',
                   '9c000000-0000-0000-0000-000000000101', '9d000000-0000-0000-0000-000000000101',
                   '100000', '0.045', 28, '2026-03-01')
  || pg_temp.invertir('3a000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a',
                      '1a000000-0000-0000-0000-00000000001a', '2a000000-0000-0000-0000-00000000002a',
                      '9c000000-0000-0000-0000-000000000102', '9d000000-0000-0000-0000-000000000102',
                      '100000', '0.001', 28, '2026-03-01')
  || pg_temp.invertir('3a000000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-00000000000a',
                      '1a000000-0000-0000-0000-00000000001a', '2a000000-0000-0000-0000-00000000002a',
                      '9c000000-0000-0000-0000-000000000103', '9d000000-0000-0000-0000-000000000103',
                      '100000', '0.045', 28, '2024-12-20')
  || pg_temp.invertir('3b000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-00000000000b',
                      '1b000000-0000-0000-0000-00000000001b', '2b000000-0000-0000-0000-00000000002b',
                      '9c000000-0000-0000-0000-000000000104', '9d000000-0000-0000-0000-000000000104',
                      '50000', '0.06', 91, '2025-12-01'));

-- 100 000 × 4.5% × 28 / 360 = 350.00 de interés; ISR 69.04109589; a la bóveda 100 280.95890411.
SELECT pg_temp.debe_fallar('la SOFOM sin capital para el interés bruto no liquida, aunque le alcance para el neto',
  pg_temp.capital('300', 'capital-0033-1')
  || pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                      '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.04109589',
                      '100280.95890411'),
  'SC_LIQUIDEZ_MUTUOS');
SELECT pg_temp.debe_pasar('la SOFOM pone 2 000 de capital propio (sc_sofom)', pg_temp.capital('2000', 'capital-0033-2'));

SELECT pg_temp.debe_fallar('sin la retención, el contrato no se liquida (devolverle el bruto)',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', NULL, '100350.00'),
  'SC_ISR_SIN_RETENCION');
SELECT pg_temp.debe_fallar('ni con una retención que no es la de la base de datos (un centavo menos)',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.03109589',
                   '100280.96890411'),
  'SC_ISR_RETENCION_INVALIDA');
SELECT pg_temp.debe_fallar('ni redondeada a centavos',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.04', '100280.96'),
  'SC_ISR_RETENCION_INVALIDA');
SELECT pg_temp.debe_fallar('ni reteniendo y devolviendo de menos a la bóveda (el ISR queda dos veces en la caja)',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.04109589',
                   '100211.91780822'),
  'SC_ISR_SIN_RETENCION');
SELECT pg_temp.debe_fallar('una retención antes de vencer no existe', ARRAY[
  'SET LOCAL ROLE sc_puente',
  $q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - 69.04109589 WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
     VALUES ('RETENCION_ISR', '2a000000-0000-0000-0000-00000000002a', '3a000000-0000-0000-0000-000000000001',
             69.04109589, 'isr-anticipada')$q$], 'SC_ISR_RETENCION_INVALIDA');
SELECT pg_temp.debe_fallar('ni dos retenciones del mismo contrato',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.04109589',
                   '100280.95890411')
  || ARRAY['SET LOCAL ROLE sc_puente',
           $q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
              VALUES ('RETENCION_ISR', '2a000000-0000-0000-0000-00000000002a', '3a000000-0000-0000-0000-000000000001',
                      69.04109589, 'isr-doble')$q$],
  'SC_ISR_RETENCION_INVALIDA');
SELECT pg_temp.debe_fallar('un año del plazo sin tasa publicada (2024): no se liquida',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000003', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '03', '100000', '350.00', '69.04109589',
                   '100280.95890411'),
  'SC_ISR_TASA_NO_PUBLICADA');
SELECT pg_temp.debe_fallar('ni tampoco sin retener',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000003', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '03', '100000', '350.00', NULL, '100350.00'),
  'SC_ISR_TASA_NO_PUBLICADA');
SELECT pg_temp.exigir('los intentos rechazados no dejaron retención, movimiento ni saldo', (
  SELECT count(*) = 0 FROM sofom.isr_retenido)
  AND (SELECT count(*) = 0 FROM sofom.transacciones WHERE tipo IN ('RETENCION_ISR', 'RETORNO_A_IFPE'))
  AND (SELECT estado = 'VIGENTE' FROM sofom.contratos_mutuo WHERE id = '3a000000-0000-0000-0000-000000000001'));

SELECT pg_temp.debe_pasar('se liquida con su retención: 100 280.95890411 vuelven a la bóveda (sc_puente)',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '01', '100000', '350.00', '69.04109589',
                   '100280.95890411'));
SELECT pg_temp.exigir('el pasivo tiene la retención: su movimiento, periodo, capital, bruto, neto y tramos', (
  SELECT r.tipo = 'RETENCION' AND r.monto = 69.04109589 AND r.periodo = pg_temp.periodo()
         AND r.cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND r.capital = 100000
         AND r.interes_bruto = 350 AND r.interes_neto = 280.95890411
         AND r.tramos = '[{"ejercicio": 2026, "dias": 28, "tasa": 0.9000, "publicada": true}]'::jsonb
         AND r.referencia_sat IS NULL AND r.operador_id IS NULL
         AND t.tipo = 'RETENCION_ISR' AND t.monto = r.monto AND t.creado_en = r.creado_en
    FROM sofom.isr_retenido r JOIN sofom.transacciones t ON t.id = r.transaccion_id
   WHERE r.contrato_id = '3a000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('la cuenta SOFOM de Ana: nada disponible, sus otros dos contratos bloqueados', (
  SELECT saldo_disponible = 0 AND saldo_bloqueado = 200000 FROM sofom.cuentas WHERE id = '2a000000-0000-0000-0000-00000000002a'));
SELECT pg_temp.exigir('el ISR se queda en la caja: 350 000 de aportaciones + 2 000 de capital - 100 280.95890411 devueltos', (
  SELECT saldo = 350000 + 2000 - 100280.95890411 FROM sofom.caja WHERE id = 'f0000000-0000-0000-0000-00000000000f'));
SELECT pg_temp.exigir('la reserva sigue 1:1 con lo que deben las bóvedas', (
  SELECT r.saldo = (SELECT sum(saldo_disponible + saldo_bloqueado + saldo_comprometido) FROM ifpe.cuentas
                     WHERE moneda = 'MXN')
    FROM ifpe.reserva_custodia r WHERE r.id = 'e0000000-0000-0000-0000-00000000000e')
  AND (SELECT saldo_disponible = 400000 - 300000 + 100280.95890411
         FROM ifpe.cuentas WHERE id = '1a000000-0000-0000-0000-00000000001a'));
SELECT pg_temp.exigir('la liquidez exige ahora el principal vigente (250 000) más el ISR por enterar', (
  sofom.requerido_liquidez() = 250000 + 69.04109589));

-- 100 000 × 0.1% × 28 / 360 = 7.78 de interés, menor que el ISR (69.04...): se retiene todo el interés.
SELECT pg_temp.debe_pasar('un interés menor que el ISR se retiene completo: vuelve solo el principal',
  pg_temp.liquidar('3a000000-0000-0000-0000-000000000002', '1a000000-0000-0000-0000-00000000001a',
                   '2a000000-0000-0000-0000-00000000002a', '02', '100000', '7.78', '7.78', '100000'));
SELECT pg_temp.exigir('su retención: todo el interés, neto cero', (
  SELECT monto = 7.78 AND interes_bruto = 7.78 AND interes_neto = 0
    FROM sofom.isr_retenido WHERE contrato_id = '3a000000-0000-0000-0000-000000000002'));

-- 50 000 × 6% × 91 / 360 = 758.33; ISR 95.20547945 (31 días de 2025 al 0.50%, 60 de 2026 al 0.90%).
SELECT pg_temp.debe_pasar('Beto: un plazo entre dos ejercicios, cada tramo con su tasa',
  pg_temp.liquidar('3b000000-0000-0000-0000-000000000001', '1b000000-0000-0000-0000-00000000001b',
                   '2b000000-0000-0000-0000-00000000002b', '04', '50000', '758.33', '95.20547945', '50663.12452055'));
SELECT pg_temp.exigir('su retención con sus dos tramos', (
  SELECT monto = 95.20547945 AND interes_neto = 663.12452055
         AND tramos = '[{"ejercicio": 2025, "dias": 31, "tasa": 0.5000, "publicada": true},
                        {"ejercicio": 2026, "dias": 60, "tasa": 0.9000, "publicada": true}]'::jsonb
    FROM sofom.isr_retenido WHERE contrato_id = '3b000000-0000-0000-0000-000000000001'));

-- Un contrato sin interés (tasa 0) no retiene ni necesita tasa: aun si empezó en 2024.
SELECT pg_temp.debe_pasar('Ana invierte 1 000 sin interés desde 2024',
  pg_temp.invertir('3a000000-0000-0000-0000-000000000004', 'a0000000-0000-0000-0000-00000000000a',
                   '1a000000-0000-0000-0000-00000000001a', '2a000000-0000-0000-0000-00000000002a',
                   '9c000000-0000-0000-0000-000000000105', '9d000000-0000-0000-0000-000000000105',
                   '1000', '0', 28, '2024-12-20'));
SELECT pg_temp.debe_pasar('sin interés se liquida sin retención', pg_temp.liquidar(
  '3a000000-0000-0000-0000-000000000004', '1a000000-0000-0000-0000-00000000001a', '2a000000-0000-0000-0000-00000000002a',
  '05', '1000', '0', NULL, '1000'));

-- -----------------------------------------------------------------------------
-- 4. El entero al SAT
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('por enterar en el periodo: 69.04109589 + 7.78 + 95.20547945 (tres retenciones)', (
  SELECT retenido = 172.02657534 AND enterado = 0 AND por_enterar = 172.02657534 AND retenciones = 3 AND enteros = 0
    FROM sofom.v_isr_por_enterar WHERE periodo = pg_temp.periodo()));

SELECT pg_temp.debe_fallar('sin operador declarado no se entera',
  pg_temp.enterar(NULL, 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(), '100', '100', '0012345678'),
  'SC_ISR_ENTERO_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('ni declarando a otro rol del personal (CUMPLIMIENTO)',
  pg_temp.enterar('0e000000-0000-0000-0000-0000000000e0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', '100', '0012345678'),
  'SC_ISR_ENTERO_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('ni a un cliente',
  pg_temp.enterar('a0000000-0000-0000-0000-00000000000a', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', '100', '0012345678'),
  'SC_ISR_ENTERO_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('no excede lo retenido en el periodo',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '172.02657535', '172.02657535', '0012345678'),
  'SC_ISR_ENTERO_EXCEDE');
SELECT pg_temp.debe_fallar('ni paga un periodo sin retenciones',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', '2026-01',
                  '10', '10', '0012345678'),
  'SC_ISR_ENTERO_EXCEDE');
SELECT pg_temp.debe_fallar('el movimiento ENTERO_ISR sin su renglón del pasivo no se acepta',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', NULL, NULL),
  'SC_ISR_ENTERO_SIN_REGISTRO');
SELECT pg_temp.debe_fallar('ni un renglón por otro monto que su movimiento',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', '90', '0012345678'),
  'SC_ISR_ENTERO_INCOHERENTE');
SELECT pg_temp.debe_fallar('la referencia del pago al SAT es un folio, no texto libre',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', '100', 'pagado ayer'),
  'ck_isr_forma');
SELECT pg_temp.debe_fallar('ni un renglón de entero que apunte a una retención',
  ARRAY[$q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
        'SET LOCAL ROLE sc_sofom',
        format($q$INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, referencia_sat)
                  VALUES ('ENTERO', %L, %L, 69.04109589, '0012345678')$q$,
               (SELECT transaccion_id FROM sofom.isr_retenido WHERE contrato_id = '3a000000-0000-0000-0000-000000000001'),
               pg_temp.periodo())],
  'SC_ISR_ENTERO_INCOHERENTE');

SELECT pg_temp.debe_pasar('el operador entera 100 al SAT (sc_sofom)',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000001', pg_temp.periodo(),
                  '100', '100', '0012345678'));
SELECT pg_temp.debe_pasar('y el resto, 72.02657534',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000002', pg_temp.periodo(),
                  '72.02657534', '72.02657534', 'LC-2026-0001'));
SELECT pg_temp.exigir('cada entero con su operador, su referencia y la hora de su movimiento', (
  SELECT count(*) = 2 AND bool_and(r.operador_id = '0f000000-0000-0000-0000-0000000000f0' AND r.creado_en = t.creado_en
                                   AND r.contrato_id IS NULL AND r.cliente_id IS NULL)
    FROM sofom.isr_retenido r JOIN sofom.transacciones t ON t.id = r.transaccion_id
   WHERE r.tipo = 'ENTERO'));
SELECT pg_temp.exigir('el periodo queda en cero, la liquidez ya no lo exige y la caja lo pagó', (
  SELECT por_enterar = 0 AND enterado = 172.02657534 AND enteros = 2
    FROM sofom.v_isr_por_enterar WHERE periodo = pg_temp.periodo())
  AND sofom.requerido_liquidez() = 100000
  AND (SELECT saldo = 350000 + 1000 + 2000 - 100280.95890411 - 100000 - 50663.12452055 - 1000 - 172.02657534
         FROM sofom.caja WHERE id = 'f0000000-0000-0000-0000-00000000000f'));
SELECT pg_temp.debe_fallar('ni un centavo más',
  pg_temp.enterar('0f000000-0000-0000-0000-0000000000f0', 'e7000000-0000-0000-0000-000000000003', pg_temp.periodo(),
                  '0.00000001', '0.00000001', '0012345679'),
  'SC_ISR_ENTERO_EXCEDE');

-- -----------------------------------------------------------------------------
-- 5. El pasivo es inmutable y la retención solo nace de su movimiento
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('el pasivo no se cambia', ARRAY[
  $q$UPDATE sofom.isr_retenido SET monto = 1 WHERE tipo = 'RETENCION'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('no se borra', ARRAY[$q$DELETE FROM sofom.isr_retenido$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('no se trunca', ARRAY[$q$TRUNCATE sofom.isr_retenido$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('una retención no se escribe directo, ni por el dueño del esquema', ARRAY[
  format($q$INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, contrato_id, cliente_id, capital,
                                            interes_bruto, interes_neto, tramos)
            VALUES ('RETENCION', %L, %L, 1, '3a000000-0000-0000-0000-000000000003',
                    'a0000000-0000-0000-0000-00000000000a', 100000, 350, 349, '[]')$q$,
         (SELECT id FROM sofom.transacciones WHERE tipo = 'VENCIMIENTO_MUTUO' LIMIT 1), pg_temp.periodo())],
  'SC_ISR_RETENCION_DIRECTA');
SELECT pg_temp.debe_fallar('el operador SOFOM no escribe el contrato de un renglón', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, contrato_id)
     VALUES ('RETENCION', gen_random_uuid(), '2026-12', 1, '3a000000-0000-0000-0000-000000000003')$q$],
  'permission denied');
SELECT pg_temp.debe_fallar('el puente no escribe el pasivo (lo escribe el trigger de su retención)', ARRAY[
  'SET LOCAL ROLE sc_puente',
  $q$INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, referencia_sat)
     VALUES ('ENTERO', gen_random_uuid(), '2026-12', 1, '0012345678')$q$],
  'permission denied');
SELECT pg_temp.exigir('privilegios: leen el puente, el operador SOFOM, el auditor y el cliente (RLS); nadie más', (
  SELECT array_agg(g ORDER BY g COLLATE "C") = ARRAY['sc_auditor:SELECT', 'sc_cliente:SELECT', 'sc_puente:SELECT',
                                                      'sc_sofom:SELECT']
    FROM (SELECT DISTINCT grantee || ':' || privilege_type AS g
            FROM information_schema.role_table_grants
           WHERE table_schema = 'sofom' AND table_name = 'isr_retenido' AND grantee LIKE 'sc\_%') x)
  AND has_column_privilege('sc_sofom', 'sofom.isr_retenido', 'referencia_sat', 'INSERT')
  AND NOT has_column_privilege('sc_sofom', 'sofom.isr_retenido', 'operador_id', 'INSERT')
  AND NOT has_column_privilege('sc_sofom', 'sofom.isr_retenido', 'contrato_id', 'INSERT')
  AND NOT has_table_privilege('sc_ifpe', 'sofom.isr_retenido', 'SELECT')
  AND NOT has_table_privilege('sc_mercado', 'sofom.isr_retenido', 'SELECT')
  AND NOT has_table_privilege('sc_cliente', 'sofom.v_isr_por_enterar', 'SELECT'));
SELECT pg_temp.exigir('nadie de la aplicación ejecuta las funciones de los triggers; los tramos, sí', (
  NOT has_function_privilege('sc_puente', 'sofom.fn_registrar_retencion_isr()', 'EXECUTE')
  AND NOT has_function_privilege('sc_sofom', 'sofom.fn_validar_isr_retenido()', 'EXECUTE')
  AND NOT has_function_privilege('sc_sofom', 'sofom.fn_verificar_entero_isr()', 'EXECUTE')
  AND NOT has_function_privilege('sc_puente', 'sofom.fn_verificar_liquidacion_neta()', 'EXECUTE')
  AND has_function_privilege('sc_puente', 'sofom.isr_tramos(date, integer, boolean)', 'EXECUTE')
  AND has_function_privilege('sc_cliente', 'sofom.isr_tramos(date, integer, boolean)', 'EXECUTE')
  AND NOT has_function_privilege('sc_ifpe', 'sofom.isr_tramos(date, integer, boolean)', 'EXECUTE')
  AND (SELECT bool_and(prosecdef) FROM pg_proc
        WHERE oid IN ('sofom.fn_registrar_retencion_isr()'::regprocedure, 'sofom.fn_validar_isr_retenido()'::regprocedure,
                      'sofom.fn_verificar_entero_isr()'::regprocedure,
                      'sofom.fn_verificar_liquidacion_neta()'::regprocedure,
                      'sofom.isr_tramos(date, integer, boolean)'::regprocedure))));

-- -----------------------------------------------------------------------------
-- 6. Lo que lee el cliente
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana lee sus dos retenciones; Beto, la suya; ninguno los enteros ni las del otro', (
  pg_temp.leer('a0000000-0000-0000-0000-00000000000a',
               $q$SELECT string_agg(monto::text, ',' ORDER BY monto) FROM sofom.isr_retenido$q$) = '7.78000000,69.04109589'
  AND pg_temp.leer('b0000000-0000-0000-0000-00000000000b',
                   $q$SELECT string_agg(monto::text, ',' ORDER BY monto) FROM sofom.isr_retenido$q$) = '95.20547945'));
SELECT pg_temp.exigir('la actividad de Ana: el vencimiento con lo abonado y el ISR retenido', (
  pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT string_agg(monto::text || '|' || interes::text || '|' || coalesce(isr::text, '-'), ',' ORDER BY secuencia)
      FROM ifpe.v_actividad WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND tipo = 'VENCIMIENTO_PLAZO'$q$)
  = '100280.95890411|350.00000000|69.04109589,100000.00000000|7.78000000|7.78000000,1000.00000000|0.00000000|-'));
SELECT pg_temp.exigir('las demás filas no traen ISR', (
  pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT count(*)::text FROM ifpe.v_actividad
     WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND tipo <> 'VENCIMIENTO_PLAZO'
       AND isr IS NOT NULL$q$) = '0'));

\o
\echo tests/db/0033_retencion_isr_nota_neutral.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
