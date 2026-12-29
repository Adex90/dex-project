-- =============================================================================
--  Pruebas de la migración 0037 (papeles efectivos en la tesorería de una
--  persona moral, beneficiarios controladores, oráculo de precios y contratos
--  legales). Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0037_b2b_rbac_oraculo_y_contratos.sql
--
--  Lo que la base de datos garantiza:
--  - el oráculo: sc_oraculo solo publica observaciones (XAU/USD, USD/MXN y
--    XAU/MXN); una del futuro, vencida, repetida, que no cuadra o que salta
--    más del 10 % frente a un precio vigente no se aplica; la aceptada deja el
--    precio por gramo y el tipo de cambio con fuente ORACULO, y las
--    cotizaciones los usan; la historia no cambia;
--  - actuar por una persona moral: con la persona fijada en
--    `sc.actor_empresa`, cada movimiento de la empresa exige ADMIN_TESORERIA u
--    OPERADOR_PAGOS; el OPERADOR_PAGOS, sus límites por operación y por día
--    (una operación es una transacción y cuenta su cargo mayor), y sin límites
--    no mueve dinero; AUDITOR_EXTERNO no escribe; los papeles, los
--    beneficiarios y la aceptación de un contrato a nombre de la empresa son de
--    su ADMIN_TESORERIA; aceptar un papel es de la persona; todo queda en la
--    bitácora inmutable;
--  - los beneficiarios controladores: CURP para nacionalidad mexicana,
--    participación vigente de 100.00 % o menos, sin CURP repetida, con la
--    sesión y su verificación reforzada; solo altas y bajas; sin uno vigente la
--    empresa no se verifica, y una verificada no se queda sin ninguno;
--  - los contratos: el SHA-256 lo calcula la base de datos; versiones nuevas
--    entran en vigor después de las anteriores; se acepta la vigente, con el
--    SHA-256 de su texto, desde una sesión con verificación reforzada; un texto
--    de demostración, solo con MODO_DEMO; nada de esto cambia.
--  backend/tests/empresa.rs, backend/tests/oraculo.rs y backend/tests/contratos.rs
--  cubren la API.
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
        SET CONSTRAINTS ALL IMMEDIATE;
        EXECUTE condicion INTO ok;
        RAISE EXCEPTION 'SC_PRUEBA_DESHECHA:%', coalesce(ok::text, 'null');
    EXCEPTION WHEN OTHERS THEN
        SET CONSTRAINTS ALL DEFERRED;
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

CREATE TEMP TABLE r (k TEXT PRIMARY KEY, v JSONB);

-- Los ids de cada cliente y de su bóveda MXN. Olga es operadora de la mesa de
-- KYC (sin bóveda); Dorado Comercial, una persona moral.
CREATE FUNCTION pg_temp.cli(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'    THEN 'a0000000-0000-0000-0000-00000000000a'
                  WHEN 'Beto'   THEN 'b0000000-0000-0000-0000-00000000000b'
                  WHEN 'Carla'  THEN 'c0000000-0000-0000-0000-00000000000c'
                  WHEN 'Dorado' THEN 'd0000000-0000-0000-0000-00000000000d'
                  WHEN 'Elena'  THEN 'e1000000-0000-0000-0000-0000000000e1'
                  WHEN 'Rosa'   THEN 'f0000000-0000-0000-0000-00000000000f'
                  WHEN 'Olga'   THEN '0f000000-0000-0000-0000-0000000000f0' END::uuid
$$;
CREATE FUNCTION pg_temp.mxn(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'    THEN '1a000000-0000-0000-0000-00000000001a'
                  WHEN 'Beto'   THEN '1b000000-0000-0000-0000-00000000001b'
                  WHEN 'Dorado' THEN '1d000000-0000-0000-0000-00000000001d'
                  WHEN 'Rosa'   THEN '1f000000-0000-0000-0000-00000000001f' END::uuid
$$;
-- La sesión de cada quien (con su ventana de verificación reforzada abierta,
-- salvo la de Carla) y una sesión de Ana sin ella.
CREATE FUNCTION pg_temp.ses(n TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT CASE n WHEN 'Ana'      THEN '5e000000-0000-0000-0000-00000000000a'
                  WHEN 'Ana-sin'  THEN '5e000000-0000-0000-0000-0000000000aa'
                  WHEN 'Beto'     THEN '5e000000-0000-0000-0000-00000000000b'
                  WHEN 'Dorado'   THEN '5e000000-0000-0000-0000-00000000000d'
                  WHEN 'Rosa'     THEN '5e000000-0000-0000-0000-00000000000f' END::uuid
$$;

-- Las sentencias con `actor` actuando por la empresa (sc.actor_empresa).
CREATE FUNCTION pg_temp.como(actor TEXT, sentencias TEXT[]) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.actor_empresa', %L, true)$q$, coalesce(pg_temp.cli(actor)::text, ''))]
           || sentencias
           || ARRAY[$q$SELECT set_config('sc.actor_empresa', '', true)$q$]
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

-- Una transferencia interna (backend/src/ledger, transferir), como sc_ifpe: PLD
-- de la salida y de la entrada.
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
    VALUES (p_tx, 'TRANSFERENCIA', p_origen, p_destino, p_monto, 'PAGO A PROVEEDOR', v_clave);
    RESET ROLE;
    RETURN s.decision || '/' || e.decision;
END
$$;

-- Una transferencia de Dorado a `destino` con `actor` actuando por la empresa
-- (NULL: la sesión de la propia empresa).
CREATE FUNCTION pg_temp.pago(actor TEXT, tx TEXT, monto NUMERIC, destino TEXT DEFAULT 'Beto') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT pg_temp.como(actor, ARRAY[format('SELECT pg_temp.transferir(%L, %L, %L, %s)', tx, pg_temp.mxn('Dorado'),
                                            pg_temp.mxn(destino), monto)])
$$;

-- Una operación anterior de `actor` por Dorado, de otra transacción (el dueño
-- del esquema escribe la bitácora como la dejaría el trigger).
CREATE FUNCTION pg_temp.operacion_previa(actor TEXT, monto NUMERIC, txid BIGINT, hace INTERVAL DEFAULT '1 minute')
RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[format($q$INSERT INTO kyc.operaciones_empresa (empresa_id, usuario_id, papel_id, rol, accion, monto_mxn,
                                                               txid, creado_en)
                           SELECT u.empresa_id, u.usuario_id, u.id, u.rol, 'MXN_TRANSFERENCIA', %s, %s, clock_timestamp() - %L::interval
                             FROM kyc.usuarios_empresa u
                            WHERE u.empresa_id = %L AND u.usuario_id = %L AND u.estado = 'ACTIVO'$q$,
                        monto, txid, hace, pg_temp.cli('Dorado'), pg_temp.cli(actor))]
$$;

-- El expediente de Dorado (sc_kyc).
CREATE FUNCTION pg_temp.expediente() RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.empresas_perfil (cliente_id, rfc, razon_social, fecha_constitucion,
                                                            acta_numero_escritura, acta_fedatario_nombre, acta_fedatario_numero,
                                                            acta_entidad, folio_mercantil, representante_cliente_id,
                                                            poder_numero_escritura, poder_fecha)
                           VALUES (%L, 'DCO150302AB1', 'Dorado Comercial, S.A. de C.V.', '2015-03-02', '12345',
                                   'Lic. Ramón Notario Público', '45', 'Ciudad de México', 'N-2015012345', %L, '23456',
                                   '2020-05-10')$q$,
                        pg_temp.cli('Dorado'), pg_temp.cli('Rosa')),
                 'RESET ROLE']
$$;

-- El dictamen de la mesa de KYC (sc_kyc_verificador, con la credencial de Olga).
CREATE FUNCTION pg_temp.dictaminar(estado TEXT, motivo TEXT DEFAULT NULL) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[$q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
                 'SET LOCAL ROLE sc_kyc_verificador',
                 format($q$UPDATE kyc.empresas_perfil SET estado = %L, motivo_rechazo = %L WHERE cliente_id = %L$q$,
                        estado, motivo, pg_temp.cli('Dorado')),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;

-- Un papel en la tesorería de Dorado (sc_kyc), con sus límites si es OPERADOR_PAGOS.
CREATE FUNCTION pg_temp.otorgar(usuario TEXT, rol TEXT, representante BOOLEAN DEFAULT FALSE,
                                limite_operacion NUMERIC DEFAULT NULL, limite_diario NUMERIC DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.usuarios_empresa (empresa_id, usuario_id, rol, es_representante, otorgado_por,
                                                             limite_operacion_mxn, limite_diario_mxn)
                           VALUES (%L, %L, %L, %L, %L, %L, %L)$q$,
                        pg_temp.cli('Dorado'), pg_temp.cli(usuario), rol, representante, pg_temp.cli('Dorado'),
                        limite_operacion, limite_diario),
                 'RESET ROLE']
$$;
CREATE FUNCTION pg_temp.responder(usuario TEXT, estado TEXT, revoca TEXT DEFAULT NULL) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$UPDATE kyc.usuarios_empresa SET estado = %L, revocado_por = %L
                            WHERE empresa_id = %L AND usuario_id = %L AND estado IN ('PENDIENTE', 'ACTIVO')$q$,
                        estado, pg_temp.cli(revoca), pg_temp.cli('Dorado'), pg_temp.cli(usuario)),
                 'RESET ROLE']
