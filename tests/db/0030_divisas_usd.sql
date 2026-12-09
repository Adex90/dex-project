-- =============================================================================
--  Pruebas de la migración 0030 (custodia en dólares y conversión MXN <-> USD).
--  Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0030_divisas_usd.sql
--
--  Lo que la base de datos garantiza:
--  - el tipo de cambio: cuatro decimales, diferencial acotado, solo el dueño
--    del esquema lo cambia; una tasa del oráculo vieja o una no operable no
--    cotiza;
--  - la cotización: la base de datos pone la media, la compra, la venta, el
--    diferencial, la fuente y la vigencia, la escriba quien la escriba; no se
--    corrige ni se borra; cada cliente lee solo las suyas;
--  - la cuenta en dólares: ligada a la bóveda MXN de su cliente, nace en cero,
--    nunca cambia de dueño, su saldo es el que su ledger justifica;
--  - la conversión: en un solo movimiento de cada lado, en la misma
--    transacción, con las tasas de una cotización vigente del cliente, usada
--    una vez; lo recibido redondeado hacia abajo al centavo y el costo del
--    diferencial exacto; un cliente sin verificar o congelado no convierte;
--    solo sc_divisas escribe sus movimientos, y solo esos; la compra pasa por
--    PLD (COMPRA_DIVISAS); la versión de la bóveda sube una vez;
--  - el ledger en dólares: encadenado (SC-FX-v1), inmutable;
--  - la reserva: Σ dólares de los clientes = Σ custodia en dólares al COMMIT;
--    cada corte, en cuanto hay movimientos en dólares, compromete un árbol de
--    las cuentas en dólares exactamente como están, con su custodia y su ancla;
--  - la actividad del cliente muestra cada conversión y sigue cuadrando con
--    su efectivo en pesos.
--  backend/tests/divisas.rs cubre la API.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;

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

-- Los ids de cada cliente: su bóveda MXN y su cuenta en dólares.
CREATE FUNCTION pg_temp.cli(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana' THEN 'a0000000-0000-0000-0000-00000000000a' WHEN 'Beto' THEN 'b0000000-0000-0000-0000-00000000000b'
                  ELSE 'c0000000-0000-0000-0000-00000000000c' END::uuid
$$;
CREATE FUNCTION pg_temp.mxn(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana' THEN '1a000000-0000-0000-0000-00000000001a' WHEN 'Beto' THEN '1b000000-0000-0000-0000-00000000001b'
                  ELSE '1c000000-0000-0000-0000-00000000001c' END::uuid
$$;
CREATE FUNCTION pg_temp.usd(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana' THEN '3a000000-0000-0000-0000-00000000003a' WHEN 'Beto' THEN '3b000000-0000-0000-0000-00000000003b'
                  ELSE '3c000000-0000-0000-0000-00000000003c' END::uuid
$$;

-- Una cotización de `n`, como la pide el backend (sc_divisas: solo el cliente).
CREATE FUNCTION pg_temp.cotizar(id TEXT, n TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_divisas',
                 format($q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id) VALUES (%L, %L)$q$, id, pg_temp.cli(n)),
                 'RESET ROLE']
$$;

-- Una conversión como la escribe el backend (backend/src/divisas), como sc_divisas:
-- PLD (solo la compra), la bóveda y la reserva en pesos con su movimiento, la
-- cuenta en dólares (creada la primera vez), su custodia y su movimiento, y la
-- conversión. Las tasas salen de la cotización salvo que la prueba las cambie.
CREATE FUNCTION pg_temp.convertir(n TEXT, sentido TEXT, conv TEXT, cotizacion TEXT, mxn NUMERIC, usd NUMERIC,
                                  tasa NUMERIC DEFAULT NULL, costo NUMERIC DEFAULT NULL,
                                  usd_movimiento NUMERIC DEFAULT NULL) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    q     ifpe.cotizaciones_divisas%ROWTYPE;
    t     NUMERIC;
    k     NUMERIC;
    tx    UUID := md5(conv || ':mxn')::uuid;
    txu   UUID := md5(conv || ':usd')::uuid;
    clave TEXT := 'fx:' || conv;
BEGIN
    SELECT * INTO q FROM ifpe.cotizaciones_divisas WHERE id = cotizacion::uuid;
    t := coalesce(tasa, CASE sentido WHEN 'MXN_A_USD' THEN q.tasa_venta ELSE q.tasa_compra END);
    k := coalesce(costo, CASE sentido WHEN 'MXN_A_USD' THEN mxn - usd * q.tasa_media ELSE usd * q.tasa_media - mxn END);
    RETURN ARRAY['SET LOCAL ROLE sc_divisas']
        || CASE WHEN sentido = 'MXN_A_USD' THEN ARRAY[
               format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'COMPRA_DIVISAS', %s, %L, %L, '{}'::jsonb)$q$,
                      pg_temp.cli(n), mxn, tx, clave),
               format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, mxn, pg_temp.mxn(n)),
               format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, mxn),
               format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                          clave_idempotencia, ref_movimiento_espejo)
                         VALUES (%L, 'COMPRA_DIVISAS', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'Compra de USD', %L, %L)$q$,
                      tx, pg_temp.mxn(n), mxn, clave, conv)]
           ELSE ARRAY[
               format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, mxn, pg_temp.mxn(n)),
               format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, mxn),
               format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                          clave_idempotencia, ref_movimiento_espejo)
                         VALUES (%L, 'VENTA_DIVISAS', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'Venta de USD', %L, %L)$q$,
                      tx, pg_temp.mxn(n), mxn, clave, conv)]
           END
        || ARRAY[
               format($q$INSERT INTO ifpe.cuentas_divisas (id, cliente_id, cuenta_ifpe_id) VALUES (%L, %L, %L)
                         ON CONFLICT (cliente_id, moneda) DO NOTHING$q$, pg_temp.usd(n), pg_temp.cli(n), pg_temp.mxn(n)),
               format($q$UPDATE ifpe.cuentas_divisas SET saldo_disponible = saldo_disponible %s %s WHERE id = %L$q$,
                      CASE sentido WHEN 'MXN_A_USD' THEN '+' ELSE '-' END, coalesce(usd_movimiento, usd), pg_temp.usd(n)),
               format($q$UPDATE ifpe.reserva_divisas SET saldo = saldo %s %s WHERE id = 'e1000000-0000-0000-0000-0000000000e1'$q$,
                      CASE sentido WHEN 'MXN_A_USD' THEN '+' ELSE '-' END, coalesce(usd_movimiento, usd)),
               format($q$INSERT INTO ifpe.transacciones_divisas (id, tipo, cuenta_divisas_id, reserva_id, monto, conversion_id,
                                                                 clave_idempotencia)
                         VALUES (%L, %L, %L, 'e1000000-0000-0000-0000-0000000000e1', %s, %L, %L)$q$,
                      txu, CASE sentido WHEN 'MXN_A_USD' THEN 'COMPRA_DIVISAS' ELSE 'VENTA_DIVISAS' END, pg_temp.usd(n),
                      coalesce(usd_movimiento, usd), conv, clave),
               format($q$INSERT INTO ifpe.conversiones_divisas (id, cliente_id, cuenta_ifpe_id, cuenta_divisas_id, cotizacion_id,
                                                                sentido, tasa, tasa_media, diferencial_pb, monto_mxn,
                                                                monto_usd, costo_diferencial, tx_ifpe_id, tx_divisas_id,
                                                                clave_idempotencia)
                         VALUES (%L, %L, %L, %L, %L, %L, %s, %s, %s, %s, %s, %s, %L, %L, %L)$q$,
                      conv, pg_temp.cli(n), pg_temp.mxn(n), pg_temp.usd(n), cotizacion, sentido, t, q.tasa_media,
                      q.diferencial_pb, mxn, usd, k, tx, txu, clave),
               'RESET ROLE'];
