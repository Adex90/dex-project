-- =============================================================================
--  Pruebas de la migración 0009 (PLD/FT). Corren en una transacción que
--  termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0009_aml.sql
--
--  Lo que la base de datos garantiza por sí sola, sin importar el backend:
--  permisos y catálogo (nada ejecutable por PUBLIC, sin USAGE en aml para los
--  roles transaccionales), semillas, la tabla de calificación (calibración y
--  bordes de banda), la guardia de débitos de un cliente congelado, las
--  retenciones protegidas, el espejo del estado de la cuenta, la coherencia y
--  la cobertura de las evaluaciones, la retención del despacho, las máquinas
--  de estados e inmutabilidad, las funciones de los oficiales (cuatro ojos,
--  idempotencia y el contrato JSON), la Lista de Personas Bloqueadas, el
--  monitoreo por lotes, el sellado de la bitácora y la reserva del 100%.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;

-- Las sentencias corren en una subtransacción (bloque EXCEPTION): sus filas
-- tienen otro xmin que las de la transacción principal.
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

-- Sin bloque EXCEPTION: las sentencias corren en la transacción principal
-- (las ligas con el ledger y las aprobaciones exigen el mismo xmin).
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

-- Ejecuta una sentencia como sc_aml (la consola) en la transacción principal
-- y devuelve su resultado JSON.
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

-- Llaves de un objeto JSON, ordenadas, contra la lista del contrato (§4.2).
CREATE FUNCTION pg_temp.mismas_claves(j JSONB, esperadas TEXT[]) RETURNS BOOLEAN
LANGUAGE sql AS $$
    SELECT jsonb_typeof(j) = 'object'
       AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(j) k)
           = (SELECT array_agg(k ORDER BY k) FROM unnest(esperadas) k)
$$;

-- CLABE STP válida (dígito verificador módulo 10) para la cuenta número n.
CREATE FUNCTION pg_temp.clabe(n INTEGER) RETURNS TEXT
LANGUAGE sql AS $$
    SELECT base || ((10 - (SELECT sum((substr(base, i, 1)::int * (ARRAY[3, 7, 1])[(i - 1) % 3 + 1]) % 10)
                             FROM generate_series(1, 17) i) % 10) % 10)::text
      FROM (SELECT '646180' || lpad(n::text, 11, '0') AS base) b
$$;

CREATE SEQUENCE pg_temp.cuentas_seq START 100;

-- Cliente verificado (alta administrativa) con cuenta IFPE. Nombres únicos.
CREATE FUNCTION pg_temp.cliente(p_nombre TEXT, p_nivel TEXT DEFAULT 'MEDIO') RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
    v_id UUID := gen_random_uuid();
BEGIN
    INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en,
                              nivel_riesgo_pld)
    VALUES (v_id, 'FISICA', p_nombre, 'Prueba', lower(p_nombre) || '@example.mx', 'VERIFICADO', now(), p_nivel);
    INSERT INTO ifpe.cuentas (cliente_id, clabe) VALUES (v_id, pg_temp.clabe(nextval('pg_temp.cuentas_seq')::int));
    RETURN v_id;
END
$$;

CREATE FUNCTION pg_temp.c(p_nombre TEXT) RETURNS UUID
LANGUAGE sql STABLE AS $$ SELECT id FROM kyc.clientes WHERE nombre = p_nombre $$;

CREATE FUNCTION pg_temp.cta(p_nombre TEXT) RETURNS UUID
LANGUAGE sql STABLE AS $$
    SELECT i.id FROM ifpe.cuentas i JOIN kyc.clientes k ON k.id = i.cliente_id WHERE k.nombre = p_nombre
$$;

-- Personal del banco (oficial de cumplimiento por omisión).
CREATE FUNCTION pg_temp.oficial(p_nombre TEXT, p_rol TEXT DEFAULT 'CUMPLIMIENTO') RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
    v_id UUID := gen_random_uuid();
BEGIN
    INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en,
                              nivel_riesgo_pld)
    VALUES (v_id, 'FISICA', p_nombre, 'Personal', lower(p_nombre) || '@banco.mx', 'VERIFICADO', now(), 'BAJO');
    INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES (v_id, 'x', p_rol);
    RETURN v_id;
END
$$;

-- Caminos del dinero en el mismo orden que el backend: evaluar por la
-- envoltura, escribir y, si corresponde, retener. Corren en la transacción
-- principal (las ligas con el ledger exigen el mismo xmin).
CREATE FUNCTION pg_temp.deposito_spei(p_cuenta UUID, p_monto NUMERIC, p_origen TEXT DEFAULT 'WEBHOOK',
                                      p_ordenante TEXT DEFAULT '012180001234567899')
RETURNS TABLE (decision TEXT, puntaje NUMERIC, nivel TEXT)
LANGUAGE plpgsql AS $$
DECLARE
    v_cliente UUID;
    v_clabe   TEXT;
    v_tx      UUID := gen_random_uuid();
    v_rastreo TEXT := 'R' || upper(substr(replace(v_tx::text, '-', ''), 1, 20));
    v_ref     TEXT;
    v_canal   TEXT := CASE p_origen WHEN 'OPERADOR' THEN 'SPEI_OPERADOR' WHEN 'DEMO' THEN 'SPEI_DEMO' ELSE 'SPEI_WEBHOOK' END;
    d         RECORD;
BEGIN
    SELECT cliente_id, clabe INTO v_cliente, v_clabe FROM ifpe.cuentas WHERE id = p_cuenta;
    v_ref := '40012:20261001:' || v_rastreo;
    SET LOCAL ROLE sc_spei;
    SELECT * INTO d FROM ifpe.aml_evaluar(v_cliente, 'ENTRADA', v_canal, p_monto, v_tx, 'spei:' || v_ref,
                                          jsonb_build_object('cuenta', p_ordenante));
    UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + p_monto WHERE id = p_cuenta;
    UPDATE ifpe.reserva_custodia SET saldo = saldo + p_monto WHERE id = 'e0000000-0000-0000-0000-00000000000e';
    INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
    VALUES (v_tx, 'DEPOSITO', p_cuenta, 'e0000000-0000-0000-0000-00000000000e', p_monto, 'spei:' || v_ref, v_ref);
    INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto,
                                   estado, transaccion_id, origen, registrado_por, raw_payload, cuenta_ordenante)
    VALUES ('40012', v_rastreo, '2026-10-01', v_clabe, p_cuenta, p_monto, 'ABONADO', v_tx, p_origen,
            CASE WHEN p_origen = 'OPERADOR' THEN '0f000000-0000-0000-0000-0000000000f0'::uuid END, '{}', p_ordenante);
    IF d.decision = 'RETENER' THEN
        PERFORM ifpe.aml_retener(d.evaluacion_id);
    END IF;
    -- Una captura del operador, con la aprobación de otro en la misma transacción (0041).
    IF p_origen = 'OPERADOR' THEN
        INSERT INTO ifpe.solicitudes_deposito (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                               monto, solicitada_por)
        VALUES ('40012', v_rastreo, '2026-10-01', v_clabe, p_cuenta, p_monto, '0f000000-0000-0000-0000-0000000000f0');
        UPDATE ifpe.solicitudes_deposito
           SET estado = 'APROBADA', decidida_por = '0f000000-0000-0000-0000-0000000000f1',
               spei_inbound_id = (SELECT id FROM ifpe.spei_inbound WHERE transaccion_id = v_tx)
         WHERE clave_rastreo = v_rastreo;
    END IF;
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN QUERY SELECT d.decision, d.puntaje, d.nivel;
END
$$;

-- SPEI enviado (RETIRO + orden PENDIENTE), como sc_ifpe. Si la evaluación
-- bloquea, la transacción se queda solo con la evaluación (sin ledger).
CREATE FUNCTION pg_temp.retiro_spei(p_cuenta UUID, p_monto NUMERIC, p_clabe TEXT)
RETURNS TABLE (decision TEXT, puntaje NUMERIC, nivel TEXT)
LANGUAGE plpgsql AS $$
DECLARE
    v_cliente UUID;
    v_clabe   TEXT;
    v_tx      UUID := gen_random_uuid();
    v_clave   TEXT := 'cli:' || v_tx;
    v_rastreo TEXT := 'SC' || upper(substr(replace(v_tx::text, '-', ''), 1, 20));
    d         RECORD;
BEGIN
    SELECT cliente_id, clabe INTO v_cliente, v_clabe FROM ifpe.cuentas WHERE id = p_cuenta;
    SET LOCAL ROLE sc_ifpe;
    SELECT * INTO d FROM ifpe.aml_evaluar(v_cliente, 'SALIDA', 'SPEI_ENVIADO', p_monto, v_tx, v_clave,
                                          jsonb_build_object('cuenta', p_clabe));
    IF d.decision <> 'BLOQUEAR' THEN
        UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - p_monto WHERE id = p_cuenta;
        UPDATE ifpe.reserva_custodia SET saldo = saldo - p_monto WHERE id = 'e0000000-0000-0000-0000-00000000000e';
        INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia,
                                        referencia_externa)
        VALUES (v_tx, 'RETIRO', p_cuenta, 'e0000000-0000-0000-0000-00000000000e', p_monto, v_clave, p_clabe);
        INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud,
                                        ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe,
                                        beneficiario_nombre, monto, concepto, referencia_numerica, tx_retiro_id)
        VALUES (v_cliente, p_cuenta, v_clave, v_rastreo, current_date, 'CLIENTE PRUEBA', v_clabe, substr(p_clabe, 1, 3),
                p_clabe, 'BENEFICIARIO', p_monto, 'PAGO', 1, v_tx);
    END IF;
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN QUERY SELECT d.decision, d.puntaje, d.nivel;
END
$$;

-- Transferencia interna (evalúa la salida y, si no se bloquea, la entrada).
CREATE FUNCTION pg_temp.transferencia(p_origen UUID, p_destino UUID, p_monto NUMERIC)
RETURNS TABLE (decision TEXT, puntaje NUMERIC, nivel TEXT)
LANGUAGE plpgsql AS $$
DECLARE
    v_tx    UUID := gen_random_uuid();
    v_clave TEXT := 'cli:' || v_tx;
    s       RECORD;
    e       RECORD;
BEGIN
    SET LOCAL ROLE sc_ifpe;
    SELECT * INTO s FROM ifpe.aml_evaluar((SELECT cliente_id FROM ifpe.cuentas WHERE id = p_origen), 'SALIDA',
                                          'TRANSFERENCIA_ENVIADA', p_monto, v_tx, v_clave, '{}');
    IF s.decision <> 'BLOQUEAR' THEN
        SELECT * INTO e FROM ifpe.aml_evaluar((SELECT cliente_id FROM ifpe.cuentas WHERE id = p_destino), 'ENTRADA',
                                              'TRANSFERENCIA_RECIBIDA', p_monto, v_tx, v_clave, '{}');
        UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - p_monto WHERE id = p_origen;
        UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + p_monto WHERE id = p_destino;
        INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
        VALUES (v_tx, 'TRANSFERENCIA', p_origen, p_destino, p_monto, v_clave);
        IF e.decision = 'RETENER' THEN
            PERFORM ifpe.aml_retener(e.evaluacion_id);
        END IF;
    END IF;
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN QUERY SELECT s.decision, s.puntaje, s.nivel;
END
$$;

-- Inversión en mutuo (TRASPASO_A_SOFOM + aportación SOFOM), como sc_puente.
CREATE FUNCTION pg_temp.inversion(p_cuenta UUID, p_monto NUMERIC)
RETURNS TABLE (decision TEXT, puntaje NUMERIC, nivel TEXT)
LANGUAGE plpgsql AS $$
DECLARE
    v_cliente UUID;
    v_tx      UUID := gen_random_uuid();
    v_espejo  UUID := gen_random_uuid();
    v_mutuo   UUID := gen_random_uuid();
    v_clave   TEXT := 'cli:' || v_tx;
    v_sofom   UUID;
    d         RECORD;
BEGIN
    SELECT cliente_id INTO v_cliente FROM ifpe.cuentas WHERE id = p_cuenta;
    SET LOCAL ROLE sc_puente;
    SELECT * INTO d FROM ifpe.aml_evaluar(v_cliente, 'SALIDA', 'INVERSION_MUTUO', p_monto, v_tx, v_clave, '{}');
    IF d.decision <> 'BLOQUEAR' THEN
        UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - p_monto WHERE id = p_cuenta;
        UPDATE ifpe.reserva_custodia SET saldo = saldo - p_monto WHERE id = 'e0000000-0000-0000-0000-00000000000e';
        INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia,
                                        ref_movimiento_espejo)
        VALUES (v_tx, 'TRASPASO_A_SOFOM', p_cuenta, 'e0000000-0000-0000-0000-00000000000e', p_monto, v_clave, v_espejo);
        INSERT INTO sofom.cuentas (cliente_id) VALUES (v_cliente) ON CONFLICT DO NOTHING;
        SELECT id INTO v_sofom FROM sofom.cuentas WHERE cliente_id = v_cliente;
        UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado + p_monto WHERE id = v_sofom;
        UPDATE sofom.caja SET saldo = saldo + p_monto WHERE id = 'f0000000-0000-0000-0000-00000000000f';
        INSERT INTO sofom.contratos_mutuo (id, cliente_id, cuenta_sofom_id, cuenta_ifpe_origen_id, tx_aportacion_ifpe_id,
                                           principal, tasa_anual, plazo_dias, fecha_inicio, hash_terminos)
        VALUES (v_mutuo, v_cliente, v_sofom, p_cuenta, v_tx, p_monto, 0.05, 365, current_date, repeat('a', 64));
        INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                         ref_movimiento_espejo)
        VALUES (v_espejo, 'APORTACION_MUTUO', v_sofom, v_mutuo, 'f0000000-0000-0000-0000-00000000000f', p_monto, v_clave,
                v_tx);
    END IF;
    RESET ROLE;
    SET CONSTRAINTS ALL IMMEDIATE;
    SET CONSTRAINTS ALL DEFERRED;
    RETURN QUERY SELECT d.decision, d.puntaje, d.nivel;
END
$$;

-- Un paso de la tabla de calificación: ejecuta la operación y exige la
-- decisión, el puntaje y el nivel calculados por la base de datos.
CREATE FUNCTION pg_temp.paso(p_cliente TEXT, p_operacion TEXT, p_monto NUMERIC, p_destino TEXT, p_decision TEXT,
                             p_puntaje NUMERIC, p_nivel TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    r RECORD;
BEGIN
    CASE p_operacion
        WHEN 'DEPOSITO' THEN SELECT * INTO r FROM pg_temp.deposito_spei(pg_temp.cta(p_cliente), p_monto);
        WHEN 'RETIRO' THEN SELECT * INTO r FROM pg_temp.retiro_spei(pg_temp.cta(p_cliente), p_monto, p_destino);
        WHEN 'TRANSFERENCIA' THEN
            SELECT * INTO r FROM pg_temp.transferencia(pg_temp.cta(p_cliente), pg_temp.cta(p_destino), p_monto);
        WHEN 'INVERSION' THEN SELECT * INTO r FROM pg_temp.inversion(pg_temp.cta(p_cliente), p_monto);
    END CASE;
    IF r.decision IS DISTINCT FROM p_decision OR r.puntaje IS DISTINCT FROM p_puntaje OR r.nivel IS DISTINCT FROM p_nivel THEN
        RAISE EXCEPTION 'FALLO [Calificación: % % %]: se obtuvo (%, %, %), se esperaba (%, %, %)', p_cliente, p_operacion,
            p_monto, r.decision, r.puntaje, r.nivel, p_decision, p_puntaje, p_nivel;
    END IF;
    RAISE NOTICE 'OK  califica   % % % -> % % %', p_cliente, p_operacion, p_monto, r.decision, r.puntaje, r.nivel;
END
$$;

-- Alertas de un cliente como 'REGLA NIVEL PUNTAJE DECISION' por folio.
CREATE FUNCTION pg_temp.alertas(p_cliente TEXT) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(regla_codigo || ' ' || nivel_riesgo || ' ' || puntaje || ' ' || decision ORDER BY folio), '{}')
      FROM aml.alertas WHERE cliente_id = pg_temp.c(p_cliente)
$$;

-- -----------------------------------------------------------------------------
-- Datos base (como dueño del esquema)
-- -----------------------------------------------------------------------------
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO sofom.caja (id, institucion, numero_cuenta) VALUES
  ('f0000000-0000-0000-0000-00000000000f', 'Banco Custodio SOFOM', 'SC-SOFOM-001');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld)
VALUES ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Operador', 'Mesa', 'op@banco.mx', 'VERIFICADO', now(), 'BAJO'),
       ('0f000000-0000-0000-0000-0000000000f1', 'FISICA', 'Operador', 'Segundo', 'op2@banco.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR'),
  ('0f000000-0000-0000-0000-0000000000f1', 'x', 'OPERADOR');
SELECT pg_temp.oficial('Oficial1');
SELECT pg_temp.oficial('Oficial2');
SELECT pg_temp.oficial('Auditora', 'AUDITOR');

-- -----------------------------------------------------------------------------
-- 1. Catálogo y permisos
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Catálogo: ninguna función de aml ni envoltura ifpe.aml_*/sofom.aml_* es ejecutable por PUBLIC',
  NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
                 AND (n.nspname = 'aml' OR (n.nspname IN ('ifpe', 'sofom') AND p.proname LIKE 'aml\_%'))));
SELECT pg_temp.exigir('Catálogo: hay funciones en aml y las cinco envolturas (seis con la del oro, 0036)',
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'aml') > 50
  AND (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('ifpe', 'sofom') AND p.proname LIKE 'aml\_%') = 6);
-- authz#9: sc_auditor sirve rutas del cliente (/tablero, /reserva/prueba): sin
-- USAGE en aml. El verificador externo de la bitácora es sc_auditor_pld.
SELECT pg_temp.exigir('Catálogo: sin USAGE en aml para los seis roles transaccionales ni sc_auditor; sí para sc_aml y sc_auditor_pld',
  NOT has_schema_privilege('sc_ifpe', 'aml', 'USAGE') AND NOT has_schema_privilege('sc_spei', 'aml', 'USAGE')
  AND NOT has_schema_privilege('sc_puente', 'aml', 'USAGE') AND NOT has_schema_privilege('sc_sofom', 'aml', 'USAGE')
  AND NOT has_schema_privilege('sc_kyc', 'aml', 'USAGE') AND NOT has_schema_privilege('sc_kyc_verificador', 'aml', 'USAGE')
  AND NOT has_schema_privilege('sc_auditor', 'aml', 'USAGE')
  AND has_schema_privilege('sc_aml', 'aml', 'USAGE') AND has_schema_privilege('sc_auditor_pld', 'aml', 'USAGE'));
SELECT pg_temp.exigir('Catálogo: sc_aml sin USAGE en ifpe, sofom, kyc ni nucleo',
  NOT has_schema_privilege('sc_aml', 'ifpe', 'USAGE') AND NOT has_schema_privilege('sc_aml', 'sofom', 'USAGE')
  AND NOT has_schema_privilege('sc_aml', 'kyc', 'USAGE') AND NOT has_schema_privilege('sc_aml', 'nucleo', 'USAGE'));
SELECT pg_temp.exigir('Catálogo: sc_aml sin INSERT, UPDATE ni DELETE en ninguna tabla de aml, ifpe, sofom ni kyc',
  NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname IN ('aml', 'ifpe', 'sofom', 'kyc') AND c.relkind IN ('r', 'p', 'v')
                 AND (has_table_privilege('sc_aml', c.oid, 'INSERT') OR has_table_privilege('sc_aml', c.oid, 'UPDATE')
                      OR has_table_privilege('sc_aml', c.oid, 'DELETE')
                      OR has_any_column_privilege('sc_aml', c.oid, 'INSERT')
                      OR has_any_column_privilege('sc_aml', c.oid, 'UPDATE'))));
SELECT pg_temp.exigir('Catálogo: sc_aml lee todas las tablas de aml (incluida la vista heredada); sc_auditor y sc_auditor_pld ninguna',
  NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'aml' AND c.relkind IN ('r', 'v')
                 AND NOT (has_table_privilege('sc_aml', c.oid, 'SELECT')
                          AND NOT has_table_privilege('sc_auditor', c.oid, 'SELECT')
                          AND NOT has_table_privilege('sc_auditor_pld', c.oid, 'SELECT')))
  AND has_table_privilege('sc_aml', 'aml.v_historial_pld', 'SELECT'));
SELECT pg_temp.exigir('Catálogo: sc_auditor no ejecuta ninguna función de aml (ni los constructores JSON); sc_auditor_pld solo verificar_bitacora',
  NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'aml' AND has_function_privilege('sc_auditor', p.oid, 'EXECUTE'))
  AND (SELECT array_agg(p.oid::regprocedure::text) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'aml' AND has_function_privilege('sc_auditor_pld', p.oid, 'EXECUTE'))
      = ARRAY['aml.verificar_bitacora(bigint)']);
SELECT pg_temp.debe_fallar('Catálogo: una transacción sc_auditor (rutas del cliente) no lee aml.alertas', ARRAY[
  'SET LOCAL ROLE sc_auditor', 'SELECT 1 FROM aml.alertas'
], 'permission denied for schema aml');
SELECT pg_temp.debe_fallar('Catálogo: una transacción sc_auditor no ejecuta aml.alerta_json', ARRAY[
  'SET LOCAL ROLE sc_auditor', 'SELECT aml.alerta_json(gen_random_uuid())'
], 'permission denied for schema aml');
SELECT pg_temp.exigir('Catálogo: sc_ifpe ya no cambia ifpe.cuentas.estado',
  NOT has_column_privilege('sc_ifpe', 'ifpe.cuentas', 'estado', 'UPDATE')
  AND has_column_privilege('sc_ifpe', 'ifpe.cuentas', 'saldo_disponible', 'UPDATE'));
-- cliente_id conserva el privilegio: el trigger de 0007 lo vuelve inmutable
-- (y tests/db/0007_kyc.sql espera su error, no un permission denied).
SELECT pg_temp.exigir('Catálogo: sc_puente solo actualiza saldos (y el titular inmutable) de sofom.cuentas',
  NOT has_table_privilege('sc_puente', 'sofom.cuentas', 'UPDATE')
  AND has_column_privilege('sc_puente', 'sofom.cuentas', 'saldo_disponible', 'UPDATE')
  AND has_column_privilege('sc_puente', 'sofom.cuentas', 'saldo_bloqueado', 'UPDATE')
  AND NOT has_column_privilege('sc_puente', 'sofom.cuentas', 'estado', 'UPDATE')
  AND NOT has_column_privilege('sc_puente', 'sofom.cuentas', 'moneda', 'UPDATE')
  AND (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute
        WHERE attrelid = 'sofom.cuentas'::regclass AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege('sc_puente', 'sofom.cuentas', attname, 'UPDATE'))
      = ARRAY['cliente_id', 'saldo_bloqueado', 'saldo_disponible']);
SELECT pg_temp.exigir('Catálogo: kyc.alertas_pld sin SELECT para sc_kyc / sc_kyc_verificador ni INSERT para los roles transaccionales',
  NOT has_table_privilege('sc_kyc', 'kyc.alertas_pld', 'SELECT')
  AND NOT has_table_privilege('sc_kyc', 'kyc.alertas_pld', 'UPDATE')
  AND NOT has_table_privilege('sc_kyc_verificador', 'kyc.alertas_pld', 'SELECT')
  AND NOT has_table_privilege('sc_ifpe', 'kyc.alertas_pld', 'INSERT')
  AND NOT has_table_privilege('sc_sofom', 'kyc.alertas_pld', 'INSERT')
  AND NOT has_table_privilege('sc_puente', 'kyc.alertas_pld', 'INSERT')
  AND NOT has_table_privilege('sc_spei', 'kyc.alertas_pld', 'INSERT'));
