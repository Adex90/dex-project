-- =============================================================================
--  Pruebas de la migración 0034 (verificación de CLABE: centavo SPEI + CEP).
--  Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0034_verificacion_clabe.sql
--
--  Lo que la base de datos garantiza por sí sola: una verificación la pide el
--  propio cliente desde su sesión con la ventana de Step-Up abierta, si puede
--  operar, para una CLABE válida, externa y libre, dentro de los máximos (3
--  cuentas activas o en verificación; 5 verificaciones en 24 horas), con el
--  centavo para él desde una cuenta que no es de ningún cliente; cambia solo
--  por su máquina de estados y lo que informa el proveedor se fija una vez;
--  VERIFICADA exige que el titular del CEP sea el cliente (sin acentos,
--  mayúsculas ni signos, con el corte de SPEI a 40 caracteres) y vincula la
--  cuenta en la misma transacción; RECHAZADA_TITULAR, que no lo sea; una cuenta
--  VERIFICACION solo nace de su verificación y una DEMO solo con MODO_DEMO (y
--  solo así recibe retiros); la baja del cliente exige su Step-Up y es
--  definitiva; cada paso queda en la bitácora con el rol que lo dio y avisa a
--  la bóveda; nada se borra; el cliente lee el estado de lo suyo, nunca el
--  nombre que informó el banco. backend/tests/vinculacion.rs cubre la API.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;
\ir comun/fixtures_0040.sql

-- Las sentencias corren en una subtransacción (bloque EXCEPTION); SET
-- CONSTRAINTS ALL IMMEDIATE dispara también las revisiones diferidas.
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

-- Cuántas filas ve sc_cliente con `consulta` como el cliente dado.
CREATE FUNCTION pg_temp.visibles(cliente TEXT, consulta TEXT) RETURNS BIGINT
LANGUAGE plpgsql AS $$
DECLARE
    n BIGINT;
BEGIN
    PERFORM set_config('sc.cliente_actual', cliente, true);
    SET LOCAL ROLE sc_cliente;
    EXECUTE consulta INTO n;
    RESET ROLE;
    PERFORM set_config('sc.cliente_actual', '', true);
    RETURN n;
END
$$;

-- Abre la ventana de Step-Up de una sesión como lo hace el backend (sc_auth).
CREATE FUNCTION pg_temp.verificar(sesion TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_auth',
        format('UPDATE kyc.sesiones SET step_up_valido_hasta = now() WHERE id = %L', sesion),
        'RESET ROLE']
$$;

-- Pide una verificación como backend/src/patrimonio/verificacion.rs (sc_ifpe):
-- la CLABE, la orden del centavo desde la cuenta operativa y quién la pide.
CREATE FUNCTION pg_temp.pedir(id TEXT, cliente TEXT, clabe TEXT, sesion TEXT, beneficiario TEXT, rastreo TEXT,
                              proveedor TEXT DEFAULT 'stp', ordenante TEXT DEFAULT '646180110400000007',
                              ip TEXT DEFAULT '203.0.113.7', dispositivo TEXT DEFAULT 'Chrome on macOS')
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_ifpe',
      format($q$INSERT INTO ifpe.verificaciones_clabe (id, cliente_id, clabe, banco, clave_rastreo, fecha_solicitud,
                    ordenante_nombre, ordenante_clabe, ordenante_rfc_curp, beneficiario_nombre, concepto,
                    referencia_numerica, proveedor, sesion_id, ip, dispositivo)
                VALUES (%L, %L, %L, %L, %L, current_date, 'SYNTHETIC CAPITAL', %L, 'SCA200101AB1', %L,
                        'VERIFICACION DE CUENTA', 34, %L, %L, %L, %L)$q$,
             id, cliente, clabe, substr(clabe, 1, 3), rastreo, ordenante, beneficiario, proveedor, sesion, ip,
             dispositivo),
      'RESET ROLE']
$$;

-- Una sentencia como el despachador o un webhook firmado (sc_spei).
CREATE FUNCTION pg_temp.spei(sentencia TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$ SELECT ARRAY['SET LOCAL ROLE sc_spei', sentencia, 'RESET ROLE'] $$;

-- La versión de la bóveda de una cuenta IFPE.
CREATE FUNCTION pg_temp.version(cuenta UUID) RETURNS BIGINT
LANGUAGE sql AS $$ SELECT version_ordenes FROM ifpe.cuentas WHERE id = cuenta $$;

-- Los eventos de la bitácora de un cliente con un nombre dado.
CREATE FUNCTION pg_temp.eventos(cliente UUID, nombre TEXT) RETURNS BIGINT
LANGUAGE sql AS $$ SELECT count(*) FROM kyc.eventos_autenticacion WHERE cliente_id = cliente AND evento = nombre $$;

-- Un retiro a cuenta propia como lo escribe backend/src/spei/outbound.rs
-- (copiado de tests/db/0016_cuentas_vinculadas.sql).
CREATE FUNCTION pg_temp.retiro(orden TEXT, tx TEXT, cliente TEXT, cuenta TEXT, ordenante_clabe TEXT,
                               vinculada TEXT, clabe TEXT, beneficiario TEXT, monto TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_ifpe',
      format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'SPEI_ENVIADO', %s, %L, %L, jsonb_build_object('cuenta', %L))$q$,
             cliente, monto, tx, 'cli:' || orden, clabe),
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, monto, cuenta),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
             monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia,
                                               referencia_externa)
                VALUES (%L, 'RETIRO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, %L, %L)$q$,
             tx, cuenta, monto, 'cli:' || orden, clabe),
      format($q$INSERT INTO ifpe.spei_outbound (id, cliente_id, cuenta_id, clave_idempotencia, clave_rastreo,
                    fecha_solicitud, ordenante_nombre, ordenante_clabe, banco_receptor, beneficiario_clabe,
                    beneficiario_nombre, monto, concepto, referencia_numerica, tx_retiro_id, cuenta_vinculada_id)
                VALUES (%L, %L, %L, %L, %L, current_date, %L, %L, %L, %L, %L, %s, 'RETIRO A CUENTA PROPIA', 1, %L, %L)$q$,
             orden, cliente, cuenta, 'cli:' || orden, 'SC34' || upper(right(replace(orden, '-', ''), 12)),
             beneficiario, ordenante_clabe, substr(clabe, 1, 3), clabe, beneficiario, monto, tx, vinculada),
      'RESET ROLE']
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana, Beto, Juan Carlos (un nombre de 47 caracteres) y otra Ana Prueba
-- (homónima), verificados; Carla sin KYC. Sus cuentas IFPE (las CLABEs 646 son
-- de Synthetic Capital); la cuenta operativa del centavo es 646180110400000007.
-- Sesiones (sc_auth): 1 Ana con Step-Up; 2 Ana sin él; 3 Beto, 4 Carla, 5 Juan
-- Carlos y 6 la otra Ana, con Step-Up; 7 Ana con Step-Up y después revocada.
-- Sin MODO_DEMO (como producción) hasta la sección de demostración.
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, apellido_materno, email, estatus_kyc,
                          kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana', 'Prueba', NULL, 'ana@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', NULL, 'beto@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('5a000000-0000-0000-0000-00000000005a', 'FISICA', 'Juan Carlos de la Santísima Trinidad', 'Pérez', 'López',
   'juan@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('a2000000-0000-0000-0000-0000000000a2', 'FISICA', 'Ana', 'Prueba', NULL, 'ana.dos@example.mx', 'VERIFICADO', now(),
   'BAJO');
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, nivel_riesgo_pld) VALUES
  ('c0000000-0000-0000-0000-00000000000c', 'FISICA', 'Carla', 'Prueba', 'carla@example.mx', 'BAJO');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020'),
  ('1c000000-0000-0000-0000-00000000001c', 'c0000000-0000-0000-0000-00000000000c', '646180157000000033'),
  ('15000000-0000-0000-0000-00000000005a', '5a000000-0000-0000-0000-00000000005a', '646180157000000059'),
  ('1a200000-0000-0000-0000-0000000000a2', 'a2000000-0000-0000-0000-0000000000a2', '646180157000000062');