END
$$;

-- Una cotización emitida hace dos minutos (el dueño, sin el trigger que la fecha).
CREATE FUNCTION pg_temp.cotizacion_pasada(id TEXT, n TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['ALTER TABLE ifpe.cotizaciones_divisas DISABLE TRIGGER trg_ifpe_cotizaciones_cotizar',
                 format($q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id, tasa_media, tasa_compra, tasa_venta,
                                                                  diferencial_pb, fuente, tasa_en, emitida_en, vence_en)
                           VALUES (%L, %L, 18.4500, 18.3946, 18.5054, 30, 'SIMULADO', now() - interval '2 minutes',
                                   clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '90 seconds')$q$,
                        id, pg_temp.cli(n)),
                 'ALTER TABLE ifpe.cotizaciones_divisas ENABLE TRIGGER trg_ifpe_cotizaciones_cotizar']
$$;

-- hoja = SHA256("SC-POR-v1:divisa" 0x00 || moneda || 0x00 || cuenta_id[16] || saldo_u128_be[16] || sal[32])
CREATE FUNCTION pg_temp.hoja_usd(cuenta UUID, saldo NUMERIC, sal TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT encode(sha256(convert_to('SC-POR-v1:divisa', 'UTF8') || '\x00'::bytea || convert_to('USD', 'UTF8')
                         || '\x00'::bytea || uuid_send(cuenta) || '\x0000000000000000'::bytea
                         || int8send((saldo * 100000000)::bigint) || decode(sal, 'hex')), 'hex')
$$;

-- Un corte como lo escribe el backend (backend/src/reserva.rs) con el rol
-- sc_auditor: el efectivo con su desglose (0018) y después `extra` (el árbol
-- en dólares o lo que la prueba altere).
CREATE FUNCTION pg_temp.corte(id TEXT, extra TEXT[]) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_auditor',
        format($q$INSERT INTO ifpe.cortes_reserva (id, merkle_root, num_hojas, total_pasivo, total_reserva,
                                                    secuencia_ledger, hash_ledger, secuencia_mercado, hash_mercado)
                  SELECT %L, repeat('a', 64), (SELECT count(*) FROM ifpe.v_hojas_reserva), e.pasivo_clientes,
                         e.activo_reserva, l.ultima_secuencia, l.ultimo_hash, m.ultima_secuencia, m.ultimo_hash
                    FROM ifpe.estado_reserva e, ifpe.ledger_cabeza l, mercado.ledger_cabeza m$q$, id),
        format($q$INSERT INTO ifpe.cortes_reserva_hojas (corte_id, indice, cuenta_id, saldo_total, sal, hoja_hash,
                                                          saldo_disponible, saldo_bloqueado, saldo_comprometido)
                  SELECT %L, (row_number() OVER (ORDER BY cuenta_id)) - 1, cuenta_id, saldo_total, repeat('07', 32),
                         encode(sha256(convert_to('SC-POR-v1:hoja', 'UTF8') || '\x00'::bytea || uuid_send(cuenta_id)
                                || '\x0000000000000000'::bytea || int8send((saldo_total * 100000000)::bigint)
                                || decode(repeat('07', 32), 'hex')), 'hex'),
                         saldo_disponible, saldo_bloqueado, saldo_comprometido
                    FROM ifpe.v_hojas_reserva$q$, id)
    ] || extra || ARRAY['RESET ROLE']
$$;

-- El árbol en dólares del corte `id`, con sus totales y su ancla (`secuencia` la cambia).
CREATE FUNCTION pg_temp.arbol_usd(id TEXT, hojas INT, total TEXT, reserva TEXT DEFAULT NULL, secuencia TEXT DEFAULT NULL,
                                  raiz TEXT DEFAULT NULL) RETURNS TEXT
LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_divisas (corte_id, moneda, merkle_root, num_hojas, total_pasivo,
                                                              total_reserva, secuencia_ledger, hash_ledger)
                     SELECT %L, 'USD', %L, %s, %s, %s, %s, l.ultimo_hash FROM ifpe.ledger_divisas_cabeza l$q$,
                  id, coalesce(raiz, repeat('b', 64)), hojas, total, coalesce(reserva, total),
                  coalesce(secuencia, 'l.ultima_secuencia'))
$$;

-- Las hojas en dólares del corte `id`: las cuentas vivas con saldo, con su hash
-- (`sal_del_hash` distinta de la guardada lo altera).
CREATE FUNCTION pg_temp.hojas_usd(id TEXT, sal_del_hash TEXT DEFAULT '07') RETURNS TEXT LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_hojas_divisas (corte_id, moneda, indice, cuenta_id, saldo, sal, hoja_hash)
                     SELECT %L, 'USD', (row_number() OVER (ORDER BY cuenta_ifpe_id)) - 1, cuenta_ifpe_id, saldo_disponible,
                            repeat('07', 32),
                            encode(sha256(convert_to('SC-POR-v1:divisa', 'UTF8') || '\x00'::bytea || convert_to('USD', 'UTF8')
                                   || '\x00'::bytea || uuid_send(cuenta_ifpe_id) || '\x0000000000000000'::bytea
                                   || int8send((saldo_disponible * 100000000)::bigint) || decode(repeat(%L, 32), 'hex')), 'hex')
                       FROM ifpe.cuentas_divisas WHERE saldo_disponible > 0$q$, id, sal_del_hash)