$$;

-- Un beneficiario controlador de Dorado (sc_kyc, desde la sesión `sesion`).
CREATE FUNCTION pg_temp.beneficiario(id TEXT, nombre TEXT, porcentaje NUMERIC, curp TEXT DEFAULT NULL,
                                     sesion TEXT DEFAULT 'Dorado', nacionalidad TEXT DEFAULT 'MX',
                                     mecanismo TEXT DEFAULT 'PROPIEDAD', descripcion TEXT DEFAULT NULL,
                                     documento TEXT DEFAULT 'INE') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.beneficiarios_controladores (id, empresa_id, nombre_completo, curp, rfc, nacionalidad,
                                                                        tipo_participacion, porcentaje_participacion,
                                                                        mecanismo_control, descripcion_control,
                                                                        documento_tipo, documento_numero, sesion_id)
                           VALUES (%L, %L, %L, %L, NULL, %L, 'DIRECTA', %s, %L, %L, %L, 'IDMEX-' || upper(left(md5(%L), 10)), %L)$q$,
                        id, pg_temp.cli('Dorado'), nombre, curp, nacionalidad, porcentaje, mecanismo, descripcion,
                        documento, id, pg_temp.ses(sesion)),
                 'RESET ROLE']
$$;
CREATE FUNCTION pg_temp.baja(id TEXT, sesion TEXT DEFAULT 'Dorado', empresa TEXT DEFAULT 'Dorado') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.bajas_beneficiarios_controladores (beneficiario_id, empresa_id, motivo, sesion_id)
                           VALUES (%L, %L, 'Vendió su participación', %L)$q$,
                        id, pg_temp.cli(empresa), pg_temp.ses(sesion)),
                 'RESET ROLE']
$$;

-- Una observación del oráculo (sc_oraculo) de hace `hace`.
CREATE FUNCTION pg_temp.observar(xau_usd NUMERIC, usd_mxn NUMERIC, xau_mxn NUMERIC, hace INTERVAL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_oraculo',
                 format($q$INSERT INTO ifpe.observaciones_oraculo (fuente, xau_usd, usd_mxn, xau_mxn, observado_en)
                           VALUES ('relevo-prueba', %s, %s, %s, clock_timestamp() - %L::interval)$q$,
                        xau_usd, usd_mxn, xau_mxn, hace),
                 'RESET ROLE']
$$;

-- Un contrato publicado por el dueño del esquema.
CREATE FUNCTION pg_temp.publicar(codigo TEXT, version TEXT, vigente TEXT, demo BOOLEAN DEFAULT FALSE,
                                 hash TEXT DEFAULT NULL, texto TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$INSERT INTO kyc.contratos_legales (codigo, version, titulo, texto, hash_contenido, vigente_desde,
                                                             es_demostracion)
                           VALUES (%L, %L, %L, %L, %L, %s, %L)$q$,
                        codigo, version, 'Contrato ' || codigo || ' ' || version,
                        coalesce(texto, 'CLÁUSULAS DEL CONTRATO ' || codigo || ' VERSIÓN ' || version || E'\n\n'
                                        || repeat('Texto de prueba de la cláusula, con acentos: ñandú, pingüino. ', 4)),
                        hash, vigente, demo)]
