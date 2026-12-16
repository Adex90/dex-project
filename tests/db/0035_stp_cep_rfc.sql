-- =============================================================================
--  Pruebas de la migración 0035 (el RFC o CURP del titular en el CEP).
--  Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0035_stp_cep_rfc.sql
--
--  Lo que la base de datos garantiza por sí sola: el RFC o CURP que informa el
--  banco se guarda normalizado (mayúsculas, sin espacios ni guiones), solo con
--  el titular y una sola vez, al terminar la verificación; VERIFICADA exige que
--  el nombre sea el del cliente (0034) y que, si el banco informó un RFC o
--  CURP, sea el de su expediente (sin dato o con un RFC genérico, decide el
--  nombre); RECHAZADA_TITULAR, que falle alguno de los dos: un homónimo exacto
--  no vincula la cuenta; la alta de la cuenta vinculada lo vuelve a exigir; el
--  cliente no lo lee. La misma regla, en Rust: backend/tests/vinculacion.rs
--  compara las dos.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
SET client_min_messages = notice;

BEGIN;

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


-- Termina el envío del centavo: el proveedor lo aceptó (ENVIADA).
CREATE FUNCTION pg_temp.enviada(id TEXT, id_proveedor TEXT) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT pg_temp.spei(format($q$UPDATE ifpe.verificaciones_clabe
                                    SET intentos_envio = 1, estado = 'ENVIADA', id_proveedor = %L
                                  WHERE id = %L$q$, id_proveedor, id))
$$;

-- El CEP termina la verificación: estado, titular y RFC o CURP que informó el banco.
CREATE FUNCTION pg_temp.cep(id TEXT, estado TEXT, titular TEXT, rfc_curp TEXT, motivo TEXT DEFAULT NULL) RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT pg_temp.spei(format($q$UPDATE ifpe.verificaciones_clabe
                                    SET estado = %L, titular_devuelto = %L, rfc_curp_devuelto = %L, motivo_falla = %L
                                  WHERE id = %L$q$, estado, titular, rfc_curp, motivo, id))
$$;

-- -----------------------------------------------------------------------------
-- Datos: Ana Prueba (RFC PUAN800101AB1, CURP PUAN800101MDFRBN09), otra Ana
-- Prueba (homónima: PUAN920315AB2, PUAN920315MJCRBN02) y Beto Prueba (sin RFC
-- ni CURP en su expediente), verificados, con sus cuentas IFPE y una sesión
-- con Step-Up cada uno. Sin MODO_DEMO (como producción).
-- -----------------------------------------------------------------------------
INSERT INTO kyc.clientes (id, tipo_persona, nombre, apellido_paterno, apellido_materno, rfc, curp, email, estatus_kyc,
                          kyc_verificado_en, nivel_riesgo_pld) VALUES
  ('a0000000-0000-0000-0000-00000000000a', 'FISICA', 'Ana', 'Prueba', NULL, 'PUAN800101AB1', 'PUAN800101MDFRBN09',
   'ana@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('a2000000-0000-0000-0000-0000000000a2', 'FISICA', 'Ana', 'Prueba', NULL, 'PUAN920315AB2', 'PUAN920315MJCRBN02',
   'ana.dos@example.mx', 'VERIFICADO', now(), 'BAJO'),
  ('b0000000-0000-0000-0000-00000000000b', 'FISICA', 'Beto', 'Prueba', NULL, NULL, NULL,
   'beto@example.mx', 'VERIFICADO', now(), 'BAJO');
INSERT INTO ifpe.cuentas (id, cliente_id, clabe) VALUES
  ('1a000000-0000-0000-0000-00000000001a', 'a0000000-0000-0000-0000-00000000000a', '646180157000000017'),
  ('1a200000-0000-0000-0000-0000000000a2', 'a2000000-0000-0000-0000-0000000000a2', '646180157000000062'),
  ('1b000000-0000-0000-0000-00000000001b', 'b0000000-0000-0000-0000-00000000000b', '646180157000000020');
UPDATE kyc.parametros SET permite_proveedor_simulado = false;

