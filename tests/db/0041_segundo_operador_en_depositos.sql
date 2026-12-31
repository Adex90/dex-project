-- =============================================================================
--  Pruebas de la migración 0041 (un depósito capturado a mano lo aprueba otro
--  operador). Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0041_segundo_operador_en_depositos.sql
--
--  Lo que la base de datos garantiza por sí sola, sin importar el backend:
--  una captura no se abona sin una solicitud que otro operador aprobó en esa
--  misma transacción y por el mismo pago; quien la pide solo la cancela; nadie
--  captura ni aprueba depósitos a su propia cuenta; lo pedido no cambia y se
--  decide una sola vez. Lo que informa el proveedor no cambia.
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
-- (las ligas con el ledger exigen el mismo xmin).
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

-- Una solicitud de 500 a Ana (o lo que se indique), como sc_spei.
CREATE FUNCTION pg_temp.pedir(id UUID, rastreo TEXT, por UUID DEFAULT '0f000000-0000-0000-0000-0000000000f0',
                              monto NUMERIC DEFAULT 500, cuenta UUID DEFAULT '1a000000-0000-0000-0000-00000000001a',
                              clabe TEXT DEFAULT '646180157000000017')
RETURNS TEXT[]
LANGUAGE sql AS $$
    -- El dueño fija el id (sc_spei no puede): las pruebas lo necesitan conocido.
    SELECT ARRAY[format($q$INSERT INTO ifpe.solicitudes_deposito (id, institucion_emisora, clave_rastreo, fecha_operacion,
                              receptor_clabe, cuenta_id, monto, solicitada_por)
                           VALUES (%L, '40012', %L, '2026-10-01', %L, %L, %s, %L)$q$, id, rastreo, clabe, cuenta, monto, por)]
$$;

-- El abono de una captura de `monto` a Ana, registrada por `por`, como sc_spei.
CREATE FUNCTION pg_temp.abonar(tx UUID, rastreo TEXT, monto NUMERIC DEFAULT 500, por UUID DEFAULT '0f000000-0000-0000-0000-0000000000f0',
                               origen TEXT DEFAULT 'OPERADOR')
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_spei',
      format($q$UPDATE ifpe.cuentas SET saldo_disponible = saldo_disponible + %s
                 WHERE id = '1a000000-0000-0000-0000-00000000001a'$q$, monto),
      format($q$UPDATE ifpe.reserva_custodia SET saldo = saldo + %s WHERE id = 'e0000000-0000-0000-0000-00000000000e'$q$, monto),
      format($q$INSERT INTO ifpe.transacciones (id, tipo, cuenta_destino_id, reserva_id, monto, clave_idempotencia,
                                               referencia_externa)
         VALUES (%L, 'DEPOSITO', '1a000000-0000-0000-0000-00000000001a', 'e0000000-0000-0000-0000-00000000000e', %s,
                 'spei:40012:20261001:' || %L, '40012:20261001:' || %L)$q$, tx, monto, rastreo, rastreo),
      format($q$INSERT INTO ifpe.spei_inbound (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe,
                                              cuenta_id, monto, estado, transaccion_id, origen, registrado_por, raw_payload)
         VALUES ('40012', %L, '2026-10-01', '646180157000000017', '1a000000-0000-0000-0000-00000000001a', %s, 'ABONADO', %L,
                 %L, %L, '{}')$q$, rastreo, monto, tx, origen, CASE WHEN origen = 'OPERADOR' THEN por END),
      'RESET ROLE'
    ]
$$;

-- Decide una solicitud, como sc_spei. Con `tx`, la liga a su abono.
CREATE FUNCTION pg_temp.decidir(solicitud UUID, a TEXT, por UUID, tx UUID DEFAULT NULL, motivo TEXT DEFAULT NULL)
RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[
      'SET LOCAL ROLE sc_spei',
      format($q$UPDATE ifpe.solicitudes_deposito
                   SET estado = %L, decidida_por = %L, motivo_rechazo = %L,
                       spei_inbound_id = (SELECT id FROM ifpe.spei_inbound WHERE transaccion_id = %L)
                 WHERE id = %L$q$, a, por, motivo, tx, solicitud),
      'RESET ROLE'
    ]
