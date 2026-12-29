-- =============================================================================
--  Pruebas de la migración 0028 (el centro de notificaciones). Corren en una
--  transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0028_centro_notificaciones.sql
--
--  Lo que la base de datos garantiza: `kyc.v_notificaciones` proyecta, sin
--  copiar nada, los objetivos de precio alcanzados, las compras de los planes
--  de ahorro (hechas u omitidas, con un motivo de cara al cliente o
--  NO_DISPONIBLE), los envíos SPEI liquidados, devueltos o rechazados, los
--  depósitos abonados o devueltos (sin causa), cada paso de una aclaración y
--  los cambios de seguridad y de cuenta (un inicio de sesión desde un
--  dispositivo que la cuenta no usó en 180 días, nunca el primero; no las
--  sesiones que cerró un operador), de los últimos 90 días; corre con los
--  privilegios de quien la lee y no lee nada de prevención de lavado de
--  dinero. Lo anterior a la migración cuenta como leído. Las marcas de leído:
--  solo sc_kyc las escribe, solo las del cliente de la transacción, con la
--  hora de la base de datos; no se corrigen; se borran solo fuera del
--  horizonte. Un evento notificable y cada marca avisan por sc_boveda.
--  backend/tests/notificaciones.rs cubre la API y el WebSocket.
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

-- Las notificaciones de un cliente, como las lee él: `id:tipo`, de la más reciente a la más antigua.
CREATE FUNCTION pg_temp.notificaciones(cliente TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT coalesce(pg_temp.leer(cliente, format(
        $q$SELECT array_agg(id || ':' || tipo ORDER BY ocurrida_en DESC, id DESC)::text
             FROM kyc.v_notificaciones WHERE cliente_id = %L$q$, cliente)), '{}')::text[]
$$;

-- Una sentencia como sc_kyc a nombre de `cliente` (como backend/src/notificaciones.rs).
CREATE FUNCTION pg_temp.como_kyc(cliente TEXT, sentencia TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$SELECT set_config('sc.cliente_actual', %L, true)$q$, cliente), 'SET LOCAL ROLE sc_kyc',
                 sentencia, 'RESET ROLE', $q$SELECT set_config('sc.cliente_actual', '', true)$q$]
$$;

-- Un evento de la bitácora, como el dueño del esquema (la prueba elige la hora).
CREATE FUNCTION pg_temp.evento(cliente TEXT, evento TEXT, cuando TEXT DEFAULT 'clock_timestamp()',
                               sesion TEXT DEFAULT NULL, dispositivo TEXT DEFAULT NULL, detalle TEXT DEFAULT NULL)
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format(
        $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, ocurrido_en, sesion_id, dispositivo, detalle)
           VALUES (%L, %L, %L, %s, %L, %L, %L)$q$,
        cliente, evento, CASE WHEN dispositivo IS NULL THEN NULL ELSE '203.0.113.7' END, cuando, sesion, dispositivo,
        detalle)]
$$;

-- El alta de un plan como la hace el backend (sc_mercado).
CREATE FUNCTION pg_temp.alta(id TEXT, cliente TEXT, cuenta TEXT, ticker TEXT, monto TEXT, clave TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_mercado',
        format($q$INSERT INTO mercado.planes_ahorro (id, cliente_id, cuenta_ifpe_id, ticker, monto, frecuencia,
                                                      clave_idempotencia)
                  VALUES (%L, %L, %L, %L, %s, 'SEMANAL', %L)$q$, id, cliente, cuenta, ticker, monto, clave),
        'RESET ROLE']
$$;

-- Una compra del plan, como la escribe el programador (0023).
CREATE FUNCTION pg_temp.compra(plan TEXT, periodo INTEGER, orden TEXT, tx TEXT, cliente TEXT, cuenta TEXT,
                               ticker TEXT, solicitado TEXT, cantidad TEXT, precio TEXT, monto TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_mercado',
        format($q$SELECT ifpe.aml_evaluar(%L, 'SALIDA', 'COMPRA_MERCADO', %s, %L, %L, '{}'::jsonb)$q$,
               cliente, monto, tx, 'plan:' || plan || ':' || periodo),
        format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s WHERE id = %L$q$, monto, cuenta),
        format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
               monto),
        format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, concepto,
                                                   clave_idempotencia, ref_movimiento_espejo)
                  VALUES (%L, 'COMPRA_MERCADO', %L, 'e0000000-0000-0000-0000-00000000000e', %s, %L, %L, %L)$q$,
               tx, cuenta, monto, 'Compra de ' || ticker, 'plan:' || plan || ':' || periodo, orden),
        format($q$INSERT INTO mercado.ordenes (id, cliente_id, cuenta_ifpe_id, ticker, lado, monto_solicitado, cantidad,
                                                precio, monto, fuente_precio, tx_ifpe_id, clave_idempotencia)
                  VALUES (%L, %L, %L, %L, 'COMPRA', %s, %s, %s, %s, 'SIMULADO', %L, %L)$q$,
               orden, cliente, cuenta, ticker, solicitado, cantidad, precio, monto, tx, 'plan:' || plan || ':' || periodo),
        format($q$UPDATE mercado.planes_ahorro SET ultimo_resultado = 'EJECUTADA', motivo = NULL, ultima_orden_id = %L
                  WHERE id = %L$q$, orden, plan),
        'RESET ROLE']
$$;

-- Una compra omitida, con el código de la regla que la impidió.
CREATE FUNCTION pg_temp.omision(plan TEXT, motivo TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'SET LOCAL ROLE sc_mercado',
        format($q$UPDATE mercado.planes_ahorro SET ultimo_resultado = 'OMITIDA', motivo = %L, ultima_orden_id = NULL
                  WHERE id = %L$q$, motivo, plan),
        'RESET ROLE']
$$;

-- Como si ya hubiera llegado la compra siguiente (aquí `now()` no avanza).
CREATE FUNCTION pg_temp.vencer(plan TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
        'ALTER TABLE mercado.planes_ahorro DISABLE TRIGGER trg_planes_b_transicion',
        format($q$UPDATE mercado.planes_ahorro SET proxima_ejecucion_en = now() WHERE id = %L$q$, plan),
        'ALTER TABLE mercado.planes_ahorro ENABLE TRIGGER trg_planes_b_transicion']
