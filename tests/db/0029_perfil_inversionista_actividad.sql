-- =============================================================================
--  Pruebas de la migración 0029 (el perfil de inversionista y la actividad
--  financiera). Corren en una transacción que termina en ROLLBACK: no dejan
--  datos.
--
--    psql "$DATABASE_URL" -f tests/db/0029_perfil_inversionista_actividad.sql
--
--  Lo que la base de datos garantiza:
--  - la metodología SC-PERFIL-v1: cinco preguntas con cuatro opciones cada una,
--    el puntaje (0 a 15) y el perfil con sus topes, en las 1 024 combinaciones;
--  - `kyc.perfiles_inversionista`: solo responde un cliente verificado, con su
--    propia sesión; la base de datos pone la versión, la fecha, el puntaje, el
--    perfil y la cadena (SC-PERFIL-v1), y un CHECK ata el puntaje y el perfil a
--    las respuestas; responder lo mismo no crea otra versión; nada se corrige
--    ni se borra; cada versión deja PERFIL_INVERSIONISTA_ACTUALIZADO en la
--    bitácora (con su sesión, IP y dispositivo) y en el centro de
--    notificaciones; el cliente lee lo suyo y no escribe;
--  - `ifpe.v_actividad`: cada movimiento de dinero de la bóveda del cliente
--    (depósitos, envíos y sus devoluciones, transferencias, compras de
--    mercado, límite, stop y de planes, ventas, inversiones a plazo y sus
--    vencimientos) con su SPEI, su orden o su contrato; sin retenciones, sin
--    compromisos de órdenes, sin conceptos ni causas; cuadra con el saldo; corre
--    con los privilegios de quien la lee.
--  backend/tests/perfil_inversionista.rs y backend/tests/actividad.rs cubren la API.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;
\ir comun/fixtures_0040.sql

-- Una cuenta vinculada DEMO nace y recibe retiros solo con MODO_DEMO
-- (`kyc.parametros.permite_proveedor_simulado`, 0034); esta suite las usa.
UPDATE kyc.parametros SET permite_proveedor_simulado = true;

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

-- Sin bloque EXCEPTION: las sentencias corren en la transacción principal.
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

-- Corre `sentencias`, exige `condicion` (una consulta booleana) y lo deshace todo.
CREATE FUNCTION pg_temp.exigir_y_deshacer(prueba TEXT, sentencias TEXT[], condicion TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    s  TEXT;
    ok BOOLEAN;
BEGIN
    BEGIN
        FOREACH s IN ARRAY sentencias LOOP
            EXECUTE s;
        END LOOP;
        EXECUTE condicion INTO ok;
        RAISE EXCEPTION 'SC_PRUEBA_DESHECHA:%', coalesce(ok::text, 'null');
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM <> 'SC_PRUEBA_DESHECHA:true' THEN
            RAISE EXCEPTION 'FALLO [%]: %', prueba, SQLERRM;
        END IF;
    END;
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

-- Las cinco respuestas, en el orden de las preguntas.
CREATE FUNCTION pg_temp.r(h TEXT, o TEXT, l TEXT, e TEXT, t TEXT) RETURNS JSONB
LANGUAGE sql AS $$
    SELECT jsonb_build_object('horizonte', h, 'objetivo', o, 'liquidez', l, 'experiencia', e, 'tolerancia', t)
$$;

-- Una evaluación como la guarda el backend (sc_kyc): las respuestas y quién respondió.
CREATE FUNCTION pg_temp.perfil(id TEXT, cliente TEXT, respuestas TEXT, sesion TEXT DEFAULT NULL,
                               dispositivo TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
        format($q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas, sesion_id, ip, dispositivo)
                  VALUES (%L, %L, %L, %L, %L, %L)$q$,
               id, cliente, respuestas, sesion, CASE WHEN dispositivo IS NULL THEN NULL ELSE '203.0.113.7' END,
               dispositivo),
        'RESET ROLE']
$$;

-- Las filas de la actividad de un cliente, como las lee él: `categoria/tipo/sentido/monto`, en orden del ledger.
CREATE FUNCTION pg_temp.actividad(cliente TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT coalesce(pg_temp.leer(cliente, format(
        $q$SELECT array_agg(categoria || '/' || tipo || '/' || sentido || '/' || monto::numeric(18, 2)
                            ORDER BY secuencia)::text
             FROM ifpe.v_actividad WHERE cliente_id = %L$q$, cliente)), '{}')::text[]
$$;

-- Una fila de la actividad (por id de transacción), como la lee el cliente, en JSON.
CREATE FUNCTION pg_temp.fila(cliente TEXT, tx TEXT) RETURNS JSONB
LANGUAGE sql AS $$
    SELECT pg_temp.leer(cliente, format(
        $q$SELECT to_jsonb(a)::text FROM ifpe.v_actividad a WHERE cliente_id = %L AND id = %L$q$, cliente, tx))::jsonb
$$;

-- Una orden de mercado como la escribe el backend (backend/src/mercado), como sc_mercado:
-- PLD (solo compras), saldos, movimiento IFPE y orden (0015).
CREATE FUNCTION pg_temp.orden(lado TEXT, orden_id TEXT, tx_id TEXT, clave TEXT, ticker TEXT, solicitado TEXT,
                              cantidad TEXT, precio TEXT, monto TEXT, costo_liberado TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT CASE lado
      WHEN 'COMPRA' THEN ARRAY[
        'SET LOCAL ROLE sc_mercado',
        format($q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'COMPRA_MERCADO', %s, %L, %L,
                                          '{}'::jsonb)$q$, monto, tx_id, clave),
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s
                   WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               monto),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, ref_movimiento_espejo)
                  VALUES (%L, 'COMPRA_MERCADO', '1a000000-0000-0000-0000-00000000001a',
                          'e0000000-0000-0000-0000-00000000000e', %s, %L, %L, %L)$q$,
               tx_id, monto, 'Compra de ' || ticker, clave, orden_id),
        format($q$INSERT INTO mercado.ordenes (id, cliente_id, cuenta_ifpe_id, ticker, lado, monto_solicitado, cantidad,
                                                precio, monto, fuente_precio, tx_ifpe_id, clave_idempotencia)
                  VALUES (%L, 'a0000000-0000-0000-0000-00000000000a', '1a000000-0000-0000-0000-00000000001a', %L,
                          'COMPRA', %s, %s, %s, %s, 'SIMULADO', %L, %L)$q$,
               orden_id, ticker, solicitado, cantidad, precio, monto, tx_id, clave),
        'RESET ROLE']
      ELSE ARRAY[
        'SET LOCAL ROLE sc_mercado',
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s
                   WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               monto),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, ref_movimiento_espejo)
                  VALUES (%L, 'VENTA_MERCADO', '1a000000-0000-0000-0000-00000000001a',
                          'e0000000-0000-0000-0000-00000000000e', %s, %L, %L, %L)$q$,
               tx_id, monto, 'Venta de ' || ticker, clave, orden_id),
        format($q$INSERT INTO mercado.ordenes (id, cliente_id, cuenta_ifpe_id, ticker, lado, monto_solicitado, cantidad,
                                                precio, monto, costo_liberado, fuente_precio, tx_ifpe_id,
                                                clave_idempotencia)
                  VALUES (%L, 'a0000000-0000-0000-0000-00000000000a', '1a000000-0000-0000-0000-00000000001a', %L,
                          'VENTA', %s, %s, %s, %s, %s, 'SIMULADO', %L, %L)$q$,
               orden_id, ticker, solicitado, cantidad, precio, monto, costo_liberado, tx_id, clave),
        'RESET ROLE']
    END
$$;

-- Un envío SPEI de Ana (como el retiro o el pago del backend): queda PENDIENTE.
CREATE FUNCTION pg_temp.envio(orden TEXT, tx TEXT, rastreo TEXT, monto TEXT, clabe TEXT, nombre TEXT,
                              vinculada TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_ifpe',
      format($q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'SPEI_ENVIADO', %s, %L,
                                         %L, jsonb_build_object('cuenta', %L))$q$,
             monto, tx, 'cli:' || orden, clabe),
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s
                 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
             monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                 clave_idempotencia, referencia_externa)
                VALUES (%L, 'RETIRO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
                        %s, 'CONCEPTO LIBRE DEL CLIENTE', %L, %L)$q$, tx, monto, 'cli:' || orden, clabe),
      format($q$INSERT INTO ifpe.spei_outbound (id, cliente_id, cuenta_id, clave_idempotencia, clave_rastreo,
                                                 fecha_solicitud, ordenante_nombre, ordenante_clabe, banco_receptor,
                                                 beneficiario_clabe, beneficiario_nombre, monto, concepto,
                                                 referencia_numerica, tx_retiro_id, cuenta_vinculada_id)
                VALUES (%L, 'a0000000-0000-0000-0000-00000000000a', '1a000000-0000-0000-0000-00000000001a', %L, %L,
                        current_date, 'Ana Prueba', '646180157000000017', %L, %L, %L, %s, 'CONCEPTO LIBRE', 1, %L,
                        %L)$q$,
             orden, 'cli:' || orden, rastreo, substr(clabe, 1, 3), clabe, nombre, monto, tx, vinculada),
      'RESET ROLE']