SELECT pg_temp.exigir('Catálogo: las envolturas solo para sus roles',
  has_function_privilege('sc_ifpe', 'ifpe.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('sc_spei', 'ifpe.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('sc_puente', 'ifpe.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('sc_sofom', 'ifpe.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('sc_spei', 'ifpe.aml_retener(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('sc_puente', 'ifpe.aml_retener(uuid)', 'EXECUTE')
  AND has_function_privilege('sc_spei', 'ifpe.aml_cliente_congelado(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('sc_ifpe', 'ifpe.aml_cliente_congelado(uuid)', 'EXECUTE')
  AND has_function_privilege('sc_sofom', 'sofom.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND has_function_privilege('sc_sofom', 'sofom.aml_bloquear_cliente(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('sc_ifpe', 'sofom.aml_evaluar(uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE'));
SELECT pg_temp.exigir('Catálogo: sc_aml no ejecuta el motor ni las funciones solo del dueño',
  NOT has_function_privilege('sc_aml', 'aml.evaluar_operacion(text, uuid, text, text, numeric, uuid, text, jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('sc_aml', 'aml.congelar(uuid, text, uuid, uuid, numeric, text, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('sc_aml', 'aml.liberar_retencion(uuid, uuid)', 'EXECUTE')
  AND has_function_privilege('sc_aml', 'aml.exigir_lector(uuid)', 'EXECUTE')
  AND has_function_privilege('sc_aml', 'aml.persona_json(uuid)', 'EXECUTE')
  AND has_function_privilege('sc_auditor_pld', 'aml.verificar_bitacora(bigint)', 'EXECUTE')
  AND NOT has_function_privilege('sc_auditor_pld', 'aml.resolver_alerta(uuid, uuid, text, text, text, boolean, boolean, text, text)', 'EXECUTE'));
-- robustness#5: nadie escucha 'aml_eventos'; un NOTIFY serializaría los COMMIT
-- de los caminos del dinero que alertan o congelan.
SELECT pg_temp.exigir('Catálogo: sin pg_notify en aml ni triggers AFTER INSERT en la bandeja de notificaciones',
  NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'aml' AND p.prosrc ~* 'pg_notify|\mnotify\M')
  AND NOT EXISTS (SELECT 1 FROM pg_trigger t
                   WHERE t.tgrelid = 'aml.notificaciones'::regclass AND NOT t.tgisinternal
                     AND (t.tgtype & 4) <> 0 AND (t.tgtype & 2) = 0));
SELECT pg_temp.debe_fallar('Catálogo: sc_ifpe no lee aml.alertas', ARRAY[
  'SET LOCAL ROLE sc_ifpe', 'SELECT 1 FROM aml.alertas'
], 'permission denied for schema aml');
SELECT pg_temp.debe_fallar('Catálogo: sc_aml no inserta alertas', ARRAY[
  'SET LOCAL ROLE sc_aml',
  $q$INSERT INTO aml.alertas (cliente_id, entidad, sentido, regla_id, regla_codigo, tipo_reporte, origen, decision,
                              nivel_riesgo, puntaje, detalles, clave_deduplicacion, fecha_limite_reporte)
     VALUES (gen_random_uuid(), 'IFPE', 'NINGUNO', gen_random_uuid(), 'X', 'INUSUAL', 'MANUAL', 'REGISTRADA', 'BAJO', 0,
             '{}', 'x', now())$q$
], 'permission denied for table alertas');
SELECT pg_temp.debe_fallar('Catálogo: sc_aml no lee el ledger', ARRAY[
  'SET LOCAL ROLE sc_aml', 'SELECT 1 FROM ifpe.transacciones'
], 'permission denied for schema ifpe');

-- -----------------------------------------------------------------------------
-- 2. Semillas
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Semillas: parámetros versión 1 (30/60/85, sin observación, 24 h / 72 h, 60 días, 24 h, 7 días)',
  (SELECT count(*) = 1 AND bool_and(id = 1 AND umbral_medio = 30 AND umbral_alto = 60 AND umbral_critico = 85
          AND NOT modo_observacion AND sla_critica_horas = 24 AND sla_congelamiento_horas = 72
          AND dias_reporte_inusual = 60 AND horas_reporte_urgente = 24 AND dias_aviso_plazo = 7 AND propuesta_id IS NULL)
     FROM aml.parametros));
SELECT pg_temp.exigir('Semillas: una regla activa por (código, nivel) según la matriz',
  (SELECT array_agg(codigo || ':' || nivel_cliente ORDER BY codigo, nivel_cliente) FROM aml.reglas_riesgo WHERE activa)
  = ARRAY['M01_PEP:TODOS', 'M02_GEOGRAFIA:TODOS', 'M03_NIVEL_RIESGO:ALTO', 'M03_NIVEL_RIESGO:BAJO',
          'M03_NIVEL_RIESGO:MEDIO', 'M04_CUENTA_NUEVA:TODOS', 'R01_OPERACION_RELEVANTE:TODOS',
          'R02_FRACCIONAMIENTO:TODOS', 'R03_CLIENTE_RIESGO_ALTO:ALTO', 'R04_FUERA_DE_PERFIL:ALTO',
          'R04_FUERA_DE_PERFIL:BAJO', 'R04_FUERA_DE_PERFIL:MEDIO', 'R05_ESTRUCTURACION:ALTO', 'R05_ESTRUCTURACION:BAJO',
          'R05_ESTRUCTURACION:MEDIO', 'R07_VOLUMEN_DIARIO:ALTO', 'R07_VOLUMEN_DIARIO:BAJO', 'R07_VOLUMEN_DIARIO:MEDIO',
          'R08_FRECUENCIA:ALTO', 'R08_FRECUENCIA:BAJO', 'R08_FRECUENCIA:MEDIO', 'R09_LISTA_BLOQUEADAS:TODOS',
          'R11_PASO_RAPIDO:TODOS', 'R12_ESTRUCTURACION_FRECUENTE:TODOS', 'R20_ESTRUCTURACION_LENTA:ALTO', 'R20_ESTRUCTURACION_LENTA:BAJO',
          'R20_ESTRUCTURACION_LENTA:MEDIO', 'R21_VOLUMEN_MENSUAL:ALTO', 'R21_VOLUMEN_MENSUAL:BAJO',
          'R21_VOLUMEN_MENSUAL:MEDIO', 'R22_CONCENTRACION_ENTRADAS:TODOS', 'R23_DISPERSION_SALIDAS:TODOS',
          'R24_PASO_RAPIDO_48H:TODOS', 'R25_CIRCULAR:TODOS', 'R26_RED_ORDENANTE:TODOS', 'R27_RED_BENEFICIARIO:TODOS',
          'R30_CONGELAMIENTO_MANUAL:TODOS']
  AND (SELECT NOT activa FROM aml.reglas_riesgo WHERE codigo = 'R00_LEGADO'));
SELECT pg_temp.exigir('Semillas: R05 bandas 0.80 / 0.75 / 0.75 y frecuencia 3 en todos los niveles; solo R05, R09, R11, R12, R20 y R30 congelan',
  (SELECT banda_inferior = 0.75 AND frecuencia_min = 3 FROM aml.regla('R05_ESTRUCTURACION', 'MEDIO'))
  AND (SELECT banda_inferior = 0.75 AND frecuencia_min = 3 FROM aml.regla('R05_ESTRUCTURACION', 'ALTO'))
  AND (SELECT banda_inferior = 0.80 AND frecuencia_min = 3 FROM aml.regla('R05_ESTRUCTURACION', 'BAJO'))
  AND (SELECT array_agg(DISTINCT codigo ORDER BY codigo) FROM aml.reglas_riesgo WHERE permite_congelar)
      = ARRAY['R05_ESTRUCTURACION', 'R09_LISTA_BLOQUEADAS', 'R11_PASO_RAPIDO', 'R12_ESTRUCTURACION_FRECUENTE',
              'R20_ESTRUCTURACION_LENTA', 'R30_CONGELAMIENTO_MANUAL']);
-- Detection#1: toda regla que congela llega sola a CRITICO (no depende de
-- los modificadores de un cliente nuevo o de riesgo medio).
SELECT pg_temp.exigir('Semillas: R05, R11, R12 y R20 valen al menos el umbral crítico por sí solas',
  NOT EXISTS (SELECT 1 FROM aml.reglas_riesgo r
               WHERE r.activa AND r.permite_congelar AND r.clase IN ('PRIMARIA', 'LOTE')
                 AND r.puntos < (SELECT umbral_critico FROM aml.parametros_vigentes())));
SELECT pg_temp.exigir('Semillas: M02 con los países del llamado a la acción del GAFI {KP,IR,MM}; R03 solo para ALTO',
  (SELECT paises_alto_riesgo::text[] = ARRAY['KP', 'IR', 'MM'] AND entidades_alto_riesgo = '{}' AND estados_alto_riesgo = '{}'
     FROM aml.regla('M02_GEOGRAFIA', 'MEDIO'))
  AND aml.regla('R03_CLIENTE_RIESGO_ALTO', 'MEDIO') IS NULL);
SELECT pg_temp.exigir('Semillas: monitoreo en las cabezas del ledger; la bitácora tiene la versión 1 y la migración',
  (SELECT ultima_secuencia_ifpe = 0 AND ultima_secuencia_sofom = 0 AND en_curso_hasta = '-infinity' FROM aml.monitoreo_estado)
  AND (SELECT count(*) FROM aml.bitacora WHERE evento = 'REGLA_VERSION_NUEVA') = (SELECT count(*) FROM aml.reglas_riesgo)
  AND (SELECT count(*) FROM aml.bitacora WHERE evento = 'PARAMETROS_VERSION_NUEVA') = 1
  AND (SELECT datos ->> 'alertas_copiadas' = '0' FROM aml.bitacora WHERE evento = 'MIGRACION_0009'));

-- -----------------------------------------------------------------------------
-- 3. Tabla de calificación (calibración de §2.5 y bordes de banda), cada
--    escenario con clientes nuevos: MEDIO, cuenta de días, sin ingreso ni PEP
-- -----------------------------------------------------------------------------
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['Rel', 'Ana', 'Fan', 'Paso', 'Mil', 'Mut', 'Borde1', 'Borde2', 'Borde3',
                                            'Borde4']) n;
SELECT pg_temp.cliente(n, 'ALTO') FROM unnest(ARRAY['Pep', 'Alto1', 'Alto2']) n;
UPDATE kyc.clientes SET es_pep = TRUE, ingreso_mensual_estimado = 20000 WHERE nombre = 'Pep';

-- Heredado de ledger.rs: R01 es registro (no alerta); R02 a 65 ALTO, sin congelar.
SELECT pg_temp.paso('Rel', 'DEPOSITO', 150000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Rel', 'DEPOSITO', 80000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Rel', 'DEPOSITO', 80000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.exigir('Calificación 150k/80k/80k: solo la alerta R02 y el registro de la operación relevante',
  pg_temp.alertas('Rel') = ARRAY['R02_FRACCIONAMIENTO ALTO 65.00 REGISTRADA']
  AND (SELECT (count(*), sum(monto)) = (1::bigint, 150000::numeric) FROM aml.operaciones_relevantes
        WHERE cliente_id = pg_temp.c('Rel'))
  AND NOT aml.cliente_congelado(pg_temp.c('Rel')));

-- TASK 4: tres abonos de 145,000.
SELECT pg_temp.paso('Ana', 'DEPOSITO', 145000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Ana', 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.exigir('Estructuración: tras el segundo abono, solo R02 y sin congelamiento',
  pg_temp.alertas('Ana') = ARRAY['R02_FRACCIONAMIENTO ALTO 65.00 REGISTRADA'] AND NOT aml.cliente_congelado(pg_temp.c('Ana')));
SELECT pg_temp.paso('Ana', 'DEPOSITO', 145000, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.exigir('Estructuración: R05 CRITICO 100 RETENIDA, congelamiento AUTOMATICO y cuenta CONGELADO_PREVENTIVO',
  pg_temp.alertas('Ana') = ARRAY['R02_FRACCIONAMIENTO ALTO 65.00 REGISTRADA', 'R05_ESTRUCTURACION CRITICO 100.00 RETENIDA']
  AND (SELECT origen = 'AUTOMATICO' AND estado = 'ACTIVO' AND puntaje = 100 AND alerta_id IS NOT NULL
         FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Ana'))
  AND (SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = pg_temp.cta('Ana')));
SELECT pg_temp.exigir('Estructuración: la retención cubre los fondos del patrón (0 disponible, 435,000 bloqueado)',
  (SELECT (saldo_disponible, saldo_bloqueado) = (0::numeric, 435000::numeric) FROM ifpe.cuentas WHERE id = pg_temp.cta('Ana'))
  AND (SELECT count(*) = 1 AND sum(monto) = 435000 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Ana')));
SELECT pg_temp.exigir('Estructuración: la RETENCION tiene clave ret:<id>, concepto neutro y hash válido',
  (SELECT t.clave_idempotencia = 'ret:' || r.id AND t.concepto = 'Retención temporal' AND t.tipo = 'RETENCION'
          AND t.reserva_id IS NULL AND t.tx_hash = nucleo.sha256_hex(ifpe.payload_canonico(t))
     FROM aml.retenciones r JOIN ifpe.transacciones t ON t.id = r.tx_retencion_id WHERE r.cliente_id = pg_temp.c('Ana')));
SELECT pg_temp.exigir('Estructuración: evaluaciones PERMITIDA, ALERTADA, RETENIDA en línea; avisos y bitácora',
  (SELECT array_agg(resultado || '/' || origen || '/' || canal ORDER BY creado_en) FROM aml.evaluaciones
    WHERE cliente_id = pg_temp.c('Ana'))
  = ARRAY['PERMITIDA/EN_LINEA/SPEI_WEBHOOK', 'ALERTADA/EN_LINEA/SPEI_WEBHOOK', 'RETENIDA/EN_LINEA/SPEI_WEBHOOK']
  AND (SELECT array_agg(tipo ORDER BY id) FROM aml.notificaciones WHERE cliente_id = pg_temp.c('Ana'))
      = ARRAY['ALERTA_NUEVA', 'ALERTA_CRITICA', 'CONGELAMIENTO']
  AND (SELECT array_agg(DISTINCT evento ORDER BY evento) FROM aml.bitacora WHERE cliente_id = pg_temp.c('Ana'))
      = ARRAY['ALERTA_CREADA', 'CONGELAMIENTO_APLICADO', 'RETENCION_APLICADA']
  AND (SELECT count(*) = 3 FROM ifpe.spei_inbound s JOIN ifpe.cuentas c ON c.id = s.cuenta_id
        WHERE c.cliente_id = pg_temp.c('Ana') AND s.estado = 'ABONADO'));
SELECT pg_temp.exigir('Estructuración: la evaluación crítica guarda el cálculo (R05 + M03 + M04 = 105 -> 100, fondos del patrón)',
  (SELECT factores ->> 'puntaje_bruto' = '105.00' AND factores ->> 'dominante' = 'R05_ESTRUCTURACION'
          AND (factores ->> 'congelar')::boolean AND factores ->> 'monto_patron' = '435000.00000000'
          AND jsonb_array_length(factores -> 'transacciones_patron') = 2
          AND (SELECT array_agg(f ->> 'codigo' ORDER BY f ->> 'codigo') FROM jsonb_array_elements(factores -> 'factores') f)
              = ARRAY['M03_NIVEL_RIESGO', 'M04_CUENTA_NUEVA', 'R05_ESTRUCTURACION']
          AND monto_retener = 435000 AND parametros_id = 1 AND cardinality(reglas_aplicadas) > 5
     FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Ana') AND resultado = 'RETENIDA'));

-- Dispersión: 450k de entrada y tres SPEI de 145k a tres CLABE.
SELECT pg_temp.paso('Fan', 'DEPOSITO', 450000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Fan', 'RETIRO', 145000, '012180001234567899', 'PERMITIR', 40, 'MEDIO');
SELECT pg_temp.paso('Fan', 'RETIRO', 145000, '002010077777777771', 'PERMITIR', 40, 'MEDIO');
SELECT pg_temp.paso('Fan', 'RETIRO', 145000, '014180655000000002', 'BLOQUEAR', 100, 'CRITICO');
SELECT pg_temp.exigir('Dispersión: el tercer envío se bloquea sin ledger; R07 agrupada y R05 por intento bloqueado',
  (SELECT count(*) FROM ifpe.transacciones WHERE cuenta_origen_id = pg_temp.cta('Fan') AND tipo = 'RETIRO') = 2
  AND (SELECT count(*) FROM ifpe.spei_outbound WHERE cliente_id = pg_temp.c('Fan')) = 2
  AND (SELECT (saldo_disponible, saldo_bloqueado) = (160000::numeric, 0::numeric) FROM ifpe.cuentas WHERE id = pg_temp.cta('Fan'))
  AND (SELECT count(*) = 1 FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Fan') AND resultado = 'BLOQUEADA'
          AND motivo_bloqueo = 'PUNTAJE_CRITICO' AND transaccion_id IS NULL)
  AND (SELECT array_agg(regla_codigo || ' ' || origen || ' ' || decision || ' ' || ocurrencias ORDER BY folio)
         FROM aml.alertas WHERE cliente_id = pg_temp.c('Fan'))
      = ARRAY['R07_VOLUMEN_DIARIO EN_LINEA REGISTRADA 2', 'R05_ESTRUCTURACION INTENTO_BLOQUEADO BLOQUEADA 1']
  AND aml.cliente_congelado(pg_temp.c('Fan'))
  AND (SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = pg_temp.cta('Fan')));

-- Paso rápido: 200k de entrada y 185k de salida (R11 85 + M03 5 + M04 10).
SELECT pg_temp.paso('Paso', 'DEPOSITO', 200000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Paso', 'RETIRO', 185000, '012180001234567899', 'BLOQUEAR', 100, 'CRITICO');
SELECT pg_temp.exigir('Paso rápido: R11 CRITICO 100 bloqueada, congelamiento y ningún RETIRO',
  pg_temp.alertas('Paso') = ARRAY['R11_PASO_RAPIDO CRITICO 100.00 BLOQUEADA'] AND aml.cliente_congelado(pg_temp.c('Paso'))
  AND NOT EXISTS (SELECT 1 FROM ifpe.transacciones WHERE cuenta_origen_id = pg_temp.cta('Paso')));

-- Perfil: PEP de riesgo alto con ingreso de 20,000; los factores de perfil
-- nunca congelan.
SELECT pg_temp.paso('Pep', 'DEPOSITO', 200000, NULL, 'PERMITIR', 100, 'CRITICO');
SELECT pg_temp.paso('Pep', 'RETIRO', 160000, '012180001234567899', 'PERMITIR', 100, 'CRITICO');
SELECT pg_temp.exigir('Perfil PEP: alertas CRITICO REGISTRADA (R03 + R04 + R07 + M01 + M03 + M04 = 125) sin congelar',
  (SELECT array_agg(decision ORDER BY folio) FROM aml.alertas WHERE cliente_id = pg_temp.c('Pep')) = ARRAY['REGISTRADA', 'REGISTRADA']
  AND (SELECT factores ->> 'puntaje_bruto' = '125.00' AND NOT (factores ->> 'congelar')::boolean
         FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Pep') AND sentido = 'SALIDA')
  AND NOT aml.cliente_congelado(pg_temp.c('Pep')));

-- reserva.rs: un abono de 10,000,202.10 es relevante y de volumen (R07 40 MEDIO).
SELECT pg_temp.paso('Mil', 'DEPOSITO', 10000202.10, NULL, 'PERMITIR', 40, 'MEDIO');
SELECT pg_temp.exigir('Volumen: alerta R07 MEDIO, registro relevante y sin congelamiento',
  pg_temp.alertas('Mil') = ARRAY['R07_VOLUMEN_DIARIO MEDIO 40.00 REGISTRADA']
  AND EXISTS (SELECT 1 FROM aml.operaciones_relevantes WHERE cliente_id = pg_temp.c('Mil') AND monto = 10000202.10)
  AND NOT aml.cliente_congelado(pg_temp.c('Mil')));

-- puente.rs: abono de 100k e inversión de 100k en mutuo: nada.
SELECT pg_temp.paso('Mut', 'DEPOSITO', 100000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Mut', 'INVERSION', 100000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.exigir('Mutuo: sin alertas ni congelamiento',
  pg_temp.alertas('Mut') = '{}' AND NOT aml.cliente_congelado(pg_temp.c('Mut')));

-- Bordes de banda MEDIO [112,500, 150,000) tras dos abonos de 145k.
SELECT pg_temp.paso(n, 'DEPOSITO', 145000, NULL, 'PERMITIR', 0, 'BAJO') FROM unnest(ARRAY['Borde1', 'Borde2', 'Borde3', 'Borde4']) n;
SELECT pg_temp.paso(n, 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO') FROM unnest(ARRAY['Borde1', 'Borde2', 'Borde3', 'Borde4']) n;
-- Fuera de banda: R05 no dispara, pero R02 vuelve a disparar (la suma de
-- abonos bajo el umbral ya pasó el umbral) y se agrupa en su alerta.
SELECT pg_temp.paso('Borde1', 'DEPOSITO', 112499.99, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('Borde2', 'DEPOSITO', 112500, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.paso('Borde3', 'DEPOSITO', 149999.99, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.paso('Borde4', 'DEPOSITO', 150000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.exigir('Bordes MEDIO: 112,499.99 fuera, 112,500 y 149,999.99 dentro, 150,000 solo registro',
  NOT aml.cliente_congelado(pg_temp.c('Borde1')) AND aml.cliente_congelado(pg_temp.c('Borde2'))
  AND pg_temp.alertas('Borde1') = ARRAY['R02_FRACCIONAMIENTO ALTO 65.00 REGISTRADA']
  AND (SELECT ocurrencias = 2 FROM aml.alertas WHERE cliente_id = pg_temp.c('Borde1'))
  AND aml.cliente_congelado(pg_temp.c('Borde3')) AND NOT aml.cliente_congelado(pg_temp.c('Borde4'))
  AND EXISTS (SELECT 1 FROM aml.operaciones_relevantes WHERE cliente_id = pg_temp.c('Borde4') AND monto = 150000)
  AND (SELECT sum(monto) = 402500 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Borde2')));

-- Bordes ALTO [112,500, 150,000) con frecuencia 3 (detection#7: la banda
-- ALTO mide 25% y dos abonos no bastan; R03 suma 35 a todo >= 50k).
SELECT pg_temp.paso(n, 'DEPOSITO', 145000, NULL, 'PERMITIR', 55, 'MEDIO') FROM unnest(ARRAY['Alto1', 'Alto2']) n;
SELECT pg_temp.paso(n, 'DEPOSITO', 145000, NULL, 'PERMITIR', 100, 'CRITICO') FROM unnest(ARRAY['Alto1', 'Alto2']) n;
SELECT pg_temp.exigir('Bordes ALTO: dos abonos en banda alertan CRITICO (R03 + R02) sin congelar ni retener',
  NOT aml.cliente_congelado(pg_temp.c('Alto1')) AND NOT aml.cliente_congelado(pg_temp.c('Alto2'))
  AND NOT EXISTS (SELECT 1 FROM aml.retenciones WHERE cliente_id IN (pg_temp.c('Alto1'), pg_temp.c('Alto2'))));
SELECT pg_temp.paso('Alto1', 'DEPOSITO', 112499.99, NULL, 'PERMITIR', 100, 'CRITICO');
SELECT pg_temp.paso('Alto2', 'DEPOSITO', 112500, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.exigir('Bordes ALTO: 112,499.99 queda fuera de banda (CRITICO sin congelar), 112,500 dentro (congela)',
  NOT aml.cliente_congelado(pg_temp.c('Alto1')) AND aml.cliente_congelado(pg_temp.c('Alto2'))
  AND NOT EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('Alto1') AND regla_codigo = 'R05_ESTRUCTURACION'));

SELECT pg_temp.exigir('Calibración: solo congelan Ana, Fan, Paso, Borde2, Borde3 y Alto2',
  (SELECT array_agg(k.nombre ORDER BY k.nombre) FROM aml.congelamientos f JOIN kyc.clientes k ON k.id = f.cliente_id)
  = ARRAY['Alto2', 'Ana', 'Borde2', 'Borde3', 'Fan', 'Paso']);
SELECT pg_temp.exigir('Calibración: ningún movimiento en línea quedó sin evaluación (sin marcas DIFERIDA)',
  NOT EXISTS (SELECT 1 FROM aml.evaluaciones WHERE origen = 'DIFERIDA')
  AND NOT EXISTS (SELECT 1 FROM aml.bitacora WHERE evento = 'EVALUACION_DIFERIDA'));

-- -----------------------------------------------------------------------------
-- 4. Guardias sobre un cliente congelado (aml.congelar)
-- -----------------------------------------------------------------------------
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['Fz', 'Bx', 'Legal']) n;
SELECT pg_temp.paso('Fz', 'DEPOSITO', 50000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Fz', 'RETIRO', 1000, '012180001234567899', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Fz', 'RETIRO', 1000, '002010077777777771', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Fz', 'INVERSION', 10000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Bx', 'DEPOSITO', 20000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Legal', 'DEPOSITO', 1000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.debe_pasar('Guardia: congelamiento manual de Fz (cuenta CONGELADO_PREVENTIVO)', ARRAY[
  format($q$SELECT aml.congelar(%L, 'MANUAL', NULL, NULL, 100, 'Congelamiento de prueba de las guardias', %L)$q$,
         pg_temp.c('Fz'), pg_temp.c('Oficial1'))
]);
SELECT pg_temp.exigir('Guardia: estado espejo y congelamiento activo',
  (SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz')) AND aml.cliente_congelado(pg_temp.c('Fz')));

SELECT pg_temp.debe_fallar('Guardia: RETIRO de un cliente congelado (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'cli:guardia-1', '012180001234567899')$q$,
         pg_temp.cta('Fz'))
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('Guardia: TRANSFERENCIA enviada por un cliente congelado (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Fz')),
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = %L$q$, pg_temp.cta('Bx')),
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('TRANSFERENCIA', %L, %L, 100, 'cli:guardia-2')$q$, pg_temp.cta('Fz'), pg_temp.cta('Bx'))
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('Guardia: TRASPASO_A_SOFOM de un cliente congelado (sc_puente)', ARRAY[
  'SET LOCAL ROLE sc_puente',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, ref_movimiento_espejo)
            VALUES ('TRASPASO_A_SOFOM', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'cli:guardia-3', gen_random_uuid())$q$,
         pg_temp.cta('Fz'))
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('Guardia: ni el dueño del esquema retira de un cliente congelado', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'cli:guardia-4', '012180001234567899')$q$,
         pg_temp.cta('Fz'))
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.paso('Fz', 'RETIRO', 100, '012180001234567899', 'BLOQUEAR', NULL, NULL);
SELECT pg_temp.paso('Fz', 'TRANSFERENCIA', 100, 'Bx', 'BLOQUEAR', NULL, NULL);
SELECT pg_temp.paso('Fz', 'INVERSION', 100, NULL, 'BLOQUEAR', NULL, NULL);
-- Un reintento con la misma clave no cuenta un intento nuevo.
SELECT pg_temp.exigir('Guardia: intento bloqueado',
  (SELECT decision FROM ifpe.aml_evaluar(pg_temp.c('Fz'), 'SALIDA', 'SPEI_ENVIADO', 100, gen_random_uuid(), 'cli:reintento', '{}'))
  = 'BLOQUEAR');
SELECT pg_temp.exigir('Guardia: su reintento con la misma clave también se bloquea',
  (SELECT decision FROM ifpe.aml_evaluar(pg_temp.c('Fz'), 'SALIDA', 'SPEI_ENVIADO', 100, gen_random_uuid(), 'cli:reintento', '{}'))
  = 'BLOQUEAR');
SELECT pg_temp.exigir('Guardia: cuatro intentos bloqueados (el reintento no cuenta) con evaluación y bitácora',
  (SELECT intentos_bloqueados = 4 AND ultimo_intento_en IS NOT NULL FROM aml.congelamientos
        WHERE cliente_id = pg_temp.c('Fz') AND estado = 'ACTIVO')
  AND (SELECT count(*) = 4 FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Fz') AND resultado = 'BLOQUEADA'
          AND motivo_bloqueo = 'CONGELADO')
  AND (SELECT count(*) = 4 FROM aml.bitacora WHERE cliente_id = pg_temp.c('Fz') AND evento = 'OPERACION_BLOQUEADA'));

-- Entrante a un cliente congelado: se abona y se retiene completo.
SELECT pg_temp.paso('Fz', 'DEPOSITO', 3000, NULL, 'RETENER', 0, 'BAJO');
SELECT pg_temp.paso('Bx', 'TRANSFERENCIA', 2000, 'Fz', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.exigir('Guardia: los abonos a un congelado se retienen completos (3,000 y 2,000)',
  (SELECT array_agg(monto ORDER BY creado_en) FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz')) = ARRAY[3000, 2000]::numeric[]
  AND (SELECT saldo_bloqueado = 5000 FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz'))
  AND (SELECT count(*) = 2 FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Fz') AND resultado = 'RETENIDA'));

-- Las correcciones del operador siguen; sobre un congelado quedan en la bitácora.
SELECT pg_temp.debe_pasar('Guardia: corrección spei-correccion: de un congelado (sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 500 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 500 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia)
            VALUES ('7c000000-0000-0000-0000-000000000001', 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 500,
                    'spei-correccion:c0000000-0000-0000-0000-000000000001')$q$, pg_temp.cta('Fz')),
  format($q$INSERT INTO ifpe.spei_correcciones (id, spei_inbound_id, cuenta_id, monto, motivo, autorizado_por,
                                                clave_idempotencia, tx_id)
            VALUES ('c0000000-0000-0000-0000-000000000001', %L, %L, 500, 'abono duplicado del banco emisor',
                    '0f000000-0000-0000-0000-0000000000f0', 'op:corr-1', '7c000000-0000-0000-0000-000000000001')$q$,
         (SELECT id FROM ifpe.spei_inbound WHERE cuenta_id = pg_temp.cta('Fz') AND monto = 50000), pg_temp.cta('Fz')),
  'RESET ROLE'
]);
SELECT pg_temp.exigir('Guardia: la corrección deja CARGO_EN_CUENTA_CONGELADA y un aviso ALTA',
  EXISTS (SELECT 1 FROM aml.bitacora WHERE evento = 'CARGO_EN_CUENTA_CONGELADA' AND cliente_id = pg_temp.c('Fz')
             AND transaccion_id = '7c000000-0000-0000-0000-000000000001')
  AND EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo = 'CARGO_EN_CUENTA_CONGELADA' AND prioridad = 'ALTA'
                 AND cliente_id = pg_temp.c('Fz')));

-- El reverso de una orden propia y el vencimiento de un mutuo entran sin retención.
SELECT pg_temp.debe_pasar('Guardia: reverso spei-reverso: de una orden de un congelado (sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 1000 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 1000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia)
            VALUES ('7c000000-0000-0000-0000-000000000002', 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', 1000,
                    'spei-reverso:' || %L)$q$,
         pg_temp.cta('Fz'), (SELECT id FROM ifpe.spei_outbound WHERE cliente_id = pg_temp.c('Fz')
                                AND beneficiario_clabe = '012180001234567899')),
  format($q$UPDATE ifpe.spei_outbound SET estado = 'RECHAZADA', tx_reverso_id = '7c000000-0000-0000-0000-000000000002',
                   causa_devolucion = 99, finalizada_en = now() WHERE id = %L$q$,
         (SELECT id FROM ifpe.spei_outbound WHERE cliente_id = pg_temp.c('Fz') AND beneficiario_clabe = '012180001234567899')),
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Guardia: capital propio de la SOFOM (sc_sofom)', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$UPDATE sofom.caja SET saldo = saldo + 1000 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  $q$INSERT INTO sofom.transacciones (tipo, caja_id, monto, clave_idempotencia)
     VALUES ('APORTACION_CAPITAL', 'f0000000-0000-0000-0000-00000000000f', 1000, 'capital-aml-1')$q$,
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Guardia: RETORNO_DE_SOFOM (interés del mutuo) a un congelado (sc_puente)', ARRAY[
  'SET LOCAL ROLE sc_puente',
  format($q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible + 50 WHERE cliente_id = %L$q$, pg_temp.c('Fz')),
  format($q$INSERT INTO sofom.transacciones (tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia)
            SELECT 'PAGO_INTERES_MUTUO', m.cuenta_sofom_id, m.id, 'f0000000-0000-0000-0000-00000000000f', 50, 'interes-aml-1'
              FROM sofom.contratos_mutuo m WHERE m.cliente_id = %L$q$, pg_temp.c('Fz')),
  format($q$UPDATE sofom.cuentas SET saldo_disponible = saldo_disponible - 50 WHERE cliente_id = %L$q$, pg_temp.c('Fz')),
  $q$UPDATE sofom.caja SET saldo = saldo - 50 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  format($q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                             ref_movimiento_espejo)
            SELECT '7c000000-0000-0000-0000-000000000004', 'RETORNO_A_IFPE', m.cuenta_sofom_id, m.id,
                   'f0000000-0000-0000-0000-00000000000f', 50, 'retorno-aml-1', '7c000000-0000-0000-0000-000000000003'
              FROM sofom.contratos_mutuo m WHERE m.cliente_id = %L$q$, pg_temp.c('Fz')),
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 50 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 50 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia,
                                            ref_movimiento_espejo)
            VALUES ('7c000000-0000-0000-0000-000000000003', 'RETORNO_DE_SOFOM', %L, 'e0000000-0000-0000-0000-00000000000e',
                    50, 'retorno-aml-1', '7c000000-0000-0000-0000-000000000004')$q$, pg_temp.cta('Fz')),
  'RESET ROLE'
]);
SELECT pg_temp.exigir('Guardia: el reverso y el vencimiento quedan disponibles (sin retención nueva)',
  (SELECT count(*) = 2 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz'))
  AND (SELECT (saldo_disponible, saldo_bloqueado) = (38550::numeric, 5000::numeric) FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz')));
SELECT pg_temp.debe_fallar('Guardia: un abono spei: a un congelado sin su retención', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 700 WHERE id = %L$q$, pg_temp.cta('Fz')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 700 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('7c000000-0000-0000-0000-000000000005', 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', 700,
                    'spei:40012:20261001:SINRETENCION', '40012:20261001:SINRETENCION')$q$, pg_temp.cta('Fz')),
  format($q$INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                           monto, estado, transaccion_id, origen, raw_payload)
            VALUES ('40012', 'SINRETENCION', '2026-10-01', %L, %L, 700, 'ABONADO', '7c000000-0000-0000-0000-000000000005',
                    'WEBHOOK', '{}')$q$,
         (SELECT clabe FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz')), pg_temp.cta('Fz'))
], 'SC_AML_RETENCION_FALTANTE');

-- CONGELADA (orden de autoridad): la guardia cierra el hueco que solo exigía Rust.
SELECT pg_temp.debe_pasar('Guardia: el dueño congela legalmente la cuenta de Legal', ARRAY[
  format($q$UPDATE ifpe.cuentas SET estado = 'CONGELADA' WHERE id = %L$q$, pg_temp.cta('Legal'))
]);
SELECT pg_temp.debe_fallar('Guardia: RETIRO de una cuenta CONGELADA', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Legal')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'cli:legal-1', '012180001234567899')$q$,
         pg_temp.cta('Legal'))
], 'SC_CUENTA_CONGELADA');

-- SOFOM: sin activación ni desembolso de crédito para un acreditado congelado.
SELECT pg_temp.debe_pasar('Guardia: crédito EN_FONDEO de Fz (alta del dueño)', ARRAY[
  format($q$INSERT INTO sofom.creditos (id, acreditado_id, principal, tasa_anual, plazo_dias, fecha_desembolso)
            VALUES ('4c000000-0000-0000-0000-000000000001', %L, 5000, 0.2, 30, current_date)$q$, pg_temp.c('Fz'))
]);
SELECT pg_temp.debe_fallar('Guardia: EN_FONDEO -> VIGENTE de un acreditado congelado (sc_sofom)', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$UPDATE sofom.creditos SET estado = 'VIGENTE', saldo_insoluto = 5000 WHERE id = '4c000000-0000-0000-0000-000000000001'$q$
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('Guardia: DESEMBOLSO_CREDITO a un acreditado congelado (sc_sofom)', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$INSERT INTO sofom.transacciones (tipo, credito_id, caja_id, monto, clave_idempotencia)
     VALUES ('DESEMBOLSO_CREDITO', '4c000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-00000000000f', 5000,
             'desembolso-aml-1')$q$
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.exigir('Guardia: sofom.aml_evaluar bloquea el desembolso de un congelado',
  (SELECT decision FROM sofom.aml_evaluar(pg_temp.c('Fz'), 'SALIDA', 'DESEMBOLSO_CREDITO', 5000, gen_random_uuid(),
                                          'sofom:desembolso-aml-2', '{}')) = 'BLOQUEAR');
SELECT pg_temp.debe_fallar('Guardia: una combinación inválida de entidad, sentido y canal', ARRAY[
  format($q$SELECT * FROM sofom.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 100, gen_random_uuid(), 'x', '{}')$q$,
         pg_temp.c('Bx'))
], 'SC_AML_PARAMETRO_INVALIDO');

-- -----------------------------------------------------------------------------
-- 5. Retenciones protegidas y reserva del 100%
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Retención: una LIBERACION genérica no alcanza una retención PLD (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_bloqueado = saldo_bloqueado - 1000, saldo_disponible = saldo_disponible + 1000
             WHERE id = %L$q$, pg_temp.cta('Ana')),
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('LIBERACION_RETENCION', %L, %L, 1000, 'op:liberacion-1')$q$, pg_temp.cta('Ana'), pg_temp.cta('Ana'))
], 'SC_RETENCION_PROTEGIDA');
SELECT pg_temp.debe_fallar('Retención: una clave ret: falsificada por el dueño', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100, saldo_bloqueado = saldo_bloqueado + 100
             WHERE id = %L$q$, pg_temp.cta('Fz')),
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('RETENCION', %L, %L, 100, 'ret:' || gen_random_uuid())$q$, pg_temp.cta('Fz'), pg_temp.cta('Fz'))
], 'SC_AML_CLAVE_RESERVADA');
SELECT pg_temp.debe_fallar('Retención: una liberación con clave lib: falsificada no alcanza la retención', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_bloqueado = saldo_bloqueado - 100, saldo_disponible = saldo_disponible + 100
             WHERE id = %L$q$, pg_temp.cta('Fz')),
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('LIBERACION_RETENCION', %L, %L, 100, 'lib:' || %L)$q$, pg_temp.cta('Fz'), pg_temp.cta('Fz'),
         (SELECT id FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz') ORDER BY creado_en LIMIT 1))
], 'SC_RETENCION_PROTEGIDA');
SELECT pg_temp.debe_fallar('Retención: aml.liberar_retencion sin una solicitud aprobada', ARRAY[
  format($q$SELECT aml.liberar_retencion(%L, NULL)$q$, (SELECT id FROM aml.retenciones WHERE cliente_id = pg_temp.c('Ana')))
], 'SC_AML_LIBERACION_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Retención: aml.aplicar_retencion de una evaluación que no retiene', ARRAY[
  format($q$SELECT aml.aplicar_retencion(%L)$q$,
         (SELECT id FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Rel') ORDER BY creado_en LIMIT 1))
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Retención: inmutable (ni el dueño la borra)', ARRAY[
  'DELETE FROM aml.retenciones'
], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.exigir('Retención: la reserva cuadra y cada saldo coincide con su sombra del ledger',
  (SELECT pasivo_clientes = activo_reserva FROM ifpe.estado_reserva)
  AND (SELECT pasivo_clientes FROM ifpe.estado_reserva) = (SELECT sum(saldo_disponible + saldo_bloqueado) FROM ifpe.cuentas)
  AND NOT EXISTS (SELECT 1 FROM ifpe.cuentas c LEFT JOIN ifpe.saldos_ledger s ON s.cuenta_id = c.id
                   WHERE (c.saldo_disponible, c.saldo_bloqueado) IS DISTINCT FROM
                         (coalesce(s.disponible, 0), coalesce(s.bloqueado, 0)))
  AND NOT EXISTS (SELECT 1 FROM ifpe.cuentas c
                   WHERE c.saldo_bloqueado < (SELECT coalesce(sum(monto), 0) FROM aml.retenciones r
                                               WHERE r.cuenta_id = c.id AND r.estado = 'VIGENTE')));
SELECT pg_temp.exigir('Retención: la cuenta congelada sigue siendo hoja del Proof of Reserve con su saldo total',
  EXISTS (SELECT 1 FROM ifpe.v_hojas_reserva WHERE cuenta_id = pg_temp.cta('Ana') AND saldo_total = 435000));
SELECT pg_temp.exigir('Retención: todo movimiento ret:/lib: tiene su registro en aml.retenciones',
  NOT EXISTS (SELECT 1 FROM ifpe.transacciones t
               WHERE (t.clave_idempotencia LIKE 'ret:%' AND NOT EXISTS (SELECT 1 FROM aml.retenciones r WHERE r.tx_retencion_id = t.id))
                  OR (t.clave_idempotencia LIKE 'lib:%' AND NOT EXISTS (SELECT 1 FROM aml.retenciones r WHERE r.tx_liberacion_id = t.id))));

-- -----------------------------------------------------------------------------
-- 6. Espejo del estado de la cuenta
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Espejo: el dueño reactiva una cuenta congelada preventivamente', ARRAY[
  format($q$UPDATE ifpe.cuentas SET estado = 'ACTIVA' WHERE id = %L$q$, pg_temp.cta('Ana'))
], 'SC_AML_ESPEJO');
SELECT pg_temp.debe_fallar('Espejo: CONGELADO_PREVENTIVO sin congelamiento', ARRAY[
  format($q$UPDATE ifpe.cuentas SET estado = 'CONGELADO_PREVENTIVO' WHERE id = %L$q$, pg_temp.cta('Bx'))
], 'SC_AML_ESPEJO');
SELECT pg_temp.debe_fallar('Espejo: sc_ifpe ya no cambia el estado de una cuenta', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET estado = 'ACTIVA' WHERE id = %L$q$, pg_temp.cta('Ana'))
], 'permission denied for table cuentas');
SELECT pg_temp.debe_fallar('Espejo: CONGELADO_PREVENTIVO no existe en la SOFOM', ARRAY[
  format($q$UPDATE sofom.cuentas SET estado = 'CONGELADO_PREVENTIVO' WHERE cliente_id = %L$q$, pg_temp.c('Fz'))
], 'cuentas_estado_check');
SELECT pg_temp.debe_pasar('Espejo: congelar preventivamente una cuenta CONGELADA la deja CONGELADA', ARRAY[
  format($q$SELECT aml.congelar(%L, 'MANUAL', NULL, NULL, 100, 'Congelamiento sobre una cuenta con orden de autoridad', NULL)$q$,
         pg_temp.c('Legal'))
]);
SELECT pg_temp.exigir('Espejo: CONGELADA y congelamiento ACTIVO conviven',
  (SELECT estado = 'CONGELADA' FROM ifpe.cuentas WHERE id = pg_temp.cta('Legal')) AND aml.cliente_congelado(pg_temp.c('Legal')));

-- -----------------------------------------------------------------------------
-- 7. Coherencia y cobertura de las evaluaciones
-- -----------------------------------------------------------------------------
-- Escribe en una subtransacción anidada (otro xmin).
CREATE FUNCTION pg_temp.en_subtransaccion(sentencias TEXT) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE sentencias;
    EXCEPTION WHEN division_by_zero THEN
        RAISE;
    END;
END
$$;

-- Abono SPEI escrito sin evaluar (como un camino que olvidó la evaluación).
CREATE FUNCTION pg_temp.abono_directo(p_tx UUID, p_cuenta UUID, p_monto NUMERIC, p_rastreo TEXT, p_origen TEXT DEFAULT 'WEBHOOK')
RETURNS TEXT
LANGUAGE sql AS $$
    SELECT format($q$
        UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %2$s WHERE id = %1$L;
        UPDATE ifpe.reserva_custodia SET saldo = saldo + %2$s WHERE id = 'e0000000-0000-0000-0000-00000000000e';
        INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
        VALUES (%3$L, 'DEPOSITO', %1$L, 'e0000000-0000-0000-0000-00000000000e', %2$s, 'spei:40012:20261001:' || %4$L,
                '40012:20261001:' || %4$L);
        INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto,
                                       estado, transaccion_id, origen, registrado_por, raw_payload)
        VALUES ('40012', %4$L, '2026-10-01', (SELECT clabe FROM ifpe.cuentas WHERE id = %1$L), %1$L, %2$s, 'ABONADO', %3$L,
                %5$L, CASE WHEN %5$L = 'OPERADOR' THEN '0f000000-0000-0000-0000-0000000000f0'::uuid END, '{}')$q$,
        p_cuenta, p_monto, p_tx, p_rastreo, p_origen)
$$;

SELECT pg_temp.cliente('Cob');
SELECT pg_temp.debe_fallar('Coherencia: la evaluación no coincide con el monto del abono', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 1000, '7e000000-0000-0000-0000-000000000001',
                                    'spei:40012:20261001:MONTO1', '{}')$q$, pg_temp.c('Bx')),
  pg_temp.abono_directo('7e000000-0000-0000-0000-000000000001', pg_temp.cta('Bx'), 999, 'MONTO1')
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: la evaluación no coincide con el canal del movimiento', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'TRANSFERENCIA_RECIBIDA', 1000, '7e000000-0000-0000-0000-000000000002',
                                    'spei:40012:20261001:CANAL1', '{}')$q$, pg_temp.c('Bx')),
  pg_temp.abono_directo('7e000000-0000-0000-0000-000000000002', pg_temp.cta('Bx'), 1000, 'CANAL1')
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: la evaluación es de otro cliente', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 1000, '7e000000-0000-0000-0000-000000000003',
                                    'spei:40012:20261001:OTRO1', '{}')$q$, pg_temp.c('Rel')),
  pg_temp.abono_directo('7e000000-0000-0000-0000-000000000003', pg_temp.cta('Bx'), 1000, 'OTRO1')
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: retener un abono escrito en otra (sub)transacción que su evaluación', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 800, '7e000000-0000-0000-0000-000000000004',
                                    'spei:40012:20261001:XMIN1', '{}')$q$, pg_temp.c('Fz')),
  format('SELECT pg_temp.en_subtransaccion(%L)',
         pg_temp.abono_directo('7e000000-0000-0000-0000-000000000004', pg_temp.cta('Fz'), 800, 'XMIN1')),
  $q$SELECT ifpe.aml_retener((SELECT id FROM aml.evaluaciones WHERE transaccion_id = '7e000000-0000-0000-0000-000000000004'))$q$
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: una evaluación en línea sin su movimiento del ledger', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 1000, gen_random_uuid(), 'spei:huerfana', '{}')$q$,
         pg_temp.c('Bx'))
], 'SC_AML_EVALUACION_HUERFANA');
SELECT pg_temp.debe_fallar('Coherencia: un canal que no corresponde al sentido', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'SPEI_WEBHOOK', 1, gen_random_uuid(), 'x', '{}')$q$, pg_temp.c('Bx'))
], 'SC_AML_PARAMETRO_INVALIDO');

