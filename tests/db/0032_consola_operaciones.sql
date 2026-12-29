-- =============================================================================
--  Pruebas de la migración 0032 (la bitácora del personal en las aclaraciones
--  SPEI, para la consola de operaciones). Corren en una transacción que
--  termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0032_consola_operaciones.sql
--
--  Lo que la base de datos garantiza:
--  - cada paso de una aclaración (abrirla y cada cambio de estado) deja un
--    renglón en `ifpe.aclaraciones_pasos`, en la misma transacción, con el
--    estado anterior y el nuevo, la nota vigente, el rol y el operador;
--  - un cambio de estado del operador SPEI (sc_spei) declara a un OPERADOR en
--    `sc.operador_id`: sin él, con un texto que no es un id, con un cliente o
--    con otro rol del personal, se rechaza y nada cambia;
--  - un cambio que la base de datos rechaza (una nota que nombra la
--    prevención de lavado de dinero) no deja paso;
--  - el dueño del esquema cambia sin operador y queda con su usuario;
--  - la bitácora no se cambia, no se borra ni se trunca, ni por el dueño;
--  - solo el operador SPEI y el auditor la leen; ningún rol de la aplicación
--    la escribe, y nadie más ejecuta sus funciones;
--  - la bitácora del cliente sigue sin el personal (0025);
--  - el motivo con que un operador rechaza un expediente KYC (lo lee el
--    cliente) no nombra la prevención de lavado de dinero, ni en inglés; un
--    rechazo sin operador (el proveedor, el dueño del esquema) no cambia.
--  backend/tests/aclaraciones.rs cubre la API (la cola, el detalle y la
--  bitácora con el operador de cada paso); backend/tests/kyc.rs, el expediente
--  para el dictamen y el motivo por la API.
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

-- Cambia una aclaración como sc_spei, declarando `operador` en sc.operador_id
-- (como backend/src/patrimonio/aclaraciones.rs); NULL no declara ninguno. La
-- declaración no sobrevive a la sentencia.
CREATE FUNCTION pg_temp.cambiar(operador TEXT, id TEXT, asignacion TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.operador_id', %L, true)$q$, coalesce(operador, '')),
                 'SET LOCAL ROLE sc_spei',
                 format($q$UPDATE ifpe.aclaraciones_spei SET %s WHERE id = %L$q$, asignacion, id),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;

-- Los pasos de una aclaración, en orden: "anterior>nuevo|operador|rol|nota".
CREATE FUNCTION pg_temp.pasos(aclaracion TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT coalesce(array_agg(coalesce(estado_anterior, '') || '>' || estado_nuevo || '|' || coalesce(operador_id::text, '')
                              || '|' || rol || '|' || coalesce(nota, '') ORDER BY p.id), '{}')
      FROM ifpe.aclaraciones_pasos p WHERE aclaracion_id = aclaracion::uuid
$$;

-- -----------------------------------------------------------------------------
-- Datos: el operador SPEI y una oficial de cumplimiento (personal); Ana
-- verificada, con dos depósitos SPEI y una sesión.
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Operador', 'Spei', 'operador@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0e000000-0000-0000-0000-0000000000e0', 'FISICA', 'Oficial', 'Cumplimiento', 'oficial@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana', 'Prueba', 'ana@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR'),
  ('0e000000-0000-0000-0000-0000000000e0', 'x', 'CUMPLIMIENTO'),
  ('a0000000-0000-0000-0000-00000000000a', 'x', 'CLIENTE');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017');
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5e000000-0000-0000-0000-00000000000a', 'a0000000-0000-0000-0000-00000000000a', now() + interval '60 minutes', FALSE,
   'Chrome on macOS', '203.0.113.7');

SELECT pg_temp.debe_pasar('dos depósitos SPEI de 2 500 para Ana', ARRAY[
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 5000 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 5000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
     SELECT ('7d000000-0000-0000-0000-00000000000' || n)::uuid, 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a',
            'e0000000-0000-0000-0000-00000000000e', 2500, 'spei:40012:' || to_char(current_date, 'YYYYMMDD') || ':DEP' || n,
            '40012:' || to_char(current_date, 'YYYYMMDD') || ':DEP' || n
       FROM generate_series(1, 2) n$q$,
  $q$INSERT INTO ifpe.spei_inbound (id, institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto,
                                    estado, transaccion_id, origen, raw_payload)
     SELECT ('d1000000-0000-0000-0000-00000000000' || n)::uuid, '40012', 'DEP' || n, current_date, '646180157000000017',
            '1a000000-0000-0000-0000-00000000001a', 2500, 'ABONADO', ('7d000000-0000-0000-0000-00000000000' || n)::uuid,
            'WEBHOOK', '{}'
       FROM generate_series(1, 2) n$q$
]);

-- -----------------------------------------------------------------------------
-- Estructura y privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la bitácora la leen solo el operador SPEI y el auditor; ningún rol de la aplicación la escribe', (
  SELECT array_agg(g ORDER BY g COLLATE "C") = ARRAY['sc_auditor:SELECT', 'sc_spei:SELECT']
    FROM (SELECT DISTINCT grantee || ':' || privilege_type AS g
            FROM information_schema.role_table_grants
           WHERE table_schema = 'ifpe' AND table_name = 'aclaraciones_pasos' AND grantee LIKE 'sc\_%') x)
  AND NOT has_table_privilege('sc_cliente', 'ifpe.aclaraciones_pasos', 'SELECT')
  AND NOT has_table_privilege('sc_ifpe', 'ifpe.aclaraciones_pasos', 'SELECT'));