$$;

-- Una orden SPEI de Ana a su BBVA vinculada (como el retiro, backend/src/patrimonio): queda PENDIENTE.
CREATE FUNCTION pg_temp.retiro(orden TEXT, tx TEXT, rastreo TEXT, monto TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_ifpe',
      format($q$SELECT ifpe.aml_evaluar('a0000000-0000-0000-0000-00000000000a', 'SALIDA', 'SPEI_ENVIADO', %s, %L,
                                         %L, jsonb_build_object('cuenta', '012180001234567899'))$q$,
             monto, tx, 'cli:' || orden),
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible - %s
                 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo - %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
             monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_origen_id, reserva_id, monto, clave_idempotencia,
                                                 referencia_externa)
                VALUES (%L, 'RETIRO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
                        %s, %L, '012180001234567899')$q$, tx, monto, 'cli:' || orden),
      format($q$INSERT INTO ifpe.spei_outbound (id, cliente_id, cuenta_id, clave_idempotencia, clave_rastreo,
                                                 fecha_solicitud, ordenante_nombre, ordenante_clabe, banco_receptor,
                                                 beneficiario_clabe, beneficiario_nombre, monto, concepto,
                                                 referencia_numerica, tx_retiro_id, cuenta_vinculada_id)
                VALUES (%L, 'a0000000-0000-0000-0000-00000000000a', '1a000000-0000-0000-0000-00000000001a', %L, %L,
                        current_date, 'Ana Prueba', '646180157000000017', '012', '012180001234567899', 'Ana Prueba',
                        %s, 'RETIRO A CUENTA PROPIA', 1, %L, 'ca000000-0000-0000-0000-0000000000a1')$q$,
             orden, 'cli:' || orden, rastreo, monto, tx),
      'RESET ROLE']
$$;

-- Una sentencia de backend/src/spei/outbound.rs sobre una orden, como sc_spei.
CREATE FUNCTION pg_temp.como_spei(sentencia TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$ SELECT ARRAY['SET LOCAL ROLE sc_spei', sentencia, 'RESET ROLE'] $$;

-- El reembolso de una orden que regresó (backend/src/spei/outbound.rs, reembolsar), como sc_spei.
CREATE FUNCTION pg_temp.reembolso(orden TEXT, tx TEXT, estado TEXT, monto TEXT, motivo TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_spei',
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s
                 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
             monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia,
                                                 referencia_externa)
                VALUES (%L, 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e',
                        %s, %L, %L)$q$, tx, monto, 'spei-reverso:' || orden, 'devolucion:' || orden),
      format($q$UPDATE ifpe.spei_outbound SET estado = %L, tx_reverso_id = %L, causa_devolucion = 3, motivo = %L,
                       revision_manual = FALSE, finalizada_en = now()
                 WHERE id = %L$q$, estado, tx, motivo, orden),
      'RESET ROLE']
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana y Beto verificados, con su bóveda; la reserva; sesiones de Ana
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana',  'Prueba', 'ana@example.mx',  'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', 'beto@example.mx', 'VERIFICADO', now(), 'ALTO');
-- El operador SPEI: declara quién es al cambiar una aclaración (0032).
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, nivel_riesgo_pld) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Operador', 'Spei', 'operador@example.mx', 'BAJO');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020');
INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
  ('5a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a', now() + interval '1 hour', TRUE,
   'Chrome on macOS', '203.0.113.7'),
  ('5b000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-00000000000b', now() + interval '1 hour', FALSE,
   'Safari on iPhone', '198.51.100.4');

-- -----------------------------------------------------------------------------
-- 1. Estructura, privilegios y RLS
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('la vista corre con los privilegios de quien la lee (security_invoker)', (
  SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'kyc.v_notificaciones'::regclass));
SELECT pg_temp.exigir('solo sc_cliente lee la vista', (
  SELECT array_agg(DISTINCT grantee::text) = ARRAY['sc_cliente']
    FROM information_schema.role_table_grants
   WHERE table_schema = 'kyc' AND table_name = 'v_notificaciones' AND grantee LIKE 'sc\_%'));
SELECT pg_temp.exigir('la vista no lee ninguna tabla de prevención de lavado de dinero, ni el expediente del cliente', (
  SELECT bool_and(format('%s.%s', table_schema, table_name) IN (
           'mercado.alertas_precio', 'mercado.eventos_plan', 'mercado.planes_ahorro', 'mercado.ordenes',
           'ifpe.spei_outbound', 'ifpe.spei_inbound', 'ifpe.cuentas', 'ifpe.aclaraciones_spei',
           'kyc.eventos_autenticacion', 'kyc.notificaciones_leidas',
           -- Los pagos de una empresa (0038): empresa, importe y resultado, sin el motivo de una falla.
           'kyc.avisos_pago_empresa'))
     AND count(*) = 11
    FROM information_schema.view_table_usage WHERE view_schema = 'kyc' AND view_name = 'v_notificaciones'));
SELECT pg_temp.exigir('ni la causa o el motivo de una devolución, la nota o la descripción de una aclaración, el estado de la cuenta o quién registró', (
  SELECT NOT bool_or(format('%s.%s.%s', table_schema, table_name, column_name) IN (
           'ifpe.spei_outbound.causa_devolucion', 'ifpe.spei_outbound.motivo', 'ifpe.spei_outbound.ultimo_error',
           'ifpe.spei_inbound.causa_devolucion', 'ifpe.spei_inbound.motivo', 'ifpe.spei_inbound.raw_payload',
           'ifpe.spei_inbound.rfc_curp_ordenante', 'ifpe.aclaraciones_spei.nota_resolucion',
           'ifpe.aclaraciones_spei.descripcion', 'ifpe.aclaraciones_spei.motivo', 'ifpe.cuentas.estado',
           'kyc.eventos_autenticacion.registrado_por'))
    FROM information_schema.view_column_usage WHERE view_schema = 'kyc' AND view_name = 'v_notificaciones'));