$$;

-- Una hoja en dólares con su hash ya calculado.
CREATE FUNCTION pg_temp.hoja_sql(corte TEXT, indice INT, cuenta TEXT, saldo TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_hojas_divisas (corte_id, moneda, indice, cuenta_id, saldo, sal, hoja_hash)
                     VALUES (%L, 'USD', %s, %L, %s, repeat('07', 32), %L)$q$,
                  corte, indice, cuenta, saldo, pg_temp.hoja_usd(cuenta::uuid, saldo::numeric, repeat('07', 32)))
$$;

CREATE FUNCTION pg_temp.total_mxn(n TEXT) RETURNS NUMERIC LANGUAGE sql AS $$
    SELECT saldo_disponible + saldo_bloqueado + saldo_comprometido FROM ifpe.cuentas WHERE id = pg_temp.mxn(n)
$$;

-- La cadena del ledger en dólares: cada hash es el de su contenido y apunta al anterior.
CREATE FUNCTION pg_temp.cadena_usd_integra() RETURNS BOOLEAN LANGUAGE sql AS $$
    SELECT coalesce(bool_and(ok), TRUE)
      FROM (SELECT t.tx_hash = nucleo.sha256_hex(ifpe.payload_canonico_divisas(t))
                   AND t.hash_anterior = coalesce(lag(t.tx_hash) OVER (ORDER BY t.secuencia), nucleo.hash_genesis()) AS ok
              FROM ifpe.transacciones_divisas t) x
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana y Beto verificados, Carla sin verificar; las reservas y las bóvedas
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana',  'Prueba', 'ana@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.reserva_divisas (id, institucion, numero_cuenta) VALUES
  ('e1000000-0000-0000-0000-0000000000e1', 'Banco Custodio USD', 'SC-USD-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020'),
  ('1c000000-0000-0000-0000-00000000001c', 'c0000000-0000-0000-0000-00000000000c', '646180157000000033');

-- Depósitos SPEI de 20 000 para Ana y 5 000 para Beto (como sc_spei).
CREATE FUNCTION pg_temp.depositar(n TEXT, monto NUMERIC, rastreo TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_spei',
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, monto, pg_temp.mxn(n)),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto, clave_idempotencia,
                                                 referencia_externa)
                VALUES (%L, 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'NOMINA', %L, %L)$q$,
             md5(rastreo)::uuid, pg_temp.mxn(n), monto, 'spei:40012:20261201:' || rastreo, '40012:20261201:' || rastreo),
      'RESET ROLE',
      format($q$INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                               monto, nombre_ordenante, cuenta_ordenante, rfc_curp_ordenante, concepto, estado,
                                               transaccion_id, origen, raw_payload)
                SELECT '40012', %L, '2026-12-01', c.clabe, c.id, %s, 'Carlos Remitente', '012180009876543210',
                       'RECC800101AAA', 'NOMINA', 'ABONADO', %L, 'WEBHOOK', '{}'
                  FROM ifpe.cuentas c WHERE c.id = %L$q$, rastreo, monto, md5(rastreo)::uuid, pg_temp.mxn(n))]
$$;
SELECT pg_temp.debe_pasar('un depósito SPEI de 20 000 para Ana', pg_temp.depositar('Ana', 20000, 'FX0001'));
SELECT pg_temp.debe_pasar('un depósito SPEI de 5 000 para Beto', pg_temp.depositar('Beto', 5000, 'FX0002'));

-- -----------------------------------------------------------------------------
-- 1. El tipo de cambio de referencia
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('USD a 18.4500 MXN, 30 puntos base por lado, cotizaciones de 30 segundos, simulado', (
  SELECT tasa_media = 18.4500 AND diferencial_pb = 30 AND vigencia_cotizacion_seg = 30 AND antiguedad_maxima_seg = 300
         AND fuente = 'SIMULADO' AND operable FROM ifpe.tasas_cambio WHERE moneda = 'USD')
  AND (SELECT count(*) = 1 FROM ifpe.tasas_cambio));
SELECT pg_temp.exigir('la custodia y el pasivo en dólares nacen en cero, y el ledger en su génesis', (
  SELECT pasivo_clientes = 0 AND activo_reserva = 0 FROM ifpe.estado_reserva_divisas WHERE moneda = 'USD')
  AND (SELECT ultima_secuencia = 0 AND ultimo_hash = nucleo.hash_genesis() FROM ifpe.ledger_divisas_cabeza));

SELECT pg_temp.debe_fallar('una media con más de cuatro decimales',
  ARRAY[$q$UPDATE ifpe.tasas_cambio SET tasa_media = 18.45001 WHERE moneda = 'USD'$q$], 'tasas_cambio_tasa_media_check');
SELECT pg_temp.debe_fallar('un diferencial de cero',
  ARRAY[$q$UPDATE ifpe.tasas_cambio SET diferencial_pb = 0 WHERE moneda = 'USD'$q$], 'tasas_cambio_diferencial_pb_check');
SELECT pg_temp.debe_fallar('una cotización de más de dos minutos',
  ARRAY[$q$UPDATE ifpe.tasas_cambio SET vigencia_cotizacion_seg = 600 WHERE moneda = 'USD'$q$],
  'tasas_cambio_vigencia_cotizacion_seg_check');
SELECT pg_temp.debe_fallar('otra divisa', ARRAY[
  $q$INSERT INTO ifpe.tasas_cambio (moneda, tasa_media, diferencial_pb, vigencia_cotizacion_seg, fuente)
     VALUES ('EUR', 20.1000, 30, 30, 'SIMULADO')$q$], 'tasas_cambio_moneda_check');
SELECT pg_temp.debe_fallar('sc_divisas no cambia el tipo de cambio', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$UPDATE ifpe.tasas_cambio SET tasa_media = 10 WHERE moneda = 'USD'$q$], 'permission denied');

