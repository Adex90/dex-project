-- =============================================================================
--  Pruebas de la migración 0036 (oro asignado en un fideicomiso, comisión de
--  custodia, lotes fiscales, pago SPEI con oro y tesorería de personas morales).
--  Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0036_fideicomiso_oro_y_b2b.sql
--
--  Lo que la base de datos garantiza:
--  - el precio del oro: cuatro decimales, diferencial acotado, solo el dueño
--    del esquema lo cambia; uno del oráculo viejo o uno no operable no cotiza;
--    la cotización la fija la base de datos, la escriba quien la escriba;
--  - el fideicomiso y sus lingotes: contrato irrevocable de administración y
--    custodia, que no cambia de fiduciaria ni de folio; lingotes de ley 999.9
--    con número de serie, refinador y peso fino que no cambian, que entran en
--    custodia una vez y salen una vez; nadie los borra;
--  - el respaldo: Σ oro de los clientes = Σ reserva en oro al COMMIT
--    (SC_RESERVA_ORO_100) y la reserva de cada fideicomiso nunca excede el peso
--    de sus lingotes en custodia (SC_LINGOTES_RESPALDO_100);
--  - la cuenta en oro: ligada a la bóveda MXN de su cliente, nace en cero, su
--    saldo es el que su ledger justifica; el ledger del oro, encadenado
--    (SC-ORO-v1) e inmutable; el depósito y el retiro de lingotes, solo del
--    dueño del esquema;
--  - la conversión: con los precios de una cotización vigente del cliente,
--    usada una vez, lo recibido redondeado hacia abajo (al µg o al centavo) y
--    el costo del diferencial exacto; en la misma transacción que sus dos
--    movimientos; sin KYC o congelado, no se convierte;
--  - la transferencia entre clientes: sin comisión, las dos partes con KYC,
--    valuada al precio medio vigente, con las dos partes evaluadas por PLD
--    (entidad ORO); un cliente congelado no envía oro pero sí lo recibe;
--  - el pago SPEI con oro: la venta exacta y su orden SPEI, juntas;
--  - la comisión de custodia: puntos base anuales sobre el saldo de cierre de
--    cada día del mes (Ciudad de México), un cobro por mes cerrado, en oro;
--  - los lotes fiscales: costo promedio ponderado exacto y la ganancia o
--    pérdida de cada enajenación, escritos solo por los triggers, cuadrados con
--    la cuenta al COMMIT;
--  - el Proof of Reserve: cada corte compromete las cuentas en oro, la reserva,
--    la lista de lingotes en custodia (su hash de inventario) y el ancla del
--    ledger del oro; las constancias de la fiduciaria quedan registradas;
--  - la persona moral: su expediente (RFC de 12, acta, folio mercantil y
--    representante legal) lo dictamina un operador de la mesa de KYC; al
--    verificarse, su cuenta queda VERIFICADO y opera mientras su
--    representante pueda operar; los papeles de su tesorería los otorga y
--    revoca la empresa y cada persona los acepta.
--  backend/tests/oro.rs y backend/tests/empresas.rs cubren la API.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;
\ir comun/fixtures_0040.sql

-- Los pagos de una empresa piden una segunda persona desde 0038
-- (tests/db/0038_four_eyes_and_order_session.sql). Aquí se prueban las demás
-- reglas de sus movimientos: sin ese trigger, solo en esta transacción.
ALTER TABLE ifpe.transacciones      DISABLE TRIGGER trg_ifpe_tx_cuatro_ojos;
ALTER TABLE ifpe.transferencias_oro DISABLE TRIGGER trg_ifpe_transferencias_oro_cuatro_ojos;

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

-- Una sentencia como el monitoreo por lotes (sc_aml), con sus diferidos al momento.
CREATE FUNCTION pg_temp.como_aml(sentencia TEXT) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
    v JSONB;
BEGIN
    SET LOCAL ROLE sc_aml;
    EXECUTE sentencia INTO v;
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN v;
END
$$;

CREATE TEMP TABLE r (k TEXT PRIMARY KEY, v JSONB);

-- Los ids de cada cliente: su bóveda MXN y su cuenta en oro. Olga es operadora
-- de la mesa de KYC (sin bóveda).
CREATE FUNCTION pg_temp.cli(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'    THEN 'a0000000-0000-0000-0000-00000000000a'
                  WHEN 'Beto'   THEN 'b0000000-0000-0000-0000-00000000000b'
                  WHEN 'Carla'  THEN 'c0000000-0000-0000-0000-00000000000c'
                  WHEN 'Dorado' THEN 'd0000000-0000-0000-0000-00000000000d'
                  WHEN 'Rosa'   THEN 'f0000000-0000-0000-0000-00000000000f'
                  WHEN 'Olga'   THEN '0f000000-0000-0000-0000-0000000000f0' END::uuid
$$;
CREATE FUNCTION pg_temp.mxn(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'    THEN '1a000000-0000-0000-0000-00000000001a'
                  WHEN 'Beto'   THEN '1b000000-0000-0000-0000-00000000001b'
                  WHEN 'Carla'  THEN '1c000000-0000-0000-0000-00000000001c'
                  WHEN 'Dorado' THEN '1d000000-0000-0000-0000-00000000001d'
                  WHEN 'Rosa'   THEN '1f000000-0000-0000-0000-00000000001f' END::uuid
$$;
CREATE FUNCTION pg_temp.oro(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'    THEN '2a000000-0000-0000-0000-00000000002a'
                  WHEN 'Beto'   THEN '2b000000-0000-0000-0000-00000000002b'
                  WHEN 'Carla'  THEN '2c000000-0000-0000-0000-00000000002c'
                  WHEN 'Dorado' THEN '2d000000-0000-0000-0000-00000000002d'
                  WHEN 'Rosa'   THEN '2f000000-0000-0000-0000-00000000002f' END::uuid
$$;

-- El primer día del mes de hace `k` meses en la Ciudad de México (0: el mes en
-- curso) y sus días.
CREATE FUNCTION pg_temp.mes(k INT) RETURNS DATE LANGUAGE sql AS $$
    SELECT (date_trunc('month', ifpe.dia_cdmx(clock_timestamp())::timestamp) - make_interval(months => k))::date
$$;
CREATE FUNCTION pg_temp.dias(k INT) RETURNS INT LANGUAGE sql AS $$
    SELECT ((pg_temp.mes(k) + interval '1 month')::date - pg_temp.mes(k))::int
$$;

-- Una cotización de `n`, como la pide el backend (sc_oro: solo el cliente).
CREATE FUNCTION pg_temp.cotizar(id TEXT, n TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_oro',
                 format($q$INSERT INTO ifpe.cotizaciones_oro (id, cliente_id) VALUES (%L, %L)$q$, id, pg_temp.cli(n)),
                 'RESET ROLE']
$$;

-- Una cotización emitida hace tres minutos (el dueño, sin el trigger que la fecha).
CREATE FUNCTION pg_temp.cotizacion_pasada(id TEXT, n TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['ALTER TABLE ifpe.cotizaciones_oro DISABLE TRIGGER trg_ifpe_cotizaciones_oro_cotizar',
                 format($q$INSERT INTO ifpe.cotizaciones_oro (id, cliente_id, precio_medio, precio_compra, precio_venta,
                                                              diferencial_pb, fuente, precio_en, emitida_en, vence_en)
                           VALUES (%L, %L, 2350.0000, 2338.2500, 2361.7500, 50, 'SIMULADO', now() - interval '3 minutes',
                                   clock_timestamp() - interval '3 minutes', clock_timestamp() - interval '150 seconds')$q$,
                        id, pg_temp.cli(n)),
                 'ALTER TABLE ifpe.cotizaciones_oro ENABLE TRIGGER trg_ifpe_cotizaciones_oro_cotizar']
$$;

-- Una conversión como la escribe el backend (backend/src/oro), como sc_oro: PLD
-- (solo la compra), la bóveda y la reserva en pesos con su movimiento, la cuenta
-- en oro y la reserva del fideicomiso con su movimiento, y la conversión. Los
-- precios salen de la cotización salvo que la prueba los cambie.
CREATE FUNCTION pg_temp.convertir(n TEXT, sentido TEXT, conv TEXT, cotizacion TEXT, mxn NUMERIC, mg NUMERIC,
                                  precio NUMERIC DEFAULT NULL, costo NUMERIC DEFAULT NULL,
                                  mg_movimiento NUMERIC DEFAULT NULL, motivo TEXT DEFAULT 'CONVERSION',
                                  mover_reserva BOOLEAN DEFAULT TRUE) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    q     ifpe.cotizaciones_oro%ROWTYPE;
    p     NUMERIC;
    k     NUMERIC;
    m     NUMERIC := coalesce(mg_movimiento, mg);
    tx    UUID := md5(conv || ':mxn')::uuid;
    txo   UUID := md5(conv || ':oro')::uuid;
    clave TEXT := 'oro:' || conv;
    signo TEXT := CASE sentido WHEN 'MXN_A_ORO' THEN '+' ELSE '-' END;
BEGIN
    SELECT * INTO q FROM ifpe.cotizaciones_oro WHERE id = cotizacion::uuid;
    IF NOT FOUND THEN
        -- La cotización se escribe en las mismas sentencias: la del precio vigente.
        SELECT precio_gramo, diferencial_pb INTO q.precio_medio, q.diferencial_pb FROM ifpe.precios_oro WHERE metal = 'XAU';
        q.precio_venta  := ceil(q.precio_medio * (10000 + q.diferencial_pb)) / 10000;
        q.precio_compra := floor(q.precio_medio * (10000 - q.diferencial_pb)) / 10000;
    END IF;
    p := coalesce(precio, CASE sentido WHEN 'MXN_A_ORO' THEN q.precio_venta ELSE q.precio_compra END);
    k := coalesce(costo, CASE sentido WHEN 'MXN_A_ORO' THEN mxn - mg * q.precio_medio / 1000
                                       ELSE mg * q.precio_medio / 1000 - mxn END);
    RETURN ARRAY['SET LOCAL ROLE sc_oro']
        || CASE WHEN sentido = 'MXN_A_ORO' THEN ARRAY[
               format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'COMPRA_ORO', %s, %L, %L, '{}'::jsonb)$q$,
                      pg_temp.cli(n), mxn, tx, clave),
               format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, mxn, pg_temp.mxn(n)),
               format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, mxn),
               format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                          clave_idempotencia, ref_movimiento_espejo)
                         VALUES (%L, 'COMPRA_ORO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'Compra de oro', %L, %L)$q$,
                      tx, pg_temp.mxn(n), mxn, clave, conv)]
           ELSE ARRAY[
               format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s WHERE id = %L$q$, mxn, pg_temp.mxn(n)),
               format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, mxn),
               format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, concepto,
                                                          clave_idempotencia, ref_movimiento_espejo)
                         VALUES (%L, 'VENTA_ORO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, 'Venta de oro', %L, %L)$q$,
                      tx, pg_temp.mxn(n), mxn, clave, conv)]
           END
        || ARRAY[
               format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg %s %s WHERE id = %L$q$, signo, m, pg_temp.oro(n))]
        || CASE WHEN mover_reserva THEN ARRAY[
               format($q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg %s %s WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$,
                      signo, m)]
           ELSE ARRAY[]::text[] END
        || ARRAY[
               format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_origen_id, cuenta_destino_id, reserva_oro_id,
                                                              monto_mg, referencia_id, clave_idempotencia)
                         VALUES (%L, %L, %L, %L, 'e2000000-0000-0000-0000-0000000000e2', %s, %L, %L)$q$,
                      txo, CASE sentido WHEN 'MXN_A_ORO' THEN 'COMPRA_ORO' ELSE 'VENTA_ORO' END,
                      CASE WHEN sentido = 'ORO_A_MXN' THEN pg_temp.oro(n) END,
                      CASE WHEN sentido = 'MXN_A_ORO' THEN pg_temp.oro(n) END, m, conv, clave),
               format($q$INSERT INTO ifpe.conversiones_oro (id, cliente_id, cuenta_ifpe_id, cuenta_oro_id, cotizacion_id, sentido,
                                                             motivo, precio, precio_medio, diferencial_pb, monto_mxn, monto_mg,
                                                             costo_diferencial, tx_ifpe_id, tx_oro_id, clave_idempotencia)
                         VALUES (%L, %L, %L, %L, %L, %L, %L, %s, %s, %s, %s, %s, %s, %L, %L, %L)$q$,
                      conv, pg_temp.cli(n), pg_temp.mxn(n), pg_temp.oro(n), cotizacion, sentido, motivo, p, q.precio_medio,
                      q.diferencial_pb, mxn, mg, k, tx, txo, clave),
               'RESET ROLE'];
END
$$;

-- Una transferencia de oro entre clientes como la escribe el backend, como
-- sc_oro: las dos evaluaciones PLD (entidad ORO), las dos cuentas, el
-- movimiento y la transferencia. El valor es el del precio medio salvo que la
-- prueba lo cambie.
CREATE FUNCTION pg_temp.transferir(origen TEXT, destino TEXT, id TEXT, mg NUMERIC, precio NUMERIC DEFAULT 2350,
                                   valor NUMERIC DEFAULT NULL, mg_movimiento NUMERIC DEFAULT NULL,
                                   aml BOOLEAN DEFAULT TRUE, valor_aml NUMERIC DEFAULT NULL) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    v     NUMERIC := coalesce(valor, trunc(mg * precio / 1000, 2));
    va    NUMERIC := coalesce(valor_aml, coalesce(valor, trunc(mg * precio / 1000, 2)));
    m     NUMERIC := coalesce(mg_movimiento, mg);
    txo   UUID := md5(id || ':oro')::uuid;
    clave TEXT := 'oro-transferencia:' || id;
BEGIN
    RETURN ARRAY['SET LOCAL ROLE sc_oro']
        || CASE WHEN aml THEN ARRAY[
               format($q$SELECT ifpe.aml_evaluar_oro(%L, 'SALIDA', 'ORO_ENVIADO', %s, %L, %L, jsonb_build_object('cliente_id', %L))$q$,
                      pg_temp.cli(origen), va, id, clave, pg_temp.cli(destino)),
               format($q$SELECT ifpe.aml_evaluar_oro(%L, 'ENTRADA', 'ORO_RECIBIDO', %s, %L, %L, jsonb_build_object('cliente_id', %L))$q$,
                      pg_temp.cli(destino), va, id, clave, pg_temp.cli(origen))]
           ELSE ARRAY[]::text[] END
        || ARRAY[
               format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg - %s WHERE id = %L$q$, m, pg_temp.oro(origen)),
               format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + %s WHERE id = %L$q$, m, pg_temp.oro(destino)),
               format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_origen_id, cuenta_destino_id, monto_mg, referencia_id,
                                                              clave_idempotencia)
                         VALUES (%L, 'TRANSFERENCIA_ORO', %L, %L, %s, %L, %L)$q$,
                      txo, pg_temp.oro(origen), pg_temp.oro(destino), m, id, clave),
               format($q$INSERT INTO ifpe.transferencias_oro (id, cliente_origen_id, cuenta_oro_origen_id, cliente_destino_id,
                                                               cuenta_oro_destino_id, monto_mg, precio_referencia, valor_mxn,
                                                               concepto, tx_oro_id, clave_idempotencia)
                         VALUES (%L, %L, %L, %L, %L, %s, %s, %s, 'Pago de prueba', %L, %L)$q$,
                      id, pg_temp.cli(origen), pg_temp.oro(origen), pg_temp.cli(destino), pg_temp.oro(destino), mg, precio, v,
                      txo, clave),
               'RESET ROLE'];
END
$$;