SELECT pg_temp.exigir('RLS activa en las marcas: abierta para los roles con privilegios, RESTRICTIVE para sc_cliente y sc_kyc', (
  SELECT relrowsecurity FROM pg_class WHERE oid = 'kyc.notificaciones_leidas'::regclass)
  AND (SELECT count(*) = 3 FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'notificaciones_leidas')
  AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'notificaciones_leidas'
                 AND policyname = 'solo_del_cliente' AND permissive = 'RESTRICTIVE' AND cmd = 'ALL'
                 AND roles = '{sc_cliente,sc_kyc}')
  AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'kyc' AND tablename = 'notificaciones_leidas'
                 AND policyname = 'solo_fuera_del_horizonte' AND permissive = 'RESTRICTIVE' AND cmd = 'DELETE'
                 AND roles = '{sc_kyc}'));
SELECT pg_temp.exigir('marcas: sc_cliente y sc_auditor solo leen; sc_kyc lee, marca y borra; ningún otro rol toca la tabla', (
  SELECT array_agg(format('%s:%s', grantee, privilege_type) ORDER BY grantee::text COLLATE "C", privilege_type::text COLLATE "C")
         = ARRAY['sc_auditor:SELECT', 'sc_cliente:SELECT', 'sc_kyc:DELETE', 'sc_kyc:SELECT']
    FROM information_schema.role_table_grants
   WHERE table_schema = 'kyc' AND table_name = 'notificaciones_leidas' AND grantee LIKE 'sc\_%'));
SELECT pg_temp.exigir('sc_kyc marca sin elegir la hora: inserta el cliente, el id y cuándo ocurrió', (
  SELECT array_agg(column_name::text ORDER BY column_name::text COLLATE "C")
         = ARRAY['cliente_id', 'notificacion_id', 'ocurrida_en']
    FROM information_schema.column_privileges
   WHERE grantee = 'sc_kyc' AND table_schema = 'kyc' AND table_name = 'notificaciones_leidas'
     AND privilege_type = 'INSERT'));
SELECT pg_temp.exigir('nadie corrige una marca: ni sc_kyc ni otro rol pueden actualizarla', (
  SELECT NOT bool_or(has_table_privilege(r, 'kyc.notificaciones_leidas', 'UPDATE')
                     OR has_any_column_privilege(r, 'kyc.notificaciones_leidas', 'UPDATE'))
    FROM unnest(ARRAY['sc_cliente', 'sc_kyc', 'sc_auth', 'sc_ifpe', 'sc_spei', 'sc_mercado', 'sc_aml', 'sc_auditor',
                      'sc_sofom', 'sc_puente', 'sc_kyc_verificador']) AS r));
SELECT pg_temp.exigir('sc_cliente sigue sin escribir nada en ninguna tabla (0011)', (
  SELECT count(*) = 0 FROM information_schema.role_table_grants
   WHERE grantee = 'sc_cliente' AND privilege_type <> 'SELECT'));
SELECT pg_temp.exigir('las notificaciones cubren 90 días y empiezan en la migración (antes de ahora)',
  kyc.notificaciones_horizonte() = interval '90 days'
  AND kyc.notificaciones_inicio() < now() AND kyc.notificaciones_inicio() = kyc.notificaciones_inicio());

SELECT pg_temp.exigir('los avisos: los eventos notificables de la bitácora (fila) y las marcas nuevas (sentencia)', (
  SELECT count(*) = 2 FROM pg_trigger t
   WHERE NOT t.tgisinternal
     AND ((t.tgrelid, t.tgname, t.tgfoid) = ('kyc.eventos_autenticacion'::regclass, 'trg_eventos_autenticacion_avisos',
                                            'kyc.fn_avisar_notificaciones()'::regprocedure)
          OR (t.tgrelid, t.tgname, t.tgfoid) = ('kyc.notificaciones_leidas'::regclass, 'trg_notificaciones_leidas_avisos',
                                               'kyc.fn_avisar_marcas()'::regprocedure))));
SELECT pg_temp.exigir('la bitácora avisa por sc_boveda solo lo notificable: no un intento fallido ni la verificación reforzada', (
  SELECT pg_get_triggerdef(oid) ~ 'AFTER INSERT' AND pg_get_triggerdef(oid) ~ 'INICIO_SESION_PASSKEY'
     AND pg_get_triggerdef(oid) ~ 'W8BEN_CERTIFICADO' AND pg_get_triggerdef(oid) ~ 'ACLARACION_SPEI_RESUELTA'
     AND pg_get_triggerdef(oid) !~ 'INICIO_FALLIDO' AND pg_get_triggerdef(oid) !~ 'STEP_UP'
     AND pg_get_triggerdef(oid) !~ 'MFA_CODIGO_RECHAZADO'
    FROM pg_trigger WHERE tgname = 'trg_eventos_autenticacion_avisos')
  AND (SELECT prosrc ~ $r$'sc_boveda'$r$ AND prosrc ~ $r$'avisos'$r$ AND NOT prosecdef
         FROM pg_proc WHERE oid = 'kyc.fn_avisar_notificaciones()'::regprocedure)
  AND (SELECT prosrc ~ $r$'sc_boveda'$r$ AND prosrc ~ 'DISTINCT cliente_id' AND NOT prosecdef
         FROM pg_proc WHERE oid = 'kyc.fn_avisar_marcas()'::regprocedure)
  AND NOT has_function_privilege('public', 'kyc.fn_avisar_notificaciones()', 'EXECUTE')
  AND NOT has_function_privilege('public', 'kyc.fn_avisar_marcas()', 'EXECUTE'));