-- -----------------------------------------------------------------------------
-- 2. Las cotizaciones
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('una cotización para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000001', 'Ana'));
SELECT pg_temp.exigir('la base de datos la fija: media, venta = ⌈media·1.003⌉, compra = ⌊media·0.997⌋, 30 segundos', (
  SELECT tasa_media = 18.4500 AND tasa_venta = 18.5054 AND tasa_compra = 18.3946 AND diferencial_pb = 30
         AND fuente = 'SIMULADO' AND vence_en = emitida_en + interval '30 seconds'
         AND emitida_en BETWEEN now() AND clock_timestamp()
    FROM ifpe.cotizaciones_divisas WHERE id = '9a000000-0000-0000-0000-000000000001'));
SELECT pg_temp.debe_fallar('sc_divisas no escribe las tasas de una cotización', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$INSERT INTO ifpe.cotizaciones_divisas (cliente_id, tasa_media) VALUES ('a0000000-0000-0000-0000-00000000000a', 1)$q$],
  'permission denied');
SELECT pg_temp.exigir_y_deshacer('lo que mande el dueño del esquema tampoco cuenta: la cotización es la de la tasa', ARRAY[
  $q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id, tasa_media, tasa_compra, tasa_venta, diferencial_pb, fuente,
                                            tasa_en, emitida_en, vence_en)
     VALUES ('9a000000-0000-0000-0000-0000000000ff', 'a0000000-0000-0000-0000-00000000000a', 1, 0.5, 2, 500, 'ORACULO',
             now() - interval '1 day', now() - interval '1 day', now() + interval '1 day')$q$],
  $q$SELECT tasa_media = 18.4500 AND tasa_venta = 18.5054 AND tasa_compra = 18.3946 AND fuente = 'SIMULADO'
            AND vence_en = emitida_en + interval '30 seconds'
       FROM ifpe.cotizaciones_divisas WHERE id = '9a000000-0000-0000-0000-0000000000ff'$q$);