$$;

-- El reembolso de un envío que no salió (backend/src/spei/outbound.rs, reembolsar), como sc_spei,
-- con una causa y un motivo internos que no deben salir por la actividad.
CREATE FUNCTION pg_temp.reembolso(orden TEXT, tx TEXT, monto TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_spei',
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s
                 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
             monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                 clave_idempotencia, referencia_externa)
                VALUES (%L, 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
                        %s, 'Devolución SPEI: alerta PLD, operación sospechosa', %L, %L)$q$,
             tx, monto, 'spei-reverso:' || orden, 'devolucion:' || orden),
      format($q$UPDATE ifpe.spei_outbound SET estado = 'RECHAZADA', tx_reverso_id = %L, causa_devolucion = 99,
                       motivo = 'cuenta congelada por PLD: alerta UIF', revision_manual = FALSE, finalizada_en = now()
                 WHERE id = %L$q$, tx, orden),
      'RESET ROLE']
$$;

-- Una transferencia interna (backend/src/ledger, transferir), como sc_ifpe: PLD de la salida y de la
-- entrada; si la entrada se retiene (un congelado), su RETENCION.
CREATE FUNCTION pg_temp.transferir(p_tx UUID, p_origen UUID, p_destino UUID, p_monto NUMERIC) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
    v_clave TEXT := 'cli:' || p_tx;
    s       RECORD;
    e       RECORD;
BEGIN
    SET LOCAL ROLE sc_ifpe;
    SELECT * INTO s FROM ifpe.aml_evaluar((SELECT cliente_id FROM ifpe.cuentas WHERE id = p_origen), 'SALIDA',
                                          'TRANSFERENCIA_ENVIADA', p_monto, p_tx, v_clave, '{}');
    SELECT * INTO e FROM ifpe.aml_evaluar((SELECT cliente_id FROM ifpe.cuentas WHERE id = p_destino), 'ENTRADA',
                                          'TRANSFERENCIA_RECIBIDA', p_monto, p_tx, v_clave, '{}');
    UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - p_monto WHERE id = p_origen;
    UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + p_monto WHERE id = p_destino;
    INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, concepto, clave_idempotencia)
    VALUES (p_tx, 'TRANSFERENCIA', p_origen, p_destino, p_monto, 'CONCEPTO LIBRE', v_clave);
    IF e.decision = 'RETENER' THEN
        PERFORM ifpe.aml_retener(e.evaluacion_id);
    END IF;
    RESET ROLE;
    RETURN s.decision || '/' || e.decision;
END
$$;

-- El saldo total de una bóveda (disponible + retenido + comprometido).
CREATE FUNCTION pg_temp.saldo_total(cuenta UUID) RETURNS NUMERIC
LANGUAGE sql AS $$
    SELECT saldo_disponible + saldo_bloqueado + saldo_comprometido FROM ifpe.cuentas WHERE id = cuenta
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana y Beto verificados, Carla sin verificar; la reserva, la caja de la
-- SOFOM, las bóvedas y las sesiones
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana',  'Prueba', 'ana@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'VERIFICADO', now(), 'ALTO');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020');
INSERT INTO sofom.caja (id, institucion, numero_cuenta) VALUES
  ('f0000000-0000-0000-0000-00000000000f', 'Banco Custodio SOFOM', 'SC-SOFOM-001');
INSERT INTO sofom.cuentas (id, cliente_id) VALUES
  ('2a000000-0000-0000-0000-00000000002a', 'a0000000-0000-0000-0000-00000000000a');
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a', now() + interval '1 hour', TRUE,
   'Chrome on macOS', '203.0.113.7'),
  ('5b000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-00000000000b', now() + interval '1 hour', FALSE,
   'Safari on iPhone', '198.51.100.4');

-- -----------------------------------------------------------------------------
-- 1. La metodología SC-PERFIL-v1
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('cinco preguntas, cuatro opciones cada una, de la más prudente a la más dispuesta',
  kyc.opciones_perfil('horizonte') = ARRAY['MENOS_DE_1', 'DE_1_A_3', 'DE_3_A_5', 'MAS_DE_5']
  AND kyc.opciones_perfil('objetivo') = ARRAY['PRESERVAR', 'INGRESOS', 'EQUILIBRIO', 'CRECIMIENTO']
  AND kyc.opciones_perfil('liquidez') = ARRAY['TODO', 'MAS_DE_LA_MITAD', 'MENOS_DE_LA_MITAD', 'NADA']
  AND kyc.opciones_perfil('experiencia') = ARRAY['NINGUNA', 'BASICA', 'INTERMEDIA', 'AVANZADA']
  AND kyc.opciones_perfil('tolerancia') = ARRAY['VENDER_TODO', 'VENDER_PARTE', 'MANTENER', 'COMPRAR_MAS']
  AND kyc.opciones_perfil('edad') IS NULL);

SELECT pg_temp.exigir('las respuestas: exactamente las cinco, cada una con una opción suya y como texto', (
  SELECT bool_and(NOT kyc.respuestas_perfil_validas(r) AND kyc.puntaje_perfil(r) IS NULL AND kyc.nivel_perfil(r) IS NULL)
    FROM unnest(ARRAY[
      -- falta una
      '{"horizonte": "MAS_DE_5", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA"}',
      -- sobra una
      '{"horizonte": "MAS_DE_5", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA",
        "tolerancia": "MANTENER", "edad": "30"}',
      -- una opción que no existe, una de otra pregunta, en minúsculas
      '{"horizonte": "MAS_DE_10", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA", "tolerancia": "MANTENER"}',
      '{"horizonte": "NADA", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA", "tolerancia": "MANTENER"}',
      '{"horizonte": "mas_de_5", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA", "tolerancia": "MANTENER"}',
      -- un número o un nulo en lugar del texto
      '{"horizonte": 3, "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA", "tolerancia": "MANTENER"}',
      '{"horizonte": null, "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA", "tolerancia": "MANTENER"}',
      -- ni un objeto
      '["MAS_DE_5", "CRECIMIENTO", "NADA", "AVANZADA", "MANTENER"]', '"MAS_DE_5"', 'null', '{}']::jsonb[]) AS r)
  AND NOT kyc.respuestas_perfil_validas(NULL));

