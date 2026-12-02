-- =============================================================================
-- 0030 · Divisas: custodia en dólares y conversión MXN <-> USD (roadmap 6)
-- =============================================================================
--
-- El cliente guarda dólares junto a sus pesos y los cambia en un instante,
-- con el tipo de cambio a la vista y el diferencial dicho de antemano.
--
--  1. Rol `sc_divisas`: el único que cotiza y convierte. En la IFPE solo
--     escribe `saldo_disponible`, la reserva MXN y sus dos movimientos nuevos;
--     en los dólares, su cuenta, su reserva y su ledger.
--  2. El tipo de cambio de referencia (`ifpe.tasas_cambio`): la media del
--     mercado, el diferencial por lado (puntos base), la vigencia de una
--     cotización y la fuente (SIMULADO hasta el oráculo, como los precios del
--     mercado). Una tasa del oráculo más vieja que su antigüedad máxima no
--     cotiza.
--  3. La custodia en dólares (`ifpe.reserva_divisas`) y su estado agregado
--     (`ifpe.estado_reserva_divisas`): Σ saldos en USD de los clientes =
--     Σ custodia en USD al COMMIT (SC_RESERVA_100), como en pesos.
--  4. Las cuentas en dólares (`ifpe.cuentas_divisas`): una por cliente, ligada
--     a su bóveda MXN, con 8 decimales como todo saldo; su saldo es siempre el
--     que su ledger justifica (sombras y verificación diferida).
--  5. El ledger en dólares (`ifpe.transacciones_divisas`): inmutable y
--     encadenado (SHA-256, cabeza propia, `SC-FX-v1`). COMPRA_DIVISAS abona al
--     cliente y a la custodia; VENTA_DIVISAS carga a ambos.
--  6. Las cotizaciones (`ifpe.cotizaciones_divisas`): la base de datos fija la
--     media, la compra (bid), la venta (ask), el diferencial, la fuente y la
--     vigencia, la escriba quien la escriba. venta = ⌈media·(1+d)⌉ y compra =
--     ⌊media·(1−d)⌋ a 4 decimales (la convención del USD/MXN), d en puntos base.
--  7. Las conversiones (`ifpe.conversiones_divisas`): una por cotización, con
--     sus dos movimientos en la misma transacción. Los importes son centavos
--     exactos: el cliente da lo que vende y recibe lo que compra redondeado
--     hacia abajo al centavo (sin residuos que no se puedan mover):
--         MXN -> USD: usd = ⌊mxn / venta⌋ al centavo
--         USD -> MXN: mxn = ⌊usd · compra⌋ al centavo
--     y el costo del diferencial frente a la media, exacto. Una cotización
--     vencida o ajena no convierte; un cliente congelado tampoco, en ningún
--     sentido (el error constante, sin aviso).
--  8. El ledger MXN gana COMPRA_DIVISAS (sale de la bóveda y de la reserva en
--     pesos) y VENTA_DIVISAS (entra a ambas): el saldo cambia, así que la
--     versión de la bóveda sube y el WebSocket la envía.
--  9. PLD: la compra de dólares es el canal COMPRA_DIVISAS (SALIDA), como la
--     compra en el mercado: se evalúa antes de escribir, cuenta para la
--     velocidad y el volumen y no entra en las bandas de estructuración ni de
--     paso rápido. La venta no se evalúa (dinero del cliente que regresa).
-- 10. Proof of Reserve: cada corte compromete las cuentas en dólares en un
--     árbol de sumas propio (hoja = cuenta y saldo en USD, con su sal y el
--     orden barajado) con su total, la custodia en USD y el ancla del ledger
--     en dólares. Obligatorio en cuanto hay movimientos en USD.
-- 11. La actividad del cliente (`ifpe.v_actividad`, 0029) muestra cada
--     conversión con lo que pagó o recibió en pesos, los dólares y la tasa.
--
-- Rollback: las tablas nuevas no tienen dependientes fuera de esta migración;
-- los movimientos COMPRA_DIVISAS / VENTA_DIVISAS son ledger inmutable. Ver
-- DEPLOYMENT.md.

-- -----------------------------------------------------------------------------
-- 1. Rol
-- -----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sc_divisas') THEN
        CREATE ROLE sc_divisas NOLOGIN;
    END IF;
    EXECUTE format('GRANT sc_divisas TO %I', current_user);
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Tipo de cambio de referencia
-- -----------------------------------------------------------------------------
-- MXN por un dólar. Solo el dueño del esquema la cambia (el oráculo, cuando
-- exista, escribirá aquí con fuente ORACULO).
CREATE TABLE ifpe.tasas_cambio (
    moneda                  CHAR(3)       PRIMARY KEY CHECK (moneda = 'USD'),
    tasa_media              NUMERIC(18,8) NOT NULL CHECK (tasa_media > 0 AND tasa_media = round(tasa_media, 4)),
    -- Por lado: 30 = 0.30 % sobre la media al comprar y al vender.
    diferencial_pb          INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    vigencia_cotizacion_seg INTEGER       NOT NULL CHECK (vigencia_cotizacion_seg BETWEEN 5 AND 120),
    antiguedad_maxima_seg   INTEGER       NOT NULL DEFAULT 300 CHECK (antiguedad_maxima_seg BETWEEN 10 AND 3600),
    fuente                  TEXT          NOT NULL CHECK (fuente IN ('SIMULADO', 'ORACULO')),
    tasa_en                 TIMESTAMPTZ   NOT NULL DEFAULT now(),
    operable                BOOLEAN       NOT NULL DEFAULT TRUE,
    actualizado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    -- La venta (ask) por arriba de la media y la compra (bid) por abajo, aun
    -- redondeadas al cuarto decimal.
    CONSTRAINT ck_tasas_cambio_diferencial CHECK (floor(tasa_media * (10000 - diferencial_pb)) > 0)
);
CREATE TRIGGER trg_tasas_cambio_actualizado_en BEFORE UPDATE ON ifpe.tasas_cambio
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

INSERT INTO ifpe.tasas_cambio (moneda, tasa_media, diferencial_pb, vigencia_cotizacion_seg, fuente)
VALUES ('USD', 18.4500, 30, 30, 'SIMULADO');

COMMENT ON TABLE ifpe.tasas_cambio IS
    'Tipo de cambio de referencia (0030): MXN por unidad de la divisa, diferencial por lado en puntos base, '
    'vigencia de una cotización y fuente. SIMULADO solo cotiza en demostración (lo exige el backend).';

-- -----------------------------------------------------------------------------
-- 3. Custodia en dólares
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.reserva_divisas (
    id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    institucion    TEXT          NOT NULL CHECK (length(btrim(institucion)) BETWEEN 1 AND 120),
    numero_cuenta  TEXT          NOT NULL CHECK (length(btrim(numero_cuenta)) BETWEEN 1 AND 60),
    moneda         CHAR(3)       NOT NULL DEFAULT 'USD' CHECK (moneda = 'USD'),
    saldo          NUMERIC(18,8) NOT NULL DEFAULT 0,
    activa         BOOLEAN       NOT NULL DEFAULT TRUE,
    creado_en      TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actualizado_en TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ck_ifpe_reserva_divisas_saldo CHECK (saldo >= 0),
    CONSTRAINT ux_ifpe_reserva_divisas_cuenta UNIQUE (institucion, numero_cuenta)
);
CREATE TRIGGER trg_ifpe_reserva_divisas_actualizado_en BEFORE UPDATE ON ifpe.reserva_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

-- Lo que el ledger en dólares justifica de cada custodia (sombra).
CREATE TABLE ifpe.reserva_divisas_ledger (
    reserva_id UUID          PRIMARY KEY REFERENCES ifpe.reserva_divisas(id) ON DELETE RESTRICT,
    saldo      NUMERIC(20,8) NOT NULL DEFAULT 0
);

-- Pasivo con clientes y custodia, por moneda; deben ser iguales al COMMIT.
CREATE TABLE ifpe.estado_reserva_divisas (
    moneda          CHAR(3)       PRIMARY KEY CHECK (moneda = 'USD'),
    pasivo_clientes NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK (pasivo_clientes >= 0),
    activo_reserva  NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK (activo_reserva >= 0),
    actualizado_en  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
INSERT INTO ifpe.estado_reserva_divisas (moneda) VALUES ('USD');

CREATE FUNCTION ifpe.fn_acumular_reserva_divisas()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    delta NUMERIC(20, 8);
BEGIN
    delta := CASE TG_OP
        WHEN 'INSERT' THEN NEW.saldo
        WHEN 'UPDATE' THEN NEW.saldo - OLD.saldo
        WHEN 'DELETE' THEN -OLD.saldo
    END;
    IF delta <> 0 THEN
        UPDATE ifpe.estado_reserva_divisas
           SET activo_reserva = activo_reserva + delta, actualizado_en = now()
         WHERE moneda = 'USD';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_reserva_divisas_activo AFTER INSERT OR UPDATE OF saldo OR DELETE ON ifpe.reserva_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_acumular_reserva_divisas();

CREATE FUNCTION ifpe.fn_verificar_reserva_divisas_100()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    e ifpe.estado_reserva_divisas%ROWTYPE;
BEGIN
    -- Se relee la fila: el NEW del evento diferido puede no ser el estado final.
    SELECT * INTO e FROM ifpe.estado_reserva_divisas WHERE moneda = NEW.moneda;
    IF e.pasivo_clientes <> e.activo_reserva THEN
        RAISE EXCEPTION 'SC_RESERVA_100: pasivo con clientes en % (%) <> custodia en % (%). Transacción abortada.',
            e.moneda, e.pasivo_clientes, e.moneda, e.activo_reserva
            USING ERRCODE = 'check_violation',
                  HINT = 'Toda conversión mueve la custodia en dólares por el mismo monto, en la misma transacción.';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_reserva_divisas_100 AFTER INSERT OR UPDATE ON ifpe.estado_reserva_divisas
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_reserva_divisas_100();

-- -----------------------------------------------------------------------------
-- 4. Cuentas en dólares
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.cuentas_divisas (
    id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id       UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    -- La bóveda MXN del cliente: su identidad en la reserva y su versión.
    cuenta_ifpe_id   UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    moneda           CHAR(3)       NOT NULL DEFAULT 'USD' CHECK (moneda = 'USD'),
    saldo_disponible NUMERIC(18,8) NOT NULL DEFAULT 0,
    creado_en        TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actualizado_en   TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ck_ifpe_cuentas_divisas_saldo CHECK (saldo_disponible >= 0),
    CONSTRAINT ux_ifpe_cuentas_divisas_cliente UNIQUE (cliente_id, moneda),
    CONSTRAINT ux_ifpe_cuentas_divisas_boveda UNIQUE (cuenta_ifpe_id, moneda)
);
CREATE TRIGGER trg_ifpe_cuentas_divisas_actualizado_en BEFORE UPDATE ON ifpe.cuentas_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

-- Lo que el ledger en dólares justifica de cada cuenta (sombra).
CREATE TABLE ifpe.saldos_divisas_ledger (
    cuenta_divisas_id UUID          PRIMARY KEY REFERENCES ifpe.cuentas_divisas(id) ON DELETE RESTRICT,
    disponible        NUMERIC(20,8) NOT NULL DEFAULT 0
);

-- Nace en cero, ligada a la bóveda MXN de su propio cliente; nunca cambia de dueño.
CREATE FUNCTION ifpe.fn_cuenta_divisas_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (NEW.cliente_id, NEW.cuenta_ifpe_id, NEW.moneda) IS DISTINCT FROM (OLD.cliente_id, OLD.cuenta_ifpe_id, OLD.moneda) THEN
            RAISE EXCEPTION 'SC_CUENTA_INMUTABLE: el cliente, la bóveda y la moneda de una cuenta en divisas no cambian'
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ifpe.cuentas c
                    WHERE c.id = NEW.cuenta_ifpe_id AND c.cliente_id = NEW.cliente_id AND c.moneda = 'MXN') THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: la cuenta % no es la bóveda MXN del cliente %',
            NEW.cuenta_ifpe_id, NEW.cliente_id;
    END IF;
    IF NEW.saldo_disponible <> 0 THEN
        RAISE EXCEPTION 'SC_SALDO_SIN_LEDGER: una cuenta en divisas nace sin saldo (%)', NEW.saldo_disponible
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_divisas_coherente
    BEFORE INSERT OR UPDATE OF cliente_id, cuenta_ifpe_id, moneda ON ifpe.cuentas_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_cuenta_divisas_coherente();

