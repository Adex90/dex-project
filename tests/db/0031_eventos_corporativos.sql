-- =============================================================================
--  Pruebas de la migración 0031 (el calendario de eventos corporativos).
--  Corren en una transacción que termina en ROLLBACK: no dejan datos.
--
--    psql "$DATABASE_URL" -f tests/db/0031_eventos_corporativos.sql
--
--  Lo que la base de datos garantiza:
--  - el catálogo: cada evento de un activo del mercado, de uno de los cuatro
--    tipos, una vez por activo, tipo y fecha; a lo más un estimado (un
--    rendimiento o un monto) y el que su tipo admite: un reporte no estima
--    nada, un dividendo a lo más un monto;
--  - los eventos de muestra: los de los cinco activos, en fechas por venir y
--    en el día de la semana de su calendario (Tesla en miércoles, las
--    certificaciones en viernes, los CETES en jueves, el T-bill sintético cada
--    28 días), con el rendimiento del catálogo; ningún dividendo ni cupón
--    inventado;
--  - solo el dueño del esquema escribe; el cliente y el mercado leen.
--  backend/tests/eventos_corporativos.rs cubre la API (y los vencimientos de
--  las inversiones a plazo de cada cliente).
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

-- Un evento de prueba (el dueño del esquema).
CREATE FUNCTION pg_temp.evento(ticker TEXT, tipo TEXT, rendimiento TEXT DEFAULT 'NULL', monto TEXT DEFAULT 'NULL',
                               fecha TEXT DEFAULT 'current_date + 300') RETURNS TEXT[]
LANGUAGE sql AS $$
    SELECT ARRAY[format($q$INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle,
                                                                     rendimiento_estimado, monto_estimado)
                          VALUES (%L, %L, %s, 'Evento de prueba', 'Detalle de prueba', %s, %s)$q$,
                        ticker, tipo, fecha, rendimiento, monto)]
$$;

-- -----------------------------------------------------------------------------
-- 1. La semana de un calendario
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('el primer día de la semana pedida, en la fecha dada o después', (
  SELECT bool_and(mercado.dia_de_semana_desde(d, w) >= d
                  AND mercado.dia_de_semana_desde(d, w) < d + 7
                  AND extract(isodow FROM mercado.dia_de_semana_desde(d, w)) = w)
    FROM generate_series(date '2026-11-30', date '2026-12-13', interval '1 day') AS g(d0),
         LATERAL (SELECT d0::date AS d) x, generate_series(1, 7) AS w)
  AND mercado.dia_de_semana_desde(date '2026-12-03', 4) = date '2026-12-03'
  AND mercado.dia_de_semana_desde(date '2027-01-22', 3) = date '2027-01-27');

-- -----------------------------------------------------------------------------
-- 2. Los eventos de muestra
-- -----------------------------------------------------------------------------
SELECT pg_temp.exigir('los cinco activos: dos reportes de Tesla, dos certificaciones de cada metal, ocho CETES, tres ciclos', (
  SELECT array_agg(format('%s/%s/%s', ticker, tipo, n) ORDER BY ticker, tipo)
         = ARRAY['AGT1/REPORTE_TRIMESTRAL/2', 'AUG1/REPORTE_TRIMESTRAL/2', 'CETES28/VENCIMIENTO/8',
                 'SCT28/VENCIMIENTO/3', 'STSLA/REPORTE_TRIMESTRAL/2']
    FROM (SELECT ticker, tipo, count(*) AS n FROM mercado.eventos_corporativos GROUP BY ticker, tipo) c));
-- Lo más lejano que siembra la 0031: el reporte de Tesla del segundo cierre de
-- trimestre por venir, a más tardar 28 días después de él (unos 210 días al
-- empezar un trimestre).
SELECT pg_temp.exigir('todos por venir, a más tardar en el reporte del segundo cierre de trimestre', (
  SELECT bool_and(fecha > current_date
                  AND fecha <= (date_trunc('quarter', current_date) + interval '6 months')::date - 1 + 28)
    FROM mercado.eventos_corporativos));
SELECT pg_temp.exigir('ningún dividendo ni cupón inventado: Tesla no paga dividendos y los T-bills son de descuento', (
  SELECT count(*) = 0 FROM mercado.eventos_corporativos WHERE tipo IN ('DIVIDENDO', 'CORTE_CUPON')));
SELECT pg_temp.exigir('Tesla reporta en miércoles, a 22 días o más del cierre del trimestre que reporta', (
  SELECT bool_and(extract(isodow FROM fecha) = 3
                  AND fecha >= (date_trunc('quarter', fecha) - interval '1 day')::date + 22
                  AND titulo ~ '^Tesla Q[1-4] 20[0-9]{2} earnings$'
                  AND NOT confirmado AND rendimiento_estimado IS NULL AND monto_estimado IS NULL)
    FROM mercado.eventos_corporativos WHERE ticker = 'STSLA'));
SELECT pg_temp.exigir('las certificaciones de la custodia, en el segundo viernes tras el cierre, el oro y la plata juntos', (
  SELECT bool_and(extract(isodow FROM fecha) = 5 AND extract(day FROM fecha) BETWEEN 8 AND 14
                  AND extract(month FROM fecha) IN (1, 4, 7, 10) AND NOT confirmado)
    FROM mercado.eventos_corporativos WHERE ticker IN ('AUG1', 'AGT1'))
  AND (SELECT array_agg(fecha ORDER BY fecha) FROM mercado.eventos_corporativos WHERE ticker = 'AUG1')
      = (SELECT array_agg(fecha ORDER BY fecha) FROM mercado.eventos_corporativos WHERE ticker = 'AGT1'));