SELECT pg_temp.exigir('el puntaje suma la posición de cada respuesta: 0, 15, y 2+1+3+0+2 = 8',
  kyc.puntaje_perfil(pg_temp.r('MENOS_DE_1', 'PRESERVAR', 'TODO', 'NINGUNA', 'VENDER_TODO')) = 0
  AND kyc.puntaje_perfil(pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')) = 15
  AND kyc.puntaje_perfil(pg_temp.r('DE_3_A_5', 'INGRESOS', 'NADA', 'NINGUNA', 'MANTENER')) = 8);

SELECT pg_temp.exigir('los cortes: 5 es CONSERVADOR, 6 y 10 MODERADO, 11 CRECIMIENTO',
  kyc.nivel_perfil(pg_temp.r('DE_1_A_3', 'INGRESOS', 'MAS_DE_LA_MITAD', 'BASICA', 'VENDER_PARTE')) = 'CONSERVADOR'
  AND kyc.nivel_perfil(pg_temp.r('DE_3_A_5', 'INGRESOS', 'MAS_DE_LA_MITAD', 'BASICA', 'VENDER_PARTE')) = 'MODERADO'
  AND kyc.nivel_perfil(pg_temp.r('DE_3_A_5', 'EQUILIBRIO', 'MENOS_DE_LA_MITAD', 'INTERMEDIA', 'MANTENER')) = 'MODERADO'
  AND kyc.nivel_perfil(pg_temp.r('MAS_DE_5', 'EQUILIBRIO', 'MENOS_DE_LA_MITAD', 'INTERMEDIA', 'MANTENER')) = 'CRECIMIENTO');

SELECT pg_temp.exigir('los topes: el dinero de menos de un año o todo dentro del año es CONSERVADOR con 12 puntos',
  kyc.puntaje_perfil(pg_temp.r('MENOS_DE_1', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')) = 12
  AND kyc.nivel_perfil(pg_temp.r('MENOS_DE_1', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')) = 'CONSERVADOR'
  AND kyc.nivel_perfil(pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'TODO', 'AVANZADA', 'COMPRAR_MAS')) = 'CONSERVADOR');
SELECT pg_temp.exigir('sin experiencia, o vendiendo todo tras una caída, a lo más MODERADO con 12 puntos',
  kyc.nivel_perfil(pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'NINGUNA', 'COMPRAR_MAS')) = 'MODERADO'
  AND kyc.nivel_perfil(pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'VENDER_TODO')) = 'MODERADO');

-- Las 1 024 combinaciones.
CREATE TEMP TABLE combinaciones AS
SELECT pg_temp.r(h, o, l, e, t) AS r, ih + io + il + ie + it - 5 AS suma, h, l, e, t
  FROM unnest(kyc.opciones_perfil('horizonte')) WITH ORDINALITY AS a(h, ih),
       unnest(kyc.opciones_perfil('objetivo')) WITH ORDINALITY AS b(o, io),
       unnest(kyc.opciones_perfil('liquidez')) WITH ORDINALITY AS c(l, il),
       unnest(kyc.opciones_perfil('experiencia')) WITH ORDINALITY AS d(e, ie),
       unnest(kyc.opciones_perfil('tolerancia')) WITH ORDINALITY AS f(t, it);

SELECT pg_temp.exigir('las 1 024 combinaciones son válidas y su puntaje es la suma de las posiciones (0 a 15)', (
  SELECT count(*) = 1024 AND bool_and(kyc.respuestas_perfil_validas(r)) AND bool_and(kyc.puntaje_perfil(r) = suma)
         AND min(suma) = 0 AND max(suma) = 15
    FROM combinaciones));
SELECT pg_temp.exigir('sin topes, el perfil es el del puntaje; con un tope de plazo o de liquidez, CONSERVADOR; con uno de experiencia o de tolerancia, nunca CRECIMIENTO', (
  SELECT bool_and(CASE
           WHEN h = 'MENOS_DE_1' OR l = 'TODO' THEN kyc.nivel_perfil(r) = 'CONSERVADOR'
           WHEN e = 'NINGUNA' OR t = 'VENDER_TODO' THEN kyc.nivel_perfil(r) <> 'CRECIMIENTO'
                                                    AND kyc.nivel_perfil(r) = CASE WHEN suma <= 5 THEN 'CONSERVADOR'
                                                                                   ELSE 'MODERADO' END
           ELSE kyc.nivel_perfil(r) = CASE WHEN suma <= 5 THEN 'CONSERVADOR' WHEN suma <= 10 THEN 'MODERADO'
                                           ELSE 'CRECIMIENTO' END END)
    FROM combinaciones));
SELECT pg_temp.exigir('más dispuesto nunca baja el perfil: subir cualquier respuesta un paso no lo empeora', (
  SELECT bool_and(array_position(n.orden, kyc.nivel_perfil(jsonb_set(c.r, ARRAY[k],
                    to_jsonb((kyc.opciones_perfil(k))[array_position(kyc.opciones_perfil(k), c.r ->> k) + 1]))))
                  >= array_position(n.orden, kyc.nivel_perfil(c.r)))
    FROM combinaciones c,
         unnest(ARRAY['horizonte', 'objetivo', 'liquidez', 'experiencia', 'tolerancia']) AS k,
         (SELECT ARRAY['CONSERVADOR', 'MODERADO', 'CRECIMIENTO'] AS orden) n
   WHERE array_position(kyc.opciones_perfil(k), c.r ->> k) < 4));
SELECT pg_temp.exigir('la distribución SC-PERFIL-v1: 502 CONSERVADOR, 421 MODERADO, 101 CRECIMIENTO', (
  SELECT array_agg(nivel || ':' || n ORDER BY nivel) = ARRAY['CONSERVADOR:502', 'CRECIMIENTO:101', 'MODERADO:421']
    FROM (SELECT kyc.nivel_perfil(r) AS nivel, count(*) AS n FROM combinaciones GROUP BY 1) x));

-- -----------------------------------------------------------------------------
-- 2. Estructura, privilegios y RLS
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('las columnas de una versión', (
  SELECT array_agg(column_name::text ORDER BY ordinal_position) = ARRAY[
           'id', 'cliente_id', 'version', 'respuestas', 'puntaje', 'perfil_riesgo', 'metodologia', 'sesion_id', 'ip',
           'dispositivo', 'creado_en', 'hash_anterior', 'hash']
    FROM information_schema.columns WHERE table_schema = 'kyc' AND table_name = 'perfiles_inversionista'));
SELECT pg_temp.exigir('RLS activa: abierta para los roles con privilegios, RESTRICTIVE del cliente para sc_cliente', (
  SELECT relrowsecurity FROM pg_class WHERE oid = 'kyc.perfiles_inversionista'::regclass)
  AND (SELECT count(*) = 2 FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'perfiles_inversionista')
  AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'perfiles_inversionista'
                 AND policyname = 'solo_del_cliente' AND permissive = 'RESTRICTIVE' AND cmd = 'ALL'
                 AND roles = '{sc_cliente}'));
SELECT pg_temp.exigir('sc_kyc, sc_cliente y sc_auditor leen; ningún otro rol de servicio toca la tabla', (
  SELECT array_agg(format('%s:%s', grantee, privilege_type) ORDER BY grantee::text COLLATE "C")
         = ARRAY['sc_auditor:SELECT', 'sc_cliente:SELECT', 'sc_kyc:SELECT']
    FROM information_schema.role_table_grants
   WHERE table_schema = 'kyc' AND table_name = 'perfiles_inversionista' AND grantee LIKE 'sc\_%'));
SELECT pg_temp.exigir('sc_kyc inserta solo las respuestas y quién respondió: ni la versión, ni el puntaje, ni el perfil, ni la fecha, ni la cadena', (
  SELECT array_agg(column_name::text ORDER BY column_name::text COLLATE "C")
         = ARRAY['cliente_id', 'dispositivo', 'id', 'ip', 'respuestas', 'sesion_id']
    FROM information_schema.column_privileges
   WHERE grantee = 'sc_kyc' AND table_schema = 'kyc' AND table_name = 'perfiles_inversionista'
     AND privilege_type = 'INSERT'));
SELECT pg_temp.exigir('nadie corrige ni borra una versión', (
  SELECT NOT bool_or(has_table_privilege(r, 'kyc.perfiles_inversionista', 'UPDATE')
                     OR has_any_column_privilege(r, 'kyc.perfiles_inversionista', 'UPDATE')
                     OR has_table_privilege(r, 'kyc.perfiles_inversionista', 'DELETE')
                     OR has_table_privilege(r, 'kyc.perfiles_inversionista', 'TRUNCATE'))
    FROM unnest(ARRAY['sc_cliente', 'sc_kyc', 'sc_auth', 'sc_ifpe', 'sc_spei', 'sc_mercado', 'sc_aml', 'sc_auditor',
                      'sc_sofom', 'sc_puente', 'sc_kyc_verificador']) AS r));
SELECT pg_temp.exigir('sc_cliente sigue sin escribir nada en ninguna tabla (0011)', (
  SELECT count(*) = 0 FROM information_schema.role_table_grants
   WHERE grantee = 'sc_cliente' AND privilege_type <> 'SELECT'));
SELECT pg_temp.exigir('los disparadores: preparar e inmutable antes; la bitácora después', (
  SELECT array_agg(tgname::text ORDER BY tgname::text COLLATE "C")
         = ARRAY['trg_perfil_auditar', 'trg_perfil_inmutable', 'trg_perfil_no_truncate', 'trg_perfil_preparar']
    FROM pg_trigger WHERE tgrelid = 'kyc.perfiles_inversionista'::regclass AND NOT tgisinternal));
SELECT pg_temp.exigir('preparar, el payload y la verificación corren como el dueño; la bitácora, con el rol de quien responde; nada de esto lo ejecuta PUBLIC', (
  SELECT bool_and(prosecdef) FROM pg_proc
   WHERE oid IN ('kyc.fn_preparar_perfil()'::regprocedure, 'kyc.payload_perfil(kyc.perfiles_inversionista)'::regprocedure,
                 'kyc.verificar_perfiles(uuid)'::regprocedure))
  AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'kyc.fn_auditar_perfil()'::regprocedure)
  AND NOT has_function_privilege('public', 'kyc.fn_preparar_perfil()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'kyc.payload_perfil(kyc.perfiles_inversionista)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'kyc.verificar_perfiles(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('public', 'kyc.fn_auditar_perfil()', 'EXECUTE')
  AND NOT has_function_privilege('sc_cliente', 'kyc.verificar_perfiles(uuid)', 'EXECUTE'));
SELECT pg_temp.exigir('la bitácora admite PERFIL_INVERSIONISTA_ACTUALIZADO y conserva los 31 eventos anteriores', (
  SELECT bool_and(strpos(pg_get_constraintdef(c.oid), quote_literal(e)) > 0)
    FROM pg_constraint c,
         unnest(ARRAY['MFA_SECRETO_GENERADO', 'MFA_ACTIVADO', 'MFA_VERIFICADO', 'MFA_CODIGO_RECHAZADO', 'MFA_DESACTIVADO',
                      'RESTABLECIMIENTO_SOLICITADO', 'CONTRASENA_RESTABLECIDA', 'INICIO_SESION', 'INICIO_FALLIDO',
                      'CUENTA_BLOQUEADA', 'SESION_CERRADA', 'SESION_REVOCADA', 'SESIONES_REVOCADAS', 'CONTRASENA_CAMBIADA',
                      'CAMBIO_CONTRASENA_RECHAZADO', 'PREFERENCIAS_ACTUALIZADAS', 'BENEFICIARIOS_DESIGNADOS',
                      'W8BEN_CERTIFICADO', 'STEP_UP_VERIFICADO', 'STEP_UP_FALLIDO', 'ACLARACION_SPEI_ABIERTA',
                      'ACLARACION_SPEI_EN_REVISION', 'ACLARACION_SPEI_RESUELTA', 'ACLARACION_SPEI_RECHAZADA',
                      'PASSKEY_REGISTRADA', 'PASSKEY_REVOCADA', 'PASSKEY_RECHAZADA', 'INICIO_SESION_PASSKEY',
                      'CODIGOS_RECUPERACION_GENERADOS', 'CODIGO_RECUPERACION_USADO', 'CODIGO_RECUPERACION_RECHAZADO',
                      'PERFIL_INVERSIONISTA_ACTUALIZADO']) AS e
   WHERE c.conname = 'ck_eventos_autenticacion_evento' AND c.conrelid = 'kyc.eventos_autenticacion'::regclass)
  AND (SELECT (length(pg_get_constraintdef(c.oid)) - length(replace(pg_get_constraintdef(c.oid), '''::text', '')))
               / length('''::text') >= 32  -- 0034 agrega los de vinculación; su suite cuenta el catálogo completo
         FROM pg_constraint c
        WHERE c.conname = 'ck_eventos_autenticacion_evento' AND c.conrelid = 'kyc.eventos_autenticacion'::regclass));
SELECT pg_temp.exigir('sc_kyc escribe en la bitácora los eventos de una versión que existe: beneficiarios, W-8BEN y perfil', (
  SELECT permissive = 'RESTRICTIVE' AND cmd = 'INSERT' AND roles = '{sc_kyc}'
     AND with_check ~ 'designaciones_beneficiarios' AND with_check ~ 'formularios_w8ben'
     AND with_check ~ 'perfiles_inversionista'
    FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'eventos_autenticacion' AND policyname = 'solo_eventos_kyc'));

-- -----------------------------------------------------------------------------
-- 3. Responder el perfil
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Ana responde desde su sesión: de 3 a 5 años, equilibrio, menos de la mitad, básica, vendería una parte (sc_kyc)',
  pg_temp.perfil('9e000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
                 pg_temp.r('DE_3_A_5', 'EQUILIBRIO', 'MENOS_DE_LA_MITAD', 'BASICA', 'VENDER_PARTE')::text,
                 '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS'));
SELECT pg_temp.exigir('la base de datos puso la versión 1, el puntaje 8, MODERADO, la metodología, la fecha y el génesis', (
  SELECT version = 1 AND puntaje = 8 AND perfil_riesgo = 'MODERADO' AND metodologia = 'SC-PERFIL-v1'
     AND creado_en = now() AND hash_anterior = nucleo.hash_genesis() AND ip = '203.0.113.7'
     AND dispositivo = 'Chrome on macOS' AND sesion_id = '5a000000-0000-0000-0000-000000000001'
    FROM kyc.perfiles_inversionista WHERE id = '9e000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('el payload canónico SC-PERFIL-v1, campo por campo, y su hash', (
  SELECT kyc.payload_perfil(p) = concat_ws('|',
           '12:SC-PERFIL-v1', '36:a0000000-0000-0000-0000-00000000000a', '1:1',
           octet_length(nucleo.epoch_micros(p.creado_en)) || ':' || nucleo.epoch_micros(p.creado_en),
           '8:DE_3_A_5', '10:EQUILIBRIO', '17:MENOS_DE_LA_MITAD', '6:BASICA', '12:VENDER_PARTE', '1:8', '8:MODERADO',
           '12:SC-PERFIL-v1', '36:5a000000-0000-0000-0000-000000000001', '11:203.0.113.7', '15:Chrome on macOS',
           '64:' || repeat('0', 64))
     AND hash = nucleo.sha256_hex(kyc.payload_perfil(p))
    FROM kyc.perfiles_inversionista p WHERE id = '9e000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('y su PERFIL_INVERSIONISTA_ACTUALIZADO en la bitácora: la versión, la sesión, la IP y el dispositivo, escrito por sc_kyc', (
  SELECT count(*) = 1 AND bool_and(detalle = '1' AND sesion_id = '5a000000-0000-0000-0000-000000000001'
                                    AND ip = '203.0.113.7' AND dispositivo = 'Chrome on macOS'
                                    AND registrado_por = 'sc_kyc')
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO'));

SELECT pg_temp.debe_fallar('responder lo mismo no crea otra versión (aunque las claves lleguen en otro orden)',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e1', 'a0000000-0000-0000-0000-00000000000a',
                 '{"tolerancia": "VENDER_PARTE", "experiencia": "BASICA", "liquidez": "MENOS_DE_LA_MITAD",
                   "objetivo": "EQUILIBRIO", "horizonte": "DE_3_A_5"}',
                 '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS'),
  'SC_PERFIL_SIN_CAMBIOS');
SELECT pg_temp.debe_fallar('respuestas incompletas',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e2', 'a0000000-0000-0000-0000-00000000000a',
                 '{"horizonte": "MAS_DE_5", "objetivo": "CRECIMIENTO", "liquidez": "NADA", "experiencia": "AVANZADA"}'),
  'SC_PERFIL_RESPUESTAS');
SELECT pg_temp.debe_fallar('una opción que no existe',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e3', 'a0000000-0000-0000-0000-00000000000a',
                 pg_temp.r('MAS_DE_10', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text),
  'SC_PERFIL_RESPUESTAS');
SELECT pg_temp.debe_fallar('una respuesta de más',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e4', 'a0000000-0000-0000-0000-00000000000a',
                 (pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS') || '{"edad": "30"}')::text),
  'SC_PERFIL_RESPUESTAS');
SELECT pg_temp.debe_fallar('Carla no ha verificado su identidad: no responde',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e5', 'c0000000-0000-0000-0000-00000000000c',
                 pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text),
  'SC_KYC_NO_VERIFICADO');
SELECT pg_temp.debe_fallar('ni un cliente que no existe',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e6', 'd0000000-0000-0000-0000-00000000000d',
                 pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text),
  'SC_KYC_NO_VERIFICADO');
SELECT pg_temp.debe_fallar('ni Ana con la sesión de Beto',
  pg_temp.perfil('9e000000-0000-0000-0000-0000000000e7', 'a0000000-0000-0000-0000-00000000000a',
                 pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text,
                 '5b000000-0000-0000-0000-000000000001', 'Safari on iPhone'),
  'SC_PERFIL_SESION');
SELECT pg_temp.debe_fallar('sc_kyc no elige el puntaje ni el perfil',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas, puntaje, perfil_riesgo)
           VALUES ('9e000000-0000-0000-0000-0000000000e8', 'a0000000-0000-0000-0000-00000000000a',
                   '{"horizonte": "MENOS_DE_1", "objetivo": "PRESERVAR", "liquidez": "TODO", "experiencia": "NINGUNA",
                     "tolerancia": "VENDER_TODO"}', 15, 'CRECIMIENTO')$q$],
  'permission denied for table perfiles_inversionista');