-- Un pago SPEI con oro como lo escribe el backend, en una transacción: PLD del
-- envío (sc_ifpe), la venta exacta con motivo PAGO_SPEI (sc_oro), el retiro y
-- la orden SPEI a un tercero y el pago que las une (sc_ifpe).
CREATE FUNCTION pg_temp.pagar(n TEXT, pago TEXT, cotizacion TEXT, monto NUMERIC, mg NUMERIC,
                              mxn_venta NUMERIC DEFAULT NULL, excedente NUMERIC DEFAULT NULL,
                              monto_orden NUMERIC DEFAULT NULL, con_orden BOOLEAN DEFAULT TRUE,
                              aml BOOLEAN DEFAULT TRUE, conversion TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    v     NUMERIC := coalesce(mxn_venta, monto);
    o     NUMERIC := coalesce(monto_orden, monto);
    conv  TEXT := md5(pago || ':venta')::uuid::text;
    tx    UUID := md5(pago || ':retiro')::uuid;
    orden UUID := md5(pago || ':orden')::uuid;
    clave TEXT := 'oro-pago:' || pago;
    clabe TEXT := '014180001111222239';
BEGIN
    RETURN CASE WHEN aml THEN ARRAY[
               'SET LOCAL ROLE sc_ifpe',
               format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'SPEI_ENVIADO', %s, %L, %L, jsonb_build_object('cuenta', %L))$q$,
                      pg_temp.cli(n), o, tx, clave, clabe),
               'RESET ROLE']
           ELSE ARRAY[]::text[] END
        || pg_temp.convertir(n, 'ORO_A_MXN', conv, cotizacion, v, mg, motivo => 'PAGO_SPEI')
        || CASE WHEN con_orden THEN ARRAY[
               'SET LOCAL ROLE sc_ifpe',
               format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, o, pg_temp.mxn(n)),
               format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, o),
               format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia,
                                                          referencia_externa)
                         VALUES (%L, 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, %L, %L)$q$,
                      tx, pg_temp.mxn(n), o, clave, clabe),
               format($q$INSERT INTO ifpe.spei_outbound (id, cliente_id, cuenta_id, clave_idempotencia, clave_rastreo,
                                                          fecha_solicitud, ordenante_nombre, ordenante_clabe, banco_receptor,
                                                          beneficiario_clabe, beneficiario_nombre, monto, concepto,
                                                          referencia_numerica, tx_retiro_id, cuenta_vinculada_id)
                         SELECT %L, %L, c.id, %L, %L, current_date, 'Ana Prueba', c.clabe, %L, %L, 'Proveedor Externo', %s,
                                'PAGO A PROVEEDOR', 1, %L, NULL
                           FROM ifpe.cuentas c WHERE c.id = %L$q$,
                      orden, pg_temp.cli(n), clave, 'SC36' || upper(left(md5(pago), 12)), left(clabe, 3), clabe, o, tx,
                      pg_temp.mxn(n)),
               format($q$INSERT INTO ifpe.pagos_oro_spei (id, cliente_id, conversion_oro_id, spei_outbound_id, monto_pago,
                                                           excedente_mxn)
                         VALUES (%L, %L, %L, %L, %s, %s)$q$,
                      pago, pg_temp.cli(n), coalesce(conversion, conv), orden, monto, coalesce(excedente, v - monto)),
               'RESET ROLE']
           ELSE ARRAY[]::text[] END;
END
$$;

-- El cobro de la comisión de custodia de un mes cerrado, como el trabajador del
-- backend (sc_oro): la comisión que el ledger justifica, lo cobrado (la
-- comisión o el saldo si ya no alcanza) con su movimiento y el cobro.
CREATE FUNCTION pg_temp.cobrar(n TEXT, cobro TEXT, periodo DATE, cobrado NUMERIC DEFAULT NULL, comision NUMERIC DEFAULT NULL,
                               mg_movimiento NUMERIC DEFAULT NULL) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
    c   RECORD;
    k   NUMERIC;
    b   NUMERIC;
    m   NUMERIC;
    p   NUMERIC := (SELECT precio_gramo FROM ifpe.precios_oro WHERE metal = 'XAU');
    txo UUID := md5(cobro || ':oro')::uuid;
BEGIN
    SELECT * INTO c FROM ifpe.comision_custodia_oro(pg_temp.oro(n), periodo);
    k := coalesce(comision, c.comision_mg);
    b := coalesce(cobrado, least(k, pg_temp.saldo_oro(n)));
    m := coalesce(mg_movimiento, b);
    RETURN ARRAY['SET LOCAL ROLE sc_oro']
        || CASE WHEN b > 0 THEN ARRAY[
               format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg - %s WHERE id = %L$q$, m, pg_temp.oro(n)),
               format($q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg - %s WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$, m),
               format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_origen_id, reserva_oro_id, monto_mg, referencia_id,
                                                              clave_idempotencia)
                         VALUES (%L, 'COMISION_CUSTODIA_AUC', %L, 'e2000000-0000-0000-0000-0000000000e2', %s, %L, %L)$q$,
                      txo, pg_temp.oro(n), m, cobro, 'custodia:' || pg_temp.oro(n) || ':' || periodo)]
           ELSE ARRAY[]::text[] END
        || ARRAY[
               format($q$INSERT INTO ifpe.cobros_custodia_oro (id, cliente_id, cuenta_oro_id, periodo, dias, tarifa_id,
                                                                tasa_anual_pb, saldo_promedio_mg, comision_mg, cobrado_mg,
                                                                condonado_mg, precio_referencia, valor_mxn, tx_oro_id)
                         VALUES (%L, %L, %L, %L, %s, %L, %s, %s, %s, %s, %s, %s, %s, %L)$q$,
                      cobro, pg_temp.cli(n), pg_temp.oro(n), periodo, c.dias, c.tarifa_id, c.tasa_anual_pb, c.saldo_promedio_mg,
                      k, b, k - b, CASE WHEN b > 0 THEN p::text ELSE 'NULL' END,
                      CASE WHEN b > 0 THEN trunc(b * p / 1000, 2)::text ELSE 'NULL' END,
                      CASE WHEN b > 0 THEN txo END),
               'RESET ROLE'];
END
$$;

-- El depósito y el retiro de lingotes de un cliente (la consola de operación:
-- el dueño del esquema), en el fideicomiso `reserva`.
CREATE FUNCTION pg_temp.deposito_fisico(n TEXT, id TEXT, mg NUMERIC,
                                        reserva TEXT DEFAULT 'e2000000-0000-0000-0000-0000000000e2') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + %s WHERE id = %L$q$, mg, pg_temp.oro(n)),
      format($q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + %s WHERE id = %L$q$, mg, reserva),
      format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_destino_id, reserva_oro_id, monto_mg, clave_idempotencia)
                VALUES (%L, 'DEPOSITO_ORO', %L, %L, %s, %L)$q$, id, pg_temp.oro(n), reserva, mg, 'fisico:' || id)]
$$;
CREATE FUNCTION pg_temp.retiro_fisico(n TEXT, id TEXT, mg NUMERIC) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg - %s WHERE id = %L$q$, mg, pg_temp.oro(n)),
      format($q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg - %s WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$, mg),
      format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_origen_id, reserva_oro_id, monto_mg, clave_idempotencia)
                VALUES (%L, 'RETIRO_ORO', %L, 'e2000000-0000-0000-0000-0000000000e2', %s, %L)$q$,
             id, pg_temp.oro(n), mg, 'fisico:' || id)]
$$;

-- Un depósito de lingotes en un instante del pasado: el dueño, sin el trigger
-- que fecha y encadena, con los mismos eslabones que él calcularía.
CREATE FUNCTION pg_temp.deposito_fisico_pasado(n TEXT, id TEXT, mg NUMERIC, instante TIMESTAMPTZ) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'ALTER TABLE ifpe.transacciones_oro DISABLE TRIGGER trg_ifpe_tx_oro_encadenar',
      format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + %s WHERE id = %L$q$, mg, pg_temp.oro(n)),
      format($q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + %s WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$, mg),
      format($q$INSERT INTO ifpe.transacciones_oro (id, secuencia, tipo, cuenta_destino_id, reserva_oro_id, monto_mg,
                                                     clave_idempotencia, hash_anterior, tx_hash, creado_en)
                SELECT (x).id, (x).secuencia, (x).tipo, (x).cuenta_destino_id, (x).reserva_oro_id, (x).monto_mg,
                       (x).clave_idempotencia, (x).hash_anterior, nucleo.sha256_hex(ifpe.payload_canonico_oro(x)), (x).creado_en
                  FROM (SELECT ROW(%L::uuid, c.ultima_secuencia + 1, 'DEPOSITO_ORO', NULL::uuid, %L::uuid,
                                   'e2000000-0000-0000-0000-0000000000e2'::uuid, %s::numeric, NULL::uuid, %L, c.ultimo_hash,
                                   repeat('0', 64), %L::timestamptz)::ifpe.transacciones_oro AS x
                          FROM ifpe.ledger_oro_cabeza c WHERE c.id) s$q$,
             id, pg_temp.oro(n), mg, 'fisico:' || id, instante),
      format($q$UPDATE ifpe.ledger_oro_cabeza c SET ultima_secuencia = t.secuencia, ultimo_hash = t.tx_hash
                  FROM ifpe.transacciones_oro t WHERE c.id AND t.id = %L$q$, id),
      'SET CONSTRAINTS ALL IMMEDIATE',
      'SET CONSTRAINTS ALL DEFERRED',
      'ALTER TABLE ifpe.transacciones_oro ENABLE TRIGGER trg_ifpe_tx_oro_encadenar']
$$;

-- La suma de los saldos de cierre de cada día de un mes, día por día (sin la
-- fórmula de una pasada de ifpe.comision_custodia_oro): el fin de un día de
-- la Ciudad de México es las 06:00 UTC del día siguiente.
CREATE FUNCTION pg_temp.suma_cierres(cuenta UUID, periodo DATE) RETURNS NUMERIC LANGUAGE sql AS $$
    SELECT sum((SELECT coalesce(sum(CASE WHEN t.cuenta_destino_id = cuenta THEN t.monto_mg ELSE -t.monto_mg END), 0)
                  FROM ifpe.transacciones_oro t
                 WHERE cuenta IN (t.cuenta_origen_id, t.cuenta_destino_id)
                   AND t.creado_en < ((d + interval '1 day' + interval '6 hours') AT TIME ZONE 'UTC')))
      FROM generate_series(periodo::timestamp, (periodo + interval '1 month' - interval '1 day')::timestamp,
                           interval '1 day') d
$$;

-- Un depósito SPEI recibido (sc_spei), con su registro.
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

-- El expediente de Dorado (sc_kyc), con lo que la prueba cambie.
CREATE FUNCTION pg_temp.expediente(cliente TEXT DEFAULT 'Dorado', representante TEXT DEFAULT 'Rosa',
                                   rfc TEXT DEFAULT 'DCO150302AB1', fecha TEXT DEFAULT '2015-03-02',
                                   poder TEXT DEFAULT '2020-05-10') RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.empresas_perfil (cliente_id, rfc, razon_social, fecha_constitucion,
                                                            acta_numero_escritura, acta_fedatario_nombre, acta_fedatario_numero,
                                                            acta_entidad, folio_mercantil, representante_cliente_id,
                                                            poder_numero_escritura, poder_fecha)
                           VALUES (%L, %L, 'Dorado Comercial, S.A. de C.V.', %L, '12345', 'Lic. Ramón Notario Público', '45',
                                   'Ciudad de México', 'N-2015012345', %L, '23456', %L)$q$,
                        pg_temp.cli(cliente), rfc, fecha, pg_temp.cli(representante), poder),
                 'RESET ROLE']
$$;

-- El dictamen del expediente de Dorado: el rol (sc_kyc_verificador como la
-- mesa de KYC; NULL, el dueño del esquema) y la credencial en sc.operador_id.
CREATE FUNCTION pg_temp.dictaminar(estado TEXT, motivo TEXT DEFAULT NULL,
                                   operador TEXT DEFAULT '0f000000-0000-0000-0000-0000000000f0',
                                   rol TEXT DEFAULT 'sc_kyc_verificador', extra TEXT DEFAULT '') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.operador_id', %L, true)$q$, coalesce(operador, '')),
                 CASE WHEN rol IS NULL THEN 'SELECT 1' ELSE format('SET LOCAL ROLE %I', rol) END,
                 format($q$UPDATE kyc.empresas_perfil SET estado = %L, motivo_rechazo = %L %s WHERE cliente_id = %L$q$,
                        estado, motivo, extra, pg_temp.cli('Dorado')),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;

-- Un papel en la tesorería de Dorado (sc_kyc): lo otorga y lo revoca la empresa;
-- la persona lo acepta o lo rechaza.
CREATE FUNCTION pg_temp.otorgar(usuario TEXT, rol TEXT, representante BOOLEAN DEFAULT FALSE,
                                otorgante TEXT DEFAULT 'Dorado') RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.usuarios_empresa (empresa_id, usuario_id, rol, es_representante, otorgado_por)
                           VALUES (%L, %L, %L, %L, %L)$q$,
                        pg_temp.cli('Dorado'), pg_temp.cli(usuario), rol, representante, pg_temp.cli(otorgante)),
                 'RESET ROLE']
$$;
CREATE FUNCTION pg_temp.responder(usuario TEXT, estado TEXT, revoca TEXT DEFAULT NULL) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$UPDATE kyc.usuarios_empresa SET estado = %L, revocado_por = %L
                            WHERE empresa_id = %L AND usuario_id = %L AND estado IN ('PENDIENTE', 'ACTIVO')$q$,
                        estado, pg_temp.cli(revoca), pg_temp.cli('Dorado'), pg_temp.cli(usuario)),
                 'RESET ROLE']
$$;

-- La cadena del ledger del oro: cada hash es el de su contenido y apunta al anterior.
CREATE FUNCTION pg_temp.cadena_oro_integra() RETURNS BOOLEAN LANGUAGE sql AS $$
    SELECT coalesce(bool_and(ok), TRUE)
      FROM (SELECT t.tx_hash = nucleo.sha256_hex(ifpe.payload_canonico_oro(t))
                   AND t.hash_anterior = coalesce(lag(t.tx_hash) OVER (ORDER BY t.secuencia), nucleo.hash_genesis()) AS ok
              FROM ifpe.transacciones_oro t) x
$$;

-- hoja = SHA256("SC-POR-v1:oro" 0x00 || cuenta_id[16] || saldo_u128_be[16] || sal[32]), saldo en mg × 10^8.
CREATE FUNCTION pg_temp.hoja_oro(cuenta UUID, saldo NUMERIC, sal TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT encode(sha256(convert_to('SC-POR-v1:oro', 'UTF8') || '\x00'::bytea || uuid_send(cuenta)
                         || '\x0000000000000000'::bytea || int8send((saldo * 100000000)::bigint) || decode(sal, 'hex')), 'hex')
$$;

-- Un corte como lo escribe el backend (backend/src/reserva.rs) con el rol
-- sc_auditor: el efectivo con su desglose (0018) y después `extra` (el árbol
-- del oro o lo que la prueba altere).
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

-- El árbol del oro del corte `id` con sus totales, su inventario y su ancla
-- (la prueba cambia lo que quiera).
CREATE FUNCTION pg_temp.arbol_oro(id TEXT, pasivo TEXT DEFAULT 'e.pasivo_clientes_mg', reserva TEXT DEFAULT 'e.activo_reserva_mg',
                                  secuencia TEXT DEFAULT 'l.ultima_secuencia',
                                  inventario TEXT DEFAULT 'ifpe.hash_inventario_lingotes()') RETURNS TEXT
LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_oro (corte_id, merkle_root, num_hojas, total_pasivo_mg, total_reserva_mg,
                                                           num_lingotes, total_lingotes_mg, hash_inventario, secuencia_ledger,
                                                           hash_ledger)
                     SELECT %L, repeat('b', 64), (SELECT count(*) FROM ifpe.cuentas_oro WHERE saldo_mg > 0), %s, %s,
                            (SELECT count(*) FROM ifpe.lingotes_fideicomiso WHERE estado = 'EN_CUSTODIA'),
                            (SELECT coalesce(sum(peso_fino_mg), 0) FROM ifpe.lingotes_fideicomiso WHERE estado = 'EN_CUSTODIA'),
                            %s, %s, l.ultimo_hash
                       FROM ifpe.ledger_oro_cabeza l, ifpe.estado_reserva_oro e$q$,
                  id, pasivo, reserva, inventario, secuencia)
$$;

-- Las hojas del oro del corte `id`: las cuentas en oro con saldo, por su bóveda
-- MXN, con su hash (`sal_del_hash` distinta de la guardada lo altera; `sin` deja
-- fuera una cuenta).
CREATE FUNCTION pg_temp.hojas_oro(id TEXT, sal_del_hash TEXT DEFAULT '07', sin TEXT DEFAULT NULL) RETURNS TEXT
LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_hojas_oro (corte_id, indice, cuenta_id, saldo_mg, sal, hoja_hash)
                     SELECT %L, (row_number() OVER (ORDER BY cuenta_ifpe_id)) - 1, cuenta_ifpe_id, saldo_mg, repeat('07', 32),
                            encode(sha256(convert_to('SC-POR-v1:oro', 'UTF8') || '\x00'::bytea || uuid_send(cuenta_ifpe_id)
                                   || '\x0000000000000000'::bytea || int8send((saldo_mg * 100000000)::bigint)
                                   || decode(repeat(%L, 32), 'hex')), 'hex')
                       FROM ifpe.cuentas_oro WHERE saldo_mg > 0 AND cuenta_ifpe_id IS DISTINCT FROM %L$q$,
                  id, sal_del_hash, sin)
$$;

-- La lista de lingotes en custodia del corte `id`, en el orden `orden` (el
-- canónico por omisión; `sin` deja fuera un número de serie).
CREATE FUNCTION pg_temp.lingotes_oro(id TEXT,
                                     orden TEXT DEFAULT 'folio_fideicomiso COLLATE "C", refinador COLLATE "C", numero_serie COLLATE "C"',
                                     sin TEXT DEFAULT NULL) RETURNS TEXT
LANGUAGE sql AS $$
    SELECT format($q$INSERT INTO ifpe.cortes_reserva_lingotes_oro (corte_id, indice, lingote_id, reserva_oro_id,
                                                                    institucion_fiduciaria, folio_fideicomiso, refinador,
                                                                    numero_serie, ley, peso_fino_mg, es_demostracion)
                     SELECT %L, (row_number() OVER (ORDER BY %s)) - 1, id, reserva_oro_id, institucion_fiduciaria,
                            folio_fideicomiso, refinador, numero_serie, ley, peso_fino_mg, es_demostracion
                       FROM ifpe.lingotes_fideicomiso WHERE estado = 'EN_CUSTODIA' AND numero_serie IS DISTINCT FROM %L$q$,
                  id, orden, sin)