SELECT pg_temp.exigir_y_deshacer('con otra media y otro diferencial, otras tasas (al cuarto decimal, siempre a favor del banco)', ARRAY[
  $q$UPDATE ifpe.tasas_cambio SET tasa_media = 17.3333, diferencial_pb = 25 WHERE moneda = 'USD'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fe', 'Ana'),
  $q$SELECT tasa_venta = 17.3767 AND tasa_compra = 17.2899
       FROM ifpe.cotizaciones_divisas WHERE id = '9a000000-0000-0000-0000-0000000000fe'$q$);
SELECT pg_temp.debe_fallar('unas tasas que no son las de su fórmula', ARRAY[
  'ALTER TABLE ifpe.cotizaciones_divisas DISABLE TRIGGER trg_ifpe_cotizaciones_cotizar',
  $q$INSERT INTO ifpe.cotizaciones_divisas (cliente_id, tasa_media, tasa_compra, tasa_venta, diferencial_pb, fuente,
                                            tasa_en, emitida_en, vence_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 18.4500, 18.3946, 18.5000, 30, 'SIMULADO', now(), now(),
             now() + interval '30 seconds')$q$], 'ck_cotizacion_tasas');
SELECT pg_temp.debe_fallar('el tipo de cambio fuera de operación no cotiza', ARRAY[
  $q$UPDATE ifpe.tasas_cambio SET operable = FALSE WHERE moneda = 'USD'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fd', 'Ana'), 'SC_FX_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('una tasa del oráculo más vieja que su antigüedad máxima no cotiza', ARRAY[
  $q$UPDATE ifpe.tasas_cambio SET fuente = 'ORACULO', tasa_en = now() - interval '10 minutes' WHERE moneda = 'USD'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fc', 'Ana'), 'SC_FX_NO_DISPONIBLE');
SELECT pg_temp.exigir_y_deshacer('una tasa fresca del oráculo cotiza, con su fuente', ARRAY[
  $q$UPDATE ifpe.tasas_cambio SET fuente = 'ORACULO', tasa_en = now() - interval '1 minute' WHERE moneda = 'USD'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fb', 'Ana'),
  $q$SELECT fuente = 'ORACULO' FROM ifpe.cotizaciones_divisas WHERE id = '9a000000-0000-0000-0000-0000000000fb'$q$);
SELECT pg_temp.debe_fallar('una cotización no se corrige',
  ARRAY[$q$UPDATE ifpe.cotizaciones_divisas SET vence_en = now() + interval '1 hour'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM ifpe.cotizaciones_divisas$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_pasar('una cotización para Beto', pg_temp.cotizar('9b000000-0000-0000-0000-000000000001', 'Beto'));
SELECT pg_temp.exigir('cada cliente lee solo sus cotizaciones', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT string_agg(id::text, '','') FROM ifpe.cotizaciones_divisas')
    = '9a000000-0000-0000-0000-000000000001'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT string_agg(id::text, '','') FROM ifpe.cotizaciones_divisas')
    = '9b000000-0000-0000-0000-000000000001'));

-- De aquí en adelante, cotizaciones de dos minutos: una máquina lenta no vence las de la suite.
UPDATE ifpe.tasas_cambio SET vigencia_cotizacion_seg = 120 WHERE moneda = 'USD';

-- -----------------------------------------------------------------------------
-- 3. La cuenta en dólares
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('ligada a la bóveda de otro cliente', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  format($q$INSERT INTO ifpe.cuentas_divisas (cliente_id, cuenta_ifpe_id) VALUES (%L, %L)$q$, pg_temp.cli('Ana'),
         pg_temp.mxn('Beto'))], 'SC_CONVERSION_INCOHERENTE');
SELECT pg_temp.debe_fallar('con saldo al nacer', ARRAY[
  format($q$INSERT INTO ifpe.cuentas_divisas (cliente_id, cuenta_ifpe_id, saldo_disponible) VALUES (%L, %L, 5)$q$,
         pg_temp.cli('Ana'), pg_temp.mxn('Ana'))], 'SC_SALDO_SIN_LEDGER');
SELECT pg_temp.debe_pasar('la cuenta en dólares de Ana, en cero', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  format($q$INSERT INTO ifpe.cuentas_divisas (id, cliente_id, cuenta_ifpe_id) VALUES (%L, %L, %L)$q$,
         pg_temp.usd('Ana'), pg_temp.cli('Ana'), pg_temp.mxn('Ana')),
  'RESET ROLE']);
SELECT pg_temp.debe_fallar('otra cuenta en dólares para Ana', ARRAY[
  format($q$INSERT INTO ifpe.cuentas_divisas (cliente_id, cuenta_ifpe_id) VALUES (%L, %L)$q$, pg_temp.cli('Ana'),
         pg_temp.mxn('Ana'))], 'ux_ifpe_cuentas_divisas_cliente');
SELECT pg_temp.debe_fallar('nunca cambia de dueño', ARRAY[
  format($q$UPDATE ifpe.cuentas_divisas SET cliente_id = %L WHERE id = %L$q$, pg_temp.cli('Beto'), pg_temp.usd('Ana'))],
  'SC_CUENTA_INMUTABLE');
SELECT pg_temp.debe_fallar('dólares sin su ledger (con su custodia: la reserva cuadra, el ledger no)', ARRAY[
  format($q$UPDATE ifpe.cuentas_divisas SET saldo_disponible = 10 WHERE id = %L$q$, pg_temp.usd('Ana')),
  $q$UPDATE ifpe.reserva_divisas SET saldo = 10 WHERE id = 'e1000000-0000-0000-0000-0000000000e1'$q$],
  'SC_SALDO_SIN_LEDGER');
SELECT pg_temp.debe_fallar('dólares con su ledger pero sin custodia: la reserva no cuadra', ARRAY[
  format($q$UPDATE ifpe.cuentas_divisas SET saldo_disponible = 10 WHERE id = %L$q$, pg_temp.usd('Ana')),
  format($q$INSERT INTO ifpe.saldos_divisas_ledger (cuenta_divisas_id, disponible) VALUES (%L, 10)$q$, pg_temp.usd('Ana'))],
  'SC_RESERVA_100');

SELECT pg_temp.debe_pasar('sin un solo movimiento en dólares, un corte puede no llevar su árbol (como los de antes de 0030)',
  pg_temp.corte('ce000000-0000-0000-0000-000000000010', ARRAY[]::text[]));
SELECT pg_temp.debe_fallar('un árbol en dólares vacío con otra raíz',
  pg_temp.corte('ce000000-0000-0000-0000-000000000011', ARRAY[pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000011', 0, '0')]),
  'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_pasar('uno vacío, con la raíz vacía SHA256("SC-POR-v1:vacio") y el ancla en la génesis',
  pg_temp.corte('ce000000-0000-0000-0000-000000000012', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000012', 0, '0',
                      raiz => '05631a395df54919f9e3c5861adc71ec82eb883513c53c3fea2ce14d7998e89d')]));

-- -----------------------------------------------------------------------------
-- 4. Ana compra dólares: 1 000.00 MXN a 18.5054
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('su cotización', pg_temp.cotizar('9a000000-0000-0000-0000-000000000002', 'Ana'));
-- La suite es una sola transacción y la versión sube una vez por transacción (ya subió con el
-- depósito): se olvida esa marca para ver la de la conversión.
ALTER TABLE ifpe.cuentas DISABLE TRIGGER trg_ifpe_cuentas_seq;
UPDATE ifpe.cuentas SET seq_xact = NULL;
ALTER TABLE ifpe.cuentas ENABLE TRIGGER trg_ifpe_cuentas_seq;
CREATE TEMP TABLE antes AS SELECT seq FROM ifpe.cuentas WHERE id = '1a000000-0000-0000-0000-00000000001a';
SELECT pg_temp.debe_pasar('1 000.00 MXN a 18.5054: 54.03 USD (⌊5 403.83⌋ centavos)',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-000000000001', '9a000000-0000-0000-0000-000000000002',
                    1000.00, 54.03));
SELECT pg_temp.exigir('la bóveda: 19 000 en pesos y 54.03 dólares; la versión subió una vez', (
  SELECT saldo_disponible = 19000 AND seq = (SELECT seq FROM antes) + 1 FROM ifpe.cuentas WHERE id = pg_temp.mxn('Ana'))
  AND (SELECT saldo_disponible = 54.03 FROM ifpe.cuentas_divisas WHERE id = pg_temp.usd('Ana')));
SELECT pg_temp.exigir('las reservas: la de pesos bajó 1 000 y la custodia en dólares subió 54.03, ambas al 100 %', (
  SELECT saldo = 24000 FROM ifpe.reserva_custodia WHERE id = 'e0000000-0000-0000-0000-00000000000e')
  AND (SELECT saldo = 54.03 FROM ifpe.reserva_divisas WHERE id = 'e1000000-0000-0000-0000-0000000000e1')
  AND (SELECT pasivo_clientes = 54.03 AND activo_reserva = 54.03 FROM ifpe.estado_reserva_divisas)
  AND (SELECT pasivo_clientes = activo_reserva AND pasivo_clientes = 24000 FROM ifpe.estado_reserva));
SELECT pg_temp.exigir('la conversión: la venta de la cotización, la media, y 3.1465 MXN de diferencial (1 000 − 54.03 × 18.45)', (
  SELECT sentido = 'MXN_A_USD' AND tasa = 18.5054 AND tasa_media = 18.4500 AND diferencial_pb = 30 AND monto_mxn = 1000
         AND monto_usd = 54.03 AND costo_diferencial = 3.1465 AND creado_en BETWEEN now() AND clock_timestamp()
    FROM ifpe.conversiones_divisas WHERE id = 'c1000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('sus dos movimientos: COMPRA_DIVISAS en pesos (con su conversión) y en dólares (secuencia 1, génesis)', (
  SELECT tipo = 'COMPRA_DIVISAS' AND monto = 1000 AND cuenta_origen_id = pg_temp.mxn('Ana')
         AND ref_movimiento_espejo = 'c1000000-0000-0000-0000-000000000001'
    FROM ifpe.transacciones WHERE id = md5('c1000000-0000-0000-0000-000000000001:mxn')::uuid)
  AND (SELECT tipo = 'COMPRA_DIVISAS' AND monto = 54.03 AND secuencia = 1 AND hash_anterior = nucleo.hash_genesis()
              AND tx_hash = nucleo.sha256_hex(ifpe.payload_canonico_divisas(t))
         FROM ifpe.transacciones_divisas t WHERE conversion_id = 'c1000000-0000-0000-0000-000000000001')
  AND (SELECT ultima_secuencia = 1 AND ultimo_hash = (SELECT tx_hash FROM ifpe.transacciones_divisas WHERE secuencia = 1)
         FROM ifpe.ledger_divisas_cabeza));
SELECT pg_temp.exigir('PLD la evaluó en línea en el canal COMPRA_DIVISAS (SALIDA), y cuenta para la velocidad', (
  SELECT count(*) = 1 AND bool_and(canal = 'COMPRA_DIVISAS' AND sentido = 'SALIDA' AND entidad = 'IFPE' AND monto = 1000
                                   AND origen = 'EN_LINEA' AND resultado = 'PERMITIDA')
    FROM aml.evaluaciones WHERE transaccion_id = md5('c1000000-0000-0000-0000-000000000001:mxn')::uuid)
  AND (SELECT count(*) = 1 FROM aml.movimientos_cliente(pg_temp.cli('Ana'), now() - interval '1 day',
                                                         clock_timestamp() + interval '1 day', NULL)
        WHERE canal = 'COMPRA_DIVISAS' AND sentido = 'SALIDA' AND monto = 1000));

-- -----------------------------------------------------------------------------
-- 5. Ana vende dólares: 20.00 USD a 18.3946
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('otra cotización para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000003', 'Ana'));
SELECT pg_temp.debe_pasar('20.00 USD a 18.3946: 367.89 MXN (⌊367.892⌋)',
  pg_temp.convertir('Ana', 'USD_A_MXN', 'c1000000-0000-0000-0000-000000000002', '9a000000-0000-0000-0000-000000000003',
                    367.89, 20.00));
SELECT pg_temp.exigir('19 367.89 en pesos, 34.03 dólares y su custodia; 1.11 MXN de diferencial (20 × 18.45 − 367.89)', (
  SELECT saldo_disponible = 19367.89 FROM ifpe.cuentas WHERE id = pg_temp.mxn('Ana'))
  AND (SELECT saldo_disponible = 34.03 FROM ifpe.cuentas_divisas WHERE id = pg_temp.usd('Ana'))
  AND (SELECT saldo = 34.03 FROM ifpe.reserva_divisas)
  AND (SELECT costo_diferencial = 1.11 AND tasa = 18.3946 FROM ifpe.conversiones_divisas
        WHERE id = 'c1000000-0000-0000-0000-000000000002'));
SELECT pg_temp.exigir('la venta no pasa por PLD (dinero del cliente que regresa); el ledger en dólares sigue encadenado', (
  SELECT count(*) = 0 FROM aml.evaluaciones WHERE transaccion_id = md5('c1000000-0000-0000-0000-000000000002:mxn')::uuid)
  AND (SELECT tipo = 'VENTA_DIVISAS' AND secuencia = 2 FROM ifpe.transacciones_divisas
        WHERE conversion_id = 'c1000000-0000-0000-0000-000000000002')
  AND pg_temp.cadena_usd_integra());

-- -----------------------------------------------------------------------------
-- 6. Lo que no convierte
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('una cotización vigente más para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000004', 'Ana'));
SELECT pg_temp.debe_fallar('una cotización ya usada',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a1', '9a000000-0000-0000-0000-000000000002',
                    100.00, 5.40), 'ux_ifpe_conversiones_cotizacion');
SELECT pg_temp.debe_pasar('una cotización de hace dos minutos', pg_temp.cotizacion_pasada('9a000000-0000-0000-0000-0000000000e1', 'Ana'));
SELECT pg_temp.debe_fallar('una cotización vencida',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a2', '9a000000-0000-0000-0000-0000000000e1',
                       100.00, 5.40), 'SC_FX_COTIZACION_VENCIDA');