SELECT pg_temp.debe_fallar('ni la versión, la fecha o la cadena',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas, version, creado_en, hash_anterior)
           VALUES ('9e000000-0000-0000-0000-0000000000e9', 'a0000000-0000-0000-0000-00000000000a',
                   '{"horizonte": "MENOS_DE_1", "objetivo": "PRESERVAR", "liquidez": "TODO", "experiencia": "NINGUNA",
                     "tolerancia": "VENDER_TODO"}', 7, '2020-01-01', repeat('a', 64))$q$],
  'permission denied for table perfiles_inversionista');
SELECT pg_temp.exigir_y_deshacer('ni el dueño del esquema: lo que escriba en esas columnas, la base de datos lo recalcula',
  ARRAY[$q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas, version, puntaje, perfil_riesgo,
                                                  creado_en, hash_anterior, hash)
           VALUES ('9e000000-0000-0000-0000-0000000000ea', 'a0000000-0000-0000-0000-00000000000a',
                   '{"horizonte": "MENOS_DE_1", "objetivo": "PRESERVAR", "liquidez": "TODO", "experiencia": "NINGUNA",
                     "tolerancia": "VENDER_TODO"}', 7, 15, 'CRECIMIENTO', '2020-01-01', repeat('a', 64),
                   repeat('b', 64))$q$],
  $q$SELECT version = 2 AND puntaje = 0 AND perfil_riesgo = 'CONSERVADOR' AND creado_en = now()
            AND hash_anterior = (SELECT hash FROM kyc.perfiles_inversionista WHERE version = 1
                                    AND cliente_id = 'a0000000-0000-0000-0000-00000000000a')
            AND hash = nucleo.sha256_hex(kyc.payload_perfil(p))
       FROM kyc.perfiles_inversionista p WHERE id = '9e000000-0000-0000-0000-0000000000ea'$q$);
SELECT pg_temp.debe_fallar('ni con el disparador apagado: el CHECK ata el puntaje y el perfil a las respuestas',
  ARRAY['ALTER TABLE kyc.perfiles_inversionista DISABLE TRIGGER trg_perfil_preparar',
        $q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, version, respuestas, puntaje, perfil_riesgo,
                                                  hash_anterior, hash)
           VALUES ('9e000000-0000-0000-0000-0000000000eb', 'a0000000-0000-0000-0000-00000000000a', 2,
                   '{"horizonte": "MENOS_DE_1", "objetivo": "PRESERVAR", "liquidez": "TODO", "experiencia": "NINGUNA",
                     "tolerancia": "VENDER_TODO"}', 15, 'CRECIMIENTO', repeat('a', 64), repeat('c', 64))$q$],
  'ck_perfil_coherente');