$$;
CREATE FUNCTION pg_temp.contrato(codigo TEXT, version TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT id FROM kyc.contratos_legales c WHERE c.codigo = $1 AND c.version = $2
$$;
CREATE FUNCTION pg_temp.hash_de(codigo TEXT, version TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT hash_contenido FROM kyc.contratos_legales c WHERE c.codigo = $1 AND c.version = $2
$$;
-- La aceptación (sc_kyc) de `cliente` desde la sesión `sesion`.
CREATE FUNCTION pg_temp.aceptar(cliente TEXT, codigo TEXT, version TEXT, sesion TEXT, hash TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY['SET LOCAL ROLE sc_kyc',
                 format($q$INSERT INTO kyc.aceptaciones_contratos (cliente_id, contrato_id, hash_contenido, sesion_id, ip,
                                                                   user_agent)
                           VALUES (%L, %L, %L, %L, '203.0.113.7', 'Mozilla/5.0 (Macintosh) Prueba')$q$,
                        pg_temp.cli(cliente), pg_temp.contrato(codigo, version),
                        coalesce(hash, pg_temp.hash_de(codigo, version)), pg_temp.ses(sesion)),
                 'RESET ROLE']
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana, Beto, Elena y Rosa verificadas; Carla sin verificar; Dorado
-- Comercial, persona moral (su representante legal será Rosa); Olga, operadora
-- de la mesa de KYC. La reserva en pesos, las bóvedas y las sesiones.
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana',   'Prueba', 'ana@example.mx',   'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto',  'Prueba', 'beto@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('e1000000-0000-0000-0000-0000000000e1', 'FISICA', 'Elena', 'Prueba', 'elena@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('f0000000-0000-0000-0000-00000000000f', 'FISICA', 'Rosa',  'Prueba', 'rosa@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Olga',  'Operadora', 'olga@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx'),
  ('d0000000-0000-0000-0000-00000000000d', 'MORAL', 'Dorado Comercial', NULL, 'tesoreria@dorado.example.mx');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020'),
  ('1d000000-0000-0000-0000-00000000001d', 'd0000000-0000-0000-0000-00000000000d', '646180157000000046'),
  ('1f000000-0000-0000-0000-00000000001f', 'f0000000-0000-0000-0000-00000000000f', '646180157000000059');
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5e000000-0000-0000-0000-00000000000a', 'a0000000-0000-0000-0000-00000000000a', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.7'),
  ('5e000000-0000-0000-0000-0000000000aa', 'a0000000-0000-0000-0000-00000000000a', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.7'),
  ('5e000000-0000-0000-0000-00000000000b', 'b0000000-0000-0000-0000-00000000000b', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.8'),
  ('5e000000-0000-0000-0000-00000000000d', 'd0000000-0000-0000-0000-00000000000d', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.9'),
  ('5e000000-0000-0000-0000-00000000000f', 'f0000000-0000-0000-0000-00000000000f', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.10');
UPDATE kyc.sesiones SET step_up_valido_hasta = now() WHERE id <> '5e000000-0000-0000-0000-0000000000aa';

SELECT pg_temp.debe_pasar('un depósito SPEI de 1 000 para Rosa', pg_temp.depositar('Rosa', 1000, 'RO0001'));

-- -----------------------------------------------------------------------------
-- 1. El oráculo de precios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('el oro y el dólar empiezan simulados', (
  SELECT fuente = 'SIMULADO' FROM ifpe.precios_oro WHERE metal = 'XAU')
  AND (SELECT fuente = 'SIMULADO' FROM ifpe.tasas_cambio WHERE moneda = 'USD')
  AND NOT EXISTS (SELECT 1 FROM ifpe.observaciones_oraculo));
SELECT pg_temp.debe_fallar('sc_oraculo no cambia el precio del oro directamente', ARRAY[
  'SET LOCAL ROLE sc_oraculo', $q$UPDATE ifpe.precios_oro SET precio_gramo = 1 WHERE metal = 'XAU'$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ni el tipo de cambio', ARRAY[
  'SET LOCAL ROLE sc_oraculo', $q$UPDATE ifpe.tasas_cambio SET tasa_media = 1 WHERE moneda = 'USD'$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ni escribe el precio derivado de una observación', ARRAY[
  'SET LOCAL ROLE sc_oraculo',
  $q$INSERT INTO ifpe.observaciones_oraculo (fuente, xau_usd, usd_mxn, xau_mxn, observado_en, precio_gramo, tasa_media)
     VALUES ('x', 2650, 18.45, 48892.5, clock_timestamp(), 1, 1)$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ni lee a los clientes', ARRAY[
  'SET LOCAL ROLE sc_oraculo', 'SELECT count(*) FROM kyc.clientes'], 'permission denied');
SELECT pg_temp.debe_fallar('una observación del futuro', pg_temp.observar(2650, 18.45, 48892.5, '-1 minute'),
  'SC_ORACULO_INVALIDO');
SELECT pg_temp.debe_fallar('una observación vencida (más de 300 segundos)', pg_temp.observar(2650, 18.45, 48892.5, '10 minutes'),
  'SC_ORACULO_VENCIDO');
SELECT pg_temp.debe_fallar('tres cotizaciones que no cuadran (XAU/MXN 2.3 % arriba)', pg_temp.observar(2650, 18.45, 50000, '30 seconds'),
  'SC_ORACULO_INCOHERENTE');
SELECT pg_temp.debe_pasar('el oráculo publica XAU/USD 2 650, USD/MXN 18.45 y XAU/MXN 48 892.50',
  pg_temp.observar(2650, 18.45, 48892.5, '30 seconds'));
SELECT pg_temp.exigir('la base de datos deriva el gramo (XAU/MXN ÷ 31.1034768) y el dólar, y los aplica con fuente ORACULO', (
  SELECT o.precio_gramo = round(48892.5 / 31.1034768, 4) AND o.tasa_media = 18.4500
         AND p.precio_gramo = o.precio_gramo AND p.fuente = 'ORACULO' AND p.precio_en = o.observado_en
         AND t.tasa_media = o.tasa_media AND t.fuente = 'ORACULO' AND t.tasa_en = o.observado_en
         AND p.diferencial_pb = 50 AND p.vigencia_cotizacion_seg = 30 AND p.operable
         AND o.recibido_en BETWEEN now() AND clock_timestamp()
    FROM ifpe.observaciones_oraculo o, ifpe.precios_oro p, ifpe.tasas_cambio t
   WHERE p.metal = 'XAU' AND t.moneda = 'USD'));
INSERT INTO r SELECT 'gramo1', to_jsonb(precio_gramo) FROM ifpe.precios_oro WHERE metal = 'XAU';
SELECT pg_temp.debe_fallar('la misma observación otra vez (otra réplica del backend)', ARRAY[
  'SET LOCAL ROLE sc_oraculo',
  $q$INSERT INTO ifpe.observaciones_oraculo (fuente, xau_usd, usd_mxn, xau_mxn, observado_en)
     SELECT 'relevo-prueba', 2650, 18.45, 48892.5, observado_en FROM ifpe.observaciones_oraculo$q$], 'SC_ORACULO_REPETIDO');
SELECT pg_temp.debe_fallar('una anterior a la ya aplicada', pg_temp.observar(2650, 18.45, 48892.5, '4 minutes'),
  'SC_ORACULO_REPETIDO');
SELECT pg_temp.debe_fallar('un salto de más del 10 % frente al precio vigente', pg_temp.observar(3000, 18.45, 55350, '20 seconds'),
  'SC_ORACULO_SALTO');
SELECT pg_temp.debe_fallar('ni del dólar', pg_temp.observar(2420, 20.5, 49610, '20 seconds'), 'SC_ORACULO_SALTO');
SELECT pg_temp.exigir_y_deshacer('pasada la antigüedad máxima, la siguiente observación fresca se acepta aunque salte', ARRAY[
  $q$UPDATE ifpe.precios_oro SET precio_en = clock_timestamp() - interval '10 minutes' WHERE metal = 'XAU'$q$,
  $q$UPDATE ifpe.tasas_cambio SET tasa_en = clock_timestamp() - interval '10 minutes' WHERE moneda = 'USD'$q$]
  || pg_temp.observar(3000, 18.45, 55350, '20 seconds'),
  $q$SELECT precio_gramo = round(55350 / 31.1034768, 4) FROM ifpe.precios_oro WHERE metal = 'XAU'$q$);
SELECT pg_temp.debe_pasar('una observación nueva con un movimiento normal', pg_temp.observar(2655, 18.46, 49011.3, '10 seconds'));
SELECT pg_temp.exigir('dos observaciones en la historia; el precio es el de la última', (
  SELECT count(*) = 2 FROM ifpe.observaciones_oraculo)
  AND (SELECT precio_gramo = round(49011.3 / 31.1034768, 4) FROM ifpe.precios_oro WHERE metal = 'XAU')
  AND (SELECT tasa_media = 18.4600 FROM ifpe.tasas_cambio WHERE moneda = 'USD'));
SELECT pg_temp.debe_pasar('una cotización de oro para Ana (sc_oro)', ARRAY[
  'SET LOCAL ROLE sc_oro',
  format($q$INSERT INTO ifpe.cotizaciones_oro (id, cliente_id) VALUES ('9a000000-0000-0000-0000-000000000037', %L)$q$,
         pg_temp.cli('Ana')),
  'RESET ROLE']);
SELECT pg_temp.exigir('la cotización usa el precio del oráculo', (
  SELECT c.precio_medio = p.precio_gramo AND c.fuente = 'ORACULO' AND c.precio_en = p.precio_en
    FROM ifpe.cotizaciones_oro c, ifpe.precios_oro p
   WHERE c.id = '9a000000-0000-0000-0000-000000000037' AND p.metal = 'XAU'));
SELECT pg_temp.debe_pasar('una cotización de dólares para Ana (sc_divisas)', ARRAY[
  'SET LOCAL ROLE sc_divisas',
  format($q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id) VALUES ('9d000000-0000-0000-0000-000000000037', %L)$q$,
         pg_temp.cli('Ana')),
  'RESET ROLE']);
SELECT pg_temp.exigir('también la del dólar', (
  SELECT tasa_media = 18.4600 AND fuente = 'ORACULO' FROM ifpe.cotizaciones_divisas
   WHERE id = '9d000000-0000-0000-0000-000000000037'));
SELECT pg_temp.debe_fallar('un precio del oráculo vencido no cotiza', ARRAY[
  $q$UPDATE ifpe.precios_oro SET precio_en = clock_timestamp() - interval '10 minutes' WHERE metal = 'XAU'$q$,
  'SET LOCAL ROLE sc_oro',
  format($q$INSERT INTO ifpe.cotizaciones_oro (id, cliente_id) VALUES (gen_random_uuid(), %L)$q$, pg_temp.cli('Ana'))],
  'SC_ORO_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('ni un tipo de cambio vencido', ARRAY[
  $q$UPDATE ifpe.tasas_cambio SET tasa_en = clock_timestamp() - interval '10 minutes' WHERE moneda = 'USD'$q$,
  'SET LOCAL ROLE sc_divisas',
  format($q$INSERT INTO ifpe.cotizaciones_divisas (id, cliente_id) VALUES (gen_random_uuid(), %L)$q$, pg_temp.cli('Ana'))],
  'SC_FX_NO_DISPONIBLE');
SELECT pg_temp.debe_fallar('la historia de precios no se corrige', ARRAY[
  $q$UPDATE ifpe.observaciones_oraculo SET xau_usd = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM ifpe.observaciones_oraculo$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se vacía', ARRAY[$q$TRUNCATE ifpe.observaciones_oraculo$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('sc_oraculo tampoco la corrige', ARRAY[
  'SET LOCAL ROLE sc_oraculo', $q$UPDATE ifpe.observaciones_oraculo SET xau_usd = 1$q$], 'permission denied');

-- -----------------------------------------------------------------------------
-- 2. Beneficiarios controladores y el dictamen de la empresa
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Dorado envía su expediente', pg_temp.expediente());
SELECT pg_temp.debe_pasar('Rosa acepta la representación (ADMIN_TESORERIA)',
  pg_temp.otorgar('Rosa', 'ADMIN_TESORERIA', TRUE) || pg_temp.responder('Rosa', 'ACTIVO'));
SELECT pg_temp.debe_fallar('sin beneficiarios controladores, la empresa no se verifica', pg_temp.dictaminar('VERIFICADA'),
  'SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS');
SELECT pg_temp.exigir('Dorado sigue en revisión y su cuenta sin verificar', (
  SELECT estado = 'EN_REVISION' FROM kyc.empresas_perfil WHERE cliente_id = pg_temp.cli('Dorado'))
  AND (SELECT estatus_kyc = 'PENDIENTE' FROM kyc.clientes WHERE id = pg_temp.cli('Dorado')));
SELECT pg_temp.debe_fallar('un beneficiario sin la sesión de quien lo registra',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60, 'PURR800101MDFRSS09', sesion => 'Carla'),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('ni con la sesión de otra persona',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60, 'PURR800101MDFRSS09', sesion => 'Ana'),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('de nacionalidad mexicana, sin CURP',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60), 'ck_beneficiarios_controladores_curp');
SELECT pg_temp.debe_fallar('una CURP mal formada',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60, 'PURR800101MDF'),
  'beneficiarios_controladores_curp_check');
SELECT pg_temp.debe_fallar('por propiedad, con 0 %',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 0, 'PURR800101MDFRSS09'),
  'ck_beneficiarios_controladores_propiedad');
SELECT pg_temp.debe_fallar('más de 100 % de una sola persona',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 150, 'PURR800101MDFRSS09'),
  'SC_BENEFICIARIOS_CONTROLADORES_PORCENTAJE');
SELECT pg_temp.debe_fallar('una participación negativa',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', -5, 'PURR800101MDFRSS09',
                       mecanismo => 'DERECHOS_DE_VOTO'), 'beneficiarios_controladores_porcentaje_participacion_check');