-- Cobertura: movimientos escritos sin evaluación reciben una marca DIFERIDA
-- (nunca un error) y un aviso COBERTURA.
SELECT pg_temp.debe_pasar('Cobertura: abono SPEI de demostración sin evaluación (sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  pg_temp.abono_directo('7e000000-0000-0000-0000-000000000011', pg_temp.cta('Cob'), 5000, 'COBERTURA1', 'DEMO'),
  'RESET ROLE'
]);
ALTER TABLE ifpe.transacciones DISABLE TRIGGER trg_ifpe_tx_spei_registrado;
SELECT pg_temp.debe_pasar('Cobertura: DEPOSITO spei: sin registro en spei_inbound (lista blanca desactivada por el dueño)', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 300 WHERE id = %L$q$, pg_temp.cta('Cob')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 300 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('7e000000-0000-0000-0000-000000000012', 'DEPOSITO', %L, 'e0000000-0000-0000-0000-00000000000e', 300,
                    'spei:ANTERIOR0005', 'ANTERIOR0005')$q$, pg_temp.cta('Cob'))
]);
ALTER TABLE ifpe.transacciones ENABLE TRIGGER trg_ifpe_tx_spei_registrado;
SELECT pg_temp.debe_pasar('Cobertura: TRANSFERENCIA sin evaluación (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Cob')),
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 100 WHERE id = %L$q$, pg_temp.cta('Bx')),
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('7e000000-0000-0000-0000-000000000013', 'TRANSFERENCIA', %L, %L, 100, 'cli:cobertura-trf')$q$,
         pg_temp.cta('Cob'), pg_temp.cta('Bx')),
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Cobertura: RETIRO y orden SPEI sin evaluación (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 200 WHERE id = %L$q$, pg_temp.cta('Cob')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 200 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('7e000000-0000-0000-0000-000000000014', 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 200,
                    'cli:cobertura-ret', '012180001234567899')$q$, pg_temp.cta('Cob')),
  format($q$INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud,
                 ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe, beneficiario_nombre, monto, concepto,
                 referencia_numerica, tx_retiro_id)
            VALUES (%L, %L, 'cli:cobertura-ret', 'SCCOBERTURA1', current_date, 'COB PRUEBA', %L, '012', '012180001234567899',
                    'BENEFICIARIO', 200, 'PAGO', 1, '7e000000-0000-0000-0000-000000000014')$q$,
         pg_temp.c('Cob'), pg_temp.cta('Cob'), (SELECT clabe FROM ifpe.cuentas WHERE id = pg_temp.cta('Cob'))),
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Cobertura: TRASPASO_A_SOFOM (mutuo) sin evaluación (sc_puente)', ARRAY[
  'SET LOCAL ROLE sc_puente',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 1000 WHERE id = %L$q$, pg_temp.cta('Cob')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 1000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, ref_movimiento_espejo)
            VALUES ('7e000000-0000-0000-0000-000000000015', 'TRASPASO_A_SOFOM', %L, 'e0000000-0000-0000-0000-00000000000e',
                    1000, 'cli:cobertura-mutuo', '7e000000-0000-0000-0000-000000000016')$q$, pg_temp.cta('Cob')),
  format($q$INSERT INTO sofom.cuentas (cliente_id) VALUES (%L)$q$, pg_temp.c('Cob')),
  format($q$UPDATE sofom.cuentas SET saldo_bloqueado = saldo_bloqueado + 1000 WHERE cliente_id = %L$q$, pg_temp.c('Cob')),
  $q$UPDATE sofom.caja SET saldo = saldo + 1000 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  format($q$INSERT INTO sofom.contratos_mutuo (id, cliente_id, cuenta_sofom_id, cuenta_ifpe_origen_id, tx_aportacion_ifpe_id,
                                               principal, tasa_anual, plazo_dias, fecha_inicio, hash_terminos)
            SELECT '3b000000-0000-0000-0000-000000000001', %L, s.id, %L, '7e000000-0000-0000-0000-000000000015', 1000, 0.05,
                   365, current_date, repeat('b', 64)
              FROM sofom.cuentas s WHERE s.cliente_id = %L$q$, pg_temp.c('Cob'), pg_temp.cta('Cob'), pg_temp.c('Cob')),
  format($q$INSERT INTO sofom.transacciones (id, tipo, cuenta_id, contrato_id, caja_id, monto, clave_idempotencia,
                                             ref_movimiento_espejo)
            SELECT '7e000000-0000-0000-0000-000000000016', 'APORTACION_MUTUO', s.id, '3b000000-0000-0000-0000-000000000001',
                   'f0000000-0000-0000-0000-00000000000f', 1000, 'cli:cobertura-mutuo', '7e000000-0000-0000-0000-000000000015'
              FROM sofom.cuentas s WHERE s.cliente_id = %L$q$, pg_temp.c('Cob')),
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Cobertura: crédito de Cob fondeado por el mutuo de Mut, activado y desembolsado sin evaluación', ARRAY[
  format($q$INSERT INTO sofom.creditos (id, acreditado_id, principal, tasa_anual, plazo_dias, fecha_desembolso, clabe_desembolso)
            VALUES ('4c000000-0000-0000-0000-000000000002', %L, 1000, 0.2, 30, current_date, '012180001234567899')$q$,
         pg_temp.c('Cob')),
  'SET LOCAL ROLE sc_sofom',
  format($q$INSERT INTO sofom.asignaciones_fondeo (credito_id, contrato_id, monto)
            SELECT '4c000000-0000-0000-0000-000000000002', m.id, 1000 FROM sofom.contratos_mutuo m WHERE m.cliente_id = %L$q$,
         pg_temp.c('Mut')),
  $q$UPDATE sofom.creditos SET estado = 'VIGENTE', saldo_insoluto = 1000 WHERE id = '4c000000-0000-0000-0000-000000000002'$q$,
  $q$UPDATE sofom.caja SET saldo = saldo - 1000 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  $q$INSERT INTO sofom.transacciones (id, tipo, credito_id, caja_id, monto, clave_idempotencia)
     VALUES ('7e000000-0000-0000-0000-000000000017', 'DESEMBOLSO_CREDITO', '4c000000-0000-0000-0000-000000000002',
             'f0000000-0000-0000-0000-00000000000f', 1000, 'desembolso-cobertura')$q$,
  'RESET ROLE'
]);
SELECT pg_temp.debe_pasar('Cobertura: cobro del crédito sin evaluación (sc_sofom)', ARRAY[
  'SET LOCAL ROLE sc_sofom',
  $q$UPDATE sofom.caja SET saldo = saldo + 500 WHERE id = 'f0000000-0000-0000-0000-00000000000f'$q$,
  $q$INSERT INTO sofom.transacciones (id, tipo, credito_id, caja_id, monto, clave_idempotencia)
     VALUES ('7e000000-0000-0000-0000-000000000018', 'COBRO_CREDITO', '4c000000-0000-0000-0000-000000000002',
             'f0000000-0000-0000-0000-00000000000f', 500, 'cobro-cobertura')$q$,
  $q$INSERT INTO sofom.cobros (transaccion_id, credito_id, principal, interes)
     VALUES ('7e000000-0000-0000-0000-000000000018', '4c000000-0000-0000-0000-000000000002', 500, 0)$q$,
  $q$UPDATE sofom.creditos SET saldo_insoluto = 500 WHERE id = '4c000000-0000-0000-0000-000000000002'$q$,
  'RESET ROLE'
]);
SELECT pg_temp.exigir('Cobertura: exactamente una marca DIFERIDA por perspectiva, con su canal',
  (SELECT array_agg(entidad || ' ' || sentido || ' ' || canal || ' ' || k.nombre ORDER BY e.creado_en)
     FROM aml.evaluaciones e JOIN kyc.clientes k ON k.id = e.cliente_id
    WHERE e.origen = 'DIFERIDA' AND e.resultado = 'PENDIENTE_REEVALUACION')
  = ARRAY['IFPE ENTRADA SPEI_DEMO Cob', 'IFPE ENTRADA SPEI_WEBHOOK Cob', 'IFPE SALIDA TRANSFERENCIA_ENVIADA Cob',
          'IFPE ENTRADA TRANSFERENCIA_RECIBIDA Bx', 'IFPE SALIDA SPEI_ENVIADO Cob', 'IFPE SALIDA INVERSION_MUTUO Cob',
          'SOFOM SALIDA DESEMBOLSO_CREDITO Cob', 'SOFOM ENTRADA COBRO_CREDITO Cob']
  AND (SELECT count(*) = 8 FROM aml.notificaciones WHERE tipo = 'COBERTURA' AND prioridad = 'ALTA')
  AND (SELECT count(*) = 8 FROM aml.bitacora WHERE evento = 'EVALUACION_DIFERIDA'));

-- -----------------------------------------------------------------------------
-- 8. Despacho SPEI: la orden nunca intentada de un congelado no se reclama
-- -----------------------------------------------------------------------------
SELECT pg_temp.paso('Bx', 'RETIRO', 100, '012180001234567899', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Rel', 'RETIRO', 100, '012180001234567899', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.debe_pasar('Despacho: reclamo por lotes de tres órdenes PENDIENTE, una de un congelado (sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$UPDATE ifpe.spei_outbound SET intentos_envio = intentos_envio + 1, proximo_intento_en = now() + interval '1 minute'
             WHERE estado = 'PENDIENTE' AND intentos_envio = 0 AND cliente_id IN (%L, %L, %L)$q$,
         pg_temp.c('Fz'), pg_temp.c('Bx'), pg_temp.c('Rel')),
  'RESET ROLE'
]);
SELECT pg_temp.exigir('Despacho: se reclamaron dos órdenes; la del congelado sigue PENDIENTE sin intentos',
  (SELECT array_agg(k.nombre || ':' || o.intentos_envio ORDER BY k.nombre) FROM ifpe.spei_outbound o
     JOIN kyc.clientes k ON k.id = o.cliente_id
    WHERE o.estado = 'PENDIENTE' AND k.nombre IN ('Fz', 'Bx', 'Rel'))
  = ARRAY['Bx:1', 'Fz:0', 'Rel:1']
  AND ifpe.aml_cliente_congelado(pg_temp.c('Fz')) AND NOT ifpe.aml_cliente_congelado(pg_temp.c('Bx')));