SELECT pg_temp.exigir('nadie de la aplicación ejecuta las funciones de la bitácora ni la del motivo (solo los triggers)',
  NOT has_function_privilege('sc_spei', 'ifpe.operador_declarado()', 'EXECUTE')
  AND NOT has_function_privilege('sc_ifpe', 'ifpe.operador_declarado()', 'EXECUTE')
  AND NOT has_function_privilege('sc_spei', 'ifpe.fn_registrar_paso_aclaracion()', 'EXECUTE')
  AND NOT has_function_privilege('sc_kyc_verificador', 'kyc.fn_motivo_rechazo_neutral()', 'EXECUTE')
  AND NOT has_function_privilege('sc_kyc', 'kyc.fn_motivo_rechazo_neutral()', 'EXECUTE'));

SELECT pg_temp.exigir('la regla del motivo corre después de la transición del expediente y es SECURITY DEFINER', (
  SELECT array_agg(tgname::text ORDER BY tgname COLLATE "C") FROM pg_trigger
   WHERE tgrelid = 'kyc.kyc_perfiles'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 16 = 16)
    = ARRAY['trg_perfiles_actualizado_en', 'trg_perfiles_declaraciones',
            'trg_perfiles_persona_moral',  -- 0036: el expediente biométrico de una persona moral no cambia de estado
            'trg_perfiles_proteger', 'trg_perfiles_zz_motivo_neutral']
  AND (SELECT prosecdef FROM pg_proc WHERE oid = 'kyc.fn_motivo_rechazo_neutral()'::regprocedure));

SELECT pg_temp.exigir('el trigger corre después de los de 0025 y es SECURITY DEFINER', (
  SELECT array_agg(tgname::text ORDER BY tgname COLLATE "C") FROM pg_trigger
   WHERE tgrelid = 'ifpe.aclaraciones_spei'::regclass AND NOT tgisinternal AND tgname LIKE 'trg_aclaraciones_%')
    = ARRAY['trg_aclaraciones_a_validar', 'trg_aclaraciones_b_transicion', 'trg_aclaraciones_c_auditar',
            'trg_aclaraciones_d_avisar', 'trg_aclaraciones_e_pasos', 'trg_aclaraciones_no_borrar',
            'trg_aclaraciones_no_truncate']
  AND (SELECT prosecdef FROM pg_proc WHERE oid = 'ifpe.fn_registrar_paso_aclaracion()'::regprocedure));

-- -----------------------------------------------------------------------------
-- Abrirla: el paso del cliente, sin operador
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Ana abre dos aclaraciones desde su sesión (como sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.aclaraciones_spei (id, cliente_id, spei_inbound_id, motivo, descripcion, clave_idempotencia,
                                          sesion_id, ip, dispositivo)
     VALUES ('ac000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
             'd1000000-0000-0000-0000-000000000001', 'MONTO_INCORRECTO', 'Esperaba 2 600.', 'cli:a:aclaracion-1',
             '5e000000-0000-0000-0000-00000000000a', '203.0.113.7', 'Chrome on macOS'),
            ('ac000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a',
             'd1000000-0000-0000-0000-000000000002', 'NO_RECONOCIDO', NULL, 'cli:a:aclaracion-2',
             '5e000000-0000-0000-0000-00000000000a', '203.0.113.7', 'Chrome on macOS')$q$,
  'RESET ROLE']);

SELECT pg_temp.exigir('abrirla deja su paso: de nada a ABIERTA, sin operador ni nota, con el rol sc_ifpe',
  pg_temp.pasos('ac000000-0000-0000-0000-000000000001') = ARRAY['>ABIERTA||sc_ifpe|']);