SELECT pg_temp.debe_fallar('otro mecanismo de control sin describirlo',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 0, 'PURR800101MDFRSS09',
                       mecanismo => 'OTRO'), 'ck_beneficiarios_controladores_otro');
SELECT pg_temp.debe_fallar('sc_kyc no escribe quién lo registró', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$INSERT INTO kyc.beneficiarios_controladores (empresa_id, nombre_completo, curp, nacionalidad, tipo_participacion,
                                                         porcentaje_participacion, mecanismo_control, documento_tipo,
                                                         documento_numero, registrado_por, sesion_id)
            VALUES (%L, 'Rosa Prueba Socia', 'PURR800101MDFRSS09', 'MX', 'DIRECTA', 60, 'PROPIEDAD', 'INE', 'IDMEX1', %L, %L)$q$,
         pg_temp.cli('Dorado'), pg_temp.cli('Olga'), pg_temp.ses('Dorado'))], 'permission denied');
SELECT pg_temp.debe_fallar('ni el cliente los escribe', ARRAY[
  'SET LOCAL ROLE sc_cliente',
  format($q$INSERT INTO kyc.beneficiarios_controladores (empresa_id, nombre_completo, nacionalidad, tipo_participacion,
                                                         porcentaje_participacion, mecanismo_control, documento_tipo,
                                                         documento_numero)
            VALUES (%L, 'Socio Extranjero', 'US', 'DIRECTA', 10, 'PROPIEDAD', 'PASAPORTE', 'P123456')$q$,
         pg_temp.cli('Dorado'))], 'permission denied');