-- -----------------------------------------------------------------------------
-- 9. Máquinas de estados e inmutabilidad
-- -----------------------------------------------------------------------------
SELECT pg_temp.cliente('Est');
SELECT pg_temp.paso('Est', 'DEPOSITO', 80000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Est', 'DEPOSITO', 80000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.debe_fallar('Alerta: PENDIENTE -> CONFIRMADO directo', ARRAY[
  format($q$UPDATE aml.alertas SET estado = 'CONFIRMADO', dictamen = repeat('d', 40), resuelta_por = %L, resuelta_en = now()
             WHERE cliente_id = %L$q$, pg_temp.c('Oficial1'), pg_temp.c('Est'))
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Alerta: una columna de identidad no cambia', ARRAY[
  format($q$UPDATE aml.alertas SET regla_codigo = 'R07_VOLUMEN_DIARIO' WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'SC_AML_ALERTA_INMUTABLE');
SELECT pg_temp.debe_fallar('Alerta: el puntaje no baja mientras está abierta', ARRAY[
  format($q$UPDATE aml.alertas SET puntaje = 10 WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Alerta: la decisión no se debilita', ARRAY[
  format($q$UPDATE aml.alertas SET decision = 'REGISTRADA' WHERE cliente_id = %L AND decision = 'RETENIDA'$q$, pg_temp.c('Ana'))
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Alerta: el plazo UIF no se alarga', ARRAY[
  format($q$UPDATE aml.alertas SET fecha_limite_reporte = fecha_limite_reporte + interval '1 day' WHERE cliente_id = %L$q$,
         pg_temp.c('Est'))
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Alerta: no se borra', ARRAY['DELETE FROM aml.alertas'], 'SC_AML_ALERTA_INMUTABLE');
SELECT pg_temp.debe_fallar('Alerta: no se trunca', ARRAY['TRUNCATE aml.alertas CASCADE'], '_INMUTABLE');
SELECT pg_temp.debe_pasar('Alerta: el dueño la pone EN_REVISION con un oficial', ARRAY[
  format($q$UPDATE aml.alertas SET estado = 'EN_REVISION', asignada_a = %L, tomada_en = now() WHERE cliente_id = %L$q$,
         pg_temp.c('Oficial1'), pg_temp.c('Est'))
]);
SELECT pg_temp.debe_fallar('Alerta: cerrar sin dictamen', ARRAY[
  format($q$UPDATE aml.alertas SET estado = 'CONFIRMADO' WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'ck_aml_alerta_cierre');
SELECT pg_temp.debe_fallar('Alerta: nadie resuelve sobre sí mismo', ARRAY[
  format($q$UPDATE aml.alertas SET asignada_a = cliente_id WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'ck_aml_autoresolucion');
SELECT pg_temp.debe_fallar('Alerta: el folio UIF solo en una alerta CONFIRMADO', ARRAY[
  format($q$UPDATE aml.alertas SET folio_uif = 'SITI-1', reportada_uif_en = current_date WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'ck_aml_uif');
SELECT pg_temp.debe_pasar('Alerta: el dueño la cierra como FALSO_POSITIVO con dictamen', ARRAY[
  format($q$UPDATE aml.alertas SET estado = 'FALSO_POSITIVO', dictamen = 'Ingresos por venta de un vehículo documentada',
                   resuelta_por = %L, resuelta_en = clock_timestamp() WHERE cliente_id = %L$q$,
         pg_temp.c('Oficial1'), pg_temp.c('Est'))
]);
SELECT pg_temp.debe_fallar('Alerta: una alerta cerrada no cambia', ARRAY[
  format($q$UPDATE aml.alertas SET dictamen = 'Otro dictamen distinto escrito después del cierre' WHERE cliente_id = %L$q$,
         pg_temp.c('Est'))
], 'SC_AML_ALERTA_INMUTABLE');
SELECT pg_temp.debe_fallar('Alerta: una alerta cerrada no se reabre', ARRAY[
  format($q$UPDATE aml.alertas SET estado = 'EN_REVISION' WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Alerta: una alerta FALSO_POSITIVO no lleva folio UIF', ARRAY[
  format($q$UPDATE aml.alertas SET folio_uif = 'SITI-2', reportada_uif_en = current_date WHERE cliente_id = %L$q$, pg_temp.c('Est'))
], 'SC_AML_ALERTA_INMUTABLE');
-- Marca de supresión: lo revisado como falso positivo no vuelve a contar.
SELECT pg_temp.paso('Est', 'DEPOSITO', 80000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.exigir('Alerta: tras el falso positivo, un tercer abono de 80k no reabre R02',
  pg_temp.alertas('Est') = ARRAY['R02_FRACCIONAMIENTO ALTO 65.00 REGISTRADA']
  AND (SELECT array_agg(evento ORDER BY id) FROM aml.bitacora WHERE alerta_id = (SELECT id FROM aml.alertas WHERE cliente_id = pg_temp.c('Est')))
      = ARRAY['ALERTA_CREADA', 'ALERTA_TOMADA', 'ALERTA_FALSO_POSITIVO']);

SELECT pg_temp.debe_fallar('Bitácora: UPDATE', ARRAY['UPDATE aml.bitacora SET motivo = $$x$$'], 'SC_AML_BITACORA_INMUTABLE');
SELECT pg_temp.debe_fallar('Bitácora: DELETE', ARRAY['DELETE FROM aml.bitacora'], 'SC_AML_BITACORA_INMUTABLE');
SELECT pg_temp.debe_fallar('Bitácora: TRUNCATE', ARRAY['TRUNCATE aml.bitacora'], 'SC_AML_BITACORA_INMUTABLE');
SELECT pg_temp.exigir('Bitácora: el hash de cada renglón es el canónico',
  NOT EXISTS (SELECT 1 FROM aml.bitacora b WHERE b.hash_contenido <> aml.hash_bitacora(b))
  AND (SELECT valido FROM aml.verificar_bitacora()));

SELECT pg_temp.debe_fallar('Congelamiento: LEVANTADO sin solicitud aprobada en la misma transacción', ARRAY[
  format($q$UPDATE aml.congelamientos SET estado = 'LEVANTADO', levantado_por = %L, levantado_en = now(),
                   solicitud_id = gen_random_uuid() WHERE cliente_id = %L$q$, pg_temp.c('Oficial2'), pg_temp.c('Fz'))
], 'SC_AML_LEVANTAMIENTO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Congelamiento: el SLA no se extiende (errata E7)', ARRAY[
  format($q$UPDATE aml.congelamientos SET sla_vence_en = sla_vence_en + interval '30 days' WHERE cliente_id = %L$q$,
         pg_temp.c('Fz'))
], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Congelamiento: los intentos bloqueados no disminuyen', ARRAY[
  format($q$UPDATE aml.congelamientos SET intentos_bloqueados = 0 WHERE cliente_id = %L$q$, pg_temp.c('Fz'))
], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Congelamiento: no se borra', ARRAY['DELETE FROM aml.congelamientos'], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Congelamiento: uno ACTIVO por cliente', ARRAY[
  format($q$INSERT INTO aml.congelamientos (cliente_id, origen, motivo, sla_vence_en)
            VALUES (%L, 'MANUAL', 'Segundo congelamiento del mismo cliente', now())$q$, pg_temp.c('Fz'))
], 'ux_aml_congelamiento_vigente');

SELECT pg_temp.debe_fallar('Regla: un parámetro de una versión no cambia', ARRAY[
  $q$UPDATE aml.reglas_riesgo SET umbral_monto = 1 WHERE codigo = 'R05_ESTRUCTURACION' AND nivel_cliente = 'MEDIO'$q$
], 'SC_AML_REGLA_INMUTABLE');
SELECT pg_temp.debe_fallar('Regla: desactivar sin una propuesta aprobada', ARRAY[
  $q$UPDATE aml.reglas_riesgo SET activa = FALSE, desactivada_en = now() WHERE codigo = 'R05_ESTRUCTURACION' AND activa$q$
], 'SC_AML_REGLA_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Regla: una versión 2 sin propuesta aprobada', ARRAY[
  $q$INSERT INTO aml.reglas_riesgo (codigo, nivel_cliente, version, nombre, descripcion, clase, sentido, tipo_reporte, puntos,
                                    umbral_monto)
     VALUES ('R03_CLIENTE_RIESGO_ALTO', 'MEDIO', 2, 'x', 'x', 'PRIMARIA', 'AMBOS', 'INUSUAL', 35, 1)$q$
], 'SC_AML_REGLA_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Regla: no se borra', ARRAY['DELETE FROM aml.reglas_riesgo WHERE codigo = $$R00_LEGADO$$'],
  'SC_AML_REGLA_INMUTABLE');
SELECT pg_temp.debe_fallar('Regla: una ventana en línea no excede 24 h', ARRAY[
  $q$INSERT INTO aml.reglas_riesgo (codigo, nivel_cliente, version, nombre, descripcion, clase, sentido, tipo_reporte, puntos,
                                    volumen_max, ventana_horas)
     VALUES ('R07_VOLUMEN_DIARIO', 'TODOS', 1, 'x', 'x', 'PRIMARIA', 'AMBOS', 'INUSUAL', 25, 1, 48)$q$
], 'ck_aml_regla_ventana_en_linea');
SELECT pg_temp.debe_fallar('Parámetros: UPDATE', ARRAY['UPDATE aml.parametros SET modo_observacion = TRUE'],
  'SC_AML_PARAMETROS_INMUTABLE');
SELECT pg_temp.debe_fallar('Parámetros: DELETE', ARRAY['DELETE FROM aml.parametros'], 'SC_AML_PARAMETROS_INMUTABLE');
SELECT pg_temp.debe_fallar('Parámetros: una versión nueva sin propuesta aprobada', ARRAY[
  'INSERT INTO aml.parametros (modo_observacion) VALUES (TRUE)'
], 'SC_AML_REGLA_SIN_APROBACION');

SELECT pg_temp.debe_fallar('Legado: INSERT en kyc.alertas_pld', ARRAY[
  format($q$INSERT INTO kyc.alertas_pld (cliente_id, entidad, tipo_operacion, regla, nivel_riesgo, descripcion)
            VALUES (%L, 'IFPE', 'INUSUAL', 'R02', 'ALTO', 'x')$q$, pg_temp.c('Est'))
], 'SC_PLD_LEGADO_INMUTABLE');
-- Un renglón histórico (insertado con el trigger desactivado, como si fuera anterior a 0009).
ALTER TABLE kyc.alertas_pld DISABLE TRIGGER trg_alertas_pld_legado;
INSERT INTO kyc.alertas_pld (cliente_id, entidad, tipo_operacion, regla, nivel_riesgo, descripcion)
VALUES (pg_temp.c('Est'), 'IFPE', 'INUSUAL', 'R02_FRACCIONAMIENTO', 'ALTO', 'histórica');
ALTER TABLE kyc.alertas_pld ENABLE TRIGGER trg_alertas_pld_legado;
SELECT pg_temp.debe_fallar('Legado: UPDATE en kyc.alertas_pld', ARRAY['UPDATE kyc.alertas_pld SET analista = $$x$$'],
  'SC_PLD_LEGADO_INMUTABLE');
SELECT pg_temp.debe_fallar('Legado: DELETE en kyc.alertas_pld', ARRAY['DELETE FROM kyc.alertas_pld'], 'SC_PLD_LEGADO_INMUTABLE');
SELECT pg_temp.debe_fallar('Legado: TRUNCATE de kyc.alertas_pld', ARRAY['TRUNCATE kyc.alertas_pld CASCADE'], '_INMUTABLE');

SELECT pg_temp.debe_fallar('Evaluaciones: solo inserción', ARRAY['UPDATE aml.evaluaciones SET puntaje = 0'], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('Notificaciones: solo se marca la entrega', ARRAY['UPDATE aml.notificaciones SET resumen = $$x$$'],
  'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Relevantes: solo el folio del reporte', ARRAY['UPDATE aml.operaciones_relevantes SET monto = 1'],
  'SC_AML_REGISTRO_INMUTABLE');

-- -----------------------------------------------------------------------------
-- 10. Funciones de los oficiales (como sc_aml): roles, cuatro ojos,
--     idempotencia, flujos completos y el contrato JSON (§4.2)
-- -----------------------------------------------------------------------------
CREATE FUNCTION pg_temp.alerta(p_cliente TEXT, p_regla TEXT) RETURNS UUID
LANGUAGE sql STABLE AS $$
    SELECT id FROM aml.alertas WHERE cliente_id = pg_temp.c(p_cliente) AND regla_codigo = p_regla ORDER BY folio DESC LIMIT 1
$$;
-- Llamada de un oficial a aml.resolver_alerta (sentencia SQL lista para ejecutarse).
CREATE FUNCTION pg_temp.resolver(p_oficial TEXT, p_cliente TEXT, p_regla TEXT, p_accion TEXT, p_dictamen TEXT, p_clave TEXT,
                                 p_urgente BOOLEAN DEFAULT FALSE, p_congelar BOOLEAN DEFAULT FALSE,
                                 p_tipo_levantamiento TEXT DEFAULT NULL) RETURNS TEXT
LANGUAGE sql STABLE AS $$
    SELECT format('SELECT aml.resolver_alerta(%L, %L, %L, %L, NULL, %L, %L, %L, %L)', pg_temp.c(p_oficial),
                  pg_temp.alerta(p_cliente, p_regla), p_accion, p_dictamen, p_urgente, p_congelar, p_tipo_levantamiento, p_clave)
$$;
CREATE TEMP TABLE r (k TEXT PRIMARY KEY, v JSONB);

SELECT pg_temp.debe_fallar('Oficiales: un OPERADOR no resuelve alertas', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Operador', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:op:1')
], 'SC_AML_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('Oficiales: un AUDITOR no escribe', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Auditora', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:aud:1')
], 'SC_AML_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('Oficiales: un cliente no lee expedientes', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format('SELECT aml.consultar_alerta(%L, %L)', pg_temp.c('Rel'), pg_temp.alerta('Ana', 'R05_ESTRUCTURACION'))
], 'SC_AML_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('Oficiales: exigir_lector rechaza a un OPERADOR', ARRAY[
  'SET LOCAL ROLE sc_aml', format('SELECT aml.exigir_lector(%L)', pg_temp.c('Operador'))
], 'SC_AML_NO_AUTORIZADO');
SELECT pg_temp.exigir('Oficiales: exigir_lector admite AUDITOR y CUMPLIMIENTO',
  pg_temp.como_aml(format('SELECT to_jsonb(aml.exigir_lector(%L))', pg_temp.c('Auditora'))) = '"AUDITOR"'
  AND pg_temp.como_aml(format('SELECT to_jsonb(aml.exigir_lector(%L))', pg_temp.c('Oficial1'))) = '"CUMPLIMIENTO"');
SELECT pg_temp.debe_fallar('Oficiales: alerta inexistente', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.resolver_alerta(%L, gen_random_uuid(), 'TOMAR', NULL, NULL, FALSE, FALSE, NULL, 'cum:o1:x')$q$,
         pg_temp.c('Oficial1'))
], 'SC_AML_NO_ENCONTRADO');

-- Falso positivo con cuatro ojos sobre Ana (TASK 4).
INSERT INTO r SELECT 'tomar', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL,
                                                                'cum:o1:tomar-r05'));
SELECT pg_temp.exigir('Oficiales: TOMAR deja la alerta EN_REVISION asignada al oficial',
  (SELECT v -> 'alerta' ->> 'estado' = 'EN_REVISION' AND v -> 'alerta' -> 'asignada_a' ->> 'id' = pg_temp.c('Oficial1')::text
          AND v ->> 'idempotente' = 'false' AND v -> 'congelamiento' ->> 'estado' = 'ACTIVO' AND v -> 'solicitud' = 'null'
     FROM r WHERE k = 'tomar'));
SELECT pg_temp.exigir('Oficiales: la misma clave y el mismo cuerpo responden idempotente',
  pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:o1:tomar-r05'))
  = (SELECT v - 'idempotente' FROM r WHERE k = 'tomar') || '{"idempotente": true}');
SELECT pg_temp.debe_fallar('Oficiales: la misma clave con otro cuerpo', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Oficial1', 'Ana', 'R02_FRACCIONAMIENTO', 'TOMAR', NULL, 'cum:o1:tomar-r05')
], 'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA');
SELECT pg_temp.debe_fallar('Oficiales: otro oficial no toma una alerta asignada', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Oficial2', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:o2:tomar-r05')
], 'SC_AML_ASIGNADA_A_OTRO');
SELECT pg_temp.debe_fallar('Oficiales: CONFIRMAR una alerta PENDIENTE', ARRAY[
  'SET LOCAL ROLE sc_aml',
  pg_temp.resolver('Oficial1', 'Ana', 'R02_FRACCIONAMIENTO', 'CONFIRMAR', 'Operaciones fraccionadas sin justificación económica',
                   'cum:o1:confirmar-r02')
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Oficiales: un dictamen de menos de 30 caracteres', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'FALSO_POSITIVO', '  corto  ', 'cum:o1:fp-x')
], 'SC_AML_DICTAMEN_INVALIDO');
INSERT INTO r SELECT 'fp_r05', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'FALSO_POSITIVO',
    'Depósitos de nómina de la empresa del cliente, con contrato y recibos', 'cum:o1:fp-r05'));
SELECT pg_temp.exigir('Oficiales: con el cliente congelado, el falso positivo queda propuesto y nace la solicitud',
  (SELECT v -> 'alerta' ->> 'estado' = 'EN_REVISION' AND v -> 'alerta' ->> 'resolucion_propuesta' = 'FALSO_POSITIVO'
          AND v -> 'solicitud' ->> 'estado' = 'PENDIENTE' AND v -> 'solicitud' ->> 'tipo' = 'LEVANTAR_Y_LIBERAR'
          AND v -> 'congelamiento' -> 'solicitud_pendiente' ->> 'id' = v -> 'solicitud' ->> 'id'
     FROM r WHERE k = 'fp_r05')
  AND aml.cliente_congelado(pg_temp.c('Ana')));
SELECT pg_temp.debe_fallar('Oficiales: LIBERAR con una propuesta de falso positivo pendiente', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'LIBERAR', NULL, 'cum:o1:liberar-r05')
], 'SC_AML_TRANSICION_INVALIDA');
SELECT pg_temp.debe_fallar('Oficiales: aprobar con una alerta ALTO abierta sin propuesta', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Revisión de origen de fondos completa', 'cum:o2:decide-1')$q$,
         pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))
], 'SC_AML_ALERTAS_ABIERTAS');
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Ana', 'R02_FRACCIONAMIENTO', 'TOMAR', NULL, 'cum:o1:tomar-r02'));
INSERT INTO r SELECT 'fp_r02', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Ana', 'R02_FRACCIONAMIENTO', 'FALSO_POSITIVO',
    'Mismos depósitos de nómina; ya documentados en la alerta R05', 'cum:o1:fp-r02'));
SELECT pg_temp.exigir('Oficiales: el segundo falso positivo reutiliza la solicitud pendiente',
  (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r02') = (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05')
  AND (SELECT count(*) = 1 FROM aml.solicitudes_levantamiento));
SELECT pg_temp.debe_fallar('Oficiales: quien propone no aprueba (cuatro ojos)', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Revisión de origen de fondos completa', 'cum:o1:decide-1')$q$,
         pg_temp.c('Oficial1'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))
], 'SC_AML_CUATRO_OJOS');
SELECT pg_temp.debe_fallar('Oficiales: un comentario de menos de 10 caracteres', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'ok', 'cum:o2:decide-x')$q$,
         pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))
], 'SC_AML_DICTAMEN_INVALIDO');
INSERT INTO r SELECT 'decide', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Revisión de origen de fondos completa', 'cum:o2:decide-2')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05')));
SELECT pg_temp.exigir('Oficiales: la aprobación resuelve ambos falsos positivos, levanta el congelamiento y libera la retención',
  (SELECT v -> 'solicitud' ->> 'estado' = 'APROBADA' AND v -> 'congelamiento' ->> 'estado' = 'LEVANTADO'
          AND jsonb_array_length(v -> 'alertas_resueltas') = 2 AND jsonb_array_length(v -> 'liberaciones') = 1
          AND v -> 'liberaciones' -> 0 ->> 'monto' = '435000.00000000' AND v ->> 'idempotente' = 'false'
          AND v -> 'congelamiento' ->> 'retenido_vigente' = '0.00000000'
     FROM r WHERE k = 'decide')
  AND (SELECT bool_and(estado = 'FALSO_POSITIVO' AND resuelta_por = pg_temp.c('Oficial1') AND aprobada_por = pg_temp.c('Oficial2')
                       AND resolucion_propuesta IS NULL AND dictamen IS NOT NULL)
         FROM aml.alertas WHERE cliente_id = pg_temp.c('Ana'))
  AND (SELECT (estado, saldo_disponible, saldo_bloqueado) = ('ACTIVA', 435000::numeric, 0::numeric) FROM ifpe.cuentas
        WHERE id = pg_temp.cta('Ana'))
  AND NOT aml.cliente_congelado(pg_temp.c('Ana')));
SELECT pg_temp.exigir('Oficiales: la LIBERACION_RETENCION tiene clave lib:<id>, concepto neutro y hash válido; sc_aml la lee',
  (SELECT t.clave_idempotencia = 'lib:' || r.id AND t.concepto = 'Liberación de retención' AND r.estado = 'LIBERADA'
          AND t.tx_hash = nucleo.sha256_hex(ifpe.payload_canonico(t))
     FROM aml.retenciones r JOIN ifpe.transacciones t ON t.id = r.tx_liberacion_id WHERE r.cliente_id = pg_temp.c('Ana'))
  AND pg_temp.como_aml(format('SELECT jsonb_agg(m.clave_idempotencia) FROM aml.movimientos_ledger(ARRAY[%L, %L]::uuid[]) m',
                              (SELECT v -> 'liberaciones' -> 0 ->> 'transaccion_id' FROM r WHERE k = 'decide'),
                              (SELECT id FROM ifpe.transacciones WHERE tipo = 'DEPOSITO' LIMIT 1)))
      = (SELECT jsonb_build_array('lib:' || id) FROM aml.retenciones WHERE cliente_id = pg_temp.c('Ana')));
SELECT pg_temp.exigir('Oficiales: repetir la aprobación con la misma clave responde idempotente',
  pg_temp.como_aml(format(
      $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Revisión de origen de fondos completa', 'cum:o2:decide-2')$q$,
      pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))) ->> 'idempotente' = 'true');
SELECT pg_temp.debe_fallar('Oficiales: la misma clave de aprobación con otro comentario', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Otro comentario cualquiera', 'cum:o2:decide-2')$q$,
         pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))
], 'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA');
SELECT pg_temp.debe_fallar('Oficiales: una solicitud ya decidida', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Revisión de origen de fondos completa', 'cum:o2:decide-3')$q$,
         pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'fp_r05'))
], 'SC_AML_SOLICITUD_NO_PENDIENTE');
SELECT pg_temp.debe_fallar('Oficiales: una alerta cerrada no se vuelve a resolver', ARRAY[
  'SET LOCAL ROLE sc_aml', pg_temp.resolver('Oficial1', 'Ana', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:o1:tomar-otra-vez')
], 'SC_AML_ALERTA_CERRADA');
-- La marca de supresión: un cuarto abono de 145k no reabre R05 ni R02 (R07 sí).
SELECT pg_temp.paso('Ana', 'DEPOSITO', 145000, NULL, 'PERMITIR', 40, 'MEDIO');
SELECT pg_temp.exigir('Oficiales: tras el falso positivo aprobado, sin R05 ni R02 nuevas ni congelamiento',
  (SELECT array_agg(regla_codigo || ' ' || estado ORDER BY folio) FROM aml.alertas WHERE cliente_id = pg_temp.c('Ana'))
  = ARRAY['R02_FRACCIONAMIENTO FALSO_POSITIVO', 'R05_ESTRUCTURACION FALSO_POSITIVO', 'R07_VOLUMEN_DIARIO PENDIENTE']
  AND NOT aml.cliente_congelado(pg_temp.c('Ana'))
  AND (SELECT count(*) = 1 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Ana')));

-- Sin congelamiento, el falso positivo se resuelve de inmediato; LIBERAR devuelve la alerta a la bandeja.
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Mil', 'R07_VOLUMEN_DIARIO', 'TOMAR', NULL, 'cum:o2:mil-1'));
SELECT pg_temp.exigir('Oficiales: falso positivo inmediato de un cliente no congelado',
  (pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Mil', 'R07_VOLUMEN_DIARIO', 'FALSO_POSITIVO',
                                     'Venta documentada de un inmueble con escritura pública', 'cum:o2:mil-2'))
     -> 'alerta' ->> 'estado') = 'FALSO_POSITIVO');
SELECT pg_temp.exigir('Oficiales: el falso positivo inmediato lo resuelve quien lo dictamina, sin aprobador',
  (SELECT resuelta_por = pg_temp.c('Oficial2') AND aprobada_por IS NULL AND resuelta_en IS NOT NULL
     FROM aml.alertas WHERE id = pg_temp.alerta('Mil', 'R07_VOLUMEN_DIARIO'))
  AND NOT EXISTS (SELECT 1 FROM aml.solicitudes_levantamiento s JOIN aml.congelamientos f ON f.id = s.congelamiento_id
                   WHERE f.cliente_id = pg_temp.c('Mil')));
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Pep', 'R03_CLIENTE_RIESGO_ALTO', 'TOMAR', NULL, 'cum:o1:pep-1'));
SELECT pg_temp.exigir('Oficiales: LIBERAR devuelve la alerta a PENDIENTE sin oficial asignado',
  (pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Pep', 'R03_CLIENTE_RIESGO_ALTO', 'LIBERAR', NULL, 'cum:o1:pep-2'))
     -> 'alerta') @> '{"estado": "PENDIENTE", "asignada_a": null, "tomada_en": null}');

-- Confirmación (reporte de operación inusual) sobre Fan: anula la solicitud
-- pendiente, retira el falso positivo propuesto y eleva el riesgo del cliente.
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Fan', 'R05_ESTRUCTURACION', 'TOMAR', NULL, 'cum:o1:fan-1'));
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Fan', 'R05_ESTRUCTURACION', 'FALSO_POSITIVO',
                                         'Pagos a proveedores habituales del negocio del cliente', 'cum:o1:fan-2'));
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Fan', 'R07_VOLUMEN_DIARIO', 'TOMAR', NULL, 'cum:o1:fan-3'));
INSERT INTO r SELECT 'confirmar', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Fan', 'R07_VOLUMEN_DIARIO', 'CONFIRMAR',
    'Dispersión inmediata de fondos recibidos sin justificación económica', 'cum:o1:fan-4', TRUE));
SELECT pg_temp.exigir('Oficiales: CONFIRMAR urgente: plazo de 24 h, solicitud ANULADA, propuesta retirada, riesgo ALTO',
  (SELECT v -> 'alerta' ->> 'estado' = 'CONFIRMADO' AND (v -> 'alerta' ->> 'urgente')::boolean
          AND (v -> 'alerta' ->> 'fecha_limite_reporte')::timestamptz <= clock_timestamp() + interval '24 hours'
          AND v -> 'congelamiento' ->> 'confirmado' = 'true' AND v -> 'solicitud' ->> 'estado' = 'ANULADA'
          AND v -> 'solicitud' ->> 'comentario' LIKE 'Anulada por confirmación de la alerta %'
     FROM r WHERE k = 'confirmar')
  AND (SELECT estado = 'EN_REVISION' AND resolucion_propuesta IS NULL FROM aml.alertas
        WHERE id = pg_temp.alerta('Fan', 'R05_ESTRUCTURACION'))
  AND (SELECT nivel_riesgo_pld = 'ALTO' AND riesgo_evaluado_en IS NOT NULL FROM kyc.clientes WHERE id = pg_temp.c('Fan'))
  AND aml.cliente_congelado(pg_temp.c('Fan'))
  AND (SELECT array_agg(evento ORDER BY evento) FROM aml.bitacora WHERE cliente_id = pg_temp.c('Fan')
          AND evento IN ('RIESGO_CLIENTE_ELEVADO', 'LEVANTAMIENTO_ANULADO', 'ALERTA_FP_RETIRADO', 'ALERTA_CONFIRMADA',
                         'CONGELAMIENTO_CONFIRMADO'))
      = ARRAY['ALERTA_CONFIRMADA', 'ALERTA_FP_RETIRADO', 'CONGELAMIENTO_CONFIRMADO', 'LEVANTAMIENTO_ANULADO',
              'RIESGO_CLIENTE_ELEVADO']
  AND (SELECT actor_tipo = 'CUMPLIMIENTO' AND actor_id = pg_temp.c('Oficial1') AND rol_bd = 'sc_aml'
         FROM aml.bitacora WHERE evento = 'ALERTA_CONFIRMADA' AND cliente_id = pg_temp.c('Fan')));
SELECT pg_temp.debe_fallar('Reporte UIF: fecha anterior a la alerta', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.registrar_reporte_uif(%L, %L, 'SITI-2026-0001', current_date - 30, 'cum:o1:uif-0')$q$,
         pg_temp.c('Oficial1'), pg_temp.alerta('Fan', 'R07_VOLUMEN_DIARIO'))
], 'SC_AML_DICTAMEN_INVALIDO');
SELECT pg_temp.debe_fallar('Reporte UIF: solo de una alerta CONFIRMADO', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.registrar_reporte_uif(%L, %L, 'SITI-2026-0001', current_date, 'cum:o1:uif-x')$q$,
         pg_temp.c('Oficial1'), pg_temp.alerta('Fan', 'R05_ESTRUCTURACION'))
], 'SC_AML_TRANSICION_INVALIDA');
INSERT INTO r SELECT 'uif', pg_temp.como_aml(format(
    $q$SELECT aml.registrar_reporte_uif(%L, %L, 'SITI-2026-0001', (clock_timestamp() AT TIME ZONE 'America/Mexico_City')::date,
                                        'cum:o1:uif-1')$q$,
    pg_temp.c('Oficial1'), pg_temp.alerta('Fan', 'R07_VOLUMEN_DIARIO')));
SELECT pg_temp.exigir('Reporte UIF: folio registrado una vez',
  (SELECT v -> 'alerta' ->> 'folio_uif' = 'SITI-2026-0001' AND v -> 'alerta' ->> 'reportada_uif_en' ~ '^\d{4}-\d{2}-\d{2}$'
     FROM r WHERE k = 'uif'));
SELECT pg_temp.debe_fallar('Reporte UIF: un segundo folio', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.registrar_reporte_uif(%L, %L, 'SITI-2026-0002', current_date, 'cum:o1:uif-2')$q$,
         pg_temp.c('Oficial1'), pg_temp.alerta('Fan', 'R07_VOLUMEN_DIARIO'))
], 'SC_AML_FOLIO_REGISTRADO');

-- Congelamiento manual y escalamiento.
SELECT pg_temp.debe_fallar('Congelar: motivo de menos de 30 caracteres', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.congelar_manual(%L, %L, 'corto', NULL, 'cum:o1:cong-0')$q$, pg_temp.c('Oficial1'), pg_temp.c('Bx'))
], 'SC_AML_DICTAMEN_INVALIDO');
SELECT pg_temp.debe_fallar('Congelar: un oficial no se congela a sí mismo', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.congelar_manual(%L, %L, 'Motivo suficientemente largo para la prueba', NULL, 'cum:o1:cong-1')$q$,
         pg_temp.c('Oficial1'), pg_temp.c('Oficial1'))
], 'SC_AML_AUTORESOLUCION');
INSERT INTO r SELECT 'congelar', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Información de autoridad sobre el cliente; revisión pendiente', NULL, 'cum:o1:cong-2')$q$,
    pg_temp.c('Oficial1'), pg_temp.c('Bx')));
