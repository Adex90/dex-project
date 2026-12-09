-- =============================================================================
-- 0031 · Calendario de eventos corporativos (roadmap 12)
-- =============================================================================
--
-- `mercado.eventos_corporativos`: el catálogo de lo que les pasa a los activos
-- del mercado en fechas conocidas: dividendos, reportes trimestrales,
-- vencimientos y cortes de cupón, con lo que se estima (un rendimiento anual o
-- un monto) y si la fecha ya la confirmó el emisor. Es información pública del
-- mercado: la leen el cliente y el mercado; solo el dueño del esquema la
-- escribe (operaciones la mantiene, como los precios hasta el oráculo).
--
-- La API (`GET /api/v1/market/corporate-events`) le suma, para cada cliente,
-- los vencimientos de sus propias inversiones a plazo (`sofom.contratos_mutuo`,
-- VIGENTE): no se copian aquí, se proyectan de sus contratos al leer.
--
-- Los eventos de muestra son los de los activos del catálogo, con fechas
-- relativas al día de la migración y su calendario real:
--
--   STSLA     el reporte trimestral de Tesla, Inc. (el primer miércoles a 22
--             días o más del cierre de cada trimestre; Tesla no paga dividendos)
--   AUG1      la certificación trimestral de la custodia del oro y de la plata
--   AGT1      (el segundo viernes tras el cierre de cada trimestre)
--   CETES28   los vencimientos semanales de los CETES a 28 días (jueves: la
--             subasta de Banxico liquida en jueves), con su rendimiento
--   SCT28     el vencimiento de cada ciclo de 28 días del T-bill sintético
--
-- Ningún activo de hoy paga dividendo ni cupón (los CETES y el T-bill
-- sintético son de descuento): esos tipos quedan para los que se listen.
-- Las fechas de los emisores son estimadas (`confirmado` en falso) hasta que
-- las confirman.
--
-- Rollback: la tabla no tiene dependientes; ver DEPLOYMENT.md.

CREATE TABLE mercado.eventos_corporativos (
    id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    ticker               TEXT          NOT NULL REFERENCES mercado.activos(ticker) ON DELETE RESTRICT,
    tipo                 TEXT          NOT NULL
                                       CHECK (tipo IN ('DIVIDENDO', 'REPORTE_TRIMESTRAL', 'VENCIMIENTO', 'CORTE_CUPON')),
    fecha                DATE          NOT NULL,
    titulo               TEXT          NOT NULL CHECK (length(btrim(titulo)) BETWEEN 3 AND 120),
    detalle              TEXT          NOT NULL CHECK (length(btrim(detalle)) BETWEEN 3 AND 600),
    -- Lo que se estima: un rendimiento anual en por ciento (un vencimiento, un
    -- cupón) o un monto en MXN por título (un dividendo, un cupón). Uno o ninguno.
    rendimiento_estimado NUMERIC(9,4)  CHECK (rendimiento_estimado > -100 AND rendimiento_estimado < 1000),
    monto_estimado       NUMERIC(18,8) CHECK (monto_estimado > 0),
    -- El emisor (o Banxico) ya fijó la fecha; si no, es la estimada por su calendario.
    confirmado           BOOLEAN       NOT NULL DEFAULT FALSE,
    creado_en            TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actualizado_en       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_eventos_corporativos UNIQUE (ticker, tipo, fecha),
    CONSTRAINT ck_eventos_un_estimado CHECK (num_nonnulls(rendimiento_estimado, monto_estimado) <= 1),
    -- Un reporte no estima nada; un dividendo, si acaso, un monto.
    CONSTRAINT ck_eventos_estimado_por_tipo CHECK (
        (tipo <> 'REPORTE_TRIMESTRAL' OR (rendimiento_estimado IS NULL AND monto_estimado IS NULL))
        AND (tipo <> 'DIVIDENDO' OR rendimiento_estimado IS NULL))
);
CREATE INDEX ix_eventos_corporativos_fecha ON mercado.eventos_corporativos (fecha, ticker);
CREATE TRIGGER trg_eventos_corporativos_actualizado_en BEFORE UPDATE ON mercado.eventos_corporativos
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