-- -----------------------------------------------------------------------------
-- 2. Mercado: objetivos de precio y planes de ahorro
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('un depósito SPEI de 20 000 para Ana, de Carlos Remitente (como sc_spei)', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + 20000 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$,
  $q$UPDATE ifpe.reserva_custodia SET saldo = saldo + 20000 WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$,
  $q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia, referencia_externa)
     VALUES ('7d000000-0000-0000-0000-000000000001', 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a',
             'e0000000-0000-0000-0000-00000000000e', 20000, 'spei:40012:20261101:NOT0001', '40012:20261101:NOT0001')$q$,
  'RESET ROLE',
  $q$INSERT INTO ifpe.spei_inbound (id, institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                    monto, nombre_ordenante, cuenta_ordenante, estado, transaccion_id, origen,
                                    raw_payload)
     VALUES ('d1000000-0000-0000-0000-000000000001', '40012', 'NOT0001', '2026-11-01', '646180157000000017',
             '1a000000-0000-0000-0000-00000000001a', 20000, 'Carlos Remitente', '012180009876543210', 'ABONADO',
             '7d000000-0000-0000-0000-000000000001', 'WEBHOOK', '{}')$q$
]);

SELECT pg_temp.debe_pasar('Ana pone dos objetivos en AUG1 (1 612.40): arriba de 1 700 y abajo de 1 500 (como sc_mercado)', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$INSERT INTO mercado.alertas_precio (id, cliente_id, ticker, precio_objetivo, direccion, clave_idempotencia)
     VALUES ('7a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a', 'AUG1', 1700, 'ARRIBA',
             'cli:a:objetivo-1')$q$,
  $q$INSERT INTO mercado.alertas_precio (id, cliente_id, ticker, precio_objetivo, direccion, clave_idempotencia)
     VALUES ('7a000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a', 'AUG1', 1500, 'ABAJO',
             'cli:a:objetivo-2')$q$,
  'RESET ROLE']);
SELECT pg_temp.exigir('un objetivo activo no es una notificación', NOT EXISTS (
  SELECT 1 FROM unnest(pg_temp.notificaciones('a0000000-0000-0000-0000-00000000000a')) n WHERE n LIKE 'pt-%'));
SELECT pg_temp.debe_pasar('el oro sube a 1 701.20 y el evaluador dispara el primero (como sc_mercado)', ARRAY[
  $q$UPDATE mercado.activos SET precio = 1701.20 WHERE ticker = 'AUG1'$q$,
  'SET LOCAL ROLE sc_mercado',
  $q$UPDATE mercado.alertas_precio SET estado = 'DISPARADA' WHERE id = '7a000000-0000-0000-0000-000000000001'$q$,
  'RESET ROLE']);
SELECT pg_temp.exigir('el objetivo alcanzado es una notificación de mercado: el precio que lo disparó, el objetivo y el sentido', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) = 1 AND bool_and(categoria = 'MERCADO' AND tipo = 'OBJETIVO_ALCANZADO' AND ticker = 'AUG1'
                                      AND precio = 1701.20 AND objetivo = 1700 AND sentido = 'ARRIBA'
                                      AND ocurrida_en = now() AND NOT leida
                                      AND referencia = '7a000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones WHERE id = 'pt-7a000000-0000-0000-0000-000000000001'$q$))::boolean);

SELECT pg_temp.debe_pasar('Ana da de alta un plan semanal de 500 MXN de AUG1, hoy toca la primera', pg_temp.alta(
  '9a000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
  '1a000000-0000-0000-0000-00000000001a', 'AUG1', '500', 'cli:a:plan-1'));
SELECT pg_temp.exigir('dar de alta un plan no es una notificación', NOT EXISTS (
  SELECT 1 FROM unnest(pg_temp.notificaciones('a0000000-0000-0000-0000-00000000000a')) n WHERE n LIKE 'sp-%'));
SELECT pg_temp.debe_pasar('la primera compra: 0.2939 g a 1 701.20 por 499.98', pg_temp.compra(
  '9a000000-0000-0000-0000-000000000001', 0, '0e000000-0000-0000-0000-000000000001',
  '7f000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
  '1a000000-0000-0000-0000-00000000001a', 'AUG1', '500', '0.2939', '1701.20', '499.98'));
SELECT pg_temp.debe_pasar('la segunda se omite: no había efectivo', pg_temp.vencer('9a000000-0000-0000-0000-000000000001')
  || pg_temp.omision('9a000000-0000-0000-0000-000000000001', 'SALDO_INSUFICIENTE'));
SELECT pg_temp.debe_pasar('la tercera se omite por una regla interna', pg_temp.vencer('9a000000-0000-0000-0000-000000000001')
  || pg_temp.omision('9a000000-0000-0000-0000-000000000001', 'OPERACION_NO_DISPONIBLE'));
SELECT pg_temp.debe_pasar('Ana pausa el plan (como sc_mercado)', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$UPDATE mercado.planes_ahorro SET estado = 'PAUSADO' WHERE id = '9a000000-0000-0000-0000-000000000001'$q$,
  'RESET ROLE']);
SELECT pg_temp.exigir('la compra hecha: lo que compró, a qué precio y cuánto se cobró, con la frecuencia del plan', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) = 1 AND bool_and(categoria = 'MERCADO' AND ticker = 'AUG1' AND cantidad = 0.2939
                                      AND precio = 1701.20 AND monto = 499.98 AND sentido = 'SEMANAL'
                                      AND motivo IS NULL AND referencia = '9a000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones WHERE tipo = 'COMPRA_PROGRAMADA'$q$))::boolean);
SELECT pg_temp.exigir('las omitidas: el monto del plan y el motivo de cara al cliente, o NO_DISPONIBLE (nunca la regla interna)', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(motivo ORDER BY ocurrida_en) = ARRAY['SALDO_INSUFICIENTE', 'NO_DISPONIBLE']
            AND bool_and(monto = 500 AND cantidad IS NULL AND precio IS NULL AND ticker = 'AUG1'))::text
      FROM kyc.v_notificaciones WHERE tipo = 'COMPRA_PROGRAMADA_OMITIDA'$q$))::boolean);
SELECT pg_temp.exigir('el alta y la pausa no se notifican: tres compras de plan', (
  SELECT count(*) = 3 FROM unnest(pg_temp.notificaciones('a0000000-0000-0000-0000-00000000000a')) n WHERE n LIKE 'sp-%'));

