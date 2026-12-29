-- =============================================================================
--  Pruebas de la migración 0038 (cuatro ojos en los pagos salientes de una
--  persona moral y la sesión de cada salida). Corren en una transacción que
--  termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0038_four_eyes_and_order_session.sql
--
--  Lo que la base de datos garantiza, aunque el backend se equivoque:
--  - ninguna salida de una empresa sin su solicitud, con otra persona que la
--    aprueba (ADMIN_TESORERIA, en condiciones de operar) desde una sesión suya
--    con verificación reforzada; nunca quien la pidió. La cuenta de la empresa ni
--    pide ni aprueba;
--  - lo que sale es lo que se pidió: importe, destino, concepto y tipo; la copia
--    guardada no cambia y su SHA-256 lo comprueba al pagar;
--  - una solicitud paga una sola vez; rechazada, cancelada, vencida o fallida,
--    ninguna; y no llega APROBADA al COMMIT;
--  - un pago con oro no guarda un máximo de más de 0.5 % sobre lo que se vio;
--  - cada persona que puede aprobar recibe su aviso, y quien pidió, el resultado;
--  - la sesión de una salida es de quien paga o de quien aprueba, con su ventana
--    abierta; las filas sin sesión siguen valiendo y las personas físicas pagan
--    solas;
--  - los ledgers y la reserva siguen cuadrando 1:1.
--  backend/tests/empresa.rs cubre la API y las seis rutas.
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


-- La sesión de Elena, y una de Rosa además de la suya.
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5e000000-0000-0000-0000-0000000000e1', 'e1000000-0000-0000-0000-0000000000e1', now() + interval '60 minutes', TRUE, 'Chrome en macOS', '203.0.113.11'),
  ('5e000000-0000-0000-0000-0000000000ff', 'f0000000-0000-0000-0000-00000000000f', now() + interval '60 minutes', TRUE, 'Safari en iOS', '203.0.113.12');
UPDATE kyc.sesiones SET step_up_valido_hasta = now()
 WHERE id IN ('5e000000-0000-0000-0000-0000000000e1', '5e000000-0000-0000-0000-0000000000ff');
CREATE FUNCTION pg_temp.elena() RETURNS UUID LANGUAGE sql AS $$ SELECT '5e000000-0000-0000-0000-0000000000e1'::uuid $$;

-- Dorado, verificada: Rosa (su representante) y Elena administran la tesorería;
-- Ana opera pagos (1 000 por operación, 1 500 al día); Beto audita.
SELECT pg_temp.debe_pasar('Dorado queda verificada, con sus papeles',
  pg_temp.expediente() || pg_temp.otorgar('Rosa', 'ADMIN_TESORERIA', TRUE) || pg_temp.responder('Rosa', 'ACTIVO')
  || pg_temp.beneficiario('b1000000-0000-0000-0000-000000000001', 'Rosa Prueba Socia', 60, 'PURR800101MDFRSS09')
  || pg_temp.dictaminar('VERIFICADA') || pg_temp.otorgar('Ana', 'OPERADOR_PAGOS', FALSE, 1000, 1500)
  || pg_temp.otorgar('Beto', 'AUDITOR_EXTERNO') || pg_temp.responder('Ana', 'ACTIVO') || pg_temp.responder('Beto', 'ACTIVO'));
SELECT pg_temp.debe_pasar('Dorado recibe 100 000', pg_temp.depositar('Dorado', 100000, 'DO0001'));

-- `actor` (NULL: la cuenta de la empresa) pide pagar `monto` a Rosa (sc_kyc).
CREATE FUNCTION pg_temp.pedir(actor TEXT, clave TEXT, monto TEXT, sesion UUID) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT pg_temp.como(actor, ARRAY['SET LOCAL ROLE sc_kyc',
      format($q$SELECT * FROM kyc.solicitar_pago_empresa(%L, 'TRANSFERENCIA_MXN',
                   jsonb_build_object('clabe', '646180157000000059', 'monto', %L::text, 'concepto', 'PAGO A PROVEEDOR'),
                   %L, %L, %L)$q$, pg_temp.cli('Dorado'), monto, monto, clave, sesion),
      'RESET ROLE'])
$$;
CREATE FUNCTION pg_temp.sol(clave TEXT) RETURNS UUID LANGUAGE sql AS $$
    SELECT id FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = clave