UPDATE kyc.parametros SET permite_proveedor_simulado = false;

SELECT pg_temp.debe_pasar('sc_auth abre siete sesiones', ARRAY[
  'SET LOCAL ROLE sc_auth',
  $q$INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
       ('5e000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
        now() + interval '60 minutes', TRUE, 'Chrome on macOS', '203.0.113.7'),
       ('5e000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a',
        now() + interval '60 minutes', TRUE, 'Safari on iPhone', '2001:db8::7'),
       ('5e000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-00000000000b',
        now() + interval '60 minutes', TRUE, 'Firefox on Linux', '198.51.100.3'),
       ('5e000000-0000-0000-0000-000000000004', 'c0000000-0000-0000-0000-00000000000c',
        now() + interval '60 minutes', TRUE, 'Edge on Windows', '198.51.100.4'),
       ('5e000000-0000-0000-0000-000000000005', '5a000000-0000-0000-0000-00000000005a',
        now() + interval '60 minutes', TRUE, 'Chrome on Android', '198.51.100.5'),
       ('5e000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-0000000000a2',
        now() + interval '60 minutes', TRUE, 'Chrome on Windows', '198.51.100.6'),
       ('5e000000-0000-0000-0000-000000000007', 'a0000000-0000-0000-0000-00000000000a',
        now() + interval '60 minutes', TRUE, 'Opera on Linux', '198.51.100.7')$q$,
  'RESET ROLE']
  || pg_temp.verificar('5e000000-0000-0000-0000-000000000001') || pg_temp.verificar('5e000000-0000-0000-0000-000000000003')
  || pg_temp.verificar('5e000000-0000-0000-0000-000000000004') || pg_temp.verificar('5e000000-0000-0000-0000-000000000005')
  || pg_temp.verificar('5e000000-0000-0000-0000-000000000006') || pg_temp.verificar('5e000000-0000-0000-0000-000000000007')
  || ARRAY['SET LOCAL ROLE sc_auth',
           $q$UPDATE kyc.sesiones SET revocada_en = now(), motivo_revocacion = 'REVOCADA'
               WHERE id = '5e000000-0000-0000-0000-000000000007'$q$,
           'RESET ROLE']);

SELECT pg_temp.debe_pasar('depósito SPEI: 5 000 para Beto, como sc_spei', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 5000 WHERE id = '1b000000-0000-0000-0000-00000000001b'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 5000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
     VALUES ('7d000000-0000-0000-0000-000000000001', 'DEPOSITO', '1b000000-0000-0000-0000-00000000001b',
             'e0000000-0000-0000-0000-00000000000e', 5000, 'spei:40012:20261101:DEP1', '40012:20261101:DEP1')$q$,
  $q$INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto,
                                    estado, transaccion_id, origen, raw_payload)
     VALUES ('40012', 'DEP1', '2026-11-01', '646180157000000020', '1b000000-0000-0000-0000-00000000001b', 5000,
             'ABONADO', '7d000000-0000-0000-0000-000000000001', 'WEBHOOK', '{}')$q$,
  'RESET ROLE']);

-- -----------------------------------------------------------------------------
-- Estructura, privilegios, RLS y la comparación del titular
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('RLS en verificaciones, con la política RESTRICTIVE de sc_cliente (0011)', (
  SELECT relrowsecurity FROM pg_class WHERE oid = 'ifpe.verificaciones_clabe'::regclass)
  AND (SELECT count(*) = 1 FROM pg_policies
        WHERE schemaname = 'ifpe' AND tablename = 'verificaciones_clabe' AND policyname = 'solo_del_cliente'
          AND permissive = 'RESTRICTIVE' AND cmd = 'ALL' AND roles = '{sc_cliente}'));

SELECT pg_temp.exigir('sc_ifpe pide (sin elegir estado, resultado ni fechas) y no cambia; sc_spei registra lo del proveedor',
  has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'clabe', 'INSERT')
  AND has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'sesion_id', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'estado', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'titular_devuelto', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'monto_centavos', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'creado_en', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'verificada_en', 'INSERT')
  AND NOT has_any_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'UPDATE')
  AND has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'estado', 'UPDATE')
  AND has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'titular_devuelto', 'UPDATE')
  AND NOT has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'clabe', 'UPDATE')
  AND NOT has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'cliente_id', 'UPDATE')
  AND NOT has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'enviada_en', 'UPDATE')
  AND NOT has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'verificada_en', 'UPDATE')
  AND NOT has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'finalizada_en', 'UPDATE')
  AND NOT has_any_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'INSERT')
  AND NOT has_any_column_privilege('sc_spei', 'ifpe.cuentas_vinculadas', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.cuentas_vinculadas', 'verificacion_id', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.cuentas_vinculadas', 'verificacion_id', 'UPDATE')
  AND has_column_privilege('sc_ifpe', 'ifpe.cuentas_vinculadas', 'baja_sesion_id', 'UPDATE')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.cuentas_vinculadas', 'baja_en', 'UPDATE')
  AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname LIKE 'sc\_%'
                     AND has_table_privilege(r.rolname, 'ifpe.verificaciones_clabe', 'DELETE')));

SELECT pg_temp.exigir('el cliente lee el estado y las fechas, nunca el nombre que informó el banco ni el motivo interno',
  has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'estado', 'SELECT')
  AND has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'finalizada_en', 'SELECT')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'titular_devuelto', 'SELECT')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'motivo_falla', 'SELECT')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'ultimo_error', 'SELECT')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'ordenante_clabe', 'SELECT')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'ip', 'SELECT')
  AND NOT has_any_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'INSERT')
  AND NOT has_any_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'UPDATE'));