COMMENT ON TABLE mercado.eventos_corporativos IS
    'Calendario corporativo (0031): dividendos, reportes trimestrales, vencimientos y cortes de cupón de los activos '
    'del mercado, con su estimado y si la fecha está confirmada. Lectura del cliente y del mercado; escribe el dueño.';

-- El primer día de la semana `isodow` (1 = lunes ... 7 = domingo) en `desde` o después.
CREATE FUNCTION mercado.dia_de_semana_desde(desde DATE, isodow INTEGER)
RETURNS DATE
LANGUAGE sql IMMUTABLE STRICT
AS $$ SELECT desde + ((isodow - extract(isodow FROM desde)::int + 7) % 7) $$;

-- -----------------------------------------------------------------------------
-- Eventos de muestra, relativos al día de la migración
-- -----------------------------------------------------------------------------
-- Los dos cierres de trimestre siguientes.
WITH cierres AS (
    SELECT (date_trunc('quarter', current_date) + make_interval(months => 3 * n))::date - 1 AS cierre
      FROM generate_series(1, 2) AS n
)
INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle)
SELECT 'STSLA', 'REPORTE_TRIMESTRAL', mercado.dia_de_semana_desde(cierre + 22, 3),
       format('Tesla Q%s %s earnings', extract(quarter FROM cierre), extract(year FROM cierre)),
       'Estimated date of Tesla, Inc. quarterly results, after the US market close; the company confirms it about '
       'three weeks ahead. STSLA tracks the share price: it moves with the results. Tesla pays no dividend.'
  FROM cierres
UNION ALL
SELECT t.ticker, 'REPORTE_TRIMESTRAL', mercado.dia_de_semana_desde(cierre + 8, 5),
       format('%s custody attestation, Q%s %s', t.metal, extract(quarter FROM cierre), extract(year FROM cierre)),
       format('Independent attestation of the %s held in custody against the %s tokens outstanding: bar list, '
              'weights and assay at quarter end.', lower(t.metal), t.ticker)
  FROM cierres, (VALUES ('AUG1', 'Gold'), ('AGT1', 'Silver')) AS t(ticker, metal);

-- CETES a 28 días: el vencimiento de cada jueves de las próximas ocho semanas,
-- con el rendimiento del catálogo. La subasta de Banxico liquida en jueves.
INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle, rendimiento_estimado, confirmado)
SELECT 'CETES28', 'VENCIMIENTO', mercado.dia_de_semana_desde(current_date + 1, 4) + 7 * n,
       '28-day CETES weekly maturity',
       'A weekly series of 28-day CETES matures at its face value of 10 MXN per title; the position rolls into the '
       'next auction at the new primary rate. The yield shown is today''s annual rate.',
       a.rendimiento_anual, TRUE
  FROM generate_series(0, 7) AS n, mercado.activos a
 WHERE a.ticker = 'CETES28';

-- El T-bill sintético a 28 días: el fin de cada uno de sus próximos tres ciclos.
INSERT INTO mercado.eventos_corporativos (ticker, tipo, fecha, titulo, detalle, rendimiento_estimado, confirmado)
SELECT 'SCT28', 'VENCIMIENTO', mercado.dia_de_semana_desde(current_date + 1, 1) + 28 * n,
       'Synthetic T-bill 28-day cycle ends',
       'SCT28 completes its 28-day cycle at face value and starts the next one at the rate of that day. '
       'The yield shown is today''s annual rate.',
       a.rendimiento_anual, TRUE
  FROM generate_series(0, 2) AS n, mercado.activos a
 WHERE a.ticker = 'SCT28';

-- -----------------------------------------------------------------------------
-- Privilegios
-- -----------------------------------------------------------------------------
-- Información pública del mercado: la leen el cliente y el mercado; solo el dueño la escribe.
GRANT SELECT ON mercado.eventos_corporativos TO sc_cliente, sc_mercado, sc_auditor;