-- -----------------------------------------------------------------------------
-- 3. Transferencias: SPEI y aclaraciones
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('el depósito abonado: cuánto, de quién, su banco y los 4 últimos dígitos de su cuenta', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) = 1 AND bool_and(categoria = 'TRANSFERENCIAS' AND tipo = 'DEPOSITO_RECIBIDO' AND monto = 20000
                                      AND sentido = 'DEPOSITO' AND nombre = 'Carlos Remitente' AND banco = '012'
                                      AND cuenta = '3210' AND referencia = 'd1000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones WHERE id = 'td-d1000000-0000-0000-0000-000000000001'$q$))::boolean);

SELECT pg_temp.debe_pasar('Ana vincula su BBVA y retira 1 000 y 2 000: las órdenes quedan PENDIENTE', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.cuentas_vinculadas (id, cliente_id, clabe, banco, titular, origen)
     VALUES ('ca000000-0000-0000-0000-0000000000a1', 'a0000000-0000-0000-0000-00000000000a', '012180001234567899', '012',
             'Ana Prueba', 'DEMO')$q$,
  'RESET ROLE']
  || pg_temp.retiro('0a000000-0000-0000-0000-000000000001', '7a100000-0000-0000-0000-000000000001', 'SC28NOTIF000001',
                    '1000')
  || pg_temp.retiro('0a000000-0000-0000-0000-000000000002', '7a100000-0000-0000-0000-000000000002', 'SC28NOTIF000002',
                    '2000'));
SELECT pg_temp.debe_pasar('la primera sale a la red SPEI (ENVIADA), sin notificación todavía',
  pg_temp.como_spei($q$UPDATE ifpe.spei_outbound SET estado = 'ENVIADA', enviada_en = coalesce(enviada_en, now()),
                          id_proveedor = '9001', fecha_operacion = current_date
                     WHERE id = '0a000000-0000-0000-0000-000000000001'$q$));
SELECT pg_temp.exigir('una orden pendiente o enviada no es una notificación', NOT EXISTS (
  SELECT 1 FROM unnest(pg_temp.notificaciones('a0000000-0000-0000-0000-00000000000a')) n
   WHERE n LIKE 'ts-%' OR n LIKE 'tr-%'));
SELECT pg_temp.debe_pasar('el banco receptor la recibe: LIQUIDADA',
  pg_temp.como_spei($q$UPDATE ifpe.spei_outbound SET estado = 'LIQUIDADA', liquidada_en = now(), ultimo_error = NULL
                     WHERE id = '0a000000-0000-0000-0000-000000000001'$q$));
SELECT pg_temp.exigir('el retiro liquidado: el monto, RETIRO, el beneficiario, su banco y los 4 últimos dígitos', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) = 1 AND bool_and(categoria = 'TRANSFERENCIAS' AND tipo = 'ENVIO_LIQUIDADO' AND monto = 1000
                                      AND sentido = 'RETIRO' AND nombre = 'Ana Prueba' AND banco = '012'
                                      AND cuenta = '7899' AND referencia = '0a000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones WHERE id = 'ts-0a000000-0000-0000-0000-000000000001'$q$))::boolean);
SELECT pg_temp.debe_pasar('BBVA la regresa (cuenta cancelada): DEVUELTA, con su reembolso', pg_temp.reembolso(
  '0a000000-0000-0000-0000-000000000001', '7e000000-0000-0000-0000-000000000001', 'DEVUELTA', '1000',
  'cuenta del beneficiario cancelada'));
SELECT pg_temp.debe_pasar('la segunda no sale: RECHAZADA en revisión, con su reembolso', pg_temp.reembolso(
  '0a000000-0000-0000-0000-000000000002', '7e000000-0000-0000-0000-000000000002', 'RECHAZADA', '2000',
  'reembolso por revisión manual: retenida por PLD'));
SELECT pg_temp.exigir('la devuelta sigue liquidada y además regresó; la rechazada solo regresó (sin causa ni motivo)', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(id || ':' || tipo ORDER BY id) = ARRAY[
              'tr-0a000000-0000-0000-0000-000000000001:ENVIO_DEVUELTO',
              'tr-0a000000-0000-0000-0000-000000000002:ENVIO_RECHAZADO',
              'ts-0a000000-0000-0000-0000-000000000001:ENVIO_LIQUIDADO']
            AND bool_and(motivo IS NULL AND numero IS NULL))::text
      FROM kyc.v_notificaciones WHERE id ~ '^t[rs]-'$q$))::boolean);

SELECT pg_temp.debe_pasar('Ana abre una aclaración de la orden devuelta, desde su sesión (como sc_ifpe)', ARRAY[
  'SET LOCAL ROLE sc_ifpe',
  $q$INSERT INTO ifpe.aclaraciones_spei (id, cliente_id, spei_outbound_id, motivo, descripcion, clave_idempotencia,
                                          sesion_id, ip, dispositivo)
     VALUES ('ac000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
             '0a000000-0000-0000-0000-000000000001', 'DEVOLUCION', NULL, 'cli:a:aclaracion-1',
             '5a000000-0000-0000-0000-000000000001', '203.0.113.7', 'Chrome on macOS')$q$,
  'RESET ROLE']);
SELECT pg_temp.debe_pasar('el operador SPEI la revisa y la resuelve (como sc_spei, declarando quién es)', ARRAY[
  $q$SELECT set_config('sc.operador_id', '0f000000-0000-0000-0000-0000000000f0', true)$q$,
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.aclaraciones_spei SET estado = 'EN_REVISION' WHERE id = 'ac000000-0000-0000-0000-000000000001'$q$,
  $q$UPDATE ifpe.aclaraciones_spei SET estado = 'RESUELTA',
            nota_resolucion = 'El banco receptor confirmó la devolución; el dinero ya está en tu cuenta.'
      WHERE id = 'ac000000-0000-0000-0000-000000000001'$q$,
  'RESET ROLE',
  $q$SELECT set_config('sc.operador_id', '', true)$q$]);