SELECT pg_temp.exigir('el titular coincide sin acentos, mayúsculas, signos ni espacios repetidos',
  ifpe.titular_coincide('ANA PRUEBA', 'Ana Prueba')
  AND ifpe.titular_coincide('  ána-prueba ', 'Ana Prueba')
  AND ifpe.titular_coincide('JOSE MARIA NUNEZ IBANEZ', 'José María Núñez Ibáñez')
  AND NOT ifpe.titular_coincide('ANA PRUEBA LOPEZ', 'Ana Prueba')
  AND NOT ifpe.titular_coincide('BETO PRUEBA', 'Ana Prueba'));

SELECT pg_temp.exigir('el corte de SPEI: 39 o 40 caracteres que son el inicio del nombre; nada más corto',
  ifpe.titular_coincide('JUAN CARLOS DE LA SANTISIMA TRINIDAD PER', 'Juan Carlos de la Santísima Trinidad Pérez López')
  AND ifpe.titular_coincide('Juan Carlos de la Santísima Trinidad ', 'Juan Carlos de la Santísima Trinidad Pérez López') IS FALSE
  AND ifpe.titular_coincide('JUAN CARLOS DE LA SANTISIMA TRINIDAD PE', 'Juan Carlos de la Santísima Trinidad Pérez López')
  AND NOT ifpe.titular_coincide('JUAN CARLOS', 'Juan Carlos de la Santísima Trinidad Pérez López')
  AND NOT ifpe.titular_coincide('JUAN CARLOS' || repeat(' ', 30), 'Juan Carlos de la Santísima Trinidad Pérez López')
  AND NOT ifpe.titular_coincide('JUAN CARLOS' || repeat('.', 30), 'Juan Carlos de la Santísima Trinidad Pérez López')
  AND NOT ifpe.titular_coincide('JUAN CARLOS DE LA SANTISIMA TRINIDAD PEX', 'Juan Carlos de la Santísima Trinidad Pérez López'));

SELECT pg_temp.exigir('sin nombre no hay coincidencia (NULL o vacío)',
  ifpe.titular_coincide(NULL, 'Ana Prueba') IS FALSE AND ifpe.titular_coincide('...', '...') IS FALSE
  AND ifpe.titular_coincide('Ana Prueba', NULL) IS FALSE);