$$;
CREATE FUNCTION pg_temp.estado(clave TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT estado FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = clave
$$;
-- La salida que haría el backend: `maker` es a nombre de quien corre, `aprobador` y `sesion` los de quien aprueba.
CREATE FUNCTION pg_temp.pagar(clave TEXT, tx TEXT, monto NUMERIC, maker TEXT, aprobador TEXT, sesion UUID,
                              destino TEXT DEFAULT 'Rosa') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.pago_empresa', %L, true), set_config('sc.aprobador_empresa', %L, true),
                                  set_config('sc.sesion_actual', %L, true)$q$,
                        coalesce(pg_temp.sol(clave)::text, ''), coalesce(pg_temp.cli(aprobador)::text, ''), coalesce(sesion::text, ''))]
           || pg_temp.como(maker, ARRAY[format('SELECT pg_temp.transferir(%L, %L, %L, %s)', tx, pg_temp.mxn('Dorado'),
                                               pg_temp.mxn(destino), monto)])
           || ARRAY[$q$SELECT set_config('sc.pago_empresa', '', true), set_config('sc.aprobador_empresa', '', true),
                              set_config('sc.sesion_actual', '', true)$q$]
$$;

-- -----------------------------------------------------------------------------
-- 1. Pedir
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sin otra persona que administre la tesorería, nadie aprobaría: no se pide',
  pg_temp.pedir('Rosa', 'p-rosa', '500.00', pg_temp.ses('Rosa')), 'SC_SIN_SEGUNDO_APROBADOR');
SELECT pg_temp.debe_pasar('Elena también administra la tesorería', pg_temp.otorgar('Elena', 'ADMIN_TESORERIA')
  || pg_temp.responder('Elena', 'ACTIVO'));
SELECT pg_temp.debe_fallar('Beto (AUDITOR_EXTERNO) no pide', pg_temp.pedir('Beto', 'p-x', '10.00', pg_temp.ses('Beto')),
  'SC_ROL_EMPRESA_INSUFICIENTE');
SELECT pg_temp.debe_fallar('Ana no pide más que su límite por operación', pg_temp.pedir('Ana', 'p-x', '1000.01', pg_temp.ses('Ana')),
  'SC_LIMITE_PAPEL_EXCEDIDO');