$$;

-- -----------------------------------------------------------------------------
-- Datos base (como dueño del esquema)
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana', 'López', 'ana@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0f000000-0000-0000-0000-0000000000f0', 'FISICA', 'Operador', 'Uno', 'op1@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0f000000-0000-0000-0000-0000000000f1', 'FISICA', 'Operador', 'Dos', 'op2@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('0f000000-0000-0000-0000-0000000000f2', 'FISICA', 'Oficial', 'Tres', 'oficial@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO kyc.credenciales (cliente_id, password_hash, rol) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'x', 'CLIENTE'),
  ('0f000000-0000-0000-0000-0000000000f0', 'x', 'OPERADOR'),
  ('0f000000-0000-0000-0000-0000000000f1', 'x', 'OPERADOR'),
  ('0f000000-0000-0000-0000-0000000000f2', 'x', 'CUMPLIMIENTO');
INSERT INTO ifpe.reserva_custodia (id, institucion, tipo, numero_cuenta) VALUES
  ('e0000000-0000-0000-0000-00000000000e', 'Banco de México', 'BANXICO', 'SC-RES-001');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  -- La cuenta del segundo operador.
  ('1f000000-0000-0000-0000-0000000000f1', '0f000000-0000-0000-0000-0000000000f1', '646180157000000020');

-- -----------------------------------------------------------------------------
-- 1. Un operador solo no crea pesos
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Sin solicitud: una captura no se abona',
  pg_temp.abonar(gen_random_uuid(), 'SOLO01'), 'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Con la solicitud sin decidir tampoco',
  pg_temp.pedir('50000000-0000-0000-0000-000000000001', 'SOLO02') || pg_temp.abonar(gen_random_uuid(), 'SOLO02'),
  'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Quien la pide no la aprueba',
  pg_temp.pedir('50000000-0000-0000-0000-000000000002', 'SOLO03')
  || pg_temp.abonar('7d000000-0000-0000-0000-000000000003', 'SOLO03')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000002', 'APROBADA', '0f000000-0000-0000-0000-0000000000f0',
                     '7d000000-0000-0000-0000-000000000003'),
  'SC_DEPOSITO_CUATRO_OJOS');
SELECT pg_temp.debe_fallar('Un oficial de cumplimiento no la aprueba',
  pg_temp.pedir('50000000-0000-0000-0000-000000000002', 'SOLO04')
  || pg_temp.abonar('7d000000-0000-0000-0000-000000000004', 'SOLO04')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000002', 'APROBADA', '0f000000-0000-0000-0000-0000000000f2',
                     '7d000000-0000-0000-0000-000000000004'),
  'SC_DEPOSITO_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('Un cliente no pide un depósito',
  pg_temp.pedir(gen_random_uuid(), 'SOLO05', 'a0000000-0000-0000-0000-00000000000a'), 'SC_DEPOSITO_NO_AUTORIZADO');
SELECT pg_temp.debe_fallar('Aprobarla exige su abono',
  pg_temp.pedir('50000000-0000-0000-0000-000000000002', 'SOLO06')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000002', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1'),
  'ck_solicitudes_deposito_cierre');

-- -----------------------------------------------------------------------------
-- 2. Con otro operador: se abona lo que se pidió y nada más
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Pedir un depósito no toca ningún saldo',
  pg_temp.pedir('50000000-0000-0000-0000-000000000010', 'BIEN01'));
SELECT pg_temp.exigir('Pedir: el saldo sigue en cero', (SELECT saldo_disponible = 0 FROM ifpe.cuentas
   WHERE id = '1a000000-0000-0000-0000-00000000001a'));
SELECT pg_temp.debe_fallar('Un pago tiene una sola solicitud por decidir',
  pg_temp.pedir(gen_random_uuid(), 'BIEN01'), 'ux_solicitudes_deposito_pendiente');