SELECT pg_temp.debe_pasar('Dorado registra a Rosa (60 %, por propiedad) desde su sesión con verificación reforzada',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60, 'PURR800101MDFRSS09'));
SELECT pg_temp.exigir('quedó a nombre de la empresa, con su sesión y la hora de la base de datos', (
  SELECT registrado_por = pg_temp.cli('Dorado') AND sesion_id = pg_temp.ses('Dorado')
         AND registrado_en BETWEEN now() AND clock_timestamp() AND porcentaje_participacion = 60.00
    FROM kyc.beneficiarios_controladores WHERE id = 'b1000000-0000-0000-0000-000000000001')
  AND (SELECT cuantos = 1 AND suma = 60.00 FROM kyc.beneficiarios_vigentes(pg_temp.cli('Dorado')))
  AND NOT EXISTS (SELECT 1 FROM kyc.operaciones_empresa));
SELECT pg_temp.debe_fallar('la misma CURP dos veces',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000002', 'Rosa Prueba Socia', 10, 'PURR800101MDFRSS09'),
  'SC_BENEFICIARIO_CONTROLADOR_DUPLICADO');
SELECT pg_temp.debe_fallar('una participación que sumaría 105 %',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000002', 'Víctor Prueba Socio', 45, 'PUVV750505HDFRCC01'),
  'SC_BENEFICIARIOS_CONTROLADORES_PORCENTAJE');
SELECT pg_temp.debe_pasar('un socio extranjero (40 %, pasaporte, sin CURP) y un consejero sin participación',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000002', 'John Prueba Partner', 40, NULL, nacionalidad => 'US',
                       documento => 'PASAPORTE')
  || pg_temp.beneficiario('b1000000-0000-0000-0000-000000000003', 'Víctor Prueba Consejero', 0, 'PUVV750505HDFRCC01',
                          mecanismo => 'DESIGNACION_ADMINISTRACION'));
SELECT pg_temp.exigir('tres vigentes que suman 100 %', (
  SELECT cuantos = 3 AND suma = 100.00 FROM kyc.beneficiarios_vigentes(pg_temp.cli('Dorado'))));