SELECT pg_temp.exigir('cada paso de la aclaración: su folio y el SPEI que aclara, sin la nota ni la descripción', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(tipo ORDER BY ocurrida_en, id) = ARRAY['ACLARACION_ABIERTA', 'ACLARACION_EN_REVISION',
                                                             'ACLARACION_RESUELTA']
            AND bool_and(categoria = 'TRANSFERENCIAS' AND numero = 1 AND nombre IS NULL AND motivo IS NULL
                         AND referencia = '0a000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones WHERE tipo LIKE 'ACLARACION_%'$q$))::boolean);

-- -----------------------------------------------------------------------------
-- 4. Seguridad y cuenta
-- -----------------------------------------------------------------------------
-- Inicios de sesión de Ana: Firefox hace 200 días (el primero de todos), Edge
-- hace 100; hoy Chrome dos veces, Edge con su llave, Firefox otra vez y un
-- intento fallido desde Opera.
SELECT pg_temp.debe_pasar('los inicios de sesión de Ana', (
  pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION', $q$now() - interval '200 days'$q$, NULL,
                 'Firefox on Windows')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION', $q$now() - interval '100 days'$q$, NULL,
                    'Edge on Windows')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION_PASSKEY', 'clock_timestamp()', NULL,
                    'Edge on Windows')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_SESION', 'clock_timestamp()', NULL,
                    'Firefox on Windows')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'INICIO_FALLIDO', 'clock_timestamp()', NULL,
                    'Opera on Linux')));
SELECT pg_temp.exigir('dispositivo nuevo: Chrome (nunca usado) y Firefox (no en 180 días); no Chrome otra vez, ni Edge (usado hace 100), ni el fallido', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(nombre ORDER BY ocurrida_en) = ARRAY['Chrome on macOS', 'Firefox on Windows']
            AND bool_and(categoria = 'SEGURIDAD' AND ip = '203.0.113.7' AND referencia IS NULL))::text
      FROM kyc.v_notificaciones WHERE tipo = 'INICIO_NUEVO_DISPOSITIVO'$q$))::boolean);
SELECT pg_temp.exigir('ni los inicios de hace 100 y 200 días: fuera de los 90 días', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) FILTER (WHERE ocurrida_en < now() - interval '90 days') = 0)::text FROM kyc.v_notificaciones$q$))::boolean);
SELECT pg_temp.debe_pasar('el primer inicio de sesión de Beto, como sc_auth (el aviso no le pide nada más)', ARRAY[
  'SET LOCAL ROLE sc_auth',
  $q$INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo)
     VALUES ('b0000000-0000-0000-0000-00000000000b', 'INICIO_SESION', '198.51.100.4',
             '5b000000-0000-0000-0000-000000000001', 'Safari on iPhone')$q$,
  'RESET ROLE']);
SELECT pg_temp.exigir('el primer inicio de sesión de una cuenta no es un dispositivo nuevo',
  pg_temp.notificaciones('b0000000-0000-0000-0000-00000000000b') = '{}');

SELECT pg_temp.debe_pasar('los cambios de seguridad y de cuenta de Ana, y lo que no se notifica', (
  pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CONTRASENA_CAMBIADA', 'clock_timestamp()',
                 '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '2')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'MFA_ACTIVADO', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'PASSKEY_REGISTRADA', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '1')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CODIGOS_RECUPERACION_GENERADOS', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '8')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CODIGO_RECUPERACION_USADO', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '7')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'SESIONES_REVOCADAS', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '3')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'PREFERENCIAS_ACTUALIZADAS', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '15')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'BENEFICIARIOS_DESIGNADOS', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '1')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'W8BEN_CERTIFICADO', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '1')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'RESTABLECIMIENTO_SOLICITADO', 'clock_timestamp()', NULL,
                    'Edge on Windows')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CUENTA_BLOQUEADA', 'clock_timestamp()', NULL,
                    'Opera on Linux')
  -- Lo que no: un operador que cierra sus sesiones, la verificación reforzada, un código de 2 pasos, cerrar sesión.
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'SESIONES_REVOCADAS', 'clock_timestamp()', NULL, NULL, '2')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'STEP_UP_VERIFICADO', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS', '300')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'MFA_VERIFICADO', 'clock_timestamp()', NULL,
                    'Chrome on macOS')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'SESION_CERRADA', 'clock_timestamp()',
                    '5a000000-0000-0000-0000-000000000001', 'Chrome on macOS')));
SELECT pg_temp.exigir('cada cambio, en su tipo de cara al cliente, con su dispositivo, su IP y su detalle', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(tipo || '/' || coalesce(numero::text, '-') || '/' || coalesce(nombre, '-')
                      ORDER BY ocurrida_en, id) = ARRAY[
              'CONTRASENA_CAMBIADA/2/Chrome on macOS', 'MFA_ACTIVADO/-/Chrome on macOS',
              'PASSKEY_REGISTRADA/1/Chrome on macOS', 'CODIGOS_RECUPERACION_GENERADOS/8/Chrome on macOS',
              'CODIGO_RECUPERACION_USADO/7/Chrome on macOS', 'SESIONES_CERRADAS/3/Chrome on macOS',
              'INACTIVIDAD_ACTUALIZADA/15/Chrome on macOS', 'BENEFICIARIOS_DESIGNADOS/1/Chrome on macOS',
              'W8BEN_CERTIFICADO/1/Chrome on macOS', 'RESTABLECIMIENTO_SOLICITADO/-/Edge on Windows',
              'INICIO_PAUSADO/-/Opera on Linux']
            AND bool_and(categoria = 'SEGURIDAD' AND ip = '203.0.113.7'))::text
      FROM kyc.v_notificaciones WHERE categoria = 'SEGURIDAD' AND tipo <> 'INICIO_NUEVO_DISPOSITIVO'$q$))::boolean);

-- -----------------------------------------------------------------------------
-- 5. El horizonte y lo anterior a la migración
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('dos cambios de contraseña viejos: hace 91 y hace 89 días', (
  pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CONTRASENA_CAMBIADA', $q$now() - interval '91 days'$q$,
                 NULL, 'Chrome on macOS', '0')
  || pg_temp.evento('a0000000-0000-0000-0000-00000000000a', 'CONTRASENA_CAMBIADA', $q$now() - interval '89 days'$q$,
                    NULL, 'Chrome on macOS', '0')));