SELECT pg_temp.exigir('los CETES vencen cada jueves de las próximas ocho semanas, con el rendimiento del catálogo', (
  SELECT bool_and(extract(isodow FROM e.fecha) = 4 AND e.rendimiento_estimado = a.rendimiento_anual AND e.confirmado)
         AND max(e.fecha) - min(e.fecha) = 49 AND min(e.fecha) <= current_date + 7
    FROM mercado.eventos_corporativos e JOIN mercado.activos a USING (ticker) WHERE e.ticker = 'CETES28'));
SELECT pg_temp.exigir('el T-bill sintético cierra un ciclo cada 28 días, a 10.25 %', (
  SELECT array_agg(fecha - lag ORDER BY fecha) FILTER (WHERE lag IS NOT NULL) = ARRAY[28, 28]
         AND bool_and(rendimiento_estimado = 10.2500)
    FROM (SELECT fecha, rendimiento_estimado, lag(fecha) OVER (ORDER BY fecha) AS lag
            FROM mercado.eventos_corporativos WHERE ticker = 'SCT28') s));

-- -----------------------------------------------------------------------------
-- 3. Lo que el catálogo admite
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('un tipo que no existe', pg_temp.evento('AUG1', 'SPLIT'), 'eventos_corporativos_tipo_check');
SELECT pg_temp.debe_fallar('un activo que no está en el mercado', pg_temp.evento('NVDA', 'DIVIDENDO'),
  'eventos_corporativos_ticker_fkey');
SELECT pg_temp.debe_fallar('el mismo evento dos veces',
  pg_temp.evento('STSLA', 'DIVIDENDO', monto => '1.5') || pg_temp.evento('STSLA', 'DIVIDENDO', monto => '2'),
  'ux_eventos_corporativos');
SELECT pg_temp.debe_fallar('un reporte que estima algo', pg_temp.evento('STSLA', 'REPORTE_TRIMESTRAL', rendimiento => '5'),
  'ck_eventos_estimado_por_tipo');
SELECT pg_temp.debe_fallar('un dividendo con un rendimiento en lugar de un monto',
  pg_temp.evento('STSLA', 'DIVIDENDO', rendimiento => '1.2'), 'ck_eventos_estimado_por_tipo');
SELECT pg_temp.debe_fallar('un rendimiento y un monto a la vez',
  pg_temp.evento('CETES28', 'CORTE_CUPON', rendimiento => '7', monto => '0.35'), 'ck_eventos_un_estimado');
SELECT pg_temp.debe_fallar('un monto de cero', pg_temp.evento('STSLA', 'DIVIDENDO', monto => '0'),
  'eventos_corporativos_monto_estimado_check');
SELECT pg_temp.debe_fallar('sin título', ARRAY[
  $q$INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle)
     VALUES ('AUG1', 'REPORTE_TRIMESTRAL', current_date + 300, '  ', 'Detalle')$q$], 'eventos_corporativos_titulo_check');
SELECT pg_temp.exigir_y_deshacer('un dividendo con su monto por título, un cupón con su rendimiento',
  pg_temp.evento('STSLA', 'DIVIDENDO', monto => '1.25') || pg_temp.evento('CETES28', 'CORTE_CUPON', rendimiento => '7.1'),
  $q$SELECT count(*) = 2 FROM mercado.eventos_corporativos WHERE tipo IN ('DIVIDENDO', 'CORTE_CUPON')$q$);
SELECT pg_temp.exigir_y_deshacer('el emisor confirma la fecha: se corrige, y queda cuándo', ARRAY[
  $q$UPDATE mercado.eventos_corporativos SET confirmado = TRUE, actualizado_en = now() - interval '1 day'
      WHERE ticker = 'STSLA'$q$],
  $q$SELECT bool_and(confirmado AND actualizado_en >= now()) FROM mercado.eventos_corporativos WHERE ticker = 'STSLA'$q$);

-- -----------------------------------------------------------------------------
-- 4. Privilegios
-- -----------------------------------------------------------------------------
SELECT pg_temp.debe_fallar('el cliente lee y no escribe', ARRAY[
  'SET LOCAL ROLE sc_cliente',
  $q$INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle)
     VALUES ('AUG1', 'REPORTE_TRIMESTRAL', current_date + 300, 'Falso', 'Falso')$q$], 'permission denied');
SELECT pg_temp.debe_fallar('el mercado tampoco escribe', ARRAY[
  'SET LOCAL ROLE sc_mercado', 'UPDATE mercado.eventos_corporativos SET confirmado = TRUE'], 'permission denied');
SELECT pg_temp.exigir('el cliente y el mercado leen el calendario entero (es información pública)', (
  SELECT array_agg(DISTINCT grantee::text ORDER BY grantee::text) = ARRAY['sc_auditor', 'sc_cliente', 'sc_mercado']
    FROM information_schema.role_table_grants
   WHERE table_schema = 'mercado' AND table_name = 'eventos_corporativos' AND grantee LIKE 'sc\_%')
  AND NOT EXISTS (SELECT 1 FROM information_schema.role_table_grants
                   WHERE table_schema = 'mercado' AND table_name = 'eventos_corporativos' AND grantee LIKE 'sc\_%'
                     AND privilege_type <> 'SELECT'));

\o
\echo tests/db/0031_eventos_corporativos.sql: todas las pruebas pasaron (ROLLBACK)
ROLLBACK;