SELECT pg_temp.debe_pasar('sc_auth abre una sesión con Step-Up para cada cliente', ARRAY[
  'SET LOCAL ROLE sc_auth',
  $q$INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) VALUES
       ('5e000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a',
        now() + interval '60 minutes', TRUE, 'Chrome on macOS', '203.0.113.7'),
       ('5e000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-0000000000a2',
        now() + interval '60 minutes', TRUE, 'Chrome on Windows', '198.51.100.6'),
       ('5e000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-00000000000b',
        now() + interval '60 minutes', TRUE, 'Firefox on Linux', '198.51.100.3')$q$,
  'RESET ROLE']
  || pg_temp.verificar('5e000000-0000-0000-0000-000000000001') || pg_temp.verificar('5e000000-0000-0000-0000-000000000002')
  || pg_temp.verificar('5e000000-0000-0000-0000-000000000003'));

-- -----------------------------------------------------------------------------
-- Estructura y privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('rfc_curp_devuelto: VARCHAR(18), opcional', (
  SELECT data_type = 'character varying' AND character_maximum_length = 18 AND is_nullable = 'YES'
    FROM information_schema.columns
   WHERE table_schema = 'ifpe' AND table_name = 'verificaciones_clabe' AND column_name = 'rfc_curp_devuelto'));

SELECT pg_temp.exigir('sc_spei lo registra con el titular; sc_ifpe no lo elige; el cliente no lo lee; el auditor sí',
  has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'UPDATE')
  AND has_column_privilege('sc_spei', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'SELECT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'INSERT')
  AND NOT has_column_privilege('sc_ifpe', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'UPDATE')
  AND NOT has_column_privilege('sc_cliente', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'SELECT')
  AND has_column_privilege('sc_auditor', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'SELECT')
  AND NOT has_column_privilege('sc_auditor', 'ifpe.verificaciones_clabe', 'rfc_curp_devuelto', 'UPDATE'));

SELECT pg_temp.exigir('la comparación es inmutable y la alta de cuentas la vuelve a exigir, después de la de 0016/0034',
  (SELECT provolatile = 'i' FROM pg_proc WHERE oid = 'ifpe.rfc_curp_coincide(text,text,text)'::regprocedure)
  AND (SELECT array_agg(t.tgname::text ORDER BY t.tgname::text)
         FROM pg_trigger t
        WHERE t.tgrelid = 'ifpe.cuentas_vinculadas'::regclass AND NOT t.tgisinternal
          AND t.tgname::text LIKE 'trg_cuentas_vinculadas_validar%')
      = ARRAY['trg_cuentas_vinculadas_validar', 'trg_cuentas_vinculadas_validar_rfc_curp']);