SELECT pg_temp.exigir('el de hace 91 días quedó fuera; el de hace 89 está, ya leído (antes de la migración)', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) = 1 AND bool_and(leida AND ocurrida_en < kyc.notificaciones_inicio()))::text
      FROM kyc.v_notificaciones WHERE tipo = 'CONTRASENA_CAMBIADA' AND numero = 0$q$))::boolean);
SELECT pg_temp.exigir('lo de hoy (después de la migración) está sin leer; lo anterior, leído', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) FILTER (WHERE ocurrida_en > kyc.notificaciones_inicio() AND NOT leida) = 24
            AND count(*) FILTER (WHERE ocurrida_en <= kyc.notificaciones_inicio() AND leida) = 1
            AND count(*) = 25)::text
      FROM kyc.v_notificaciones$q$))::boolean);

-- -----------------------------------------------------------------------------
-- 6. Cada cliente ve lo suyo; sin cliente, nada
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('Ana ve sus 25 notificaciones', (
  SELECT cardinality(pg_temp.notificaciones('a0000000-0000-0000-0000-00000000000a')) = 25));
SELECT pg_temp.exigir('aunque pida las de Beto, Ana no ve ninguna', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT count(*)::text FROM kyc.v_notificaciones WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'$q$) = '0'));
SELECT pg_temp.exigir('sin cliente en la transacción, sc_cliente no ve ninguna (falla cerrado)', (
  SELECT pg_temp.leer('', 'SELECT count(*)::text FROM kyc.v_notificaciones') = '0'));
SELECT pg_temp.exigir('ids únicos: uno por notificación', (
  SELECT count(*) = count(DISTINCT id) FROM kyc.v_notificaciones));

-- -----------------------------------------------------------------------------
-- 7. Aviso indebido: una cuenta congelada no se entera por aquí
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Beto da de alta un plan; luego PLD congela su cuenta', pg_temp.alta(
  '9b000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-00000000000b',
  '1b000000-0000-0000-0000-00000000001b', 'CETES28', '100', 'cli:b:plan-1')
  || ARRAY[$q$SELECT aml.congelar('b0000000-0000-0000-0000-00000000000b', 'AUTOMATICO', NULL, NULL, 100,
                                   'Congelamiento de prueba del centro de notificaciones', NULL)$q$]);
SELECT pg_temp.exigir('su bóveda quedó congelada preventivamente', (
  SELECT estado = 'CONGELADO_PREVENTIVO' FROM ifpe.cuentas WHERE id = '1b000000-0000-0000-0000-00000000001b'));
SELECT pg_temp.debe_pasar('su compra se omite por la cuenta, y un SPEI para él se devuelve al emisor (con causa y motivo internos)',
  pg_temp.omision('9b000000-0000-0000-0000-000000000001', 'OPERACION_NO_DISPONIBLE')
  || ARRAY[$q$INSERT INTO ifpe.spei_inbound (id, institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe,
                                             cuenta_id, monto, nombre_ordenante, cuenta_ordenante, estado,
                                             causa_devolucion, motivo, origen, raw_payload)
              VALUES ('d2000000-0000-0000-0000-000000000001', '40014', 'NOT0002', current_date, '646180157000000020',
                      '1b000000-0000-0000-0000-00000000001b', 3000, 'Diana Remitente', '014180001111222233',
                      'DEVUELTO', 13, 'cuenta congelada por PLD: alerta UIF, operación sospechosa', 'WEBHOOK',
                      '{"motivo": "congelamiento preventivo"}')$q$]);
SELECT pg_temp.exigir('Beto ve la compra omitida (NO_DISPONIBLE) y el depósito que no pudo recibir, sin causa ni motivo', (
  SELECT pg_temp.leer('b0000000-0000-0000-0000-00000000000b', $q$
    SELECT (array_agg(tipo || '/' || coalesce(motivo, '-') ORDER BY tipo) = ARRAY[
              'COMPRA_PROGRAMADA_OMITIDA/NO_DISPONIBLE', 'DEPOSITO_DEVUELTO/-'])::text
      FROM kyc.v_notificaciones$q$))::boolean);
SELECT pg_temp.exigir('ninguna notificación nombra la prevención de lavado de dinero, un congelamiento, una alerta o un riesgo', (
  SELECT NOT bool_or(concat_ws(' ', id, categoria, tipo, ticker, sentido, nombre, banco, cuenta, ip, motivo)
                     ~* '(aml|pld|uif|\mpep\M|alert|cumplimiento|compliance|sospech|suspicious|congel|frozen|freez|preventiv|investig|riesgo|\mrisk|retenid|retenci|hold|restrict)')
    FROM kyc.v_notificaciones));
SELECT pg_temp.exigir('ni el estado de la cuenta ni el nivel de riesgo de Beto: la vista no tiene esas columnas', (
  SELECT NOT bool_or(column_name::text ~* '(estado|riesgo|congel|pld|aml)')
    FROM information_schema.columns WHERE table_schema = 'kyc' AND table_name = 'v_notificaciones'));

-- -----------------------------------------------------------------------------
-- 8. Las marcas de leído
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Ana marca su objetivo alcanzado (como sc_kyc, a su nombre)', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'pt-7a000000-0000-0000-0000-000000000001', now())$q$));
SELECT pg_temp.exigir('leída esa, y solo esa; con la hora de la base de datos', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) FILTER (WHERE leida AND ocurrida_en > kyc.notificaciones_inicio()) = 1
            AND bool_and(leida) FILTER (WHERE id = 'pt-7a000000-0000-0000-0000-000000000001'))::text
      FROM kyc.v_notificaciones$q$))::boolean
  AND (SELECT leida_en = now() FROM kyc.notificaciones_leidas
        WHERE notificacion_id = 'pt-7a000000-0000-0000-0000-000000000001'));
SELECT pg_temp.debe_pasar('marcarla otra vez no hace nada (ON CONFLICT DO NOTHING)', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'pt-7a000000-0000-0000-0000-000000000001', now())
     ON CONFLICT DO NOTHING$q$));