SELECT pg_temp.exigir('Congelar: alerta R30 MANUAL, congelamiento MANUAL del oficial y cuenta CONGELADO_PREVENTIVO',
  (SELECT v ->> 'ya_congelado' = 'false' AND v ->> 'idempotente' = 'false' AND v -> 'alerta' -> 'regla' ->> 'codigo' = 'R30_CONGELAMIENTO_MANUAL'
          AND v -> 'alerta' ->> 'origen' = 'MANUAL' AND v -> 'congelamiento' ->> 'origen' = 'MANUAL'
          AND v -> 'congelamiento' -> 'congelado_por' ->> 'id' = pg_temp.c('Oficial1')::text
          AND v -> 'alerta' -> 'congelamiento' ->> 'id' = v -> 'congelamiento' ->> 'id'
     FROM r WHERE k = 'congelar')
  AND (SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = pg_temp.cta('Bx')));
SELECT pg_temp.exigir('Congelar: de nuevo con otra clave responde ya_congelado sin un segundo congelamiento',
  (pg_temp.como_aml(format(
      $q$SELECT aml.congelar_manual(%L, %L, 'Segundo intento de congelamiento del mismo cliente', NULL, 'cum:o1:cong-3')$q$,
      pg_temp.c('Oficial1'), pg_temp.c('Bx'))) ->> 'ya_congelado') = 'true'
  AND (SELECT count(*) = 1 FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Bx')));
SELECT pg_temp.exigir('Congelar: el personal del banco es operación interna preocupante',
  (pg_temp.como_aml(format(
      $q$SELECT aml.congelar_manual(%L, %L, 'Conducta del empleado bajo investigación interna', NULL, 'cum:o1:cong-4')$q$,
      pg_temp.c('Oficial1'), pg_temp.c('Operador'))) -> 'alerta' ->> 'tipo_reporte') = 'INTERNA_PREOCUPANTE');
SELECT pg_temp.exigir('Congelar: un cliente sin cuenta IFPE se congela sin cuenta (el espejo no aplica)',
  (SELECT cuenta_ifpe_id IS NULL AND estado = 'ACTIVO' FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Operador')));
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Rel', 'R02_FRACCIONAMIENTO', 'TOMAR', NULL, 'cum:o2:rel-1'));
INSERT INTO r SELECT 'escalar', pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Rel', 'R02_FRACCIONAMIENTO', 'ESCALAR',
    'Patrón de fraccionamiento repetido; se congela mientras se investiga', 'cum:o2:rel-2', FALSE, TRUE));
SELECT pg_temp.exigir('Escalar: escalada, nivel CRITICO, congelamiento MANUAL y aviso ALERTA_CRITICA',
  (SELECT (v -> 'alerta' ->> 'escalada')::boolean AND v -> 'alerta' ->> 'nivel_riesgo' = 'CRITICO'
          AND v -> 'congelamiento' ->> 'origen' = 'MANUAL'
          AND v -> 'congelamiento' -> 'congelado_por' ->> 'id' = pg_temp.c('Oficial2')::text
     FROM r WHERE k = 'escalar')
  AND EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo = 'ALERTA_CRITICA' AND alerta_id = pg_temp.alerta('Rel', 'R02_FRACCIONAMIENTO'))
  AND (SELECT motivo LIKE 'Patrón de fraccionamiento%' FROM aml.bitacora WHERE evento = 'ALERTA_ESCALADA'
        AND alerta_id = pg_temp.alerta('Rel', 'R02_FRACCIONAMIENTO')));

-- Levantamiento parcial y liberación posterior (Fz: congelado sin alertas, con retenciones).
SELECT pg_temp.debe_fallar('Solicitud: LIBERAR_RETENCIONES de un congelamiento ACTIVO', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.solicitar_levantamiento(%L, %L, 'LIBERAR_RETENCIONES', 'Justificación suficientemente larga para la prueba',
                                               'cum:o1:sol-0')$q$,
         pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz')))
], 'SC_AML_SIN_RETENCIONES');
INSERT INTO r SELECT 'parcial', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LEVANTAR_CONSERVANDO_RETENCIONES',
                                          'Sin indicios tras la revisión; las retenciones se conservan por ahora', 'cum:o1:sol-1')$q$,
    pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz'))));
SELECT pg_temp.debe_fallar('Solicitud: una segunda solicitud pendiente', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.solicitar_levantamiento(%L, %L, 'LEVANTAR_Y_LIBERAR', 'Justificación suficientemente larga para la prueba',
                                               'cum:o2:sol-2')$q$,
         pg_temp.c('Oficial2'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz')))
], 'SC_AML_SOLICITUD_PENDIENTE');
SELECT pg_temp.debe_fallar('Solicitud: quien solicita no aprueba', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Aprobación del mismo oficial', 'cum:o1:sol-3')$q$,
         pg_temp.c('Oficial1'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'parcial'))
], 'SC_AML_CUATRO_OJOS');
INSERT INTO r SELECT 'parcial_ok', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'De acuerdo con conservar las retenciones', 'cum:o2:sol-4')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'parcial')));
SELECT pg_temp.exigir('Solicitud: levantamiento conservando retenciones (cuenta ACTIVA, 5,000 aún retenidos)',
  (SELECT v -> 'congelamiento' ->> 'estado' = 'LEVANTADO' AND v -> 'liberaciones' = '[]'
          AND v -> 'congelamiento' ->> 'retenido_vigente' = '5000.00000000'
     FROM r WHERE k = 'parcial_ok')
  AND (SELECT (estado, saldo_bloqueado) = ('ACTIVA', 5000::numeric) FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz'))
  AND (SELECT count(*) = 2 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz') AND estado = 'VIGENTE'));
SELECT pg_temp.paso('Fz', 'RETIRO', 100, '012180001234567899', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.debe_fallar('Solicitud: LEVANTAR un congelamiento ya levantado', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.solicitar_levantamiento(%L, %L, 'LEVANTAR_Y_LIBERAR', 'Justificación suficientemente larga para la prueba',
                                               'cum:o1:sol-5')$q$,
         pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz')))
], 'SC_AML_CONGELAMIENTO_NO_ACTIVO');
INSERT INTO r SELECT 'liberar', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LIBERAR_RETENCIONES',
                                          'Documentación del origen de los abonos retenidos recibida', 'cum:o1:sol-6')$q$,
    pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz'))));
SELECT pg_temp.como_aml(format($q$SELECT aml.decidir_levantamiento(%L, %L, FALSE, 'Falta un comprobante del segundo abono',
                                                                    'cum:o2:sol-7')$q$,
                               pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'liberar')));
SELECT pg_temp.exigir('Solicitud: rechazada, las retenciones siguen',
  (SELECT estado = 'RECHAZADA' AND decidida_por = pg_temp.c('Oficial2') FROM aml.solicitudes_levantamiento
    WHERE id = (SELECT (v -> 'solicitud' ->> 'id')::uuid FROM r WHERE k = 'liberar'))
  AND (SELECT count(*) = 2 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz') AND estado = 'VIGENTE'));
INSERT INTO r SELECT 'liberar2', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LIBERAR_RETENCIONES',
                                          'Comprobantes completos de ambos abonos retenidos', 'cum:o1:sol-8')$q$,
    pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Fz'))));
INSERT INTO r SELECT 'liberar2_ok', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Comprobantes verificados', 'cum:o2:sol-9')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'liberar2')));
SELECT pg_temp.exigir('Solicitud: liberación posterior de las retenciones conservadas',
  (SELECT jsonb_array_length(v -> 'liberaciones') = 2 FROM r WHERE k = 'liberar2_ok')
  AND (SELECT saldo_bloqueado = 0 FROM ifpe.cuentas WHERE id = pg_temp.cta('Fz'))
  AND (SELECT bool_and(estado = 'LIBERADA') FROM aml.retenciones WHERE cliente_id = pg_temp.c('Fz')));

-- Propuestas de cambio (cuatro ojos) y modo observación.
SELECT pg_temp.debe_fallar('Propuesta: una clave no modificable', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R05_ESTRUCTURACION', 'MEDIO', '{"codigo": "X"}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:prop-0')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_CAMBIO_INVALIDO');
SELECT pg_temp.debe_fallar('Propuesta: un tipo JSON equivocado', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R05_ESTRUCTURACION', 'MEDIO', '{"frecuencia_min": "4"}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:prop-1')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_CAMBIO_INVALIDO');
SELECT pg_temp.debe_fallar('Propuesta: la Lista de Personas Bloqueadas no se modifica', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R09_LISTA_BLOQUEADAS', 'TODOS', '{"activa": false}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:prop-2')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_CAMBIO_INVALIDO');
SELECT pg_temp.debe_fallar('Propuesta: umbrales que dejan de ser crecientes', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'PARAMETROS', NULL, NULL, '{"umbral_alto": "90"}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:prop-3')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_CAMBIO_INVALIDO');
SELECT pg_temp.debe_fallar('Propuesta: una regla sin versión activa para ese nivel', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R03_CLIENTE_RIESGO_ALTO', 'MEDIO', '{"puntos": "40"}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:prop-4')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_NO_ENCONTRADO');
INSERT INTO r SELECT 'prop_r05', pg_temp.como_aml(format(
    $q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R05_ESTRUCTURACION', 'MEDIO', '{"frecuencia_min": 4}',
                                  'Calibración: la frecuencia 3 genera demasiados falsos positivos de nómina', 'cum:o1:prop-5')$q$,
    pg_temp.c('Oficial1')));
SELECT pg_temp.debe_fallar('Propuesta: quien propone no decide', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_propuesta(%L, %L, TRUE, 'Aprobación propia', 'cum:o1:prop-6')$q$,
         pg_temp.c('Oficial1'), (SELECT v -> 'propuesta' ->> 'id' FROM r WHERE k = 'prop_r05'))
], 'SC_AML_CUATRO_OJOS');
INSERT INTO r SELECT 'prop_r05_ok', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_propuesta(%L, %L, TRUE, 'De acuerdo con la calibración', 'cum:o2:prop-7')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'propuesta' ->> 'id' FROM r WHERE k = 'prop_r05')));
SELECT pg_temp.exigir('Propuesta: R05 MEDIO versión 2 activa (frecuencia 4); la versión 1 queda inactiva con su fecha',
  (SELECT v -> 'regla' ->> 'version' = '2' AND v -> 'regla' ->> 'frecuencia_min' = '4' AND v -> 'propuesta' ->> 'estado' = 'APROBADA'
          AND v -> 'propuesta' ->> 'resultado_id' = v -> 'regla' ->> 'id' AND v -> 'parametros' = 'null'
     FROM r WHERE k = 'prop_r05_ok')
  AND (SELECT NOT activa AND desactivada_en IS NOT NULL FROM aml.reglas_riesgo
        WHERE codigo = 'R05_ESTRUCTURACION' AND nivel_cliente = 'MEDIO' AND version = 1)
  AND (SELECT frecuencia_min = 4 AND version = 2 FROM aml.regla('R05_ESTRUCTURACION', 'MEDIO'))
  AND EXISTS (SELECT 1 FROM aml.bitacora WHERE evento = 'REGLA_DESACTIVADA')
  AND EXISTS (SELECT 1 FROM aml.bitacora WHERE evento = 'PROPUESTA_APROBADA'));
SELECT pg_temp.debe_fallar('Propuesta: una propuesta ya decidida', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_propuesta(%L, %L, TRUE, 'Otra vez la misma', 'cum:o2:prop-8')$q$,
         pg_temp.c('Oficial2'), (SELECT v -> 'propuesta' ->> 'id' FROM r WHERE k = 'prop_r05'))
], 'SC_AML_PROPUESTA_NO_PENDIENTE');
SELECT pg_temp.cliente('Ana2');
SELECT pg_temp.paso('Ana2', 'DEPOSITO', 145000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Ana2', 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('Ana2', 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('Ana2', 'DEPOSITO', 145000, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.exigir('Propuesta: con frecuencia 4, R05 dispara al cuarto abono y la evaluación cita la versión 2',
  (SELECT (SELECT id FROM aml.regla('R05_ESTRUCTURACION', 'MEDIO')) = ANY (reglas_aplicadas)
     FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Ana2') AND resultado = 'RETENIDA'));
INSERT INTO r SELECT 'prop_obs', pg_temp.como_aml(format(
    $q$SELECT aml.proponer_cambio(%L, 'PARAMETROS', NULL, NULL, '{"modo_observacion": true}',
                                  'Despliegue gradual: observar dos semanas antes de congelar en automático', 'cum:o1:prop-9')$q$,
    pg_temp.c('Oficial1')));
INSERT INTO r SELECT 'prop_obs_ok', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_propuesta(%L, %L, TRUE, 'De acuerdo con el despliegue gradual', 'cum:o2:prop-10')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'propuesta' ->> 'id' FROM r WHERE k = 'prop_obs')));
-- (El id de una versión nueva puede saltar números: la identidad no es densa.)
SELECT pg_temp.exigir('Propuesta: parámetros nuevos en modo observación (alertar_desde copiado, diferencia en la bitácora)',
  (SELECT (v -> 'parametros' ->> 'id')::bigint = (SELECT max(id) FROM aml.parametros)
          AND (v -> 'parametros' ->> 'modo_observacion')::boolean
          AND v -> 'propuesta' ->> 'resultado_id' = v -> 'parametros' ->> 'id'
     FROM r WHERE k = 'prop_obs_ok')
  AND (SELECT count(*) = 2 FROM aml.parametros)
  AND (SELECT p2.alertar_desde = p1.alertar_desde AND p2.propuesta_id IS NOT NULL AND p2.modo_observacion
         FROM aml.parametros p1, aml.parametros p2 WHERE p1.id = 1 AND p2.id = (SELECT max(id) FROM aml.parametros))
  AND (SELECT datos -> 'diferencia' ? 'modo_observacion' AND NOT (datos -> 'diferencia' ? 'umbral_alto')
         FROM aml.bitacora WHERE evento = 'PARAMETROS_VERSION_NUEVA' AND objeto_id <> '1'));
SELECT pg_temp.cliente('Obs');
SELECT pg_temp.paso('Obs', 'DEPOSITO', 145000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Obs', 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('Obs', 'DEPOSITO', 145000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('Obs', 'DEPOSITO', 145000, NULL, 'PERMITIR', 100, 'CRITICO');
SELECT pg_temp.exigir('Observación: alerta CRITICO REGISTRADA sin congelamiento ni retención',
  (SELECT decision = 'REGISTRADA' AND nivel_riesgo = 'CRITICO' FROM aml.alertas WHERE id = pg_temp.alerta('Obs', 'R05_ESTRUCTURACION'))
  AND NOT aml.cliente_congelado(pg_temp.c('Obs'))
  AND NOT EXISTS (SELECT 1 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Obs')));
INSERT INTO r SELECT 'prop_rechazo', pg_temp.como_aml(format(
    $q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R07_VOLUMEN_DIARIO', 'MEDIO', '{"puntos": "30"}',
                                  'Subir el peso del volumen diario para clientes de riesgo medio', 'cum:o1:prop-11')$q$,
    pg_temp.c('Oficial1')));
SELECT pg_temp.exigir('Propuesta: rechazada sin versión nueva',
  (pg_temp.como_aml(format($q$SELECT aml.decidir_propuesta(%L, %L, FALSE, 'Sin evidencia que lo respalde', 'cum:o2:prop-12')$q$,
                           pg_temp.c('Oficial2'), (SELECT v -> 'propuesta' ->> 'id' FROM r WHERE k = 'prop_rechazo')))
     -> 'propuesta' ->> 'estado') = 'RECHAZADA'
  AND (SELECT version = 1 FROM aml.regla('R07_VOLUMEN_DIARIO', 'MEDIO')));

-- Lectura del expediente (deja constancia del lector).
INSERT INTO r SELECT 'detalle', pg_temp.como_aml(format('SELECT aml.consultar_alerta(%L, %L)', pg_temp.c('Auditora'),
                                                        pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')));
INSERT INTO r SELECT 'revision', pg_temp.como_aml(format('SELECT aml.consultar_cliente(%L, %L)', pg_temp.c('Oficial1'),
                                                         pg_temp.c('Fz')));
SELECT pg_temp.exigir('Expediente: la consulta queda en la bitácora con su lector',
  (SELECT count(*) = 1 FROM aml.bitacora WHERE evento = 'CONSULTA_EXPEDIENTE' AND actor_tipo = 'AUDITOR' AND objeto = 'ALERTA')
  AND (SELECT count(*) = 1 FROM aml.bitacora WHERE evento = 'CONSULTA_EXPEDIENTE' AND actor_tipo = 'CUMPLIMIENTO'
          AND objeto = 'CLIENTE' AND cliente_id = pg_temp.c('Fz')));
SELECT pg_temp.exigir('Expediente: evaluaciones, movimientos del patrón (retenido), historial y otras alertas',
  (SELECT jsonb_array_length(v -> 'evaluaciones') = 1 AND jsonb_array_length(v -> 'movimientos') = 3
          AND jsonb_array_length(v -> 'otras_alertas') = 2 AND jsonb_array_length(v -> 'historial') > 5
          AND v -> 'congelamiento' ->> 'estado' = 'LEVANTADO' AND v -> 'cuentas' -> 'ifpe' ->> 'estado' = 'ACTIVA'
          AND v -> 'alerta' ->> 'dictamen_propuesto' IS NULL AND jsonb_typeof(v -> 'alerta' -> 'detalles') = 'object'
     FROM r WHERE k = 'detalle'));

-- Contrato JSON: las llaves de cada constructor y de cada lectura (§4.2).
SELECT pg_temp.exigir('JSON: PersonaRefAml', pg_temp.mismas_claves(aml.persona_json(pg_temp.c('Oficial1')), ARRAY['id', 'nombre_completo'])
  AND aml.persona_json(NULL) IS NULL);
SELECT pg_temp.exigir('JSON: AlertaAml (y regla, cliente, congelamiento)',
  pg_temp.mismas_claves(aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')), ARRAY[
    'id', 'folio', 'estado', 'nivel_riesgo', 'puntaje', 'tipo_reporte', 'origen', 'decision', 'regla', 'cliente', 'entidad',
    'sentido', 'transaccion_id', 'monto', 'monto_acumulado', 'ocurrencias', 'timestamp', 'ultima_ocurrencia_en',
    'actualizado_en', 'fecha_limite_reporte', 'urgente', 'congelamiento', 'asignada_a', 'tomada_en', 'escalada',
    'resolucion_propuesta', 'propuesta_por', 'dictamen', 'resuelta_por', 'resuelta_en', 'aprobada_por', 'folio_uif',
    'reportada_uif_en'])
  AND pg_temp.mismas_claves(aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')) -> 'regla',
                            ARRAY['id', 'codigo', 'version', 'nombre'])
  AND pg_temp.mismas_claves(aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')) -> 'cliente',
                            ARRAY['id', 'nombre_completo', 'nivel_riesgo_pld', 'es_pep', 'es_interno'])
  AND pg_temp.mismas_claves(aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')) -> 'congelamiento',
                            ARRAY['id', 'folio', 'estado', 'confirmado', 'sla_vence_en'])
  AND aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')) ->> 'puntaje' = '100.00'
  AND aml.alerta_json(pg_temp.alerta('Ana', 'R05_ESTRUCTURACION')) ->> 'monto' = '145000.00000000');
SELECT pg_temp.exigir('JSON: CongelamientoAml, RetencionAml y SolicitudAml',
  pg_temp.mismas_claves(aml.congelamiento_json((SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Ana'))), ARRAY[
    'id', 'folio', 'cliente', 'cuenta_ifpe_id', 'estado', 'origen', 'alerta_id', 'evaluacion_id', 'puntaje', 'motivo',
    'confirmado', 'congelado_por', 'congelado_en', 'sla_vence_en', 'intentos_bloqueados', 'ultimo_intento_en',
    'levantado_por', 'levantado_en', 'solicitud_id', 'retenido_vigente', 'retenciones', 'solicitud_pendiente',
    'actualizado_en'])
  AND pg_temp.mismas_claves(aml.retencion_json((SELECT id FROM aml.retenciones WHERE cliente_id = pg_temp.c('Ana'))), ARRAY[
    'id', 'congelamiento_id', 'cuenta_id', 'evaluacion_id', 'transaccion_origen_id', 'tx_retencion_id', 'monto', 'estado',
    'solicitud_id', 'tx_liberacion_id', 'creado_en', 'liberada_en'])
  AND pg_temp.mismas_claves(aml.solicitud_json((SELECT (v -> 'solicitud' ->> 'id')::uuid FROM r WHERE k = 'fp_r05')), ARRAY[
    'id', 'folio', 'congelamiento_id', 'cliente', 'tipo', 'justificacion', 'solicitada_por', 'solicitada_en', 'estado',
    'decidida_por', 'decidida_en', 'comentario']));
SELECT pg_temp.exigir('JSON: ClienteAml y CuentasAml',
  pg_temp.mismas_claves(aml.cliente_json(pg_temp.c('Ana')), ARRAY[
    'id', 'tipo_persona', 'nombre_completo', 'email', 'curp', 'rfc', 'fecha_nacimiento', 'nacionalidad', 'pais_residencia',
    'entidad_nacimiento', 'domicilio', 'actividad_economica', 'ocupacion', 'ingreso_mensual_estimado', 'nivel_riesgo_pld',
    'riesgo_evaluado_en', 'es_pep', 'en_lista_bloqueadas', 'estatus_kyc', 'kyc_verificado_en', 'es_interno', 'cliente_desde'])
  AND pg_temp.mismas_claves(aml.cliente_json(pg_temp.c('Ana')) -> 'domicilio', ARRAY['estado', 'municipio', 'codigo_postal'])
  AND pg_temp.mismas_claves(aml.cuentas_json(pg_temp.c('Mut')), ARRAY['ifpe', 'sofom', 'oro'])  -- 0036: el oro en custodia
  AND aml.cuentas_json(pg_temp.c('Mut')) -> 'oro' = 'null'
  AND pg_temp.mismas_claves(aml.cuentas_json(pg_temp.c('Mut')) -> 'ifpe', ARRAY[
    'id', 'clabe', 'estado', 'saldo_disponible', 'saldo_bloqueado', 'retenido_aml', 'creado_en'])
  AND pg_temp.mismas_claves(aml.cuentas_json(pg_temp.c('Mut')) -> 'sofom', ARRAY[
    'id', 'estado', 'saldo_disponible', 'saldo_bloqueado', 'creado_en'])
  AND aml.cuentas_json(pg_temp.c('Ana')) -> 'sofom' = 'null'
  AND aml.cuentas_json(pg_temp.c('Mut')) -> 'ifpe' ->> 'retenido_aml' = '0.00000000');
SELECT pg_temp.exigir('JSON: ReglaAml, ParametrosAml y PropuestaAml',
  pg_temp.mismas_claves(aml.regla_json((SELECT id FROM aml.regla('M02_GEOGRAFIA', 'MEDIO'))), ARRAY[
    'id', 'codigo', 'nivel_cliente', 'version', 'nombre', 'descripcion', 'clase', 'sentido', 'tipo_reporte', 'activa', 'puntos',
    'permite_congelar', 'umbral_monto', 'banda_inferior', 'frecuencia_min', 'ventana_horas', 'volumen_max',
    'operaciones_max', 'multiplo_ingreso', 'porcentaje_min', 'contrapartes_min', 'dias_antiguedad', 'paises_alto_riesgo',
    'entidades_alto_riesgo', 'estados_alto_riesgo', 'propuesta_id', 'creado_en', 'desactivada_en'])
  AND aml.regla_json((SELECT id FROM aml.regla('M02_GEOGRAFIA', 'MEDIO'))) -> 'paises_alto_riesgo' = '["KP", "IR", "MM"]'
  AND pg_temp.mismas_claves(aml.parametros_json(), ARRAY[
    'id', 'umbral_medio', 'umbral_alto', 'umbral_critico', 'modo_observacion', 'sla_critica_horas', 'sla_congelamiento_horas',
    'dias_reporte_inusual', 'horas_reporte_urgente', 'dias_aviso_plazo', 'alertar_desde', 'propuesta_id', 'creado_en'])
  AND pg_temp.mismas_claves(aml.propuesta_json((SELECT (v -> 'propuesta' ->> 'id')::uuid FROM r WHERE k = 'prop_r05')), ARRAY[
    'id', 'folio', 'tipo', 'regla_codigo', 'nivel_cliente', 'cambios', 'justificacion', 'propuesta_por', 'propuesta_en',
    'estado', 'decidida_por', 'decidida_en', 'comentario', 'resultado_id']));
SELECT pg_temp.exigir('JSON: EvaluacionAml, ContraparteAml, CalculoAml (perfil, ventana) y FactorAml',
  (SELECT pg_temp.mismas_claves(aml.evaluacion_json(e.id), ARRAY[
            'id', 'creado_en', 'cliente_id', 'entidad', 'sentido', 'canal', 'monto', 'transaccion_id', 'clave_operacion',
            'contraparte', 'puntaje', 'nivel', 'resultado', 'motivo_bloqueo', 'origen', 'evaluacion_origen_id', 'factores',
            'reglas_aplicadas', 'parametros_id', 'monto_retener'])
          AND pg_temp.mismas_claves(aml.evaluacion_json(e.id) -> 'contraparte', ARRAY['nombre', 'cuenta', 'rfc_curp', 'cliente_id'])
          AND pg_temp.mismas_claves(e.factores, ARRAY[
            'version', 'parametros_id', 'ahora', 'nivel_cliente', 'perfil', 'ventana', 'factores', 'primarias',
            'reglas_aplicadas', 'puntaje_bruto', 'puntaje', 'nivel', 'dominante', 'dominante_regla_id', 'congelar',
            'relevante', 'regla_relevante_id', 'transacciones_patron', 'monto_patron'])
          AND pg_temp.mismas_claves(e.factores -> 'perfil', ARRAY[
            'nivel_riesgo_pld', 'es_pep', 'nacionalidad', 'pais_residencia', 'entidad_nacimiento', 'estado_domicilio',
            'ingreso_mensual_estimado', 'antiguedad_dias', 'es_interno'])
          AND pg_temp.mismas_claves(e.factores -> 'ventana', ARRAY[
            'desde', 'hasta', 'horas', 'entradas_n', 'entradas_monto', 'salidas_n', 'salidas_monto', 'operaciones_n', 'volumen'])
          AND (SELECT bool_and(pg_temp.mismas_claves(f, ARRAY['codigo', 'regla_id', 'version', 'tipo', 'puntos',
                                                               'permite_congelar', 'evidencia']))
                 FROM jsonb_array_elements(e.factores -> 'factores') f)
          AND aml.evaluacion_json(e.id) -> 'contraparte' ->> 'cuenta' = '012180001234567899'
     FROM aml.evaluaciones e WHERE e.cliente_id = pg_temp.c('Ana') AND e.resultado = 'RETENIDA')
  AND (SELECT factores -> 'dominante' = 'null' AND factores -> 'dominante_regla_id' = 'null'
         FROM aml.evaluaciones WHERE cliente_id = pg_temp.c('Rel') ORDER BY creado_en LIMIT 1));
SELECT pg_temp.exigir('JSON: ResumenAml',
  pg_temp.mismas_claves(aml.resumen(), ARRAY[
    'pendientes', 'en_revision', 'abiertas_por_nivel', 'criticas_abiertas', 'congelamientos_activos', 'solicitudes_pendientes',
    'propuestas_pendientes', 'sla_congelamiento_vencidos', 'reportes_por_vencer', 'reportes_vencidos',
    'notificaciones_sin_entregar', 'modo_observacion', 'ultimo_ciclo_en', 'servidor_en'])
  AND pg_temp.mismas_claves(aml.resumen() -> 'abiertas_por_nivel', ARRAY['BAJO', 'MEDIO', 'ALTO', 'CRITICO'])
  AND (aml.resumen() ->> 'modo_observacion')::boolean
  AND (aml.resumen() ->> 'congelamientos_activos')::int = (SELECT count(*) FROM aml.congelamientos WHERE estado = 'ACTIVO'));
SELECT pg_temp.exigir('JSON: DetalleAlertaAml, MovimientoAml y BitacoraAml',
  (SELECT pg_temp.mismas_claves(v, ARRAY['alerta', 'evaluaciones', 'movimientos', 'cliente', 'cuentas', 'congelamiento',
                                         'otras_alertas', 'historial'])
          AND pg_temp.mismas_claves(v -> 'alerta', ARRAY[
            'id', 'folio', 'estado', 'nivel_riesgo', 'puntaje', 'tipo_reporte', 'origen', 'decision', 'regla', 'cliente',
            'entidad', 'sentido', 'transaccion_id', 'monto', 'monto_acumulado', 'ocurrencias', 'timestamp',
            'ultima_ocurrencia_en', 'actualizado_en', 'fecha_limite_reporte', 'urgente', 'congelamiento', 'asignada_a',
            'tomada_en', 'escalada', 'resolucion_propuesta', 'propuesta_por', 'dictamen', 'resuelta_por', 'resuelta_en',
            'aprobada_por', 'folio_uif', 'reportada_uif_en', 'detalles', 'dictamen_propuesto', 'legado_analista'])
          AND pg_temp.mismas_claves(v -> 'movimientos' -> 0, ARRAY[
            'entidad', 'transaccion_id', 'sentido', 'canal', 'monto', 'contraparte', 'creado_en', 'retenido'])
          AND pg_temp.mismas_claves(v -> 'historial' -> 0, ARRAY[
            'id', 'ocurrido_en', 'evento', 'objeto', 'objeto_id', 'actor', 'actor_tipo', 'estado_anterior', 'estado_nuevo',
            'motivo', 'datos'])
     FROM r WHERE k = 'detalle'));
SELECT pg_temp.exigir('JSON: RevisionClienteAml (agregados, órdenes, mutuos, créditos)',
  (SELECT pg_temp.mismas_claves(v, ARRAY['cliente', 'cuentas', 'agregados', 'movimientos', 'ordenes_spei_pendientes',
                                         'mutuos_vigentes', 'creditos', 'alertas', 'congelamientos', 'relevantes_n'])
          AND pg_temp.mismas_claves(v -> 'agregados', ARRAY['h24', 'd7', 'd30'])
          AND pg_temp.mismas_claves(v -> 'agregados' -> 'd30', ARRAY['entradas_n', 'entradas_monto', 'salidas_n', 'salidas_monto'])
          AND pg_temp.mismas_claves(v -> 'ordenes_spei_pendientes' -> 0, ARRAY[
            'id', 'clave_rastreo', 'monto', 'beneficiario_clabe', 'beneficiario_nombre', 'estado', 'intentos_envio', 'creado_en'])
          AND pg_temp.mismas_claves(v -> 'mutuos_vigentes' -> 0, ARRAY['id', 'folio', 'principal', 'fecha_vencimiento'])
          AND pg_temp.mismas_claves(v -> 'creditos' -> 0, ARRAY[
            'id', 'folio', 'principal', 'saldo_insoluto', 'estado', 'fecha_vencimiento'])
          AND jsonb_array_length(v -> 'congelamientos') = 1 AND v ->> 'relevantes_n' = '0'
     FROM r WHERE k = 'revision'));
SELECT pg_temp.exigir('JSON: respuestas de las acciones de los oficiales',
  pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'tomar'), ARRAY['alerta', 'congelamiento', 'solicitud', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'congelar'), ARRAY['congelamiento', 'alerta', 'ya_congelado', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'decide'), ARRAY[
    'solicitud', 'congelamiento', 'alertas_resueltas', 'liberaciones', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v -> 'liberaciones' -> 0 FROM r WHERE k = 'decide'), ARRAY['retencion_id', 'transaccion_id', 'monto'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'parcial'), ARRAY['solicitud', 'congelamiento', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'uif'), ARRAY['alerta', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'prop_r05'), ARRAY['propuesta', 'idempotente'])
  AND pg_temp.mismas_claves((SELECT v FROM r WHERE k = 'prop_r05_ok'), ARRAY['propuesta', 'regla', 'parametros', 'idempotente']));

-- -----------------------------------------------------------------------------
-- 11. Lista de Personas Bloqueadas (también en modo observación)
-- -----------------------------------------------------------------------------
SELECT pg_temp.cliente('Lpb');
SELECT pg_temp.paso('Lpb', 'DEPOSITO', 1000, NULL, 'PERMITIR', 0, 'BAJO');
UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = 'Coincidencia en la Lista de Personas Bloqueadas'
 WHERE cliente_id = pg_temp.c('Lpb');
SELECT pg_temp.debe_pasar('Lista: el dueño marca al cliente en la Lista de Personas Bloqueadas', ARRAY[
  format('UPDATE kyc.clientes SET en_lista_bloqueadas = TRUE WHERE id = %L', pg_temp.c('Lpb'))
]);
SELECT pg_temp.exigir('Lista: alerta R09 urgente (24 h) y congelamiento LISTA_BLOQUEADAS pese al modo observación',
  (SELECT aml.parametros_vigentes()).modo_observacion
  AND (SELECT origen = 'LISTA_BLOQUEADAS' AND tipo_reporte = 'INUSUAL' AND urgente AND nivel_riesgo = 'CRITICO' AND puntaje = 100
              AND fecha_limite_reporte <= clock_timestamp() + interval '24 hours' AND congelamiento_id IS NOT NULL
              AND clave_deduplicacion = 'R09:' || cliente_id
         FROM aml.alertas WHERE id = pg_temp.alerta('Lpb', 'R09_LISTA_BLOQUEADAS'))
  AND (SELECT origen = 'LISTA_BLOQUEADAS' AND estado = 'ACTIVO' AND congelado_por IS NULL
         FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Lpb'))
  AND (SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = pg_temp.cta('Lpb'))
  AND (SELECT array_agg(tipo ORDER BY id) FROM aml.notificaciones WHERE cliente_id = pg_temp.c('Lpb'))
      = ARRAY['ALERTA_CRITICA', 'CONGELAMIENTO']);

-- -----------------------------------------------------------------------------
-- 12. Monitoreo por lotes (como sc_aml), plazos, notificaciones y sellado
-- -----------------------------------------------------------------------------
-- Cambia la fecha del último abono de un cliente (el dueño desactiva la
-- inmutabilidad del ledger dentro de esta transacción que se revierte; la
-- cadena de hash no importa aquí).
CREATE FUNCTION pg_temp.fechar(p_cliente TEXT, p_desplazamiento INTERVAL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    ALTER TABLE ifpe.transacciones DISABLE TRIGGER trg_ifpe_tx_inmutable;
    UPDATE ifpe.transacciones SET creado_en = now() + p_desplazamiento
     WHERE id = (SELECT id FROM ifpe.transacciones WHERE cuenta_destino_id = pg_temp.cta(p_cliente) AND tipo = 'DEPOSITO'
                  ORDER BY secuencia DESC LIMIT 1);
    ALTER TABLE ifpe.transacciones ENABLE TRIGGER trg_ifpe_tx_inmutable;
END
$$;
-- Fin del despliegue gradual: el modo observación se apaga (cuatro ojos).
SELECT pg_temp.como_aml(format(
    $q$SELECT aml.decidir_propuesta(%L, (aml.proponer_cambio(%L, 'PARAMETROS', NULL, NULL, '{"modo_observacion": false}',
           'Fin del periodo de observación: calibración revisada', 'cum:o1:prop-13') -> 'propuesta' ->> 'id')::uuid,
           TRUE, 'De acuerdo con terminar la observación', 'cum:o2:prop-14')$q$,
    pg_temp.c('Oficial2'), pg_temp.c('Oficial1')));
SELECT pg_temp.exigir('Monitoreo: el modo observación quedó apagado', NOT (SELECT aml.parametros_vigentes()).modo_observacion);
SELECT pg_temp.cliente('Lento');
SELECT pg_temp.paso('Lento', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.fechar('Lento', interval '1 day');
SELECT pg_temp.paso('Lento', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.fechar('Lento', interval '2 days');
SELECT pg_temp.paso('Lento', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.fechar('Lento', interval '3 days');
SELECT pg_temp.paso('Lento', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.fechar('Lento', interval '3 days 10 minutes');
SELECT pg_temp.paso('Lento', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.fechar('Lento', interval '3 days 20 minutes');
-- invariants#5: el instante de quien llama solo vale para el dueño; sc_aml
-- barre con el reloj del servidor (los abonos fechados en el futuro no cuentan).
SELECT pg_temp.exigir('Lotes: sc_aml no adelanta el reloj del barrido (instante ignorado)',
  pg_temp.como_aml(format('SELECT to_jsonb(aml.barrer_cliente(%L, now() + interval %L))', pg_temp.c('Lento'), '4 days')) = '0'
  AND NOT EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('Lento') AND origen = 'LOTE'));
SELECT pg_temp.exigir('Lotes: R20 (5 abonos en banda en 3 días de la Ciudad de México) crea una alerta y congela',
  (SELECT aml.barrer_cliente(pg_temp.c('Lento'), now() + interval '4 days')) = 1);
SELECT pg_temp.exigir('Lotes: alerta R20 LOTE CRITICO 100 (R20 85 + M03 + M04) y congelamiento LOTE, sin retención (los abonos son pasado)',
  (SELECT origen = 'LOTE' AND nivel_riesgo = 'CRITICO' AND puntaje = 100 AND decision = 'REGISTRADA'
          AND detalles -> 'lote' -> 'evidencia' ->> 'variante' = 'A' AND jsonb_array_length(detalles -> 'transacciones') = 5
     FROM aml.alertas WHERE id = pg_temp.alerta('Lento', 'R20_ESTRUCTURACION_LENTA'))
  AND (SELECT origen = 'LOTE' FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Lento'))
  AND NOT EXISTS (SELECT 1 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Lento')));
SELECT pg_temp.exigir('Lotes: volver a barrer al cliente no crea nada',
  (SELECT aml.barrer_cliente(pg_temp.c('Lento'), now() + interval '4 days')) = 0);

-- Turno con ficha (robustness#2) y marcas acotadas (invariants#5).
SELECT pg_temp.debe_fallar('Monitoreo: un arrendamiento de más de 600 s', ARRAY[
  'SET LOCAL ROLE sc_aml', 'SELECT * FROM aml.monitoreo_tomar_turno(2000000000)'
], 'SC_AML_PARAMETRO_INVALIDO');
INSERT INTO r SELECT 'turno', pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t');
SELECT pg_temp.exigir('Monitoreo: el turno se toma una vez (marcas en las cabezas al migrar) y trae su ficha',
  (SELECT v - 'turno' = '{"ultima_secuencia_ifpe": 0, "ultima_secuencia_sofom": 0}' AND v ->> 'turno' IS NOT NULL
     FROM r WHERE k = 'turno'));
SELECT pg_temp.exigir('Monitoreo: con el turno tomado, otra instancia no lo obtiene',
  pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t') IS NULL);
SELECT pg_temp.debe_fallar('Monitoreo: sin la ficha vigente no se fija el rango', ARRAY[
  'SET LOCAL ROLE sc_aml', format('SELECT * FROM aml.monitoreo_rango(%L, 100000)', gen_random_uuid())
], 'SC_AML_TURNO_PERDIDO');
SELECT pg_temp.exigir('Monitoreo: rango hasta la cabeza y candidatos por cliente (con sus anclas)',
  pg_temp.como_aml(format('SELECT to_jsonb(t) FROM aml.monitoreo_rango(%L, 100000) t', (SELECT v ->> 'turno' FROM r WHERE k = 'turno')))
  = jsonb_build_object('hasta_ifpe', (SELECT ultima_secuencia FROM ifpe.ledger_cabeza),
                       'hasta_sofom', (SELECT ultima_secuencia FROM sofom.ledger_cabeza))
  AND pg_temp.como_aml(format('SELECT to_jsonb(array_agg(c.cliente_id)) FROM aml.monitoreo_candidatos(%L) c',
                              (SELECT v ->> 'turno' FROM r WHERE k = 'turno')))
      @> jsonb_build_array(pg_temp.c('Ana'), pg_temp.c('Lento'), pg_temp.c('Cob'))
  AND pg_temp.como_aml(format('SELECT to_jsonb(c.anclas) FROM aml.monitoreo_candidatos(%L) c WHERE c.cliente_id = %L',
                              (SELECT v ->> 'turno' FROM r WHERE k = 'turno'), pg_temp.c('Lento')))
      = (SELECT jsonb_agg(m.creado_en ORDER BY m.creado_en DESC)
           FROM (SELECT max(t.creado_en) AS creado_en FROM ifpe.transacciones t
                  WHERE t.cuenta_destino_id = pg_temp.cta('Lento') GROUP BY date_trunc('hour', t.creado_en)) m));
SELECT pg_temp.exigir('Monitoreo: una ficha ajena no avanza la marca',
  pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_avanzar_marca(%L))', gen_random_uuid())) = 'false'
  AND (SELECT ultima_secuencia_ifpe = 0 FROM aml.monitoreo_estado));
INSERT INTO r SELECT 'avanza1', pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_avanzar_marca(%L))',
                                                        (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
INSERT INTO r SELECT 'avanza2', pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_avanzar_marca(%L))',
                                                        (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
SELECT pg_temp.exigir('Monitoreo: la marca avanza solo hasta el rango registrado (las cabezas), una vez',
  (SELECT v FROM r WHERE k = 'avanza1') = 'true' AND (SELECT v FROM r WHERE k = 'avanza2') = 'false'
  AND (SELECT ultima_secuencia_ifpe = (SELECT ultima_secuencia FROM ifpe.ledger_cabeza)
              AND ultima_secuencia_sofom = (SELECT ultima_secuencia FROM sofom.ledger_cabeza)
         FROM aml.monitoreo_estado));
SELECT pg_temp.exigir('Monitoreo: una ficha ajena no libera el turno',
  pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_liberar_turno(%L, '{"inst": "otra"}'))$q$, gen_random_uuid())) = 'false'
  AND (SELECT en_curso_hasta > clock_timestamp() FROM aml.monitoreo_estado));
SELECT pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_liberar_turno(%L, '{"alertas_lote": 1}'))$q$,
                               (SELECT v ->> 'turno' FROM r WHERE k = 'turno')));
SELECT pg_temp.exigir('Monitoreo: marcas avanzadas (nunca hacia atrás) y turno liberado por su titular',
  (SELECT ultima_secuencia_ifpe = (SELECT ultima_secuencia FROM ifpe.ledger_cabeza) AND en_curso_hasta = '-infinity'
          AND turno IS NULL AND ultimo_ciclo_en IS NOT NULL AND ultimo_resultado = '{"alertas_lote": 1}'
     FROM aml.monitoreo_estado));
-- robustness#2: A se pasa de su arrendamiento; B lo retoma; A no libera ni
-- avanza por B y una tercera instancia no entra mientras B lo tiene.
INSERT INTO r SELECT 'turno_a', pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(60) t');
UPDATE aml.monitoreo_estado SET en_curso_hasta = clock_timestamp() - interval '1 second';
INSERT INTO r SELECT 'turno_b', pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t');
INSERT INTO r SELECT 'libera_a', pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_liberar_turno(%L, '{"inst": "A"}'))$q$,
                                                         (SELECT v ->> 'turno' FROM r WHERE k = 'turno_a')));
INSERT INTO r SELECT 'renueva_a', pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_renovar_turno(%L, 600))',
                                                          (SELECT v ->> 'turno' FROM r WHERE k = 'turno_a')));