SELECT pg_temp.debe_fallar('la cotización de otro cliente',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a3', '9b000000-0000-0000-0000-000000000001',
                    100.00, 5.40), 'SC_CONVERSION_INCOHERENTE');
SELECT pg_temp.debe_fallar('a la media en lugar de la venta (con sus importes)',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a4', '9a000000-0000-0000-0000-000000000004',
                    100.00, 5.42, tasa => 18.4500, costo => 0.001), 'SC_CONVERSION_INCOHERENTE');
SELECT pg_temp.debe_fallar('un centavo de más para el cliente (5.41 en lugar de ⌊540.38⌋ = 5.40)',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a5', '9a000000-0000-0000-0000-000000000004',
                    100.00, 5.41), 'ck_ifpe_conversiones_importes');
SELECT pg_temp.debe_fallar('un costo del diferencial que no es el exacto',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a6', '9a000000-0000-0000-0000-000000000004',
                    100.00, 5.40, costo => 0.38), 'ck_ifpe_conversiones_importes');
SELECT pg_temp.debe_fallar('fracciones de centavo',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a7', '9a000000-0000-0000-0000-000000000004',
                    100.005, 5.40), 'conversiones_divisas_monto_mxn_check');
SELECT pg_temp.debe_fallar('más dólares de los que tiene (34.03)',
  pg_temp.convertir('Ana', 'USD_A_MXN', 'c1000000-0000-0000-0000-0000000000a8', '9a000000-0000-0000-0000-000000000004',
                    1839.46, 100.00), 'ck_ifpe_cuentas_divisas_saldo');
SELECT pg_temp.debe_fallar('más pesos de los que tiene',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000a9', '9a000000-0000-0000-0000-000000000004',
                    50000.00, 2701.91), 'ck_ifpe_cuentas_saldo_disponible_no_negativo');
SELECT pg_temp.debe_fallar('un movimiento en dólares que no es el de la conversión',
  pg_temp.convertir('Ana', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000aa', '9a000000-0000-0000-0000-000000000004',
                    100.00, 5.40, usd_movimiento => 5.39), 'SC_CONVERSION_INCOHERENTE');
SELECT pg_temp.debe_fallar('un movimiento COMPRA_DIVISAS en pesos sin su conversión', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'COMPRA_DIVISAS', 10, 'fa000000-0000-0000-0000-000000000001',
                             'fx:huerfano', '{}'::jsonb)$q$,
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 10 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 10 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, ref_movimiento_espejo)
     VALUES ('fa000000-0000-0000-0000-000000000001', 'COMPRA_DIVISAS', '1a000000-0000-0000-0000-00000000001a',
             'e0000000-0000-0000-0000-00000000000e', 10, 'fx:huerfano', 'fa000000-0000-0000-0000-0000000000ff')$q$],
  'SC_DIVISAS_SIN_CONVERSION');