SELECT pg_temp.debe_pasar('Ana responde de nuevo: más de 5 años, crecimiento, nada, avanzada, compraría más',
  pg_temp.perfil('9e000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a',
                 pg_temp.r('MAS_DE_5', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text,
                 '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS'));
SELECT pg_temp.debe_pasar('y otra vez, ahora con el dinero para dentro de un año (sin sesión: como el DBA lo haría)',
  pg_temp.perfil('9e000000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-00000000000a',
                 pg_temp.r('MENOS_DE_1', 'CRECIMIENTO', 'NADA', 'AVANZADA', 'COMPRAR_MAS')::text));
SELECT pg_temp.exigir('tres versiones: 8 MODERADO, 15 CRECIMIENTO, 12 CONSERVADOR (el tope del plazo), encadenadas', (
  SELECT array_agg(version || ':' || puntaje || ':' || perfil_riesgo ORDER BY version)
         = ARRAY['1:8:MODERADO', '2:15:CRECIMIENTO', '3:12:CONSERVADOR']
     AND bool_and(hash_anterior = coalesce((SELECT a.hash FROM kyc.perfiles_inversionista a
                                              WHERE a.cliente_id = p.cliente_id AND a.version = p.version - 1),
                                           nucleo.hash_genesis()))
    FROM kyc.perfiles_inversionista p WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a')
  AND kyc.verificar_perfiles('a0000000-0000-0000-0000-00000000000a') IS NULL);
SELECT pg_temp.exigir('un evento por versión, con su versión en el detalle', (
  SELECT array_agg(detalle ORDER BY id) = ARRAY['1', '2', '3']
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO'));

-- -----------------------------------------------------------------------------
-- 4. Inmutable, y la cadena delata cualquier cambio
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('el dueño del esquema no corrige una versión',
  ARRAY[$q$UPDATE kyc.perfiles_inversionista SET dispositivo = 'Otro' WHERE version = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni la borra', ARRAY['DELETE FROM kyc.perfiles_inversionista WHERE version = 3'],
  'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni vacía la tabla', ARRAY['TRUNCATE kyc.perfiles_inversionista'], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('sc_kyc no tiene permiso para corregir',
  ARRAY['SET LOCAL ROLE sc_kyc', $q$UPDATE kyc.perfiles_inversionista SET dispositivo = 'Otro'$q$], 'permission denied');
SELECT pg_temp.exigir_y_deshacer('con el disparador apagado, cambiar el dispositivo de la versión 2 rompe la cadena ahí',
  ARRAY['ALTER TABLE kyc.perfiles_inversionista DISABLE TRIGGER trg_perfil_inmutable',
        $q$UPDATE kyc.perfiles_inversionista SET dispositivo = 'Otro' WHERE version = 2$q$],
  $q$SELECT kyc.verificar_perfiles('a0000000-0000-0000-0000-00000000000a') = 2$q$);
SELECT pg_temp.exigir_y_deshacer('y cambiar las respuestas de la 1 por otras del mismo puntaje y perfil también',
  ARRAY['ALTER TABLE kyc.perfiles_inversionista DISABLE TRIGGER trg_perfil_inmutable',
        $q$UPDATE kyc.perfiles_inversionista
              SET respuestas = '{"horizonte": "DE_3_A_5", "objetivo": "EQUILIBRIO", "liquidez": "MENOS_DE_LA_MITAD",
                                 "experiencia": "INTERMEDIA", "tolerancia": "VENDER_TODO"}'
            WHERE version = 1 AND cliente_id = 'a0000000-0000-0000-0000-00000000000a'$q$],
  $q$SELECT kyc.verificar_perfiles('a0000000-0000-0000-0000-00000000000a') = 1
            AND (SELECT puntaje = 8 AND perfil_riesgo = 'MODERADO' FROM kyc.perfiles_inversionista
                  WHERE version = 1 AND cliente_id = 'a0000000-0000-0000-0000-00000000000a')$q$);

-- -----------------------------------------------------------------------------
-- 5. La bitácora: sc_kyc escribe solo el evento de una versión que existe
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sc_kyc no escribe el evento de una versión que no existe',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'PERFIL_INVERSIONISTA_ACTUALIZADO', '203.0.113.7',
                   '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '9')$q$],
  'row-level security');
SELECT pg_temp.debe_fallar('ni el de una que existe con otro dispositivo',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'PERFIL_INVERSIONISTA_ACTUALIZADO', '203.0.113.7',
                   '5a000000-0000-0000-0000-000000000001', 'Firefox on Linux', '1')$q$],
  'row-level security');
SELECT pg_temp.debe_fallar('ni el mismo dos veces',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
           VALUES ('a0000000-0000-0000-0000-00000000000a', 'PERFIL_INVERSIONISTA_ACTUALIZADO', '203.0.113.7',
                   '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '1')$q$],
  'ux_eventos_autenticacion_perfil');
SELECT pg_temp.debe_fallar('ni otro evento de seguridad',
  ARRAY['SET LOCAL ROLE sc_kyc',
        $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento) VALUES ('a0000000-0000-0000-0000-00000000000a',
                                                                             'CONTRASENA_CAMBIADA')$q$],
  'row-level security');

-- -----------------------------------------------------------------------------
-- 6. Lo que lee el cliente
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana lee sus tres versiones y sus tres eventos; Beto y una sesión sin cliente, nada', (
  pg_temp.leer('a0000000-0000-0000-0000-00000000000a', 'SELECT count(*) FROM kyc.perfiles_inversionista')::int = 3
  AND pg_temp.leer('a0000000-0000-0000-0000-00000000000a',
        $q$SELECT count(*) FROM kyc.eventos_autenticacion WHERE evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO'$q$)::int = 3
  AND pg_temp.leer('b0000000-0000-0000-0000-00000000000b', 'SELECT count(*) FROM kyc.perfiles_inversionista')::int = 0
  AND pg_temp.leer('', 'SELECT count(*) FROM kyc.perfiles_inversionista')::int = 0));
SELECT pg_temp.debe_fallar('el cliente no escribe su perfil directamente',
  ARRAY[$q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
        'SET LOCAL ROLE sc_cliente',
        $q$INSERT INTO kyc.perfiles_inversionista (id, cliente_id, respuestas)
           VALUES (gen_random_uuid(), 'a0000000-0000-0000-0000-00000000000a',
                   '{"horizonte": "MENOS_DE_1", "objetivo": "PRESERVAR", "liquidez": "TODO", "experiencia": "NINGUNA",
                     "tolerancia": "VENDER_TODO"}')$q$],
  'permission denied for table perfiles_inversionista');

-- El centro de notificaciones (0028): cada versión, entre los cambios de la cuenta.
SELECT pg_temp.exigir('la vista de notificaciones sigue corriendo con los privilegios de quien la lee, y solo sc_cliente la lee', (
  SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'kyc.v_notificaciones'::regclass)
  AND (SELECT array_agg(DISTINCT grantee::text) = ARRAY['sc_cliente']
         FROM information_schema.role_table_grants
        WHERE table_schema = 'kyc' AND table_name = 'v_notificaciones' AND grantee LIKE 'sc\_%'));
SELECT pg_temp.exigir('Ana tiene tres notificaciones de su perfil: SEGURIDAD, con la versión, el dispositivo y la IP', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(numero || ':' || coalesce(nombre, '-') || ':' || coalesce(ip, '-') ORDER BY numero)
              = ARRAY['1:Chrome on macOS:203.0.113.7', '2:Chrome on macOS:203.0.113.7', '3:-:-']
            AND bool_and(categoria = 'SEGURIDAD' AND NOT leida))::text
      FROM kyc.v_notificaciones WHERE tipo = 'PERFIL_INVERSIONISTA_ACTUALIZADO'$q$))::boolean);
SELECT pg_temp.exigir('la bitácora avisa por sc_boveda del perfil, y sigue sin avisar los intentos fallidos', (
  SELECT pg_get_triggerdef(oid) ~ 'PERFIL_INVERSIONISTA_ACTUALIZADO' AND pg_get_triggerdef(oid) ~ 'W8BEN_CERTIFICADO'
     AND pg_get_triggerdef(oid) ~ 'INICIO_SESION_PASSKEY' AND pg_get_triggerdef(oid) ~ 'ACLARACION_SPEI_RESUELTA'
     AND pg_get_triggerdef(oid) !~ 'INICIO_FALLIDO' AND pg_get_triggerdef(oid) !~ 'STEP_UP'
     AND pg_get_triggerdef(oid) !~ 'MFA_CODIGO_RECHAZADO'
     AND tgfoid = 'kyc.fn_avisar_notificaciones()'::regprocedure
    FROM pg_trigger WHERE tgname = 'trg_eventos_autenticacion_avisos'));

-- -----------------------------------------------------------------------------
-- 7. La actividad: estructura
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la actividad corre con los privilegios de quien la lee (security_invoker), y solo sc_cliente la lee', (
  SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'ifpe.v_actividad'::regclass)
  AND (SELECT array_agg(DISTINCT grantee::text) = ARRAY['sc_cliente']
         FROM information_schema.role_table_grants
        WHERE table_schema = 'ifpe' AND table_name = 'v_actividad' AND grantee LIKE 'sc\_%'));