SELECT pg_temp.exigir('la bitácora admite los cuatro eventos de vinculación, conserva los 32 anteriores y suma los 4 de 0040', (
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
                      'PERFIL_INVERSIONISTA_ACTUALIZADO', 'CLABE_VERIFICACION_INICIADA', 'CUENTA_VINCULADA',
                      'CLABE_VERIFICACION_RECHAZADA', 'CUENTA_VINCULADA_RETIRADA', 'FACTOR_RETIRO_SOLICITADO',
                      'FACTOR_RETIRO_DECIDIDO', 'FACTOR_RETIRO_CANCELADO', 'FACTOR_RETIRADO']) AS e
   WHERE c.conname = 'ck_eventos_autenticacion_evento' AND c.conrelid = 'kyc.eventos_autenticacion'::regclass)
  AND (SELECT (length(pg_get_constraintdef(c.oid)) - length(replace(pg_get_constraintdef(c.oid), '''::text', '')))
               / length('''::text') = 40
         FROM pg_constraint c
        WHERE c.conname = 'ck_eventos_autenticacion_evento' AND c.conrelid = 'kyc.eventos_autenticacion'::regclass));

-- -----------------------------------------------------------------------------
-- Pedirla: quién, para qué cuenta y con qué centavo
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sin la ventana de Step-Up (la sesión 2 de Ana)', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000002', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('con la sesión de otro cliente (la de Beto)', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000003', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('con una sesión revocada', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000007', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('un cliente sin KYC verificado (Carla) no vincula cuentas', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'c0000000-0000-0000-0000-00000000000c', '012180001212121215',
  '5e000000-0000-0000-0000-000000000004', 'CARLA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTA_VINCULADA_KYC');

SELECT pg_temp.debe_fallar('una CLABE de Synthetic Capital (la de Beto) no es externa', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '646180157000000020',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTA_VINCULADA_PROPIA');

SELECT pg_temp.debe_fallar('ni la cuenta operativa del centavo', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '646180110400000007',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTA_VINCULADA_PROPIA');

SELECT pg_temp.debe_fallar('el centavo no sale de la cuenta de un cliente (la de Ana)', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009', 'stp', '646180157000000017'),
  'SC_VERIFICACION_CLABE_INCOHERENTE: el centavo sale de la cuenta operativa');

SELECT pg_temp.debe_fallar('una CLABE con el dígito verificador equivocado', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121216',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'verificaciones_clabe_clabe_check');

SELECT pg_temp.debe_fallar('el banco no es el de la CLABE', ARRAY[
  $q$INSERT INTO ifpe.verificaciones_clabe (cliente_id, clabe, banco, clave_rastreo, fecha_solicitud, ordenante_nombre,
         ordenante_clabe, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '014', 'SC34VERIF0009', current_date,
             'SYNTHETIC CAPITAL', '646180110400000007', 'ANA PRUEBA', 'VERIFICACION DE CUENTA', 34, 'stp',
             '5e000000-0000-0000-0000-000000000001')$q$], 'ck_verificaciones_clabe_banco');

SELECT pg_temp.debe_fallar('el proveedor simulado fuera de MODO_DEMO', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009', 'simulada'),
  'SC_VERIFICACION_CLABE_SIMULADA');

SELECT pg_temp.debe_fallar('el beneficiario del centavo no es el cliente', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'BETO PRUEBA', 'SC34VERIF0009'),
  'SC_VERIFICACION_CLABE_INCOHERENTE: el beneficiario del centavo es el cliente');

SELECT pg_temp.debe_fallar('sc_ifpe no elige el estado', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.verificaciones_clabe (cliente_id, clabe, banco, estado, clave_rastreo, fecha_solicitud,
         ordenante_nombre, ordenante_clabe, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '012', 'VERIFICADA', 'SC34VERIF0009',
             current_date, 'SYNTHETIC CAPITAL', '646180110400000007', 'ANA PRUEBA', 'VERIFICACION DE CUENTA', 34,
             'stp', '5e000000-0000-0000-0000-000000000001')$q$], 'permission denied');

SELECT pg_temp.debe_fallar('ni el dueño del esquema la crea con resultado', ARRAY[
  $q$INSERT INTO ifpe.verificaciones_clabe (cliente_id, clabe, banco, estado, clave_rastreo, fecha_solicitud,
         ordenante_nombre, ordenante_clabe, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id,
         titular_devuelto, liquidada_en, verificada_en, finalizada_en, enviada_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '012', 'VERIFICADA', 'SC34VERIF0009',
             current_date, 'SYNTHETIC CAPITAL', '646180110400000007', 'ANA PRUEBA', 'VERIFICACION DE CUENTA', 34,
             'stp', '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', now(), now(), now(), now())$q$],
  'SC_VERIFICACION_CLABE_INCOHERENTE: una verificación nace PENDIENTE_ENVIO');

SELECT pg_temp.debe_fallar('el centavo es un centavo', ARRAY[
  $q$INSERT INTO ifpe.verificaciones_clabe (cliente_id, clabe, banco, clave_rastreo, fecha_solicitud, ordenante_nombre,
         ordenante_clabe, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id, monto_centavos)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '012', 'SC34VERIF0009', current_date,
             'SYNTHETIC CAPITAL', '646180110400000007', 'ANA PRUEBA', 'VERIFICACION DE CUENTA', 34, 'stp',
             '5e000000-0000-0000-0000-000000000001', 100)$q$], 'verificaciones_clabe_monto_centavos_check');

CREATE TEMP TABLE antes AS SELECT pg_temp.version('1a000000-0000-0000-0000-00000000001a') AS v;

SELECT pg_temp.debe_pasar('Ana pide verificar su BBVA (…1215) desde su sesión con Step-Up', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0001'));

SELECT pg_temp.exigir('nace PENDIENTE_ENVIO, de un centavo, sin intentos ni resultado, con sus fechas', (
  SELECT estado = 'PENDIENTE_ENVIO' AND monto_centavos = 1 AND banco = '012' AND intentos_envio = 0
         AND creado_en = now() AND actualizado_en = now() AND proximo_intento_en = now()
         AND num_nonnulls(id_proveedor, fecha_operacion, titular_devuelto, motivo_falla, enviada_en, liquidada_en,
                          verificada_en, finalizada_en) = 0
    FROM ifpe.verificaciones_clabe WHERE id = 'f1000000-0000-0000-0000-000000000001'));

SELECT pg_temp.exigir('CLABE_VERIFICACION_INICIADA en la bitácora de Ana, con su sesión, IP, dispositivo y los 4 dígitos', (
  SELECT count(*) = 1 AND bool_and(sesion_id = '5e000000-0000-0000-0000-000000000001' AND ip = '203.0.113.7'
                                   AND dispositivo = 'Chrome on macOS' AND detalle = '1215'
                                   AND registrado_por = 'sc_ifpe')
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'CLABE_VERIFICACION_INICIADA'));

SELECT pg_temp.exigir('pedirla avisa a la bóveda de Ana',
  pg_temp.version('1a000000-0000-0000-0000-00000000001a') = (SELECT v + 1 FROM antes));

SELECT pg_temp.debe_fallar('la misma CLABE otra vez mientras está en verificación', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_VERIFICACION_CLABE_EN_CURSO');

SELECT pg_temp.debe_pasar('Ana pide verificar su Santander (…3437) y su Banamex (…5650)',
  pg_temp.pedir('f1000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a', '014180003434343437',
                '5e000000-0000-0000-0000-000000000001', 'Ana Prueba', 'SC34VERIF0002')
  || pg_temp.pedir('f1000000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-00000000000a', '002180005656565650',
                   '5e000000-0000-0000-0000-000000000001', 'Ána Prueba', 'SC34VERIF0003'));

SELECT pg_temp.debe_fallar('una cuarta: a lo más 3 cuentas activas o en verificación', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '021180007878787871',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTAS_VINCULADAS_LIMITE');

SELECT pg_temp.debe_fallar('la clave de rastreo es única para siempre', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'b0000000-0000-0000-0000-00000000000b', '021180007878787871',
  '5e000000-0000-0000-0000-000000000003', 'BETO PRUEBA', 'SC34VERIF0001'), 'verificaciones_clabe_clave_rastreo_key');

-- -----------------------------------------------------------------------------
-- La máquina de estados (sc_spei: despachador y webhooks firmados)
-- -----------------------------------------------------------------------------
TRUNCATE antes;
INSERT INTO antes SELECT pg_temp.version('1a000000-0000-0000-0000-00000000001a');

SELECT pg_temp.debe_pasar('el despachador reclama el envío (cuenta el intento): sin evento ni aviso', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 1, proximo_intento_en = now() + interval '60 seconds'
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$));

SELECT pg_temp.exigir('reclamar no escribe en la bitácora ni avisa a la bóveda',
  pg_temp.version('1a000000-0000-0000-0000-00000000001a') = (SELECT v FROM antes)
  AND pg_temp.eventos('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_INICIADA') = 3
  AND (SELECT count(*) = 3 FROM kyc.eventos_autenticacion WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a'
                                                            AND evento LIKE 'CLABE%'));

SELECT pg_temp.debe_pasar('el proveedor acepta el centavo: ENVIADA, con su id y fecha de operación', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'ENVIADA', id_proveedor = 'STP0000000101', fecha_operacion = current_date
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$));

SELECT pg_temp.exigir('la base de datos fija cuándo salió', (
  SELECT estado = 'ENVIADA' AND enviada_en = now() AND liquidada_en IS NULL AND finalizada_en IS NULL
    FROM ifpe.verificaciones_clabe WHERE id = 'f1000000-0000-0000-0000-000000000001'));

SELECT pg_temp.debe_fallar('sc_spei no cambia la CLABE (sin privilegio)', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET clabe = '014180003434343437' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'permission denied');

SELECT pg_temp.debe_fallar('ni el dueño del esquema cambia la orden del centavo', ARRAY[
  $q$UPDATE ifpe.verificaciones_clabe SET beneficiario_nombre = 'BETO PRUEBA' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$],
  'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('ni quién la pidió', ARRAY[
  $q$UPDATE ifpe.verificaciones_clabe SET sesion_id = '5e000000-0000-0000-0000-000000000002'
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('el id del proveedor se fija una vez', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET id_proveedor = 'STP0000000999' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('los intentos no bajan', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 0 WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('de PENDIENTE_ENVIO no se salta a VERIFICADA', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'ANA PRUEBA'
      WHERE id = 'f1000000-0000-0000-0000-000000000002'$q$), 'SC_VERIFICACION_CLABE_TRANSICION');

SELECT pg_temp.debe_fallar('un centavo que no salió no se liquida', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET liquidada_en = now() WHERE id = 'f1000000-0000-0000-0000-000000000002'$q$),
  'SC_VERIFICACION_CLABE_TRANSICION');

SELECT pg_temp.debe_fallar('el titular del banco se fija al terminar, no antes', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET titular_devuelto = 'ANA PRUEBA' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('VERIFICADA con el nombre de otra persona', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'BETO PRUEBA'
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$), 'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_fallar('VERIFICADA sin el nombre que informa el banco', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_fallar('RECHAZADA_TITULAR cuando el nombre sí es el del cliente', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'RECHAZADA_TITULAR', titular_devuelto = 'ANA PRUEBA'
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$), 'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_fallar('FALLIDA sin motivo', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'FALLIDA', motivo_falla = '  ' WHERE id = 'f1000000-0000-0000-0000-000000000002'$q$),
  'SC_VERIFICACION_CLABE_FALLA');

SELECT pg_temp.debe_fallar('un motivo sin FALLIDA', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET motivo_falla = 'demora' WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$),
  'SC_VERIFICACION_CLABE_FALLA');

TRUNCATE antes;
INSERT INTO antes SELECT pg_temp.version('1a000000-0000-0000-0000-00000000001a');

SELECT pg_temp.debe_pasar('el CEP trae "ÁNA  PRUEBA" (acento, mayúsculas, doble espacio): VERIFICADA', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'ÁNA  PRUEBA', liquidada_en = now()
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$));

SELECT pg_temp.exigir('la base de datos fija la liquidación, la verificación y el final', (
  SELECT estado = 'VERIFICADA' AND liquidada_en = now() AND verificada_en = now() AND finalizada_en = now()
         AND titular_devuelto = 'ÁNA  PRUEBA' AND motivo_falla IS NULL
    FROM ifpe.verificaciones_clabe WHERE id = 'f1000000-0000-0000-0000-000000000001'));

SELECT pg_temp.exigir('la cuenta queda vinculada en la misma transacción: VERIFICACION, a nombre del expediente', (
  SELECT count(*) = 1 AND bool_and(origen = 'VERIFICACION' AND estado = 'ACTIVA' AND clabe = '012180001212121215'
                                   AND banco = '012' AND titular = 'ANA PRUEBA' AND creado_en = now()
                                   AND cliente_id = 'a0000000-0000-0000-0000-00000000000a')
    FROM ifpe.cuentas_vinculadas WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'));

SELECT pg_temp.exigir('CUENTA_VINCULADA en la bitácora, de sc_spei, sin sesión, IP ni dispositivo', (
  SELECT count(*) = 1 AND bool_and(detalle = '1215' AND registrado_por = 'sc_spei' AND sesion_id IS NULL AND ip IS NULL
                                   AND dispositivo IS NULL)
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'CUENTA_VINCULADA'));

SELECT pg_temp.exigir('VERIFICADA avisa a la bóveda de Ana',
  pg_temp.version('1a000000-0000-0000-0000-00000000001a') > (SELECT v FROM antes));

SELECT pg_temp.debe_fallar('terminada, no cambia más (ni para el dueño del esquema)', ARRAY[
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'FALLIDA', motivo_falla = 'error'
      WHERE id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_VERIFICACION_CLABE_CERRADA');

SELECT pg_temp.debe_fallar('una verificación no se borra', ARRAY[
  $q$DELETE FROM ifpe.verificaciones_clabe WHERE id = 'f1000000-0000-0000-0000-000000000003'$q$],
  'SC_LEDGER_INMUTABLE: DELETE sobre ifpe.verificaciones_clabe');

SELECT pg_temp.debe_fallar('ni se vacía la tabla', ARRAY['TRUNCATE ifpe.verificaciones_clabe CASCADE'],
  'SC_LEDGER_INMUTABLE: TRUNCATE sobre ifpe.verificaciones_clabe');

SELECT pg_temp.debe_pasar('el banco no acepta el centavo a …3437: FALLIDA desde PENDIENTE_ENVIO, con su motivo',
  pg_temp.spei($q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 1, estado = 'FALLIDA',
                    motivo_falla = 'el proveedor rechazó el envío: cuenta inexistente'
                WHERE id = 'f1000000-0000-0000-0000-000000000002'$q$));

SELECT pg_temp.debe_pasar('el CEP de …5650 trae otro titular: RECHAZADA_TITULAR', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 1, estado = 'ENVIADA', id_proveedor = 'STP0000000103'
      WHERE id = 'f1000000-0000-0000-0000-000000000003'$q$)
  || pg_temp.spei($q$UPDATE ifpe.verificaciones_clabe SET estado = 'RECHAZADA_TITULAR', titular_devuelto = 'BETO PRUEBA'
                      WHERE id = 'f1000000-0000-0000-0000-000000000003'$q$));

SELECT pg_temp.exigir('ninguna de las dos vinculó cuenta; cada una escribió CLABE_VERIFICACION_RECHAZADA', (
  SELECT count(*) = 0 FROM ifpe.cuentas_vinculadas WHERE clabe IN ('014180003434343437', '002180005656565650'))
  AND (SELECT array_agg(detalle ORDER BY detalle) = ARRAY['3437', '5650'] AND bool_and(registrado_por = 'sc_spei')
         FROM kyc.eventos_autenticacion
        WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'CLABE_VERIFICACION_RECHAZADA')
  AND (SELECT liquidada_en = now() AND finalizada_en = now() AND verificada_en IS NULL
         FROM ifpe.verificaciones_clabe WHERE id = 'f1000000-0000-0000-0000-000000000003'));

-- Ana: 1 cuenta activa, 3 verificaciones en 24 horas. Dos más llenan los
-- lugares; una de ellas falla y libera uno, pero ya van 5 en 24 horas.
SELECT pg_temp.debe_pasar('Ana pide verificar su HSBC (…7871) y su BanCoppel (…1011)',
  pg_temp.pedir('f1000000-0000-0000-0000-000000000004', 'a0000000-0000-0000-0000-00000000000a', '021180007878787871',
                '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0004')
  || pg_temp.pedir('f1000000-0000-0000-0000-000000000005', 'a0000000-0000-0000-0000-00000000000a', '137180001010101011',
                   '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0005'));

SELECT pg_temp.debe_pasar('…1011 falla (tiempo de espera del CEP agotado)', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'FALLIDA', motivo_falla = 'el CEP no llegó a tiempo'
      WHERE id = 'f1000000-0000-0000-0000-000000000005'$q$));

SELECT pg_temp.debe_fallar('una sexta en 24 horas: a lo más 5 verificaciones por cliente', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '072180002222222224',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_VERIFICACIONES_CLABE_LIMITE');

SELECT pg_temp.debe_fallar('su CLABE ya vinculada no se verifica otra vez', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a0000000-0000-0000-0000-00000000000a', '012180001212121215',
  '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTA_VINCULADA_DUPLICADA');

SELECT pg_temp.debe_fallar('la otra Ana Prueba (homónima) no verifica la CLABE vinculada de Ana', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'a2000000-0000-0000-0000-0000000000a2', '012180001212121215',
  '5e000000-0000-0000-0000-000000000006', 'ANA PRUEBA', 'SC34VERIF0009'), 'SC_CUENTA_VINCULADA_OTRO_CLIENTE');

-- -----------------------------------------------------------------------------
-- El corte de SPEI: un nombre de 47 caracteres llega con 40
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Juan Carlos pide verificar dos cuentas, con su nombre cortado a 40 caracteres',
  pg_temp.pedir('f1000000-0000-0000-0000-000000000007', '5a000000-0000-0000-0000-00000000005a', '012180003333333333',
                '5e000000-0000-0000-0000-000000000005', 'JUAN CARLOS DE LA SANTISIMA TRINIDAD PER', 'SC34VERIF0007')
  || pg_temp.pedir('f1000000-0000-0000-0000-000000000008', '5a000000-0000-0000-0000-00000000005a', '012180004444444440',
                   '5e000000-0000-0000-0000-000000000005', 'JUAN CARLOS DE LA SANTISIMA TRINIDAD PER', 'SC34VERIF0008')
  || pg_temp.spei($q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 1, estado = 'ENVIADA'
                     WHERE id IN ('f1000000-0000-0000-0000-000000000007', 'f1000000-0000-0000-0000-000000000008')$q$));

SELECT pg_temp.debe_pasar('el CEP trae el nombre cortado a 40 caracteres: VERIFICADA', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'JUAN CARLOS DE LA SANTISIMA TRINIDAD PER'
      WHERE id = 'f1000000-0000-0000-0000-000000000007'$q$));

SELECT pg_temp.exigir('su cuenta vinculada lleva el nombre completo del expediente', (
  SELECT titular = 'JUAN CARLOS DE LA SANTÍSIMA TRINIDAD PÉREZ LÓPEZ' AND origen = 'VERIFICACION'
    FROM ifpe.cuentas_vinculadas WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000007'));

SELECT pg_temp.debe_fallar('un nombre corto que es solo el inicio ("JUAN CARLOS") no lo verifica', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'JUAN CARLOS'
      WHERE id = 'f1000000-0000-0000-0000-000000000008'$q$), 'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_fallar('ni rellenado con espacios hasta 40', pg_temp.spei(
  format($q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = %L
             WHERE id = 'f1000000-0000-0000-0000-000000000008'$q$, 'JUAN CARLOS' || repeat(' ', 29) || 'X')),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_pasar('con ese nombre corto es RECHAZADA_TITULAR', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'RECHAZADA_TITULAR', titular_devuelto = 'JUAN CARLOS'
      WHERE id = 'f1000000-0000-0000-0000-000000000008'$q$));

-- -----------------------------------------------------------------------------
-- Una cuenta VERIFICACION solo nace de su verificación; DEMO solo con MODO_DEMO
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('una cuenta VERIFICACION sin verificación (ni el dueño del esquema)', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen)
     VALUES ('b0000000-0000-0000-0000-00000000000b', '072180002222222224', '072', 'Beto Prueba', 'VERIFICACION')$q$],
  'SC_CUENTA_VINCULADA_VERIFICACION');