SELECT pg_temp.debe_fallar('Se abona el monto que se pidió, no otro',
  pg_temp.abonar('7d000000-0000-0000-0000-000000000010', 'BIEN01', 5000)
  || pg_temp.decidir('50000000-0000-0000-0000-000000000010', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1',
                     '7d000000-0000-0000-0000-000000000010'),
  'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Se abona el pago que se pidió, no otro',
  pg_temp.abonar('7d000000-0000-0000-0000-000000000011', 'OTROPAGO')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000010', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1',
                     '7d000000-0000-0000-0000-000000000011'),
  'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('El registro lleva a quien la pidió',
  pg_temp.abonar('7d000000-0000-0000-0000-000000000012', 'BIEN01', 500, '0f000000-0000-0000-0000-0000000000f1')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000010', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1',
                     '7d000000-0000-0000-0000-000000000012'),
  'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_pasar('Lo aprueba el segundo operador y se abona',
  pg_temp.abonar('7d000000-0000-0000-0000-000000000013', 'BIEN01')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000010', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1',
                     '7d000000-0000-0000-0000-000000000013'));
SELECT pg_temp.exigir('Aprobar: 500 disponibles, con quién la pidió y quién la aprobó',
  (SELECT saldo_disponible = 500 FROM ifpe.cuentas WHERE id = '1a000000-0000-0000-0000-00000000001a')
  AND (SELECT estado = 'APROBADA' AND decidida_en IS NOT NULL AND solicitada_por <> decidida_por
         FROM ifpe.solicitudes_deposito WHERE id = '50000000-0000-0000-0000-000000000010'));

-- -----------------------------------------------------------------------------
-- 3. La misma transacción: una aprobación no se reutiliza ni llega después
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Una aprobación no sirve para otro abono',
  pg_temp.abonar(gen_random_uuid(), 'BIEN02'), 'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_fallar('Un abono del proveedor no aprueba una solicitud',
  pg_temp.pedir('50000000-0000-0000-0000-000000000020', 'WEB01')
  || pg_temp.abonar('7d000000-0000-0000-0000-000000000020', 'WEB01', 500, NULL, 'WEBHOOK')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000020', 'APROBADA', '0f000000-0000-0000-0000-0000000000f1',
                     '7d000000-0000-0000-0000-000000000020'),
  'SC_DEPOSITO_SIN_APROBACION');
SELECT pg_temp.debe_pasar('Lo que informa el proveedor se abona como siempre',
  pg_temp.abonar(gen_random_uuid(), 'WEB02', 100, NULL, 'WEBHOOK'));

-- -----------------------------------------------------------------------------
-- 4. La cuenta propia
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Un operador no pide un depósito a su cuenta',
  pg_temp.pedir(gen_random_uuid(), 'PROPIO01', '0f000000-0000-0000-0000-0000000000f1', 500,
                '1f000000-0000-0000-0000-0000000000f1', '646180157000000020'), 'SC_DEPOSITO_PROPIO');
SELECT pg_temp.debe_fallar('Un operador no decide un depósito a su cuenta',
  pg_temp.pedir('50000000-0000-0000-0000-000000000030', 'PROPIO02', '0f000000-0000-0000-0000-0000000000f0', 500,
                '1f000000-0000-0000-0000-0000000000f1', '646180157000000020')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000030', 'RECHAZADA', '0f000000-0000-0000-0000-0000000000f1', NULL,
                     'no me corresponde'), 'SC_DEPOSITO_PROPIO');
SELECT pg_temp.debe_fallar('La CLABE es de la cuenta que se indica',
  pg_temp.pedir(gen_random_uuid(), 'AJENA01', '0f000000-0000-0000-0000-0000000000f0', 500,
                '1a000000-0000-0000-0000-00000000001a', '646180157000000020'), 'SC_SPEI_DESCUADRE');

-- -----------------------------------------------------------------------------
-- 5. Rechazar y cancelar
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Dos solicitudes más',
  pg_temp.pedir('50000000-0000-0000-0000-000000000040', 'CIERRE01')
  || pg_temp.pedir('50000000-0000-0000-0000-000000000041', 'CIERRE02'));
SELECT pg_temp.debe_fallar('Rechazar exige un motivo',
  pg_temp.decidir('50000000-0000-0000-0000-000000000040', 'RECHAZADA', '0f000000-0000-0000-0000-0000000000f1'),
  'ck_solicitudes_deposito_cierre');