$$;

CREATE FUNCTION pg_temp.total_mxn(n TEXT) RETURNS NUMERIC LANGUAGE sql AS $$
    SELECT saldo_disponible + saldo_bloqueado + saldo_comprometido FROM ifpe.cuentas WHERE id = pg_temp.mxn(n)
$$;
CREATE FUNCTION pg_temp.saldo_oro(n TEXT) RETURNS NUMERIC LANGUAGE sql AS $$
    SELECT saldo_mg FROM ifpe.cuentas_oro WHERE id = pg_temp.oro(n)
$$;
CREATE FUNCTION pg_temp.reserva_oro(reserva TEXT) RETURNS NUMERIC LANGUAGE sql AS $$
    SELECT saldo_mg FROM ifpe.reserva_oro WHERE id = reserva::uuid
$$;
-- Pasivo = reserva = Σ saldos de los clientes = Σ fideicomisos.
CREATE FUNCTION pg_temp.oro_cuadra() RETURNS BOOLEAN LANGUAGE sql AS $$
    SELECT e.pasivo_clientes_mg = e.activo_reserva_mg
           AND e.pasivo_clientes_mg = (SELECT sum(saldo_mg) FROM ifpe.cuentas_oro)
           AND e.activo_reserva_mg = (SELECT sum(saldo_mg) FROM ifpe.reserva_oro)
      FROM ifpe.estado_reserva_oro e WHERE e.metal = 'XAU'
$$;
-- Los lotes fiscales de un cliente, en una línea por lote.
CREATE FUNCTION pg_temp.lotes(n TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT string_agg(concat_ws('/', secuencia, evento, motivo, cantidad_mg, importe_mxn, base_importe, precio_referencia,
                                costo_liberado, ganancia, saldo_mg_despues, costo_total_despues), ' ' ORDER BY secuencia)
      FROM kyc.lotes_fiscales_oro WHERE cliente_id = pg_temp.cli(n)
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana, Beto y Rosa verificadas; Carla sin verificar; Dorado Comercial,
-- persona moral sin verificar (su representante legal será Rosa); Olga,
-- operadora de la mesa de KYC. La reserva en pesos y las bóvedas.
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana',  'Prueba', 'ana@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('f0000000-0000-0000-0000-00000000000f', 'FISICA', 'Rosa', 'Prueba', 'rosa@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Olga', 'Operadora', 'olga@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx'),
  ('d0000000-0000-0000-0000-00000000000d', 'MORAL', 'Dorado Comercial', NULL, 'tesoreria@dorado.example.mx');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR'),
  ('a0000000-0000-0000-0000-00000000000a', 'x', 'CLIENTE');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020'),
  ('1c000000-0000-0000-0000-00000000001c', 'c0000000-0000-0000-0000-00000000000c', '646180157000000033'),
  ('1d000000-0000-0000-0000-00000000001d', 'd0000000-0000-0000-0000-00000000000d', '646180157000000046'),
  ('1f000000-0000-0000-0000-00000000001f', 'f0000000-0000-0000-0000-00000000000f', '646180157000000059');

SELECT pg_temp.debe_pasar('un depósito SPEI de 30 000 para Ana', pg_temp.depositar('Ana', 30000, 'AU0001'));
SELECT pg_temp.debe_pasar('un depósito SPEI de 5 000 para Beto', pg_temp.depositar('Beto', 5000, 'AU0002'));

-- -----------------------------------------------------------------------------
-- 1. El precio del oro y las cotizaciones
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('el oro a 2 350.0000 MXN por gramo, 50 puntos base por lado, cotizaciones de 30 segundos, simulado', (
  SELECT precio_gramo = 2350.0000 AND diferencial_pb = 50 AND vigencia_cotizacion_seg = 30 AND antiguedad_maxima_seg = 300
         AND fuente = 'SIMULADO' AND operable FROM ifpe.precios_oro WHERE metal = 'XAU')
  AND (SELECT count(*) = 1 FROM ifpe.precios_oro));
SELECT pg_temp.exigir('el pasivo y la reserva en oro nacen en cero, el ledger en su génesis y la custodia a 40 pb anuales', (
  SELECT pasivo_clientes_mg = 0 AND activo_reserva_mg = 0 FROM ifpe.estado_reserva_oro WHERE metal = 'XAU')
  AND (SELECT ultima_secuencia = 0 AND ultimo_hash = nucleo.hash_genesis() FROM ifpe.ledger_oro_cabeza)
  AND (SELECT count(*) = 1 AND bool_and(tasa_anual_pb = 40 AND vigente_desde = DATE '2026-01-01')
         FROM ifpe.tarifas_custodia));

SELECT pg_temp.debe_fallar('un precio con más de cuatro decimales',
  ARRAY[$q$UPDATE ifpe.precios_oro SET precio_gramo = 2350.00001 WHERE metal = 'XAU'$q$], 'precios_oro_precio_gramo_check');
SELECT pg_temp.debe_fallar('un diferencial de cero',
  ARRAY[$q$UPDATE ifpe.precios_oro SET diferencial_pb = 0 WHERE metal = 'XAU'$q$], 'precios_oro_diferencial_pb_check');
SELECT pg_temp.debe_fallar('una cotización de más de dos minutos',
  ARRAY[$q$UPDATE ifpe.precios_oro SET vigencia_cotizacion_seg = 600 WHERE metal = 'XAU'$q$],
  'precios_oro_vigencia_cotizacion_seg_check');
SELECT pg_temp.debe_fallar('otro metal', ARRAY[
  $q$INSERT INTO ifpe.precios_oro (metal, precio_gramo, diferencial_pb, vigencia_cotizacion_seg, fuente)
     VALUES ('XAG', 28.0000, 50, 30, 'SIMULADO')$q$], 'precios_oro_metal_check');
SELECT pg_temp.debe_fallar('sc_oro no cambia el precio', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$UPDATE ifpe.precios_oro SET precio_gramo = 1 WHERE metal = 'XAU'$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ni la tarifa de custodia se corrige',
  ARRAY[$q$UPDATE ifpe.tarifas_custodia SET tasa_anual_pb = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('una tarifa vigente a media mes', ARRAY[
  $q$INSERT INTO ifpe.tarifas_custodia (tasa_anual_pb, vigente_desde) VALUES (50, DATE '2027-01-15')$q$],
  'tarifas_custodia_vigente_desde_check');

SELECT pg_temp.debe_pasar('una cotización para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000001', 'Ana'));
SELECT pg_temp.exigir('la base de datos la fija: media, venta = ⌈media·1.005⌉, compra = ⌊media·0.995⌋, 30 segundos', (
  SELECT precio_medio = 2350.0000 AND precio_venta = 2361.7500 AND precio_compra = 2338.2500 AND diferencial_pb = 50
         AND fuente = 'SIMULADO' AND vence_en = emitida_en + interval '30 seconds'
         AND emitida_en BETWEEN now() AND clock_timestamp()
    FROM ifpe.cotizaciones_oro WHERE id = '9a000000-0000-0000-0000-000000000001'));
SELECT pg_temp.debe_fallar('sc_oro no escribe los precios de una cotización', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$INSERT INTO ifpe.cotizaciones_oro (cliente_id, precio_medio) VALUES ('a0000000-0000-0000-0000-00000000000a', 1)$q$],
  'permission denied');
SELECT pg_temp.exigir_y_deshacer('lo que mande el dueño del esquema tampoco cuenta: la cotización es la del precio', ARRAY[
  $q$INSERT INTO ifpe.cotizaciones_oro (id, cliente_id, precio_medio, precio_compra, precio_venta, diferencial_pb, fuente,
                                        precio_en, emitida_en, vence_en)
     VALUES ('9a000000-0000-0000-0000-0000000000ff', 'a0000000-0000-0000-0000-00000000000a', 1, 0.5, 2, 500, 'ORACULO',
             now() - interval '1 day', now() - interval '1 day', now() + interval '1 day')$q$],
  $q$SELECT precio_medio = 2350.0000 AND precio_venta = 2361.7500 AND precio_compra = 2338.2500 AND fuente = 'SIMULADO'
            AND vence_en = emitida_en + interval '30 seconds'
       FROM ifpe.cotizaciones_oro WHERE id = '9a000000-0000-0000-0000-0000000000ff'$q$);
SELECT pg_temp.exigir_y_deshacer('con otra media y otro diferencial, otros precios (al cuarto decimal, a favor de la institución)', ARRAY[
  $q$UPDATE ifpe.precios_oro SET precio_gramo = 2333.3333, diferencial_pb = 25 WHERE metal = 'XAU'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fe', 'Ana'),
  $q$SELECT precio_venta = 2339.1667 AND precio_compra = 2327.4999
       FROM ifpe.cotizaciones_oro WHERE id = '9a000000-0000-0000-0000-0000000000fe'$q$);
SELECT pg_temp.debe_fallar('unos precios que no son los de su fórmula', ARRAY[
  'ALTER TABLE ifpe.cotizaciones_oro DISABLE TRIGGER trg_ifpe_cotizaciones_oro_cotizar',
  $q$INSERT INTO ifpe.cotizaciones_oro (cliente_id, precio_medio, precio_compra, precio_venta, diferencial_pb, fuente,
                                        precio_en, emitida_en, vence_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 2350.0000, 2338.2500, 2360.0000, 50, 'SIMULADO', now(), now(),
             now() + interval '30 seconds')$q$], 'ck_cotizacion_oro_precios');
SELECT pg_temp.debe_fallar('el oro fuera de operación no cotiza', ARRAY[
  $q$UPDATE ifpe.precios_oro SET operable = FALSE WHERE metal = 'XAU'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fd', 'Ana'), 'SC_ORO_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('un precio del oráculo más viejo que su antigüedad máxima no cotiza', ARRAY[
  $q$UPDATE ifpe.precios_oro SET fuente = 'ORACULO', precio_en = now() - interval '10 minutes' WHERE metal = 'XAU'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fc', 'Ana'), 'SC_ORO_NO_DISPONIBLE');
SELECT pg_temp.exigir_y_deshacer('un precio fresco del oráculo cotiza, con su fuente', ARRAY[
  $q$UPDATE ifpe.precios_oro SET fuente = 'ORACULO', precio_en = now() - interval '1 minute' WHERE metal = 'XAU'$q$]
  || pg_temp.cotizar('9a000000-0000-0000-0000-0000000000fb', 'Ana'),
  $q$SELECT fuente = 'ORACULO' FROM ifpe.cotizaciones_oro WHERE id = '9a000000-0000-0000-0000-0000000000fb'$q$);
SELECT pg_temp.debe_fallar('una cotización no se corrige',
  ARRAY[$q$UPDATE ifpe.cotizaciones_oro SET vence_en = now() + interval '1 hour'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM ifpe.cotizaciones_oro$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_pasar('una cotización para Beto', pg_temp.cotizar('9b000000-0000-0000-0000-000000000001', 'Beto'));
SELECT pg_temp.exigir('cada cliente lee solo sus cotizaciones', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT string_agg(id::text, '','') FROM ifpe.cotizaciones_oro')
    = '9a000000-0000-0000-0000-000000000001'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT string_agg(id::text, '','') FROM ifpe.cotizaciones_oro')
    = '9b000000-0000-0000-0000-000000000001'));

-- De aquí en adelante, cotizaciones de dos minutos: una máquina lenta no vence las de la suite.
UPDATE ifpe.precios_oro SET vigencia_cotizacion_seg = 120 WHERE metal = 'XAU';

-- -----------------------------------------------------------------------------
-- 2. Los fideicomisos y sus lingotes
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('una reserva en oro que nace con saldo', ARRAY[
  $q$INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso, saldo_mg) VALUES ('Fiduciaria Ejemplo', 'F/9', 5)$q$],
  'SC_SALDO_SIN_LEDGER');
SELECT pg_temp.debe_fallar('un fideicomiso revocable', ARRAY[
  $q$INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso, irrevocable)
     VALUES ('Fiduciaria Ejemplo', 'F/9', FALSE)$q$], 'reserva_oro_irrevocable_check');
SELECT pg_temp.debe_fallar('otro tipo de contrato', ARRAY[
  $q$INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso, tipo_contrato)
     VALUES ('Fiduciaria Ejemplo', 'F/9', 'GARANTIA')$q$], 'reserva_oro_tipo_contrato_check');
SELECT pg_temp.debe_fallar('sc_oro no da de alta un fideicomiso', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso) VALUES ('Fiduciaria Ejemplo', 'F/9')$q$],
  'permission denied');
SELECT pg_temp.debe_pasar('dos fideicomisos irrevocables de administración y custodia: F/1234 y F/5678', ARRAY[
  $q$INSERT INTO ifpe.reserva_oro (id, institucion_fiduciaria, folio_fideicomiso) VALUES
       ('e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234'),
       ('e3000000-0000-0000-0000-0000000000e3', 'Fiduciaria Ejemplo', 'F/5678')$q$]);
SELECT pg_temp.debe_fallar('un folio repetido con la misma fiduciaria', ARRAY[
  $q$INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso) VALUES ('Fiduciaria Ejemplo', 'F/1234')$q$],
  'ux_ifpe_reserva_oro_folio');
SELECT pg_temp.debe_fallar('el fideicomiso no cambia de fiduciaria ni de folio', ARRAY[
  $q$UPDATE ifpe.reserva_oro SET folio_fideicomiso = 'F/1235' WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$],
  'SC_FIDEICOMISO_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[
  $q$DELETE FROM ifpe.reserva_oro WHERE id = 'e3000000-0000-0000-0000-0000000000e3'$q$], 'SC_LEDGER_INMUTABLE');

SELECT pg_temp.debe_pasar('tres lingotes en custodia: AB1001 y AB1002 (1 kg cada uno) en F/1234 y CD2001 (500 g) en F/5678', ARRAY[
  $q$INSERT INTO ifpe.lingotes_fideicomiso (id, reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie,
                                            refinador, peso_fino_mg, ubicacion_boveda) VALUES
       ('ba000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234', 'AB1001',
        'Refinadora Uno', 1000000, 'Bóveda 1, anaquel A'),
       ('ba000000-0000-0000-0000-000000000002', 'e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234', 'AB1002',
        'Refinadora Uno', 1000000, 'Bóveda 1, anaquel A'),
       ('ba000000-0000-0000-0000-000000000003', 'e3000000-0000-0000-0000-0000000000e3', 'Fiduciaria Ejemplo', 'F/5678', 'CD2001',
        'Refinadora Dos', 500000, 'Bóveda 2, anaquel C')$q$]);
SELECT pg_temp.exigir('ley 999.9, en custodia desde ahora, sin retiro', (
  SELECT count(*) = 3 AND bool_and(ley = 999.9 AND estado = 'EN_CUSTODIA' AND retirado_en IS NULL AND NOT es_demostracion
                                   AND ingresado_en BETWEEN now() AND clock_timestamp())
    FROM ifpe.lingotes_fideicomiso));

-- Un lingote de prueba: lo que cada caso cambie de AB1001.
CREATE FUNCTION pg_temp.lingote(columna TEXT, valor TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[format($q$INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso,
                                                                  numero_serie, refinador, peso_fino_mg, ubicacion_boveda)
                           SELECT reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie, refinador,
                                  peso_fino_mg, ubicacion_boveda
                             FROM jsonb_populate_record(NULL::ifpe.lingotes_fideicomiso,
                                    jsonb_build_object('reserva_oro_id', 'e2000000-0000-0000-0000-0000000000e2',
                                                      'institucion_fiduciaria', 'Fiduciaria Ejemplo',
                                                      'folio_fideicomiso', 'F/1234', 'numero_serie', 'AB1009',
                                                      'refinador', 'Refinadora Uno', 'peso_fino_mg', 1000000,
                                                      'ubicacion_boveda', 'Bóveda 1') || jsonb_build_object(%L, %L))$q$,
                        columna, valor)]
$$;
SELECT pg_temp.debe_fallar('un lingote de otra ley', ARRAY[
  $q$INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie, refinador,
                                            ley, peso_fino_mg, ubicacion_boveda)
     VALUES ('e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234', 'AB1009', 'Refinadora Uno', 995.0,
             1000000, 'Bóveda 1')$q$], 'lingotes_fideicomiso_ley_check');
SELECT pg_temp.debe_fallar('un peso con más de tres decimales (debajo del µg)', pg_temp.lingote('peso_fino_mg', '1000.0001'),
  'lingotes_fideicomiso_peso_fino_mg_check');
SELECT pg_temp.debe_fallar('un número de serie en minúsculas', pg_temp.lingote('numero_serie', 'ab1009'),
  'lingotes_fideicomiso_numero_serie_check');
SELECT pg_temp.debe_fallar('un refinador con el separador del inventario', pg_temp.lingote('refinador', 'Refinadora|Uno'),
  'lingotes_fideicomiso_refinador_check');
SELECT pg_temp.debe_fallar('un lingote con el folio de otro fideicomiso', pg_temp.lingote('folio_fideicomiso', 'F/5678'),
  'fk_lingotes_fideicomiso');