SELECT pg_temp.debe_fallar('dólares sin su conversión', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  format($q$UPDATE ifpe.cuentas_divisas SET saldo_disponible = saldo_disponible + 1 WHERE id = %L$q$, pg_temp.usd('Ana')),
  $q$UPDATE ifpe.reserva_divisas SET saldo = saldo + 1 WHERE id = 'e1000000-0000-0000-0000-0000000000e1'$q$,
  format($q$INSERT INTO ifpe.transacciones_divisas (id, tipo, cuenta_divisas_id, reserva_id, monto, conversion_id,
                                                     clave_idempotencia)
            VALUES ('fb000000-0000-0000-0000-000000000001', 'COMPRA_DIVISAS', %L, 'e1000000-0000-0000-0000-0000000000e1', 1,
                    'fb000000-0000-0000-0000-0000000000ff', 'fx:huerfano-usd')$q$, pg_temp.usd('Ana'))],
  'fk_ifpe_tx_divisas_conversion');
SELECT pg_temp.debe_fallar('Carla, sin verificar, no convierte', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id) VALUES ('9c000000-0000-0000-0000-000000000001',
                                                                   'c0000000-0000-0000-0000-00000000000c')$q$,
  'RESET ROLE']
  || pg_temp.convertir('Carla', 'USD_A_MXN', 'c1000000-0000-0000-0000-0000000000ab', '9c000000-0000-0000-0000-000000000001',
                       18.39, 1.00), 'row-level security');
SELECT pg_temp.debe_fallar('sc_mercado no escribe un movimiento de una conversión', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, ref_movimiento_espejo)
     VALUES (gen_random_uuid(), 'VENTA_DIVISAS', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
             10, 'fx:mercado', gen_random_uuid())$q$], 'row-level security');
SELECT pg_temp.debe_fallar('ni sc_divisas otro movimiento: un depósito', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia)
     VALUES (gen_random_uuid(), 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
             10, 'fx:deposito')$q$], 'row-level security');
SELECT pg_temp.debe_fallar('sc_divisas no evalúa una compra del mercado', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  $q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'COMPRA_MERCADO', 10, gen_random_uuid(), 'x', '{}')$q$],
  'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.debe_fallar('ni sc_mercado una compra de dólares', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'COMPRA_DIVISAS', 10, gen_random_uuid(), 'x', '{}')$q$],
  'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.debe_fallar('el cliente no escribe una conversión', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$INSERT INTO ifpe.conversiones_divisas (id) VALUES (gen_random_uuid())$q$], 'permission denied');
SELECT pg_temp.debe_fallar('un movimiento en dólares no se corrige',
  ARRAY[$q$UPDATE ifpe.transacciones_divisas SET monto = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM ifpe.transacciones_divisas$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se trunca', ARRAY[$q$TRUNCATE ifpe.transacciones_divisas CASCADE$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('una conversión no se corrige',
  ARRAY[$q$UPDATE ifpe.conversiones_divisas SET costo_diferencial = 0$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir_y_deshacer('un monto alterado por fuera rompe la cadena en dólares', ARRAY[
  'ALTER TABLE ifpe.transacciones_divisas DISABLE TRIGGER trg_ifpe_tx_divisas_inmutable',
  $q$UPDATE ifpe.transacciones_divisas SET monto = 54.04 WHERE secuencia = 1$q$],
  'SELECT NOT pg_temp.cadena_usd_integra()');

-- Beto: compra 100 USD y queda congelado: ya no convierte en ningún sentido (el error constante).
SELECT pg_temp.debe_pasar('otra cotización para Beto', pg_temp.cotizar('9b000000-0000-0000-0000-000000000002', 'Beto'));
SELECT pg_temp.debe_pasar('Beto compra 2 000.00 MXN a 18.5054: 108.07 USD',
  pg_temp.convertir('Beto', 'MXN_A_USD', 'c1000000-0000-0000-0000-000000000003', '9b000000-0000-0000-0000-000000000002',
                       2000.00, 108.07));
SELECT pg_temp.debe_pasar('Beto queda congelado', ARRAY[
  $q$SELECT aml.congelar('b0000000-0000-0000-0000-00000000000b', 'AUTOMATICO', NULL, NULL, 100,
                         'Congelamiento de prueba de las conversiones', NULL)$q$]);
SELECT pg_temp.debe_pasar('una cotización más para Beto (informativa: sigue permitida)',
  pg_temp.cotizar('9b000000-0000-0000-0000-000000000003', 'Beto'));
SELECT pg_temp.debe_fallar('congelado, no compra dólares',
  pg_temp.convertir('Beto', 'MXN_A_USD', 'c1000000-0000-0000-0000-0000000000b1', '9b000000-0000-0000-0000-000000000003',
                    100.00, 5.40), 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('ni los vende',
  pg_temp.convertir('Beto', 'USD_A_MXN', 'c1000000-0000-0000-0000-0000000000b2', '9b000000-0000-0000-0000-000000000003',
                    183.94, 10.00), 'SC_OPERACION_NO_DISPONIBLE');

-- -----------------------------------------------------------------------------
-- 7. La actividad del cliente
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana ve su compra y su venta de dólares, en Operaciones, con los dólares y la tasa', (
  pg_temp.leer(pg_temp.cli('Ana')::text, $q$
    SELECT string_agg(format('%s/%s/%s/%s/%s/%s/%s', categoria, tipo, sentido, monto, divisa, monto_divisa, tasa_cambio),
                      ' ' ORDER BY secuencia)
      FROM ifpe.v_actividad WHERE conversion_id IS NOT NULL$q$)
  = 'OPERACIONES/CAMBIO_A_USD/SALIDA/1000.00000000/USD/54.03000000/18.50540000 '
    'OPERACIONES/CAMBIO_A_MXN/ENTRADA/367.89000000/USD/20.00000000/18.39460000'));
SELECT pg_temp.exigir('y sigue cuadrando con su efectivo en pesos', (
  pg_temp.leer(pg_temp.cli('Ana')::text, $q$
    SELECT sum(CASE sentido WHEN 'ENTRADA' THEN monto ELSE -monto END)::text FROM ifpe.v_actividad$q$)::numeric
  = pg_temp.total_mxn('Ana')));
SELECT pg_temp.exigir('cada cliente ve solo sus conversiones y su cuenta en dólares', (
  pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM ifpe.conversiones_divisas') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT string_agg(saldo_disponible::text, '','') FROM ifpe.cuentas_divisas')
      = '108.07000000'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM ifpe.transacciones_divisas') = '2'
  AND pg_temp.leer(pg_temp.cli('Beto')::text,
                   'SELECT count(*)::text FROM ifpe.v_actividad WHERE conversion_id IS NOT NULL') = '1'));

-- -----------------------------------------------------------------------------
-- 8. Proof of Reserve: el árbol en dólares
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la hoja en dólares: el vector de referencia (también en Rust y en el navegador)',
  pg_temp.hoja_usd('1a000000-0000-0000-0000-00000000001a', 34.03, repeat('07', 32))
  = '3c377700a6e100e382c8196889cd662000db3e75870cbe0e2475c4b8b65b57e9');