INSERT INTO r SELECT 'turno_c', coalesce(pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t'), 'null');
INSERT INTO r SELECT 'renueva_b', pg_temp.como_aml(format('SELECT to_jsonb(aml.monitoreo_renovar_turno(%L, 600))',
                                                          (SELECT v ->> 'turno' FROM r WHERE k = 'turno_b')));
SELECT pg_temp.exigir('Monitoreo: el titular vencido (A) no libera el turno que retomó B ni renueva',
  (SELECT v ->> 'turno' FROM r WHERE k = 'turno_b') IS NOT NULL
  AND (SELECT v FROM r WHERE k = 'libera_a') = 'false' AND (SELECT v FROM r WHERE k = 'renueva_a') = 'false'
  AND (SELECT v FROM r WHERE k = 'turno_c') = 'null' AND (SELECT v FROM r WHERE k = 'renueva_b') = 'true'
  AND (SELECT turno::text = (SELECT v ->> 'turno' FROM r WHERE k = 'turno_b') AND ultimo_resultado = '{"alertas_lote": 1}'
         FROM aml.monitoreo_estado));
SELECT pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_liberar_turno(%L, '{"inst": "B"}'))$q$,
                               (SELECT v ->> 'turno' FROM r WHERE k = 'turno_b')));

SELECT pg_temp.exigir('Reevaluación: las ocho marcas DIFERIDA esperan',
  pg_temp.como_aml('SELECT to_jsonb(count(*)) FROM aml.marcadores_pendientes(100)') = '8');
SELECT pg_temp.exigir('Reevaluación: cada marca recibe su evaluación REEVALUADA',
  pg_temp.como_aml('SELECT to_jsonb(bool_and(aml.reevaluar(m))) FROM aml.marcadores_pendientes(100) m') = 'true');
SELECT pg_temp.exigir('Reevaluación: ocho REEVALUADA ligadas a su marca y ninguna pendiente',
  (SELECT count(*) = 8 FROM aml.evaluaciones e JOIN aml.evaluaciones o ON o.id = e.evaluacion_origen_id
    WHERE e.origen = 'REEVALUACION' AND e.resultado = 'REEVALUADA' AND e.transaccion_id = o.transaccion_id)
  AND pg_temp.como_aml('SELECT to_jsonb(count(*)) FROM aml.marcadores_pendientes(100)') = '0');
SELECT pg_temp.debe_fallar('Reevaluación: una marca se reevalúa una sola vez', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format('SELECT aml.reevaluar(%L)', (SELECT id FROM aml.evaluaciones WHERE origen = 'DIFERIDA' LIMIT 1))
], 'ux_aml_eval_origen');

SELECT pg_temp.exigir('Redes: R26 (un ordenante abona en banda a varios clientes) y R27 (varios envían a una CLABE)',
  (pg_temp.como_aml('SELECT to_jsonb(aml.barrer_redes(clock_timestamp()))'))::text::int > 0);
SELECT pg_temp.exigir('Redes: una alerta R26 por cliente de la red, sin congelamiento; volver a barrer no crea nada',
  (SELECT count(*) > 3 AND bool_and(origen = 'LOTE' AND congelamiento_id IS NULL AND detalles -> 'red' ->> 'clave' = '012180001234567899')
     FROM aml.alertas WHERE regla_codigo = 'R26_RED_ORDENANTE')
  AND EXISTS (SELECT 1 FROM aml.alertas WHERE regla_codigo = 'R26_RED_ORDENANTE' AND cliente_id = pg_temp.c('Borde1'))
  AND EXISTS (SELECT 1 FROM aml.alertas WHERE regla_codigo = 'R27_RED_BENEFICIARIO')
  AND pg_temp.como_aml('SELECT to_jsonb(aml.barrer_redes(clock_timestamp()))') = '0');

-- invariants#5: un reloj adelantado de sc_aml no consume avisos antes de tiempo.
SELECT pg_temp.como_aml($q$SELECT to_jsonb(aml.revisar_plazos(now() + interval '400 days'))$q$);
SELECT pg_temp.exigir('Plazos: sc_aml no adelanta el reloj (ningún plazo UIF vencido ni SLA antes de tiempo)',
  NOT EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo IN ('PLAZO_UIF_VENCIDO', 'SLA_CONGELAMIENTO')));
-- El dueño sí fija el instante (prueba de los plazos a 73 h).
SELECT pg_temp.exigir('Plazos: la primera revisión crea avisos (SLA de congelamiento y escalamiento de CRITICO)',
  (SELECT aml.revisar_plazos(now() + interval '73 hours')) > 0);
SELECT pg_temp.exigir('Plazos: la segunda revisión no repite ninguno',
  (SELECT aml.revisar_plazos(now() + interval '73 hours')) = 0
  AND EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo = 'SLA_CONGELAMIENTO'
                 AND congelamiento_id = (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Lento')))
  AND EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo = 'ESCALAMIENTO'
                 AND alerta_id = pg_temp.alerta('Lento', 'R20_ESTRUCTURACION_LENTA')));
SELECT pg_temp.exigir('Notificaciones: se entregan todas, una vez',
  (pg_temp.como_aml('SELECT to_jsonb(count(*)) FROM (SELECT aml.marcar_notificacion(n.id) FROM aml.tomar_notificaciones(100000) n) x'))
      ::text::int > 0);
SELECT pg_temp.exigir('Notificaciones: ninguna queda sin entregar',
  NOT EXISTS (SELECT 1 FROM aml.notificaciones WHERE entregada_en IS NULL)
  AND (aml.resumen() ->> 'notificaciones_sin_entregar')::int = 0);

-- Sellado por transacción (robustness#3): solo se sellan renglones de
-- transacciones terminadas (txid < xmin de la instantánea). Dos renglones
-- con el txid de una transacción antigua (como si los hubiera confirmado otra
-- sesión) se sellan; los de esta transacción, aún en curso, no.
INSERT INTO aml.bitacora (ocurrido_en, evento, objeto, actor_tipo, motivo, txid)
VALUES (now() - interval '1 hour', 'MIGRACION_0009', 'SISTEMA', 'MIGRACION', 'renglón antiguo 1', 3),
       (now() - interval '1 hour', 'MIGRACION_0009', 'SISTEMA', 'MIGRACION', 'renglón antiguo 2', 3);
SELECT pg_temp.exigir('Sellado: se sellan en un lote encadenado los renglones de transacciones ya terminadas',
  (pg_temp.como_aml('SELECT to_jsonb(aml.sellar_bitacora())'))::text::bigint
  = (SELECT count(*) FROM aml.bitacora WHERE txid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint));
SELECT pg_temp.exigir('Sellado: ningún renglón de una transacción en curso queda sellado (un COMMIT tardío no falsea el lote)',
  EXISTS (SELECT 1 FROM aml.bitacora WHERE txid = pg_current_xact_id()::text::bigint)
  AND NOT EXISTS (SELECT 1 FROM aml.bitacora b JOIN aml.sellos_bitacora s ON b.txid >= s.desde_txid AND b.txid < s.hasta_txid
                   WHERE b.txid = pg_current_xact_id()::text::bigint)
  AND (SELECT hasta_txid <= pg_current_xact_id()::text::bigint FROM aml.sellos_bitacora));
SELECT pg_temp.exigir('Sellado: sin transacciones nuevas terminadas no hay otro lote; la verificación es válida',
  pg_temp.como_aml('SELECT to_jsonb(aml.sellar_bitacora())') = '0'
  AND (SELECT valido AND sellos = 1 AND filas = (SELECT count(*) FROM aml.bitacora) AND primer_error IS NULL
         FROM aml.verificar_bitacora())
  AND (SELECT hash_anterior = nucleo.hash_genesis() AND desde_txid = 0 AND desde_id = 1 FROM aml.sellos_bitacora));
-- Verificación incremental (robustness#4): el ciclo registra el sello
-- verificado y la consola sigue desde ahí; la completa sigue disponible.
INSERT INTO r SELECT 'verifica1', pg_temp.como_aml('SELECT to_jsonb(aml.registrar_verificacion_bitacora())');
SELECT pg_temp.exigir('Verificación: el ciclo registra el último sello verificado',
  (SELECT v FROM r WHERE k = 'verifica1') = 'true'
  AND (SELECT count(*) = 1 AND bool_and(valido AND hasta_sello = (SELECT max(id) FROM aml.sellos_bitacora))
         FROM aml.verificaciones_bitacora));
SELECT pg_temp.exigir('Verificación: la consulta por omisión solo rehace lo posterior al último sello verificado',
  (SELECT valido AND desde_sello = 2 AND filas_verificadas = (SELECT count(*) FROM aml.bitacora
                                                               WHERE txid >= (SELECT max(hasta_txid) FROM aml.sellos_bitacora))
          AND filas_verificadas < filas
     FROM aml.verificar_bitacora())
  AND (SELECT valido AND desde_sello = 1 AND filas_verificadas = filas FROM aml.verificar_bitacora(1)));
SELECT pg_temp.debe_fallar('Verificación: inmutable', ARRAY['DELETE FROM aml.verificaciones_bitacora'], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_pasar('Sellado: sc_auditor_pld verifica la bitácora', ARRAY[
  'SET LOCAL ROLE sc_auditor_pld',
  $q$DO $d$ BEGIN IF NOT (SELECT valido FROM aml.verificar_bitacora(1)) THEN RAISE EXCEPTION 'inválida'; END IF; END $d$$q$,
  'RESET ROLE'
]);
SELECT pg_temp.debe_fallar('Sellado: sc_auditor (rutas del cliente) ya no llega a la bitácora', ARRAY[
  'SET LOCAL ROLE sc_auditor', 'SELECT * FROM aml.verificar_bitacora(1)'
], 'permission denied for schema aml');

-- -----------------------------------------------------------------------------
-- 15. Regresiones de la revisión de PLD (cada prueba falla sin su corrección)
-- -----------------------------------------------------------------------------
-- invariants#1: la evaluación describe su renglón del ledger (tipo, sentido,
-- canal, cliente, monto, clave) y cada rol evalúa solo sus canales.
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['VicH2', 'AtkH2', 'VicH2b']) n;
SELECT pg_temp.paso('VicH2', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('VicH2', 'DEPOSITO', 115000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.paso('AtkH2', 'DEPOSITO', 1000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('VicH2b', 'DEPOSITO', 160000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.debe_fallar('Coherencia: una ENTRADA forjada ligada a una RETENCION ajena (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 1, saldo_bloqueado = saldo_bloqueado + 1
             WHERE id = %L$q$, pg_temp.cta('AtkH2')),
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, clave_idempotencia)
            VALUES ('22222222-2222-2222-2222-222222222222', 'RETENCION', %L, %L, 1, 'op:x:forja')$q$,
         pg_temp.cta('AtkH2'), pg_temp.cta('AtkH2')),
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'ENTRADA', 'TRANSFERENCIA_RECIBIDA', 120000,
                                           '22222222-2222-2222-2222-222222222222', 'forja', '{}')$q$, pg_temp.c('VicH2'))
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: una ENTRADA ligada a un RETIRO (la perspectiva contraria)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'SALIDA', 'SPEI_ENVIADO', 100, '7e000000-0000-0000-0000-0000000000a1',
                                           'cli:perspectiva-1', '{"cuenta": "012180001234567899"}')$q$, pg_temp.c('AtkH2')),
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'ENTRADA', 'TRANSFERENCIA_RECIBIDA', 100, '7e000000-0000-0000-0000-0000000000a1',
                                           'cli:perspectiva-1', '{}')$q$, pg_temp.c('AtkH2')),
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('AtkH2')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('7e000000-0000-0000-0000-0000000000a1', 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100,
                    'cli:perspectiva-1', '012180001234567899')$q$, pg_temp.cta('AtkH2')),
  format($q$INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud,
                 ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe, beneficiario_nombre, monto, concepto,
                 referencia_numerica, tx_retiro_id)
            VALUES (%L, %L, 'cli:perspectiva-1', 'SCPERSPECTIVA1', current_date, 'ATK', %L, '012', '012180001234567899',
                    'BENEFICIARIO', 100, 'PAGO', 1, '7e000000-0000-0000-0000-0000000000a1')$q$,
         pg_temp.c('AtkH2'), pg_temp.cta('AtkH2'), (SELECT clabe FROM ifpe.cuentas WHERE id = pg_temp.cta('AtkH2')))
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Coherencia: la clave de la evaluación no es la del renglón', ARRAY[
  format($q$SELECT ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 1000, '7e000000-0000-0000-0000-0000000000a2',
                                    'spei:40012:20261001:OTRACLAVE', '{}')$q$, pg_temp.c('AtkH2')),
  pg_temp.abono_directo('7e000000-0000-0000-0000-0000000000a2', pg_temp.cta('AtkH2'), 1000, 'CLAVE1')
], 'SC_AML_EVALUACION_INCOHERENTE');
SELECT pg_temp.debe_fallar('Envolturas: sc_puente no evalúa (ni bloquea) un SPEI enviado sin renglón', ARRAY[
  'SET LOCAL ROLE sc_puente',
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'SALIDA', 'SPEI_ENVIADO', 9000000, gen_random_uuid(), 'nada', '{}')$q$,
         pg_temp.c('VicH2b'))
], 'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.debe_fallar('Envolturas: sc_spei no evalúa salidas', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'SALIDA', 'TRANSFERENCIA_ENVIADA', 100, gen_random_uuid(), 'x', '{}')$q$,
         pg_temp.c('VicH2b'))
], 'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.debe_fallar('Envolturas: sc_ifpe no evalúa abonos SPEI', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$SELECT * FROM ifpe.aml_evaluar(%L, 'ENTRADA', 'SPEI_WEBHOOK', 100, gen_random_uuid(), 'x', '{}')$q$,
         pg_temp.c('VicH2b'))
], 'SC_AML_PARAMETRO_INVALIDO');
SELECT pg_temp.exigir('Coherencia: ninguna evaluación forjada congeló a las víctimas',
  NOT aml.cliente_congelado(pg_temp.c('VicH2')) AND NOT aml.cliente_congelado(pg_temp.c('VicH2b'))
  AND NOT EXISTS (SELECT 1 FROM aml.evaluaciones WHERE clave_operacion IN ('forja', 'nada')));