SELECT pg_temp.debe_fallar('el mismo número de serie del mismo refinador', pg_temp.lingote('numero_serie', 'AB1001'),
  'ux_lingotes_serie');
SELECT pg_temp.debe_fallar('un lingote de demostración en un fideicomiso real', ARRAY[
  $q$INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie, refinador,
                                            peso_fino_mg, ubicacion_boveda, es_demostracion)
     VALUES ('e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234', 'AB1009', 'Refinadora Uno', 1000000,
             'Bóveda 1', TRUE)$q$], 'SC_LINGOTE_INVALIDO');
SELECT pg_temp.debe_fallar('un lingote que nace retirado', ARRAY[
  $q$INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie, refinador,
                                            peso_fino_mg, ubicacion_boveda, estado, retirado_en)
     VALUES ('e2000000-0000-0000-0000-0000000000e2', 'Fiduciaria Ejemplo', 'F/1234', 'AB1009', 'Refinadora Uno', 1000000,
             'Bóveda 1', 'RETIRADO', now())$q$], 'SC_LINGOTE_INVALIDO');
SELECT pg_temp.debe_fallar('un lingote en un fideicomiso inactivo', ARRAY[
  $q$UPDATE ifpe.reserva_oro SET activa = FALSE WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$]
  || pg_temp.lingote('numero_serie', 'AB1009'), 'SC_LINGOTE_INVALIDO');
SELECT pg_temp.debe_fallar('sc_oro no da de alta lingotes', ARRAY['SET LOCAL ROLE sc_oro']
  || pg_temp.lingote('numero_serie', 'AB1009'), 'permission denied');
SELECT pg_temp.debe_fallar('el peso de un lingote no cambia', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET peso_fino_mg = 999999 WHERE numero_serie = 'AB1001'$q$], 'SC_LINGOTE_INMUTABLE');
SELECT pg_temp.debe_fallar('ni su número de serie', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET numero_serie = 'AB1003' WHERE numero_serie = 'AB1001'$q$], 'SC_LINGOTE_INMUTABLE');
SELECT pg_temp.exigir_y_deshacer('su lugar dentro de la bóveda sí cambia mientras está en custodia', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET ubicacion_boveda = 'Bóveda 1, anaquel B' WHERE numero_serie = 'AB1001'$q$],
  $q$SELECT ubicacion_boveda = 'Bóveda 1, anaquel B' FROM ifpe.lingotes_fideicomiso WHERE numero_serie = 'AB1001'$q$);
SELECT pg_temp.exigir_y_deshacer('al salir de custodia la base fija la fecha de retiro', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'CD2001'$q$],
  $q$SELECT retirado_en BETWEEN now() AND clock_timestamp() FROM ifpe.lingotes_fideicomiso WHERE numero_serie = 'CD2001'$q$);
SELECT pg_temp.debe_fallar('un lingote retirado no vuelve', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'CD2001'$q$,
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'EN_CUSTODIA', retirado_en = NULL WHERE numero_serie = 'CD2001'$q$],
  'SC_LINGOTE_INMUTABLE');
SELECT pg_temp.debe_fallar('un lingote no se borra', ARRAY[$q$DELETE FROM ifpe.lingotes_fideicomiso$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se trunca', ARRAY[$q$TRUNCATE ifpe.lingotes_fideicomiso CASCADE$q$], 'SC_LEDGER_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 3. Las cuentas en oro
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('ligada a la bóveda de otro cliente', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$INSERT INTO ifpe.cuentas_oro (cliente_id, cuenta_ifpe_id) VALUES (%L, %L)$q$, pg_temp.cli('Ana'), pg_temp.mxn('Beto'))],
  'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('con saldo al nacer', ARRAY[
  format($q$INSERT INTO ifpe.cuentas_oro (cliente_id, cuenta_ifpe_id, saldo_mg) VALUES (%L, %L, 5)$q$,
         pg_temp.cli('Ana'), pg_temp.mxn('Ana'))], 'SC_SALDO_SIN_LEDGER');
SELECT pg_temp.debe_pasar('una cuenta en oro para cada cliente, en cero', ARRAY['SET LOCAL ROLE sc_oro']
  || (SELECT array_agg(format($q$INSERT INTO ifpe.cuentas_oro (id, cliente_id, cuenta_ifpe_id) VALUES (%L, %L, %L)$q$,
                              pg_temp.oro(n), pg_temp.cli(n), pg_temp.mxn(n)))
        FROM unnest(ARRAY['Ana', 'Beto', 'Carla', 'Dorado', 'Rosa']) n)
  || ARRAY['RESET ROLE']);
SELECT pg_temp.exigir('cinco cuentas en cero, sin sombra todavía', (
  SELECT count(*) = 5 AND bool_and(saldo_mg = 0) FROM ifpe.cuentas_oro)
  AND NOT EXISTS (SELECT 1 FROM ifpe.saldos_oro_ledger));
SELECT pg_temp.debe_fallar('otra cuenta en oro para Ana', ARRAY[
  format($q$INSERT INTO ifpe.cuentas_oro (cliente_id, cuenta_ifpe_id) VALUES (%L, %L)$q$, pg_temp.cli('Ana'), pg_temp.mxn('Ana'))],
  'ux_ifpe_cuentas_oro_cliente');
SELECT pg_temp.debe_fallar('una cuenta en oro no cambia de dueño', ARRAY[
  format($q$UPDATE ifpe.cuentas_oro SET cliente_id = %L WHERE id = %L$q$, pg_temp.cli('Beto'), pg_temp.oro('Ana'))],
  'SC_CUENTA_INMUTABLE');
SELECT pg_temp.debe_fallar('un saldo en oro sin su movimiento', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + 5 WHERE id = %L$q$, pg_temp.oro('Ana'))], 'SC_SALDO_SIN_LEDGER');
SELECT pg_temp.debe_fallar('ni una reserva en oro sin el suyo', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + 5 WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$],
  'SC_SALDO_SIN_LEDGER');

-- -----------------------------------------------------------------------------
-- 4. Lingotes de un cliente: los depósitos de Rosa (de hace dos meses y del
--    mes pasado, para la comisión de custodia)
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sc_oro no deposita lingotes a nombre de un cliente: es de la consola de operación', ARRAY[
  'SET LOCAL ROLE sc_oro'] || pg_temp.deposito_fisico('Rosa', 'd5000000-0000-0000-0000-0000000000ff', 1000),
  'row-level security');
SELECT pg_temp.debe_fallar('ni los retira', pg_temp.deposito_fisico('Rosa', 'd5000000-0000-0000-0000-0000000000fe', 1000)
  || ARRAY['SET LOCAL ROLE sc_oro'] || pg_temp.retiro_fisico('Rosa', 'd5000000-0000-0000-0000-0000000000fd', 1000),
  'row-level security');
SELECT pg_temp.debe_pasar('Rosa deposita 100 g el día 1 de hace dos meses, al mediodía de la Ciudad de México',
  pg_temp.deposito_fisico_pasado('Rosa', 'd5000000-0000-0000-0000-000000000001', 100000,
                                 (pg_temp.mes(2)::timestamp + interval '18 hours') AT TIME ZONE 'UTC'));
SELECT pg_temp.debe_pasar('y 20 g el día 10 del mes pasado a las 23:30 de la Ciudad de México (el 11 en UTC)',
  pg_temp.deposito_fisico_pasado('Rosa', 'd5000000-0000-0000-0000-000000000002', 20000,
                                 (pg_temp.mes(1)::timestamp + interval '9 days' + interval '29 hours 30 minutes')
                                 AT TIME ZONE 'UTC'));
SELECT pg_temp.exigir('Rosa tiene 120 g respaldados por F/1234: pasivo = reserva', (
  pg_temp.saldo_oro('Rosa') = 120000 AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 120000
  AND pg_temp.oro_cuadra()
  AND (SELECT pasivo_clientes_mg = 120000 FROM ifpe.estado_reserva_oro)));
SELECT pg_temp.exigir('dos movimientos encadenados desde la génesis, con su fecha (el segundo, en el día 10 de la Ciudad de México)', (
  pg_temp.cadena_oro_integra()
  AND (SELECT ultima_secuencia = 2 FROM ifpe.ledger_oro_cabeza)
  AND (SELECT array_agg(ifpe.dia_cdmx(creado_en) ORDER BY secuencia) = ARRAY[pg_temp.mes(2), pg_temp.mes(1) + 9]
              AND array_agg((creado_en AT TIME ZONE 'UTC')::date ORDER BY secuencia) = ARRAY[pg_temp.mes(2), pg_temp.mes(1) + 10]
         FROM ifpe.transacciones_oro)));
SELECT pg_temp.exigir('cada depósito es una adquisición a valor de referencia (precio medio), sin enajenación', (
  pg_temp.lotes('Rosa') =
    '1/ADQUISICION/DEPOSITO_FISICO/100000.00000000/235000.00000000/VALOR_REFERENCIA/2350.00000000/100000.00000000/235000.00000000 '
    '2/ADQUISICION/DEPOSITO_FISICO/20000.00000000/47000.00000000/VALOR_REFERENCIA/2350.00000000/120000.00000000/282000.00000000'));

-- -----------------------------------------------------------------------------
-- 5. Compra y venta de oro
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('cotizaciones para Ana y Beto', pg_temp.cotizar('9a000000-0000-0000-0000-000000000002', 'Ana')
  || pg_temp.cotizar('9b000000-0000-0000-0000-000000000002', 'Beto'));
SELECT pg_temp.debe_fallar('más oro del que pagan los pesos (un µg)',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f1', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10000.001), 'ck_ifpe_conversiones_oro_importes');
SELECT pg_temp.debe_fallar('un costo del diferencial que no es el exacto',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f2', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10000.000, costo => 117.49), 'ck_ifpe_conversiones_oro_importes');
SELECT pg_temp.debe_fallar('a otro precio que el de la cotización (el medio)',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f3', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10050.000, precio => 2350.0000, costo => 0), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('con la cotización de otro cliente',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f4', '9b000000-0000-0000-0000-000000000002',
                    23617.50, 10000.000), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('con una cotización vencida',
  pg_temp.cotizacion_pasada('9a000000-0000-0000-0000-0000000000f0', 'Ana')
  || pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f5', '9a000000-0000-0000-0000-0000000000f0',
                       23617.50, 10000.000), 'SC_ORO_COTIZACION_VENCIDA');
SELECT pg_temp.debe_fallar('un movimiento del oro que no es el de la conversión',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f6', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10000.000, mg_movimiento => 10000.002), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('una compra cuyo oro no entra a la reserva del fideicomiso',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f7', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10000.000, mover_reserva => FALSE), 'SC_RESERVA_ORO_100');
SELECT pg_temp.debe_fallar('un movimiento en pesos de una compra de oro sin su conversión', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.mxn('Ana')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, ref_movimiento_espejo)
            VALUES (gen_random_uuid(), 'COMPRA_ORO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'oro:huerfano',
                    gen_random_uuid())$q$, pg_temp.mxn('Ana'))], 'SC_ORO_SIN_EXPLICACION');
SELECT pg_temp.debe_fallar('un movimiento del oro sin su conversión', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + 5 WHERE id = %L$q$, pg_temp.oro('Ana')),
  $q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + 5 WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$,
  format($q$INSERT INTO ifpe.transacciones_oro (id, tipo, cuenta_destino_id, reserva_oro_id, monto_mg, referencia_id,
                                                 clave_idempotencia)
            VALUES (gen_random_uuid(), 'COMPRA_ORO', %L, 'e2000000-0000-0000-0000-0000000000e2', 5, gen_random_uuid(),
                    'oro:huerfano')$q$, pg_temp.oro('Ana'))], 'SC_ORO_SIN_EXPLICACION');
SELECT pg_temp.debe_fallar('sc_oro no escribe otros movimientos en pesos: un depósito', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia)
            VALUES (gen_random_uuid(), 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', 10, 'oro:deposito')$q$,
         pg_temp.mxn('Ana'))], 'row-level security');
SELECT pg_temp.debe_fallar('ni otro rol los de una conversión de oro (sc_divisas)', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia,
                                             ref_movimiento_espejo)
            VALUES (gen_random_uuid(), 'VENTA_ORO', %L, 'e0000000-0000-0000-0000-00000000000e', 10, 'oro:divisas',
                    gen_random_uuid())$q$, pg_temp.mxn('Ana'))], 'row-level security');

SELECT pg_temp.debe_pasar('Ana compra 23 617.50 MXN de oro a 2 361.75 el gramo: 10 000.000 mg',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-000000000001', '9a000000-0000-0000-0000-000000000002',
                    23617.50, 10000.000));
SELECT pg_temp.exigir('con la venta de la cotización y 117.50 MXN de diferencial frente a la media (exacto)', (
  SELECT precio = 2361.75 AND precio_medio = 2350 AND diferencial_pb = 50 AND monto_mxn = 23617.50 AND monto_mg = 10000
         AND costo_diferencial = 117.50 AND motivo = 'CONVERSION' AND clave_idempotencia = 'oro:c2000000-0000-0000-0000-000000000001'
    FROM ifpe.conversiones_oro WHERE id = 'c2000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('salen 23 617.50 de su bóveda y de la reserva en pesos; entran 10 g a su cuenta y a F/1234', (
  pg_temp.total_mxn('Ana') = 6382.50 AND pg_temp.saldo_oro('Ana') = 10000
  AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 130000 AND pg_temp.oro_cuadra()
  AND (SELECT saldo = 35000 - 23617.50 FROM ifpe.reserva_custodia WHERE id = 'e0000000-0000-0000-0000-00000000000e')
  AND (SELECT tipo = 'COMPRA_ORO' AND monto = 23617.50 AND ref_movimiento_espejo = 'c2000000-0000-0000-0000-000000000001'
         FROM ifpe.transacciones WHERE id = md5('c2000000-0000-0000-0000-000000000001:mxn')::uuid)
  AND (SELECT tipo = 'COMPRA_ORO' AND monto_mg = 10000 AND referencia_id = 'c2000000-0000-0000-0000-000000000001'
              AND cuenta_destino_id = pg_temp.oro('Ana') AND reserva_oro_id = 'e2000000-0000-0000-0000-0000000000e2'
         FROM ifpe.transacciones_oro WHERE id = md5('c2000000-0000-0000-0000-000000000001:oro')::uuid)));
SELECT pg_temp.exigir('la compra pasa por PLD como una salida de la bóveda (COMPRA_ORO)', (
  SELECT count(*) = 1 AND bool_and(entidad = 'IFPE' AND sentido = 'SALIDA' AND monto = 23617.50 AND origen = 'EN_LINEA'
                                   AND resultado IN ('PERMITIDA', 'ALERTADA')
                                   AND clave_operacion = 'oro:c2000000-0000-0000-0000-000000000001')
    FROM aml.evaluaciones WHERE cliente_id = pg_temp.cli('Ana') AND canal = 'COMPRA_ORO'));
SELECT pg_temp.debe_fallar('la misma cotización dos veces',
  pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000f8', '9a000000-0000-0000-0000-000000000002',
                    2361.75, 1000.000), 'ux_ifpe_conversiones_oro_cotizacion');

SELECT pg_temp.debe_pasar('otra cotización para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000003', 'Ana'));
SELECT pg_temp.debe_fallar('más pesos de los que da el oro (un centavo)',
  pg_temp.convertir('Ana', 'ORO_A_MXN', 'c2000000-0000-0000-0000-0000000000f9', '9a000000-0000-0000-0000-000000000003',
                    5845.63, 2500.000), 'ck_ifpe_conversiones_oro_importes');
SELECT pg_temp.debe_fallar('vender más oro del que tiene',
  pg_temp.convertir('Ana', 'ORO_A_MXN', 'c2000000-0000-0000-0000-0000000000fa', '9a000000-0000-0000-0000-000000000003',
                    23382.50, 10000.001), 'ck_ifpe_cuentas_oro_saldo');
SELECT pg_temp.debe_pasar('Ana vende 2 500.000 mg a 2 338.25 el gramo: 5 845.62 MXN (al centavo, hacia abajo)',
  pg_temp.convertir('Ana', 'ORO_A_MXN', 'c2000000-0000-0000-0000-000000000002', '9a000000-0000-0000-0000-000000000003',
                    5845.62, 2500.000));
SELECT pg_temp.exigir('con la compra de la cotización y 29.38 MXN de diferencial (incluye el redondeo)', (
  SELECT precio = 2338.25 AND monto_mxn = 5845.62 AND costo_diferencial = 29.38
    FROM ifpe.conversiones_oro WHERE id = 'c2000000-0000-0000-0000-000000000002')
  AND pg_temp.total_mxn('Ana') = 12228.12 AND pg_temp.saldo_oro('Ana') = 7500
  AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 127500 AND pg_temp.oro_cuadra()
  AND NOT EXISTS (SELECT 1 FROM aml.evaluaciones WHERE transaccion_id = md5('c2000000-0000-0000-0000-000000000002:mxn')::uuid));
SELECT pg_temp.debe_fallar('Carla, sin verificar, no convierte', pg_temp.cotizar('9c000000-0000-0000-0000-000000000001', 'Carla')
  || pg_temp.convertir('Carla', 'ORO_A_MXN', 'c2000000-0000-0000-0000-0000000000fb', '9c000000-0000-0000-0000-000000000001',
                       2.33, 1.000), 'row-level security');