SELECT pg_temp.exigir('lee solo el ledger y lo que le da sentido: nada de prevención de lavado de dinero ni el expediente', (
  SELECT bool_and(format('%s.%s', table_schema, table_name) IN (
           'ifpe.cuentas', 'ifpe.transacciones', 'ifpe.spei_outbound', 'ifpe.spei_inbound', 'mercado.ordenes',
           'mercado.activos', 'mercado.ordenes_pendientes', 'mercado.eventos_plan', 'sofom.contratos_mutuo',
           'sofom.transacciones',
           -- 0030: las conversiones de divisas.
           'ifpe.conversiones_divisas',
           -- 0033: el ISR retenido de cada vencimiento.
           'sofom.isr_retenido',
           -- 0036: las conversiones de oro.
           'ifpe.conversiones_oro'))
     AND count(*) = 13
    FROM information_schema.view_table_usage WHERE view_schema = 'ifpe' AND view_name = 'v_actividad'));
SELECT pg_temp.exigir('ni el concepto libre, la causa o el motivo de una devolución, el estado de la cuenta o las claves', (
  SELECT NOT bool_or(column_name IN ('concepto', 'causa_devolucion', 'motivo', 'ultimo_error', 'raw_payload',
                                     'rfc_curp_ordenante', 'beneficiario_rfc_curp', 'ordenante_rfc_curp',
                                     'clave_idempotencia', 'referencia_externa', 'estado', 'saldo_bloqueado',
                                     'revision_manual', 'registrado_por'))
    FROM information_schema.view_column_usage WHERE view_schema = 'ifpe' AND view_name = 'v_actividad'));

-- -----------------------------------------------------------------------------
-- 8. La actividad de Ana: cada clase de movimiento
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('un depósito SPEI de 20 000 para Ana, de Carlos Remitente (como sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 20000 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 20000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto, clave_idempotencia,
                                     referencia_externa)
     VALUES ('7d000000-0000-0000-0000-000000000001', 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a',
             'e0000000-0000-0000-0000-00000000000e', 20000, 'PAGO DE NOMINA', 'spei:40012:20261101:ACT0001',
             '40012:20261101:ACT0001')$q$,
  'RESET ROLE',
  $q$INSERT INTO ifpe.spei_inbound (id, institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                    monto, nombre_ordenante, cuenta_ordenante, rfc_curp_ordenante, concepto, estado,
                                    transaccion_id, origen, raw_payload)
     VALUES ('d1000000-0000-0000-0000-000000000001', '40012', 'ACT0001', '2026-11-01', '646180157000000017',
             '1a000000-0000-0000-0000-00000000001a', 20000, 'Carlos Remitente', '012180009876543210', 'RECC800101AAA',
             'PAGO DE NOMINA', 'ABONADO', '7d000000-0000-0000-0000-000000000001', 'WEBHOOK', '{}')$q$]);

SELECT pg_temp.debe_pasar('el oráculo pone AUG1 en 1 600', ARRAY[
  $q$UPDATE mercado.activos SET precio = 1600 WHERE ticker = 'AUG1'$q$]);
SELECT pg_temp.debe_pasar('una compra de mercado: 1 g de AUG1 a 1 600', pg_temp.orden(
  'COMPRA', '0d000000-0000-0000-0000-000000000001', '7e000000-0000-0000-0000-000000000001', 'cli:a:compra-1', 'AUG1',
  '1600', '1.0000', '1600', '1600.00'));

SELECT pg_temp.debe_pasar('una compra límite de 1 000 a 1 650 o menos: el efectivo se compromete', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$INSERT INTO mercado.ordenes_pendientes (id, cliente_id, cuenta_ifpe_id, ticker, lado, tipo, monto, precio_limite,
                                             efectivo_comprometido, tx_compromiso_id, clave_idempotencia)
     VALUES ('f1000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
             '1a000000-0000-0000-0000-00000000001a', 'AUG1', 'COMPRA', 'LIMITE', 1000, 1650, 1000,
             '7c000000-0000-0000-0000-000000000001', 'cli:a:limite-1')$q$,
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 1000, saldo_comprometido = saldo_comprometido + 1000
      WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, concepto, clave_idempotencia,
                                     ref_movimiento_espejo)
     VALUES ('7c000000-0000-0000-0000-000000000001', 'COMPROMISO_ORDEN', '1a000000-0000-0000-0000-00000000001a',
             '1a000000-0000-0000-0000-00000000001a', 1000, 'Orden de compra de AUG1',
             'ord:f1000000-0000-0000-0000-000000000001:compromiso', 'f1000000-0000-0000-0000-000000000001')$q$,
  'RESET ROLE']);
SELECT pg_temp.debe_pasar('se ejecuta: libera lo comprometido y compra 0.625 g por 1 000',
  ARRAY[
    'SET LOCAL ROLE sc_mercado',
    $q$UPDATE mercado.ordenes_pendientes SET estado = 'EJECUTADA', tx_liberacion_id = '7c000000-0000-0000-0000-000000000002',
                                            orden_ejecutada_id = '0d000000-0000-0000-0000-000000000002'
        WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$,
    $q$UPDATE ifpe.cuentas SET saldo_comprometido = saldo_comprometido - 1000, saldo_disponible = saldo_disponible + 1000
        WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
    $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, concepto, clave_idempotencia,
                                       ref_movimiento_espejo)
       VALUES ('7c000000-0000-0000-0000-000000000002', 'LIBERACION_ORDEN', '1a000000-0000-0000-0000-00000000001a',
               '1a000000-0000-0000-0000-00000000001a', 1000, 'Orden cerrada',
               'ord:f1000000-0000-0000-0000-000000000001:liberacion', 'f1000000-0000-0000-0000-000000000001')$q$,
    'RESET ROLE']
  || pg_temp.orden('COMPRA', '0d000000-0000-0000-0000-000000000002', '7e000000-0000-0000-0000-000000000002',
                   'ord:f1000000-0000-0000-0000-000000000001:ejecucion', 'AUG1', '1000', '0.6250', '1600', '1000.00'));

SELECT pg_temp.debe_pasar('un plan semanal de 500 de AUG1 y su primera compra: 0.3125 g por 500', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$INSERT INTO mercado.planes_ahorro (id, cliente_id, cuenta_ifpe_id, ticker, monto, frecuencia, clave_idempotencia)
     VALUES ('9a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
             '1a000000-0000-0000-0000-00000000001a', 'AUG1', 500, 'SEMANAL', 'cli:a:plan-1')$q$,
  'RESET ROLE']
  || pg_temp.orden('COMPRA', '0d000000-0000-0000-0000-000000000003', '7e000000-0000-0000-0000-000000000003',
                   'plan:9a000000-0000-0000-0000-000000000001:0', 'AUG1', '500', '0.3125', '1600', '500.00')
  || ARRAY['SET LOCAL ROLE sc_mercado',
           $q$UPDATE mercado.planes_ahorro SET ultimo_resultado = 'EJECUTADA', motivo = NULL,
                     ultima_orden_id = '0d000000-0000-0000-0000-000000000003'
               WHERE id = '9a000000-0000-0000-0000-000000000001'$q$,
           'RESET ROLE']);
SELECT pg_temp.exigir('la compra del plan quedó en su bitácora (0023)', (
  SELECT count(*) = 1 FROM mercado.eventos_plan
   WHERE plan_id = '9a000000-0000-0000-0000-000000000001' AND evento = 'EJECUTADO'
     AND orden_id = '0d000000-0000-0000-0000-000000000003'));

-- 1.9375 g que costaron 3 100: medio gramo libera 800 de costo.
SELECT pg_temp.debe_pasar('una venta de mercado: 0.5 g a 1 600', pg_temp.orden(
  'VENTA', '0d000000-0000-0000-0000-000000000004', '7e000000-0000-0000-0000-000000000004', 'cli:a:venta-1', 'AUG1',
  '800', '0.5000', '1600', '800.00', '800.00000000'));

SELECT pg_temp.debe_pasar('Ana vincula su BBVA y le envía 1 000 (retiro), y paga 2 000 a un proveedor', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (id, cliente_id, clabe, banco, titular, origen)
     VALUES ('ca000000-0000-0000-0000-0000000000a1', 'a0000000-0000-0000-0000-00000000000a', '012180001234567899', '012',
             'Ana Prueba', 'DEMO')$q$,
  'RESET ROLE']
  || pg_temp.envio('0a000000-0000-0000-0000-000000000001', '7a100000-0000-0000-0000-000000000001', 'SC29ACTIV000001',
                   '1000', '012180001234567899', 'Ana Prueba', 'ca000000-0000-0000-0000-0000000000a1')
  || pg_temp.envio('0a000000-0000-0000-0000-000000000002', '7a100000-0000-0000-0000-000000000002', 'SC29ACTIV000002',
                   '2000', '014180001111222239', 'Proveedor Externo', NULL));
SELECT pg_temp.debe_pasar('el pago no sale y se le reembolsa (con causa y motivo internos)', pg_temp.reembolso(
  '0a000000-0000-0000-0000-000000000002', '7a100000-0000-0000-0000-000000000003', '2000'));

SELECT pg_temp.debe_pasar('Ana transfiere 1 500 a Beto', ARRAY[
  $q$SELECT pg_temp.transferir('7b000000-0000-0000-0000-000000000001', '1a000000-0000-0000-0000-00000000001a',
                               '1b000000-0000-0000-0000-00000000001b', 1500)$q$]);