SELECT pg_temp.debe_fallar('con una verificación RECHAZADA_TITULAR', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '002180005656565650', '002', 'Ana Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000003')$q$], 'SC_CUENTA_VINCULADA_VERIFICACION');

SELECT pg_temp.debe_fallar('con una verificación que sigue en curso', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '021180007878787871', '021', 'Ana Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000004')$q$], 'SC_CUENTA_VINCULADA_VERIFICACION');

SELECT pg_temp.debe_fallar('con la verificación VERIFICADA de otro cliente (Beto con la de Juan Carlos)', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('b0000000-0000-0000-0000-00000000000b', '012180003333333333', '012', 'Beto Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000007')$q$], 'SC_CUENTA_VINCULADA_VERIFICACION');

SELECT pg_temp.debe_fallar('con una verificación VERIFICADA de otra CLABE', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '072180002222222224', '072', 'Ana Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000001')$q$], 'SC_CUENTA_VINCULADA_VERIFICACION');

SELECT pg_temp.debe_fallar('sc_ifpe no elige la verificación de una cuenta', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '012', 'Ana Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000001')$q$], 'permission denied');

SELECT pg_temp.debe_fallar('una cuenta DEMO fuera de MODO_DEMO', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen)
     VALUES ('b0000000-0000-0000-0000-00000000000b', '072180002222222224', '072', 'Beto Prueba', 'DEMO')$q$],
  'SC_CUENTA_VINCULADA_ORIGEN: una cuenta de demostración solo se vincula con MODO_DEMO');