-- -----------------------------------------------------------------------------
-- 6. El ledger del oro
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('cada movimiento con el hash de su contenido y el eslabón del anterior; la cabeza en el último', (
  pg_temp.cadena_oro_integra()
  AND (SELECT (c.ultima_secuencia, c.ultimo_hash) = (t.secuencia, t.tx_hash)
         FROM ifpe.ledger_oro_cabeza c, ifpe.transacciones_oro t
        WHERE t.secuencia = (SELECT max(secuencia) FROM ifpe.transacciones_oro))
  AND (SELECT count(*) = 4 FROM ifpe.transacciones_oro)));
SELECT pg_temp.exigir('el payload canónico del oro y su hash: el vector de referencia (también en Rust y en el navegador)', (
  SELECT ifpe.payload_canonico_oro(x.t)
           = '9:SC-ORO-v1|1:1|36:70000000-0000-0000-0000-000000000001|10:COMPRA_ORO|~|36:2a000000-0000-0000-0000-00000000002a'
             '|36:e2000000-0000-0000-0000-0000000000e2|14:10000.00000000|36:cc000000-0000-0000-0000-000000000001'
             '|40:oro:cc000000-0000-0000-0000-000000000001|16:1796148000000000'
             '|64:0000000000000000000000000000000000000000000000000000000000000000'
         AND nucleo.sha256_hex(ifpe.payload_canonico_oro(x.t))
           = 'f4268ebcc552e09a1c573df606a75c2b96103ebc2e81577f79442bbcadadfa86'
    FROM (SELECT ROW('70000000-0000-0000-0000-000000000001'::uuid, 1, 'COMPRA_ORO', NULL::uuid,
                     '2a000000-0000-0000-0000-00000000002a'::uuid, 'e2000000-0000-0000-0000-0000000000e2'::uuid, 10000::numeric,
                     'cc000000-0000-0000-0000-000000000001'::uuid, 'oro:cc000000-0000-0000-0000-000000000001', repeat('0', 64),
                     repeat('f', 64), '2026-12-01 18:00:00+00'::timestamptz)::ifpe.transacciones_oro AS t) x));
SELECT pg_temp.exigir_y_deshacer('la base fija la secuencia, el eslabón, la fecha y el hash aunque el dueño mande otros', ARRAY[
  format($q$UPDATE ifpe.cuentas_oro SET saldo_mg = saldo_mg + 1000 WHERE id = %L$q$, pg_temp.oro('Rosa')),
  $q$UPDATE ifpe.reserva_oro SET saldo_mg = saldo_mg + 1000 WHERE id = 'e2000000-0000-0000-0000-0000000000e2'$q$,
  format($q$INSERT INTO ifpe.transacciones_oro (id, secuencia, tipo, cuenta_destino_id, reserva_oro_id, monto_mg,
                                                 clave_idempotencia, hash_anterior, tx_hash, creado_en)
            VALUES ('d5000000-0000-0000-0000-0000000000fc', 99, 'DEPOSITO_ORO', %L, 'e2000000-0000-0000-0000-0000000000e2',
                    1000, 'fisico:forzado', repeat('1', 64), repeat('2', 64), '2000-01-01')$q$, pg_temp.oro('Rosa'))],
  $q$SELECT t.secuencia = 5 AND t.creado_en BETWEEN now() AND clock_timestamp() AND t.hash_anterior <> repeat('1', 64)
            AND t.tx_hash <> repeat('2', 64) AND pg_temp.cadena_oro_integra()
       FROM ifpe.transacciones_oro t WHERE t.id = 'd5000000-0000-0000-0000-0000000000fc'$q$);
SELECT pg_temp.debe_fallar('un movimiento del oro no se corrige',
  ARRAY[$q$UPDATE ifpe.transacciones_oro SET monto_mg = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM ifpe.transacciones_oro$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se trunca', ARRAY[$q$TRUNCATE ifpe.transacciones_oro CASCADE$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir_y_deshacer('un monto alterado por fuera rompe la cadena del oro', ARRAY[
  'ALTER TABLE ifpe.transacciones_oro DISABLE TRIGGER trg_ifpe_tx_oro_inmutable',
  $q$UPDATE ifpe.transacciones_oro SET monto_mg = 10000.001 WHERE secuencia = 3$q$],
  'SELECT NOT pg_temp.cadena_oro_integra()');
SELECT pg_temp.debe_fallar('una conversión no se corrige',
  ARRAY[$q$UPDATE ifpe.conversiones_oro SET costo_diferencial = 0$q$], 'SC_LEDGER_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 7. Transferencias de oro entre clientes
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('a una clienta sin verificar',
  pg_temp.transferir('Ana', 'Carla', '07000000-0000-0000-0000-0000000000f1', 100), 'SC_KYC_REQUERIDO');
SELECT pg_temp.debe_fallar('valuada a un precio que ya no es el vigente (la transacción se repite)',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f2', 1000, precio => 2351), 'SC_ORO_PRECIO_CAMBIO');
SELECT pg_temp.debe_fallar('con un valor que no es el del precio medio',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f3', 1000, valor => 2350.01),
  'ck_ifpe_transferencias_oro_valor');
SELECT pg_temp.debe_fallar('a sí misma',
  pg_temp.transferir('Ana', 'Ana', '07000000-0000-0000-0000-0000000000f4', 1000), 'ck_ifpe_tx_oro_forma');
SELECT pg_temp.debe_fallar('más oro del que tiene',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f5', 7500.001), 'ck_ifpe_cuentas_oro_saldo');
SELECT pg_temp.debe_fallar('con un movimiento de otro peso',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f6', 1000, mg_movimiento => 999),
  'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('con una evaluación PLD de otro valor',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f7', 1000, valor_aml => 2000), 'SC_AML_EVALUACION');
SELECT pg_temp.exigir_y_deshacer('sin su evaluación en línea, cada parte queda con una DIFERIDA (y su aviso)',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-0000000000f8', 1000, aml => FALSE)
  || ARRAY['SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED'],
  $q$SELECT count(*) = 2 AND bool_and(entidad = 'ORO' AND origen = 'DIFERIDA' AND resultado = 'PENDIENTE_REEVALUACION'
                                      AND monto = 2350.00)
            AND array_agg(canal ORDER BY sentido) = ARRAY['ORO_RECIBIDO', 'ORO_ENVIADO']
       FROM aml.evaluaciones WHERE transaccion_id = '07000000-0000-0000-0000-0000000000f8'$q$);
SELECT pg_temp.debe_fallar('sc_oro no evalúa otra cosa con la envoltura del oro', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$SELECT ifpe.aml_evaluar_oro('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'SPEI_ENVIADO', 10, gen_random_uuid(), 'x',
                                 '{}')$q$], 'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.debe_fallar('ni otro rol la usa (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$SELECT ifpe.aml_evaluar_oro('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'ORO_ENVIADO', 10, gen_random_uuid(), 'x',
                                 '{}')$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ni sc_oro evalúa una compra de dólares', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'COMPRA_DIVISAS', 10, gen_random_uuid(), 'x',
                             '{}')$q$], 'SC_AML_PARAMETRO_INVALIDO');

SELECT pg_temp.debe_pasar('Ana envía 1 000 mg a Beto, al instante y sin comisión: 2 350.00 MXN al precio medio',
  pg_temp.transferir('Ana', 'Beto', '07000000-0000-0000-0000-000000000001', 1000));
SELECT pg_temp.exigir('el oro cambia de dueño sin tocar la reserva del fideicomiso', (
  pg_temp.saldo_oro('Ana') = 6500 AND pg_temp.saldo_oro('Beto') = 1000
  AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 127500 AND pg_temp.oro_cuadra()
  AND (SELECT precio_referencia = 2350 AND valor_mxn = 2350.00 AND clave_idempotencia = 'oro-transferencia:07000000-0000-0000-0000-000000000001'
         FROM ifpe.transferencias_oro WHERE id = '07000000-0000-0000-0000-000000000001')
  AND (SELECT tipo = 'TRANSFERENCIA_ORO' AND reserva_oro_id IS NULL AND monto_mg = 1000
         FROM ifpe.transacciones_oro WHERE referencia_id = '07000000-0000-0000-0000-000000000001')));
SELECT pg_temp.exigir('PLD evalúa a las dos partes en línea con la entidad ORO, valuadas en pesos, con su contraparte', (
  SELECT count(*) = 2
         AND bool_and(entidad = 'ORO' AND origen = 'EN_LINEA' AND monto = 2350.00 AND resultado IN ('PERMITIDA', 'ALERTADA')
                      AND clave_operacion = 'oro-transferencia:07000000-0000-0000-0000-000000000001')
         AND array_agg(format('%s/%s/%s/%s', cliente_id, sentido, canal, contraparte ->> 'cliente_id') ORDER BY sentido)
             = ARRAY['b0000000-0000-0000-0000-00000000000b/ENTRADA/ORO_RECIBIDO/a0000000-0000-0000-0000-00000000000a',
                     'a0000000-0000-0000-0000-00000000000a/SALIDA/ORO_ENVIADO/b0000000-0000-0000-0000-00000000000b']
    FROM aml.evaluaciones WHERE transaccion_id = '07000000-0000-0000-0000-000000000001'));
SELECT pg_temp.exigir('y entra a los movimientos de cada cliente (bandas, paso rápido y flujo circular)', (
  SELECT array_agg(format('%s/%s/%s/%s/%s', entidad, sentido, canal, monto, contraparte) ORDER BY creado_en)
         = ARRAY['IFPE/SALIDA/COMPRA_ORO/23617.50000000/',
                 'ORO/SALIDA/ORO_ENVIADO/2350.00000000/cliente:b0000000-0000-0000-0000-00000000000b']
    FROM aml.movimientos_cliente(pg_temp.cli('Ana'), now() - interval '1 hour', clock_timestamp(), NULL)
   WHERE canal IN ('COMPRA_ORO', 'ORO_ENVIADO', 'ORO_RECIBIDO'))
  AND (SELECT array_agg(format('%s/%s/%s/%s/%s', entidad, sentido, canal, monto, contraparte))
         = ARRAY['ORO/ENTRADA/ORO_RECIBIDO/2350.00000000/cliente:a0000000-0000-0000-0000-00000000000a']
         FROM aml.movimientos_cliente(pg_temp.cli('Beto'), now() - interval '1 hour', clock_timestamp(), NULL)
        WHERE canal LIKE 'ORO%'));
SELECT pg_temp.exigir('las dos partes la leen; nadie más', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM ifpe.transferencias_oro') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM ifpe.transferencias_oro') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM ifpe.transacciones_oro') = '1'
  AND pg_temp.leer(pg_temp.cli('Carla')::text, 'SELECT count(*)::text FROM ifpe.transferencias_oro') = '0'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM ifpe.transacciones_oro') = '3'));