-- -----------------------------------------------------------------------------
-- La regla (los mismos 21 vectores que VECTORES_RFC_CURP en
-- backend/src/patrimonio/verificacion.rs)
-- -----------------------------------------------------------------------------
CREATE TEMP TABLE vectores (n INTEGER, devuelto TEXT, rfc TEXT, curp TEXT, esperado BOOLEAN, que TEXT);
INSERT INTO vectores VALUES
  ( 1, NULL,                 'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'el banco no lo informó: decide el nombre'),
  ( 2, 'XAXX010101000',      'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'RFC genérico (público en general)'),
  ( 3, 'XEXX010101000',      'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'RFC genérico (extranjeros)'),
  ( 4, 'PUAN800101MDFRBN09', 'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'su CURP'),
  ( 5, 'PUAN800101HDFRBN01', 'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, 'la CURP de un homónimo nacido el mismo día'),
  ( 6, 'PUAN920315MJCRBN02', 'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, 'la CURP de un homónimo'),
  ( 7, 'PUAN800101AB1',      'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'su RFC'),
  ( 8, 'PUAN800101XY9',      'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, 'el RFC de un homónimo nacido el mismo día'),
  ( 9, 'PUAN800101',         'PUAN800101AB1', 'PUAN800101MDFRBN09', TRUE,  'su RFC sin homoclave'),
  (10, 'PUAN920315',         'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, 'un RFC sin homoclave de otra fecha'),
  (11, 'PUAN800101AB1',      NULL,            'PUAN800101MDFRBN09', FALSE, 'un RFC, sin RFC en el expediente'),
  (12, 'PUAN800101MDFRBN09', 'PUAN800101AB1', NULL,                 FALSE, 'una CURP, sin CURP en el expediente'),
  (13, 'PUAN800101',         NULL,            NULL,                 FALSE, 'un RFC sin homoclave, sin RFC en el expediente'),
  (14, NULL,                 NULL,            NULL,                 TRUE,  'nada que comparar: decide el nombre'),
  (15, 'XAXX010101000',      NULL,            NULL,                 TRUE,  'genérico y expediente sin RFC ni CURP'),
  (16, 'ABC010203XY4',       'ABC010203XY4',  NULL,                 TRUE,  'persona moral: su RFC'),
  (17, 'ABC010203',          'ABC010203XY4',  NULL,                 TRUE,  'persona moral: su RFC sin homoclave'),
  (18, 'ABC010203XY5',       'ABC010203XY4',  NULL,                 FALSE, 'persona moral: otra homoclave'),
  (19, 'ABC010203X',         'ABC010203XY4',  NULL,                 FALSE, '10 caracteres que empiezan un RFC de 12'),
  (20, 'PUAN800101A',        'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, '11 caracteres: ni RFC ni CURP'),
  (21, 'PUAN800101MDFRBN0',  'PUAN800101AB1', 'PUAN800101MDFRBN09', FALSE, '17 caracteres: una CURP incompleta');

SELECT pg_temp.exigir(format('vector %s: %s', n, que), ifpe.rfc_curp_coincide(devuelto, rfc, curp) IS NOT DISTINCT FROM esperado)
  FROM vectores ORDER BY n;

SELECT pg_temp.exigir('la comparación nunca es NULL (falla cerrado)', (
  SELECT bool_and(ifpe.rfc_curp_coincide(d, r, c) IS NOT NULL)
    FROM unnest(ARRAY[NULL, '', 'PUAN800101', 'PUAN800101AB1', 'PUAN800101MDFRBN09', 'XAXX010101000']) d,
         unnest(ARRAY[NULL, '', 'PUAN800101AB1']) r,
         unnest(ARRAY[NULL, '', 'PUAN800101MDFRBN09']) c));

-- -----------------------------------------------------------------------------
-- Pedirla y enviarla (como 0034)
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_pasar('Ana pide cuatro verificaciones; la otra Ana, una; Beto, dos; el proveedor acepta los centavos',
  pg_temp.pedir('f3500000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-00000000000a', '012180000012121212',
                '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC35VERIF0001')
  || pg_temp.pedir('f3500000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-00000000000a', '072180000022222222',
                   '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC35VERIF0002')
  || pg_temp.pedir('f3500000-0000-0000-0000-000000000003', 'a0000000-0000-0000-0000-00000000000a', '014180000034343432',
                   '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC35VERIF0003')
  || pg_temp.pedir('f3500000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-0000000000a2', '021180000078787872',
                   '5e000000-0000-0000-0000-000000000002', 'ANA PRUEBA', 'SC35VERIF0005')
  || pg_temp.pedir('f3500000-0000-0000-0000-000000000006', 'b0000000-0000-0000-0000-00000000000b', '030180000011111111',
                   '5e000000-0000-0000-0000-000000000003', 'BETO PRUEBA', 'SC35VERIF0006')
  || pg_temp.pedir('f3500000-0000-0000-0000-000000000007', 'b0000000-0000-0000-0000-00000000000b', '044180000044444443',
                   '5e000000-0000-0000-0000-000000000003', 'BETO PRUEBA', 'SC35VERIF0007')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000001', 'STP35001')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000002', 'STP35002')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000003', 'STP35003')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000005', 'STP35005')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000006', 'STP35006')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000007', 'STP35007'));

SELECT pg_temp.exigir('una verificación nace sin RFC o CURP del banco', (
  SELECT bool_and(rfc_curp_devuelto IS NULL) AND count(*) = 6 FROM ifpe.verificaciones_clabe));

-- -----------------------------------------------------------------------------
-- El formato y cuándo se fija
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('el RFC o CURP se fija al terminar, no antes', pg_temp.spei(
  $q$UPDATE ifpe.verificaciones_clabe SET rfc_curp_devuelto = 'PUAN800101AB1'
      WHERE id = 'f3500000-0000-0000-0000-000000000001'$q$), 'SC_VERIFICACION_CLABE_INMUTABLE');

SELECT pg_temp.debe_fallar('ni sin el titular (una falla sin CEP no trae RFC)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'FALLIDA', NULL, 'PUAN800101AB1', 'el banco devolvió el centavo'),
  'ck_verificaciones_clabe_rfc_curp_titular');

SELECT pg_temp.debe_fallar('en minúsculas no se guarda (se normaliza antes)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'puan800101ab1'),
  'ck_verificaciones_clabe_rfc_curp_formato');

SELECT pg_temp.debe_fallar('ni con guiones o espacios',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'PUAN-800101-AB1'),
  'ck_verificaciones_clabe_rfc_curp_formato');

SELECT pg_temp.debe_fallar('ni "ND" (no disponible es NULL)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'ND'),
  'ck_verificaciones_clabe_rfc_curp_formato');

SELECT pg_temp.debe_fallar('ni 11 caracteres (ni RFC ni CURP)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'PUAN800101A'),
  'ck_verificaciones_clabe_rfc_curp_formato');

SELECT pg_temp.debe_fallar('ni una CURP con el sexo inválido',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'PUAN800101ZDFRBN09'),
  'ck_verificaciones_clabe_rfc_curp_formato');

SELECT pg_temp.debe_fallar('ni más de 18 caracteres',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'PUAN800101MDFRBN09X'),
  'value too long');

-- -----------------------------------------------------------------------------
-- El homónimo exacto: mismo nombre, otro RFC o CURP
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('VERIFICADA con el nombre de Ana y la CURP de la otra Ana',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'VERIFICADA', 'ANA PRUEBA', 'PUAN920315MJCRBN02'),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_fallar('ni con el RFC de un homónimo nacido el mismo día (otra homoclave)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'VERIFICADA', 'ANA PRUEBA', 'PUAN800101XY9'),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_pasar('el CEP de …1212 trae a la otra Ana (su nombre y su CURP): RECHAZADA_TITULAR',
  pg_temp.cep('f3500000-0000-0000-0000-000000000001', 'RECHAZADA_TITULAR', 'ANA PRUEBA', 'PUAN920315MJCRBN02'));

SELECT pg_temp.exigir('no vinculó cuenta; queda el RFC o CURP como evidencia y CLABE_VERIFICACION_RECHAZADA', (
  SELECT count(*) = 0 FROM ifpe.cuentas_vinculadas WHERE clabe = '012180000012121212')
  AND (SELECT estado = 'RECHAZADA_TITULAR' AND rfc_curp_devuelto = 'PUAN920315MJCRBN02' AND titular_devuelto = 'ANA PRUEBA'
              AND verificada_en IS NULL AND finalizada_en = now()
         FROM ifpe.verificaciones_clabe WHERE id = 'f3500000-0000-0000-0000-000000000001')
  AND (SELECT count(*) = 1 FROM kyc.eventos_autenticacion
        WHERE cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND evento = 'CLABE_VERIFICACION_RECHAZADA'
          AND detalle = '1212'));

SELECT pg_temp.debe_fallar('terminada, el RFC o CURP no cambia (ni para el dueño del esquema)', ARRAY[
  $q$UPDATE ifpe.verificaciones_clabe SET rfc_curp_devuelto = 'PUAN800101MDFRBN09'
      WHERE id = 'f3500000-0000-0000-0000-000000000001'$q$], 'SC_VERIFICACION_CLABE_CERRADA');

-- -----------------------------------------------------------------------------
-- Ana: su CURP, su RFC sin homoclave; una falla con evidencia
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('RECHAZADA_TITULAR cuando el nombre y la CURP son de Ana',
  pg_temp.cep('f3500000-0000-0000-0000-000000000002', 'RECHAZADA_TITULAR', 'ANA PRUEBA', 'PUAN800101MDFRBN09'),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_pasar('el CEP de …2222 trae su nombre y su CURP: VERIFICADA',
  pg_temp.cep('f3500000-0000-0000-0000-000000000002', 'VERIFICADA', 'ANA PRUEBA', 'PUAN800101MDFRBN09'));

SELECT pg_temp.exigir('la cuenta queda vinculada en la misma transacción, con la evidencia en su verificación', (
  SELECT count(*) = 1 AND bool_and(origen = 'VERIFICACION' AND estado = 'ACTIVA' AND clabe = '072180000022222222'
                                   AND cliente_id = 'a0000000-0000-0000-0000-00000000000a')
    FROM ifpe.cuentas_vinculadas WHERE verificacion_id = 'f3500000-0000-0000-0000-000000000002')
  AND (SELECT estado = 'VERIFICADA' AND rfc_curp_devuelto = 'PUAN800101MDFRBN09' AND verificada_en = now()
         FROM ifpe.verificaciones_clabe WHERE id = 'f3500000-0000-0000-0000-000000000002'));

SELECT pg_temp.debe_pasar('el CEP de …4343 trae su RFC sin homoclave: VERIFICADA',
  pg_temp.cep('f3500000-0000-0000-0000-000000000003', 'VERIFICADA', 'ANA PRUEBA', 'PUAN800101'));

SELECT pg_temp.debe_pasar('una cuarta verificación de Ana falla con el CEP como evidencia (titular y RFC)',
  pg_temp.pedir('f3500000-0000-0000-0000-000000000004', 'a0000000-0000-0000-0000-00000000000a', '002180000056565653',
                '5e000000-0000-0000-0000-000000000001', 'ANA PRUEBA', 'SC35VERIF0004')
  || pg_temp.enviada('f3500000-0000-0000-0000-000000000004', 'STP35004')
  || pg_temp.cep('f3500000-0000-0000-0000-000000000004', 'FALLIDA', 'ANA PRUEBA', 'PUAN800101AB1',
                 'no se pudo comparar el RFC o CURP que informó el banco'));

SELECT pg_temp.exigir('FALLIDA no vincula; Ana tiene dos cuentas activas, ambas con su RFC o CURP', (
  SELECT count(*) = 0 FROM ifpe.cuentas_vinculadas WHERE clabe = '002180000056565653')
  AND (SELECT count(*) = 2 AND bool_and(v.rfc_curp_devuelto IN ('PUAN800101MDFRBN09', 'PUAN800101'))
         FROM ifpe.cuentas_vinculadas cv JOIN ifpe.verificaciones_clabe v ON v.id = cv.verificacion_id
        WHERE cv.cliente_id = 'a0000000-0000-0000-0000-00000000000a' AND cv.estado = 'ACTIVA'));

-- -----------------------------------------------------------------------------
-- La otra Ana: su propio RFC
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('la otra Ana no se verifica con la CURP de Ana',
  pg_temp.cep('f3500000-0000-0000-0000-000000000005', 'VERIFICADA', 'ANA PRUEBA', 'PUAN800101MDFRBN09'),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_pasar('con su RFC, sí: VERIFICADA',
  pg_temp.cep('f3500000-0000-0000-0000-000000000005', 'VERIFICADA', 'ANA PRUEBA', 'PUAN920315AB2'));

-- -----------------------------------------------------------------------------
-- Beto: sin RFC ni CURP en su expediente
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('Beto no se verifica con una CURP que su expediente no tiene',
  pg_temp.cep('f3500000-0000-0000-0000-000000000006', 'VERIFICADA', 'BETO PRUEBA', 'PUBE850505HDFRBT03'),
  'SC_VERIFICACION_CLABE_TITULAR');

SELECT pg_temp.debe_pasar('es RECHAZADA_TITULAR (falla cerrado)',
  pg_temp.cep('f3500000-0000-0000-0000-000000000006', 'RECHAZADA_TITULAR', 'BETO PRUEBA', 'PUBE850505HDFRBT03'));

SELECT pg_temp.debe_pasar('con un RFC genérico decide el nombre: VERIFICADA',
  pg_temp.cep('f3500000-0000-0000-0000-000000000007', 'VERIFICADA', 'BETO PRUEBA', 'XAXX010101000'));

-- -----------------------------------------------------------------------------
-- La alta de la cuenta lo vuelve a exigir
-- -----------------------------------------------------------------------------
-- Si el expediente de Ana se corrige (otra CURP) después de verificar …2222,
-- esa verificación ya no vincula una cuenta, ni para el dueño del esquema.
UPDATE kyc.clientes SET curp = 'PUAN800101MDFRBN01' WHERE id = 'a0000000-0000-0000-0000-00000000000a';
SELECT pg_temp.debe_pasar('la institución da de baja la cuenta …2222 (sin sesión: el DBA)', ARRAY[
  $q$UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA' WHERE verificacion_id = 'f3500000-0000-0000-0000-000000000002'$q$]);

SELECT pg_temp.debe_fallar('volver a vincular …2222 con esa verificación', ARRAY[
  $q$INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
     VALUES ('a0000000-0000-0000-0000-00000000000a', '072180000022222222', '072', 'ANA PRUEBA', 'VERIFICACION',
             'f3500000-0000-0000-0000-000000000002')$q$],
  'el RFC o CURP que informó el banco en la verificación no es el del cliente');

-- -----------------------------------------------------------------------------
-- El cliente no lo lee
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('el cliente no lee el RFC o CURP que informó el banco', ARRAY[
  $q$SELECT set_config('sc.cliente_actual', 'a0000000-0000-0000-0000-00000000000a', true)$q$,
  'SET LOCAL ROLE sc_cliente',
  'SELECT rfc_curp_devuelto FROM ifpe.verificaciones_clabe'], 'permission denied');

\o
\echo 'tests/db/0035_stp_cep_rfc.sql: todas las pruebas pasaron (ROLLBACK)'
ROLLBACK;