CREATE FUNCTION ifpe.fn_acumular_pasivo_divisas()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    delta NUMERIC(20, 8);
BEGIN
    delta := CASE TG_OP
        WHEN 'INSERT' THEN NEW.saldo_disponible
        WHEN 'UPDATE' THEN NEW.saldo_disponible - OLD.saldo_disponible
        WHEN 'DELETE' THEN -OLD.saldo_disponible
    END;
    IF delta <> 0 THEN
        UPDATE ifpe.estado_reserva_divisas
           SET pasivo_clientes = pasivo_clientes + delta, actualizado_en = now()
         WHERE moneda = 'USD';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_divisas_pasivo
    AFTER INSERT OR UPDATE OF saldo_disponible OR DELETE ON ifpe.cuentas_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_acumular_pasivo_divisas();

-- Saldo vivo = saldo que el ledger en dólares justifica, cuenta por cuenta y custodia por custodia.
CREATE FUNCTION ifpe.fn_verificar_divisas_vs_ledger()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    clave  UUID;
    vivo   NUMERIC;
    sombra NUMERIC;
BEGIN
    IF TG_TABLE_NAME IN ('cuentas_divisas', 'saldos_divisas_ledger') THEN
        IF TG_TABLE_NAME = 'cuentas_divisas' THEN clave := NEW.id; ELSE clave := NEW.cuenta_divisas_id; END IF;
        SELECT saldo_disponible INTO vivo FROM ifpe.cuentas_divisas WHERE id = clave;
        SELECT disponible INTO sombra FROM ifpe.saldos_divisas_ledger WHERE cuenta_divisas_id = clave;
    ELSE
        IF TG_TABLE_NAME = 'reserva_divisas' THEN clave := NEW.id; ELSE clave := NEW.reserva_id; END IF;
        SELECT saldo INTO vivo FROM ifpe.reserva_divisas WHERE id = clave;
        SELECT saldo INTO sombra FROM ifpe.reserva_divisas_ledger WHERE reserva_id = clave;
    END IF;
    IF coalesce(vivo, 0) <> coalesce(sombra, 0) THEN
        RAISE EXCEPTION 'SC_SALDO_SIN_LEDGER: ifpe.% % tiene saldo % pero el ledger en dólares justifica %',
            TG_TABLE_NAME, clave, coalesce(vivo, 0), coalesce(sombra, 0)
            USING ERRCODE = 'check_violation',
                  HINT = 'Todo cambio de saldo en dólares debe registrarse en su ledger, en la misma transacción.';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_cuentas_divisas_saldo_ledger
    AFTER INSERT OR UPDATE OF saldo_disponible ON ifpe.cuentas_divisas
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_divisas_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_sombra_divisas_saldo_ledger
    AFTER INSERT OR UPDATE ON ifpe.saldos_divisas_ledger
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_divisas_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_reserva_divisas_saldo_ledger
    AFTER INSERT OR UPDATE OF saldo ON ifpe.reserva_divisas
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_divisas_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_sombra_reserva_divisas_saldo_ledger
    AFTER INSERT OR UPDATE ON ifpe.reserva_divisas_ledger
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_divisas_vs_ledger();

-- -----------------------------------------------------------------------------
-- 5. Ledger en dólares
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.ledger_divisas_cabeza (
    id               BOOLEAN  PRIMARY KEY DEFAULT TRUE CHECK (id),
    ultima_secuencia BIGINT   NOT NULL DEFAULT 0 CHECK (ultima_secuencia >= 0),
    ultimo_hash      CHAR(64) NOT NULL DEFAULT nucleo.hash_genesis()
);
INSERT INTO ifpe.ledger_divisas_cabeza DEFAULT VALUES;

CREATE TABLE ifpe.transacciones_divisas (
    id                 UUID          PRIMARY KEY,
    secuencia          BIGINT        NOT NULL,
    -- COMPRA_DIVISAS: el cliente compra dólares (abono a su cuenta y a la custodia).
    -- VENTA_DIVISAS: el cliente vende dólares (cargo a ambas).
    tipo               TEXT          NOT NULL CHECK (tipo IN ('COMPRA_DIVISAS', 'VENTA_DIVISAS')),
    cuenta_divisas_id  UUID          NOT NULL REFERENCES ifpe.cuentas_divisas(id) ON DELETE RESTRICT,
    reserva_id         UUID          NOT NULL REFERENCES ifpe.reserva_divisas(id) ON DELETE RESTRICT,
    moneda             CHAR(3)       NOT NULL DEFAULT 'USD' CHECK (moneda = 'USD'),
    -- Centavos exactos (múltiplo de 10^-2 en una columna de 10^-8).
    monto              NUMERIC(18,8) NOT NULL CHECK (monto > 0 AND monto = trunc(monto, 2)),
    conversion_id      UUID          NOT NULL,
    clave_idempotencia TEXT          NOT NULL,
    hash_anterior      CHAR(64)      NOT NULL,
    tx_hash            CHAR(64)      NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_tx_divisas_secuencia UNIQUE (secuencia),
    CONSTRAINT ck_ifpe_tx_divisas_secuencia CHECK (secuencia > 0),
    CONSTRAINT ux_ifpe_tx_divisas_hash UNIQUE (tx_hash),
    CONSTRAINT ux_ifpe_tx_divisas_clave UNIQUE (clave_idempotencia),
    CONSTRAINT ux_ifpe_tx_divisas_conversion UNIQUE (conversion_id)
);
CREATE INDEX ix_ifpe_tx_divisas_cuenta ON ifpe.transacciones_divisas (cuenta_divisas_id, secuencia);

-- payload = campos con longitud, separados por '|', como el ledger MXN (SC-IFPE-v1).
CREATE FUNCTION ifpe.payload_canonico_divisas(t ifpe.transacciones_divisas)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
    SELECT concat_ws('|',
        nucleo.campo('SC-FX-v1'),
        nucleo.campo(t.secuencia::text),
        nucleo.campo(t.id::text),
        nucleo.campo(t.tipo),
        nucleo.campo(t.cuenta_divisas_id::text),
        nucleo.campo(t.reserva_id::text),
        nucleo.campo(t.monto::text),
        nucleo.campo(t.moneda::text),
        nucleo.campo(t.conversion_id::text),
        nucleo.campo(t.clave_idempotencia),
        nucleo.campo(nucleo.epoch_micros(t.creado_en)),
        nucleo.campo(t.hash_anterior::text)
    )
$$;

-- La base de datos fija la secuencia, el eslabón, la fecha y el hash.
CREATE FUNCTION ifpe.fn_encadenar_tx_divisas()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    cabeza ifpe.ledger_divisas_cabeza%ROWTYPE;
BEGIN
    SELECT * INTO cabeza FROM ifpe.ledger_divisas_cabeza WHERE id FOR UPDATE;
    NEW.secuencia     := cabeza.ultima_secuencia + 1;
    NEW.hash_anterior := cabeza.ultimo_hash;
    NEW.creado_en     := clock_timestamp();
    NEW.tx_hash       := nucleo.sha256_hex(ifpe.payload_canonico_divisas(NEW));
    UPDATE ifpe.ledger_divisas_cabeza
       SET ultima_secuencia = NEW.secuencia, ultimo_hash = NEW.tx_hash
     WHERE id;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_tx_divisas_encadenar BEFORE INSERT ON ifpe.transacciones_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_encadenar_tx_divisas();
CREATE TRIGGER trg_ifpe_tx_divisas_inmutable BEFORE UPDATE OR DELETE ON ifpe.transacciones_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_tx_divisas_no_truncate BEFORE TRUNCATE ON ifpe.transacciones_divisas
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

CREATE FUNCTION ifpe.fn_aplicar_tx_divisas_a_sombras()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    delta NUMERIC := CASE NEW.tipo WHEN 'COMPRA_DIVISAS' THEN NEW.monto ELSE -NEW.monto END;
BEGIN
    INSERT INTO ifpe.saldos_divisas_ledger AS s (cuenta_divisas_id, disponible) VALUES (NEW.cuenta_divisas_id, delta)
    ON CONFLICT (cuenta_divisas_id) DO UPDATE SET disponible = s.disponible + EXCLUDED.disponible;
    INSERT INTO ifpe.reserva_divisas_ledger AS s (reserva_id, saldo) VALUES (NEW.reserva_id, delta)
    ON CONFLICT (reserva_id) DO UPDATE SET saldo = s.saldo + EXCLUDED.saldo;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_tx_divisas_sombras AFTER INSERT ON ifpe.transacciones_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_aplicar_tx_divisas_a_sombras();

-- -----------------------------------------------------------------------------
-- 6. Cotizaciones
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.cotizaciones_divisas (
    id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id     UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    moneda         CHAR(3)       NOT NULL DEFAULT 'USD' CHECK (moneda = 'USD'),
    tasa_media     NUMERIC(18,8) NOT NULL CHECK (tasa_media > 0 AND tasa_media = round(tasa_media, 4)),
    -- Compra (bid): MXN que recibe el cliente por cada dólar que vende.
    tasa_compra    NUMERIC(18,8) NOT NULL,
    -- Venta (ask): MXN que paga el cliente por cada dólar que compra.
    tasa_venta     NUMERIC(18,8) NOT NULL,
    diferencial_pb INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    fuente         TEXT          NOT NULL CHECK (fuente IN ('SIMULADO', 'ORACULO')),
    tasa_en        TIMESTAMPTZ   NOT NULL,
    emitida_en     TIMESTAMPTZ   NOT NULL,
    vence_en       TIMESTAMPTZ   NOT NULL,
    CONSTRAINT ck_cotizacion_tasas CHECK (
        tasa_venta = ceil(tasa_media * (10000 + diferencial_pb)) / 10000
        AND tasa_compra = floor(tasa_media * (10000 - diferencial_pb)) / 10000
        AND 0 < tasa_compra AND tasa_compra < tasa_media AND tasa_media < tasa_venta),
    CONSTRAINT ck_cotizacion_vigencia CHECK (vence_en > emitida_en AND vence_en <= emitida_en + interval '120 seconds')
);
CREATE INDEX ix_ifpe_cotizaciones_cliente ON ifpe.cotizaciones_divisas (cliente_id, vence_en DESC);