SELECT pg_temp.debe_fallar('una transferencia no se corrige',
  ARRAY[$q$UPDATE ifpe.transferencias_oro SET concepto = 'Otro'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('el cliente no escribe una transferencia', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$INSERT INTO ifpe.transferencias_oro (id) VALUES (gen_random_uuid())$q$], 'permission denied');

-- -----------------------------------------------------------------------------
-- 8. Pago SPEI con oro
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('vender ⌈M·10^6 / compra⌉ µg da exactamente M al centavo mientras el gramo cueste menos de 10 000 MXN', (
  SELECT bool_and(trunc(ceil(m * 1000000 / 2338.25) / 1000 * 2338.25 / 1000, 2) = m
                  AND trunc(ceil(m * 1000000 / 9999.9999) / 1000 * 9999.9999 / 1000, 2) = m)
    FROM (SELECT g / 100.0 AS m FROM generate_series(1, 20000) g
          UNION ALL SELECT g * 1000.37 FROM generate_series(1, 500) g) x));
SELECT pg_temp.debe_pasar('otra cotización para Ana', pg_temp.cotizar('9a000000-0000-0000-0000-000000000004', 'Ana'));
SELECT pg_temp.debe_fallar('una venta para pagar sin su orden SPEI',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-0000000000f1', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.671,
                con_orden => FALSE, aml => FALSE), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('un pago que no es el de su orden',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-0000000000f2', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.671,
                monto_orden => 999.99), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('un excedente que no es el de la venta',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-0000000000f3', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.671,
                excedente => 0.01), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('una venta que no alcanza para el pago (un µg menos)',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-0000000000f4', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.670,
                mxn_venta => 999.99, excedente => 0), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('el pago de una venta ordinaria',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-0000000000f5', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.671,
                conversion => 'c2000000-0000-0000-0000-000000000002'), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('pagar comprando oro', pg_temp.cotizar('9a000000-0000-0000-0000-0000000000f6', 'Ana')
  || pg_temp.convertir('Ana', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000fc', '9a000000-0000-0000-0000-0000000000f6',
                       2361.75, 1000.000, motivo => 'PAGO_SPEI'), 'ck_ifpe_conversiones_oro_pago');
SELECT pg_temp.debe_pasar('Ana paga 1 000.00 MXN por SPEI a un proveedor con su oro: vende 427.671 mg a 2 338.25',
  pg_temp.pagar('Ana', '0a000000-0000-0000-0000-000000000001', '9a000000-0000-0000-0000-000000000004', 1000.00, 427.671));
SELECT pg_temp.exigir('la venta exacta (1 000.00, sin excedente), el retiro y la orden SPEI al tercero, unidos por el pago', (
  SELECT p.monto_pago = 1000.00 AND p.excedente_mxn = 0 AND c.motivo = 'PAGO_SPEI' AND c.sentido = 'ORO_A_MXN'
         AND c.monto_mg = 427.671 AND c.monto_mxn = 1000.00 AND o.monto = 1000.00 AND o.estado = 'PENDIENTE'
         AND o.cuenta_vinculada_id IS NULL AND o.beneficiario_clabe = '014180001111222239'
         AND o.beneficiario_nombre = 'Proveedor Externo'
         AND (SELECT tipo = 'RETIRO' AND monto = 1000.00 FROM ifpe.transacciones WHERE id = o.tx_retiro_id)
    FROM ifpe.pagos_oro_spei p
    JOIN ifpe.conversiones_oro c ON c.id = p.conversion_oro_id
    JOIN ifpe.spei_outbound o ON o.id = p.spei_outbound_id
   WHERE p.id = '0a000000-0000-0000-0000-000000000001')
  AND pg_temp.total_mxn('Ana') = 12228.12 AND pg_temp.saldo_oro('Ana') = 6072.329
  AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 127072.329 AND pg_temp.oro_cuadra());
SELECT pg_temp.exigir('el envío pasa por PLD; la venta no', (
  SELECT count(*) = 1 FROM aml.evaluaciones
   WHERE cliente_id = pg_temp.cli('Ana') AND canal = 'SPEI_ENVIADO' AND monto = 1000.00
     AND transaccion_id = md5('0a000000-0000-0000-0000-000000000001:retiro')::uuid)
  AND NOT EXISTS (SELECT 1 FROM aml.evaluaciones
                   WHERE transaccion_id = md5(md5('0a000000-0000-0000-0000-000000000001:venta')::uuid::text || ':mxn')::uuid));
SELECT pg_temp.exigir('Ana lee su pago; Beto no', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM ifpe.pagos_oro_spei') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM ifpe.pagos_oro_spei') = '0'));
SELECT pg_temp.debe_fallar('un pago no se corrige',
  ARRAY[$q$UPDATE ifpe.pagos_oro_spei SET excedente_mxn = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('sc_oro no escribe el pago (es de la orden SPEI)', ARRAY[
  'SET LOCAL ROLE sc_oro',
  $q$INSERT INTO ifpe.pagos_oro_spei (cliente_id) VALUES ('a0000000-0000-0000-0000-00000000000a')$q$], 'permission denied');

-- -----------------------------------------------------------------------------
-- 9. La comisión de custodia (almacenaje y seguro)
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('hace dos meses Rosa tuvo 100 g cada día: Σ cierres × 40 pb / 365, hacia abajo al µg', (
  SELECT c.dias = pg_temp.dias(2) AND c.tasa_anual_pb = 40
         AND c.tarifa_id = (SELECT id FROM ifpe.tarifas_custodia) AND c.saldo_promedio_mg = 100000
         AND c.comision_mg = div(100000::numeric * pg_temp.dias(2) * 40 * 1000, 3650000) / 1000
    FROM ifpe.comision_custodia_oro(pg_temp.oro('Rosa'), pg_temp.mes(2)) c));
SELECT pg_temp.exigir('el mes pasado, 100 g todos los días y 20 g más desde el día 10 (el de la Ciudad de México)', (
  SELECT c.dias = pg_temp.dias(1)
         AND c.saldo_promedio_mg = round((100000::numeric * pg_temp.dias(1) + 20000 * (pg_temp.dias(1) - 9)) / pg_temp.dias(1), 8)
         AND c.comision_mg = div((100000::numeric * pg_temp.dias(1) + 20000 * (pg_temp.dias(1) - 9)) * 40 * 1000, 3650000) / 1000
    FROM ifpe.comision_custodia_oro(pg_temp.oro('Rosa'), pg_temp.mes(1)) c));
SELECT pg_temp.exigir('la fórmula de una pasada es la suma de los saldos de cierre día por día', (
  SELECT bool_and(c.saldo_promedio_mg = round(pg_temp.suma_cierres(pg_temp.oro(n), pg_temp.mes(k)) / pg_temp.dias(k), 8)
                  AND c.comision_mg = div(pg_temp.suma_cierres(pg_temp.oro(n), pg_temp.mes(k)) * 40 * 1000, 3650000) / 1000)
    FROM unnest(ARRAY['Rosa', 'Ana', 'Beto']) n, generate_series(0, 3) k,
         LATERAL ifpe.comision_custodia_oro(pg_temp.oro(n), pg_temp.mes(k)) c));
SELECT pg_temp.debe_fallar('el periodo es el primer día de un mes', ARRAY[
  format($q$SELECT * FROM ifpe.comision_custodia_oro(%L, %L)$q$, pg_temp.oro('Rosa'), pg_temp.mes(1) + 1)],
  'SC_CUSTODIA_INVALIDA');
SELECT pg_temp.debe_fallar('el mes en curso no se cobra: no ha cerrado',
  pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-0000000000f1', pg_temp.mes(0)), 'SC_CUSTODIA_INVALIDA');
SELECT pg_temp.debe_fallar('una comisión que no es la que el ledger justifica',
  pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-0000000000f2', pg_temp.mes(1),
                 comision => (SELECT comision_mg + 0.001 FROM ifpe.comision_custodia_oro(pg_temp.oro('Rosa'), pg_temp.mes(1))),
                 cobrado => (SELECT comision_mg + 0.001 FROM ifpe.comision_custodia_oro(pg_temp.oro('Rosa'), pg_temp.mes(1)))),
  'SC_CUSTODIA_INVALIDA');
SELECT pg_temp.debe_fallar('un cobro con un movimiento de otro peso',
  pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-0000000000f3', pg_temp.mes(1), mg_movimiento => 1), 'SC_ORO_INCOHERENTE');
SELECT pg_temp.debe_fallar('una clienta congelada no paga la custodia (se cobra después)', ARRAY[
  $q$SELECT aml.congelar('f0000000-0000-0000-0000-00000000000f', 'AUTOMATICO', NULL, NULL, 100,
                         'Congelamiento de prueba de la custodia', NULL)$q$]
  || pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-0000000000f4', pg_temp.mes(2)), 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.exigir_y_deshacer('si el saldo ya no alcanza se cobra lo que hay y el resto se condona',
  pg_temp.transferir('Rosa', 'Ana', '07000000-0000-0000-0000-0000000000f9', 119999.990)
  || pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-0000000000f5', pg_temp.mes(1), cobrado => 0.010),
  $q$SELECT cobrado_mg = 0.010 AND condonado_mg = comision_mg - 0.010 AND comision_mg > 0.010 AND valor_mxn = 0.02
            AND pg_temp.saldo_oro('Rosa') = 0
       FROM ifpe.cobros_custodia_oro WHERE id = 'cc000000-0000-0000-0000-0000000000f5'$q$);
SELECT pg_temp.debe_pasar('Rosa paga la custodia de hace dos meses',
  pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-000000000001', pg_temp.mes(2)));
SELECT pg_temp.debe_pasar('y la del mes pasado',
  pg_temp.cobrar('Rosa', 'cc000000-0000-0000-0000-000000000002', pg_temp.mes(1)));
INSERT INTO r SELECT 'comisiones', to_jsonb(array_agg(comision_mg ORDER BY periodo)) FROM ifpe.cobros_custodia_oro;
SELECT pg_temp.exigir('cada cobro es la comisión del ledger, cobrada completa en oro y valuada al precio medio', (
  SELECT count(*) = 2
         AND bool_and(x.dias = c.dias AND x.saldo_promedio_mg = c.saldo_promedio_mg AND x.comision_mg = c.comision_mg
                      AND x.cobrado_mg = x.comision_mg AND x.condonado_mg = 0 AND x.precio_referencia = 2350
                      AND x.valor_mxn = trunc(x.cobrado_mg * 2350 / 1000, 2)
                      AND t.tipo = 'COMISION_CUSTODIA_AUC' AND t.monto_mg = x.cobrado_mg AND t.cuenta_origen_id = x.cuenta_oro_id
                      AND t.creado_en >= ifpe.fin_dia_cdmx((x.periodo + interval '1 month')::date - 1))
    FROM ifpe.cobros_custodia_oro x
    JOIN ifpe.transacciones_oro t ON t.id = x.tx_oro_id,
         LATERAL ifpe.comision_custodia_oro(x.cuenta_oro_id, x.periodo) c));
SELECT pg_temp.exigir('salen de su cuenta y de la reserva del fideicomiso: quedan como inventario de la institución', (
  pg_temp.saldo_oro('Rosa') = 120000 - (SELECT sum(cobrado_mg) FROM ifpe.cobros_custodia_oro)
  AND pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = 127072.329 - (SELECT sum(cobrado_mg) FROM ifpe.cobros_custodia_oro)
  AND pg_temp.oro_cuadra()));
SELECT pg_temp.exigir('un cobro posterior no cambia la comisión de los meses que ya cerraron', (
  SELECT bool_and(c.comision_mg = x.comision_mg)
    FROM ifpe.cobros_custodia_oro x, LATERAL ifpe.comision_custodia_oro(x.cuenta_oro_id, x.periodo) c));
SELECT pg_temp.debe_pasar('Ana no tenía oro el mes pasado: su cobro es de cero, sin movimiento',
  pg_temp.cobrar('Ana', 'cc000000-0000-0000-0000-000000000003', pg_temp.mes(1)));
SELECT pg_temp.exigir('sin cargo, sin precio y sin lote', (
  SELECT comision_mg = 0 AND cobrado_mg = 0 AND condonado_mg = 0 AND tx_oro_id IS NULL AND precio_referencia IS NULL
         AND valor_mxn IS NULL AND saldo_promedio_mg = 0
    FROM ifpe.cobros_custodia_oro WHERE id = 'cc000000-0000-0000-0000-000000000003'));
SELECT pg_temp.debe_fallar('el mismo mes no se cobra dos veces',
  pg_temp.cobrar('Ana', 'cc000000-0000-0000-0000-0000000000f6', pg_temp.mes(1)), 'ux_cobros_custodia_periodo');
SELECT pg_temp.exigir('cada cliente lee solo sus cobros', (
  pg_temp.leer(pg_temp.cli('Rosa')::text, 'SELECT count(*)::text FROM ifpe.cobros_custodia_oro') = '2'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM ifpe.cobros_custodia_oro') = '1'));
SELECT pg_temp.debe_fallar('un cobro no se corrige',
  ARRAY[$q$UPDATE ifpe.cobros_custodia_oro SET condonado_mg = 0$q$], 'SC_LEDGER_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 10. Los lotes fiscales (costo promedio ponderado)
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('los lotes de Ana: la compra, la venta, la transferencia y el pago, con su costo y su ganancia exactos', (
  pg_temp.lotes('Ana') =
    '1/ADQUISICION/COMPRA/10000.00000000/23617.50000000/PRECIO_PACTADO/10000.00000000/23617.50000000 '
    '2/ENAJENACION/VENTA/2500.00000000/5845.62000000/PRECIO_PACTADO/5904.37500000/-58.75500000/7500.00000000/17713.12500000 '
    '3/ENAJENACION/TRANSFERENCIA_ENVIADA/1000.00000000/2350.00000000/VALOR_REFERENCIA/2350.00000000/2361.75000000/-11.75000000/6500.00000000/15351.37500000 '
    '4/ENAJENACION/PAGO_SPEI/427.67100000/1000.00000000/PRECIO_PACTADO/1010.05198425/-10.05198425/6072.32900000/14341.32301575'));
SELECT pg_temp.exigir('Beto adquiere a valor de referencia lo que recibe', (
  pg_temp.lotes('Beto') =
    '1/ADQUISICION/TRANSFERENCIA_RECIBIDA/1000.00000000/2350.00000000/VALOR_REFERENCIA/2350.00000000/1000.00000000/2350.00000000'));
SELECT pg_temp.exigir('la comisión de custodia es una enajenación a valor de referencia', (
  SELECT count(*) = 2
         AND bool_and(l.evento = 'ENAJENACION' AND l.base_importe = 'VALOR_REFERENCIA' AND l.precio_referencia = 2350
                      AND l.cantidad_mg = x.cobrado_mg AND l.importe_mxn = x.valor_mxn
                      AND l.costo_liberado = round(l.costo_total_antes * l.cantidad_mg / l.saldo_mg_antes, 8))
    FROM kyc.lotes_fiscales_oro l JOIN ifpe.cobros_custodia_oro x ON x.tx_oro_id = l.tx_oro_id
   WHERE l.motivo = 'COMISION_CUSTODIA'));
SELECT pg_temp.exigir('el último lote de cada cliente es su saldo', (
  SELECT bool_and(o.saldo_mg = coalesce((SELECT l.saldo_mg_despues FROM kyc.lotes_fiscales_oro l
                                          WHERE l.cliente_id = o.cliente_id ORDER BY l.secuencia DESC LIMIT 1), 0))
    FROM ifpe.cuentas_oro o));
SELECT pg_temp.exigir_y_deshacer('un retiro de lingotes libera su costo sin enajenación', pg_temp.retiro_fisico('Rosa',
  'd5000000-0000-0000-0000-000000000003', 10000),
  $q$SELECT evento = 'SALIDA_SIN_ENAJENACION' AND motivo = 'RETIRO_FISICO' AND importe_mxn IS NULL AND ganancia IS NULL
            AND base_importe IS NULL AND costo_liberado = round(costo_total_antes * 10000 / saldo_mg_antes, 8)
       FROM kyc.lotes_fiscales_oro WHERE tx_oro_id = 'd5000000-0000-0000-0000-000000000003'$q$);
SELECT pg_temp.debe_fallar('ningún rol escribe un lote: solo los triggers', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$SELECT kyc.registrar_lote_oro(%L, 'd5000000-0000-0000-0000-000000000001', 'ADQUISICION', 'COMPRA', 1, 1,
                                          'PRECIO_PACTADO', NULL)$q$, pg_temp.cli('Ana'))], 'permission denied');
SELECT pg_temp.debe_fallar('un lote de más no cuadra con la cuenta', ARRAY[
  format($q$SELECT kyc.registrar_lote_oro(%L, 'd5000000-0000-0000-0000-000000000001', 'ADQUISICION', 'COMPRA', 1, 1,
                                          'PRECIO_PACTADO', NULL)$q$, pg_temp.cli('Ana'))], 'SC_LOTES_INCOHERENTES');
SELECT pg_temp.debe_fallar('ni una salida mayor que los lotes', ARRAY[
  format($q$SELECT kyc.registrar_lote_oro(%L, 'd5000000-0000-0000-0000-000000000001', 'ENAJENACION', 'VENTA', 7000, 1,
                                          'PRECIO_PACTADO', NULL)$q$, pg_temp.cli('Ana'))], 'SC_LOTES_INCOHERENTES');
SELECT pg_temp.debe_fallar('un costo liberado que no es el promedio', ARRAY[
  format($q$INSERT INTO kyc.lotes_fiscales_oro (cliente_id, secuencia, tx_oro_id, evento, motivo, cantidad_mg, importe_mxn,
                                                base_importe, costo_liberado, ganancia, saldo_mg_antes, costo_total_antes,
                                                saldo_mg_despues, costo_total_despues)
            VALUES (%L, 9, 'd5000000-0000-0000-0000-000000000001', 'ENAJENACION', 'VENTA', 1000, 2000, 'PRECIO_PACTADO', 1000,
                    1000, 6072.329, 14341.32301575, 5072.329, 13341.32301575)$q$, pg_temp.cli('Ana'))], 'ck_lotes_oro_costo');
SELECT pg_temp.debe_fallar('un lote no se corrige', ARRAY[$q$UPDATE kyc.lotes_fiscales_oro SET ganancia = 0$q$],
  'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.lotes_fiscales_oro$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir('cada cliente lee solo sus lotes', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.lotes_fiscales_oro') = '4'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.lotes_fiscales_oro') = '1'
  AND pg_temp.leer(pg_temp.cli('Carla')::text, 'SELECT count(*)::text FROM kyc.lotes_fiscales_oro') = '0'));

-- -----------------------------------------------------------------------------
-- 11. El respaldo de cada fideicomiso con sus lingotes
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('todo el oro de los clientes está en F/1234; F/5678 no respalda nada todavía', (
  pg_temp.reserva_oro('e2000000-0000-0000-0000-0000000000e2') = (SELECT sum(saldo_mg) FROM ifpe.cuentas_oro)
  AND pg_temp.reserva_oro('e3000000-0000-0000-0000-0000000000e3') = 0));
SELECT pg_temp.debe_fallar('retirar los dos lingotes de F/1234 deja su reserva sin respaldo', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE folio_fideicomiso = 'F/1234'$q$],
  'SC_LINGOTES_RESPALDO_100');
SELECT pg_temp.debe_pasar('retirar uno: el otro kilo respalda toda la reserva', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'AB1002'$q$]);
SELECT pg_temp.debe_fallar('un depósito de lingotes que excede los de su fideicomiso (un µg)',
  pg_temp.deposito_fisico('Rosa', 'd5000000-0000-0000-0000-0000000000fb', 500000.001, 'e3000000-0000-0000-0000-0000000000e3'),
  'SC_LINGOTES_RESPALDO_100');
SELECT pg_temp.exigir_y_deshacer('hasta el peso de sus lingotes, sí', pg_temp.deposito_fisico('Rosa',
  'd5000000-0000-0000-0000-0000000000fa', 500000, 'e3000000-0000-0000-0000-0000000000e3')
  || ARRAY['SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED'],
  $q$SELECT pg_temp.reserva_oro('e3000000-0000-0000-0000-0000000000e3') = 500000 AND pg_temp.oro_cuadra()$q$);

-- -----------------------------------------------------------------------------
-- 12. Tesorería de una persona moral: Dorado Comercial
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Dorado es una persona moral sin verificar: no opera', (
  SELECT tipo_persona = 'MORAL' AND estatus_kyc = 'PENDIENTE' FROM kyc.clientes WHERE id = pg_temp.cli('Dorado'))
  AND NOT kyc.puede_operar(pg_temp.cli('Dorado')));