SELECT pg_temp.debe_fallar('ni dos veces la misma marca', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'pt-7a000000-0000-0000-0000-000000000001', now())$q$),
  'notificaciones_leidas_pkey');
SELECT pg_temp.debe_pasar('"todas": las que Ana veía sin leer, en una sentencia (como el backend)', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     SELECT 'a0000000-0000-0000-0000-00000000000a', id, ocurrida_en
       FROM unnest(ARRAY['ts-0a000000-0000-0000-0000-000000000001', 'tr-0a000000-0000-0000-0000-000000000001',
                         'td-d1000000-0000-0000-0000-000000000001']::text[], ARRAY[now(), now(), now()]) AS m(id, ocurrida_en)
     ON CONFLICT DO NOTHING$q$));
SELECT pg_temp.exigir('las marcadas quedan leídas; las demás, no', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (count(*) FILTER (WHERE leida AND ocurrida_en > kyc.notificaciones_inicio()) = 4)::text
      FROM kyc.v_notificaciones$q$))::boolean);
SELECT pg_temp.debe_fallar('Ana no marca una notificación de Beto', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('b0000000-0000-0000-0000-00000000000b', 'tb-d2000000-0000-0000-0000-000000000001', now())$q$),
  'row-level security');
SELECT pg_temp.debe_fallar('sin cliente en la transacción, sc_kyc no marca nada', ARRAY[
  'SET LOCAL ROLE sc_kyc',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'td-d1000000-0000-0000-0000-000000000001', now())$q$],
  'row-level security');
SELECT pg_temp.debe_fallar('sc_kyc no elige la hora de la marca', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en, leida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'sp-1', now(), now() + interval '1 day')$q$),
  'permission denied');
SELECT pg_temp.debe_pasar('ni el dueño del esquema: la hora es la de la base de datos', ARRAY[
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en, leida_en)
     VALUES ('b0000000-0000-0000-0000-00000000000b', 'tb-d2000000-0000-0000-0000-000000000001', now(), '2020-01-01')$q$]);
SELECT pg_temp.exigir('la marca de Beto lleva la hora de la base de datos, y solo Beto la ve', (
  SELECT leida_en = now() FROM kyc.notificaciones_leidas WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b')
  AND pg_temp.leer('a0000000-0000-0000-0000-00000000000a', 'SELECT count(*)::text FROM kyc.notificaciones_leidas') = '4'
  AND pg_temp.leer('b0000000-0000-0000-0000-00000000000b', 'SELECT count(*)::text FROM kyc.notificaciones_leidas') = '1');
SELECT pg_temp.debe_fallar('un id que no es de la vista', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'aml-1', now())$q$), 'ck_notificacion_id');
SELECT pg_temp.debe_fallar('ni algo que aún no ocurre', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'ev-1', now() + interval '1 minute')$q$),
  'ck_notificacion_leida_despues');
SELECT pg_temp.debe_fallar('el cliente no escribe sus marcas: lo hace sc_kyc', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'ev-1', now())$q$], 'permission denied');
SELECT pg_temp.debe_fallar('ningún otro rol de la aplicación marca', ARRAY[
  'SET LOCAL ROLE sc_mercado',
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'ev-1', now())$q$], 'permission denied');
SELECT pg_temp.debe_fallar('una marca no se corrige: sc_kyc no tiene UPDATE', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a',
  $q$UPDATE kyc.notificaciones_leidas SET ocurrida_en = now() - interval '1 year'$q$), 'permission denied');
SELECT pg_temp.debe_fallar('ni el dueño del esquema', ARRAY[
  $q$UPDATE kyc.notificaciones_leidas SET ocurrida_en = now() - interval '1 year'$q$], 'SC_LEDGER_INMUTABLE');
SELECT pg_temp.debe_pasar('nadie desmarca: sc_kyc no borra una marca dentro del horizonte', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a', 'DELETE FROM kyc.notificaciones_leidas'));
SELECT pg_temp.exigir('las 4 marcas de Ana siguen ahí', (
  SELECT count(*) = 4 FROM kyc.notificaciones_leidas WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a'));
SELECT pg_temp.debe_pasar('una marca de algo de hace 100 días (como el dueño del esquema)', ARRAY[
  $q$INSERT INTO kyc.notificaciones_leidas (cliente_id, notificacion_id, ocurrida_en)
     VALUES ('a0000000-0000-0000-0000-00000000000a', 'ev-999999', now() - interval '100 days')$q$]);
SELECT pg_temp.debe_pasar('Beto no borra la marca vieja de Ana', pg_temp.como_kyc(
  'b0000000-0000-0000-0000-00000000000b', 'DELETE FROM kyc.notificaciones_leidas'));
SELECT pg_temp.exigir('sigue ahí: cada quien borra solo lo suyo', (
  SELECT count(*) = 5 FROM kyc.notificaciones_leidas WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a')
  AND (SELECT count(*) = 1 FROM kyc.notificaciones_leidas WHERE cliente_id = 'b0000000-0000-0000-0000-00000000000b'));
SELECT pg_temp.debe_pasar('Ana sí borra su marca vieja: salió del horizonte', pg_temp.como_kyc(
  'a0000000-0000-0000-0000-00000000000a', 'DELETE FROM kyc.notificaciones_leidas'));
SELECT pg_temp.exigir('solo esa: quedan sus 4 marcas recientes', (
  SELECT count(*) = 4 AND NOT bool_or(notificacion_id = 'ev-999999')
    FROM kyc.notificaciones_leidas WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a'));
SELECT pg_temp.exigir('cuántas faltan por leer, por categoría', (
  SELECT pg_temp.leer('a0000000-0000-0000-0000-00000000000a', $q$
    SELECT (array_agg(categoria || ':' || n ORDER BY categoria) = ARRAY['MERCADO:3', 'SEGURIDAD:13', 'TRANSFERENCIAS:4'])::text
      FROM (SELECT categoria, count(*) FILTER (WHERE NOT leida) AS n FROM kyc.v_notificaciones GROUP BY categoria) c$q$))::boolean);

\o
\echo tests/db/0028_centro_notificaciones.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