SELECT pg_temp.debe_fallar('un beneficiario no se corrige', ARRAY[
  $q$UPDATE kyc.beneficiarios_controladores SET porcentaje_participacion = 1$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.beneficiarios_controladores$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('la baja de un beneficiario a nombre de otra empresa',
  pg_temp.baja('b1000000-0000-0000-0000-000000000003', empresa => 'Ana'), 'SC_EMPRESA_INVALIDA');
SELECT pg_temp.debe_fallar('una baja sin la sesión de la empresa', pg_temp.baja('b1000000-0000-0000-0000-000000000003', 'Carla'),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_pasar('antes de verificarse, Dorado da de baja al consejero', pg_temp.baja('b1000000-0000-0000-0000-000000000003'));
SELECT pg_temp.debe_fallar('una baja dos veces', pg_temp.baja('b1000000-0000-0000-0000-000000000003'),
  'bajas_beneficiarios_controladores_pkey');
SELECT pg_temp.debe_fallar('una baja no se corrige', ARRAY[
  $q$UPDATE kyc.bajas_beneficiarios_controladores SET motivo = 'Otro'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.exigir('dos vigentes; la historia conserva al consejero y su baja', (
  SELECT cuantos = 2 AND suma = 100.00 FROM kyc.beneficiarios_vigentes(pg_temp.cli('Dorado')))
  AND (SELECT count(*) = 3 FROM kyc.beneficiarios_controladores WHERE empresa_id = pg_temp.cli('Dorado'))
  AND (SELECT registrado_por = pg_temp.cli('Dorado') FROM kyc.bajas_beneficiarios_controladores));
SELECT pg_temp.debe_pasar('la mesa de KYC verifica el expediente, con sus beneficiarios', pg_temp.dictaminar('VERIFICADA'));
SELECT pg_temp.exigir('Dorado queda VERIFICADO y opera', (
  SELECT estatus_kyc = 'VERIFICADO' FROM kyc.clientes WHERE id = pg_temp.cli('Dorado'))
  AND kyc.puede_operar(pg_temp.cli('Dorado')));
SELECT pg_temp.exigir('la mesa de KYC los lee; la empresa ve los suyos, nadie más', (
  pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.beneficiarios_controladores') = '3'
  AND pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.bajas_beneficiarios_controladores') = '1'
  AND pg_temp.leer(pg_temp.cli('Rosa')::text, 'SELECT count(*)::text FROM kyc.beneficiarios_controladores') = '0'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.beneficiarios_controladores') = '0'
  AND has_table_privilege('sc_kyc_verificador', 'kyc.beneficiarios_controladores', 'SELECT')
  AND NOT has_any_column_privilege('sc_kyc_verificador', 'kyc.beneficiarios_controladores', 'INSERT')));

-- -----------------------------------------------------------------------------
-- 3. Papeles con límites
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('límites para un papel que no es OPERADOR_PAGOS',
  pg_temp.otorgar('Beto', 'AUDITOR_EXTERNO', FALSE, 1000, 1500), 'ck_usuarios_empresa_limites');
SELECT pg_temp.debe_fallar('un límite por operación mayor que el diario',
  pg_temp.otorgar('Ana', 'OPERADOR_PAGOS', FALSE, 2000, 1500), 'ck_usuarios_empresa_limites');
SELECT pg_temp.debe_fallar('un límite de cero', pg_temp.otorgar('Ana', 'OPERADOR_PAGOS', FALSE, 0, 1500),
  'ck_usuarios_empresa_limites');
SELECT pg_temp.debe_pasar('Dorado delega: Ana opera pagos (1 000 por operación, 1 500 al día), Beto audita, Elena opera pagos sin límites',
  pg_temp.otorgar('Ana', 'OPERADOR_PAGOS', FALSE, 1000, 1500) || pg_temp.otorgar('Beto', 'AUDITOR_EXTERNO')
  || pg_temp.otorgar('Elena', 'OPERADOR_PAGOS')
  || pg_temp.responder('Ana', 'ACTIVO') || pg_temp.responder('Beto', 'ACTIVO') || pg_temp.responder('Elena', 'ACTIVO'));
SELECT pg_temp.debe_fallar('los límites de un papel no cambian (se revoca y se otorga otro)', ARRAY[
  format($q$UPDATE kyc.usuarios_empresa SET limite_diario_mxn = 999999 WHERE usuario_id = %L$q$, pg_temp.cli('Ana'))],
  'SC_EMPRESA_INVALIDA');

-- -----------------------------------------------------------------------------
-- 4. Actuar por la empresa: los movimientos
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Dorado, verificada, recibe un depósito SPEI de 100 000', pg_temp.depositar('Dorado', 100000, 'DO0001'));
SELECT pg_temp.debe_pasar('la propia empresa paga 2 000 desde su sesión: sin papel ni bitácora',
  pg_temp.pago(NULL, '7a000000-0000-0000-0000-000000000001', 2000));
SELECT pg_temp.exigir('sin persona fijada no hay bitácora', NOT EXISTS (SELECT 1 FROM kyc.operaciones_empresa));
SELECT pg_temp.debe_fallar('Beto (AUDITOR_EXTERNO) no paga', pg_temp.pago('Beto', '7a000000-0000-0000-0000-000000000002', 10),
  'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('Carla (sin papel) no paga', pg_temp.pago('Carla', '7a000000-0000-0000-0000-000000000002', 10),
  'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('Elena (OPERADOR_PAGOS sin límites) no mueve dinero',
  pg_temp.pago('Elena', '7a000000-0000-0000-0000-000000000002', 10), 'SC_LIMITE_PAPEL_EXCEDIDO');
SELECT pg_temp.debe_fallar('Ana no paga más que su límite por operación (1 200 > 1 000)',
  pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000002', 1200), 'SC_LIMITE_PAPEL_EXCEDIDO');
SELECT pg_temp.debe_fallar('la persona actúa solo por la empresa en que tiene su papel', pg_temp.como('Ana', ARRAY[
  format('SELECT pg_temp.transferir(%L, %L, %L, 10)', '7a000000-0000-0000-0000-000000000002', pg_temp.mxn('Rosa'),
         pg_temp.mxn('Beto'))]), 'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_pasar('Ana paga 800 por Dorado', pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000003', 800));
SELECT pg_temp.exigir('queda en la bitácora: Ana, OPERADOR_PAGOS, el movimiento, 800 y la transacción', (
  SELECT count(*) = 1 AND bool_and(o.usuario_id = pg_temp.cli('Ana') AND o.empresa_id = pg_temp.cli('Dorado')
                                   AND o.rol = 'OPERADOR_PAGOS' AND o.accion = 'MXN_TRANSFERENCIA'
                                   AND o.referencia_id = '7a000000-0000-0000-0000-000000000003' AND o.monto_mxn = 800.00
                                   AND o.txid = txid_current() AND o.papel_id = u.id)
    FROM kyc.operaciones_empresa o JOIN kyc.usuarios_empresa u ON u.usuario_id = o.usuario_id AND u.estado = 'ACTIVO'));
SELECT pg_temp.debe_fallar('con 900 pagados hoy en otra operación, 800 más excederían los 1 500 del día',
  pg_temp.operacion_previa('Ana', 900, 1) || pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000004', 100),
  'SC_LIMITE_PAPEL_EXCEDIDO');
SELECT pg_temp.exigir_y_deshacer('lo de ayer (Ciudad de México) no cuenta', pg_temp.operacion_previa('Ana', 1400, 2, '25 hours')
  || pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000004', 100),
  $q$SELECT count(*) = 3 FROM kyc.operaciones_empresa$q$);
SELECT pg_temp.exigir_y_deshacer('una operación cuenta su cargo mayor: 700 de otra más 800 de esta caben en 1 500',
  pg_temp.operacion_previa('Ana', 700, 3) || pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000004', 500),
  $q$SELECT count(*) = 3 FROM kyc.operaciones_empresa$q$);
SELECT pg_temp.exigir_y_deshacer('lo que paga otra persona no cuenta en el límite de Ana',
  pg_temp.operacion_previa('Rosa', 50000, 4) || pg_temp.pago('Ana', '7a000000-0000-0000-0000-000000000004', 500),
  $q$SELECT count(*) = 3 FROM kyc.operaciones_empresa$q$);
SELECT pg_temp.debe_pasar('Rosa (ADMIN_TESORERIA) paga 20 000: sin límites', pg_temp.pago('Rosa', '7a000000-0000-0000-0000-000000000005', 20000));
SELECT pg_temp.debe_fallar('un abono a la empresa también exige el papel (Beto deposita)', pg_temp.como('Beto',
  pg_temp.depositar('Dorado', 50, 'DO0002')), 'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_pasar('Ana registra un abono: el papel, sin consumir límite', pg_temp.como('Ana',
  pg_temp.depositar('Dorado', 50, 'DO0003')));
SELECT pg_temp.exigir('la bitácora: el pago de Ana, el de Rosa y el abono sin monto', (
  SELECT array_agg(o.accion || ':' || coalesce(o.monto_mxn::text, '-') ORDER BY o.id)
         = ARRAY['MXN_TRANSFERENCIA:800.00', 'MXN_TRANSFERENCIA:20000.00', 'MXN_DEPOSITO:-']
    FROM kyc.operaciones_empresa o));
SELECT pg_temp.exigir('los ledgers del oro y de los dólares tienen la misma guardia', (
  SELECT count(*) = 3 FROM pg_trigger
   WHERE NOT tgisinternal AND tgname IN ('trg_ifpe_tx_papel_empresa', 'trg_ifpe_tx_oro_papel_empresa',
                                        'trg_ifpe_tx_divisas_papel_empresa')));
SELECT pg_temp.debe_fallar('la bitácora no se corrige', ARRAY[
  $q$UPDATE kyc.operaciones_empresa SET monto_mxn = 0$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.operaciones_empresa$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni la escribe un rol de la aplicación', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  format($q$INSERT INTO kyc.operaciones_empresa (empresa_id, usuario_id, papel_id, rol, accion, txid)
            SELECT empresa_id, usuario_id, id, rol, 'MXN_TRANSFERENCIA', 1 FROM kyc.usuarios_empresa LIMIT 1$q$)],
  'permission denied');
SELECT pg_temp.exigir('la empresa ve toda su bitácora; cada persona, lo suyo', (
  pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.operaciones_empresa') = '3'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.operaciones_empresa') = '2'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.operaciones_empresa') = '0'));

-- -----------------------------------------------------------------------------
-- 5. Actuar por la empresa: papeles, beneficiarios y su administrador
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Ana (OPERADOR_PAGOS) no otorga papeles', pg_temp.como('Ana', pg_temp.otorgar('Carla', 'AUDITOR_EXTERNO')),
  'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('ni Beto (AUDITOR_EXTERNO) los revoca', pg_temp.como('Beto', pg_temp.responder('Ana', 'REVOCADO', 'Dorado')),
  'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_pasar('Rosa (ADMIN_TESORERIA) otorga a Carla AUDITOR_EXTERNO por Dorado',
  pg_temp.como('Rosa', pg_temp.otorgar('Carla', 'AUDITOR_EXTERNO')));
SELECT pg_temp.debe_fallar('aceptar un papel es de la persona, no de quien actúa por la empresa',
  pg_temp.como('Rosa', pg_temp.responder('Carla', 'RECHAZADO')), 'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_pasar('Rosa lo revoca', pg_temp.como('Rosa', pg_temp.responder('Carla', 'REVOCADO', 'Dorado')));
SELECT pg_temp.exigir('ambas cosas, en la bitácora a nombre de Rosa', (
  SELECT array_agg(accion ORDER BY id) = ARRAY['PAPEL_OTORGADO', 'PAPEL_REVOCADO'] AND bool_and(usuario_id = pg_temp.cli('Rosa'))
    FROM kyc.operaciones_empresa WHERE accion LIKE 'PAPEL\_%'));
SELECT pg_temp.debe_fallar('Ana no registra beneficiarios', pg_temp.como('Ana',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000004', 'Nueva Prueba Socia', 0, 'PUNN900909MDFRVV02', sesion => 'Ana',
                       mecanismo => 'DERECHOS_DE_VOTO')), 'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('Rosa actúa desde su propia sesión, no desde la de la empresa', pg_temp.como('Rosa',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000004', 'Nueva Prueba Socia', 0, 'PUNN900909MDFRVV02', sesion => 'Dorado',
                       mecanismo => 'DERECHOS_DE_VOTO')), 'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_pasar('Rosa registra una nueva beneficiaria por Dorado desde su sesión', pg_temp.como('Rosa',
  pg_temp.beneficiario('b1000000-0000-0000-0000-000000000004', 'Nueva Prueba Socia', 0, 'PUNN900909MDFRVV02', sesion => 'Rosa',
                       mecanismo => 'DERECHOS_DE_VOTO')));