SELECT pg_temp.debe_fallar('una cuenta DEMO no lleva verificación', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('5a000000-0000-0000-0000-00000000005a', '012180004444444440', '012',
             'Juan Carlos de la Santísima Trinidad Pérez López', 'DEMO', 'f1000000-0000-0000-0000-000000000007')$q$],
  'SC_CUENTA_VINCULADA_ORIGEN: una cuenta de demostración no lleva verificación');

SELECT pg_temp.debe_fallar('la verificación de una cuenta no cambia (ni para el dueño del esquema)', ARRAY[
  $q$UPDATE ifpe.cuentas_vinculadas SET verificacion_id = NULL WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$],
  'SC_CUENTA_VINCULADA_INMUTABLE');

-- -----------------------------------------------------------------------------
-- MODO_DEMO: cuentas DEMO y el proveedor simulado
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('el arranque con MODO_DEMO permite el proveedor simulado', ARRAY[
  'UPDATE kyc.parametros SET permite_proveedor_simulado = true']);

SELECT pg_temp.debe_pasar('Beto vincula tres cuentas DEMO (sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (id, cliente_id, clabe, banco, titular, origen) VALUES
       ('cb000000-0000-0000-0000-0000000000b1', 'b0000000-0000-0000-0000-00000000000b', '012180009999999995', '012',
        'BETO PRUEBA', 'DEMO')$q$,
  $q$INSERT INTO ifpe.cuentas_vinculadas (id, cliente_id, clabe, banco, titular, origen) VALUES
       ('cb000000-0000-0000-0000-0000000000b2', 'b0000000-0000-0000-0000-00000000000b', '012180007777777771', '012',
        'BETO PRUEBA', 'DEMO')$q$,
  $q$INSERT INTO ifpe.cuentas_vinculadas (id, cliente_id, clabe, banco, titular, origen) VALUES
       ('cb000000-0000-0000-0000-0000000000b3', 'b0000000-0000-0000-0000-00000000000b', '127180006666666669', '127',
        'BETO PRUEBA', 'DEMO')$q$,
  'RESET ROLE']);