-- Un contrato a 30 días al 8% (como sc_puente, backend/src/sofom/puente.rs); se registra con fecha de hoy.
CREATE FUNCTION pg_temp.invertir() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    SET LOCAL ROLE sc_puente;
    PERFORM ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'INVERSION_MUTUO', 5000,
                             '9c000000-0000-0000-0000-000000000001', 'mutuo-a-1', '{}');
    UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 5000 WHERE id = '1a000000-0000-0000-0000-00000000001a';
    UPDATE ifpe.reserva_custodia SET saldo = saldo - 5000 WHERE id = 'e0000000-0000-0000-0000-00000000000e';
    INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto, clave_idempotencia,
                                    ref_movimiento_espejo)
    VALUES ('9c000000-0000-0000-0000-000000000001', 'TRASPASO_A_SOFOM', '1a000000-0000-0000-0000-00000000001a',
            'e0000000-0000-0000-0000-00000000000e', 5000, 'Mutuo a 30 días', 'mutuo-a-1',
            '9d000000-0000-0000-0000-000000000001');
    UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado + 5000 WHERE id = '2a000000-0000-0000-0000-00000000002a';
    UPDATE sofom.caja SET saldo = saldo + 5000 WHERE id = 'f0000000-0000-0000-0000-00000000000f';
    INSERT INTO sofom.contratos_mutuo (id, cliente_id, cuenta_sofom_id, cuenta_ifpe_origen_id, tx_aportacion_ifpe_id,
                                       principal, tasa_anual, plazo_dias, fecha_inicio, hash_terminos)
    VALUES ('3a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
            '2a000000-0000-0000-0000-00000000002a', '1a000000-0000-0000-0000-00000000001a',
            '9c000000-0000-0000-0000-000000000001', 5000, 0.08, 30, current_date, repeat('a', 64));
    INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                     ref_movimiento_espejo)
    VALUES ('9d000000-0000-0000-0000-000000000001', 'APORTACION_MUTUO', '2a000000-0000-0000-0000-00000000002a',
            '3a000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-00000000000f', 5000, 'mutuo-a-1',
            '9c000000-0000-0000-0000-000000000001');
    RESET ROLE;
END
$$;
SELECT pg_temp.debe_pasar('Ana invierte 5 000 a plazo fijo (30 días al 8%)', ARRAY['SELECT pg_temp.invertir()']);
-- Como si hubieran pasado los 30 días (aquí `current_date` no avanza), como el dueño del esquema. Una
-- fecha fija: la retención de ISR (0033) usa la tasa publicada de cada año del plazo (2026: 0.90%).
SELECT pg_temp.debe_pasar('pasan los 30 días: el contrato venció el 1 de diciembre de 2026', ARRAY[
  'ALTER TABLE sofom.contratos_mutuo DISABLE TRIGGER trg_mutuo_proteger',
  $q$UPDATE sofom.contratos_mutuo SET fecha_inicio = '2026-11-01' WHERE id = '3a000000-0000-0000-0000-000000000001'$q$,
  'SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED',
  'ALTER TABLE sofom.contratos_mutuo ENABLE TRIGGER trg_mutuo_proteger']);

-- 5 000 × 8% × 30 / 360 = 33.33 de interés; retiene 5 000 × 0.90% × 30 / 365 = 3.69863014 de ISR (0033):
-- la SOFOM devuelve 5 029.63136986.
SELECT pg_temp.debe_pasar('la SOFOM pone capital propio para el interés (sc_sofom)', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$UPDATE sofom.caja SET saldo = saldo + 1000 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  $q$INSERT INTO sofom.transacciones (tipo, caja_id, monto, clave_idempotencia)
     VALUES ('APORTACION_CAPITAL', 'f0000000-0000-0000-0000-00000000000f', 1000, 'capital-0029')$q$,
  'RESET ROLE']);
SELECT pg_temp.debe_pasar('el contrato vence y se liquida: 5 029.63136986 vuelven a la bóveda (sc_puente)', ARRAY[
  'SET LOCAL ROLE sc_puente',
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 5029.63136986 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 5029.63136986 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto, clave_idempotencia,
                                     ref_movimiento_espejo)
     VALUES ('9c000000-0000-0000-0000-000000000002', 'RETORNO_DE_SOFOM', '1a000000-0000-0000-0000-00000000001a',
             'e0000000-0000-0000-0000-00000000000e', 5029.63136986, 'Liquidación de mutuo', 'liq-a-1:ifpe',
             '9d000000-0000-0000-0000-000000000004')$q$,
  $q$UPDATE sofom.contratos_mutuo SET estado = 'VENCIDO', interes_pagado = 33.33
      WHERE id = '3a000000-0000-0000-0000-000000000001'$q$,
  $q$UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado - 5000, saldo_disponible = saldo_disponible + 5000
      WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
     VALUES ('9d000000-0000-0000-0000-000000000002', 'VENCIMIENTO_MUTUO', '2a000000-0000-0000-0000-00000000002a',
             '3a000000-0000-0000-0000-000000000001', 5000, 'liq-a-1:vencimiento')$q$,
  $q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible + 33.33 WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia)
     VALUES ('9d000000-0000-0000-0000-000000000003', 'PAGO_INTERES_MUTUO', '2a000000-0000-0000-0000-00000000002a',
             '3a000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-00000000000f', 33.33, 'liq-a-1:interes')$q$,
  $q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - 3.69863014 WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, monto, clave_idempotencia)
     VALUES ('RETENCION_ISR', '2a000000-0000-0000-0000-00000000002a', '3a000000-0000-0000-0000-000000000001', 3.69863014,
             'liq-a-1:isr')$q$,
  $q$UPDATE sofom.caja SET saldo = saldo - 5029.63136986 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  $q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - 5029.63136986 WHERE id = '2a000000-0000-0000-0000-00000000002a'$q$,
  $q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                      ref_movimiento_espejo)
     VALUES ('9d000000-0000-0000-0000-000000000004', 'RETORNO_A_IFPE', '2a000000-0000-0000-0000-00000000002a',
             '3a000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-00000000000f', 5029.63136986, 'liq-a-1:retorno',
             '9c000000-0000-0000-0000-000000000002')$q$,
  $q$UPDATE sofom.contratos_mutuo SET estado = 'LIQUIDADO' WHERE id = '3a000000-0000-0000-0000-000000000001'$q$,
  'RESET ROLE']);

SELECT pg_temp.exigir('la actividad de Ana, en el orden del ledger: cada movimiento de dinero, ni compromisos ni liberaciones', (
  pg_temp.actividad('a0000000-0000-0000-0000-00000000000a') = ARRAY[
    'DEPOSITOS/DEPOSITO/ENTRADA/20000.00',
    'OPERACIONES/COMPRA/SALIDA/1600.00',
    'OPERACIONES/COMPRA/SALIDA/1000.00',
    'OPERACIONES/COMPRA/SALIDA/500.00',
    'OPERACIONES/VENTA/ENTRADA/800.00',
    'RETIROS/RETIRO/SALIDA/1000.00',
    'RETIROS/PAGO/SALIDA/2000.00',
    'RETIROS/RETIRO_DEVUELTO/ENTRADA/2000.00',
    'RETIROS/TRANSFERENCIA_ENVIADA/SALIDA/1500.00',
    'RENDIMIENTO/INVERSION_PLAZO/SALIDA/5000.00',
    'RENDIMIENTO/VENCIMIENTO_PLAZO/ENTRADA/5029.63']));
SELECT pg_temp.exigir('el ledger de Ana tiene además el compromiso y la liberación de la orden límite, que no son actividad', (
  SELECT count(*) = 13 AND count(*) FILTER (WHERE tipo IN ('COMPROMISO_ORDEN', 'LIBERACION_ORDEN')) = 2
    FROM ifpe.transacciones
   WHERE '1a000000-0000-0000-0000-00000000001a' IN (cuenta_origen_id, cuenta_destino_id)));
SELECT pg_temp.exigir('la actividad cuadra con la bóveda: lo que entró menos lo que salió es el saldo total (15 229.63136986)', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT sum(CASE sentido WHEN 'ENTRADA' THEN monto ELSE -monto END)::text FROM ifpe.v_actividad$q$)::numeric
         = pg_temp.saldo_total('1a000000-0000-0000-0000-00000000001a')
     AND pg_temp.saldo_total('1a000000-0000-0000-0000-00000000001a') = 15229.63136986));