-- invariants#2: una corrección se reconoce por su registro, no por su clave.
SELECT pg_temp.debe_fallar('Corrección: sc_ifpe no arma una orden con la clave spei-correccion: (cliente congelado)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('11111111-1111-1111-1111-111111111111', 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100,
                    'spei-correccion:fuga', '002010077777777771')$q$, pg_temp.cta('Bx')),
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Bx')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud,
                 ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe, beneficiario_nombre, monto, concepto,
                 referencia_numerica, tx_retiro_id)
            SELECT c.cliente_id, c.id, 'spei-correccion:fuga', 'FUGA0001', current_date, 'BX', c.clabe, '002',
                   '002010077777777771', 'TERCERO', 100, 'PAGO', 1, '11111111-1111-1111-1111-111111111111'
              FROM ifpe.cuentas c WHERE c.id = %L$q$, pg_temp.cta('Bx'))
], 'SC_AML_CLAVE_RESERVADA');
SELECT pg_temp.debe_fallar('Corrección: una orden SPEI nunca usa una clave reservada (ret:)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$INSERT INTO ifpe.spei_outbound (cliente_id, cuenta_id, clave_idempotencia, clave_rastreo, fecha_solicitud,
                 ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe, beneficiario_nombre, monto, concepto,
                 referencia_numerica, tx_retiro_id)
            SELECT c.cliente_id, c.id, 'ret:' || gen_random_uuid(), 'RESERVADA01', current_date, 'MUT', c.clabe, '002',
                   '002010077777777771', 'TERCERO', 100, 'PAGO', 1, gen_random_uuid()
              FROM ifpe.cuentas c WHERE c.id = %L$q$, pg_temp.cta('Mut'))
], 'SC_AML_CLAVE_RESERVADA');
ALTER TABLE ifpe.transacciones DISABLE TRIGGER trg_ifpe_tx_spei_registrado;
SELECT pg_temp.debe_fallar('Corrección: sin su registro, ni el dueño debita a un congelado con la clave spei-correccion:', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Bx')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'spei-correccion:' || gen_random_uuid(),
                    '002010077777777771')$q$, pg_temp.cta('Bx'))
], 'SC_OPERACION_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('Corrección: sin su registro, la clave spei-correccion: está reservada', ARRAY[
  format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - 100 WHERE id = %L$q$, pg_temp.cta('Borde1')),
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo - 100 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  format($q$INSERT INTO ifpe.transacciones (tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia, referencia_externa)
            VALUES ('RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', 100, 'spei-correccion:' || gen_random_uuid(),
                    '002010077777777771')$q$, pg_temp.cta('Borde1'))
], 'SC_AML_CLAVE_RESERVADA');
ALTER TABLE ifpe.transacciones ENABLE TRIGGER trg_ifpe_tx_spei_registrado;

-- invariants#3: la orden de un congelado que el proveedor seguro no tiene
-- espera aunque ya se haya reclamado (NoRecibida) o se congele tras el reclamo.
SELECT pg_temp.cliente('Desp');
SELECT pg_temp.paso('Desp', 'DEPOSITO', 50000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Desp', 'RETIRO', 40000, '002010077777777771', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.debe_pasar('Despacho: primer reclamo antes del congelamiento (intentos 0 -> 1), la llamada no llega', ARRAY[
  'SET LOCAL ROLE sc_spei',
  format($q$UPDATE ifpe.spei_outbound SET intentos_envio = intentos_envio + 1, proximo_intento_en = now() - interval '1 minute'
             WHERE cliente_id = %L AND estado = 'PENDIENTE'$q$, pg_temp.c('Desp')),
  'RESET ROLE'
]);
SELECT pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Información de autoridad sobre el cliente; revisión pendiente', NULL, 'cum:o1:desp-1')$q$,
    pg_temp.c('Oficial1'), pg_temp.c('Desp')));
CREATE TEMP TABLE afectadas (k TEXT PRIMARY KEY, n BIGINT);
CREATE FUNCTION pg_temp.afectar(p_k TEXT, p_sentencia TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    n BIGINT;
BEGIN
    SET LOCAL ROLE sc_spei;
    EXECUTE p_sentencia;
    GET DIAGNOSTICS n = ROW_COUNT;
    RESET ROLE;
    INSERT INTO afectadas VALUES (p_k, n);
END
$$;
SELECT pg_temp.afectar('reclamo', format(
    $q$UPDATE ifpe.spei_outbound SET intentos_envio = intentos_envio + 1 WHERE cliente_id = %L AND estado = 'PENDIENTE'$q$,
    pg_temp.c('Desp')));
SELECT pg_temp.afectar('registro', format(
    $q$UPDATE ifpe.spei_outbound
          SET registro_intentado_en = greatest(coalesce(registro_intentado_en, now()), now()),
              registro_incierto_desde = coalesce(registro_incierto_desde, now())
        WHERE cliente_id = %L AND estado = 'PENDIENTE'$q$, pg_temp.c('Desp')));
SELECT pg_temp.exigir('Despacho: ya reclamada una vez, ni un segundo reclamo ni el primer registro tocan la orden del congelado',
  (SELECT n FROM afectadas WHERE k = 'reclamo') = 0 AND (SELECT n FROM afectadas WHERE k = 'registro') = 0
  AND (SELECT intentos_envio = 1 AND registro_incierto_desde IS NULL FROM ifpe.spei_outbound WHERE cliente_id = pg_temp.c('Desp')));

-- invariants#4: solicitudes y propuestas nacen PENDIENTE, de un oficial (el actor).
SELECT pg_temp.debe_fallar('Cuatro ojos: una solicitud insertada ya APROBADA', ARRAY[
  format($q$INSERT INTO aml.solicitudes_levantamiento (congelamiento_id, tipo, justificacion, solicitada_por, estado,
                                                      decidida_por, decidida_en, comentario)
            VALUES (%L, 'LEVANTAR_Y_LIBERAR', 'Justificación suficientemente larga para la prueba', %L, 'APROBADA', %L,
                    clock_timestamp(), 'aprobada al insertar')$q$,
         (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Bx') AND estado = 'ACTIVO'),
         pg_temp.c('Oficial1'), pg_temp.c('Oficial2'))
], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Cuatro ojos: una propuesta insertada ya APROBADA', ARRAY[
  format($q$INSERT INTO aml.propuestas_cambio (tipo, cambios, justificacion, propuesta_por, estado, decidida_por, decidida_en,
                                              comentario)
            VALUES ('PARAMETROS', '{"modo_observacion": true}', 'Justificación suficientemente larga para la prueba', %L,
                    'APROBADA', %L, clock_timestamp(), 'aprobada al insertar')$q$, pg_temp.c('Oficial1'), pg_temp.c('Oficial2'))
], 'SC_AML_REGISTRO_INMUTABLE');
SELECT pg_temp.debe_fallar('Cuatro ojos: una solicitud PENDIENTE fuera de las funciones de los oficiales', ARRAY[
  'SELECT aml.fijar_actor(NULL)',
  format($q$INSERT INTO aml.solicitudes_levantamiento (congelamiento_id, tipo, justificacion, solicitada_por)
            VALUES (%L, 'LEVANTAR_Y_LIBERAR', 'Justificación suficientemente larga para la prueba', %L)$q$,
         (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Bx') AND estado = 'ACTIVO'), pg_temp.c('Oficial1'))
], 'SC_AML_NO_AUTORIZADO');
INSERT INTO r SELECT 'sol_bx', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LEVANTAR_Y_LIBERAR', 'Revisión del expediente sin hallazgos adicionales',
                                          'cum:o1:sol-bx')$q$,
    pg_temp.c('Oficial1'), (SELECT id FROM aml.congelamientos WHERE cliente_id = pg_temp.c('Bx') AND estado = 'ACTIVO')));
SELECT pg_temp.debe_fallar('Cuatro ojos: el dueño no aprueba una solicitud con DML (sin el actor de decidir_levantamiento)', ARRAY[
  'SELECT aml.fijar_actor(NULL)',
  format($q$UPDATE aml.solicitudes_levantamiento SET estado = 'APROBADA', decidida_por = %L, decidida_en = clock_timestamp(),
                   comentario = 'aprobada por DML' WHERE id = %L$q$,
         pg_temp.c('Oficial2'), (SELECT (v -> 'solicitud' ->> 'id')::uuid FROM r WHERE k = 'sol_bx'))
], 'SC_AML_NO_AUTORIZADO');

-- detection#8: una propuesta reactiva una regla desactivada.
INSERT INTO r SELECT 'apaga_r07', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_propuesta(%L, (aml.proponer_cambio(%L, 'REGLA', 'R07_VOLUMEN_DIARIO', 'BAJO', '{"activa": false}',
           'Pausa temporal del volumen diario para clientes de riesgo bajo', 'cum:o1:r07-off') -> 'propuesta' ->> 'id')::uuid,
           TRUE, 'De acuerdo con la pausa', 'cum:o2:r07-off')$q$,
    pg_temp.c('Oficial2'), pg_temp.c('Oficial1')));
SELECT pg_temp.exigir('Reglas: la pausa deja R07 BAJO sin versión activa', aml.regla('R07_VOLUMEN_DIARIO', 'BAJO') IS NULL);
INSERT INTO r SELECT 'prende_r07', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_propuesta(%L, (aml.proponer_cambio(%L, 'REGLA', 'R07_VOLUMEN_DIARIO', 'BAJO', '{"activa": true}',
           'Fin de la pausa: se reactiva el volumen diario para riesgo bajo', 'cum:o1:r07-on') -> 'propuesta' ->> 'id')::uuid,
           TRUE, 'De acuerdo con reactivar', 'cum:o2:r07-on')$q$,
    pg_temp.c('Oficial2'), pg_temp.c('Oficial1')));
SELECT pg_temp.exigir('Reglas: una propuesta reactiva la regla (versión 3 activa sobre la última versión)',
  (SELECT version = 3 AND activa AND desactivada_en IS NULL AND volumen_max = 1000000 FROM aml.regla('R07_VOLUMEN_DIARIO', 'BAJO'))
  AND (SELECT array_agg(version || ':' || activa ORDER BY version) FROM aml.reglas_riesgo
        WHERE codigo = 'R07_VOLUMEN_DIARIO' AND nivel_cliente = 'BAJO') = ARRAY['1:false', '2:false', '3:true']);
SELECT pg_temp.debe_fallar('Reglas: la regla heredada no se reactiva', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.proponer_cambio(%L, 'REGLA', 'R00_LEGADO', 'TODOS', '{"activa": true}',
                                       'Justificación suficientemente larga para la prueba', 'cum:o1:r00')$q$, pg_temp.c('Oficial1'))
], 'SC_AML_CAMBIO_INVALIDO');

-- detection#9: la marca de falso positivo es por sentido: aclarar una R05
-- de ENTRADA no borra las salidas en banda que nadie revisó.
-- (BAJO: banda [120,000, 150,000) y frecuencia 3; R05 MEDIO ya va en la versión 2.)
SELECT pg_temp.cliente('Dir', 'BAJO');
SELECT pg_temp.paso('Dir', 'DEPOSITO', 500000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Dir', 'RETIRO', 125000, '012180001234567899', 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Dir', 'RETIRO', 125000, '002010077777777771', 'PERMITIR', 0, 'BAJO');
INSERT INTO aml.alertas (cliente_id, entidad, sentido, regla_id, regla_codigo, tipo_reporte, origen, decision, nivel_riesgo,
                         puntaje, estado, detalles, clave_deduplicacion, fecha_limite_reporte, dictamen, resuelta_por,
                         resuelta_en)
SELECT pg_temp.c('Dir'), 'IFPE', 'ENTRADA', r.id, r.codigo, 'INUSUAL', 'EN_LINEA', 'REGISTRADA', 'CRITICO', 100,
       'FALSO_POSITIVO', '{}', 'R05_ESTRUCTURACION:' || pg_temp.c('Dir') || ':ENTRADA:revisada', now() + interval '60 days',
       'Abonos de nómina documentados; sin indicios de estructuración', pg_temp.c('Oficial1'), clock_timestamp()
  FROM aml.regla('R05_ESTRUCTURACION', 'BAJO') r;
SELECT pg_temp.paso('Dir', 'RETIRO', 125000, '014180655000000002', 'BLOQUEAR', 100, 'CRITICO');
SELECT pg_temp.exigir('Marca por sentido: la tercera salida en banda dispara R05 de SALIDA pese al falso positivo de ENTRADA',
  EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('Dir') AND regla_codigo = 'R05_ESTRUCTURACION'
             AND sentido = 'SALIDA' AND decision = 'BLOQUEADA'));

-- detection#10: R03 (y R04) se agrupan por cliente, sentido y día; un falso
-- positivo los suprime el resto del día.
SELECT pg_temp.cliente('Alt10', 'ALTO');
SELECT pg_temp.paso('Alt10', 'DEPOSITO', 60000, NULL, 'PERMITIR', 55, 'MEDIO');
SELECT pg_temp.paso('Alt10', 'DEPOSITO', 60000, NULL, 'PERMITIR', 55, 'MEDIO');
SELECT pg_temp.exigir('R03: dos abonos del día en una sola alerta (dos ocurrencias)',
  (SELECT array_agg(regla_codigo || ' ' || ocurrencias) FROM aml.alertas WHERE cliente_id = pg_temp.c('Alt10'))
  = ARRAY['R03_CLIENTE_RIESGO_ALTO 2']);
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Alt10', 'R03_CLIENTE_RIESGO_ALTO', 'TOMAR', NULL, 'cum:o2:alt10-1'));
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Alt10', 'R03_CLIENTE_RIESGO_ALTO', 'FALSO_POSITIVO',
                                         'Cobros de honorarios habituales del cliente, documentados', 'cum:o2:alt10-2'));
-- R03 suprimido el resto del día; R02 sí dispara (180,000 bajo el umbral).
SELECT pg_temp.paso('Alt10', 'DEPOSITO', 60000, NULL, 'PERMITIR', 70, 'ALTO');
SELECT pg_temp.exigir('R03: tras el falso positivo, otro abono del mismo día no abre otra alerta R03',
  (SELECT count(*) = 1 AND bool_and(estado = 'FALSO_POSITIVO') FROM aml.alertas
    WHERE cliente_id = pg_temp.c('Alt10') AND regla_codigo = 'R03_CLIENTE_RIESGO_ALTO'));

-- detection#4: ninguna propuesta de falso positivo se aprueba sobre
-- evidencia que llegó después de proponerla.
-- authz#7: una liberación de retenciones de un congelamiento viejo no
-- resuelve (ni retira) las propuestas del congelamiento vigente.
SELECT pg_temp.oficial('Oficial3');
SELECT pg_temp.cliente('Zeta');
INSERT INTO r SELECT 'f1', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Información de autoridad sobre el cliente; revisión pendiente', NULL, 'cum:o1:zeta-f1')$q$,
    pg_temp.c('Oficial1'), pg_temp.c('Zeta')));
SELECT pg_temp.paso('Zeta', 'DEPOSITO', 100, NULL, 'RETENER', 0, 'BAJO');
SELECT pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Zeta', 'R30_CONGELAMIENTO_MANUAL', 'TOMAR', NULL, 'cum:o1:zeta-t1'));
INSERT INTO r SELECT 'zeta_r0', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Zeta', 'R30_CONGELAMIENTO_MANUAL', 'FALSO_POSITIVO',
    'Instrucción de la autoridad aclarada; sin indicios en la cuenta', 'cum:o1:zeta-fp1', FALSE, FALSE,
    'LEVANTAR_CONSERVANDO_RETENCIONES'));
SELECT pg_temp.como_aml(format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Aprobado tras revisar', 'cum:o2:zeta-d0')$q$,
                               pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'zeta_r0')));
INSERT INTO r SELECT 'f2', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Segunda instrucción de la autoridad sobre el cliente', NULL, 'cum:o2:zeta-f2')$q$,
    pg_temp.c('Oficial2'), pg_temp.c('Zeta')));
SELECT pg_temp.como_aml(format($q$SELECT aml.resolver_alerta(%L, %L, 'TOMAR', NULL, NULL, FALSE, FALSE, NULL, 'cum:o1:zeta-t2')$q$,
                               pg_temp.c('Oficial1'), (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2')));
INSERT INTO r SELECT 'zeta_r2', pg_temp.como_aml(format(
    $q$SELECT aml.resolver_alerta(%L, %L, 'FALSO_POSITIVO', 'Segunda instrucción también aclarada por la autoridad',
                                  NULL, FALSE, FALSE, NULL, 'cum:o1:zeta-fp2')$q$,
    pg_temp.c('Oficial1'), (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2')));
SELECT pg_temp.exigir('Propuesta: queda ligada a la solicitud del congelamiento vigente y fechada',
  (SELECT solicitud_propuesta_id = (SELECT (v -> 'solicitud' ->> 'id')::uuid FROM r WHERE k = 'zeta_r2')
          AND propuesta_en IS NOT NULL
     FROM aml.alertas WHERE id = (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2')));
SELECT pg_temp.debe_fallar('Propuesta: no se aprueba si la alerta recibió evidencia después de proponerla', ARRAY[
  format($q$UPDATE aml.alertas SET ultima_ocurrencia_en = clock_timestamp() + interval '1 second' WHERE id = %L$q$,
         (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2')),
  'SET LOCAL ROLE sc_aml',
  format($q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Aprobado sin ver lo nuevo', 'cum:o3:zeta-x')$q$,
         pg_temp.c('Oficial3'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'zeta_r2'))
], 'SC_AML_ALERTAS_ABIERTAS');
INSERT INTO r SELECT 'zeta_r1', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LIBERAR_RETENCIONES', 'Origen del abono retenido documentado por el cliente',
                                          'cum:o2:zeta-r1')$q$,
    pg_temp.c('Oficial2'), (SELECT (v -> 'congelamiento' ->> 'id')::uuid FROM r WHERE k = 'f1')));
SELECT pg_temp.como_aml(format($q$SELECT aml.decidir_levantamiento(%L, %L, FALSE, 'Falta el comprobante del abono', 'cum:o3:zeta-d1')$q$,
                               pg_temp.c('Oficial3'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'zeta_r1')));
SELECT pg_temp.exigir('authz#7: rechazar la liberación del congelamiento viejo no retira la propuesta del vigente',
  (SELECT resolucion_propuesta = 'FALSO_POSITIVO' FROM aml.alertas WHERE id = (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2')));
INSERT INTO r SELECT 'zeta_r1b', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LIBERAR_RETENCIONES', 'Comprobante del abono retenido entregado por el cliente',
                                          'cum:o2:zeta-r1b')$q$,
    pg_temp.c('Oficial2'), (SELECT (v -> 'congelamiento' ->> 'id')::uuid FROM r WHERE k = 'f1')));
INSERT INTO r SELECT 'zeta_d1b', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Liberación de retenciones conservadas', 'cum:o3:zeta-d1b')$q$,
    pg_temp.c('Oficial3'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'zeta_r1b')));
SELECT pg_temp.exigir('authz#7: aprobar la liberación del congelamiento viejo no resuelve la propuesta del vigente',
  (SELECT jsonb_array_length(v -> 'alertas_resueltas') = 0 AND jsonb_array_length(v -> 'liberaciones') = 1
     FROM r WHERE k = 'zeta_d1b')
  AND (SELECT estado = 'EN_REVISION' AND resolucion_propuesta = 'FALSO_POSITIVO' AND aprobada_por IS NULL
         FROM aml.alertas WHERE id = (SELECT (v -> 'alerta' ->> 'id')::uuid FROM r WHERE k = 'f2'))
  AND (SELECT estado = 'PENDIENTE' FROM aml.solicitudes_levantamiento
        WHERE id = (SELECT (v -> 'solicitud' ->> 'id')::uuid FROM r WHERE k = 'zeta_r2'))
  AND aml.cliente_congelado(pg_temp.c('Zeta')));

-- robustness#1: R25 suma cada tramo una vez (sin el producto cruzado) y un
-- cliente que falla queda en cuarentena al tercer ciclo, con aviso.
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['CircX', 'CircY']) n;
SELECT pg_temp.paso(n, 'DEPOSITO', 100000, NULL, 'PERMITIR', 0, 'BAJO') FROM unnest(ARRAY['CircX', 'CircY']) n;
SELECT pg_temp.transferencia(pg_temp.cta(o), pg_temp.cta(d), 20000)
  FROM (VALUES ('CircX', 'CircY'), ('CircY', 'CircX'), ('CircX', 'CircY'), ('CircY', 'CircX'), ('CircX', 'CircY'),
               ('CircY', 'CircX')) v (o, d);
INSERT INTO r SELECT 'circ', to_jsonb(aml.barrer_cliente(pg_temp.c('CircX'), clock_timestamp()));
SELECT pg_temp.exigir('R25: seis tramos de 20,000 suman 120,000 (no 360,000)',
  (SELECT v::text::int FROM r WHERE k = 'circ') = 1
  AND (SELECT monto = 120000 AND jsonb_array_length(detalles -> 'transacciones') = 6 FROM aml.alertas
        WHERE cliente_id = pg_temp.c('CircX') AND regla_codigo = 'R25_CIRCULAR'));
INSERT INTO r SELECT 'turno_f', pg_temp.como_aml('SELECT to_jsonb(t) FROM aml.monitoreo_tomar_turno(600) t');
INSERT INTO r SELECT 'fallo1', pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_registrar_fallo(%L, %L, 'numeric field overflow'))$q$,
                                                       (SELECT v ->> 'turno' FROM r WHERE k = 'turno_f'), pg_temp.c('CircY')));
INSERT INTO r SELECT 'fallo2', pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_registrar_fallo(%L, %L, 'numeric field overflow'))$q$,
                                                       (SELECT v ->> 'turno' FROM r WHERE k = 'turno_f'), pg_temp.c('CircY')));
INSERT INTO r SELECT 'fallo3', pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_registrar_fallo(%L, %L, 'numeric field overflow'))$q$,
                                                       (SELECT v ->> 'turno' FROM r WHERE k = 'turno_f'), pg_temp.c('CircY')));
SELECT pg_temp.exigir('Cuarentena: al tercer fallo el cliente queda en cuarentena, con aviso COBERTURA y bitácora',
  (SELECT v FROM r WHERE k = 'fallo1') = 'false' AND (SELECT v FROM r WHERE k = 'fallo2') = 'false'
  AND (SELECT v FROM r WHERE k = 'fallo3') = 'true'
  AND pg_temp.como_aml('SELECT to_jsonb(array_agg(c)) FROM aml.monitoreo_cuarentena() c') = jsonb_build_array(pg_temp.c('CircY'))
  AND EXISTS (SELECT 1 FROM aml.notificaciones WHERE tipo = 'COBERTURA' AND cliente_id = pg_temp.c('CircY'))
  AND EXISTS (SELECT 1 FROM aml.bitacora WHERE evento = 'EVALUACION_FALLIDA' AND cliente_id = pg_temp.c('CircY')
                 AND estado_nuevo = 'CUARENTENA'));
SELECT pg_temp.como_aml(format('SELECT to_jsonb(aml.barrer_cliente(%L, NULL))', pg_temp.c('CircY')));
SELECT pg_temp.exigir('Cuarentena: un barrido exitoso saca al cliente de la cuarentena',
  NOT EXISTS (SELECT 1 FROM aml.monitoreo_fallos WHERE cliente_id = pg_temp.c('CircY')));
SELECT pg_temp.como_aml(format($q$SELECT to_jsonb(aml.monitoreo_liberar_turno(%L, '{}'))$q$,
                               (SELECT v ->> 'turno' FROM r WHERE k = 'turno_f')));

-- detection#1, #2, #6, #7 en la tabla de calificación, con cuentas antiguas
-- (más de 30 días: sin M04).
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['PasoViejo', 'Evasion', 'Nomina']) n;
SELECT pg_temp.cliente('PasoBajo', 'BAJO');
SELECT pg_temp.cliente('PepViejo', 'ALTO');
UPDATE kyc.clientes SET es_pep = TRUE WHERE nombre = 'PepViejo';
UPDATE ifpe.cuentas SET creado_en = now() - interval '400 days'
 WHERE cliente_id IN (SELECT id FROM kyc.clientes WHERE nombre IN ('PasoViejo', 'PasoBajo', 'Evasion', 'Nomina', 'PepViejo'));
-- Paso rápido de una cuenta antigua: MEDIO R11 85 + M03 5; BAJO R11 85 sola.
SELECT pg_temp.paso('PasoViejo', 'DEPOSITO', 200000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('PasoViejo', 'RETIRO', 199000, '012180001234567899', 'BLOQUEAR', 90, 'CRITICO');
SELECT pg_temp.paso('PasoBajo', 'DEPOSITO', 240000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('PasoBajo', 'RETIRO', 239000, '012180001234567899', 'BLOQUEAR', 85, 'CRITICO');
-- Evasión de la banda de R05 (detection#2): dos abonos en banda y luego
-- abonos un peso debajo de la banda MEDIO; R02 vuelve a disparar y R12
-- (frecuencia 5, suma >= 600,000) congela y retiene el patrón.
SELECT pg_temp.paso('Evasion', 'DEPOSITO', 145000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Evasion', 'DEPOSITO', 145000, NULL, 'PERMITIR', 55, 'MEDIO');
SELECT pg_temp.paso('Evasion', 'DEPOSITO', 112499, NULL, 'PERMITIR', 55, 'MEDIO');
SELECT pg_temp.paso('Evasion', 'DEPOSITO', 112499, NULL, 'PERMITIR', 80, 'ALTO');
SELECT pg_temp.paso('Evasion', 'DEPOSITO', 112499, NULL, 'RETENER', 100, 'CRITICO');
SELECT pg_temp.exigir('Evasión: R12 congela y retiene los cinco abonos del patrón (627,497)',
  aml.cliente_congelado(pg_temp.c('Evasion'))
  AND (SELECT sum(monto) = 627497 FROM aml.retenciones WHERE cliente_id = pg_temp.c('Evasion'))
  AND EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('Evasion') AND regla_codigo = 'R12_ESTRUCTURACION_FRECUENTE'
                 AND nivel_riesgo = 'CRITICO' AND decision = 'RETENIDA'));
-- Nómina (detection#6): 300,000 de fondeo y 20 pagos de 15,000 a CLABE
-- distintas: alertas de volumen y frecuencia, nunca un bloqueo.
SELECT pg_temp.paso('Nomina', 'DEPOSITO', 300000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT count(*) FROM generate_series(1, 20) g, LATERAL pg_temp.retiro_spei(pg_temp.cta('Nomina'), 15000, pg_temp.clabe(7000 + g)) d
 WHERE d.decision = 'PERMITIR';
SELECT pg_temp.exigir('Nómina: los 20 pagos salen, sin R11 ni congelamiento (a lo más MEDIO por volumen y frecuencia)',
  (SELECT count(*) = 20 FROM ifpe.transacciones WHERE cuenta_origen_id = pg_temp.cta('Nomina') AND tipo = 'RETIRO')
  AND NOT aml.cliente_congelado(pg_temp.c('Nomina'))
  AND NOT EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('Nomina') AND regla_codigo = 'R11_PASO_RAPIDO')
  AND (SELECT max(nivel_riesgo) <= 'MEDIO' FROM aml.alertas WHERE cliente_id = pg_temp.c('Nomina')));
-- ALTO/PEP (detection#7): dos abonos de 95,000 (salario y aguinaldo).
SELECT pg_temp.paso('PepViejo', 'DEPOSITO', 95000, NULL, 'PERMITIR', 60, 'ALTO');
SELECT pg_temp.paso('PepViejo', 'DEPOSITO', 95000, NULL, 'PERMITIR', 100, 'CRITICO');
SELECT pg_temp.exigir('ALTO/PEP: dos abonos de 95,000 alertan sin congelar ni retener',
  NOT aml.cliente_congelado(pg_temp.c('PepViejo'))
  AND NOT EXISTS (SELECT 1 FROM aml.retenciones WHERE cliente_id = pg_temp.c('PepViejo'))
  AND NOT EXISTS (SELECT 1 FROM aml.alertas WHERE cliente_id = pg_temp.c('PepViejo') AND regla_codigo = 'R05_ESTRUCTURACION'));

-- -----------------------------------------------------------------------------
-- 16. Regresiones de la revisión de PLD, parte 2: autorización, sin aviso y
--     marca de cambio de la consola (cada prueba falla sin su corrección)
-- -----------------------------------------------------------------------------
-- Toda la suite corre en una transacción: now() no avanza. Para ver si un
-- trigger movió actualizado_en, se fecha antes al pasado con los triggers de
-- 0001 desactivados (como dueño).
CREATE FUNCTION pg_temp.fechar_actualizado(p_tabla TEXT, p_trigger TEXT, p_id UUID) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    SET CONSTRAINTS ALL IMMEDIATE; -- ALTER TABLE no admite eventos diferidos pendientes
    SET CONSTRAINTS ALL DEFERRED;
    EXECUTE format('ALTER TABLE %s DISABLE TRIGGER %I', p_tabla, p_trigger);
    IF p_tabla = 'kyc.clientes' THEN
        ALTER TABLE kyc.clientes DISABLE TRIGGER trg_clientes_zz_aml_riesgo;
    END IF;
    EXECUTE format($q$UPDATE %s SET actualizado_en = '2026-01-01 00:00:00+00' WHERE id = %L$q$, p_tabla, p_id);
    IF p_tabla = 'kyc.clientes' THEN
        ALTER TABLE kyc.clientes ENABLE TRIGGER trg_clientes_zz_aml_riesgo;
    END IF;
    EXECUTE format('ALTER TABLE %s ENABLE TRIGGER %I', p_tabla, p_trigger);
END
$$;
-- El dictamen KYC del operador (backend/src/kyc/dictamen.rs) sobre el nivel.
CREATE FUNCTION pg_temp.dictamen_nivel(p_cliente TEXT, p_nivel TEXT) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc_verificador',
                 $q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
                 format($q$UPDATE kyc.clientes SET nivel_riesgo_pld = coalesce(%L, nivel_riesgo_pld),
                                  riesgo_evaluado_en = now(), nivel_cuenta = nivel_cuenta WHERE id = %L$q$,
                        p_nivel, pg_temp.c(p_cliente)),
                 'RESET ROLE']
$$;

-- authz#2: congelar y levantar no mueven ifpe.cuentas.actualizado_en (lo sirven
-- /ifpe/cuenta y /tablero sin ningún movimiento del ledger que lo explique).
SELECT pg_temp.cliente('Phi');
SELECT pg_temp.fechar_actualizado('ifpe.cuentas', 'trg_ifpe_cuentas_actualizado_en', pg_temp.cta('Phi'));
INSERT INTO r SELECT 'phi-congelar', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Instrucción de autoridad recibida por oficio para el cliente Phi.', NULL,
                                  'cum:o1:phi-congelar')$q$, pg_temp.c('Oficial1'), pg_temp.c('Phi')));