-- Lo pida quien lo pida, la cotización es la tasa vigente: el escritor solo
-- da el cliente y la moneda.
CREATE FUNCTION ifpe.fn_cotizar_divisa()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r ifpe.tasas_cambio%ROWTYPE;
BEGIN
    SELECT * INTO r FROM ifpe.tasas_cambio WHERE moneda = NEW.moneda;
    IF r.moneda IS NULL OR NOT r.operable
       OR (r.fuente = 'ORACULO' AND r.tasa_en < clock_timestamp() - make_interval(secs => r.antiguedad_maxima_seg)) THEN
        RAISE EXCEPTION 'SC_FX_NO_DISPONIBLE: el tipo de cambio de % no se cotiza en este momento', NEW.moneda
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.tasa_media     := r.tasa_media;
    NEW.diferencial_pb := r.diferencial_pb;
    NEW.tasa_venta     := ceil(r.tasa_media * (10000 + r.diferencial_pb)) / 10000;
    NEW.tasa_compra    := floor(r.tasa_media * (10000 - r.diferencial_pb)) / 10000;
    NEW.fuente         := r.fuente;
    NEW.tasa_en        := r.tasa_en;
    NEW.emitida_en     := clock_timestamp();
    NEW.vence_en       := NEW.emitida_en + make_interval(secs => r.vigencia_cotizacion_seg);
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_cotizaciones_cotizar BEFORE INSERT ON ifpe.cotizaciones_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_cotizar_divisa();
CREATE TRIGGER trg_ifpe_cotizaciones_inmutable BEFORE UPDATE OR DELETE ON ifpe.cotizaciones_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_cotizaciones_no_truncate BEFORE TRUNCATE ON ifpe.cotizaciones_divisas
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 7. Conversiones
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.conversiones_divisas (
    id                 UUID          PRIMARY KEY,
    cliente_id         UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    cuenta_ifpe_id     UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    cuenta_divisas_id  UUID          NOT NULL REFERENCES ifpe.cuentas_divisas(id) ON DELETE RESTRICT,
    -- Una conversión por cotización.
    cotizacion_id      UUID          NOT NULL REFERENCES ifpe.cotizaciones_divisas(id) ON DELETE RESTRICT,
    sentido            TEXT          NOT NULL CHECK (sentido IN ('MXN_A_USD', 'USD_A_MXN')),
    moneda             CHAR(3)       NOT NULL DEFAULT 'USD' CHECK (moneda = 'USD'),
    -- La tasa aplicada: la venta de la cotización (MXN_A_USD) o su compra (USD_A_MXN).
    tasa               NUMERIC(18,8) NOT NULL CHECK (tasa > 0),
    tasa_media         NUMERIC(18,8) NOT NULL CHECK (tasa_media > 0),
    diferencial_pb     INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    monto_mxn          NUMERIC(18,8) NOT NULL CHECK (monto_mxn > 0 AND monto_mxn = trunc(monto_mxn, 2)),
    monto_usd          NUMERIC(18,8) NOT NULL CHECK (monto_usd > 0 AND monto_usd = trunc(monto_usd, 2)),
    -- Lo que el cliente paga frente a la media, en pesos, exacto (incluye el redondeo a su favor del banco).
    costo_diferencial  NUMERIC(18,8) NOT NULL CHECK (costo_diferencial >= 0),
    tx_ifpe_id         UUID          NOT NULL REFERENCES ifpe.transacciones(id) ON DELETE RESTRICT,
    tx_divisas_id      UUID          NOT NULL REFERENCES ifpe.transacciones_divisas(id) ON DELETE RESTRICT,
    clave_idempotencia TEXT          NOT NULL,
    creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_conversiones_cotizacion UNIQUE (cotizacion_id),
    CONSTRAINT ux_ifpe_conversiones_tx_ifpe UNIQUE (tx_ifpe_id),
    CONSTRAINT ux_ifpe_conversiones_tx_divisas UNIQUE (tx_divisas_id),
    CONSTRAINT ux_ifpe_conversiones_clave UNIQUE (clave_idempotencia),
    -- Los importes: lo vendido, lo recibido redondeado hacia abajo al centavo y el costo del diferencial.
    CONSTRAINT ck_ifpe_conversiones_importes CHECK (
        (sentido = 'MXN_A_USD' AND monto_usd = div(monto_mxn * 100, tasa) / 100
                               AND costo_diferencial = monto_mxn - monto_usd * tasa_media)
     OR (sentido = 'USD_A_MXN' AND monto_mxn = trunc(monto_usd * tasa, 2)
                               AND costo_diferencial = monto_usd * tasa_media - monto_mxn))
);
CREATE INDEX ix_ifpe_conversiones_cliente ON ifpe.conversiones_divisas (cliente_id, creado_en DESC);