SELECT pg_temp.exigir('quedó a nombre de Rosa, y en la bitácora', (
  SELECT registrado_por = pg_temp.cli('Rosa') FROM kyc.beneficiarios_controladores WHERE id = 'b1000000-0000-0000-0000-000000000004')
  AND EXISTS (SELECT 1 FROM kyc.operaciones_empresa WHERE accion = 'BENEFICIARIO_ALTA' AND usuario_id = pg_temp.cli('Rosa')
                 AND referencia_id = 'b1000000-0000-0000-0000-000000000004'));
SELECT pg_temp.debe_pasar('verificada, Dorado da de baja a dos de sus tres beneficiarios vigentes',
  pg_temp.baja('b1000000-0000-0000-0000-000000000002') || pg_temp.como('Rosa', pg_temp.baja('b1000000-0000-0000-0000-000000000004', 'Rosa')));
SELECT pg_temp.debe_fallar('pero no al último: una empresa verificada conserva al menos uno',
  pg_temp.baja('b1000000-0000-0000-0000-000000000001'), 'SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS');

-- -----------------------------------------------------------------------------
-- 6. Contratos legales y sus aceptaciones
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('un SHA-256 que no es el del texto',
  pg_temp.publicar('IFPE_CUENTA', '2026-12', $q$now() - interval '1 day'$q$, hash => repeat('0', 64)), 'SC_CONTRATO_INVALIDO');
SELECT pg_temp.debe_fallar('un texto con caracteres de control',
  pg_temp.publicar('IFPE_CUENTA', '2026-12', $q$now() - interval '1 day'$q$,
                   texto => repeat('Cláusula. ', 20) || chr(7)), 'contratos_legales_texto_check');
SELECT pg_temp.debe_fallar('otro contrato', pg_temp.publicar('CREDITO_LIBRE', '2026-12', $q$now()$q$), 'contratos_legales_codigo_check');
SELECT pg_temp.debe_fallar('una versión que no es AAAA-MM', pg_temp.publicar('IFPE_CUENTA', 'v1', $q$now()$q$),
  'contratos_legales_version_check');
SELECT pg_temp.debe_pasar('el dueño del esquema publica la cuenta IFPE 2026-12 (vigente) y 2027-01 (en vigor mañana)',
  pg_temp.publicar('IFPE_CUENTA', '2026-12', $q$now() - interval '1 day'$q$)
  || pg_temp.publicar('IFPE_CUENTA', '2027-01', $q$now() + interval '1 day'$q$));
SELECT pg_temp.exigir('el SHA-256 lo calcula la base de datos sobre el texto en UTF-8; la vigente es 2026-12', (
  SELECT bool_and(hash_contenido = encode(sha256(convert_to(texto, 'UTF8')), 'hex')) AND count(*) = 2
    FROM kyc.contratos_legales)
  AND kyc.contrato_vigente('IFPE_CUENTA') = pg_temp.contrato('IFPE_CUENTA', '2026-12')
  AND kyc.contrato_vigente('SOFOM_MUTUO') IS NULL);
SELECT pg_temp.debe_fallar('una versión nueva entra en vigor después de la anterior',
  pg_temp.publicar('IFPE_CUENTA', '2026-11', $q$now() - interval '2 days'$q$), 'SC_CONTRATO_INVALIDO');
SELECT pg_temp.debe_fallar('ni la misma versión dos veces', pg_temp.publicar('IFPE_CUENTA', '2027-01', $q$now() + interval '2 days'$q$),
  'ux_contratos_legales_version');