SELECT pg_temp.exigir('authz#2: el congelamiento no mueve actualizado_en de la cuenta',
  (SELECT estado = 'CONGELADO_PREVENTIVO' AND actualizado_en = '2026-01-01 00:00:00+00' FROM ifpe.cuentas
    WHERE id = pg_temp.cta('Phi')));
INSERT INTO r SELECT 'phi-tomar', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Phi', 'R30_CONGELAMIENTO_MANUAL', 'TOMAR',
                                                                    NULL, 'cum:o1:phi-tomar'));
INSERT INTO r SELECT 'phi-fp', pg_temp.como_aml(pg_temp.resolver('Oficial1', 'Phi', 'R30_CONGELAMIENTO_MANUAL',
    'FALSO_POSITIVO', 'El oficio fue revocado por la autoridad; procede levantar.', 'cum:o1:phi-fp',
    FALSE, FALSE, 'LEVANTAR_CONSERVANDO_RETENCIONES'));
INSERT INTO r SELECT 'phi-decide', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Oficio revocado; se levanta.', 'cum:o2:phi-decide')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'phi-fp')));
SELECT pg_temp.exigir('authz#2: el levantamiento tampoco mueve actualizado_en de la cuenta',
  (SELECT v -> 'congelamiento' ->> 'estado' = 'LEVANTADO' FROM r WHERE k = 'phi-decide')
  AND (SELECT estado = 'ACTIVA' AND actualizado_en = '2026-01-01 00:00:00+00' FROM ifpe.cuentas
        WHERE id = pg_temp.cta('Phi')));
SELECT pg_temp.debe_pasar('authz#2: un cambio de saldo sí mueve actualizado_en (un movimiento visible)', ARRAY[
  format('SELECT * FROM pg_temp.deposito_spei(%L, 10)', pg_temp.cta('Phi')),
  format($q$DO $d$ BEGIN IF (SELECT actualizado_en FROM ifpe.cuentas WHERE id = %L) <> now() THEN
            RAISE EXCEPTION 'actualizado_en no se movió'; END IF; END $d$$q$, pg_temp.cta('Phi'))
]);

-- authz#4 y authz#1: CONFIRMAR sube el nivel sin mover kyc.clientes.actualizado_en
-- (ClienteVista lo sirve en /yo y /tablero); después, el operador no lo baja.
SELECT pg_temp.cliente('Chi');
SELECT pg_temp.fechar_actualizado('kyc.clientes', 'trg_clientes_actualizado_en', pg_temp.c('Chi'));
INSERT INTO r SELECT 'chi-congelar', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Coincidencia con un reporte de autoridad sobre el cliente Chi.', NULL,
                                  'cum:o1:chi-congelar')$q$, pg_temp.c('Oficial1'), pg_temp.c('Chi')));
INSERT INTO r SELECT 'chi-tomar', pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Chi', 'R30_CONGELAMIENTO_MANUAL', 'TOMAR',
                                                                    NULL, 'cum:o2:chi-tomar'));
INSERT INTO r SELECT 'chi-confirmar', pg_temp.como_aml(pg_temp.resolver('Oficial2', 'Chi', 'R30_CONGELAMIENTO_MANUAL',
    'CONFIRMAR', 'Operaciones sin justificación económica; se reporta a la UIF.', 'cum:o2:chi-confirmar'));
SELECT pg_temp.exigir('authz#4: CONFIRMAR sube el nivel a ALTO y no mueve actualizado_en del cliente',
  (SELECT nivel_riesgo_pld = 'ALTO' AND riesgo_evaluado_en IS NOT NULL AND actualizado_en = '2026-01-01 00:00:00+00'
     FROM kyc.clientes WHERE id = pg_temp.c('Chi'))
  AND (SELECT count(*) = 1 FROM aml.bitacora WHERE cliente_id = pg_temp.c('Chi') AND evento = 'RIESGO_CLIENTE_ELEVADO'
          AND actor_id = pg_temp.c('Oficial2')));
SELECT pg_temp.debe_pasar('authz#1: el dictamen del operador que baja el nivel de un cliente con alerta confirmada no falla',
  pg_temp.dictamen_nivel('Chi', 'BAJO'));
SELECT pg_temp.exigir('authz#1: ... pero el nivel sigue ALTO y la bitácora registra el intento con el operador',
  (SELECT nivel_riesgo_pld = 'ALTO' AND actualizado_en = '2026-01-01 00:00:00+00' FROM kyc.clientes
    WHERE id = pg_temp.c('Chi'))
  AND (SELECT riesgo_evaluado_en FROM kyc.clientes WHERE id = pg_temp.c('Chi'))
      = (SELECT ocurrido_en::timestamptz FROM aml.bitacora WHERE cliente_id = pg_temp.c('Chi')
          AND evento = 'RIESGO_CLIENTE_ELEVADO') - ((SELECT ocurrido_en FROM aml.bitacora WHERE cliente_id = pg_temp.c('Chi')
          AND evento = 'RIESGO_CLIENTE_ELEVADO') - now())
  AND (SELECT count(*) = 1 FROM aml.bitacora WHERE cliente_id = pg_temp.c('Chi')
          AND evento = 'RIESGO_CLIENTE_REDUCCION_DENEGADA' AND estado_anterior = 'ALTO' AND estado_nuevo = 'BAJO'
          AND actor_id = '0f000000-0000-0000-0000-0000000000f0' AND actor_tipo = 'OPERADOR'
          AND rol_bd = 'sc_kyc_verificador'));
SELECT pg_temp.exigir('authz#1: de los roles de la aplicación solo sc_kyc_verificador (el dictamen) actualiza el nivel',
  has_column_privilege('sc_kyc_verificador', 'kyc.clientes', 'nivel_riesgo_pld', 'UPDATE')
  AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['sc_kyc', 'sc_ifpe', 'sc_spei', 'sc_puente', 'sc_sofom', 'sc_auditor', 'sc_aml']) r
                   WHERE has_column_privilege(r, 'kyc.clientes', 'nivel_riesgo_pld', 'UPDATE')));

-- authz#1: una alerta abierta (sin congelamiento) también protege el nivel;
-- sin revisión de PLD el operador sí lo baja y lo sube, y queda en la bitácora.
SELECT pg_temp.cliente(n) FROM unnest(ARRAY['Ome', 'Psi']) n;
SELECT pg_temp.paso('Ome', 'DEPOSITO', 120000, NULL, 'PERMITIR', 0, 'BAJO');
SELECT pg_temp.paso('Ome', 'DEPOSITO', 115000, NULL, 'PERMITIR', 65, 'ALTO');
SELECT pg_temp.debe_pasar('authz#1: el operador intenta bajar a BAJO a un cliente con una alerta abierta',
  pg_temp.dictamen_nivel('Ome', 'BAJO'));
SELECT pg_temp.exigir('authz#1: con una alerta abierta el nivel no baja',
  (SELECT nivel_riesgo_pld = 'MEDIO' FROM kyc.clientes WHERE id = pg_temp.c('Ome'))
  AND EXISTS (SELECT 1 FROM aml.bitacora WHERE cliente_id = pg_temp.c('Ome') AND evento = 'RIESGO_CLIENTE_REDUCCION_DENEGADA'));
SELECT pg_temp.debe_pasar('authz#1: sin revisión de PLD el operador baja el nivel (asignación del onboarding)',
  pg_temp.dictamen_nivel('Psi', 'BAJO'));
SELECT pg_temp.debe_pasar('authz#1: y lo sube', pg_temp.dictamen_nivel('Psi', 'ALTO'));
SELECT pg_temp.exigir('authz#1: los cambios del operador quedan en la bitácora, con el operador como actor',
  (SELECT nivel_riesgo_pld = 'ALTO' FROM kyc.clientes WHERE id = pg_temp.c('Psi'))
  AND (SELECT array_agg(evento || ' ' || estado_anterior || '>' || estado_nuevo ORDER BY id) FROM aml.bitacora
        WHERE cliente_id = pg_temp.c('Psi') AND actor_id = '0f000000-0000-0000-0000-0000000000f0'
          AND actor_tipo = 'OPERADOR' AND rol_bd = 'sc_kyc_verificador')
      = ARRAY['RIESGO_CLIENTE_REDUCIDO MEDIO>BAJO', 'RIESGO_CLIENTE_ELEVADO BAJO>ALTO']);
SELECT pg_temp.debe_pasar('authz#1: el dueño del esquema (DBA) sí baja un nivel protegido, con su renglón en la bitácora', ARRAY[
  format($q$UPDATE kyc.clientes SET nivel_riesgo_pld = 'BAJO' WHERE id = %L$q$, pg_temp.c('Ome')),
  format($q$DO $d$ BEGIN IF NOT EXISTS (SELECT 1 FROM aml.bitacora WHERE cliente_id = %L AND evento = 'RIESGO_CLIENTE_REDUCIDO'
            AND actor_id IS NULL AND rol_bd = 'none') THEN RAISE EXCEPTION 'sin bitácora'; END IF; END $d$$q$, pg_temp.c('Ome')),
  format($q$UPDATE kyc.clientes SET nivel_riesgo_pld = 'MEDIO' WHERE id = %L$q$, pg_temp.c('Ome'))
]);

-- authz#5: un oficial que es sujeto de una alerta (INTERNA_PREOCUPANTE) no ve su
-- expediente, ni su revisión, ni sus registros en el resumen.
SELECT pg_temp.oficial('OfSujeto');
INSERT INTO ifpe.cuentas (cliente_id, clabe) VALUES (pg_temp.c('OfSujeto'), pg_temp.clabe(nextval('pg_temp.cuentas_seq')::int));
INSERT INTO r SELECT 'resumen-antes', pg_temp.como_aml('SELECT aml.resumen()');
INSERT INTO r SELECT 'sujeto-congelar', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Indicios de operaciones del propio personal sin justificación.', NULL,
                                  'cum:o1:sujeto')$q$, pg_temp.c('Oficial1'), pg_temp.c('OfSujeto')));
SELECT pg_temp.exigir('authz#5: la alerta del oficial es INTERNA_PREOCUPANTE y él sigue siendo lector',
  (SELECT v -> 'alerta' ->> 'tipo_reporte' = 'INTERNA_PREOCUPANTE' FROM r WHERE k = 'sujeto-congelar')
  AND pg_temp.como_aml(format('SELECT to_jsonb(aml.exigir_lector(%L))', pg_temp.c('OfSujeto'))) = '"CUMPLIMIENTO"');
SELECT pg_temp.debe_fallar('authz#5: el sujeto no abre su expediente (igual que una alerta inexistente)', ARRAY[
  'SET LOCAL ROLE sc_aml',
  format('SELECT aml.consultar_alerta(%L, %L)', pg_temp.c('OfSujeto'), pg_temp.alerta('OfSujeto', 'R30_CONGELAMIENTO_MANUAL'))
], 'SC_AML_NO_ENCONTRADO');
SELECT pg_temp.debe_fallar('authz#5: el sujeto no abre su propia revisión de cliente', ARRAY[
  'SET LOCAL ROLE sc_aml', format('SELECT aml.consultar_cliente(%L, %L)', pg_temp.c('OfSujeto'), pg_temp.c('OfSujeto'))
], 'SC_AML_NO_ENCONTRADO');
SELECT pg_temp.exigir('authz#5: otro oficial sí los abre',
  pg_temp.como_aml(format('SELECT aml.consultar_alerta(%L, %L)', pg_temp.c('Oficial2'),
                          pg_temp.alerta('OfSujeto', 'R30_CONGELAMIENTO_MANUAL'))) -> 'alerta' ->> 'estado' = 'PENDIENTE'
  AND pg_temp.como_aml(format('SELECT aml.consultar_cliente(%L, %L)', pg_temp.c('Oficial2'), pg_temp.c('OfSujeto')))
      -> 'congelamientos' -> 0 ->> 'estado' = 'ACTIVO');
SELECT pg_temp.exigir('authz#5: el resumen del sujeto no cuenta su alerta ni su congelamiento; el de otro sí',
  (pg_temp.como_aml(format('SELECT aml.resumen(%L)', pg_temp.c('OfSujeto'))) ->> 'congelamientos_activos')::int
      = ((SELECT v FROM r WHERE k = 'resumen-antes') ->> 'congelamientos_activos')::int
  AND (pg_temp.como_aml(format('SELECT aml.resumen(%L)', pg_temp.c('OfSujeto'))) ->> 'pendientes')::int
      = ((SELECT v FROM r WHERE k = 'resumen-antes') ->> 'pendientes')::int
  AND (pg_temp.como_aml(format('SELECT aml.resumen(%L)', pg_temp.c('Oficial2'))) ->> 'congelamientos_activos')::int
      = ((SELECT v FROM r WHERE k = 'resumen-antes') ->> 'congelamientos_activos')::int + 1
  AND (pg_temp.como_aml(format('SELECT aml.resumen(%L)', pg_temp.c('Oficial2'))) ->> 'pendientes')::int
      = ((SELECT v FROM r WHERE k = 'resumen-antes') ->> 'pendientes')::int + 1);

-- e2e#1: una alerta abierta ligada a un congelamiento se vuelve a enviar al
-- sondeo de la consola cuando el congelamiento se levanta (su actualizado_en
-- se mueve aunque la alerta no cambie), y cuando cambia el nivel del cliente.
SELECT pg_temp.cliente('Frec');
DO $$ BEGIN FOR i IN 1..16 LOOP PERFORM pg_temp.deposito_spei(pg_temp.cta('Frec'), 100); END LOOP; END $$;
SELECT pg_temp.exigir('e2e#1: dieciséis abonos pequeños dejan una alerta R08 MEDIO abierta',
  (SELECT estado = 'PENDIENTE' AND nivel_riesgo = 'MEDIO' FROM aml.alertas
    WHERE id = pg_temp.alerta('Frec', 'R08_FRECUENCIA')));
INSERT INTO r SELECT 'frec-congelar', pg_temp.como_aml(format(
    $q$SELECT aml.congelar_manual(%L, %L, 'Frecuencia inusual de abonos pequeños sin explicación del cliente.', %L,
                                  'cum:o1:frec-congelar')$q$, pg_temp.c('Oficial1'), pg_temp.c('Frec'),
    pg_temp.alerta('Frec', 'R08_FRECUENCIA')));
INSERT INTO r SELECT 'frec-solicitar', pg_temp.como_aml(format(
    $q$SELECT aml.solicitar_levantamiento(%L, %L, 'LEVANTAR_Y_LIBERAR', 'La frecuencia se explica por domiciliaciones documentadas.',
                                          'cum:o1:frec-solicitar')$q$, pg_temp.c('Oficial1'),
    (SELECT v -> 'congelamiento' ->> 'id' FROM r WHERE k = 'frec-congelar')));
INSERT INTO r SELECT 'frec-antes', to_jsonb(actualizado_en) FROM aml.alertas WHERE id = pg_temp.alerta('Frec', 'R08_FRECUENCIA');
INSERT INTO r SELECT 'frec-decide', pg_temp.como_aml(format(
    $q$SELECT aml.decidir_levantamiento(%L, %L, TRUE, 'Explicación documentada; se levanta.', 'cum:o2:frec-decide')$q$,
    pg_temp.c('Oficial2'), (SELECT v -> 'solicitud' ->> 'id' FROM r WHERE k = 'frec-solicitar')));
SELECT pg_temp.exigir('e2e#1: tras el levantamiento la alerta sigue abierta, incrusta LEVANTADO y su marca de cambio avanzó',
  (SELECT a.estado = 'PENDIENTE' AND aml.alerta_json(a.id) -> 'congelamiento' ->> 'estado' = 'LEVANTADO'
          AND a.actualizado_en > (SELECT (v #>> '{}')::timestamptz FROM r WHERE k = 'frec-antes')
          AND (aml.alerta_json(a.id) ->> 'actualizado_en')::timestamptz = a.actualizado_en
     FROM aml.alertas a WHERE a.id = pg_temp.alerta('Frec', 'R08_FRECUENCIA')));
INSERT INTO r SELECT 'frec-antes-nivel', to_jsonb(actualizado_en) FROM aml.alertas
 WHERE id = pg_temp.alerta('Frec', 'R08_FRECUENCIA');
SELECT pg_temp.debe_pasar('e2e#1: el operador sube el nivel del cliente', pg_temp.dictamen_nivel('Frec', 'ALTO'));
SELECT pg_temp.exigir('e2e#1: un cambio de nivel del cliente también mueve la marca de cambio de sus alertas',
  (SELECT a.actualizado_en > (SELECT (v #>> '{}')::timestamptz FROM r WHERE k = 'frec-antes-nivel')
          AND aml.alerta_json(a.id) -> 'cliente' ->> 'nivel_riesgo_pld' = 'ALTO'
     FROM aml.alertas a WHERE a.id = pg_temp.alerta('Frec', 'R08_FRECUENCIA')));

-- authz#11: una retención del operador usa la misma clave neutra ('ret:<id>' /
-- 'lib:<id>') y el mismo concepto que una de PLD, con su registro en
-- ifpe.retenciones_operador; sin registro o con otro concepto, la clave
-- reservada no entra al ledger.
SELECT pg_temp.cliente('Opr');
SELECT pg_temp.paso('Opr', 'DEPOSITO', 1000, NULL, 'PERMITIR', 0, 'BAJO');
CREATE FUNCTION pg_temp.retencion_operador(p_cliente TEXT, p_tipo TEXT, p_concepto TEXT, p_registro BOOLEAN) RETURNS TEXT[]
LANGUAGE sql STABLE AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_ifpe',
                 format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible %s 5, saldo_bloqueado = saldo_bloqueado %s 5
                            WHERE id = %L$q$, CASE p_tipo WHEN 'RETENCION' THEN '-' ELSE '+' END,
                        CASE p_tipo WHEN 'RETENCION' THEN '+' ELSE '-' END, pg_temp.cta(p_cliente)),
                 format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, cuenta_destino_id, monto, concepto,
                                                           clave_idempotencia)
                           VALUES (%L, %L, %L, %L, 5, %L, %L)$q$, t.id, p_tipo, pg_temp.cta(p_cliente), pg_temp.cta(p_cliente),
                        p_concepto, CASE p_tipo WHEN 'RETENCION' THEN 'ret:' ELSE 'lib:' END || r.id),
                 CASE WHEN p_registro THEN format(
                     $q$INSERT INTO ifpe.retenciones_operador (id, clave_idempotencia, tipo, cuenta_id, monto, motivo, transaccion_id)
                        VALUES (%L, %L, %L, %L, 5, 'Embargo ordenado por el juzgado', %L)$q$,
                     r.id, 'op:0f000000-0000-0000-0000-0000000000f0:' || r.id, p_tipo, pg_temp.cta(p_cliente), t.id)
                      ELSE 'SELECT 1' END,
                 'RESET ROLE']
      FROM (SELECT gen_random_uuid() AS id) r, (SELECT gen_random_uuid() AS id) t
$$;
SELECT pg_temp.debe_pasar('authz#11: el operador retiene con la clave y el concepto neutros (y su registro)',
  pg_temp.retencion_operador('Opr', 'RETENCION', 'Retención temporal', TRUE));
SELECT pg_temp.debe_pasar('authz#11: y libera igual',
  pg_temp.retencion_operador('Opr', 'LIBERACION_RETENCION', 'Liberación de retención', TRUE));
SELECT pg_temp.exigir('authz#11: en el ledger del cliente, la retención del operador tiene la forma de la de PLD',
  (SELECT array_agg(t.tipo || ' ' || t.concepto || ' ' || (t.clave_idempotencia ~ '^(ret|lib):[0-9a-f-]{36}$')::text
                    ORDER BY t.secuencia)
     FROM ifpe.transacciones t WHERE t.cuenta_origen_id = pg_temp.cta('Opr') AND t.tipo LIKE '%RETENCION')
  = ARRAY['RETENCION Retención temporal true', 'LIBERACION_RETENCION Liberación de retención true']
  AND (SELECT count(*) = 2 FROM ifpe.retenciones_operador WHERE cuenta_id = pg_temp.cta('Opr')));
SELECT pg_temp.debe_fallar('authz#11: con el motivo del operador como concepto, la clave reservada no entra',
  pg_temp.retencion_operador('Opr', 'RETENCION', 'Embargo ordenado por el juzgado', TRUE), 'SC_AML_CLAVE_RESERVADA');
SELECT pg_temp.debe_fallar('authz#11: sin registro (ni de PLD ni del operador) tampoco',
  pg_temp.retencion_operador('Opr', 'RETENCION', 'Retención temporal', FALSE), 'SC_AML_CLAVE_RESERVADA');
SELECT pg_temp.debe_fallar('authz#11: el registro del operador es solo de inserción', ARRAY[
  format($q$UPDATE ifpe.retenciones_operador SET motivo = 'otro' WHERE cuenta_id = %L$q$, pg_temp.cta('Opr'))
], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir('authz#11: sc_ifpe inserta y lee el registro, no lo cambia; los demás roles no lo ven',
  has_table_privilege('sc_ifpe', 'ifpe.retenciones_operador', 'INSERT')
  AND has_table_privilege('sc_ifpe', 'ifpe.retenciones_operador', 'SELECT')
  AND NOT has_table_privilege('sc_ifpe', 'ifpe.retenciones_operador', 'UPDATE')
  AND NOT has_table_privilege('sc_ifpe', 'ifpe.retenciones_operador', 'DELETE')
  AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['sc_spei', 'sc_kyc', 'sc_auditor', 'sc_aml', 'sc_puente', 'sc_sofom']) r
                   WHERE has_table_privilege(r, 'ifpe.retenciones_operador', 'SELECT')));

-- -----------------------------------------------------------------------------
-- 14. Reserva del 100% al final (antes de alterar la bitácora)
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Reserva 100%: pasivo con clientes = reserva en custodia, tras todo lo anterior',
  (SELECT pasivo_clientes = activo_reserva FROM ifpe.estado_reserva)
  AND (SELECT activo_reserva FROM ifpe.estado_reserva) = (SELECT sum(saldo) FROM ifpe.reserva_custodia)
  AND (SELECT pasivo_clientes FROM ifpe.estado_reserva) = (SELECT sum(saldo_disponible + saldo_bloqueado) FROM ifpe.cuentas));
SELECT pg_temp.exigir('Espejo final: CONGELADO_PREVENTIVO <=> congelamiento ACTIVO para todos los clientes',
  NOT EXISTS (SELECT 1 FROM ifpe.cuentas c
               WHERE (c.estado = 'CONGELADO_PREVENTIVO') <> aml.cliente_congelado(c.cliente_id)
                 AND NOT (c.estado IN ('CONGELADA', 'CERRADA') AND aml.cliente_congelado(c.cliente_id))));

-- Alterar un renglón (con la protección desactivada por el dueño) rompe la
-- verificación: uno ya sellado y verificado lo detecta la completa; uno del
-- tramo sin verificar, también la incremental, y el ciclo lo deja registrado.
ALTER TABLE aml.bitacora DISABLE TRIGGER trg_aml_bitacora_inmutable;
UPDATE aml.bitacora SET motivo = 'alterado' WHERE id = (SELECT min(id) FROM aml.bitacora);
ALTER TABLE aml.bitacora ENABLE TRIGGER trg_aml_bitacora_inmutable;
SELECT pg_temp.exigir('Sellado: un renglón alterado se detecta (verificación completa)',
  (SELECT NOT valido AND primer_error LIKE 'renglón %' FROM aml.verificar_bitacora(1)));
ALTER TABLE aml.bitacora DISABLE TRIGGER trg_aml_bitacora_inmutable;
UPDATE aml.bitacora SET motivo = 'alterado'
 WHERE id = (SELECT max(id) FROM aml.bitacora WHERE txid = pg_current_xact_id()::text::bigint);
ALTER TABLE aml.bitacora ENABLE TRIGGER trg_aml_bitacora_inmutable;
SELECT pg_temp.exigir('Sellado: un renglón alterado sin verificar se detecta (verificación incremental)',
  (SELECT NOT valido AND primer_error LIKE 'renglón %' FROM aml.verificar_bitacora()));
INSERT INTO r SELECT 'verifica2', pg_temp.como_aml('SELECT to_jsonb(aml.registrar_verificacion_bitacora())');
SELECT pg_temp.exigir('Sellado: el ciclo registra la falla y queda para siempre',
  (SELECT v FROM r WHERE k = 'verifica2') = 'false'
  AND (SELECT count(*) = 1 FROM aml.verificaciones_bitacora WHERE NOT valido)
  AND (SELECT NOT valido FROM aml.verificar_bitacora()));

ROLLBACK;

-- -----------------------------------------------------------------------------
-- 13. La evaluación exige READ COMMITTED (fuera de la transacción principal)
-- -----------------------------------------------------------------------------
BEGIN ISOLATION LEVEL REPEATABLE READ;
DO $$
BEGIN
    PERFORM * FROM ifpe.aml_evaluar(gen_random_uuid(), 'ENTRADA', 'SPEI_WEBHOOK', 1, gen_random_uuid(), 'spei:x', '{}');
    RAISE EXCEPTION 'FALLO [Aislamiento]: se esperaba SC_AML_AISLAMIENTO pero la evaluación se aceptó';
EXCEPTION WHEN OTHERS THEN
    IF strpos(SQLERRM, 'SC_AML_AISLAMIENTO') = 0 THEN
        RAISE EXCEPTION 'FALLO [Aislamiento]: error inesperado "%"', SQLERRM;
    END IF;
    RAISE NOTICE 'OK  rechazado  Aislamiento: la evaluación en REPEATABLE READ';
END
$$;
ROLLBACK;
\o
\echo 'tests/db/0009_aml.sql: todas las pruebas pasaron (ROLLBACK)'