SELECT pg_temp.debe_fallar('Otro operador no la cancela por quien la pidió',
  pg_temp.decidir('50000000-0000-0000-0000-000000000040', 'CANCELADA', '0f000000-0000-0000-0000-0000000000f1'),
  'SC_DEPOSITO_CUATRO_OJOS');
SELECT pg_temp.debe_fallar('Quien la pidió no la rechaza: la cancela',
  pg_temp.decidir('50000000-0000-0000-0000-000000000040', 'RECHAZADA', '0f000000-0000-0000-0000-0000000000f0', NULL,
                  'me equivoqué'), 'SC_DEPOSITO_CUATRO_OJOS');
SELECT pg_temp.debe_pasar('El segundo la rechaza, y quien pidió la otra la cancela',
  pg_temp.decidir('50000000-0000-0000-0000-000000000040', 'RECHAZADA', '0f000000-0000-0000-0000-0000000000f1', NULL,
                  'no está en el estado de cuenta')
  || pg_temp.decidir('50000000-0000-0000-0000-000000000041', 'CANCELADA', '0f000000-0000-0000-0000-0000000000f0'));
SELECT pg_temp.debe_pasar('Después de un rechazo, el mismo pago se puede pedir otra vez',
  pg_temp.pedir('50000000-0000-0000-0000-000000000042', 'CIERRE01'));

-- -----------------------------------------------------------------------------
-- 6. Inmutable y con los privilegios justos
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Una solicitud decidida no se decide otra vez',
  pg_temp.decidir('50000000-0000-0000-0000-000000000040', 'CANCELADA', '0f000000-0000-0000-0000-0000000000f0'),
  'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('Lo pedido no cambia, ni para el dueño del esquema', ARRAY[
  $q$UPDATE ifpe.solicitudes_deposito SET monto = 5000 WHERE id = '50000000-0000-0000-0000-000000000042'$q$
], 'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('Ni al decidirla', ARRAY[
  $q$UPDATE ifpe.solicitudes_deposito SET monto = 5000, estado = 'CANCELADA',
            decidida_por = '0f000000-0000-0000-0000-0000000000f0' WHERE id = '50000000-0000-0000-0000-000000000042'$q$
], 'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('No se borra', ARRAY[
  $q$DELETE FROM ifpe.solicitudes_deposito WHERE id = '50000000-0000-0000-0000-000000000042'$q$
], 'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('No se vacía', ARRAY['TRUNCATE ifpe.solicitudes_deposito'], 'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('Una solicitud nace PENDIENTE', ARRAY[
  $q$INSERT INTO ifpe.solicitudes_deposito (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id,
                                            monto, solicitada_por, estado, decidida_por, motivo_rechazo)
     VALUES ('40012', 'NACE01', '2026-10-01', '646180157000000017', '1a000000-0000-0000-0000-00000000001a', 1,
             '0f000000-0000-0000-0000-0000000000f0', 'RECHAZADA', '0f000000-0000-0000-0000-0000000000f1', 'ya nació así')$q$
], 'SC_DEPOSITO_INMUTABLE');
SELECT pg_temp.debe_fallar('sc_spei no cambia el monto de una solicitud', ARRAY[
  'SET LOCAL ROLE sc_spei',
  $q$UPDATE ifpe.solicitudes_deposito SET monto = 5000 WHERE id = '50000000-0000-0000-0000-000000000042'$q$
], 'permission denied');
SELECT pg_temp.exigir('Solo sc_spei escribe; ninguna ruta del cliente la lee',
  (SELECT array_agg(DISTINCT grantee::text ORDER BY grantee::text) = ARRAY['sc_auditor', 'sc_spei']
     FROM information_schema.column_privileges
    WHERE table_schema = 'ifpe' AND table_name = 'solicitudes_deposito' AND grantee LIKE 'sc\_%')
  AND NOT EXISTS (SELECT 1 FROM information_schema.column_privileges
                   WHERE table_schema = 'ifpe' AND table_name = 'solicitudes_deposito' AND grantee = 'sc_auditor'
                     AND privilege_type <> 'SELECT'));

\o
\echo tests/db/0041_segundo_operador_en_depositos.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