SELECT pg_temp.debe_fallar('un contrato publicado no se corrige', ARRAY[
  $q$UPDATE kyc.contratos_legales SET texto = texto || '.'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY[$q$DELETE FROM kyc.contratos_legales$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('ni sc_kyc lo publica', ARRAY['SET LOCAL ROLE sc_kyc']
  || pg_temp.publicar('SOFOM_MUTUO', '2026-12', $q$now()$q$), 'permission denied');

SELECT pg_temp.debe_fallar('aceptar un texto que no es el de la versión',
  pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2026-12', 'Ana', repeat('a', 64)), 'SC_CONTRATO_HASH');
SELECT pg_temp.debe_fallar('sin la verificación reforzada de la sesión', pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2026-12', 'Ana-sin'),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('desde la sesión de otra persona', pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2026-12', 'Beto'),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('una versión que aún no entra en vigor', pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2027-01', 'Ana'),
  'SC_CONTRATO_NO_VIGENTE');
SELECT pg_temp.debe_fallar('sc_kyc no escribe quién aceptó', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  format($q$INSERT INTO kyc.aceptaciones_contratos (cliente_id, contrato_id, hash_contenido, sesion_id, aceptado_por)
            VALUES (%L, %L, %L, %L, %L)$q$, pg_temp.cli('Ana'), pg_temp.contrato('IFPE_CUENTA', '2026-12'),
         pg_temp.hash_de('IFPE_CUENTA', '2026-12'), pg_temp.ses('Ana'), pg_temp.cli('Beto'))], 'permission denied');
SELECT pg_temp.debe_fallar('ni el cliente la escribe', ARRAY[
  'SET LOCAL ROLE sc_cliente',
  format($q$INSERT INTO kyc.aceptaciones_contratos (cliente_id, contrato_id, hash_contenido, sesion_id)
            VALUES (%L, %L, %L, %L)$q$, pg_temp.cli('Ana'), pg_temp.contrato('IFPE_CUENTA', '2026-12'),
         pg_temp.hash_de('IFPE_CUENTA', '2026-12'), pg_temp.ses('Ana'))], 'permission denied');
SELECT pg_temp.debe_pasar('Ana acepta la versión vigente, con el SHA-256 de su texto', pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2026-12', 'Ana'));
SELECT pg_temp.exigir('su aceptación: versión, SHA-256, IP, navegador, sesión y la hora de la base de datos', (
  SELECT a.codigo = 'IFPE_CUENTA' AND a.version = '2026-12' AND a.hash_contenido = c.hash_contenido
         AND a.aceptado_por = pg_temp.cli('Ana') AND a.sesion_id = pg_temp.ses('Ana') AND a.ip = '203.0.113.7'
         AND a.user_agent LIKE 'Mozilla/5.0%' AND a.aceptado_en BETWEEN now() AND clock_timestamp()
    FROM kyc.aceptaciones_contratos a JOIN kyc.contratos_legales c ON c.id = a.contrato_id
   WHERE a.cliente_id = pg_temp.cli('Ana')));
SELECT pg_temp.debe_fallar('la misma versión dos veces', pg_temp.aceptar('Ana', 'IFPE_CUENTA', '2026-12', 'Ana'),
  'ux_aceptaciones_contratos');
SELECT pg_temp.debe_fallar('una aceptación no se corrige', ARRAY[
  $q$UPDATE kyc.aceptaciones_contratos SET ip = '198.51.100.1'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_pasar('un texto de demostración del fideicomiso de oro', pg_temp.publicar('FIDEICOMISO_ORO', '2026-12',
  $q$now() - interval '1 day'$q$, demo => TRUE));
SELECT pg_temp.debe_fallar('un texto de demostración no se acepta sin MODO_DEMO', ARRAY[
  'UPDATE kyc.parametros SET permite_proveedor_simulado = FALSE WHERE id']
  || pg_temp.aceptar('Ana', 'FIDEICOMISO_ORO', '2026-12', 'Ana'), 'SC_CONTRATO_DEMOSTRACION');
SELECT pg_temp.exigir_y_deshacer('con MODO_DEMO, sí', ARRAY['UPDATE kyc.parametros SET permite_proveedor_simulado = TRUE WHERE id']
  || pg_temp.aceptar('Ana', 'FIDEICOMISO_ORO', '2026-12', 'Ana'),
  format($q$SELECT count(*) = 2 FROM kyc.aceptaciones_contratos WHERE cliente_id = %L$q$, pg_temp.cli('Ana')));
SELECT pg_temp.debe_fallar('Ana (OPERADOR_PAGOS) no acepta contratos por Dorado', pg_temp.como('Ana',
  pg_temp.aceptar('Dorado', 'IFPE_CUENTA', '2026-12', 'Ana')), 'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('Rosa, desde la sesión de la empresa', pg_temp.como('Rosa',
  pg_temp.aceptar('Dorado', 'IFPE_CUENTA', '2026-12', 'Dorado')), 'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_pasar('Rosa (ADMIN_TESORERIA) acepta por Dorado desde su sesión', pg_temp.como('Rosa',
  pg_temp.aceptar('Dorado', 'IFPE_CUENTA', '2026-12', 'Rosa')));
SELECT pg_temp.exigir('obliga a Dorado, la aceptó Rosa, y queda en la bitácora', (
  SELECT aceptado_por = pg_temp.cli('Rosa') AND sesion_id = pg_temp.ses('Rosa')
    FROM kyc.aceptaciones_contratos WHERE cliente_id = pg_temp.cli('Dorado'))
  AND EXISTS (SELECT 1 FROM kyc.operaciones_empresa WHERE accion = 'CONTRATO_ACEPTADO' AND usuario_id = pg_temp.cli('Rosa')));
SELECT pg_temp.exigir('cada cliente ve sus aceptaciones; los contratos son de todos', (
  pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.aceptaciones_contratos') = '1'
  AND pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.aceptaciones_contratos') = '1'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.aceptaciones_contratos') = '0'
  AND pg_temp.leer(pg_temp.cli('Beto')::text, 'SELECT count(*)::text FROM kyc.contratos_legales') = '3'));

-- -----------------------------------------------------------------------------
-- 7. Estructura y privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('RLS en las cuatro tablas nuevas del cliente', (
  SELECT count(*) = 4 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relrowsecurity AND format('%s.%s', n.nspname, c.relname) IN (
     'kyc.beneficiarios_controladores', 'kyc.bajas_beneficiarios_controladores', 'kyc.operaciones_empresa',
     'kyc.aceptaciones_contratos')));
SELECT pg_temp.exigir('el login de la aplicación es miembro de sc_oraculo, que solo publica observaciones', (
  pg_has_role(current_user, 'sc_oraculo', 'MEMBER')
  AND has_column_privilege('sc_oraculo', 'ifpe.observaciones_oraculo', 'xau_mxn', 'INSERT')
  AND NOT has_column_privilege('sc_oraculo', 'ifpe.observaciones_oraculo', 'precio_gramo', 'INSERT')
  AND NOT has_any_column_privilege('sc_oraculo', 'ifpe.precios_oro', 'UPDATE')
  AND NOT has_any_column_privilege('sc_oraculo', 'ifpe.tasas_cambio', 'UPDATE')
  AND NOT has_any_column_privilege('sc_oraculo', 'ifpe.observaciones_oraculo', 'UPDATE')
  AND (SELECT array_agg(r.rolname::text ORDER BY r.rolname) = ARRAY['sc_oraculo'] FROM pg_roles r
        WHERE r.rolname LIKE 'sc\_%' AND has_any_column_privilege(r.oid, 'ifpe.observaciones_oraculo', 'INSERT'))));
SELECT pg_temp.exigir('ningún rol de la aplicación llama a las funciones internas', (
  SELECT NOT bool_or(has_function_privilege(r.oid, f, 'EXECUTE'))
    FROM pg_roles r, unnest(ARRAY['kyc.autorizar_por_papel(uuid, text[], text, uuid, numeric)',
                                  'kyc.registrante_beneficiarios(uuid, uuid, uuid, text, uuid)',
                                  'kyc.actor_empresa()', 'kyc.beneficiarios_vigentes(uuid)', 'kyc.contrato_vigente(text)',
                                  'ifpe.fn_validar_observacion_oraculo()', 'kyc.fn_aceptacion_contrato()']) f
   WHERE r.rolname LIKE 'sc\_%'));
SELECT pg_temp.exigir('nadie escribe a mano en la bitácora delegada', (
  SELECT NOT bool_or(has_any_column_privilege(r.oid, 'kyc.operaciones_empresa', 'INSERT'))
    FROM pg_roles r WHERE r.rolname LIKE 'sc\_%'));

\o
\echo tests/db/0037_b2b_rbac_oraculo_y_contratos.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