-- -----------------------------------------------------------------------------
-- El operador SPEI declara quién es
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('sc_spei sin operador declarado no la cambia',
  pg_temp.cambiar(NULL, 'ac000000-0000-0000-0000-000000000001', $q$estado = 'EN_REVISION'$q$),
  'SC_ACLARACION_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('sc_spei con un texto que no es un id tampoco',
  pg_temp.cambiar('operador@example.mx', 'ac000000-0000-0000-0000-000000000001', $q$estado = 'EN_REVISION'$q$),
  'SC_ACLARACION_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('ni declarando a la clienta',
  pg_temp.cambiar('a0000000-0000-0000-0000-00000000000a', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'EN_REVISION'$q$),
  'SC_ACLARACION_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('ni a otro rol del personal (CUMPLIMIENTO)',
  pg_temp.cambiar('0e000000-0000-0000-0000-0000000000e0', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'EN_REVISION'$q$),
  'SC_ACLARACION_SIN_OPERADOR');
SELECT pg_temp.debe_fallar('ni a un id que no existe',
  pg_temp.cambiar('0f000000-0000-0000-0000-0000000000ff', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'EN_REVISION'$q$),
  'SC_ACLARACION_SIN_OPERADOR');
SELECT pg_temp.exigir('los intentos rechazados no cambiaron nada ni dejaron paso',
  (SELECT estado FROM ifpe.aclaraciones_spei WHERE id = 'ac000000-0000-0000-0000-000000000001') = 'ABIERTA'
  AND pg_temp.pasos('ac000000-0000-0000-0000-000000000001') = ARRAY['>ABIERTA||sc_ifpe|']);

SELECT pg_temp.debe_pasar('el operador la pone EN_REVISION',
  pg_temp.cambiar('0f000000-0000-0000-0000-0000000000f0', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'EN_REVISION'$q$));
SELECT pg_temp.debe_fallar('una nota que nombra la prevención de lavado de dinero se rechaza (0025)',
  pg_temp.cambiar('0f000000-0000-0000-0000-0000000000f0', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'RECHAZADA', nota_resolucion = 'Retenida por una alerta de PLD.'$q$),
  'SC_ACLARACION_NOTA');
SELECT pg_temp.debe_pasar('y la resuelve con una nota neutral',
  pg_temp.cambiar('0f000000-0000-0000-0000-0000000000f0', 'ac000000-0000-0000-0000-000000000001',
                  $q$estado = 'RESUELTA', nota_resolucion = 'El emisor confirmó que envió 2 500; así llegó.'$q$));

SELECT pg_temp.exigir('cada paso con su operador, el rol sc_spei y la nota vigente; la nota rechazada no dejó paso',
  pg_temp.pasos('ac000000-0000-0000-0000-000000000001') = ARRAY[
    '>ABIERTA||sc_ifpe|',
    'ABIERTA>EN_REVISION|0f000000-0000-0000-0000-0000000000f0|sc_spei|',
    'EN_REVISION>RESUELTA|0f000000-0000-0000-0000-0000000000f0|sc_spei|El emisor confirmó que envió 2 500; así llegó.']);

SELECT pg_temp.exigir('la bitácora del cliente sigue sin el personal: sus eventos sin sesión, IP ni dispositivo (0025)', (
  SELECT array_agg(evento ORDER BY id) = ARRAY['ACLARACION_SPEI_ABIERTA', 'ACLARACION_SPEI_EN_REVISION',
                                               'ACLARACION_SPEI_RESUELTA']
         AND bool_and(sesion_id IS NULL AND ip IS NULL AND dispositivo IS NULL) FILTER (WHERE evento <> 'ACLARACION_SPEI_ABIERTA')
    FROM kyc.eventos_autenticacion
   WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND detalle = '1' AND evento LIKE 'ACLARACION\_SPEI\_%'));

SELECT pg_temp.debe_pasar('el operador SPEI lee la bitácora', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$SELECT count(*) FROM ifpe.aclaraciones_pasos$q$,
  'RESET ROLE']);
SELECT pg_temp.debe_fallar('la clienta no (la suya es la bitácora de seguridad)', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$SELECT count(*) FROM ifpe.aclaraciones_pasos$q$], 'permission denied');