ALTER TABLE ifpe.transacciones_divisas
    ADD CONSTRAINT fk_ifpe_tx_divisas_conversion FOREIGN KEY (conversion_id)
        REFERENCES ifpe.conversiones_divisas(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- La conversión, contra su bóveda, su cuenta en dólares, su cotización y sus dos movimientos.
CREATE FUNCTION ifpe.fn_validar_conversion()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c ifpe.cuentas%ROWTYPE;
    d ifpe.cuentas_divisas%ROWTYPE;
    q ifpe.cotizaciones_divisas%ROWTYPE;
    t ifpe.transacciones%ROWTYPE;
    u ifpe.transacciones_divisas%ROWTYPE;
BEGIN
    NEW.creado_en := clock_timestamp();

    SELECT * INTO c FROM ifpe.cuentas WHERE id = NEW.cuenta_ifpe_id;
    IF c.id IS NULL OR c.cliente_id <> NEW.cliente_id OR c.moneda <> 'MXN' THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: la cuenta % no es la bóveda MXN del cliente %',
            NEW.cuenta_ifpe_id, NEW.cliente_id;
    END IF;
    -- Congelamiento: el error constante de la guardia de débitos (sin aviso), en los dos sentidos.
    IF c.estado = 'CONGELADO_PREVENTIVO' OR aml.cliente_congelado(NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_OPERACION_NO_DISPONIBLE: la operación no está disponible en este momento'
            USING ERRCODE = 'check_violation';
    ELSIF c.estado = 'CONGELADA' THEN
        RAISE EXCEPTION 'SC_CUENTA_CONGELADA: la cuenta IFPE está congelada' USING ERRCODE = 'check_violation';
    ELSIF c.estado <> 'ACTIVA' THEN
        RAISE EXCEPTION 'SC_CUENTA_CERRADA: la cuenta IFPE está cerrada' USING ERRCODE = 'check_violation';
    END IF;

    SELECT * INTO d FROM ifpe.cuentas_divisas WHERE id = NEW.cuenta_divisas_id;
    IF d.id IS NULL OR d.cliente_id <> NEW.cliente_id OR d.cuenta_ifpe_id <> NEW.cuenta_ifpe_id
       OR d.moneda <> NEW.moneda THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: la cuenta % no es la cuenta en % del cliente %',
            NEW.cuenta_divisas_id, NEW.moneda, NEW.cliente_id;
    END IF;

    -- La cotización: del cliente, de esta moneda y vigente. Sus tasas son las de la conversión.
    SELECT * INTO q FROM ifpe.cotizaciones_divisas WHERE id = NEW.cotizacion_id;
    IF q.id IS NULL OR q.cliente_id <> NEW.cliente_id OR q.moneda <> NEW.moneda THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: la cotización % no es del cliente %', NEW.cotizacion_id, NEW.cliente_id;
    END IF;
    IF q.vence_en <= NEW.creado_en THEN
        RAISE EXCEPTION 'SC_FX_COTIZACION_VENCIDA: la cotización % venció el %', q.id, q.vence_en
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.tasa_media <> q.tasa_media OR NEW.diferencial_pb <> q.diferencial_pb
       OR NEW.tasa <> (CASE NEW.sentido WHEN 'MXN_A_USD' THEN q.tasa_venta ELSE q.tasa_compra END) THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: la conversión % no aplica las tasas de la cotización %', NEW.id, q.id;
    END IF;

    -- Sus dos movimientos, ya escritos: el de pesos y el de dólares.
    SELECT * INTO t FROM ifpe.transacciones WHERE id = NEW.tx_ifpe_id;
    SELECT * INTO u FROM ifpe.transacciones_divisas WHERE id = NEW.tx_divisas_id;
    IF t.id IS NULL OR u.id IS NULL
       OR t.ref_movimiento_espejo IS DISTINCT FROM NEW.id OR u.conversion_id <> NEW.id
       OR t.monto <> NEW.monto_mxn OR u.monto <> NEW.monto_usd OR u.cuenta_divisas_id <> NEW.cuenta_divisas_id
       OR NOT ((NEW.sentido = 'MXN_A_USD' AND t.tipo = 'COMPRA_DIVISAS' AND t.cuenta_origen_id = NEW.cuenta_ifpe_id
                AND u.tipo = 'COMPRA_DIVISAS')
            OR (NEW.sentido = 'USD_A_MXN' AND t.tipo = 'VENTA_DIVISAS' AND t.cuenta_destino_id = NEW.cuenta_ifpe_id
                AND u.tipo = 'VENTA_DIVISAS')) THEN
        RAISE EXCEPTION 'SC_CONVERSION_INCOHERENTE: los movimientos % y % no son los de la conversión %',
            NEW.tx_ifpe_id, NEW.tx_divisas_id, NEW.id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_conversiones_validar BEFORE INSERT ON ifpe.conversiones_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_conversion();
CREATE TRIGGER trg_ifpe_conversiones_inmutable BEFORE UPDATE OR DELETE ON ifpe.conversiones_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_conversiones_no_truncate BEFORE TRUNCATE ON ifpe.conversiones_divisas
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Al COMMIT, cada movimiento de una conversión tiene la suya, escrita en la misma transacción.
CREATE FUNCTION ifpe.fn_movimiento_con_conversion()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    cv     ifpe.conversiones_divisas;
    cv_xmin xid;
    m_xmin  xid;
    ligada  BOOLEAN;
BEGIN
    IF TG_TABLE_NAME = 'transacciones' THEN
        SELECT x.xmin INTO m_xmin FROM ifpe.transacciones x WHERE x.id = NEW.id;
        SELECT * INTO cv FROM ifpe.conversiones_divisas WHERE id = NEW.ref_movimiento_espejo;
        ligada := cv.tx_ifpe_id = NEW.id;
    ELSE
        SELECT x.xmin INTO m_xmin FROM ifpe.transacciones_divisas x WHERE x.id = NEW.id;
        SELECT * INTO cv FROM ifpe.conversiones_divisas WHERE id = NEW.conversion_id;
        ligada := cv.tx_divisas_id = NEW.id;
    END IF;
    SELECT x.xmin INTO cv_xmin FROM ifpe.conversiones_divisas x WHERE x.id = cv.id;
    IF NOT coalesce(ligada AND cv_xmin = m_xmin, FALSE) THEN
        RAISE EXCEPTION 'SC_DIVISAS_SIN_CONVERSION: el movimiento % no tiene su conversión en esta transacción', NEW.id;
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_divisas_ligado AFTER INSERT ON ifpe.transacciones_divisas
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_movimiento_con_conversion();

-- -----------------------------------------------------------------------------
-- 8. Movimientos COMPRA_DIVISAS y VENTA_DIVISAS del ledger MXN
-- -----------------------------------------------------------------------------
-- NOT VALID, como en 0013 y 0015: las restricciones nuevas admiten todo lo anterior.
ALTER TABLE ifpe.transacciones DROP CONSTRAINT transacciones_tipo_check;
ALTER TABLE ifpe.transacciones ADD CONSTRAINT transacciones_tipo_check CHECK (tipo IN (
    'DEPOSITO', 'RETIRO', 'TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'RETORNO_DE_SOFOM', 'RETENCION', 'LIBERACION_RETENCION',
    'COMPRA_MERCADO', 'VENTA_MERCADO', 'COMPROMISO_ORDEN', 'LIBERACION_ORDEN',
    'COMPRA_DIVISAS',  -- sale de la bóveda y de la reserva en pesos: el cliente compra dólares
    'VENTA_DIVISAS'    -- entra a ambas: el cliente vende dólares
)) NOT VALID;

ALTER TABLE ifpe.transacciones DROP CONSTRAINT ck_ifpe_tx_forma;
ALTER TABLE ifpe.transacciones ADD CONSTRAINT ck_ifpe_tx_forma CHECK (
    (tipo = 'DEPOSITO'         AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL) OR
    (tipo = 'RETIRO'           AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL) OR
    (tipo = 'TRANSFERENCIA'    AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NOT NULL
                               AND cuenta_origen_id <> cuenta_destino_id                         AND reserva_id IS NULL)     OR
    (tipo = 'TRASPASO_A_SOFOM' AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo = 'RETORNO_DE_SOFOM' AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo IN ('RETENCION', 'LIBERACION_RETENCION')
                               AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id = cuenta_origen_id
                               AND reserva_id IS NULL)                                                                        OR
    (tipo = 'COMPRA_MERCADO'   AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo = 'VENTA_MERCADO'    AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo IN ('COMPROMISO_ORDEN', 'LIBERACION_ORDEN')
                               AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id = cuenta_origen_id
                               AND reserva_id IS NULL           AND ref_movimiento_espejo IS NOT NULL)                        OR
    -- 0030: su conversión va en ref_movimiento_espejo.
    (tipo = 'COMPRA_DIVISAS'   AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo = 'VENTA_DIVISAS'    AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)
) NOT VALID;

-- Solo sc_divisas escribe los movimientos de una conversión, y sc_divisas no escribe otros.
CREATE POLICY tx_divisas_exclusivo ON ifpe.transacciones AS RESTRICTIVE FOR INSERT
    WITH CHECK (tipo NOT IN ('COMPRA_DIVISAS', 'VENTA_DIVISAS') OR pg_has_role(current_user, 'sc_divisas', 'MEMBER'));
CREATE POLICY tx_divisas_solo_sus_movimientos ON ifpe.transacciones AS RESTRICTIVE FOR INSERT TO sc_divisas
    WITH CHECK (tipo IN ('COMPRA_DIVISAS', 'VENTA_DIVISAS'));

CREATE CONSTRAINT TRIGGER trg_ifpe_tx_divisas_conversion AFTER INSERT ON ifpe.transacciones
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.tipo IN ('COMPRA_DIVISAS', 'VENTA_DIVISAS'))
    EXECUTE FUNCTION ifpe.fn_movimiento_con_conversion();

-- La cobertura PLD al COMMIT incluye la compra de dólares.
DROP TRIGGER trg_ifpe_tx_zz_aml_cobertura ON ifpe.transacciones;
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_zz_aml_cobertura AFTER INSERT ON ifpe.transacciones
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((NEW.tipo = 'DEPOSITO' AND NEW.clave_idempotencia LIKE 'spei:%')
          OR NEW.tipo IN ('TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS')
          OR (NEW.tipo = 'RETIRO' AND NEW.clave_idempotencia NOT LIKE 'spei-correccion:%'))
    EXECUTE FUNCTION aml.fn_cobertura_ifpe();

-- La velocidad de compras de dólares de un cliente, como la del mercado.
CREATE INDEX ix_ifpe_tx_aml_divisas ON ifpe.transacciones (cuenta_origen_id, creado_en)
    INCLUDE (monto, tipo, clave_idempotencia) WHERE tipo = 'COMPRA_DIVISAS';

-- -----------------------------------------------------------------------------
-- 9. PLD: la compra de dólares es el canal COMPRA_DIVISAS (SALIDA)
-- -----------------------------------------------------------------------------
ALTER TABLE aml.evaluaciones DROP CONSTRAINT evaluaciones_canal_check;
ALTER TABLE aml.evaluaciones ADD CONSTRAINT evaluaciones_canal_check CHECK (canal IN (
    'SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO', 'TRANSFERENCIA_RECIBIDA', 'TRANSFERENCIA_ENVIADA', 'SPEI_ENVIADO',
    'INVERSION_MUTUO', 'COMPRA_MERCADO', 'DESEMBOLSO_CREDITO', 'COBRO_CREDITO',
    'COMPRA_DIVISAS'  -- 0030
)) NOT VALID;

-- Funciones de 0009, 0013 y 0015 con los movimientos y el canal nuevos (cada
-- cambio, marcado «0030» en su sitio): sombras del ledger MXN, KYC del
-- movimiento, guardia de débitos, cobertura, envoltura de la IFPE,
-- calificador, velocidad, evaluación ligada a su renglón y candidatos del
-- monitoreo por lotes. Ninguna banda de reglas cambia: como la compra en el
-- mercado, la de dólares cuenta para la velocidad y el volumen, no para la
-- estructuración ni para el paso rápido de fondos.
CREATE OR REPLACE FUNCTION ifpe.fn_aplicar_tx_a_sombras()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    CASE NEW.tipo
        WHEN 'DEPOSITO', 'RETORNO_DE_SOFOM', 'VENTA_MERCADO', 'VENTA_DIVISAS' THEN  -- 0030: VENTA_DIVISAS
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_destino_id, NEW.monto, 0);
            PERFORM nucleo.mover_sombra('ifpe.reserva', NEW.reserva_id, NEW.monto);
        WHEN 'RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS' THEN  -- 0030: COMPRA_DIVISAS
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_origen_id, -NEW.monto, 0);
            PERFORM nucleo.mover_sombra('ifpe.reserva', NEW.reserva_id, -NEW.monto);
        WHEN 'TRANSFERENCIA' THEN
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_origen_id, -NEW.monto, 0);
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_destino_id, NEW.monto, 0);
        WHEN 'RETENCION' THEN
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_origen_id, -NEW.monto, NEW.monto);
        WHEN 'LIBERACION_RETENCION' THEN
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_origen_id, NEW.monto, -NEW.monto);
        WHEN 'COMPROMISO_ORDEN' THEN
            PERFORM ifpe.mover_sombra_comprometida(NEW.cuenta_origen_id, NEW.monto);
        WHEN 'LIBERACION_ORDEN' THEN
            PERFORM ifpe.mover_sombra_comprometida(NEW.cuenta_origen_id, -NEW.monto);
    END CASE;
    RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION ifpe.kyc_permite_movimiento(p_tipo text, p_origen uuid, p_destino uuid, p_clave text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE p_tipo
        -- Entra dinero a la cuenta (SPEI recibido o depósito de demostración).
        WHEN 'DEPOSITO'         THEN starts_with(p_clave, 'spei-reverso:') OR ifpe.cuenta_puede_operar(p_destino)
        WHEN 'TRANSFERENCIA'    THEN ifpe.cuenta_puede_operar(p_origen) AND ifpe.cuenta_puede_operar(p_destino)
        WHEN 'RETIRO'           THEN starts_with(p_clave, 'spei-correccion:') OR ifpe.cuenta_puede_operar(p_origen)
        -- Inversión en mutuo.
        WHEN 'TRASPASO_A_SOFOM' THEN ifpe.cuenta_puede_operar(p_origen)
        -- Compra y venta de valores (0013): solo quien puede operar.
        WHEN 'COMPRA_MERCADO'   THEN ifpe.cuenta_puede_operar(p_origen)
        WHEN 'VENTA_MERCADO'    THEN ifpe.cuenta_puede_operar(p_destino)
        -- 0030: compra y venta de dólares, solo quien puede operar.
        WHEN 'COMPRA_DIVISAS'   THEN ifpe.cuenta_puede_operar(p_origen)
        WHEN 'VENTA_DIVISAS'    THEN ifpe.cuenta_puede_operar(p_destino)
        -- Una compra pendiente (0015).
        WHEN 'COMPROMISO_ORDEN' THEN ifpe.cuenta_puede_operar(p_origen)
        -- RETORNO_DE_SOFOM, RETENCION, LIBERACION_RETENCION y LIBERACION_ORDEN.
        ELSE TRUE
    END
$function$;

CREATE OR REPLACE FUNCTION aml.fn_guardia_tx_ifpe()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_estado  TEXT;
    v_cliente UUID;
BEGIN
    IF NEW.tipo NOT IN ('RETIRO', 'TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS') THEN  -- 0030
        RETURN NEW;
    END IF;
    SELECT estado, cliente_id INTO v_estado, v_cliente FROM ifpe.cuentas WHERE id = NEW.cuenta_origen_id;
    IF NEW.tipo = 'RETIRO' AND starts_with(NEW.clave_idempotencia, 'spei-correccion:') THEN
        -- Las correcciones (y anulaciones) de un abono erróneo siguen
        -- permitidas; sobre un cliente congelado quedan en la bitácora y se
        -- notifican. Nunca alcanzan fondos retenidos: cargan saldo_disponible y
        -- trg_ifpe_cuentas_zz_aml_retenido protege el resto. La clave sola no
        -- basta: trg_ifpe_tx_zz_aml_correccion exige al COMMIT su registro en
        -- ifpe.spei_correcciones (sin él, ni el dueño debita a un congelado).
        IF v_estado = 'CONGELADO_PREVENTIVO' OR aml.cliente_congelado(v_cliente) THEN
            PERFORM aml.fijar_actor(NULL);
            PERFORM aml.registrar_bitacora('CARGO_EN_CUENTA_CONGELADA', 'OPERACION', NEW.id::text, v_cliente,
                NULL, (SELECT id FROM aml.congelamientos WHERE cliente_id = v_cliente AND estado = 'ACTIVO'), NULL, NEW.id,
                NULL, NULL, NULL, jsonb_build_object('monto', NEW.monto::text, 'clave', NEW.clave_idempotencia));
            PERFORM aml.notificar('CARGO_EN_CUENTA_CONGELADA', 'ALTA', v_cliente, NULL,
                (SELECT id FROM aml.congelamientos WHERE cliente_id = v_cliente AND estado = 'ACTIVO'),
                NULL, NULL, format('Corrección SPEI de %s MXN sobre cliente congelado', NEW.monto));
        END IF;
        RETURN NEW;
    END IF;
    IF v_estado = 'CONGELADA' THEN -- cierra el hueco: CONGELADA solo se exigía en Rust
        RAISE EXCEPTION 'SC_CUENTA_CONGELADA: la cuenta IFPE está congelada' USING ERRCODE = 'check_violation';
    END IF;
    IF v_estado = 'CONGELADO_PREVENTIVO' OR aml.cliente_congelado(v_cliente) THEN
        RAISE EXCEPTION 'SC_OPERACION_NO_DISPONIBLE: la operación no está disponible en este momento'
            USING ERRCODE = 'check_violation', DETAIL = format('cuenta %s', NEW.cuenta_origen_id);
    END IF;
    RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION aml.fn_cobertura_ifpe()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_xmin    xid;
    v_origen  UUID := (SELECT cliente_id FROM ifpe.cuentas WHERE id = NEW.cuenta_origen_id);
    v_destino UUID := (SELECT cliente_id FROM ifpe.cuentas WHERE id = NEW.cuenta_destino_id);
    v_canal   TEXT;
BEGIN
    SELECT x.xmin INTO v_xmin FROM ifpe.transacciones x WHERE x.id = NEW.id;
    CASE NEW.tipo
        WHEN 'DEPOSITO' THEN
            -- Errata E1: un DEPOSITO 'spei:' sin registro en spei_inbound (solo
            -- posible con trg_ifpe_tx_spei_registrado desactivado) es SPEI_WEBHOOK.
            SELECT CASE s.origen WHEN 'OPERADOR' THEN 'SPEI_OPERADOR' WHEN 'DEMO' THEN 'SPEI_DEMO' ELSE 'SPEI_WEBHOOK' END
              INTO v_canal FROM ifpe.spei_inbound s WHERE s.transaccion_id = NEW.id;
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'ENTRADA', v_destino, NEW.monto, coalesce(v_canal, 'SPEI_WEBHOOK'),
                                  ARRAY['SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO'], NEW.clave_idempotencia);
        WHEN 'RETIRO' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'SPEI_ENVIADO',
                                  ARRAY['SPEI_ENVIADO'], NEW.clave_idempotencia);
        WHEN 'TRASPASO_A_SOFOM' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'INVERSION_MUTUO',
                                  ARRAY['INVERSION_MUTUO'], NEW.clave_idempotencia);
        WHEN 'COMPRA_MERCADO' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'COMPRA_MERCADO',
                                  ARRAY['COMPRA_MERCADO'], NEW.clave_idempotencia);
        -- 0030: la compra de dólares sale de la bóveda MXN.
        WHEN 'COMPRA_DIVISAS' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'COMPRA_DIVISAS',
                                  ARRAY['COMPRA_DIVISAS'], NEW.clave_idempotencia);
        WHEN 'TRANSFERENCIA' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'TRANSFERENCIA_ENVIADA',
                                  ARRAY['TRANSFERENCIA_ENVIADA'], NEW.clave_idempotencia);
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'ENTRADA', v_destino, NEW.monto, 'TRANSFERENCIA_RECIBIDA',
                                  ARRAY['TRANSFERENCIA_RECIBIDA'], NEW.clave_idempotencia);
        ELSE
            NULL;
    END CASE;
    RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION ifpe.aml_evaluar(p_cliente uuid, p_sentido text, p_canal text, p_monto numeric, p_transaccion_id uuid, p_clave text, p_contraparte jsonb)
 RETURNS TABLE(evaluacion_id uuid, decision text, puntaje numeric, nivel text, monto_retener numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_rol TEXT := current_setting('role');
BEGIN
    IF NOT (v_rol = 'none'
            OR (v_rol = 'sc_spei' AND p_sentido = 'ENTRADA' AND p_canal IN ('SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO'))
            OR (v_rol = 'sc_ifpe' AND ((p_sentido = 'SALIDA' AND p_canal IN ('TRANSFERENCIA_ENVIADA', 'SPEI_ENVIADO'))
                                       OR (p_sentido = 'ENTRADA' AND p_canal = 'TRANSFERENCIA_RECIBIDA')))
            OR (v_rol = 'sc_puente' AND p_sentido = 'SALIDA' AND p_canal = 'INVERSION_MUTUO')
            OR (v_rol = 'sc_mercado' AND p_sentido = 'SALIDA' AND p_canal = 'COMPRA_MERCADO')
            -- 0030: la compra de dólares.
            OR (v_rol = 'sc_divisas' AND p_sentido = 'SALIDA' AND p_canal = 'COMPRA_DIVISAS')) THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: el rol % no evalúa operaciones (%, %)', v_rol, p_sentido, p_canal;
    END IF;
    RETURN QUERY SELECT * FROM aml.evaluar_operacion('IFPE', p_cliente, p_sentido, p_canal, p_monto, p_transaccion_id,
                                                     p_clave, p_contraparte);
END
$function$;

CREATE OR REPLACE FUNCTION aml.evaluar_operacion(p_entidad text, p_cliente uuid, p_sentido text, p_canal text, p_monto numeric, p_transaccion_id uuid, p_clave text, p_contraparte jsonb)
 RETURNS TABLE(evaluacion_id uuid, decision text, puntaje numeric, nivel text, monto_retener numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    par         aml.parametros;
    v_congelado BOOLEAN;
    v           JSONB;
    v_error     TEXT;
    v_eval      UUID;
    v_resultado TEXT;
    v_motivo    TEXT;
    v_crit      BOOLEAN;
    v_alertar   BOOLEAN;
    v_puntaje   NUMERIC;
    v_nivel     aml.nivel_riesgo;
    v_retener   NUMERIC := 0;
    v_alerta    UUID;
    v_contra    JSONB := coalesce(p_contraparte, '{}');
    v_clave_c   TEXT;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'SC_AML_AISLAMIENTO: la evaluación exige READ COMMITTED';
    END IF;
    IF ((p_entidad = 'IFPE' AND p_sentido = 'ENTRADA'
         AND p_canal IN ('SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO', 'TRANSFERENCIA_RECIBIDA'))
        OR (p_entidad = 'IFPE' AND p_sentido = 'SALIDA'
            AND p_canal IN ('TRANSFERENCIA_ENVIADA', 'SPEI_ENVIADO', 'INVERSION_MUTUO', 'COMPRA_MERCADO',
                           'COMPRA_DIVISAS'))  -- 0030
        OR (p_entidad = 'SOFOM' AND p_sentido = 'SALIDA' AND p_canal = 'DESEMBOLSO_CREDITO')
        OR (p_entidad = 'SOFOM' AND p_sentido = 'ENTRADA' AND p_canal = 'COBRO_CREDITO'))
       IS NOT TRUE
       OR p_monto IS NULL OR p_monto <= 0 OR p_transaccion_id IS NULL OR p_clave IS NULL OR p_cliente IS NULL
       OR jsonb_typeof(v_contra) <> 'object' THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: combinación inválida (%, %, %) o datos de la operación incompletos',
            p_entidad, p_sentido, p_canal;
    END IF;

    PERFORM aml.fijar_actor(NULL);
    PERFORM aml.bloquear_cliente(p_cliente);
    par := aml.parametros_vigentes();
    v_congelado := aml.cliente_congelado(p_cliente);
    v_clave_c := aml.clave_contraparte(p_canal, v_contra);

    -- Cliente congelado: toda salida se bloquea (un reintento con la misma
    -- clave no cuenta un intento nuevo).
    IF p_sentido = 'SALIDA' AND v_congelado THEN
        INSERT INTO aml.evaluaciones (cliente_id, entidad, sentido, canal, monto, transaccion_id, clave_operacion,
                                      contraparte, resultado, motivo_bloqueo, origen, parametros_id)
        VALUES (p_cliente, p_entidad, p_sentido, p_canal, p_monto, NULL, p_clave, v_contra, 'BLOQUEADA', 'CONGELADO',
                'EN_LINEA', par.id)
        ON CONFLICT (cliente_id, clave_operacion) WHERE resultado = 'BLOQUEADA' DO NOTHING
        RETURNING id INTO v_eval;
        IF v_eval IS NOT NULL THEN
            UPDATE aml.congelamientos SET intentos_bloqueados = intentos_bloqueados + 1, ultimo_intento_en = clock_timestamp()
             WHERE cliente_id = p_cliente AND estado = 'ACTIVO';
            PERFORM aml.registrar_bitacora('OPERACION_BLOQUEADA', 'OPERACION', v_eval::text, p_cliente, NULL,
                (SELECT id FROM aml.congelamientos WHERE cliente_id = p_cliente AND estado = 'ACTIVO'), NULL, NULL, NULL,
                NULL, NULL, jsonb_build_object('canal', p_canal, 'monto', p_monto::text, 'motivo', 'CONGELADO'));
        ELSE
            SELECT id INTO v_eval FROM aml.evaluaciones
             WHERE cliente_id = p_cliente AND clave_operacion = p_clave AND resultado = 'BLOQUEADA';
        END IF;
        RETURN QUERY SELECT v_eval, 'BLOQUEAR'::text, NULL::numeric, NULL::text, 0::numeric;
        RETURN;
    END IF;

    -- Calificación. Una ENTRADA nunca se rechaza: si calificar falla se abona
    -- y se reevalúa después (único bloque EXCEPTION del módulo, de solo
    -- lectura; los errores transitorios se propagan para reintentar todo).
    -- Una SALIDA falla cerrada.
    IF p_sentido = 'ENTRADA' THEN
        BEGIN
            v := aml.calcular(p_cliente, p_entidad, p_sentido, p_canal, p_monto, NULL, clock_timestamp(), v_clave_c);
        EXCEPTION WHEN OTHERS THEN
            IF SQLSTATE IN ('40001', '40P01', '55P03', '57014') THEN
                RAISE;
            END IF;
            v := NULL;
            v_error := SQLERRM;
        END;
    ELSE
        v := aml.calcular(p_cliente, p_entidad, p_sentido, p_canal, p_monto, NULL, clock_timestamp(), v_clave_c);
    END IF;

    IF v IS NULL THEN
        IF v_congelado AND p_entidad = 'IFPE' THEN
            v_resultado := 'RETENIDA';
            v_retener := p_monto;
        ELSE
            v_resultado := 'PENDIENTE_REEVALUACION';
        END IF;
        INSERT INTO aml.evaluaciones (cliente_id, entidad, sentido, canal, monto, transaccion_id, clave_operacion,
                                      contraparte, resultado, origen, factores, parametros_id, monto_retener)
        VALUES (p_cliente, p_entidad, p_sentido, p_canal, p_monto, p_transaccion_id, p_clave, v_contra, v_resultado,
                'EN_LINEA', jsonb_build_object('error', v_error), par.id, v_retener)
        RETURNING id INTO v_eval;
        PERFORM aml.registrar_bitacora('EVALUACION_FALLIDA', 'EVALUACION', v_eval::text, p_cliente, NULL, NULL, NULL,
            p_transaccion_id, NULL, v_resultado, v_error, jsonb_build_object('canal', p_canal, 'monto', p_monto::text));
        PERFORM aml.notificar('EVALUACION_FALLIDA', 'ALTA', p_cliente, NULL, NULL, NULL, NULL,
            format('%s · %s · evaluación fallida', p_canal, v_resultado));
        RETURN QUERY SELECT v_eval, CASE WHEN v_resultado = 'RETENIDA' THEN 'RETENER' ELSE 'PERMITIR' END,
                            NULL::numeric, NULL::text, v_retener;
        RETURN;
    END IF;

    v_crit := (v ->> 'congelar')::boolean AND NOT par.modo_observacion;
    v_alertar := jsonb_array_length(v -> 'primarias') > 0;
    v_puntaje := (v ->> 'puntaje')::numeric;
    v_nivel := (v ->> 'nivel')::aml.nivel_riesgo;
    IF p_sentido = 'SALIDA' AND v_crit THEN
        v_resultado := 'BLOQUEADA';
        v_motivo := 'PUNTAJE_CRITICO';
    ELSIF p_sentido = 'ENTRADA' AND p_entidad = 'IFPE' AND (v_crit OR v_congelado) THEN
        v_resultado := 'RETENIDA';
        v_retener := CASE WHEN v_crit AND NOT v_congelado THEN (v ->> 'monto_patron')::numeric ELSE p_monto END;
    ELSIF v_alertar THEN
        v_resultado := 'ALERTADA';
    ELSE
        v_resultado := 'PERMITIDA';
    END IF;

    IF v_resultado = 'BLOQUEADA' THEN
        INSERT INTO aml.evaluaciones (cliente_id, entidad, sentido, canal, monto, transaccion_id, clave_operacion,
                                      contraparte, puntaje, nivel, resultado, motivo_bloqueo, origen, factores,
                                      reglas_aplicadas, parametros_id)
        VALUES (p_cliente, p_entidad, p_sentido, p_canal, p_monto, NULL, p_clave, v_contra, v_puntaje, v_nivel,
                'BLOQUEADA', v_motivo, 'EN_LINEA', v,
                ARRAY(SELECT jsonb_array_elements_text(v -> 'reglas_aplicadas')::uuid), par.id)
        ON CONFLICT (cliente_id, clave_operacion) WHERE resultado = 'BLOQUEADA' DO NOTHING
        RETURNING id INTO v_eval;
        IF v_eval IS NULL THEN
            SELECT id INTO v_eval FROM aml.evaluaciones
             WHERE cliente_id = p_cliente AND clave_operacion = p_clave AND resultado = 'BLOQUEADA';
        END IF;
    ELSE
        INSERT INTO aml.evaluaciones (cliente_id, entidad, sentido, canal, monto, transaccion_id, clave_operacion,
                                      contraparte, puntaje, nivel, resultado, origen, factores, reglas_aplicadas,
                                      parametros_id, monto_retener)
        VALUES (p_cliente, p_entidad, p_sentido, p_canal, p_monto, p_transaccion_id, p_clave, v_contra, v_puntaje, v_nivel,
                v_resultado, 'EN_LINEA', v, ARRAY(SELECT jsonb_array_elements_text(v -> 'reglas_aplicadas')::uuid),
                par.id, v_retener)
        RETURNING id INTO v_eval;
    END IF;

    IF v_alertar THEN
        v_alerta := aml.registrar_alerta(
            p_cliente, p_entidad, p_sentido,
            CASE WHEN v_resultado = 'BLOQUEADA' THEN NULL ELSE p_transaccion_id END,
            v_eval, (v ->> 'dominante_regla_id')::uuid,
            CASE WHEN v_resultado = 'BLOQUEADA' THEN 'INTENTO_BLOQUEADO' ELSE 'EN_LINEA' END,
            CASE v_resultado WHEN 'BLOQUEADA' THEN 'BLOQUEADA' WHEN 'RETENIDA' THEN 'RETENIDA' ELSE 'REGISTRADA' END,
            v_puntaje, p_monto,
            jsonb_build_object(
                'operacion', jsonb_build_object(
                    'entidad', p_entidad, 'sentido', p_sentido, 'canal', p_canal, 'monto', p_monto::text,
                    'transaccion_id', CASE WHEN v_resultado = 'BLOQUEADA' THEN NULL ELSE p_transaccion_id END,
                    'contraparte', v_contra),
                'evaluacion', v,
                'transacciones', CASE WHEN jsonb_array_length(v -> 'transacciones_patron') > 0
                                      THEN (v -> 'transacciones_patron') || to_jsonb(p_transaccion_id::text)
                                      ELSE jsonb_build_array(p_transaccion_id::text) END),
            FALSE, NULL, TRUE);
    END IF;

    IF v_crit AND NOT v_congelado THEN
        PERFORM aml.congelar(p_cliente, 'AUTOMATICO', v_alerta, v_eval, v_puntaje,
            format('Congelamiento automático: %s, puntaje %s', v ->> 'dominante', v_puntaje), NULL);
    END IF;

    IF (v ->> 'relevante')::boolean AND v_resultado <> 'BLOQUEADA' THEN
        INSERT INTO aml.operaciones_relevantes (cliente_id, entidad, transaccion_id, sentido, canal, monto, evaluacion_id,
                                                trimestre)
        VALUES (p_cliente, p_entidad, p_transaccion_id, p_sentido, p_canal, p_monto, v_eval,
                aml.trimestre(clock_timestamp()))
        ON CONFLICT DO NOTHING;
    END IF;

    RETURN QUERY SELECT v_eval,
                        CASE v_resultado WHEN 'BLOQUEADA' THEN 'BLOQUEAR' WHEN 'RETENIDA' THEN 'RETENER' ELSE 'PERMITIR' END,
                        v_puntaje, v_nivel::text, v_retener;
END
$function$;

CREATE OR REPLACE FUNCTION aml.movimientos_cliente(p_cliente uuid, p_desde timestamp with time zone, p_hasta timestamp with time zone, p_excluir uuid)
 RETURNS TABLE(entidad text, transaccion_id uuid, sentido text, canal text, monto numeric, contraparte text, creado_en timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH cuenta AS MATERIALIZED (
        SELECT c.id FROM ifpe.cuentas c WHERE c.cliente_id = p_cliente AND c.moneda = 'MXN'
    )
    -- SPEI recibido (webhook, captura del operador, demostración), sin anulados.
    SELECT 'IFPE', t.id, 'ENTRADA',
           CASE s.origen WHEN 'OPERADOR' THEN 'SPEI_OPERADOR' WHEN 'DEMO' THEN 'SPEI_DEMO' ELSE 'SPEI_WEBHOOK' END,
           t.monto::numeric,
           CASE WHEN s.cuenta_ordenante IS NOT NULL THEN 'cuenta:' || s.cuenta_ordenante
                WHEN nullif(btrim(s.rfc_curp_ordenante), '') IS NOT NULL THEN 'rfc:' || upper(btrim(s.rfc_curp_ordenante))
                WHEN nullif(btrim(s.nombre_ordenante), '') IS NOT NULL
                    THEN 'nombre:' || aml.normalizar_texto(s.nombre_ordenante)
           END,
           t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_destino_id = cuenta.id
      JOIN ifpe.spei_inbound s ON s.transaccion_id = t.id
     WHERE t.tipo = 'DEPOSITO' AND t.clave_idempotencia LIKE 'spei:%'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
       AND NOT EXISTS (SELECT 1 FROM ifpe.spei_anulaciones a WHERE a.spei_inbound_id = s.id)
    UNION ALL
    -- Transferencia interna recibida.
    SELECT 'IFPE', t.id, 'ENTRADA', 'TRANSFERENCIA_RECIBIDA', t.monto::numeric,
           'cliente:' || (SELECT o.cliente_id FROM ifpe.cuentas o WHERE o.id = t.cuenta_origen_id)::text,
           t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_destino_id = cuenta.id
     WHERE t.tipo = 'TRANSFERENCIA'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- SPEI enviado (la CLABE beneficiaria está en referencia_externa desde 0005).
    SELECT 'IFPE', t.id, 'SALIDA', 'SPEI_ENVIADO', t.monto::numeric, 'clabe:' || t.referencia_externa, t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'RETIRO' AND t.clave_idempotencia NOT LIKE 'spei-correccion:%'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- Transferencia interna enviada.
    SELECT 'IFPE', t.id, 'SALIDA', 'TRANSFERENCIA_ENVIADA', t.monto::numeric,
           'cliente:' || (SELECT d.cliente_id FROM ifpe.cuentas d WHERE d.id = t.cuenta_destino_id)::text,
           t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'TRANSFERENCIA'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- Inversión en mutuo.
    SELECT 'IFPE', t.id, 'SALIDA', 'INVERSION_MUTUO', t.monto::numeric, NULL::text, t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'TRASPASO_A_SOFOM'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- Compra en el mercado de valores (0013). La venta, como RETORNO_DE_SOFOM, no cuenta.
    SELECT 'IFPE', t.id, 'SALIDA', 'COMPRA_MERCADO', t.monto::numeric, NULL::text, t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'COMPRA_MERCADO'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- 0030: compra de dólares. La venta, como la del mercado, no cuenta.
    SELECT 'IFPE', t.id, 'SALIDA', 'COMPRA_DIVISAS', t.monto::numeric, NULL::text, t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'COMPRA_DIVISAS'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- Desembolso de un crédito del cliente.
    SELECT 'SOFOM', t.id, 'SALIDA', 'DESEMBOLSO_CREDITO', t.monto::numeric, 'clabe:' || c.clabe_desembolso::text,
           t.creado_en
      FROM sofom.creditos c
      JOIN sofom.transacciones t ON t.credito_id = c.id
     WHERE c.acreditado_id = p_cliente AND t.tipo = 'DESEMBOLSO_CREDITO'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- Cobro de un crédito del cliente.
    SELECT 'SOFOM', t.id, 'ENTRADA', 'COBRO_CREDITO', t.monto::numeric, NULL::text, t.creado_en
      FROM sofom.creditos c
      JOIN sofom.transacciones t ON t.credito_id = c.id
     WHERE c.acreditado_id = p_cliente AND t.tipo = 'COBRO_CREDITO'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
$function$;

CREATE OR REPLACE FUNCTION aml.fn_evaluacion_ligada()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    e_xmin    xid;
    t_xmin    xid;
    t         ifpe.transacciones;
    st        sofom.transacciones;
    v_cliente UUID;
    v_monto   NUMERIC;
    v_clave   TEXT;
    v_canal   TEXT;
BEGIN
    SELECT x.xmin INTO e_xmin FROM aml.evaluaciones x WHERE x.id = NEW.id;
    IF NEW.entidad = 'IFPE' THEN
        SELECT * INTO t FROM ifpe.transacciones WHERE id = NEW.transaccion_id;
        SELECT x.xmin INTO t_xmin FROM ifpe.transacciones x WHERE x.id = NEW.transaccion_id;
    ELSE
        SELECT * INTO st FROM sofom.transacciones WHERE id = NEW.transaccion_id;
        SELECT x.xmin INTO t_xmin FROM sofom.transacciones x WHERE x.id = NEW.transaccion_id;
    END IF;
    IF t_xmin IS NULL OR t_xmin IS DISTINCT FROM e_xmin THEN
        RAISE EXCEPTION 'SC_AML_EVALUACION_HUERFANA: la evaluación % no tiene su movimiento % en esta transacción',
            NEW.id, NEW.transaccion_id;
    END IF;
    IF NEW.entidad = 'IFPE' THEN
        v_monto := t.monto;
        v_clave := t.clave_idempotencia;
        IF t.tipo = 'DEPOSITO' AND starts_with(t.clave_idempotencia, 'spei:') AND NEW.sentido = 'ENTRADA' THEN
            -- Errata E1: sin registro en spei_inbound (lista blanca desactivada) es SPEI_WEBHOOK.
            v_canal := coalesce((SELECT CASE s.origen WHEN 'OPERADOR' THEN 'SPEI_OPERADOR' WHEN 'DEMO' THEN 'SPEI_DEMO'
                                                      ELSE 'SPEI_WEBHOOK' END
                                   FROM ifpe.spei_inbound s WHERE s.transaccion_id = t.id), 'SPEI_WEBHOOK');
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_destino_id);
        ELSIF t.tipo = 'RETIRO' AND NOT starts_with(t.clave_idempotencia, 'spei-correccion:') AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'SPEI_ENVIADO';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'TRASPASO_A_SOFOM' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'INVERSION_MUTUO';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'COMPRA_MERCADO' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'COMPRA_MERCADO';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        -- 0030: la compra de dólares.
        ELSIF t.tipo = 'COMPRA_DIVISAS' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'COMPRA_DIVISAS';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'TRANSFERENCIA' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'TRANSFERENCIA_ENVIADA';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'TRANSFERENCIA' AND NEW.sentido = 'ENTRADA' THEN
            v_canal := 'TRANSFERENCIA_RECIBIDA';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_destino_id);
        END IF;
    ELSE
        v_monto := st.monto;
        v_clave := st.clave_idempotencia;
        IF st.tipo = 'DESEMBOLSO_CREDITO' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'DESEMBOLSO_CREDITO';
        ELSIF st.tipo = 'COBRO_CREDITO' AND NEW.sentido = 'ENTRADA' THEN
            v_canal := 'COBRO_CREDITO';
        END IF;
        v_cliente := (SELECT acreditado_id FROM sofom.creditos WHERE id = st.credito_id);
    END IF;
    IF v_canal IS NULL OR NEW.canal IS DISTINCT FROM v_canal OR NEW.cliente_id IS DISTINCT FROM v_cliente
       OR NEW.monto IS DISTINCT FROM v_monto OR NEW.clave_operacion IS DISTINCT FROM v_clave THEN
        RAISE EXCEPTION 'SC_AML_EVALUACION_INCOHERENTE: la evaluación % no corresponde al movimiento % (%)',
            NEW.id, NEW.transaccion_id, NEW.sentido;
    END IF;
    RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION aml.monitoreo_candidatos(p_turno uuid)
 RETURNS TABLE(cliente_id uuid, anclas timestamp with time zone[])
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    est aml.monitoreo_estado := aml.monitoreo_exigir_turno(p_turno);
BEGIN
    IF est.rango_hasta_ifpe IS NULL THEN
        RAISE EXCEPTION 'SC_AML_TURNO_PERDIDO: el ciclo no fijó su rango (aml.monitoreo_rango)';
    END IF;
    RETURN QUERY
    WITH mov AS (
        SELECT c.cliente_id AS cliente, t.creado_en
          FROM ifpe.transacciones t
          JOIN ifpe.cuentas c ON c.id IN (t.cuenta_origen_id, t.cuenta_destino_id)
         WHERE t.secuencia > est.ultima_secuencia_ifpe AND t.secuencia <= est.rango_hasta_ifpe
           AND t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS')  -- 0030
        UNION ALL
        SELECT cr.acreditado_id, t.creado_en
          FROM sofom.transacciones t
          JOIN sofom.creditos cr ON cr.id = t.credito_id
         WHERE t.secuencia > est.ultima_secuencia_sofom AND t.secuencia <= est.rango_hasta_sofom
           AND t.tipo IN ('DESEMBOLSO_CREDITO', 'COBRO_CREDITO')),
    horas AS (SELECT m.cliente, max(m.creado_en) AS ancla FROM mov m GROUP BY m.cliente, date_trunc('hour', m.creado_en))
    SELECT h.cliente, (array_agg(h.ancla ORDER BY h.ancla DESC))[1:48]
      FROM horas h GROUP BY h.cliente ORDER BY 1;
END
$function$;


-- -----------------------------------------------------------------------------
-- 10. Proof of Reserve: el árbol de las cuentas en dólares
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.cortes_reserva_divisas (
    corte_id         UUID          NOT NULL REFERENCES ifpe.cortes_reserva(id) ON DELETE RESTRICT,
    moneda           CHAR(3)       NOT NULL CHECK (moneda = 'USD'),
    merkle_root      CHAR(64)      NOT NULL CHECK (merkle_root ~ '^[0-9a-f]{64}$'),
    num_hojas        INTEGER       NOT NULL CHECK (num_hojas >= 0),
    total_pasivo     NUMERIC(20,8) NOT NULL CHECK (total_pasivo >= 0),
    total_reserva    NUMERIC(20,8) NOT NULL CHECK (total_reserva >= 0),
    -- Ancla: la cabeza del ledger en dólares en la foto del corte.
    secuencia_ledger BIGINT        NOT NULL CHECK (secuencia_ledger >= 0),
    hash_ledger      CHAR(64)      NOT NULL CHECK (hash_ledger ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (corte_id, moneda),
    CONSTRAINT ck_cortes_divisas_100 CHECK (total_reserva = total_pasivo)
);

CREATE TABLE ifpe.cortes_reserva_hojas_divisas (
    corte_id  UUID          NOT NULL,
    moneda    CHAR(3)       NOT NULL,
    indice    INTEGER       NOT NULL CHECK (indice >= 0),
    -- La bóveda MXN del cliente: la misma identidad que en el efectivo y las posiciones.
    cuenta_id UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    saldo     NUMERIC(18,8) NOT NULL CHECK (saldo > 0),
    sal       CHAR(64)      NOT NULL CHECK (sal ~ '^[0-9a-f]{64}$'),
    hoja_hash CHAR(64)      NOT NULL CHECK (hoja_hash ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (corte_id, moneda, indice),
    CONSTRAINT ux_cortes_hojas_divisas_cuenta UNIQUE (corte_id, moneda, cuenta_id),
    CONSTRAINT fk_cortes_hojas_divisas_arbol FOREIGN KEY (corte_id, moneda)
        REFERENCES ifpe.cortes_reserva_divisas(corte_id, moneda) ON DELETE RESTRICT
);

CREATE TRIGGER trg_cortes_divisas_inmutable BEFORE UPDATE OR DELETE ON ifpe.cortes_reserva_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_divisas_no_truncate BEFORE TRUNCATE ON ifpe.cortes_reserva_divisas
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_hojas_divisas_inmutable BEFORE UPDATE OR DELETE ON ifpe.cortes_reserva_hojas_divisas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_hojas_divisas_no_truncate BEFORE TRUNCATE ON ifpe.cortes_reserva_hojas_divisas
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Al COMMIT del corte: el árbol en dólares es exactamente el de las cuentas
-- vivas, con sus sumas, índices y hashes, su custodia y su ancla.
CREATE FUNCTION ifpe.fn_verificar_divisas_corte()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    arbol        ifpe.cortes_reserva_divisas%ROWTYPE;
    cabeza       ifpe.ledger_divisas_cabeza%ROWTYPE;
    estado       ifpe.estado_reserva_divisas%ROWTYPE;
    custodia     NUMERIC(20, 8);
    ancla_previa BIGINT;
    malos        BIGINT;
    n            INTEGER;
    suma         NUMERIC(20, 8);
    minimo       INTEGER;
    maximo       INTEGER;
BEGIN
    SELECT * INTO cabeza FROM ifpe.ledger_divisas_cabeza WHERE id;
    SELECT * INTO arbol FROM ifpe.cortes_reserva_divisas WHERE corte_id = NEW.id AND moneda = 'USD';
    IF arbol.corte_id IS NULL THEN
        -- Sin un solo movimiento en dólares no hay nada que comprometer.
        IF cabeza.ultima_secuencia > 0 THEN
            RAISE EXCEPTION 'SC_CORTE_INCOMPLETO: el corte % no compromete las cuentas en dólares', NEW.id
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
    END IF;

    -- El ancla es la cabeza del ledger en dólares y no retrocede.
    IF (arbol.secuencia_ledger, arbol.hash_ledger) IS DISTINCT FROM (cabeza.ultima_secuencia, cabeza.ultimo_hash) THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el ancla en dólares del corte (%, %) no es la cabeza de su ledger (%, %)',
            arbol.secuencia_ledger, arbol.hash_ledger, cabeza.ultima_secuencia, cabeza.ultimo_hash
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT max(secuencia_ledger) INTO ancla_previa
      FROM ifpe.cortes_reserva_divisas WHERE moneda = 'USD' AND corte_id <> NEW.id;
    IF ancla_previa IS NOT NULL AND arbol.secuencia_ledger < ancla_previa THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el ancla en dólares retrocede (% < % publicada antes): el ledger fue truncado',
            arbol.secuencia_ledger, ancla_previa
            USING ERRCODE = 'check_violation';
    END IF;

    -- Pasivo con clientes y custodia en dólares, los de esta foto.
    SELECT * INTO estado FROM ifpe.estado_reserva_divisas WHERE moneda = 'USD';
    SELECT coalesce(sum(saldo), 0) INTO custodia FROM ifpe.reserva_divisas WHERE moneda = 'USD';
    IF arbol.total_pasivo <> estado.pasivo_clientes OR arbol.total_reserva <> custodia
       OR custodia <> estado.activo_reserva THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el corte declara pasivo % y custodia % en dólares; son % y % (Σ custodia %)',
            arbol.total_pasivo, arbol.total_reserva, estado.pasivo_clientes, estado.activo_reserva, custodia
            USING ERRCODE = 'check_violation';
    END IF;

    -- Las hojas son exactamente las cuentas en dólares con saldo.
    SELECT count(*) INTO malos FROM (
        (SELECT d.cuenta_ifpe_id AS cuenta_id, d.saldo_disponible AS saldo
           FROM ifpe.cuentas_divisas d WHERE d.moneda = 'USD' AND d.saldo_disponible > 0
         EXCEPT
         SELECT cuenta_id, saldo FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = NEW.id AND moneda = 'USD')
        UNION ALL
        (SELECT cuenta_id, saldo FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = NEW.id AND moneda = 'USD'
         EXCEPT
         SELECT d.cuenta_ifpe_id, d.saldo_disponible
           FROM ifpe.cuentas_divisas d WHERE d.moneda = 'USD' AND d.saldo_disponible > 0)
    ) x;
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: las hojas en dólares no coinciden con las cuentas vivas (% diferencias)', malos
            USING ERRCODE = 'check_violation';
    END IF;

    SELECT count(*), coalesce(sum(saldo), 0), min(indice), max(indice) INTO n, suma, minimo, maximo
      FROM ifpe.cortes_reserva_hojas_divisas WHERE corte_id = NEW.id AND moneda = 'USD';
    IF n <> arbol.num_hojas OR suma <> arbol.total_pasivo OR (n > 0 AND (minimo <> 0 OR maximo <> n - 1)) THEN
        RAISE EXCEPTION 'SC_CORTE_INCOMPLETO: el árbol en dólares del corte % declara % hojas / %, pero tiene % hojas / %',
            NEW.id, arbol.num_hojas, arbol.total_pasivo, n, suma
            USING ERRCODE = 'check_violation';
    END IF;
    -- Un árbol vacío tiene la raíz vacía de SHA256("SC-POR-v1:vacio").
    IF n = 0 AND arbol.merkle_root <> encode(sha256(convert_to('SC-POR-v1:vacio', 'UTF8')), 'hex') THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el árbol en dólares vacío del corte % no tiene la raíz vacía', NEW.id
            USING ERRCODE = 'check_violation';
    END IF;

    -- hoja = SHA256("SC-POR-v1:divisa" 0x00 || moneda || 0x00 || cuenta_id[16] || saldo_u128_be[16] || sal[32])
    SELECT count(*) INTO malos
      FROM ifpe.cortes_reserva_hojas_divisas h
     WHERE h.corte_id = NEW.id AND h.moneda = 'USD'
       AND h.hoja_hash <> encode(sha256(
               convert_to('SC-POR-v1:divisa', 'UTF8') || '\x00'::bytea || convert_to(h.moneda, 'UTF8')
               || '\x00'::bytea || uuid_send(h.cuenta_id)
               || '\x0000000000000000'::bytea || int8send((h.saldo * 100000000)::bigint)
               || decode(h.sal, 'hex')), 'hex');
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: % hojas en dólares tienen un hash que no corresponde a su contenido', malos
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_cortes_divisas_completas AFTER INSERT ON ifpe.cortes_reserva
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_divisas_corte();

-- -----------------------------------------------------------------------------
-- 11. La actividad del cliente con sus conversiones
-- -----------------------------------------------------------------------------
--   OPERACIONES   CAMBIO_A_USD    SALIDA    los dólares comprados (monto_divisa) y la tasa aplicada
--                 CAMBIO_A_MXN    ENTRADA   los dólares vendidos y la tasa aplicada
-- El monto es siempre el de pesos: la actividad cuadra con el efectivo MXN de la bóveda.
CREATE OR REPLACE VIEW ifpe.v_actividad WITH (security_invoker = true) AS
SELECT x.cliente_id, x.id, x.secuencia, x.ocurrida_en, x.categoria, x.tipo, x.sentido, x.monto,
       x.ticker, x.nombre_activo, x.cantidad, x.precio, x.tipo_orden, x.orden_id,
       x.contraparte, x.banco, x.cuenta, x.spei_id, x.folio_plazo, x.plazo_dias, x.tasa_anual, x.vence_el,
       x.principal, x.interes,
       x.divisa, x.monto_divisa, x.tasa_cambio, x.conversion_id
  FROM (
    -- Lo que sale de la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en AS ocurrida_en,
           CASE t.tipo WHEN 'COMPRA_MERCADO' THEN 'OPERACIONES' WHEN 'COMPRA_DIVISAS' THEN 'OPERACIONES'
                       WHEN 'TRASPASO_A_SOFOM' THEN 'RENDIMIENTO' ELSE 'RETIROS' END AS categoria,
           CASE t.tipo
               WHEN 'RETIRO' THEN CASE WHEN so.id IS NOT NULL AND so.cuenta_vinculada_id IS NULL THEN 'PAGO'
                                       ELSE 'RETIRO' END
               WHEN 'TRANSFERENCIA' THEN 'TRANSFERENCIA_ENVIADA'
               WHEN 'COMPRA_MERCADO' THEN 'COMPRA'
               WHEN 'COMPRA_DIVISAS' THEN 'CAMBIO_A_USD'
               ELSE 'INVERSION_PLAZO'
           END AS tipo,
           'SALIDA' AS sentido, t.monto,
           o.ticker, a.nombre AS nombre_activo, o.cantidad, o.precio,
           CASE WHEN o.id IS NULL THEN NULL WHEN p.id IS NOT NULL THEN p.tipo WHEN e.plan_id IS NOT NULL THEN 'PLAN'
                ELSE 'MERCADO' END AS tipo_orden,
           o.id AS orden_id,
           so.beneficiario_nombre AS contraparte, so.banco_receptor::text AS banco,
           right(so.beneficiario_clabe::text, 4) AS cuenta, so.id AS spei_id,
           m.folio AS folio_plazo, m.plazo_dias, m.tasa_anual, m.fecha_vencimiento AS vence_el, m.principal,
           NULL::numeric AS interes,
           cv.moneda::text AS divisa, cv.monto_usd AS monto_divisa, cv.tasa AS tasa_cambio, cv.id AS conversion_id
      FROM ifpe.cuentas c
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = c.id
      LEFT JOIN ifpe.spei_outbound so ON t.tipo = 'RETIRO' AND so.tx_retiro_id = t.id
      LEFT JOIN mercado.ordenes o ON t.tipo = 'COMPRA_MERCADO' AND o.tx_ifpe_id = t.id
      LEFT JOIN mercado.activos a ON a.ticker = o.ticker
      LEFT JOIN mercado.ordenes_pendientes p ON p.orden_ejecutada_id = o.id
      LEFT JOIN mercado.eventos_plan e ON e.orden_id = o.id AND e.evento = 'EJECUTADO'
      LEFT JOIN sofom.contratos_mutuo m ON t.tipo = 'TRASPASO_A_SOFOM' AND m.tx_aportacion_ifpe_id = t.id
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'COMPRA_DIVISAS' AND cv.tx_ifpe_id = t.id
     WHERE t.tipo IN ('RETIRO', 'TRANSFERENCIA', 'COMPRA_MERCADO', 'TRASPASO_A_SOFOM', 'COMPRA_DIVISAS')
    UNION ALL
    -- Lo que entra a la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIROS'
                WHEN t.tipo IN ('DEPOSITO', 'TRANSFERENCIA') THEN 'DEPOSITOS'
                WHEN t.tipo IN ('VENTA_MERCADO', 'VENTA_DIVISAS') THEN 'OPERACIONES'
                ELSE 'RENDIMIENTO' END,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIRO_DEVUELTO'
                WHEN t.tipo = 'DEPOSITO' THEN 'DEPOSITO'
                WHEN t.tipo = 'TRANSFERENCIA' THEN 'TRANSFERENCIA_RECIBIDA'
                WHEN t.tipo = 'VENTA_MERCADO' THEN 'VENTA'
                WHEN t.tipo = 'VENTA_DIVISAS' THEN 'CAMBIO_A_MXN'
                ELSE 'VENCIMIENTO_PLAZO' END,
           'ENTRADA', t.monto,
           o.ticker, a.nombre, o.cantidad, o.precio,
           CASE WHEN o.id IS NULL THEN NULL WHEN p.id IS NOT NULL THEN p.tipo WHEN e.plan_id IS NOT NULL THEN 'PLAN'
                ELSE 'MERCADO' END,
           o.id,
           coalesce(si.nombre_ordenante, sr.beneficiario_nombre),
           coalesce(right(si.institucion_emisora::text, 3), sr.banco_receptor::text),
           coalesce(right(si.cuenta_ordenante, 4), right(sr.beneficiario_clabe::text, 4)), coalesce(si.id, sr.id),
           m.folio, m.plazo_dias, m.tasa_anual, m.fecha_vencimiento, m.principal, m.interes_pagado,
           cv.moneda::text, cv.monto_usd, cv.tasa, cv.id
      FROM ifpe.cuentas c
      JOIN ifpe.transacciones t ON t.cuenta_destino_id = c.id
      LEFT JOIN ifpe.spei_inbound si ON t.tipo = 'DEPOSITO' AND si.transaccion_id = t.id
      LEFT JOIN ifpe.spei_outbound sr ON t.tipo = 'DEPOSITO' AND sr.tx_reverso_id = t.id
      LEFT JOIN mercado.ordenes o ON t.tipo = 'VENTA_MERCADO' AND o.tx_ifpe_id = t.id
      LEFT JOIN mercado.activos a ON a.ticker = o.ticker
      LEFT JOIN mercado.ordenes_pendientes p ON p.orden_ejecutada_id = o.id
      LEFT JOIN mercado.eventos_plan e ON e.orden_id = o.id AND e.evento = 'EJECUTADO'
      LEFT JOIN sofom.transacciones st ON t.tipo = 'RETORNO_DE_SOFOM' AND st.id = t.ref_movimiento_espejo
      LEFT JOIN sofom.contratos_mutuo m ON m.id = st.contrato_id
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'VENTA_DIVISAS' AND cv.tx_ifpe_id = t.id
     WHERE t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'VENTA_MERCADO', 'RETORNO_DE_SOFOM', 'VENTA_DIVISAS')
  ) x;

COMMENT ON VIEW ifpe.v_actividad IS
    'Actividad financiera del cliente (0029, 0030): cada movimiento de dinero de su bóveda, con su SPEI, orden, '
    'contrato o conversión de divisas; security_invoker. Sin retenciones, compromisos de órdenes ni conceptos libres '
    '(aviso indebido).';

-- -----------------------------------------------------------------------------
-- 12. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- sc_divisas: el camino de las conversiones. En la IFPE, lo mismo que el mercado.
GRANT USAGE ON SCHEMA nucleo, kyc, ifpe TO sc_divisas;
GRANT SELECT ON kyc.clientes TO sc_divisas;
GRANT SELECT, UPDATE (saldo_disponible) ON ifpe.cuentas TO sc_divisas;
GRANT SELECT, UPDATE (saldo) ON ifpe.reserva_custodia TO sc_divisas;
GRANT SELECT, INSERT ON ifpe.transacciones TO sc_divisas;
GRANT EXECUTE ON FUNCTION ifpe.aml_evaluar(UUID, TEXT, TEXT, NUMERIC, UUID, TEXT, JSONB) TO sc_divisas;
GRANT SELECT ON ifpe.tasas_cambio, ifpe.estado_reserva_divisas, ifpe.ledger_divisas_cabeza TO sc_divisas;
GRANT SELECT, INSERT (id, cliente_id, moneda) ON ifpe.cotizaciones_divisas TO sc_divisas;
GRANT SELECT, INSERT (id, cliente_id, cuenta_ifpe_id, moneda), UPDATE (saldo_disponible)
    ON ifpe.cuentas_divisas TO sc_divisas;
GRANT SELECT, UPDATE (saldo) ON ifpe.reserva_divisas TO sc_divisas;
GRANT SELECT, INSERT (id, tipo, cuenta_divisas_id, reserva_id, moneda, monto, conversion_id, clave_idempotencia)
    ON ifpe.transacciones_divisas TO sc_divisas;
GRANT SELECT, INSERT (id, cliente_id, cuenta_ifpe_id, cuenta_divisas_id, cotizacion_id, sentido, moneda, tasa, tasa_media,
                      diferencial_pb, monto_mxn, monto_usd, costo_diferencial, tx_ifpe_id, tx_divisas_id,
                      clave_idempotencia)
    ON ifpe.conversiones_divisas TO sc_divisas;

-- El cliente lee la tasa, su cuenta en dólares, sus cotizaciones y sus conversiones; no escribe nada.
GRANT SELECT ON ifpe.tasas_cambio, ifpe.cuentas_divisas, ifpe.cotizaciones_divisas, ifpe.conversiones_divisas,
                ifpe.transacciones_divisas
    TO sc_cliente;

-- El auditor (Proof of Reserve, verificador de cadenas) lee todo y publica cortes.
GRANT SELECT ON ifpe.tasas_cambio, ifpe.reserva_divisas, ifpe.reserva_divisas_ledger, ifpe.estado_reserva_divisas,
                ifpe.cuentas_divisas, ifpe.saldos_divisas_ledger, ifpe.ledger_divisas_cabeza, ifpe.transacciones_divisas,
                ifpe.cotizaciones_divisas, ifpe.conversiones_divisas
    TO sc_auditor;
GRANT SELECT, INSERT ON ifpe.cortes_reserva_divisas, ifpe.cortes_reserva_hojas_divisas TO sc_auditor;

-- RLS: los demás roles ven lo que sus privilegios les dan; sc_cliente, solo lo suyo.
ALTER TABLE ifpe.cuentas_divisas ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.cuentas_divisas USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.cuentas_divisas AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

ALTER TABLE ifpe.cotizaciones_divisas ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.cotizaciones_divisas USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.cotizaciones_divisas AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

-- Convertir es operar: KYC verificado, como una orden.
ALTER TABLE ifpe.conversiones_divisas ENABLE ROW LEVEL SECURITY;
CREATE POLICY conversiones_lectura ON ifpe.conversiones_divisas FOR SELECT USING (true);
CREATE POLICY conversiones_alta_con_kyc ON ifpe.conversiones_divisas FOR INSERT WITH CHECK (kyc.puede_operar(cliente_id));
CREATE POLICY solo_del_cliente ON ifpe.conversiones_divisas AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

ALTER TABLE ifpe.transacciones_divisas ENABLE ROW LEVEL SECURITY;
CREATE POLICY tx_divisas_lectura ON ifpe.transacciones_divisas FOR SELECT USING (true);
CREATE POLICY tx_divisas_alta ON ifpe.transacciones_divisas FOR INSERT WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.transacciones_divisas AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cuenta_divisas_id IN (SELECT d.id FROM ifpe.cuentas_divisas d WHERE d.cliente_id = nucleo.cliente_actual()))
    WITH CHECK (cuenta_divisas_id IN (SELECT d.id FROM ifpe.cuentas_divisas d WHERE d.cliente_id = nucleo.cliente_actual()));