SELECT pg_temp.debe_fallar('con movimientos en dólares, un corte sin su árbol',
  pg_temp.corte('ce000000-0000-0000-0000-000000000001', ARRAY[]::text[]), 'SC_CORTE_INCOMPLETO');
SELECT pg_temp.debe_fallar('un árbol al que le falta una cuenta',
  pg_temp.corte('ce000000-0000-0000-0000-000000000002', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000002', 1, '34.03', reserva => '34.03'),
    $q$INSERT INTO ifpe.cortes_reserva_hojas_divisas (corte_id, moneda, indice, cuenta_id, saldo, sal, hoja_hash)
       VALUES ('ce000000-0000-0000-0000-000000000002', 'USD', 0, '1a000000-0000-0000-0000-00000000001a', 34.03,
               repeat('07', 32), '3c377700a6e100e382c8196889cd662000db3e75870cbe0e2475c4b8b65b57e9')$q$]),
  'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('un pasivo distinto de la custodia',
  pg_temp.corte('ce000000-0000-0000-0000-000000000003', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000003', 2, '142.10', reserva => '142.11')]), 'ck_cortes_divisas_100');
SELECT pg_temp.debe_fallar('un ancla que no es la cabeza del ledger en dólares',
  pg_temp.corte('ce000000-0000-0000-0000-000000000004', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000004', 2, '142.10', secuencia => 'l.ultima_secuencia - 1'),
    pg_temp.hojas_usd('ce000000-0000-0000-0000-000000000004')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('un total que no es el pasivo en dólares',
  pg_temp.corte('ce000000-0000-0000-0000-000000000005', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000005', 2, '142.11'),
    pg_temp.hojas_usd('ce000000-0000-0000-0000-000000000005')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('unas hojas con otros saldos (y la misma suma)',
  pg_temp.corte('ce000000-0000-0000-0000-000000000013', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000013', 2, '142.10'),
    pg_temp.hoja_sql('ce000000-0000-0000-0000-000000000013', 0, '1a000000-0000-0000-0000-00000000001a', '34.04'),
    pg_temp.hoja_sql('ce000000-0000-0000-0000-000000000013', 1, '1b000000-0000-0000-0000-00000000001b', '108.06')]),
  'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('una hoja cuyo hash no es el de su contenido',
  pg_temp.corte('ce000000-0000-0000-0000-000000000006', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000006', 2, '142.10'),
    pg_temp.hojas_usd('ce000000-0000-0000-0000-000000000006', sal_del_hash => '08')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_pasar('el corte con su árbol en dólares: Ana (34.03) y Beto (108.07), con la custodia (142.10)',
  pg_temp.corte('ce000000-0000-0000-0000-000000000007', ARRAY[
    pg_temp.arbol_usd('ce000000-0000-0000-0000-000000000007', 2, '142.10'),
    pg_temp.hojas_usd('ce000000-0000-0000-0000-000000000007')]));
SELECT pg_temp.exigir('compromete cada saldo en dólares con la bóveda MXN de su cliente, y su ancla', (
  SELECT array_agg(cuenta_id::text || ':' || saldo::text ORDER BY indice)
         = ARRAY['1a000000-0000-0000-0000-00000000001a:34.03000000', '1b000000-0000-0000-0000-00000000001b:108.07000000']
    FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = 'ce000000-0000-0000-0000-000000000007')
  AND (SELECT secuencia_ledger = 3 AND total_pasivo = 142.10 AND total_reserva = 142.10
         FROM ifpe.cortes_reserva_divisas WHERE corte_id = 'ce000000-0000-0000-0000-000000000007'));
SELECT pg_temp.debe_fallar('un árbol publicado no se corrige',
  ARRAY[$q$UPDATE ifpe.cortes_reserva_divisas SET total_pasivo = 0$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni sus hojas', ARRAY[$q$DELETE FROM ifpe.cortes_reserva_hojas_divisas$q$], 'SC_LEDGER_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 9. Privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('RLS en lo del cliente; sc_cliente solo lee', (
  SELECT bool_and(relrowsecurity) FROM pg_class
   WHERE oid IN ('ifpe.cuentas_divisas'::regclass, 'ifpe.cotizaciones_divisas'::regclass,
                 'ifpe.conversiones_divisas'::regclass, 'ifpe.transacciones_divisas'::regclass))
  AND NOT EXISTS (SELECT 1 FROM information_schema.role_table_grants
                   WHERE grantee = 'sc_cliente' AND table_schema = 'ifpe' AND privilege_type <> 'SELECT'
                     AND table_name IN ('tasas_cambio', 'cuentas_divisas', 'conversiones_divisas', 'transacciones_divisas',
                                        'cotizaciones_divisas')));
SELECT pg_temp.exigir('solo sc_divisas mueve dólares (y el auditor publica cortes)', (
  SELECT array_agg(DISTINCT grantee::text ORDER BY grantee::text) = ARRAY['sc_divisas']
    FROM (SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_table_grants
          UNION ALL
          SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_column_grants) g
   WHERE table_schema = 'ifpe' AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE') AND grantee LIKE 'sc\_%'
     AND table_name IN ('cuentas_divisas', 'reserva_divisas', 'transacciones_divisas', 'conversiones_divisas',
                        'cotizaciones_divisas'))
  AND NOT EXISTS (SELECT 1 FROM information_schema.role_column_grants
                   WHERE table_schema = 'ifpe' AND table_name = 'tasas_cambio' AND grantee LIKE 'sc\_%'
                     AND privilege_type <> 'SELECT'));

\o
\echo tests/db/0030_divisas_usd.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