SELECT pg_temp.exigir('el depósito: quién lo envió, su banco (3 dígitos), los 4 últimos de su cuenta y el SPEI', (
  SELECT f ->> 'contraparte' = 'Carlos Remitente' AND f ->> 'banco' = '012' AND f ->> 'cuenta' = '3210'
     AND f ->> 'spei_id' = 'd1000000-0000-0000-0000-000000000001'
     AND (f ->> 'ocurrida_en')::timestamptz = (SELECT creado_en FROM ifpe.transacciones
                                                WHERE id = '7d000000-0000-0000-0000-000000000001')
     AND f ->> 'ticker' IS NULL AND f ->> 'orden_id' IS NULL AND f ->> 'folio_plazo' IS NULL
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7d000000-0000-0000-0000-000000000001') f));
SELECT pg_temp.exigir('la compra de mercado: el activo, su nombre, la cantidad, el precio y la orden', (
  SELECT f ->> 'ticker' = 'AUG1' AND f ->> 'nombre_activo' = (SELECT nombre FROM mercado.activos WHERE ticker = 'AUG1')
     AND (f ->> 'cantidad')::numeric = 1 AND (f ->> 'precio')::numeric = 1600 AND f ->> 'tipo_orden' = 'MERCADO'
     AND f ->> 'orden_id' = '0d000000-0000-0000-0000-000000000001' AND f ->> 'contraparte' IS NULL
     AND f ->> 'spei_id' IS NULL
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000001') f));
SELECT pg_temp.exigir('la ejecución de la límite dice LIMITE, la del plan PLAN y la venta MERCADO', (
  SELECT (pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000002') ->> 'tipo_orden') = 'LIMITE'
     AND (pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000002') ->> 'orden_id')
         = '0d000000-0000-0000-0000-000000000002'
     AND (pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000003') ->> 'tipo_orden') = 'PLAN'
     AND (pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000004') ->> 'tipo_orden') = 'MERCADO'
     AND (pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7e000000-0000-0000-0000-000000000004') ->> 'cantidad')::numeric
         = 0.5));
SELECT pg_temp.exigir('el retiro a su cuenta vinculada: RETIRO, el beneficiario, su banco, sus 4 últimos y la orden SPEI', (
  SELECT f ->> 'tipo' = 'RETIRO' AND f ->> 'contraparte' = 'Ana Prueba' AND f ->> 'banco' = '012'
     AND f ->> 'cuenta' = '7899' AND f ->> 'spei_id' = '0a000000-0000-0000-0000-000000000001'
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7a100000-0000-0000-0000-000000000001') f));
SELECT pg_temp.exigir('el pago y su devolución: PAGO y RETIRO_DEVUELTO, la misma contraparte y la misma orden, sin causa', (
  SELECT p ->> 'tipo' = 'PAGO' AND p ->> 'contraparte' = 'Proveedor Externo' AND p ->> 'banco' = '014'
     AND p ->> 'cuenta' = '2239' AND p ->> 'spei_id' = '0a000000-0000-0000-0000-000000000002'
     AND d ->> 'tipo' = 'RETIRO_DEVUELTO' AND d ->> 'categoria' = 'RETIROS' AND d ->> 'contraparte' = 'Proveedor Externo'
     AND d ->> 'banco' = '014' AND d ->> 'cuenta' = '2239' AND d ->> 'spei_id' = '0a000000-0000-0000-0000-000000000002'
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7a100000-0000-0000-0000-000000000002') p,
         pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7a100000-0000-0000-0000-000000000003') d));
SELECT pg_temp.exigir('la transferencia a otro cliente no lo nombra', (
  SELECT f ->> 'tipo' = 'TRANSFERENCIA_ENVIADA' AND f ->> 'contraparte' IS NULL AND f ->> 'banco' IS NULL
     AND f ->> 'cuenta' IS NULL AND f ->> 'spei_id' IS NULL
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '7b000000-0000-0000-0000-000000000001') f));
SELECT pg_temp.exigir('la inversión a plazo: folio, plazo, tasa, vencimiento y principal; su vencimiento, el interés pagado y el ISR retenido', (
  SELECT i ->> 'folio_plazo' = (SELECT folio::text FROM sofom.contratos_mutuo WHERE id = '3a000000-0000-0000-0000-000000000001')
     AND (i ->> 'plazo_dias')::int = 30 AND (i ->> 'tasa_anual')::numeric = 0.08
     AND (i ->> 'vence_el')::date = '2026-12-01' AND (i ->> 'principal')::numeric = 5000 AND i ->> 'interes' IS NULL
     AND i ->> 'isr' IS NULL AND (v ->> 'isr')::numeric = 3.69863014
     AND v ->> 'folio_plazo' = i ->> 'folio_plazo' AND (v ->> 'interes')::numeric = 33.33
     AND (v ->> 'principal')::numeric = 5000 AND (v ->> 'monto')::numeric = 5029.63136986
    FROM pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '9c000000-0000-0000-0000-000000000001') i,
         pg_temp.fila('a0000000-0000-0000-0000-00000000000a', '9c000000-0000-0000-0000-000000000002') v));

-- -----------------------------------------------------------------------------
-- 9. Aislamiento, y una cuenta congelada no se entera por aquí
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('PLD congela preventivamente la cuenta de Beto', ARRAY[
  $q$SELECT aml.congelar('b0000000-0000-0000-0000-00000000000b', 'AUTOMATICO', NULL, NULL, 100,
                         'Congelamiento de prueba de la actividad', NULL)$q$]);
SELECT pg_temp.debe_pasar('Ana le transfiere 700 más', ARRAY[
  $q$SELECT pg_temp.transferir('7b000000-0000-0000-0000-000000000002', '1a000000-0000-0000-0000-00000000001a',
                               '1b000000-0000-0000-0000-00000000001b', 700)$q$]);
SELECT pg_temp.exigir('la entrada se retuvo: el ledger de Beto tiene su RETENCION', (
  SELECT count(*) >= 1 FROM ifpe.transacciones
   WHERE tipo = 'RETENCION' AND '1b000000-0000-0000-0000-00000000001b' IN (cuenta_origen_id, cuenta_destino_id)));
SELECT pg_temp.exigir('Beto ve solo sus dos transferencias recibidas, sin la retención', (
  pg_temp.actividad('b0000000-0000-0000-0000-00000000000b') = ARRAY[
    'DEPOSITOS/TRANSFERENCIA_RECIBIDA/ENTRADA/1500.00', 'DEPOSITOS/TRANSFERENCIA_RECIBIDA/ENTRADA/700.00']));
SELECT pg_temp.exigir('y su actividad cuadra con su saldo total (2 200), retenido incluido', (
  SELECT pg_temp.leer('b0000000-0000-0000-0000-00000000000b', $q$
    SELECT sum(CASE sentido WHEN 'ENTRADA' THEN monto ELSE -monto END)::text FROM ifpe.v_actividad$q$)::numeric = 2200
     AND pg_temp.saldo_total('1b000000-0000-0000-0000-00000000001b') = 2200));
SELECT pg_temp.exigir('Beto también responde su perfil: no mueve dinero, y negarlo lo delataría', (
  SELECT count(*) = 0 FROM kyc.perfiles_inversionista WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'));
SELECT pg_temp.debe_pasar('su primera versión', pg_temp.perfil(
  '9e000000-0000-0000-0000-000000000004', 'b0000000-0000-0000-0000-00000000000b',
  pg_temp.r('DE_1_A_3', 'INGRESOS', 'MAS_DE_LA_MITAD', 'NINGUNA', 'VENDER_TODO')::text,
  '5b000000-0000-0000-0000-000000000001', 'Safari on iPhone'));
SELECT pg_temp.exigir('1 + 1 + 1 + 0 + 0 = 3 puntos: CONSERVADOR, versión 1', (
  SELECT version = 1 AND puntaje = 3 AND perfil_riesgo = 'CONSERVADOR'
    FROM kyc.perfiles_inversionista WHERE id = '9e000000-0000-0000-0000-000000000004'));

SELECT pg_temp.exigir('Ana sigue viendo solo lo suyo (12 movimientos), con la transferencia retenida a Beto como cualquiera', (
  SELECT array_length(pg_temp.actividad('a0000000-0000-0000-0000-00000000000a'), 1) = 12
     AND (pg_temp.actividad('a0000000-0000-0000-0000-00000000000a'))[12] = 'RETIROS/TRANSFERENCIA_ENVIADA/SALIDA/700.00'));
SELECT pg_temp.exigir('ningún cliente ve la actividad de otro, y sin cliente no se ve nada', (
  pg_temp.leer('a0000000-0000-0000-0000-00000000000a',
               $q$SELECT count(*) FROM ifpe.v_actividad WHERE cliente_id <> 'a0000000-0000-0000-0000-00000000000a'$q$)::int = 0
  AND pg_temp.leer('b0000000-0000-0000-0000-00000000000b',
                   $q$SELECT count(*) FROM ifpe.v_actividad WHERE cliente_id <> 'b0000000-0000-0000-0000-00000000000b'$q$)::int = 0
  AND pg_temp.leer('', 'SELECT count(*) FROM ifpe.v_actividad')::int = 0));
SELECT pg_temp.exigir('ids únicos por cliente (una transferencia es de los dos: una fila para cada uno)', (
  SELECT count(*) = count(DISTINCT (cliente_id, id)) AND count(*) = 14 FROM ifpe.v_actividad));
SELECT pg_temp.exigir('nada en la actividad de nadie dice retención, congelamiento, PLD, UIF, alerta, sospecha o riesgo', (
  SELECT NOT bool_or(to_jsonb(a)::text ~* '(retenc|reten|congel|pld|uif|alerta|sospech|riesgo|aml|nomina|concepto)')
    FROM ifpe.v_actividad a));

\o
\echo tests/db/0029_perfil_inversionista_actividad.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