SELECT pg_temp.debe_fallar('el expediente de empresa de una persona física', pg_temp.expediente(cliente => 'Ana'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('un representante legal que no es persona física', pg_temp.expediente(representante => 'Dorado'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('un RFC que no es de persona moral', pg_temp.expediente(rfc => 'DC0150302AB1'),
  'empresas_perfil_rfc_check');
SELECT pg_temp.debe_fallar('una constitución futura', pg_temp.expediente(fecha => '2999-01-01'), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('un poder anterior a la constitución', pg_temp.expediente(poder => '2014-01-01'),
  'ck_empresas_perfil_poder');
SELECT pg_temp.debe_fallar('sc_kyc no escribe el estado de un expediente nuevo', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$INSERT INTO kyc.empresas_perfil (cliente_id, estado) VALUES (%L, 'VERIFICADA')$q$, pg_temp.cli('Dorado'))],
  'permission denied');
SELECT pg_temp.debe_fallar('ni el dueño del esquema lo da de alta verificado', ARRAY[
  format($q$INSERT INTO kyc.empresas_perfil (cliente_id, rfc, razon_social, fecha_constitucion, acta_numero_escritura,
                                             acta_fedatario_nombre, acta_fedatario_numero, acta_entidad, folio_mercantil,
                                             representante_cliente_id, poder_numero_escritura, poder_fecha, estado,
                                             revisado_por, revisado_en)
            VALUES (%L, 'DCO150302AB1', 'Dorado Comercial, S.A. de C.V.', '2015-03-02', '12345', 'Lic. Ramón Notario Público',
                    '45', 'Ciudad de México', 'N-2015012345', %L, '23456', '2020-05-10', 'VERIFICADA', %L, now())$q$,
         pg_temp.cli('Dorado'), pg_temp.cli('Rosa'), pg_temp.cli('Olga'))], 'un expediente nace en revisión');
SELECT pg_temp.debe_pasar('Dorado envía su expediente: RFC, razón social, acta constitutiva, folio mercantil y su representante',
  pg_temp.expediente());
INSERT INTO r SELECT 'envio1', to_jsonb(enviado_en) FROM kyc.empresas_perfil WHERE cliente_id = pg_temp.cli('Dorado');
SELECT pg_temp.exigir('en revisión, con su fecha de envío, sin dictamen; Dorado sigue sin operar', (
  SELECT estado = 'EN_REVISION' AND revisado_por IS NULL AND revisado_en IS NULL AND motivo_rechazo IS NULL
         AND enviado_en BETWEEN now() AND clock_timestamp()
    FROM kyc.empresas_perfil WHERE cliente_id = pg_temp.cli('Dorado'))
  AND NOT kyc.puede_operar(pg_temp.cli('Dorado')));
SELECT pg_temp.debe_fallar('un segundo expediente para Dorado', pg_temp.expediente(rfc => 'DCO150302AB2'),
  'empresas_perfil_pkey');

SELECT pg_temp.debe_fallar('el papel de representante para quien no es el representante del expediente',
  pg_temp.otorgar('Ana', 'ADMIN_TESORERIA', representante => TRUE), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('otros papeles antes de verificarse', pg_temp.otorgar('Ana', 'OPERADOR_PAGOS'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('un papel que no otorga la empresa', pg_temp.otorgar('Rosa', 'ADMIN_TESORERIA', TRUE, 'Rosa'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('el representante no es operador de pagos', pg_temp.otorgar('Rosa', 'OPERADOR_PAGOS', TRUE),
  'ck_usuarios_empresa_representante');
SELECT pg_temp.debe_pasar('Dorado pide a Rosa que acepte la representación (ADMIN_TESORERIA)',
  pg_temp.otorgar('Rosa', 'ADMIN_TESORERIA', TRUE));
SELECT pg_temp.debe_fallar('un segundo papel vigente para Rosa', pg_temp.otorgar('Rosa', 'ADMIN_TESORERIA', TRUE),
  'ux_usuarios_empresa_vigente');

SELECT pg_temp.debe_fallar('la empresa no se dictamina a sí misma (sc_kyc escribe el estado solo para enviarlo)', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$UPDATE kyc.empresas_perfil SET estado = 'VERIFICADA' WHERE cliente_id = %L$q$, pg_temp.cli('Dorado'))],
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('la mesa de KYC dictamina con su credencial de operador', pg_temp.dictaminar('VERIFICADA', operador => NULL),
  'SC_KYC_OPERADOR_INVALIDO');
SELECT pg_temp.debe_fallar('la credencial de un cliente no es de operador',
  pg_temp.dictaminar('VERIFICADA', operador => 'a0000000-0000-0000-0000-00000000000a'), 'SC_KYC_OPERADOR_INVALIDO');
SELECT pg_temp.debe_fallar('un operador no dictamina el expediente de la empresa que representa', ARRAY[
  $q$INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES ('f0000000-0000-0000-0000-00000000000f', 'x', 'OPERADOR')$q$]
  || pg_temp.dictaminar('RECHAZADA', 'Revisión', operador => 'f0000000-0000-0000-0000-00000000000f'), 'SC_KYC_AUTODICTAMEN');
SELECT pg_temp.debe_fallar('verificada sin que el representante acepte', pg_temp.dictaminar('VERIFICADA'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('rechazada sin motivo', pg_temp.dictaminar('RECHAZADA'), 'ck_empresas_perfil_dictamen');
SELECT pg_temp.debe_fallar('el motivo lo lee la empresa: no nombra la prevención de lavado (0032)',
  pg_temp.dictaminar('RECHAZADA', 'Rechazado por una alerta PLD'), 'SC_KYC_MOTIVO');
SELECT pg_temp.debe_fallar('ni en inglés, con otra grafía', pg_temp.dictaminar('RECHAZADA', 'Compliance review pending'),
  'SC_KYC_MOTIVO');
SELECT pg_temp.debe_fallar('el dictamen no cambia los datos del expediente',
  pg_temp.dictaminar('RECHAZADA', 'Revisión', rol => NULL, extra => $q$, razon_social = 'Otra, S.A.'$q$), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_pasar('la mesa de KYC rechaza el expediente: el acta no es legible',
  pg_temp.dictaminar('RECHAZADA', 'El acta constitutiva no es legible'));
SELECT pg_temp.exigir('rechazado por la operadora, con su fecha y su motivo; Dorado sigue sin verificar', (
  SELECT estado = 'RECHAZADA' AND revisado_por = pg_temp.cli('Olga') AND revisado_en BETWEEN now() AND clock_timestamp()
         AND motivo_rechazo = 'El acta constitutiva no es legible'
    FROM kyc.empresas_perfil WHERE cliente_id = pg_temp.cli('Dorado'))
  AND (SELECT estatus_kyc = 'PENDIENTE' FROM kyc.clientes WHERE id = pg_temp.cli('Dorado')));
SELECT pg_temp.debe_fallar('un expediente rechazado no se dictamina otra vez sin corregirse', pg_temp.dictaminar('VERIFICADA'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_pasar('Dorado corrige el acta y lo envía de nuevo', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$UPDATE kyc.empresas_perfil SET acta_numero_escritura = '12346', estado = 'EN_REVISION' WHERE cliente_id = %L$q$,
         pg_temp.cli('Dorado')),
  'RESET ROLE']);
SELECT pg_temp.exigir('vuelve a la fila de revisión con un envío nuevo, sin el dictamen anterior', (
  SELECT estado = 'EN_REVISION' AND revisado_por IS NULL AND revisado_en IS NULL AND motivo_rechazo IS NULL
         AND enviado_en > (SELECT (v #>> '{}')::timestamptz FROM r WHERE k = 'envio1')
    FROM kyc.empresas_perfil WHERE cliente_id = pg_temp.cli('Dorado')));
SELECT pg_temp.debe_fallar('aceptar un papel exige que la persona pueda operar (Rosa suspendida)', ARRAY[
  $q$UPDATE kyc.clientes SET estatus_kyc = 'SUSPENDIDO', en_lista_bloqueadas = TRUE WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$]
  || pg_temp.responder('Rosa', 'ACTIVO'), 'SC_KYC_REQUERIDO');
SELECT pg_temp.debe_pasar('Rosa acepta la representación', pg_temp.responder('Rosa', 'ACTIVO'));
SELECT pg_temp.exigir('Rosa ya es ADMIN_TESORERIA de Dorado', (
  SELECT estado = 'ACTIVO' AND respondido_en IS NOT NULL
    FROM kyc.usuarios_empresa WHERE usuario_id = pg_temp.cli('Rosa'))
  AND kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Rosa')) = 'ADMIN_TESORERIA');
SELECT pg_temp.debe_fallar('el dictamen es sobre el envío tal como llegó', pg_temp.dictaminar('VERIFICADA', rol => NULL,
  extra => ', enviado_en = now()'), 'SC_EMPRESA_INVALIDA');
-- 0037: una persona moral se verifica con al menos un beneficiario controlador.
SELECT pg_temp.debe_pasar('Dorado declara a su beneficiario controlador (0037)', ARRAY[
  format($q$INSERT INTO kyc.beneficiarios_controladores (empresa_id, nombre_completo, curp, nacionalidad, tipo_participacion,
                                                         porcentaje_participacion, mecanismo_control, documento_tipo,
                                                         documento_numero)
            VALUES (%L, 'Rosa Prueba', 'PURR800101MDFRSS09', 'MX', 'DIRECTA', 60.00, 'PROPIEDAD', 'INE', 'IDMEX1234567')$q$,
         pg_temp.cli('Dorado'))]);
SELECT pg_temp.debe_pasar('la mesa de KYC verifica el expediente', pg_temp.dictaminar('VERIFICADA'));
SELECT pg_temp.exigir('la cuenta de Dorado queda VERIFICADO con su razón social, su RFC y su acta (la biometría no aplica)', (
  SELECT c.estatus_kyc = 'VERIFICADO' AND c.nombre = 'Dorado Comercial, S.A. de C.V.' AND c.rfc = 'DCO150302AB1'
         AND c.documento_identidad_tipo = 'ACTA_CONSTITUTIVA' AND c.documento_identidad_numero = '12346'
         AND c.kyc_verificado_en = e.revisado_en AND e.revisado_por = pg_temp.cli('Olga')
    FROM kyc.clientes c JOIN kyc.empresas_perfil e ON e.cliente_id = c.id WHERE c.id = pg_temp.cli('Dorado'))
  AND (SELECT estado_kyc = 'PENDIENTE' FROM kyc.kyc_perfiles WHERE cliente_id = pg_temp.cli('Dorado'))
  AND kyc.puede_operar(pg_temp.cli('Dorado'))
  AND kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Dorado')) = 'TITULAR');
SELECT pg_temp.debe_fallar('un expediente verificado no cambia', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$UPDATE kyc.empresas_perfil SET folio_mercantil = 'N-1' WHERE cliente_id = %L$q$, pg_temp.cli('Dorado'))],
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('ni se rechaza después', pg_temp.dictaminar('RECHAZADA', 'Revisión'), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.empresas_perfil$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('el expediente biométrico de una persona moral no cambia de estado', ARRAY[
  format($q$UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = 'Revisión' WHERE cliente_id = %L$q$,
         pg_temp.cli('Dorado'))], 'SC_KYC_TRANSICION');

SELECT pg_temp.debe_fallar('los usuarios de una empresa son personas físicas', pg_temp.otorgar('Dorado', 'AUDITOR_EXTERNO'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_pasar('verificada, Dorado delega: Ana opera pagos, Beto audita y Carla operaría pagos',
  pg_temp.otorgar('Ana', 'OPERADOR_PAGOS') || pg_temp.otorgar('Beto', 'AUDITOR_EXTERNO')
  || pg_temp.otorgar('Carla', 'OPERADOR_PAGOS'));
SELECT pg_temp.debe_fallar('un segundo papel vigente para Ana', pg_temp.otorgar('Ana', 'AUDITOR_EXTERNO'),
  'ux_usuarios_empresa_vigente');
SELECT pg_temp.debe_fallar('Carla, sin KYC, no acepta', pg_temp.responder('Carla', 'ACTIVO'), 'SC_KYC_REQUERIDO');
SELECT pg_temp.debe_pasar('Ana y Beto aceptan; Carla rechaza', pg_temp.responder('Ana', 'ACTIVO')
  || pg_temp.responder('Beto', 'ACTIVO') || pg_temp.responder('Carla', 'RECHAZADO'));
SELECT pg_temp.exigir('cada quien con su papel', (
  kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Ana')) = 'OPERADOR_PAGOS'
  AND kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Beto')) = 'AUDITOR_EXTERNO'
  AND kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Carla')) IS NULL
  AND kyc.rol_en_empresa(pg_temp.cli('Ana'), pg_temp.cli('Ana')) IS NULL));
SELECT pg_temp.debe_fallar('un papel no cambia de rol (se revoca y se otorga otro)', ARRAY[
  format($q$UPDATE kyc.usuarios_empresa SET rol = 'ADMIN_TESORERIA' WHERE usuario_id = %L$q$, pg_temp.cli('Ana'))],
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('uno rechazado no se acepta después', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$UPDATE kyc.usuarios_empresa SET estado = 'ACTIVO' WHERE usuario_id = %L$q$, pg_temp.cli('Carla'))],
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('los papeles los revoca la empresa', pg_temp.responder('Ana', 'REVOCADO', revoca => 'Rosa'),
  'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('el representante de una empresa verificada no se revoca aquí (mesa de KYC)',
  pg_temp.responder('Rosa', 'REVOCADO', revoca => 'Dorado'), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_pasar('Dorado revoca el papel de Ana', pg_temp.responder('Ana', 'REVOCADO', revoca => 'Dorado'));
SELECT pg_temp.exigir('Ana ya no tiene papel; queda la historia', (
  kyc.rol_en_empresa(pg_temp.cli('Dorado'), pg_temp.cli('Ana')) IS NULL
  AND (SELECT estado = 'REVOCADO' AND revocado_por = pg_temp.cli('Dorado') AND revocado_en IS NOT NULL
         FROM kyc.usuarios_empresa WHERE usuario_id = pg_temp.cli('Ana'))));
SELECT pg_temp.debe_fallar('un papel revocado no vuelve', ARRAY[
  format($q$UPDATE kyc.usuarios_empresa SET estado = 'ACTIVO', revocado_por = NULL, revocado_en = NULL WHERE usuario_id = %L$q$,
         pg_temp.cli('Ana'))], 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.usuarios_empresa$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir('la empresa y sus administradores ven el expediente y todos los papeles; cada persona, el suyo', (
  pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.empresas_perfil') = '1'
  AND pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.usuarios_empresa') = '4'
  AND pg_temp.leer(pg_temp.cli('Rosa')::text, 'SELECT count(*)::text FROM kyc.empresas_perfil') = '1'
  AND pg_temp.leer(pg_temp.cli('Rosa')::text, 'SELECT count(*)::text FROM kyc.usuarios_empresa') = '4'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.empresas_perfil') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.usuarios_empresa') = '4'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.empresas_perfil') = '0'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.usuarios_empresa') = '1'
  AND pg_temp.leer(pg_temp.cli('Carla')::text, 'SELECT count(*)::text FROM kyc.usuarios_empresa') = '1'
  AND pg_temp.leer(pg_temp.cli('Carla')::text,
                   format('SELECT kyc.rol_en_empresa(%L, %L)', pg_temp.cli('Dorado'), pg_temp.cli('Carla'))) IS NULL));
SELECT pg_temp.debe_fallar('el cliente no escribe su expediente ni sus papeles (los escribe la API)', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'd0000000-0000-0000-0000-00000000000d', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$UPDATE kyc.usuarios_empresa SET estado = 'REVOCADO'$q$], 'permission denied');

SELECT pg_temp.debe_pasar('Dorado recibe 50 000 por SPEI', pg_temp.depositar('Dorado', 50000, 'AU0003'));
SELECT pg_temp.debe_pasar('y compra 10 g de oro', pg_temp.cotizar('9d000000-0000-0000-0000-000000000001', 'Dorado')
  || pg_temp.convertir('Dorado', 'MXN_A_ORO', 'c2000000-0000-0000-0000-000000000003', '9d000000-0000-0000-0000-000000000001',
                       23617.50, 10000.000));
SELECT pg_temp.debe_pasar('Dorado paga a Rosa con 500 mg de oro, al instante y sin comisión',
  pg_temp.transferir('Dorado', 'Rosa', '07000000-0000-0000-0000-000000000002', 500));
SELECT pg_temp.exigir('la tesorería de Dorado en oro, con sus lotes', (
  pg_temp.saldo_oro('Dorado') = 9500 AND pg_temp.total_mxn('Dorado') = 50000 - 23617.50
  AND pg_temp.lotes('Dorado') =
    '1/ADQUISICION/COMPRA/10000.00000000/23617.50000000/PRECIO_PACTADO/10000.00000000/23617.50000000 '
    '2/ENAJENACION/TRANSFERENCIA_ENVIADA/500.00000000/1175.00000000/VALOR_REFERENCIA/2350.00000000/1180.87500000/-5.87500000/9500.00000000/22436.62500000'));
SELECT pg_temp.exigir_y_deshacer('sin un representante en condiciones de operar, la empresa tampoco opera', ARRAY[
  $q$UPDATE kyc.clientes SET estatus_kyc = 'SUSPENDIDO', en_lista_bloqueadas = TRUE WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$],
  format('SELECT NOT kyc.puede_operar(%L) AND NOT kyc.puede_operar(%L)', pg_temp.cli('Rosa'), pg_temp.cli('Dorado')));
SELECT pg_temp.exigir_y_deshacer('ni la empresa en la lista de personas bloqueadas', ARRAY[
  $q$UPDATE kyc.clientes SET estatus_kyc = 'SUSPENDIDO', en_lista_bloqueadas = TRUE WHERE id = 'd0000000-0000-0000-0000-00000000000d'$q$],
  format('SELECT kyc.puede_operar(%L) AND NOT kyc.puede_operar(%L)', pg_temp.cli('Rosa'), pg_temp.cli('Dorado')));

-- -----------------------------------------------------------------------------
-- 13. Un cliente congelado: Beto
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Beto queda congelado', ARRAY[
  $q$SELECT aml.congelar('b0000000-0000-0000-0000-00000000000b', 'AUTOMATICO', NULL, NULL, 100,
                         'Congelamiento de prueba del oro', NULL)$q$]);
SELECT pg_temp.debe_pasar('una cotización para Beto (informativa: sigue permitida)',
  pg_temp.cotizar('9b000000-0000-0000-0000-000000000003', 'Beto'));
SELECT pg_temp.debe_fallar('congelado, no envía oro (el error constante)',
  pg_temp.transferir('Beto', 'Ana', '07000000-0000-0000-0000-0000000000fa', 100), 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('ni lo vende',
  pg_temp.convertir('Beto', 'ORO_A_MXN', 'c2000000-0000-0000-0000-0000000000fd', '9b000000-0000-0000-0000-000000000003',
                    233.82, 100.000), 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('ni compra',
  pg_temp.convertir('Beto', 'MXN_A_ORO', 'c2000000-0000-0000-0000-0000000000fe', '9b000000-0000-0000-0000-000000000003',
                    236.18, 100.000), 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_pasar('pero recibe oro, que queda inmóvil: Rosa le envía 100 mg',
  pg_temp.transferir('Rosa', 'Beto', '07000000-0000-0000-0000-000000000003', 100));
SELECT pg_temp.exigir('lo recibido no se retiene (la retención es de la bóveda en pesos)', (
  pg_temp.saldo_oro('Beto') = 1100
  AND (SELECT resultado IN ('PERMITIDA', 'ALERTADA') FROM aml.evaluaciones
        WHERE transaccion_id = '07000000-0000-0000-0000-000000000003' AND sentido = 'ENTRADA')));

-- -----------------------------------------------------------------------------
-- 14. La actividad del cliente y el expediente PLD
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana ve su compra, su venta y su pago con oro, en Operaciones, con los mg y el precio por gramo', (
  pg_temp.leer(pg_temp.cli('Ana')::text, $q$
    SELECT string_agg(format('%s/%s/%s/%s/%s/%s/%s', categoria, tipo, sentido, monto, divisa, monto_divisa, tasa_cambio),
                      ' ' ORDER BY secuencia)
      FROM ifpe.v_actividad WHERE conversion_id IS NOT NULL$q$)
  = 'OPERACIONES/CAMBIO_A_ORO/SALIDA/23617.50000000/XAU/10000.00000000/2361.75000000 '
    'OPERACIONES/CAMBIO_DE_ORO/ENTRADA/5845.62000000/XAU/2500.00000000/2338.25000000 '
    'OPERACIONES/CAMBIO_DE_ORO/ENTRADA/1000.00000000/XAU/427.67100000/2338.25000000'));
SELECT pg_temp.exigir('el pago al proveedor, en Retiros', (
  pg_temp.leer(pg_temp.cli('Ana')::text, $q$
    SELECT string_agg(format('%s/%s/%s/%s/%s', categoria, tipo, sentido, monto, contraparte), ' ')
      FROM ifpe.v_actividad WHERE categoria = 'RETIROS'$q$)
  = 'RETIROS/PAGO/SALIDA/1000.00000000/Proveedor Externo'));
SELECT pg_temp.exigir('y sigue cuadrando con su efectivo en pesos', (
  pg_temp.leer(pg_temp.cli('Ana')::text, $q$
    SELECT sum(CASE sentido WHEN 'ENTRADA' THEN monto ELSE -monto END)::text FROM ifpe.v_actividad$q$)::numeric
  = pg_temp.total_mxn('Ana')));
SELECT pg_temp.exigir('el expediente PLD muestra la cuenta en oro', (
  aml.cuentas_json(pg_temp.cli('Ana')) -> 'oro' ->> 'saldo_mg' = '6072.32900000'
  AND aml.cuentas_json(pg_temp.cli('Ana')) -> 'oro' ->> 'id' = pg_temp.oro('Ana')::text));

-- -----------------------------------------------------------------------------
-- 15. Proof of Reserve: el árbol del oro y los lingotes
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la hoja del oro: el vector de referencia (también en Rust y en el navegador)',
  pg_temp.hoja_oro('1a000000-0000-0000-0000-00000000001a', 6072.329, repeat('07', 32))
  = '13788f034626b2561a2cb69eb584ecdfa76b7f453e1d14dd3d146bec9af1471b');
SELECT pg_temp.exigir('un lingote en el inventario y el hash de un inventario de uno: los vectores de referencia', (
  ifpe.campos_lingote('Fiduciaria Ejemplo', 'F/1234', 'Refinadora Uno', 'AB1001', 999.9::numeric(5,1),
                      1000000::numeric(18,8), FALSE)
    = '18:Fiduciaria Ejemplo|6:F/1234|14:Refinadora Uno|6:AB1001|5:999.9|16:1000000.00000000|8:CUSTODIA'
  AND nucleo.sha256_hex(concat_ws('|', nucleo.campo('SC-POR-v1:lingotes'), nucleo.campo('1'),
                                  ifpe.campos_lingote('Fiduciaria Ejemplo', 'F/1234', 'Refinadora Uno', 'AB1001',
                                                      999.9::numeric(5,1), 1000000::numeric(18,8), FALSE)))
    = 'fca490bd104789740891b76d480c4313db6c9b59cbca5954466aedc89c4c1c78'));
SELECT pg_temp.exigir_y_deshacer('con AB1001 como único lingote en custodia, el inventario vivo tiene ese hash', ARRAY[
  $q$UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO' WHERE numero_serie = 'CD2001'$q$],
  $q$SELECT ifpe.hash_inventario_lingotes() = 'fca490bd104789740891b76d480c4313db6c9b59cbca5954466aedc89c4c1c78'$q$);
SELECT pg_temp.debe_fallar('con oro en custodia, un corte sin su árbol del oro',
  pg_temp.corte('ce000000-0000-0000-0000-000000000001', ARRAY[]::text[]), 'SC_CORTE_INCOMPLETO');
SELECT pg_temp.debe_fallar('un ancla que no es la cabeza del ledger del oro',
  pg_temp.corte('ce000000-0000-0000-0000-000000000002', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000002', secuencia => 'l.ultima_secuencia - 1'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000002'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000002')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('un pasivo distinto de la reserva',
  pg_temp.corte('ce000000-0000-0000-0000-000000000003', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000003', reserva => 'e.activo_reserva_mg + 0.001')]),
  'ck_cortes_oro_100');
SELECT pg_temp.debe_fallar('una lista de lingotes a la que le falta uno',
  pg_temp.corte('ce000000-0000-0000-0000-000000000004', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000004'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000004'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000004', sin => 'CD2001')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('los lingotes fuera del orden canónico',
  pg_temp.corte('ce000000-0000-0000-0000-000000000005', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000005'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000005'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000005', orden => 'numero_serie DESC')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('un hash de inventario que no es el de su lista',
  pg_temp.corte('ce000000-0000-0000-0000-000000000006', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000006', inventario => 'repeat(''c'', 64)'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000006'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000006')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('unas hojas a las que les falta una cuenta',
  pg_temp.corte('ce000000-0000-0000-0000-000000000007', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000007'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000007', sin => '1b000000-0000-0000-0000-00000000001b'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000007')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_fallar('una hoja cuyo hash no es el de su contenido',
  pg_temp.corte('ce000000-0000-0000-0000-000000000008', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000008'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000008', sal_del_hash => '08'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000008')]), 'SC_CORTE_INVALIDO');
SELECT pg_temp.debe_pasar('el corte con su árbol del oro, su reserva, sus lingotes en custodia y su ancla',
  pg_temp.corte('ce000000-0000-0000-0000-000000000009', ARRAY[
    pg_temp.arbol_oro('ce000000-0000-0000-0000-000000000009'),
    pg_temp.hojas_oro('ce000000-0000-0000-0000-000000000009'),
    pg_temp.lingotes_oro('ce000000-0000-0000-0000-000000000009')]));
SELECT pg_temp.exigir('compromete cada saldo en oro con la bóveda MXN de su cliente (Ana: el vector de referencia)', (
  SELECT array_agg(cuenta_id::text ORDER BY indice)
         = ARRAY['1a000000-0000-0000-0000-00000000001a', '1b000000-0000-0000-0000-00000000001b',
                 '1d000000-0000-0000-0000-00000000001d', '1f000000-0000-0000-0000-00000000001f']
         AND bool_or(cuenta_id = '1a000000-0000-0000-0000-00000000001a' AND saldo_mg = 6072.329
                     AND hoja_hash = '13788f034626b2561a2cb69eb584ecdfa76b7f453e1d14dd3d146bec9af1471b')
    FROM ifpe.cortes_reserva_hojas_oro WHERE corte_id = 'ce000000-0000-0000-0000-000000000009'));
SELECT pg_temp.exigir('publica los dos lingotes en custodia (AB1001 y CD2001) y el hash de su inventario', (
  SELECT array_agg(folio_fideicomiso || ':' || numero_serie ORDER BY indice) = ARRAY['F/1234:AB1001', 'F/5678:CD2001']
    FROM ifpe.cortes_reserva_lingotes_oro WHERE corte_id = 'ce000000-0000-0000-0000-000000000009')
  AND (SELECT num_lingotes = 2 AND total_lingotes_mg = 1500000 AND hash_inventario = ifpe.hash_inventario_lingotes()
              AND hash_inventario = ifpe.hash_inventario_corte(corte_id) AND total_reserva_mg = total_pasivo_mg
              AND total_pasivo_mg = (SELECT sum(saldo_mg) FROM ifpe.cuentas_oro)
              AND secuencia_ledger = (SELECT ultima_secuencia FROM ifpe.ledger_oro_cabeza)
         FROM ifpe.cortes_reserva_oro WHERE corte_id = 'ce000000-0000-0000-0000-000000000009'));
SELECT pg_temp.debe_fallar('un árbol del oro publicado no se corrige',
  ARRAY[$q$UPDATE ifpe.cortes_reserva_oro SET total_pasivo_mg = 0$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni sus hojas', ARRAY[$q$DELETE FROM ifpe.cortes_reserva_hojas_oro$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni su lista de lingotes', ARRAY[$q$UPDATE ifpe.cortes_reserva_lingotes_oro SET indice = indice$q$],
  'SC_LEDGER_INMUTABLE');

SELECT pg_temp.debe_pasar('la constancia de la fiduciaria de F/1234: un lingote, 1 kg, con el hash del documento firmado', ARRAY[
  $q$INSERT INTO ifpe.constancias_fideicomiso (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg,
                                               documento_sha256, referencia_documento)
     VALUES ('e2000000-0000-0000-0000-0000000000e2', current_date, 1, 1000000, repeat('c', 64), 'Constancia F/1234')$q$]);
SELECT pg_temp.debe_fallar('una por fideicomiso y fecha', ARRAY[
  $q$INSERT INTO ifpe.constancias_fideicomiso (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg,
                                               documento_sha256, referencia_documento)
     VALUES ('e2000000-0000-0000-0000-0000000000e2', current_date, 1, 1000000, repeat('d', 64), 'Otra')$q$],
  'ux_constancias_fideicomiso_fecha');
SELECT pg_temp.debe_fallar('el auditor no registra constancias (es de la consola de operación)', ARRAY[
  'SET LOCAL ROLE sc_auditor',
  $q$INSERT INTO ifpe.constancias_fideicomiso (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg,
                                               documento_sha256, referencia_documento)
     VALUES ('e3000000-0000-0000-0000-0000000000e3', current_date, 1, 500000, repeat('d', 64), 'Otra')$q$],
  'permission denied');
SELECT pg_temp.debe_fallar('una constancia no se corrige',
  ARRAY[$q$UPDATE ifpe.constancias_fideicomiso SET num_lingotes = 2$q$], 'SC_LEDGER_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 16. El monitoreo por lotes recorre el ledger del oro
-- -----------------------------------------------------------------------------
-- (Cada llamada al monitoreo va en su propia sentencia: la que lo verifica lee con su propia instantánea.)
INSERT INTO r SELECT 'turno', pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t');
INSERT INTO r SELECT 'rango', pg_temp.como_aml(format('SELECT to_jsonb(t) FROM aml.monitoreo_rango(%L, 100000) t',
                                                      (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
SELECT pg_temp.exigir('el rango del ciclo llega a la cabeza del ledger del oro', (
  SELECT rango_hasta_oro = (SELECT ultima_secuencia FROM ifpe.ledger_oro_cabeza) AND ultima_secuencia_oro = 0
    FROM aml.monitoreo_estado));
SELECT pg_temp.exigir('y su movimiento más antiguo sin revisar (el depósito de Rosa de hace dos meses) avisa del rezago', (
  SELECT rezago_notificado_en IS NOT NULL FROM aml.monitoreo_estado)
  AND (SELECT min(creado_en) > now() - interval '1 hour' FROM ifpe.transacciones)
  AND (SELECT min(creado_en) < now() - interval '1 day' FROM ifpe.transacciones_oro));
INSERT INTO r SELECT 'candidatos', pg_temp.como_aml(format('SELECT to_jsonb(array_agg(c.cliente_id)) FROM aml.monitoreo_candidatos(%L) c',
                                                           (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
SELECT pg_temp.exigir('Rosa, sin movimientos en pesos, es candidata por sus transferencias de oro', (
  NOT EXISTS (SELECT 1 FROM ifpe.transacciones t JOIN ifpe.cuentas c ON c.id IN (t.cuenta_origen_id, t.cuenta_destino_id)
               WHERE c.cliente_id = pg_temp.cli('Rosa'))
  AND (SELECT v FROM r WHERE k = 'candidatos')
      @> to_jsonb(ARRAY[pg_temp.cli('Rosa'), pg_temp.cli('Dorado'), pg_temp.cli('Ana'), pg_temp.cli('Beto')])));
INSERT INTO r SELECT 'avanza', pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_avanzar_marca(%L))',
                                                       (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
SELECT pg_temp.exigir('al cerrar el ciclo, la marca del oro avanza a la cabeza', (
  (SELECT v FROM r WHERE k = 'avanza') = 'true'
  AND (SELECT ultima_secuencia_oro = (SELECT ultima_secuencia FROM ifpe.ledger_oro_cabeza) AND rango_hasta_oro IS NULL
         FROM aml.monitoreo_estado)));

-- -----------------------------------------------------------------------------
-- 17. Privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('RLS en lo del cliente; sc_cliente solo lee', (
  SELECT bool_and(relrowsecurity) FROM pg_class
   WHERE oid IN ('ifpe.cuentas_oro'::regclass, 'ifpe.cotizaciones_oro'::regclass, 'ifpe.conversiones_oro'::regclass,
                 'ifpe.transferencias_oro'::regclass, 'ifpe.transacciones_oro'::regclass,
                 'ifpe.cobros_custodia_oro'::regclass, 'ifpe.pagos_oro_spei'::regclass, 'kyc.lotes_fiscales_oro'::regclass,
                 'kyc.empresas_perfil'::regclass, 'kyc.usuarios_empresa'::regclass))
  AND NOT EXISTS (SELECT 1
                    FROM (SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_table_grants
                          UNION ALL
                          SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_column_grants) g
                   WHERE grantee = 'sc_cliente' AND privilege_type <> 'SELECT'
                     AND (table_schema, table_name) IN (('ifpe', 'precios_oro'), ('ifpe', 'tarifas_custodia'),
                                                        ('ifpe', 'cuentas_oro'), ('ifpe', 'cotizaciones_oro'),
                                                        ('ifpe', 'conversiones_oro'), ('ifpe', 'transferencias_oro'),
                                                        ('ifpe', 'transacciones_oro'), ('ifpe', 'cobros_custodia_oro'),
                                                        ('ifpe', 'pagos_oro_spei'), ('kyc', 'lotes_fiscales_oro'),
                                                        ('kyc', 'empresas_perfil'), ('kyc', 'usuarios_empresa'))));
CREATE FUNCTION pg_temp.escritores(esquema TEXT, tabla TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT coalesce(array_agg(DISTINCT grantee::text ORDER BY grantee::text), '{}')
      FROM (SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_table_grants
            UNION ALL
            SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_column_grants) g
     WHERE table_schema = esquema AND table_name = tabla AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
       AND grantee LIKE 'sc\_%'
$$;
SELECT pg_temp.exigir('solo sc_oro mueve oro; sc_ifpe une el pago con su orden; el auditor publica cortes', (
  SELECT bool_and(pg_temp.escritores('ifpe', t) = ARRAY['sc_oro'])
    FROM unnest(ARRAY['cuentas_oro', 'reserva_oro', 'transacciones_oro', 'cotizaciones_oro', 'conversiones_oro',
                      'transferencias_oro', 'cobros_custodia_oro']) t)
  AND pg_temp.escritores('ifpe', 'pagos_oro_spei') = ARRAY['sc_ifpe']
  AND (SELECT bool_and(pg_temp.escritores('ifpe', t) = ARRAY['sc_auditor'])
         FROM unnest(ARRAY['cortes_reserva_oro', 'cortes_reserva_hojas_oro', 'cortes_reserva_lingotes_oro']) t));
SELECT pg_temp.exigir('nadie escribe el precio, la tarifa, los lingotes, las constancias, los lotes ni las sombras', (
  SELECT bool_and(pg_temp.escritores(split_part(t, '.', 1), split_part(t, '.', 2)) = '{}')
    FROM unnest(ARRAY['ifpe.precios_oro', 'ifpe.tarifas_custodia', 'ifpe.lingotes_fideicomiso', 'ifpe.constancias_fideicomiso',
                      'kyc.lotes_fiscales_oro', 'ifpe.estado_reserva_oro', 'ifpe.ledger_oro_cabeza', 'ifpe.saldos_oro_ledger',
                      'ifpe.reserva_oro_ledger']) t));
SELECT pg_temp.exigir('el expediente lo captura sc_kyc y lo dictamina sc_kyc_verificador; los papeles, solo sc_kyc', (
  pg_temp.escritores('kyc', 'empresas_perfil') = ARRAY['sc_kyc', 'sc_kyc_verificador']
  AND pg_temp.escritores('kyc', 'usuarios_empresa') = ARRAY['sc_kyc']));
SELECT pg_temp.exigir('ningún rol registra lotes ni evalúa el oro salvo sc_oro', (
  NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname LIKE 'sc\_%'
                 AND has_function_privilege(r.oid,
                       'kyc.registrar_lote_oro(uuid, uuid, text, text, numeric, numeric, text, numeric)', 'EXECUTE'))
  AND (SELECT array_agg(r.rolname::text ORDER BY r.rolname) = ARRAY['sc_oro'] FROM pg_roles r
        WHERE r.rolname LIKE 'sc\_%'
          AND has_function_privilege(r.oid, 'ifpe.aml_evaluar_oro(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE'))));
SELECT pg_temp.exigir('cada cliente ve solo su cuenta en oro', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT string_agg(saldo_mg::text, '','') FROM ifpe.cuentas_oro') = '6072.32900000'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT string_agg(saldo_mg::text, '','') FROM ifpe.cuentas_oro') = '1100.00000000'));

\o
\echo tests/db/0036_fideicomiso_oro_y_b2b.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