-- -----------------------------------------------------------------------------
-- El dueño del esquema (acceso de emergencia): sin operador, con su usuario
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('el dueño del esquema rechaza la otra directamente, sin declarar operador', ARRAY[
  $q$UPDATE ifpe.aclaraciones_spei SET estado = 'RECHAZADA',
            nota_resolucion = 'Tu banco nos confirmó que el depósito es de tu nómina.'
      WHERE id = 'ac000000-0000-0000-0000-000000000002'$q$]);
SELECT pg_temp.exigir('su paso queda sin operador y con el usuario de la sesión',
  pg_temp.pasos('ac000000-0000-0000-0000-000000000002') = ARRAY[
    '>ABIERTA||sc_ifpe|',
    'ABIERTA>RECHAZADA||' || session_user || '|Tu banco nos confirmó que el depósito es de tu nómina.']);

-- -----------------------------------------------------------------------------
-- Inmutable, ni por el dueño
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('la bitácora no se cambia', ARRAY[
  $q$UPDATE ifpe.aclaraciones_pasos SET operador_id = NULL WHERE operador_id IS NOT NULL$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('no se borra', ARRAY[$q$DELETE FROM ifpe.aclaraciones_pasos$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('no se trunca', ARRAY[$q$TRUNCATE ifpe.aclaraciones_pasos$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_fallar('el operador SPEI no la escribe', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$INSERT INTO ifpe.aclaraciones_pasos (aclaracion_id, estado_nuevo, rol)
     VALUES ('ac000000-0000-0000-0000-000000000001', 'ABIERTA', 'sc_spei')$q$], 'permission denied');
SELECT pg_temp.debe_fallar('un paso de apertura no tiene estado anterior', ARRAY[
  $q$INSERT INTO ifpe.aclaraciones_pasos (aclaracion_id, estado_anterior, estado_nuevo, rol)
     VALUES ('ac000000-0000-0000-0000-000000000001', 'EN_REVISION', 'ABIERTA', 'x')$q$], 'ck_pasos_apertura');

-- -----------------------------------------------------------------------------
-- El motivo del rechazo KYC de un operador: lo lee el cliente
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, nivel_riesgo_pld) VALUES
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'PENDIENTE', 'BAJO');

-- Rechaza el expediente de Beto como sc_kyc_verificador, declarando al
-- operador (como backend/src/kyc/dictamen.rs).
CREATE FUNCTION pg_temp.rechazar_kyc(operador TEXT, motivo TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.operador_id', %L, true)$q$, operador),
                 'SET LOCAL ROLE sc_kyc_verificador',
                 format($q$UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = %L
                            WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'$q$, motivo),
                 'RESET ROLE',
                 $q$SELECT set_config('sc.operador_id', '', true)$q$]
$$;

SELECT pg_temp.debe_fallar('un operador no rechaza con un motivo que nombra la prevención de lavado de dinero',
  pg_temp.rechazar_kyc('0f000000-0000-0000-0000-0000000000f0', 'Rechazado por riesgo PLD alto.'), 'SC_KYC_MOTIVO');
SELECT pg_temp.debe_fallar('ni en inglés',
  pg_temp.rechazar_kyc('0f000000-0000-0000-0000-0000000000f0', 'Your file is under compliance review.'), 'SC_KYC_MOTIVO');
SELECT pg_temp.debe_fallar('ni nombrando al cliente como PEP',
  pg_temp.rechazar_kyc('0f000000-0000-0000-0000-0000000000f0', 'Como PEP necesitas otra revisión.'), 'SC_KYC_MOTIVO');
SELECT pg_temp.exigir('el expediente sigue PENDIENTE, sin motivo',
  (SELECT estado_kyc = 'PENDIENTE' AND motivo_rechazo IS NULL
     FROM kyc.kyc_perfiles WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'));
SELECT pg_temp.debe_pasar('con un motivo neutral, sí',
  pg_temp.rechazar_kyc('0f000000-0000-0000-0000-0000000000f0', 'La foto de tu INE no es legible; envía una foto nítida.'));
SELECT pg_temp.exigir('rechazado con su motivo y su operador',
  (SELECT estado_kyc = 'RECHAZADO' AND motivo_rechazo = 'La foto de tu INE no es legible; envía una foto nítida.'
          AND revisado_por = '0f000000-0000-0000-0000-0000000000f0'
     FROM kyc.kyc_perfiles WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'));
SELECT pg_temp.debe_pasar('sin operador (el dueño del esquema) la regla no aplica', ARRAY[
  $q$UPDATE kyc.kyc_perfiles SET estado_kyc = 'PENDIENTE' WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'$q$,
  $q$UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = 'Lista de Personas Bloqueadas (UIF)'
      WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'$q$]);

\o
\echo tests/db/0032_consola_operaciones.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