SELECT pg_temp.debe_fallar('una cuarta cuenta activa: a lo más 3 por cliente', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen)
     VALUES ('b0000000-0000-0000-0000-00000000000b', '638180008888888880', '638', 'BETO PRUEBA', 'DEMO')$q$],
  'SC_CUENTAS_VINCULADAS_LIMITE');

SELECT pg_temp.debe_fallar('ni una verificación con los tres lugares ocupados', pg_temp.pedir(
  'f1000000-0000-0000-0000-000000000009', 'b0000000-0000-0000-0000-00000000000b', '638180008888888880',
  '5e000000-0000-0000-0000-000000000003', 'BETO PRUEBA', 'SC34VERIF0009'), 'SC_CUENTAS_VINCULADAS_LIMITE');

SELECT pg_temp.debe_pasar('Beto retira 100 a su cuenta DEMO con MODO_DEMO',
  pg_temp.retiro('0a000000-0000-0000-0000-000000000001', '7a000000-0000-0000-0000-000000000001',
                 'b0000000-0000-0000-0000-00000000000b', '1b000000-0000-0000-0000-00000000001b', '646180157000000020',
                 'cb000000-0000-0000-0000-0000000000b1', '012180009999999995', 'Beto Prueba', '100'));

SELECT pg_temp.debe_pasar('la otra Ana pide verificar su BBVA con el proveedor simulado y sale el centavo',
  pg_temp.pedir('f1000000-0000-0000-0000-00000000000a', 'a2000000-0000-0000-0000-0000000000a2', '012180001234567802',
                '5e000000-0000-0000-0000-000000000006', 'ANA PRUEBA', 'SC34VERIF000A', 'simulada')
  || pg_temp.spei($q$UPDATE ifpe.verificaciones_clabe SET intentos_envio = 1, estado = 'ENVIADA'
                     WHERE id = 'f1000000-0000-0000-0000-00000000000a'$q$));

SELECT pg_temp.debe_pasar('el arranque sin MODO_DEMO vuelve a prohibir lo simulado', ARRAY[
  'UPDATE kyc.parametros SET permite_proveedor_simulado = false']);

SELECT pg_temp.debe_fallar('fuera de MODO_DEMO, una verificación simulada no se verifica', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'VERIFICADA', titular_devuelto = 'ANA PRUEBA'
      WHERE id = 'f1000000-0000-0000-0000-00000000000a'$q$), 'SC_VERIFICACION_CLABE_SIMULADA');

SELECT pg_temp.debe_pasar('se cierra FALLIDA', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET estado = 'FALLIDA', motivo_falla = 'proveedor simulado fuera de MODO_DEMO'
      WHERE id = 'f1000000-0000-0000-0000-00000000000a'$q$));

SELECT pg_temp.debe_fallar('fuera de MODO_DEMO, una cuenta DEMO no recibe retiros',
  pg_temp.retiro('0a000000-0000-0000-0000-000000000002', '7a000000-0000-0000-0000-000000000002',
                 'b0000000-0000-0000-0000-00000000000b', '1b000000-0000-0000-0000-00000000001b', '646180157000000020',
                 'cb000000-0000-0000-0000-0000000000b1', '012180009999999995', 'Beto Prueba', '100'),
  'SC_SPEI_CUENTA_VINCULADA: la orden SC34000000000002 va a una cuenta de demostración');

SELECT pg_temp.debe_pasar('una cuenta VERIFICACION sí (Juan Carlos retira, sin MODO_DEMO)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 500 WHERE id = '15000000-0000-0000-0000-00000000005a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 500 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
     VALUES ('7d000000-0000-0000-0000-000000000002', 'DEPOSITO', '15000000-0000-0000-0000-00000000005a',
             'e0000000-0000-0000-0000-00000000000e', 500, 'spei:40012:20261101:DEP2', '40012:20261101:DEP2')$q$,
  $q$INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto,
                                    estado, transaccion_id, origen, raw_payload)
     VALUES ('40012', 'DEP2', '2026-11-01', '646180157000000059', '15000000-0000-0000-0000-00000000005a', 500,
             'ABONADO', '7d000000-0000-0000-0000-000000000002', 'WEBHOOK', '{}')$q$,
  'RESET ROLE']
  || pg_temp.retiro('0a000000-0000-0000-0000-000000000003', '7a000000-0000-0000-0000-000000000003',
                    '5a000000-0000-0000-0000-00000000005a', '15000000-0000-0000-0000-00000000005a', '646180157000000059',
                    (SELECT id::text FROM ifpe.cuentas_vinculadas WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000007'),
                    '012180003333333333', 'Juan Carlos de la Santisima Trinidad Per', '200'));

-- -----------------------------------------------------------------------------
-- La baja: el cliente, desde su sesión con Step-Up; definitiva
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sc_ifpe no da de baja sin la sesión del cliente', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA' WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$],
  'row-level security policy');