SELECT pg_temp.debe_fallar('ni desde una sesión sin verificación reforzada',
  pg_temp.pedir('Ana', 'p-x', '10.00', pg_temp.ses('Ana-sin')), 'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('ni con la sesión de otra persona', pg_temp.pedir('Ana', 'p-x', '10.00', pg_temp.ses('Rosa')),
  'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('ni sin sesión', pg_temp.pedir('Ana', 'p-x', '10.00', NULL), 'SC_STEP_UP_REQUERIDO');
SELECT pg_temp.debe_fallar('la cuenta de la empresa no pide pagos, ni con su verificación reforzada',
  pg_temp.pedir(NULL, 'p-x', '10.00', pg_temp.ses('Dorado')), 'SC_EMPRESA_NO_PIDE_PAGOS');
SELECT pg_temp.debe_fallar('ni diciendo que actúa por sí misma',
  pg_temp.pedir('Dorado', 'p-x', '10.00', pg_temp.ses('Dorado')), 'SC_EMPRESA_NO_PIDE_PAGOS');
SELECT pg_temp.debe_pasar('Ana pide 800; Rosa, 5 000; Elena, 300',
  pg_temp.pedir('Ana', 'p-ana', '800.00', pg_temp.ses('Ana')) || pg_temp.pedir('Rosa', 'p-rosa', '5000.00', pg_temp.ses('Rosa'))
  || pg_temp.pedir('Elena', 'p-elena', '300.00', pg_temp.elena()));
SELECT pg_temp.exigir('queda pendiente, con quién la pidió, su sesión, su SHA-256 y 24 horas', (
  SELECT estado = 'PENDIENTE' AND creada_por = pg_temp.cli('Ana') AND sesion_creacion_id = pg_temp.ses('Ana')
         AND expira_en = creada_en + interval '24 hours' AND decidida_por IS NULL
         AND huella = encode(sha256(convert_to(jsonb_build_object('empresa', empresa_id, 'tipo', tipo, 'carga', carga)::text,
                                               'UTF8')), 'hex')
    FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-ana'));
SELECT pg_temp.debe_pasar('la misma clave con el mismo pago', pg_temp.pedir('Ana', 'p-ana', '800.00', pg_temp.ses('Ana')));
SELECT pg_temp.exigir('no pide otra vez', (SELECT count(*) = 3 FROM kyc.solicitudes_pago_empresa));
SELECT pg_temp.debe_fallar('la misma clave con otro importe', pg_temp.pedir('Ana', 'p-ana', '900.00', pg_temp.ses('Ana')),
  'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA');
SELECT pg_temp.debe_fallar('la misma clave de otra persona', pg_temp.pedir('Rosa', 'p-ana', '800.00', pg_temp.ses('Rosa')),
  'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA');

-- -----------------------------------------------------------------------------
-- 2. La copia no cambia
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('nadie cambia ' || q[1], ARRAY[
  format('UPDATE kyc.solicitudes_pago_empresa SET %s WHERE clave_idempotencia = %L', q[2], 'p-ana')], 'SC_PAGO_EMPRESA_INMUTABLE')
  FROM (VALUES (ARRAY['el importe', $q$carga = jsonb_set(carga, '{monto}', '"1.00"')$q$]),
               (ARRAY['el SHA-256', $q$huella = repeat('0', 64)$q$]),
               (ARRAY['quién la pidió', format('creada_por = %L', pg_temp.cli('Beto'))]),
               (ARRAY['el vencimiento', $q$expira_en = expira_en + interval '1 day'$q$]),
               (ARRAY['su sesión', format('sesion_creacion_id = %L', pg_temp.ses('Rosa'))])) v (q);
SELECT pg_temp.debe_fallar('no se borra', ARRAY['DELETE FROM kyc.solicitudes_pago_empresa'], 'SC_PAGO_EMPRESA_INMUTABLE');
SELECT pg_temp.debe_fallar('ni se vacía la tabla', ARRAY['TRUNCATE kyc.solicitudes_pago_empresa CASCADE'], 'SC_PAGO_EMPRESA_INMUTABLE');
SELECT pg_temp.debe_fallar('no nace aprobada', ARRAY[
  $q$INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia, creada_por,
                                               sesion_creacion_id, estado)
     SELECT empresa_id, tipo, carga, monto_mxn, 'p-otra', creada_por, sesion_creacion_id, 'APROBADA'
       FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-ana'$q$], 'SC_PAGO_EMPRESA_INMUTABLE');
SELECT pg_temp.debe_fallar('ni la pide la cuenta de la empresa, lo escriba quien lo escriba', ARRAY[
  $q$INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia, creada_por,
                                               sesion_creacion_id)
     SELECT empresa_id, tipo, carga, monto_mxn, 'p-otra', empresa_id, sesion_creacion_id
       FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-ana'$q$], 'ck_pago_empresa_persona');
CREATE FUNCTION pg_temp.con_oro(maximo TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT ARRAY[format($q$INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia,
                                                                     creada_por, sesion_creacion_id)
      VALUES (%L, 'PAGO_ORO_SPEI', jsonb_build_object('clabe', '012180001234567899', 'cuenta_vinculada_id', NULL,
              'beneficiario_nombre', 'Proveedor', 'beneficiario_rfc_curp', NULL, 'monto', '1000.00', 'concepto', 'PAGO',
              'referencia_numerica', 1, 'oro_esperado_mg', '1000.000', 'oro_maximo_mg', %L::text), 1000, 'p-oro', %L, %L)$q$,
      pg_temp.cli('Dorado'), maximo, pg_temp.cli('Ana'), pg_temp.ses('Ana'))]
$$;
SELECT pg_temp.debe_fallar('un pago con oro no guarda un máximo de más de 0.5 %', pg_temp.con_oro('1005.001'), 'ck_pago_empresa_oro_maximo');
SELECT pg_temp.debe_fallar('ni menor que lo que se vio', pg_temp.con_oro('999.999'), 'ck_pago_empresa_oro_maximo');
SELECT pg_temp.exigir_y_deshacer('justo 0.5 % sí', pg_temp.con_oro('1005.000'),
  $q$SELECT count(*) = 1 FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-oro'$q$);
SELECT pg_temp.debe_fallar('ni el dueño del esquema la aprueba a nombre de quien la pidió', ARRAY[
  format($q$UPDATE kyc.solicitudes_pago_empresa SET estado = 'APROBADA', decidida_por = creada_por, cerrada_en = now(),
                   sesion_cierre_id = %L, operacion_id = (SELECT max(id) FROM kyc.operaciones_empresa)
             WHERE clave_idempotencia = 'p-ana'$q$, pg_temp.elena())], 'ck_pago_empresa_cuatro_ojos');
SELECT pg_temp.debe_fallar('ni desde la misma sesión', ARRAY[
  format($q$UPDATE kyc.solicitudes_pago_empresa SET estado = 'APROBADA', decidida_por = %L, cerrada_en = now(),
                   sesion_cierre_id = sesion_creacion_id, operacion_id = (SELECT max(id) FROM kyc.operaciones_empresa)
             WHERE clave_idempotencia = 'p-ana'$q$, pg_temp.cli('Elena'))], 'ck_pago_empresa_sesiones');
SELECT pg_temp.debe_fallar('ni deja una aprobada sin su pago', ARRAY[
  format($q$UPDATE kyc.solicitudes_pago_empresa SET estado = 'APROBADA', decidida_por = %L, cerrada_en = now(),
                   sesion_cierre_id = %L, operacion_id = (SELECT max(id) FROM kyc.operaciones_empresa)
             WHERE clave_idempotencia = 'p-ana'$q$, pg_temp.cli('Elena'), pg_temp.elena())], 'SC_PAGO_EMPRESA_INCOHERENTE');

-- -----------------------------------------------------------------------------
-- 3. Ninguna salida sin su aprobación
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('un pago de la empresa sin solicitud', pg_temp.como('Rosa', ARRAY[
  format('SELECT pg_temp.transferir(%L, %L, %L, 10)', '7a000000-0000-0000-0000-000000000001', pg_temp.mxn('Dorado'), pg_temp.mxn('Beto'))]),
  'SC_APROBACION_REQUERIDA');
SELECT pg_temp.debe_fallar('ni desde la propia sesión de la empresa', pg_temp.como(NULL, ARRAY[
  format('SELECT pg_temp.transferir(%L, %L, %L, 10)', '7a000000-0000-0000-0000-000000000001', pg_temp.mxn('Dorado'), pg_temp.mxn('Beto'))]),
  'SC_APROBACION_REQUERIDA');
SELECT pg_temp.debe_fallar(v.prueba, pg_temp.pagar(v.clave, '7a000000-0000-0000-0000-000000000001', v.monto, v.maker,
                                                   v.aprobador, v.sesion, v.destino), v.patron)
  FROM (VALUES
    ('Rosa no aprueba lo que pidió', 'p-rosa', 5000, 'Rosa', 'Rosa', pg_temp.ses('Rosa'), 'Rosa', 'SC_CUATRO_OJOS'),
    ('ni desde otra de sus sesiones', 'p-rosa', 5000, 'Rosa', 'Rosa', '5e000000-0000-0000-0000-0000000000ff', 'Rosa', 'SC_CUATRO_OJOS'),
    ('ni diciendo que la aprueba Elena con la sesión de Rosa', 'p-rosa', 5000, 'Rosa', 'Elena', pg_temp.ses('Rosa'), 'Rosa', 'SC_STEP_UP_REQUERIDO'),
    ('Ana (OPERADOR_PAGOS) no aprueba', 'p-rosa', 5000, 'Rosa', 'Ana', pg_temp.ses('Ana'), 'Rosa', 'SC_APROBADOR_NO_AUTORIZADO'),
    ('Beto (AUDITOR_EXTERNO) tampoco', 'p-rosa', 5000, 'Rosa', 'Beto', pg_temp.ses('Beto'), 'Rosa', 'SC_APROBADOR_NO_AUTORIZADO'),
    ('la propia empresa no aprueba', 'p-rosa', 5000, 'Rosa', 'Dorado', pg_temp.ses('Dorado'), 'Rosa', 'SC_APROBADOR_NO_AUTORIZADO'),
    ('Elena sin sesión no aprueba', 'p-rosa', 5000, 'Rosa', 'Elena', NULL, 'Rosa', 'SC_STEP_UP_REQUERIDO'),
    ('no sale otro importe', 'p-rosa', 5001, 'Rosa', 'Elena', pg_temp.elena(), 'Rosa', 'SC_PAGO_EMPRESA_INCOHERENTE'),
    ('ni va a otro destino', 'p-rosa', 5000, 'Rosa', 'Elena', pg_temp.elena(), 'Beto', 'SC_PAGO_EMPRESA_INCOHERENTE'),
    ('ni corre a nombre de otra persona (se saltaría los límites de Ana)', 'p-ana', 800, 'Rosa', 'Elena', pg_temp.elena(), 'Rosa', 'SC_PAGO_EMPRESA_INCOHERENTE')
  ) v (prueba, clave, monto, maker, aprobador, sesion, destino, patron);
SELECT pg_temp.exigir('todas siguen pendientes', (
  SELECT count(*) = 3 FROM kyc.solicitudes_pago_empresa WHERE estado = 'PENDIENTE'));

-- -----------------------------------------------------------------------------
-- 4. Aprobar y pagar, una sola vez
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Elena aprueba lo que pidió Ana: 800 a Rosa',
  pg_temp.pagar('p-ana', '7a000000-0000-0000-0000-000000000002', 800, 'Ana', 'Elena', pg_temp.elena()));
SELECT pg_temp.exigir('queda EJECUTADA, ligada al movimiento, a la bitácora y a las dos sesiones', (
  SELECT s.estado = 'EJECUTADA' AND s.decidida_por = pg_temp.cli('Elena') AND s.sesion_cierre_id = pg_temp.elena()
         AND s.transaccion_id = '7a000000-0000-0000-0000-000000000002' AND t.sesion_id = pg_temp.elena()
         AND o.accion = 'PAGO_APROBADO' AND o.usuario_id = pg_temp.cli('Elena') AND o.referencia_id = s.id AND o.monto_mxn IS NULL
    FROM kyc.solicitudes_pago_empresa s JOIN ifpe.transacciones t ON t.id = s.transaccion_id
    JOIN kyc.operaciones_empresa o ON o.id = s.operacion_id WHERE s.clave_idempotencia = 'p-ana'));
SELECT pg_temp.exigir('el cargo cuenta en los límites de Ana, no en los de Elena', (
  SELECT array_agg(usuario_id) = ARRAY[pg_temp.cli('Ana')] FROM kyc.operaciones_empresa WHERE monto_mxn = 800));
SELECT pg_temp.debe_fallar('la misma solicitud no paga otra vez',
  pg_temp.pagar('p-ana', '7a000000-0000-0000-0000-000000000003', 800, 'Ana', 'Elena', pg_temp.elena()), 'SC_PAGO_EMPRESA_NO_PENDIENTE');
SELECT pg_temp.debe_pasar('Rosa aprueba lo que pidió Elena',
  pg_temp.pagar('p-elena', '7a000000-0000-0000-0000-000000000004', 300, 'Elena', 'Rosa', pg_temp.ses('Rosa')));

-- -----------------------------------------------------------------------------
-- 5. Rechazar, cancelar, vencer y fallar
-- -----------------------------------------------------------------------------
CREATE FUNCTION pg_temp.kyc(actor TEXT, sql TEXT) RETURNS TEXT[] LANGUAGE sql AS $$
    SELECT pg_temp.como(actor, ARRAY['SET LOCAL ROLE sc_kyc', sql, 'RESET ROLE'])
$$;
CREATE FUNCTION pg_temp.rechazo(clave TEXT, sesion UUID) RETURNS TEXT LANGUAGE sql AS $$
    SELECT format('SELECT kyc.rechazar_pago_empresa(%L, %L, %L, %L)', pg_temp.sol(clave), pg_temp.cli('Dorado'), sesion, 'No lo reconozco')
$$;
CREATE FUNCTION pg_temp.cancelacion(clave TEXT, sesion UUID) RETURNS TEXT LANGUAGE sql AS $$
    SELECT format('SELECT kyc.cancelar_pago_empresa(%L, %L, %L)', pg_temp.sol(clave), pg_temp.cli('Dorado'), sesion)
$$;
SELECT pg_temp.debe_pasar('más pagos por decidir', pg_temp.pedir('Rosa', 'p-cancela', '40.00', pg_temp.ses('Rosa'))
  || pg_temp.pedir('Rosa', 'p-vence', '50.00', pg_temp.ses('Rosa')) || pg_temp.pedir('Rosa', 'p-falla', '60.00', pg_temp.ses('Rosa')));
SELECT pg_temp.debe_fallar('Rosa no rechaza lo suyo', pg_temp.kyc('Rosa', pg_temp.rechazo('p-rosa', pg_temp.ses('Rosa'))), 'SC_CUATRO_OJOS');
SELECT pg_temp.debe_fallar('ni Ana (OPERADOR_PAGOS) rechaza', pg_temp.kyc('Ana', pg_temp.rechazo('p-rosa', pg_temp.ses('Ana'))), 'SC_APROBADOR_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('ni Elena cancela lo de Rosa', pg_temp.kyc('Elena', pg_temp.cancelacion('p-cancela', pg_temp.elena())), 'SC_PAGO_EMPRESA_AJENO');
SELECT pg_temp.debe_fallar('ni nadie decide sin sesión', pg_temp.kyc(a, q), 'SC_PAGO_EMPRESA_SESION')
  FROM (VALUES ('Elena', pg_temp.rechazo('p-rosa', NULL)), ('Rosa', pg_temp.cancelacion('p-cancela', NULL))) v (a, q);
SELECT pg_temp.debe_pasar('Elena rechaza; Rosa cancela lo suyo', pg_temp.kyc('Elena', pg_temp.rechazo('p-rosa', pg_temp.elena()))
  || pg_temp.kyc('Rosa', pg_temp.cancelacion('p-cancela', pg_temp.ses('Rosa'))));
SELECT pg_temp.debe_pasar('una que se aprobó y no pudo pagarse', pg_temp.kyc('Elena', format(
  'SELECT kyc.registrar_fallo_pago_empresa(%L, %L, %L, %L, %L)', pg_temp.sol('p-falla'), pg_temp.cli('Dorado'), pg_temp.cli('Elena'),
  pg_temp.elena(), 'SALDO_INSUFICIENTE')));
SELECT pg_temp.debe_fallar('no vence antes de su hora', ARRAY[
  $q$UPDATE kyc.solicitudes_pago_empresa SET estado = 'VENCIDA', cerrada_en = now() WHERE clave_idempotencia = 'p-vence'$q$],
  'SC_PAGO_EMPRESA_VENCIDO');
ALTER TABLE kyc.solicitudes_pago_empresa DISABLE TRIGGER trg_pago_empresa_proteger;
UPDATE kyc.solicitudes_pago_empresa SET creada_en = creada_en - interval '1 day', expira_en = expira_en - interval '1 day'
 WHERE clave_idempotencia = 'p-vence';
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
ALTER TABLE kyc.solicitudes_pago_empresa ENABLE TRIGGER trg_pago_empresa_proteger;
SELECT pg_temp.debe_fallar('pasadas 24 horas no se paga, aunque nadie la haya marcado',
  pg_temp.pagar('p-vence', '7a000000-0000-0000-0000-000000000005', 50, 'Rosa', 'Elena', pg_temp.elena()), 'SC_PAGO_EMPRESA_VENCIDO');
SELECT pg_temp.debe_pasar('la tarea la marca', pg_temp.kyc(NULL, 'SELECT kyc.vencer_pagos_empresa()'));
SELECT pg_temp.exigir('cada una con su estado y las sesiones de quien decidió', (
  pg_temp.estado('p-rosa') = 'RECHAZADA' AND pg_temp.estado('p-cancela') = 'CANCELADA' AND pg_temp.estado('p-vence') = 'VENCIDA'
  AND pg_temp.estado('p-falla') = 'FALLIDA'
  AND (SELECT sesion_cierre_id = pg_temp.elena() FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-rosa')
  AND (SELECT sesion_cierre_id = pg_temp.ses('Rosa') FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = 'p-cancela')));
SELECT pg_temp.debe_fallar('ninguna se paga: ' || c, pg_temp.pagar(c, '7a000000-0000-0000-0000-000000000005', m, 'Rosa', 'Elena', pg_temp.elena()),
  'SC_PAGO_EMPRESA_NO_PENDIENTE')
  FROM (VALUES ('p-rosa', 5000), ('p-cancela', 40), ('p-vence', 50), ('p-falla', 60)) v (c, m);

-- -----------------------------------------------------------------------------
-- 6. Los avisos
-- -----------------------------------------------------------------------------
CREATE FUNCTION pg_temp.avisos(n TEXT) RETURNS TEXT LANGUAGE sql AS $$
    SELECT pg_temp.leer(pg_temp.cli(n)::text, $q$
      SELECT coalesce(string_agg(tipo || ':' || trunc(monto), ' ' ORDER BY substr(id, 4)::bigint), '')
        FROM kyc.v_notificaciones WHERE id LIKE 'pe-%' AND categoria = 'TRANSFERENCIAS'
         AND nombre = 'Dorado Comercial, S.A. de C.V.'$q$)
$$;
SELECT pg_temp.exigir('Elena se entera de lo que puede aprobar, y de lo suyo que se pagó; nunca por aprobar lo que ella pidió', (
  pg_temp.avisos('Elena') = 'PAGO_POR_APROBAR:800 PAGO_POR_APROBAR:5000 PAGO_EMPRESA_APROBADO:300 PAGO_POR_APROBAR:40 '
                            'PAGO_POR_APROBAR:50 PAGO_POR_APROBAR:60'));
SELECT pg_temp.exigir('Rosa, además, de que se rechazó, no pudo pagarse y venció lo que pidió; no de lo que canceló', (
  pg_temp.avisos('Rosa') = 'PAGO_POR_APROBAR:800 PAGO_POR_APROBAR:300 PAGO_EMPRESA_RECHAZADO:5000 '
                           'PAGO_EMPRESA_FALLIDO:60 PAGO_EMPRESA_VENCIDO:50'));
SELECT pg_temp.exigir('Ana (OPERADOR_PAGOS), solo de lo que pidió; Beto y la empresa, de nada', (
  pg_temp.avisos('Ana') = 'PAGO_EMPRESA_APROBADO:800' AND pg_temp.avisos('Beto') = '' AND pg_temp.avisos('Dorado') = ''));
SELECT pg_temp.debe_pasar('Ana marca el suyo como leído', ARRAY[
  format($q$SELECT set_config('sc.cliente_actual', %L, true)$q$, pg_temp.cli('Ana')), 'SET LOCAL ROLE sc_kyc',
  format($q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
            VALUES (%L, 'pe-1', now())$q$, pg_temp.cli('Ana')),
  'RESET ROLE', $q$SELECT set_config('sc.cliente_actual', '', true)$q$]);
SELECT pg_temp.debe_fallar('un aviso no cambia', ARRAY['UPDATE kyc.avisos_pago_empresa SET monto_mxn = 1'], 'SC_');
SELECT pg_temp.debe_fallar('ni se borra', ARRAY['DELETE FROM kyc.avisos_pago_empresa'], 'SC_');
SELECT pg_temp.exigir('ningún rol escribe los avisos', (
  SELECT NOT bool_or(has_any_column_privilege(r.oid, 'kyc.avisos_pago_empresa', p)
                     OR has_table_privilege(r.oid, 'kyc.avisos_pago_empresa', 'DELETE'))
    FROM pg_roles r, unnest(ARRAY['INSERT', 'UPDATE']) p WHERE r.rolname LIKE 'sc\_%'));

-- -----------------------------------------------------------------------------
-- 7. Las personas físicas y la sesión de cada salida
-- -----------------------------------------------------------------------------
-- Desde 0040 también la base de datos exige la sesión: aquí ya no la pone el dato de prueba.
DROP TRIGGER aaa_prueba_sesion ON ifpe.transacciones;
SELECT pg_temp.debe_fallar('Rosa no paga 10 sin su sesión', ARRAY[
  format('SELECT pg_temp.transferir(%L, %L, %L, 10)', '7a000000-0000-0000-0000-000000000006', pg_temp.mxn('Rosa'), pg_temp.mxn('Beto'))],
  'ck_ifpe_tx_sesion');
SELECT pg_temp.debe_pasar('paga 20 con su sesión, sin aprobación', ARRAY[
  format($q$SELECT set_config('sc.sesion_actual', %L, true)$q$, pg_temp.ses('Rosa')),
  format('SELECT pg_temp.transferir(%L, %L, %L, 20)', '7a000000-0000-0000-0000-000000000007', pg_temp.mxn('Rosa'), pg_temp.mxn('Beto'))]);
SELECT pg_temp.debe_fallar('no con la sesión de otra persona', ARRAY[
  format($q$SELECT set_config('sc.sesion_actual', %L, true)$q$, pg_temp.ses('Beto')),
  format('SELECT pg_temp.transferir(%L, %L, %L, 20)', '7a000000-0000-0000-0000-000000000008', pg_temp.mxn('Rosa'), pg_temp.mxn('Beto'))],
  'SC_STEP_UP_REQUERIDO');
SELECT set_config('sc.sesion_actual', '', true);
SELECT pg_temp.exigir('cada movimiento con la suya', (
  SELECT array_agg(sesion_id ORDER BY id) = ARRAY[pg_temp.elena(), pg_temp.ses('Rosa'), pg_temp.ses('Rosa')]
    FROM ifpe.transacciones WHERE tipo = 'TRANSFERENCIA'));

-- -----------------------------------------------------------------------------
-- 8. La reserva 1:1, los privilegios y RLS
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la reserva sigue siendo la suma de los saldos', (
  SELECT (SELECT sum(saldo) FROM ifpe.reserva_custodia) = (SELECT sum(saldo_disponible + saldo_bloqueado) FROM ifpe.cuentas)
     AND (SELECT sum(saldo) FROM ifpe.reserva_custodia) = 101000));
SELECT pg_temp.exigir('ningún rol escribe la tabla; solo sc_kyc llama a las funciones de decisión', (
  SELECT NOT bool_or(has_any_column_privilege(r.oid, 'kyc.solicitudes_pago_empresa', p)
                     OR has_table_privilege(r.oid, 'kyc.solicitudes_pago_empresa', 'DELETE'))
    FROM pg_roles r, unnest(ARRAY['INSERT', 'UPDATE']) p WHERE r.rolname LIKE 'sc\_%')
  AND (SELECT array_agg(DISTINCT r.rolname::text) = ARRAY['sc_kyc']
         FROM pg_roles r, unnest(ARRAY['kyc.solicitar_pago_empresa(uuid, text, jsonb, numeric, text, uuid)',
                                       'kyc.rechazar_pago_empresa(uuid, uuid, uuid, text)',
                                       'kyc.cancelar_pago_empresa(uuid, uuid, uuid)',
                                       'kyc.registrar_fallo_pago_empresa(uuid, uuid, uuid, uuid, text)']) f
        WHERE r.rolname LIKE 'sc\_%' AND has_function_privilege(r.oid, f, 'EXECUTE'))
  AND (SELECT NOT bool_or(has_function_privilege(r.oid, f, 'EXECUTE'))
         FROM pg_roles r, unnest(ARRAY['kyc.bloquear_pago_pendiente(uuid, uuid)', 'kyc.exigir_aprobador(uuid, uuid, uuid)',
                                       'kyc.anotar_paso_pago(uuid, uuid, text, uuid)', 'ifpe.fn_salida_autorizada()']) f
        WHERE r.rolname LIKE 'sc\_%'));
SELECT pg_temp.exigir('la empresa ve sus solicitudes; nadie más, ni quien las pidió desde su propia cuenta', (
  pg_temp.leer(pg_temp.cli('Dorado')::text, 'SELECT count(*)::text FROM kyc.solicitudes_pago_empresa') = '6'
  AND pg_temp.leer(pg_temp.cli('Ana')::text, 'SELECT count(*)::text FROM kyc.solicitudes_pago_empresa') = '0'
  AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'kyc.solicitudes_pago_empresa'::regclass)));
SELECT pg_temp.exigir('la sesión de cada salida es opcional y referencia a kyc.sesiones', (
  SELECT count(*) = 4 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.contype = 'f' AND c.convalidated AND c.confrelid = 'kyc.sesiones'::regclass AND a.attname = 'sesion_id'
     AND NOT a.attnotnull AND c.conrelid IN ('ifpe.transacciones'::regclass, 'ifpe.spei_outbound'::regclass,
                                             'ifpe.transferencias_oro'::regclass, 'ifpe.pagos_oro_spei'::regclass)));

\o
\echo tests/db/0038_four_eyes_and_order_session.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