SELECT pg_temp.debe_fallar('con una sesión sin ventana de Step-Up', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA', baja_sesion_id = '5e000000-0000-0000-0000-000000000002'
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('con la sesión de otro cliente', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA', baja_sesion_id = '5e000000-0000-0000-0000-000000000003'
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('con una sesión revocada', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA', baja_sesion_id = '5e000000-0000-0000-0000-000000000007'
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_STEP_UP_REQUERIDO');

SELECT pg_temp.debe_fallar('quién la da de baja, sin la baja', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas SET baja_sesion_id = '5e000000-0000-0000-0000-000000000001'
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_CUENTA_VINCULADA_INMUTABLE');

TRUNCATE antes;
INSERT INTO antes SELECT pg_temp.version('1a000000-0000-0000-0000-00000000001a');

SELECT pg_temp.debe_pasar('Ana retira su cuenta vinculada desde su sesión con Step-Up', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$UPDATE ifpe.cuentas_vinculadas
        SET estado = 'BAJA', baja_sesion_id = '5e000000-0000-0000-0000-000000000001', baja_ip = '203.0.113.7',
            baja_dispositivo = 'Chrome on macOS'
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$,
  'RESET ROLE']);

SELECT pg_temp.exigir('la baja fija su fecha y quién la pidió', (
  SELECT estado = 'BAJA' AND baja_en = now() AND baja_sesion_id = '5e000000-0000-0000-0000-000000000001'
         AND baja_ip = '203.0.113.7' AND baja_dispositivo = 'Chrome on macOS'
    FROM ifpe.cuentas_vinculadas WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'));

SELECT pg_temp.exigir('CUENTA_VINCULADA_RETIRADA en la bitácora de Ana con su sesión, y aviso a la bóveda', (
  SELECT count(*) = 1 AND bool_and(sesion_id = '5e000000-0000-0000-0000-000000000001' AND ip = '203.0.113.7'
                                   AND dispositivo = 'Chrome on macOS' AND detalle = '1215'
                                   AND registrado_por = 'sc_ifpe')
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'CUENTA_VINCULADA_RETIRADA')
  AND pg_temp.version('1a000000-0000-0000-0000-00000000001a') = (SELECT v + 1 FROM antes));

SELECT pg_temp.debe_fallar('la baja es definitiva (no se reactiva)', ARRAY[
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'ACTIVA', baja_en = NULL, baja_sesion_id = NULL, baja_ip = NULL,
            baja_dispositivo = NULL
      WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$], 'SC_CUENTA_VINCULADA_INMUTABLE');

SELECT pg_temp.debe_fallar('ni cambia quién la pidió', ARRAY[
  $q$UPDATE ifpe.cuentas_vinculadas SET baja_ip = '192.0.2.1' WHERE verificacion_id = 'f1000000-0000-0000-0000-000000000001'$q$],
  'SC_CUENTA_VINCULADA_INMUTABLE');

SELECT pg_temp.debe_fallar('su verificación no respalda otra cuenta', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '012180001212121215', '012', 'Ana Prueba', 'VERIFICACION',
             'f1000000-0000-0000-0000-000000000001')$q$], 'cuentas_vinculadas_verificacion_id_key');

SELECT pg_temp.debe_pasar('la institución (dueño del esquema) da de baja una cuenta DEMO de Beto, sin sesión', ARRAY[
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA' WHERE id = 'cb000000-0000-0000-0000-0000000000b3'$q$]);

SELECT pg_temp.exigir('su evento va sin sesión, IP ni dispositivo, con el rol que la dio de baja', (
  SELECT count(*) = 1 AND bool_and(sesion_id IS NULL AND ip IS NULL AND dispositivo IS NULL AND detalle = '6669'
                                   AND registrado_por = current_user)
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b' AND evento = 'CUENTA_VINCULADA_RETIRADA'));

SELECT pg_temp.debe_pasar('con un lugar libre, Beto pide verificar otra cuenta (…8880)', pg_temp.pedir(
  'f1000000-0000-0000-0000-00000000000b', 'b0000000-0000-0000-0000-00000000000b', '638180008888888880',
  '5e000000-0000-0000-0000-000000000003', 'BETO PRUEBA', 'SC34VERIF000B', 'stp', '646180110400000007',
  '198.51.100.3', 'Firefox on Linux'));

-- -----------------------------------------------------------------------------
-- La bitácora: cada rol escribe solo sus eventos
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sc_ifpe no escribe CUENTA_VINCULADA', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'CUENTA_VINCULADA', '7871')$q$], 'row-level security policy');

SELECT pg_temp.debe_fallar('ni una CLABE_VERIFICACION_INICIADA con otro dispositivo', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_INICIADA', '203.0.113.7',
             '5e000000-0000-0000-0000-000000000001', 'Firefox on Linux', '7871')$q$], 'row-level security policy');

SELECT pg_temp.debe_fallar('ni una baja que no hizo', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
     VALUES ('5a000000-0000-0000-0000-00000000005a', 'CUENTA_VINCULADA_RETIRADA', '3333')$q$], 'row-level security policy');

SELECT pg_temp.debe_fallar('sc_spei no escribe CLABE_VERIFICACION_INICIADA', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_INICIADA', '7871')$q$], 'row-level security policy');

SELECT pg_temp.debe_fallar('ni CUENTA_VINCULADA de una verificación en curso', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'CUENTA_VINCULADA', '7871')$q$], 'row-level security policy');

SELECT pg_temp.debe_fallar('ni CLABE_VERIFICACION_RECHAZADA de una verificación VERIFICADA', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
     VALUES ('5a000000-0000-0000-0000-00000000005a', 'CLABE_VERIFICACION_RECHAZADA', '3333')$q$],
  'row-level security policy');

SELECT pg_temp.debe_fallar('ni un evento de la institución con sesión', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, sesion_id, detalle)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_RECHAZADA',
             '5e000000-0000-0000-0000-000000000001', '3437')$q$], 'permission denied');

SELECT pg_temp.exigir('la bitácora de Ana: 5 pedidas, 1 vinculada, 3 rechazadas y 1 baja', (
  pg_temp.eventos('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_INICIADA') = 5
  AND pg_temp.eventos('a0000000-0000-0000-0000-00000000000a', 'CUENTA_VINCULADA') = 1
  AND pg_temp.eventos('a0000000-0000-0000-0000-00000000000a', 'CLABE_VERIFICACION_RECHAZADA') = 3
  AND pg_temp.eventos('a0000000-0000-0000-0000-00000000000a', 'CUENTA_VINCULADA_RETIRADA') = 1));

-- -----------------------------------------------------------------------------
-- sc_cliente: el estado de lo suyo
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana ve sus 5 verificaciones y ninguna otra; Juan Carlos, las suyas; Carla, ninguna',
  pg_temp.visibles('a0000000-0000-0000-0000-00000000000a', 'SELECT count(estado) FROM ifpe.verificaciones_clabe') = 5
  AND pg_temp.visibles('a0000000-0000-0000-0000-00000000000a',
        $q$SELECT count(id) FROM ifpe.verificaciones_clabe WHERE cliente_id <> 'a0000000-0000-0000-0000-00000000000a'$q$) = 0
  AND pg_temp.visibles('5a000000-0000-0000-0000-00000000005a', 'SELECT count(id) FROM ifpe.verificaciones_clabe') = 2
  AND pg_temp.visibles('c0000000-0000-0000-0000-00000000000c', 'SELECT count(id) FROM ifpe.verificaciones_clabe') = 0);

SELECT pg_temp.exigir('sin cliente, sc_cliente no ve ninguna (falla cerrado)',
  pg_temp.visibles('', 'SELECT count(id) FROM ifpe.verificaciones_clabe') = 0);

SELECT pg_temp.debe_fallar('el cliente no lee el nombre que informó el banco', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  'SELECT titular_devuelto FROM ifpe.verificaciones_clabe'], 'permission denied');

SELECT pg_temp.debe_fallar('ni el motivo interno de una falla', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  'SELECT motivo_falla FROM ifpe.verificaciones_clabe'], 'permission denied');

SELECT pg_temp.debe_fallar('sc_cliente no pide verificaciones', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$INSERT INTO ifpe.verificaciones_clabe (cliente_id, clabe, banco, clave_rastreo, fecha_solicitud, ordenante_nombre,
         ordenante_clabe, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '072180002222222224', '072', 'SC34VERIF0009', current_date,
             'SYNTHETIC CAPITAL', '646180110400000007', 'ANA PRUEBA', 'VERIFICACION DE CUENTA', 34, 'stp',
             '5e000000-0000-0000-0000-000000000001')$q$], 'permission denied');

\o
\echo 'tests/db/0034_verificacion_clabe.sql: todas las pruebas pasaron (ROLLBACK)'
ROLLBACK;
