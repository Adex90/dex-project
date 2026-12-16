-- =============================================================================
-- 0036 · Oro asignado en fideicomiso, comisión de custodia, lotes fiscales del
--        oro, pago SPEI con oro y tesorería de personas morales
-- =============================================================================
--
-- El cliente guarda oro físico junto a sus pesos y sus dólares: miligramos de
-- oro fino respaldados por lingotes identificados (número de serie, refinador,
-- ley 999.9 y peso fino) que custodia un fideicomiso irrevocable de
-- administración y custodia, fuera del balance de la institución.
--
--  1. Rol `sc_oro`: el único que cotiza, convierte, transfiere y cobra la
--     custodia del oro. En la IFPE solo escribe `saldo_disponible`, la reserva
--     MXN y sus dos movimientos nuevos (COMPRA_ORO / VENTA_ORO).
--  2. El precio de referencia (`ifpe.precios_oro`): MXN por gramo de oro fino,
--     diferencial por lado en puntos base, vigencia de una cotización y fuente
--     (SIMULADO hasta el oráculo, como el tipo de cambio de 0030).
--  3. La reserva en oro por fideicomiso (`ifpe.reserva_oro`: fiduciaria y
--     folio del contrato) y su estado agregado (`ifpe.estado_reserva_oro`):
--     Σ saldos de los clientes = Σ reserva en oro al COMMIT
--     (SC_RESERVA_ORO_100).
--  4. Los lingotes del fideicomiso (`ifpe.lingotes_fideicomiso`): la reserva
--     de cada fideicomiso nunca excede el peso fino de sus lingotes en custodia
--     (SC_LINGOTES_RESPALDO_100, al COMMIT). Lo que sobra es inventario propio
--     de la institución dentro del fideicomiso, nunca dinero de clientes.
--     Asignación mancomunada: cada miligramo de un cliente es una parte
--     indivisa del conjunto de lingotes identificados del fideicomiso, no un
--     lingote por cliente.
--  5. Las cuentas en oro (`ifpe.cuentas_oro`): una por cliente, ligada a su
--     bóveda MXN, en miligramos con 3 decimales (1 µg); su saldo es siempre el
--     que su ledger justifica (sombras y verificación diferida).
--  6. El ledger del oro (`ifpe.transacciones_oro`): inmutable y encadenado
--     (SHA-256, cabeza propia, `SC-ORO-v1`). DEPOSITO_ORO y COMPRA_ORO abonan
--     al cliente y a la reserva; RETIRO_ORO, VENTA_ORO y COMISION_CUSTODIA_AUC
--     les cargan; TRANSFERENCIA_ORO mueve entre clientes sin tocar la reserva.
--     Un cliente congelado no carga oro (el error constante, sin aviso).
--  7. Cotizaciones (`ifpe.cotizaciones_oro`) y conversiones
--     (`ifpe.conversiones_oro`), como las de 0030, en miligramos exactos:
--         MXN -> oro: mg = ⌊mxn · 10^6 / venta⌋ / 1000   (al µg, hacia abajo)
--         oro -> MXN: mxn = ⌊mg · compra / 1000⌋          (al centavo, hacia abajo)
--     con el costo del diferencial frente a la media, exacto.
--  8. Transferencias entre clientes (`ifpe.transferencias_oro`): sin comisión,
--     en miligramos, valuadas al precio medio vigente para PLD (entidad ORO,
--     canales ORO_ENVIADO / ORO_RECIBIDO, las dos partes evaluadas y cubiertas
--     al COMMIT).
--  9. Pago SPEI con oro (`ifpe.pagos_oro_spei`): la venta exacta de oro y la
--     orden SPEI en la misma transacción.
-- 10. Comisión de custodia (`ifpe.tarifas_custodia`, `ifpe.cobros_custodia_oro`):
--     puntos base anuales sobre el oro en custodia, prorrateados por día con el
--     saldo de cierre de cada día del mes (hora de la Ciudad de México) y
--     cobrados en oro al cerrar el mes.
-- 11. Lotes fiscales (`kyc.lotes_fiscales_oro`): cada adquisición y cada salida
--     de oro con su costo promedio ponderado y, en cada enajenación, el costo
--     que libera y la ganancia o pérdida nominal. Los escriben los triggers;
--     ningún rol los inserta.
-- 12. PLD: COMPRA_ORO es un canal de salida de la IFPE (como COMPRA_DIVISAS);
--     las transferencias de oro, la entidad ORO; entran a las bandas, al paso
--     rápido, al flujo circular (R25) y al monitoreo por lotes.
-- 13. Proof of Reserve: cada corte compromete las cuentas en oro en un árbol de
--     sumas propio (`SC-POR-v1:oro`), con la reserva, la lista de lingotes en
--     custodia (su hash de inventario) y el ancla del ledger del oro; las
--     constancias de la fiduciaria quedan registradas
--     (`ifpe.constancias_fideicomiso`).
-- 14. Personas morales: `kyc.empresas_perfil` (RFC de 12, razón social, acta
--     constitutiva, folio mercantil y representante legal) y
--     `kyc.usuarios_empresa` (ADMIN_TESORERIA, OPERADOR_PAGOS, AUDITOR_EXTERNO),
--     con RLS. Un operador de la mesa de KYC dictamina el expediente; al
--     verificarse, la cuenta de la empresa queda VERIFICADO (su expediente
--     biométrico no aplica) y opera mientras su representante pueda operar.
--
-- Rollback: las tablas nuevas no tienen dependientes fuera de esta migración;
-- los movimientos de oro y COMPRA_ORO / VENTA_ORO son ledger inmutable. Ver
-- DEPLOYMENT.md.

-- -----------------------------------------------------------------------------
-- 1. Rol
-- -----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sc_oro') THEN
        CREATE ROLE sc_oro NOLOGIN;
    END IF;
    EXECUTE format('GRANT sc_oro TO %I', current_user);
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Precio de referencia del oro
-- -----------------------------------------------------------------------------
-- MXN por gramo de oro fino. Solo el dueño del esquema lo cambia (el oráculo,
-- cuando exista, escribirá aquí con fuente ORACULO).
CREATE TABLE ifpe.precios_oro (
    metal                   CHAR(3)       PRIMARY KEY CHECK (metal = 'XAU'),
    precio_gramo            NUMERIC(18,8) NOT NULL CHECK (precio_gramo > 0 AND precio_gramo = round(precio_gramo, 4)),
    -- Por lado: 50 = 0.50 % sobre la media al comprar y al vender.
    diferencial_pb          INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    vigencia_cotizacion_seg INTEGER       NOT NULL CHECK (vigencia_cotizacion_seg BETWEEN 5 AND 120),
    antiguedad_maxima_seg   INTEGER       NOT NULL DEFAULT 300 CHECK (antiguedad_maxima_seg BETWEEN 10 AND 3600),
    fuente                  TEXT          NOT NULL CHECK (fuente IN ('SIMULADO', 'ORACULO')),
    precio_en               TIMESTAMPTZ   NOT NULL DEFAULT now(),
    operable                BOOLEAN       NOT NULL DEFAULT TRUE,
    actualizado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ck_precios_oro_diferencial CHECK (floor(precio_gramo * (10000 - diferencial_pb)) > 0)
);
CREATE TRIGGER trg_precios_oro_actualizado_en BEFORE UPDATE ON ifpe.precios_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

-- Un precio de demostración: SIMULADO solo cotiza con MODO_DEMO (lo exige el backend).
INSERT INTO ifpe.precios_oro (metal, precio_gramo, diferencial_pb, vigencia_cotizacion_seg, fuente)
VALUES ('XAU', 2350.0000, 50, 30, 'SIMULADO');

COMMENT ON TABLE ifpe.precios_oro IS
    'Precio de referencia del oro (0036): MXN por gramo de oro fino (ley 999.9), diferencial por lado en puntos '
    'base, vigencia de una cotización y fuente. SIMULADO solo cotiza en demostración (lo exige el backend).';

-- El precio vigente, o el error constante si no cotiza (inoperable o del oráculo y viejo).
CREATE FUNCTION ifpe.precio_oro_vigente()
RETURNS ifpe.precios_oro
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r ifpe.precios_oro%ROWTYPE;
BEGIN
    SELECT * INTO r FROM ifpe.precios_oro WHERE metal = 'XAU';
    IF r.metal IS NULL OR NOT r.operable
       OR (r.fuente = 'ORACULO' AND r.precio_en < clock_timestamp() - make_interval(secs => r.antiguedad_maxima_seg)) THEN
        RAISE EXCEPTION 'SC_ORO_NO_DISPONIBLE: el precio del oro no se cotiza en este momento'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN r;
END
$$;

-- -----------------------------------------------------------------------------
-- 3. Reserva en oro por fideicomiso
-- -----------------------------------------------------------------------------
-- Un renglón por contrato de fideicomiso irrevocable de administración y
-- custodia: el oro de los clientes que ese fideicomiso respalda.
CREATE TABLE ifpe.reserva_oro (
    id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    institucion_fiduciaria TEXT          NOT NULL CHECK (length(btrim(institucion_fiduciaria)) BETWEEN 1 AND 120),
    folio_fideicomiso      TEXT          NOT NULL CHECK (folio_fideicomiso ~ '^[A-Za-z0-9][A-Za-z0-9./-]{0,59}$'),
    tipo_contrato          TEXT          NOT NULL DEFAULT 'ADMINISTRACION_Y_CUSTODIA'
                                         CHECK (tipo_contrato = 'ADMINISTRACION_Y_CUSTODIA'),
    irrevocable            BOOLEAN       NOT NULL DEFAULT TRUE CHECK (irrevocable),
    saldo_mg               NUMERIC(24,8) NOT NULL DEFAULT 0,
    activa                 BOOLEAN       NOT NULL DEFAULT TRUE,
    -- Fideicomiso de demostración (MODO_DEMO): sus lingotes no existen.
    es_demostracion        BOOLEAN       NOT NULL DEFAULT FALSE,
    creado_en              TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actualizado_en         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ck_ifpe_reserva_oro_saldo CHECK (saldo_mg >= 0),
    CONSTRAINT ux_ifpe_reserva_oro_folio UNIQUE (institucion_fiduciaria, folio_fideicomiso),
    CONSTRAINT ux_ifpe_reserva_oro_identidad UNIQUE (id, institucion_fiduciaria, folio_fideicomiso)
);
CREATE TRIGGER trg_ifpe_reserva_oro_actualizado_en BEFORE UPDATE ON ifpe.reserva_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();
CREATE TRIGGER trg_ifpe_reserva_oro_no_borrar BEFORE DELETE ON ifpe.reserva_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- El contrato no cambia de fiduciaria, de folio ni de naturaleza; un
-- fideicomiso nace sin oro (el ledger lo llena).
CREATE FUNCTION ifpe.fn_reserva_oro_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.saldo_mg <> 0 THEN
            RAISE EXCEPTION 'SC_SALDO_SIN_LEDGER: una reserva en oro nace sin saldo (%)', NEW.saldo_mg
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF (NEW.institucion_fiduciaria, NEW.folio_fideicomiso, NEW.tipo_contrato, NEW.es_demostracion)
       IS DISTINCT FROM (OLD.institucion_fiduciaria, OLD.folio_fideicomiso, OLD.tipo_contrato, OLD.es_demostracion) THEN
        RAISE EXCEPTION 'SC_FIDEICOMISO_INMUTABLE: la fiduciaria, el folio y la naturaleza del fideicomiso no cambian'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_reserva_oro_coherente BEFORE INSERT OR UPDATE ON ifpe.reserva_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_reserva_oro_coherente();

-- Lo que el ledger del oro justifica de cada fideicomiso (sombra).
CREATE TABLE ifpe.reserva_oro_ledger (
    reserva_oro_id UUID          PRIMARY KEY REFERENCES ifpe.reserva_oro(id) ON DELETE RESTRICT,
    saldo_mg       NUMERIC(24,8) NOT NULL DEFAULT 0
);

-- Pasivo con clientes y reserva en oro; deben ser iguales al COMMIT.
CREATE TABLE ifpe.estado_reserva_oro (
    metal              CHAR(3)       PRIMARY KEY CHECK (metal = 'XAU'),
    pasivo_clientes_mg NUMERIC(24,8) NOT NULL DEFAULT 0 CHECK (pasivo_clientes_mg >= 0),
    activo_reserva_mg  NUMERIC(24,8) NOT NULL DEFAULT 0 CHECK (activo_reserva_mg >= 0),
    actualizado_en     TIMESTAMPTZ   NOT NULL DEFAULT now()
);
INSERT INTO ifpe.estado_reserva_oro (metal) VALUES ('XAU');

CREATE FUNCTION ifpe.fn_acumular_reserva_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    delta NUMERIC(24, 8);
BEGIN
    delta := CASE TG_OP
        WHEN 'INSERT' THEN NEW.saldo_mg
        WHEN 'UPDATE' THEN NEW.saldo_mg - OLD.saldo_mg
        WHEN 'DELETE' THEN -OLD.saldo_mg
    END;
    IF delta <> 0 THEN
        UPDATE ifpe.estado_reserva_oro
           SET activo_reserva_mg = activo_reserva_mg + delta, actualizado_en = now()
         WHERE metal = 'XAU';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_reserva_oro_activo AFTER INSERT OR UPDATE OF saldo_mg OR DELETE ON ifpe.reserva_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_acumular_reserva_oro();

CREATE FUNCTION ifpe.fn_verificar_reserva_oro_100()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    e ifpe.estado_reserva_oro%ROWTYPE;
BEGIN
    -- Se relee la fila: el NEW del evento diferido puede no ser el estado final.
    SELECT * INTO e FROM ifpe.estado_reserva_oro WHERE metal = NEW.metal;
    IF e.pasivo_clientes_mg <> e.activo_reserva_mg THEN
        RAISE EXCEPTION 'SC_RESERVA_ORO_100: pasivo con clientes en oro (% mg) <> reserva en oro (% mg). Transacción abortada.',
            e.pasivo_clientes_mg, e.activo_reserva_mg
            USING ERRCODE = 'check_violation',
                  HINT = 'Toda compra, venta o comisión mueve la reserva en oro por el mismo peso, en la misma transacción.';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_reserva_oro_100 AFTER INSERT OR UPDATE ON ifpe.estado_reserva_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_reserva_oro_100();

-- -----------------------------------------------------------------------------
-- 4. Lingotes del fideicomiso
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.lingotes_fideicomiso (
    id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    reserva_oro_id         UUID          NOT NULL,
    institucion_fiduciaria TEXT          NOT NULL,
    folio_fideicomiso      TEXT          NOT NULL,
    numero_serie           TEXT          NOT NULL CHECK (numero_serie ~ '^[A-Z0-9][A-Z0-9-]{1,39}$'),
    refinador              TEXT          NOT NULL CHECK (length(btrim(refinador)) BETWEEN 1 AND 120
                                                         AND refinador !~ '[|\x00-\x1f]'),
    -- Ley (pureza) en milésimas: oro fino 999.9.
    ley                    NUMERIC(5,1)  NOT NULL DEFAULT 999.9 CHECK (ley = 999.9),
    -- Peso de oro fino, al µg.
    peso_fino_mg           NUMERIC(18,8) NOT NULL CHECK (peso_fino_mg > 0 AND peso_fino_mg = trunc(peso_fino_mg, 3)),
    ubicacion_boveda       TEXT          NOT NULL CHECK (length(btrim(ubicacion_boveda)) BETWEEN 1 AND 200),
    estado                 TEXT          NOT NULL DEFAULT 'EN_CUSTODIA' CHECK (estado IN ('EN_CUSTODIA', 'RETIRADO')),
    es_demostracion        BOOLEAN       NOT NULL DEFAULT FALSE,
    ingresado_en           TIMESTAMPTZ   NOT NULL DEFAULT now(),
    retirado_en            TIMESTAMPTZ,
    actualizado_en         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT fk_lingotes_fideicomiso FOREIGN KEY (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso)
        REFERENCES ifpe.reserva_oro(id, institucion_fiduciaria, folio_fideicomiso) ON DELETE RESTRICT,
    CONSTRAINT ux_lingotes_serie UNIQUE (refinador, numero_serie),
    CONSTRAINT ck_lingotes_retiro CHECK ((estado = 'RETIRADO') = (retirado_en IS NOT NULL))
);
CREATE INDEX ix_lingotes_reserva ON ifpe.lingotes_fideicomiso (reserva_oro_id) WHERE estado = 'EN_CUSTODIA';
CREATE TRIGGER trg_lingotes_actualizado_en BEFORE UPDATE ON ifpe.lingotes_fideicomiso
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();
CREATE TRIGGER trg_lingotes_no_borrar BEFORE DELETE ON ifpe.lingotes_fideicomiso
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_lingotes_no_truncate BEFORE TRUNCATE ON ifpe.lingotes_fideicomiso
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Un lingote entra en custodia y solo sale una vez; lo físico no cambia. Su
-- ubicación dentro de la bóveda sí, mientras está en custodia.
CREATE FUNCTION ifpe.fn_lingote_transicion()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    f ifpe.reserva_oro%ROWTYPE;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT * INTO f FROM ifpe.reserva_oro WHERE id = NEW.reserva_oro_id;
        IF NOT f.activa THEN
            RAISE EXCEPTION 'SC_LINGOTE_INVALIDO: el fideicomiso % no está activo', f.folio_fideicomiso
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.es_demostracion <> f.es_demostracion THEN
            RAISE EXCEPTION 'SC_LINGOTE_INVALIDO: un lingote de demostración solo va en un fideicomiso de demostración'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.estado <> 'EN_CUSTODIA' THEN
            RAISE EXCEPTION 'SC_LINGOTE_INVALIDO: un lingote entra en custodia' USING ERRCODE = 'check_violation';
        END IF;
        NEW.ingresado_en := clock_timestamp();
        RETURN NEW;
    END IF;
    IF (NEW.reserva_oro_id, NEW.institucion_fiduciaria, NEW.folio_fideicomiso, NEW.numero_serie, NEW.refinador,
        NEW.ley, NEW.peso_fino_mg, NEW.es_demostracion, NEW.ingresado_en)
       IS DISTINCT FROM (OLD.reserva_oro_id, OLD.institucion_fiduciaria, OLD.folio_fideicomiso, OLD.numero_serie,
                         OLD.refinador, OLD.ley, OLD.peso_fino_mg, OLD.es_demostracion, OLD.ingresado_en) THEN
        RAISE EXCEPTION 'SC_LINGOTE_INMUTABLE: el número de serie, el refinador, la ley, el peso y el fideicomiso no cambian'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.estado = 'RETIRADO' THEN
        RAISE EXCEPTION 'SC_LINGOTE_INMUTABLE: un lingote retirado no vuelve ni cambia' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.estado = 'RETIRADO' THEN
        NEW.retirado_en := clock_timestamp();
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_lingotes_transicion BEFORE INSERT OR UPDATE ON ifpe.lingotes_fideicomiso
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_lingote_transicion();

-- Al COMMIT: la reserva de cada fideicomiso tocado no excede el peso fino de
-- sus lingotes en custodia.
CREATE FUNCTION ifpe.fn_verificar_lingotes_respaldo()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_reserva UUID;
    v_saldo   NUMERIC(24, 8);
    v_folio   TEXT;
    v_barras  NUMERIC(24, 8);
BEGIN
    -- Cada rama nombra solo la columna de su tabla: PL/pgSQL resuelve NEW.x al evaluar.
    IF TG_TABLE_NAME = 'reserva_oro' THEN
        v_reserva := NEW.id;
    ELSE
        v_reserva := NEW.reserva_oro_id;
    END IF;
    SELECT saldo_mg, folio_fideicomiso INTO v_saldo, v_folio FROM ifpe.reserva_oro WHERE id = v_reserva;
    SELECT coalesce(sum(peso_fino_mg), 0) INTO v_barras
      FROM ifpe.lingotes_fideicomiso WHERE reserva_oro_id = v_reserva AND estado = 'EN_CUSTODIA';
    IF v_saldo > v_barras THEN
        RAISE EXCEPTION 'SC_LINGOTES_RESPALDO_100: la reserva del fideicomiso % (% mg) excede sus lingotes en custodia (% mg). Transacción abortada.',
            v_folio, v_saldo, v_barras
            USING ERRCODE = 'check_violation',
                  HINT = 'Cada miligramo de los clientes debe estar en un lingote identificado del fideicomiso.';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_reserva_oro_respaldo AFTER INSERT OR UPDATE OF saldo_mg ON ifpe.reserva_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_lingotes_respaldo();
CREATE CONSTRAINT TRIGGER trg_lingotes_respaldo AFTER INSERT OR UPDATE ON ifpe.lingotes_fideicomiso
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_lingotes_respaldo();

COMMENT ON TABLE ifpe.lingotes_fideicomiso IS
    'Lingotes de oro fino (ley 999.9) en custodia del fideicomiso (0036): número de serie, refinador, peso fino y '
    'ubicación. La reserva del fideicomiso nunca excede el peso de sus lingotes EN_CUSTODIA (SC_LINGOTES_RESPALDO_100).';

-- -----------------------------------------------------------------------------
-- 5. Cuentas en oro
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.cuentas_oro (
    id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id     UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    -- La bóveda MXN del cliente: su identidad en la reserva.
    cuenta_ifpe_id UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    saldo_mg       NUMERIC(18,8) NOT NULL DEFAULT 0,
    creado_en      TIMESTAMPTZ   NOT NULL DEFAULT now(),
    actualizado_en TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ck_ifpe_cuentas_oro_saldo CHECK (saldo_mg >= 0),
    CONSTRAINT ux_ifpe_cuentas_oro_cliente UNIQUE (cliente_id),
    CONSTRAINT ux_ifpe_cuentas_oro_boveda UNIQUE (cuenta_ifpe_id)
);
CREATE TRIGGER trg_ifpe_cuentas_oro_actualizado_en BEFORE UPDATE ON ifpe.cuentas_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_tocar_actualizado_en();

-- Lo que el ledger del oro justifica de cada cuenta (sombra).
CREATE TABLE ifpe.saldos_oro_ledger (
    cuenta_oro_id UUID          PRIMARY KEY REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    saldo_mg      NUMERIC(24,8) NOT NULL DEFAULT 0
);

-- Nace en cero, ligada a la bóveda MXN de su propio cliente; nunca cambia de dueño.
CREATE FUNCTION ifpe.fn_cuenta_oro_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (NEW.cliente_id, NEW.cuenta_ifpe_id) IS DISTINCT FROM (OLD.cliente_id, OLD.cuenta_ifpe_id) THEN
            RAISE EXCEPTION 'SC_CUENTA_INMUTABLE: el cliente y la bóveda de una cuenta en oro no cambian'
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ifpe.cuentas c
                    WHERE c.id = NEW.cuenta_ifpe_id AND c.cliente_id = NEW.cliente_id AND c.moneda = 'MXN') THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la cuenta % no es la bóveda MXN del cliente %',
            NEW.cuenta_ifpe_id, NEW.cliente_id;
    END IF;
    IF NEW.saldo_mg <> 0 THEN
        RAISE EXCEPTION 'SC_SALDO_SIN_LEDGER: una cuenta en oro nace sin saldo (%)', NEW.saldo_mg
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_oro_coherente BEFORE INSERT OR UPDATE OF cliente_id, cuenta_ifpe_id ON ifpe.cuentas_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_cuenta_oro_coherente();

CREATE FUNCTION ifpe.fn_acumular_pasivo_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    delta NUMERIC(24, 8);
BEGIN
    delta := CASE TG_OP
        WHEN 'INSERT' THEN NEW.saldo_mg
        WHEN 'UPDATE' THEN NEW.saldo_mg - OLD.saldo_mg
        WHEN 'DELETE' THEN -OLD.saldo_mg
    END;
    IF delta <> 0 THEN
        UPDATE ifpe.estado_reserva_oro
           SET pasivo_clientes_mg = pasivo_clientes_mg + delta, actualizado_en = now()
         WHERE metal = 'XAU';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_oro_pasivo AFTER INSERT OR UPDATE OF saldo_mg OR DELETE ON ifpe.cuentas_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_acumular_pasivo_oro();

-- El WebSocket de la bóveda: un cambio de saldo en oro avisa al cliente (0012).
CREATE FUNCTION ifpe.fn_cuenta_oro_avisar()
RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM pg_notify('sc_boveda', json_build_object('tipo', 'oro', 'cliente_id', NEW.cliente_id)::text);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_oro_aviso AFTER UPDATE OF saldo_mg ON ifpe.cuentas_oro
    FOR EACH ROW WHEN (NEW.saldo_mg IS DISTINCT FROM OLD.saldo_mg) EXECUTE FUNCTION ifpe.fn_cuenta_oro_avisar();

-- Saldo vivo = saldo que el ledger del oro justifica, cuenta por cuenta y fideicomiso por fideicomiso.
CREATE FUNCTION ifpe.fn_verificar_oro_vs_ledger()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    clave  UUID;
    vivo   NUMERIC;
    sombra NUMERIC;
BEGIN
    IF TG_TABLE_NAME IN ('cuentas_oro', 'saldos_oro_ledger') THEN
        IF TG_TABLE_NAME = 'cuentas_oro' THEN clave := NEW.id; ELSE clave := NEW.cuenta_oro_id; END IF;
        SELECT saldo_mg INTO vivo FROM ifpe.cuentas_oro WHERE id = clave;
        SELECT saldo_mg INTO sombra FROM ifpe.saldos_oro_ledger WHERE cuenta_oro_id = clave;
    ELSE
        IF TG_TABLE_NAME = 'reserva_oro' THEN clave := NEW.id; ELSE clave := NEW.reserva_oro_id; END IF;
        SELECT saldo_mg INTO vivo FROM ifpe.reserva_oro WHERE id = clave;
        SELECT saldo_mg INTO sombra FROM ifpe.reserva_oro_ledger WHERE reserva_oro_id = clave;
    END IF;
    IF coalesce(vivo, 0) <> coalesce(sombra, 0) THEN
        RAISE EXCEPTION 'SC_SALDO_SIN_LEDGER: ifpe.% % tiene % mg pero el ledger del oro justifica % mg',
            TG_TABLE_NAME, clave, coalesce(vivo, 0), coalesce(sombra, 0)
            USING ERRCODE = 'check_violation',
                  HINT = 'Todo cambio de saldo en oro debe registrarse en su ledger, en la misma transacción.';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_cuentas_oro_saldo_ledger AFTER INSERT OR UPDATE OF saldo_mg ON ifpe.cuentas_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_oro_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_sombra_oro_saldo_ledger AFTER INSERT OR UPDATE ON ifpe.saldos_oro_ledger
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_oro_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_reserva_oro_saldo_ledger AFTER INSERT OR UPDATE OF saldo_mg ON ifpe.reserva_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_oro_vs_ledger();
CREATE CONSTRAINT TRIGGER trg_ifpe_sombra_reserva_oro_saldo_ledger AFTER INSERT OR UPDATE ON ifpe.reserva_oro_ledger
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_oro_vs_ledger();

-- -----------------------------------------------------------------------------
-- 6. Ledger del oro
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.ledger_oro_cabeza (
    id               BOOLEAN  PRIMARY KEY DEFAULT TRUE CHECK (id),
    ultima_secuencia BIGINT   NOT NULL DEFAULT 0 CHECK (ultima_secuencia >= 0),
    ultimo_hash      CHAR(64) NOT NULL DEFAULT nucleo.hash_genesis()
);
INSERT INTO ifpe.ledger_oro_cabeza DEFAULT VALUES;

CREATE TABLE ifpe.transacciones_oro (
    id                 UUID          PRIMARY KEY,
    secuencia          BIGINT        NOT NULL,
    tipo               TEXT          NOT NULL CHECK (tipo IN ('DEPOSITO_ORO', 'RETIRO_ORO', 'TRANSFERENCIA_ORO',
                                                              'COMPRA_ORO', 'VENTA_ORO', 'COMISION_CUSTODIA_AUC')),
    cuenta_origen_id   UUID          REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    cuenta_destino_id  UUID          REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    reserva_oro_id     UUID          REFERENCES ifpe.reserva_oro(id) ON DELETE RESTRICT,
    -- Miligramos de oro fino, al µg.
    monto_mg           NUMERIC(18,8) NOT NULL CHECK (monto_mg > 0 AND monto_mg = trunc(monto_mg, 3)),
    -- Lo que lo explica: la conversión, la transferencia o el cobro de custodia.
    referencia_id      UUID,
    clave_idempotencia TEXT          NOT NULL,
    hash_anterior      CHAR(64)      NOT NULL,
    tx_hash            CHAR(64)      NOT NULL CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
    creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_tx_oro_secuencia UNIQUE (secuencia),
    CONSTRAINT ck_ifpe_tx_oro_secuencia CHECK (secuencia > 0),
    CONSTRAINT ux_ifpe_tx_oro_hash UNIQUE (tx_hash),
    CONSTRAINT ux_ifpe_tx_oro_clave UNIQUE (clave_idempotencia),
    CONSTRAINT ck_ifpe_tx_oro_forma CHECK (
        (tipo IN ('DEPOSITO_ORO', 'COMPRA_ORO')
            AND cuenta_origen_id IS NULL AND cuenta_destino_id IS NOT NULL AND reserva_oro_id IS NOT NULL) OR
        (tipo IN ('RETIRO_ORO', 'VENTA_ORO', 'COMISION_CUSTODIA_AUC')
            AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL AND reserva_oro_id IS NOT NULL) OR
        (tipo = 'TRANSFERENCIA_ORO'
            AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NOT NULL
            AND cuenta_origen_id <> cuenta_destino_id AND reserva_oro_id IS NULL)),
    -- Los físicos (depósito y retiro) son del dueño del esquema; los demás tienen su explicación.
    CONSTRAINT ck_ifpe_tx_oro_referencia CHECK (tipo IN ('DEPOSITO_ORO', 'RETIRO_ORO') OR referencia_id IS NOT NULL)
);
CREATE INDEX ix_ifpe_tx_oro_origen ON ifpe.transacciones_oro (cuenta_origen_id, secuencia)
    WHERE cuenta_origen_id IS NOT NULL;
CREATE INDEX ix_ifpe_tx_oro_destino ON ifpe.transacciones_oro (cuenta_destino_id, secuencia)
    WHERE cuenta_destino_id IS NOT NULL;
CREATE UNIQUE INDEX ux_ifpe_tx_oro_referencia ON ifpe.transacciones_oro (referencia_id) WHERE referencia_id IS NOT NULL;

-- payload = campos con longitud, separados por '|', como el ledger MXN (SC-IFPE-v1).
CREATE FUNCTION ifpe.payload_canonico_oro(t ifpe.transacciones_oro)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
    SELECT concat_ws('|',
        nucleo.campo('SC-ORO-v1'),
        nucleo.campo(t.secuencia::text),
        nucleo.campo(t.id::text),
        nucleo.campo(t.tipo),
        nucleo.campo(t.cuenta_origen_id::text),
        nucleo.campo(t.cuenta_destino_id::text),
        nucleo.campo(t.reserva_oro_id::text),
        nucleo.campo(t.monto_mg::text),
        nucleo.campo(t.referencia_id::text),
        nucleo.campo(t.clave_idempotencia),
        nucleo.campo(nucleo.epoch_micros(t.creado_en)),
        nucleo.campo(t.hash_anterior::text)
    )
$$;

-- La base de datos fija la secuencia, el eslabón, la fecha y el hash.
CREATE FUNCTION ifpe.fn_encadenar_tx_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    cabeza ifpe.ledger_oro_cabeza%ROWTYPE;
BEGIN
    SELECT * INTO cabeza FROM ifpe.ledger_oro_cabeza WHERE id FOR UPDATE;
    NEW.secuencia     := cabeza.ultima_secuencia + 1;
    NEW.hash_anterior := cabeza.ultimo_hash;
    NEW.creado_en     := clock_timestamp();
    NEW.tx_hash       := nucleo.sha256_hex(ifpe.payload_canonico_oro(NEW));
    UPDATE ifpe.ledger_oro_cabeza
       SET ultima_secuencia = NEW.secuencia, ultimo_hash = NEW.tx_hash
     WHERE id;
    RETURN NEW;
END
$$;

-- Guardia de cargos: un cliente congelado no carga oro (el error constante de
-- la guardia de débitos de la IFPE, sin aviso); una bóveda congelada o
-- cerrada, tampoco. La comisión de custodia la respeta igual (se cobra
-- después). Recibir oro siempre se puede (queda inmóvil).
CREATE FUNCTION ifpe.fn_guardia_tx_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
    v_estado  TEXT;
BEGIN
    IF NEW.cuenta_origen_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT o.cliente_id, c.estado INTO v_cliente, v_estado
      FROM ifpe.cuentas_oro o JOIN ifpe.cuentas c ON c.id = o.cuenta_ifpe_id
     WHERE o.id = NEW.cuenta_origen_id;
    IF v_estado = 'CONGELADO_PREVENTIVO' OR aml.cliente_congelado(v_cliente) THEN
        RAISE EXCEPTION 'SC_OPERACION_NO_DISPONIBLE: la operación no está disponible en este momento'
            USING ERRCODE = 'check_violation';
    ELSIF v_estado = 'CONGELADA' THEN
        RAISE EXCEPTION 'SC_CUENTA_CONGELADA: la cuenta IFPE está congelada' USING ERRCODE = 'check_violation';
    ELSIF v_estado <> 'ACTIVA' THEN
        RAISE EXCEPTION 'SC_CUENTA_CERRADA: la cuenta IFPE está cerrada' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
-- La guardia antes que el encadenamiento (orden alfabético de los triggers).
CREATE TRIGGER trg_ifpe_tx_oro_aguardia BEFORE INSERT ON ifpe.transacciones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_guardia_tx_oro();
CREATE TRIGGER trg_ifpe_tx_oro_encadenar BEFORE INSERT ON ifpe.transacciones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_encadenar_tx_oro();
CREATE TRIGGER trg_ifpe_tx_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.transacciones_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_tx_oro_no_truncate BEFORE TRUNCATE ON ifpe.transacciones_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

CREATE FUNCTION ifpe.fn_aplicar_tx_oro_a_sombras()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.cuenta_origen_id IS NOT NULL THEN
        INSERT INTO ifpe.saldos_oro_ledger AS s (cuenta_oro_id, saldo_mg) VALUES (NEW.cuenta_origen_id, -NEW.monto_mg)
        ON CONFLICT (cuenta_oro_id) DO UPDATE SET saldo_mg = s.saldo_mg + EXCLUDED.saldo_mg;
    END IF;
    IF NEW.cuenta_destino_id IS NOT NULL THEN
        INSERT INTO ifpe.saldos_oro_ledger AS s (cuenta_oro_id, saldo_mg) VALUES (NEW.cuenta_destino_id, NEW.monto_mg)
        ON CONFLICT (cuenta_oro_id) DO UPDATE SET saldo_mg = s.saldo_mg + EXCLUDED.saldo_mg;
    END IF;
    IF NEW.reserva_oro_id IS NOT NULL THEN
        INSERT INTO ifpe.reserva_oro_ledger AS s (reserva_oro_id, saldo_mg)
        VALUES (NEW.reserva_oro_id, CASE WHEN NEW.cuenta_destino_id IS NOT NULL THEN NEW.monto_mg ELSE -NEW.monto_mg END)
        ON CONFLICT (reserva_oro_id) DO UPDATE SET saldo_mg = s.saldo_mg + EXCLUDED.saldo_mg;
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_tx_oro_sombras AFTER INSERT ON ifpe.transacciones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_aplicar_tx_oro_a_sombras();

COMMENT ON TABLE ifpe.transacciones_oro IS
    'Ledger del oro (0036): inmutable y encadenado (SC-ORO-v1), en miligramos de oro fino al µg.';

-- -----------------------------------------------------------------------------
-- 7. Cotizaciones
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.cotizaciones_oro (
    id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id     UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    metal          CHAR(3)       NOT NULL DEFAULT 'XAU' CHECK (metal = 'XAU'),
    precio_medio   NUMERIC(18,8) NOT NULL CHECK (precio_medio > 0 AND precio_medio = round(precio_medio, 4)),
    -- Compra (bid): MXN por gramo que recibe el cliente al vender.
    precio_compra  NUMERIC(18,8) NOT NULL,
    -- Venta (ask): MXN por gramo que paga el cliente al comprar.
    precio_venta   NUMERIC(18,8) NOT NULL,
    diferencial_pb INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    fuente         TEXT          NOT NULL CHECK (fuente IN ('SIMULADO', 'ORACULO')),
    precio_en      TIMESTAMPTZ   NOT NULL,
    emitida_en     TIMESTAMPTZ   NOT NULL,
    vence_en       TIMESTAMPTZ   NOT NULL,
    CONSTRAINT ck_cotizacion_oro_precios CHECK (
        precio_venta = ceil(precio_medio * (10000 + diferencial_pb)) / 10000
        AND precio_compra = floor(precio_medio * (10000 - diferencial_pb)) / 10000
        AND 0 < precio_compra AND precio_compra < precio_medio AND precio_medio < precio_venta),
    CONSTRAINT ck_cotizacion_oro_vigencia CHECK (vence_en > emitida_en AND vence_en <= emitida_en + interval '120 seconds')
);
CREATE INDEX ix_ifpe_cotizaciones_oro_cliente ON ifpe.cotizaciones_oro (cliente_id, vence_en DESC);

-- La pida quien la pida, la cotización es el precio vigente: el escritor solo da el cliente.
CREATE FUNCTION ifpe.fn_cotizar_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r ifpe.precios_oro%ROWTYPE := ifpe.precio_oro_vigente();
BEGIN
    NEW.metal          := 'XAU';
    NEW.precio_medio   := r.precio_gramo;
    NEW.diferencial_pb := r.diferencial_pb;
    NEW.precio_venta   := ceil(r.precio_gramo * (10000 + r.diferencial_pb)) / 10000;
    NEW.precio_compra  := floor(r.precio_gramo * (10000 - r.diferencial_pb)) / 10000;
    NEW.fuente         := r.fuente;
    NEW.precio_en      := r.precio_en;
    NEW.emitida_en     := clock_timestamp();
    NEW.vence_en       := NEW.emitida_en + make_interval(secs => r.vigencia_cotizacion_seg);
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_cotizaciones_oro_cotizar BEFORE INSERT ON ifpe.cotizaciones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_cotizar_oro();
CREATE TRIGGER trg_ifpe_cotizaciones_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.cotizaciones_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_cotizaciones_oro_no_truncate BEFORE TRUNCATE ON ifpe.cotizaciones_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 8. Conversiones MXN <-> oro
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.conversiones_oro (
    id                 UUID          PRIMARY KEY,
    cliente_id         UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    cuenta_ifpe_id     UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    cuenta_oro_id      UUID          NOT NULL REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    -- Una conversión por cotización.
    cotizacion_id      UUID          NOT NULL REFERENCES ifpe.cotizaciones_oro(id) ON DELETE RESTRICT,
    sentido            TEXT          NOT NULL CHECK (sentido IN ('MXN_A_ORO', 'ORO_A_MXN')),
    -- CONVERSION: el cliente cambia. PAGO_SPEI: vende lo exacto para pagar por SPEI.
    motivo             TEXT          NOT NULL DEFAULT 'CONVERSION' CHECK (motivo IN ('CONVERSION', 'PAGO_SPEI')),
    -- El precio aplicado por gramo: la venta de la cotización (MXN_A_ORO) o su compra (ORO_A_MXN).
    precio             NUMERIC(18,8) NOT NULL CHECK (precio > 0),
    precio_medio       NUMERIC(18,8) NOT NULL CHECK (precio_medio > 0),
    diferencial_pb     INTEGER       NOT NULL CHECK (diferencial_pb BETWEEN 1 AND 500),
    monto_mxn          NUMERIC(18,8) NOT NULL CHECK (monto_mxn > 0 AND monto_mxn = trunc(monto_mxn, 2)),
    monto_mg           NUMERIC(18,8) NOT NULL CHECK (monto_mg > 0 AND monto_mg = trunc(monto_mg, 3)),
    -- Lo que el cliente paga frente a la media, en pesos, exacto (incluye el redondeo).
    costo_diferencial  NUMERIC(24,10) NOT NULL CHECK (costo_diferencial >= 0),
    tx_ifpe_id         UUID          NOT NULL REFERENCES ifpe.transacciones(id) ON DELETE RESTRICT,
    tx_oro_id          UUID          NOT NULL REFERENCES ifpe.transacciones_oro(id) ON DELETE RESTRICT,
    clave_idempotencia TEXT          NOT NULL,
    creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_conversiones_oro_cotizacion UNIQUE (cotizacion_id),
    CONSTRAINT ux_ifpe_conversiones_oro_tx_ifpe UNIQUE (tx_ifpe_id),
    CONSTRAINT ux_ifpe_conversiones_oro_tx_oro UNIQUE (tx_oro_id),
    CONSTRAINT ux_ifpe_conversiones_oro_clave UNIQUE (clave_idempotencia),
    CONSTRAINT ck_ifpe_conversiones_oro_pago CHECK (motivo = 'CONVERSION' OR sentido = 'ORO_A_MXN'),
    -- Lo dado, lo recibido redondeado hacia abajo (al µg o al centavo) y el costo del diferencial.
    CONSTRAINT ck_ifpe_conversiones_oro_importes CHECK (
        (sentido = 'MXN_A_ORO' AND monto_mg = div(monto_mxn * 1000000, precio) / 1000
                               AND costo_diferencial = monto_mxn - monto_mg * precio_medio / 1000)
     OR (sentido = 'ORO_A_MXN' AND monto_mxn = trunc(monto_mg * precio / 1000, 2)
                               AND costo_diferencial = monto_mg * precio_medio / 1000 - monto_mxn))
);
CREATE INDEX ix_ifpe_conversiones_oro_cliente ON ifpe.conversiones_oro (cliente_id, creado_en DESC);

-- La conversión, contra su bóveda, su cuenta en oro, su cotización y sus dos movimientos.
CREATE FUNCTION ifpe.fn_validar_conversion_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c ifpe.cuentas%ROWTYPE;
    o ifpe.cuentas_oro%ROWTYPE;
    q ifpe.cotizaciones_oro%ROWTYPE;
    t ifpe.transacciones%ROWTYPE;
    u ifpe.transacciones_oro%ROWTYPE;
BEGIN
    NEW.creado_en := clock_timestamp();

    SELECT * INTO c FROM ifpe.cuentas WHERE id = NEW.cuenta_ifpe_id;
    IF c.id IS NULL OR c.cliente_id <> NEW.cliente_id OR c.moneda <> 'MXN' THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la cuenta % no es la bóveda MXN del cliente %',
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

    SELECT * INTO o FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_oro_id;
    IF o.id IS NULL OR o.cliente_id <> NEW.cliente_id OR o.cuenta_ifpe_id <> NEW.cuenta_ifpe_id THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la cuenta % no es la cuenta en oro del cliente %',
            NEW.cuenta_oro_id, NEW.cliente_id;
    END IF;

    -- La cotización: del cliente y vigente. Sus precios son los de la conversión.
    SELECT * INTO q FROM ifpe.cotizaciones_oro WHERE id = NEW.cotizacion_id;
    IF q.id IS NULL OR q.cliente_id <> NEW.cliente_id THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la cotización % no es del cliente %', NEW.cotizacion_id, NEW.cliente_id;
    END IF;
    IF q.vence_en <= NEW.creado_en THEN
        RAISE EXCEPTION 'SC_ORO_COTIZACION_VENCIDA: la cotización % venció el %', q.id, q.vence_en
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.precio_medio <> q.precio_medio OR NEW.diferencial_pb <> q.diferencial_pb
       OR NEW.precio <> (CASE NEW.sentido WHEN 'MXN_A_ORO' THEN q.precio_venta ELSE q.precio_compra END) THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la conversión % no aplica los precios de la cotización %', NEW.id, q.id;
    END IF;

    -- Sus dos movimientos, ya escritos: el de pesos y el del oro.
    SELECT * INTO t FROM ifpe.transacciones WHERE id = NEW.tx_ifpe_id;
    SELECT * INTO u FROM ifpe.transacciones_oro WHERE id = NEW.tx_oro_id;
    IF t.id IS NULL OR u.id IS NULL
       OR t.ref_movimiento_espejo IS DISTINCT FROM NEW.id OR u.referencia_id IS DISTINCT FROM NEW.id
       OR t.monto <> NEW.monto_mxn OR u.monto_mg <> NEW.monto_mg
       OR NOT ((NEW.sentido = 'MXN_A_ORO' AND t.tipo = 'COMPRA_ORO' AND t.cuenta_origen_id = NEW.cuenta_ifpe_id
                AND u.tipo = 'COMPRA_ORO' AND u.cuenta_destino_id = NEW.cuenta_oro_id)
            OR (NEW.sentido = 'ORO_A_MXN' AND t.tipo = 'VENTA_ORO' AND t.cuenta_destino_id = NEW.cuenta_ifpe_id
                AND u.tipo = 'VENTA_ORO' AND u.cuenta_origen_id = NEW.cuenta_oro_id)) THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: los movimientos % y % no son los de la conversión %',
            NEW.tx_ifpe_id, NEW.tx_oro_id, NEW.id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_conversiones_oro_validar BEFORE INSERT ON ifpe.conversiones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_conversion_oro();
CREATE TRIGGER trg_ifpe_conversiones_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.conversiones_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_conversiones_oro_no_truncate BEFORE TRUNCATE ON ifpe.conversiones_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 9. Transferencias de oro entre clientes
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.transferencias_oro (
    id                    UUID          PRIMARY KEY,
    cliente_origen_id     UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    cuenta_oro_origen_id  UUID          NOT NULL REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    cliente_destino_id    UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    cuenta_oro_destino_id UUID          NOT NULL REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    monto_mg              NUMERIC(18,8) NOT NULL CHECK (monto_mg > 0 AND monto_mg = trunc(monto_mg, 3)),
    -- El precio medio vigente (MXN por gramo) y el valor en pesos con el que PLD la evalúa.
    precio_referencia     NUMERIC(18,8) NOT NULL CHECK (precio_referencia > 0),
    valor_mxn             NUMERIC(18,8) NOT NULL CHECK (valor_mxn > 0),
    concepto              TEXT          CHECK (concepto IS NULL OR (length(btrim(concepto)) BETWEEN 1 AND 120
                                                                    AND concepto !~ '[\x00-\x1f]')),
    tx_oro_id             UUID          NOT NULL REFERENCES ifpe.transacciones_oro(id) ON DELETE RESTRICT,
    clave_idempotencia    TEXT          NOT NULL,
    creado_en             TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_transferencias_oro_tx UNIQUE (tx_oro_id),
    CONSTRAINT ux_ifpe_transferencias_oro_clave UNIQUE (clave_idempotencia),
    CONSTRAINT ck_ifpe_transferencias_oro_partes CHECK (cliente_origen_id <> cliente_destino_id),
    CONSTRAINT ck_ifpe_transferencias_oro_valor CHECK (valor_mxn = trunc(monto_mg * precio_referencia / 1000, 2))
);
CREATE INDEX ix_ifpe_transferencias_oro_origen ON ifpe.transferencias_oro (cliente_origen_id, creado_en DESC);
CREATE INDEX ix_ifpe_transferencias_oro_destino ON ifpe.transferencias_oro (cliente_destino_id, creado_en DESC);

-- La transferencia, contra sus dos cuentas, el precio vigente y su movimiento.
CREATE FUNCTION ifpe.fn_validar_transferencia_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r ifpe.precios_oro%ROWTYPE := ifpe.precio_oro_vigente();
    u ifpe.transacciones_oro%ROWTYPE;
    v_destino TEXT;
BEGIN
    NEW.creado_en := clock_timestamp();
    IF NOT EXISTS (SELECT 1 FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_oro_origen_id AND cliente_id = NEW.cliente_origen_id)
       OR NOT EXISTS (SELECT 1 FROM ifpe.cuentas_oro
                       WHERE id = NEW.cuenta_oro_destino_id AND cliente_id = NEW.cliente_destino_id) THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: las cuentas de la transferencia % no son las de sus clientes', NEW.id;
    END IF;
    -- Operar es de quien tiene su KYC verificado, de los dos lados (como una TRANSFERENCIA en pesos).
    IF NOT kyc.puede_operar(NEW.cliente_origen_id) OR NOT kyc.puede_operar(NEW.cliente_destino_id) THEN
        RAISE EXCEPTION 'SC_KYC_REQUERIDO: las dos partes de una transferencia de oro deben tener su KYC verificado'
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT c.estado INTO v_destino
      FROM ifpe.cuentas_oro o JOIN ifpe.cuentas c ON c.id = o.cuenta_ifpe_id WHERE o.id = NEW.cuenta_oro_destino_id;
    IF v_destino = 'CERRADA' THEN
        RAISE EXCEPTION 'SC_CUENTA_CERRADA: la cuenta destino está cerrada' USING ERRCODE = 'check_violation';
    END IF;
    -- El valor es el del precio medio de este instante: si cambió desde que se
    -- evaluó, la transacción se repite completa (serialization_failure).
    IF NEW.precio_referencia <> r.precio_gramo THEN
        RAISE EXCEPTION 'SC_ORO_PRECIO_CAMBIO: el precio del oro cambió durante la transferencia'
            USING ERRCODE = 'serialization_failure';
    END IF;
    SELECT * INTO u FROM ifpe.transacciones_oro WHERE id = NEW.tx_oro_id;
    IF u.id IS NULL OR u.tipo <> 'TRANSFERENCIA_ORO' OR u.referencia_id IS DISTINCT FROM NEW.id
       OR u.cuenta_origen_id <> NEW.cuenta_oro_origen_id OR u.cuenta_destino_id <> NEW.cuenta_oro_destino_id
       OR u.monto_mg <> NEW.monto_mg THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: el movimiento % no es el de la transferencia %', NEW.tx_oro_id, NEW.id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_transferencias_oro_validar BEFORE INSERT ON ifpe.transferencias_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_transferencia_oro();
CREATE TRIGGER trg_ifpe_transferencias_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.transferencias_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_transferencias_oro_no_truncate BEFORE TRUNCATE ON ifpe.transferencias_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 10. Pago SPEI con oro
-- -----------------------------------------------------------------------------
-- La venta de oro (motivo PAGO_SPEI) y la orden SPEI que paga, en la misma transacción.
CREATE TABLE ifpe.pagos_oro_spei (
    id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id        UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    conversion_oro_id UUID          NOT NULL REFERENCES ifpe.conversiones_oro(id) ON DELETE RESTRICT,
    spei_outbound_id  UUID          NOT NULL REFERENCES ifpe.spei_outbound(id) ON DELETE RESTRICT,
    monto_pago        NUMERIC(18,8) NOT NULL CHECK (monto_pago > 0 AND monto_pago = trunc(monto_pago, 2)),
    -- Lo que la venta dio de más por redondear el oro hacia arriba al µg: se queda en la bóveda MXN.
    excedente_mxn     NUMERIC(18,8) NOT NULL CHECK (excedente_mxn >= 0),
    creado_en         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_ifpe_pagos_oro_conversion UNIQUE (conversion_oro_id),
    CONSTRAINT ux_ifpe_pagos_oro_spei UNIQUE (spei_outbound_id)
);
CREATE INDEX ix_ifpe_pagos_oro_cliente ON ifpe.pagos_oro_spei (cliente_id, creado_en DESC);

CREATE FUNCTION ifpe.fn_validar_pago_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    cv      ifpe.conversiones_oro%ROWTYPE;
    so      ifpe.spei_outbound%ROWTYPE;
    cv_xmin xid;
    so_xmin xid;
BEGIN
    NEW.creado_en := clock_timestamp();
    SELECT * INTO cv FROM ifpe.conversiones_oro WHERE id = NEW.conversion_oro_id;
    SELECT x.xmin INTO cv_xmin FROM ifpe.conversiones_oro x WHERE x.id = NEW.conversion_oro_id;
    SELECT * INTO so FROM ifpe.spei_outbound WHERE id = NEW.spei_outbound_id;
    SELECT x.xmin INTO so_xmin FROM ifpe.spei_outbound x WHERE x.id = NEW.spei_outbound_id;
    IF cv.id IS NULL OR so.id IS NULL OR cv.motivo <> 'PAGO_SPEI' OR cv.sentido <> 'ORO_A_MXN'
       OR cv.cliente_id <> NEW.cliente_id OR so.cliente_id <> NEW.cliente_id OR so.cuenta_id <> cv.cuenta_ifpe_id
       OR so.monto <> NEW.monto_pago OR cv.monto_mxn < NEW.monto_pago
       OR NEW.excedente_mxn <> cv.monto_mxn - NEW.monto_pago
       OR cv_xmin IS DISTINCT FROM so_xmin THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: el pago % no une una venta de oro y su orden SPEI de esta transacción', NEW.id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_pagos_oro_validar BEFORE INSERT ON ifpe.pagos_oro_spei
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_pago_oro();
CREATE TRIGGER trg_ifpe_pagos_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.pagos_oro_spei
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_ifpe_pagos_oro_no_truncate BEFORE TRUNCATE ON ifpe.pagos_oro_spei
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Al COMMIT: la venta para pagar tiene su pago.
CREATE FUNCTION ifpe.fn_conversion_con_pago()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM ifpe.pagos_oro_spei WHERE conversion_oro_id = NEW.id) THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la venta % para pagar no tiene su orden SPEI', NEW.id;
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_conversiones_oro_pago AFTER INSERT ON ifpe.conversiones_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.motivo = 'PAGO_SPEI')
    EXECUTE FUNCTION ifpe.fn_conversion_con_pago();

-- -----------------------------------------------------------------------------
-- 11. Comisión de custodia (almacenaje y seguro) sobre el oro en custodia
-- -----------------------------------------------------------------------------
-- Puntos base anuales, por versión inmutable. Aplica la vigente al inicio del
-- periodo (mes calendario de la Ciudad de México). Es un parámetro comercial.
CREATE TABLE ifpe.tarifas_custodia (
    id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    concepto      TEXT        NOT NULL DEFAULT 'ALMACENAJE_Y_SEGURO_ORO' CHECK (concepto = 'ALMACENAJE_Y_SEGURO_ORO'),
    tasa_anual_pb INTEGER     NOT NULL CHECK (tasa_anual_pb BETWEEN 0 AND 500),
    vigente_desde DATE        NOT NULL CHECK (extract(day FROM vigente_desde) = 1),
    creado_en     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_tarifas_custodia_vigencia UNIQUE (concepto, vigente_desde)
);
CREATE TRIGGER trg_tarifas_custodia_inmutable BEFORE UPDATE OR DELETE ON ifpe.tarifas_custodia
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_tarifas_custodia_no_truncate BEFORE TRUNCATE ON ifpe.tarifas_custodia
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- 40 pb = 0.40 % anual sobre el oro en custodia.
INSERT INTO ifpe.tarifas_custodia (tasa_anual_pb, vigente_desde) VALUES (40, DATE '2026-01-01');

COMMENT ON TABLE ifpe.tarifas_custodia IS
    'Comisión de custodia del oro (0036): puntos base anuales sobre el saldo de cierre de cada día, Actual/365. '
    'Parámetro comercial (no regulatorio); una versión nueva por cambio, vigente desde el primer día de un mes.';

-- El día de la Ciudad de México (UTC−6 fijo, como el backend) de un instante,
-- y el fin de un día de la Ciudad de México, en UTC.
CREATE FUNCTION ifpe.dia_cdmx(p_instante TIMESTAMPTZ)
RETURNS DATE
LANGUAGE sql IMMUTABLE
AS $$ SELECT ((p_instante AT TIME ZONE 'UTC') - interval '6 hours')::date $$;

CREATE FUNCTION ifpe.fin_dia_cdmx(p_dia DATE)
RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE
AS $$ SELECT ((p_dia + 1)::timestamp + interval '6 hours') AT TIME ZONE 'UTC' $$;

-- La comisión de un mes de una cuenta, del ledger: Σ saldo de cierre de cada
-- día × tasa / 10 000 / 365, hacia abajo al µg. Σ saldos de cierre =
-- Σ movimientos × días del mes en que ya estaban (todos si son anteriores al
-- mes; del día del movimiento al último, si son del mes): una pasada.
CREATE FUNCTION ifpe.comision_custodia_oro(p_cuenta UUID, p_periodo DATE)
RETURNS TABLE (dias INTEGER, tarifa_id UUID, tasa_anual_pb INTEGER, saldo_promedio_mg NUMERIC, comision_mg NUMERIC)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_fin  DATE;
    v_tar  ifpe.tarifas_custodia%ROWTYPE;
    v_suma NUMERIC;
BEGIN
    IF p_periodo IS NULL OR extract(day FROM p_periodo) <> 1 THEN
        RAISE EXCEPTION 'SC_CUSTODIA_INVALIDA: el periodo es el primer día de un mes (%)', p_periodo;
    END IF;
    v_fin := (p_periodo + interval '1 month')::date;
    SELECT * INTO v_tar FROM ifpe.tarifas_custodia
     WHERE concepto = 'ALMACENAJE_Y_SEGURO_ORO' AND vigente_desde <= p_periodo
     ORDER BY vigente_desde DESC LIMIT 1;
    SELECT coalesce(sum(CASE WHEN t.cuenta_destino_id = p_cuenta THEN t.monto_mg ELSE -t.monto_mg END
                        * (v_fin - greatest(p_periodo, ifpe.dia_cdmx(t.creado_en)))), 0)
      INTO v_suma
      FROM ifpe.transacciones_oro t
     WHERE (t.cuenta_origen_id = p_cuenta OR t.cuenta_destino_id = p_cuenta)
       AND t.creado_en < ifpe.fin_dia_cdmx(v_fin - 1);
    RETURN QUERY SELECT (v_fin - p_periodo)::integer, v_tar.id, coalesce(v_tar.tasa_anual_pb, 0),
                        round(v_suma / (v_fin - p_periodo), 8),
                        round(div(v_suma * coalesce(v_tar.tasa_anual_pb, 0) * 1000, 3650000) / 1000, 3);
END
$$;

CREATE TABLE ifpe.cobros_custodia_oro (
    id                UUID          PRIMARY KEY,
    cliente_id        UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    cuenta_oro_id     UUID          NOT NULL REFERENCES ifpe.cuentas_oro(id) ON DELETE RESTRICT,
    periodo           DATE          NOT NULL CHECK (extract(day FROM periodo) = 1),
    dias              INTEGER       NOT NULL CHECK (dias BETWEEN 28 AND 31),
    tarifa_id         UUID          REFERENCES ifpe.tarifas_custodia(id) ON DELETE RESTRICT,
    tasa_anual_pb     INTEGER       NOT NULL CHECK (tasa_anual_pb BETWEEN 0 AND 500),
    saldo_promedio_mg NUMERIC(24,8) NOT NULL CHECK (saldo_promedio_mg >= 0),
    comision_mg       NUMERIC(18,8) NOT NULL CHECK (comision_mg >= 0 AND comision_mg = trunc(comision_mg, 3)),
    -- Lo cobrado: la comisión, o el saldo si ya no alcanza; el resto se condona.
    cobrado_mg        NUMERIC(18,8) NOT NULL CHECK (cobrado_mg >= 0 AND cobrado_mg = trunc(cobrado_mg, 3)),
    condonado_mg      NUMERIC(18,8) NOT NULL,
    -- El precio medio con que se valúa lo cobrado (lotes fiscales).
    precio_referencia NUMERIC(18,8) CHECK (precio_referencia > 0),
    valor_mxn         NUMERIC(18,8) CHECK (valor_mxn >= 0),
    tx_oro_id         UUID          REFERENCES ifpe.transacciones_oro(id) ON DELETE RESTRICT,
    creado_en         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_cobros_custodia_periodo UNIQUE (cuenta_oro_id, periodo),
    CONSTRAINT ux_cobros_custodia_tx UNIQUE (tx_oro_id),
    CONSTRAINT ck_cobros_custodia_montos CHECK (cobrado_mg <= comision_mg AND condonado_mg = comision_mg - cobrado_mg),
    CONSTRAINT ck_cobros_custodia_tx CHECK ((cobrado_mg > 0) = (tx_oro_id IS NOT NULL)),
    CONSTRAINT ck_cobros_custodia_valor CHECK (
        ((cobrado_mg > 0) = (precio_referencia IS NOT NULL)) AND ((precio_referencia IS NULL) = (valor_mxn IS NULL))
        AND (valor_mxn IS NULL OR valor_mxn = trunc(cobrado_mg * precio_referencia / 1000, 2)))
);
CREATE INDEX ix_cobros_custodia_cliente ON ifpe.cobros_custodia_oro (cliente_id, periodo DESC);

-- El cobro, contra el ledger: el periodo cerrado, la comisión recalculada y su movimiento.
CREATE FUNCTION ifpe.fn_validar_cobro_custodia()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c RECORD;
    u ifpe.transacciones_oro%ROWTYPE;
BEGIN
    NEW.creado_en := clock_timestamp();
    IF NOT EXISTS (SELECT 1 FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_oro_id AND cliente_id = NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_ORO_INCOHERENTE: la cuenta % no es la cuenta en oro del cliente %',
            NEW.cuenta_oro_id, NEW.cliente_id;
    END IF;
    IF ifpe.fin_dia_cdmx(((NEW.periodo + interval '1 month')::date - 1)) > NEW.creado_en THEN
        RAISE EXCEPTION 'SC_CUSTODIA_INVALIDA: el periodo % no ha cerrado', NEW.periodo USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO c FROM ifpe.comision_custodia_oro(NEW.cuenta_oro_id, NEW.periodo);
    IF (NEW.dias, NEW.tarifa_id, NEW.tasa_anual_pb, NEW.saldo_promedio_mg, NEW.comision_mg)
       IS DISTINCT FROM (c.dias, c.tarifa_id, c.tasa_anual_pb, c.saldo_promedio_mg, c.comision_mg) THEN
        RAISE EXCEPTION 'SC_CUSTODIA_INVALIDA: el cobro % no es la comisión que el ledger justifica (% mg)',
            NEW.id, c.comision_mg USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.tx_oro_id IS NOT NULL THEN
        IF NEW.precio_referencia <> (ifpe.precio_oro_vigente()).precio_gramo THEN
            RAISE EXCEPTION 'SC_ORO_PRECIO_CAMBIO: el precio del oro cambió durante el cobro'
                USING ERRCODE = 'serialization_failure';
        END IF;
        SELECT * INTO u FROM ifpe.transacciones_oro WHERE id = NEW.tx_oro_id;
        IF u.id IS NULL OR u.tipo <> 'COMISION_CUSTODIA_AUC' OR u.referencia_id IS DISTINCT FROM NEW.id
           OR u.cuenta_origen_id <> NEW.cuenta_oro_id OR u.monto_mg <> NEW.cobrado_mg THEN
            RAISE EXCEPTION 'SC_ORO_INCOHERENTE: el movimiento % no es el del cobro %', NEW.tx_oro_id, NEW.id;
        END IF;
        -- El cargo es posterior al mes que cobra (no cuenta en su propio saldo).
        IF u.creado_en < ifpe.fin_dia_cdmx(((NEW.periodo + interval '1 month')::date - 1)) THEN
            RAISE EXCEPTION 'SC_CUSTODIA_INVALIDA: el periodo % no ha cerrado', NEW.periodo USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_cobros_custodia_validar BEFORE INSERT ON ifpe.cobros_custodia_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_cobro_custodia();
CREATE TRIGGER trg_cobros_custodia_inmutable BEFORE UPDATE OR DELETE ON ifpe.cobros_custodia_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cobros_custodia_no_truncate BEFORE TRUNCATE ON ifpe.cobros_custodia_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 12. Lotes fiscales del oro (costo promedio ponderado)
-- -----------------------------------------------------------------------------
-- Cada adquisición suma su importe al costo; cada salida libera la parte
-- proporcional (todo el costo si sale todo el saldo) y, si es enajenación,
-- su ganancia o pérdida nominal = importe − costo liberado. Sin actualización
-- por inflación, tasas ni exenciones: el cálculo del impuesto es del cliente
-- y de su asesor fiscal.
CREATE TABLE kyc.lotes_fiscales_oro (
    id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id          UUID          NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    secuencia           INTEGER       NOT NULL CHECK (secuencia > 0),
    tx_oro_id           UUID          NOT NULL REFERENCES ifpe.transacciones_oro(id) ON DELETE RESTRICT,
    evento              TEXT          NOT NULL CHECK (evento IN ('ADQUISICION', 'ENAJENACION', 'SALIDA_SIN_ENAJENACION')),
    motivo              TEXT          NOT NULL CHECK (motivo IN ('COMPRA', 'VENTA', 'PAGO_SPEI', 'TRANSFERENCIA_RECIBIDA',
                                                                'TRANSFERENCIA_ENVIADA', 'COMISION_CUSTODIA',
                                                                'DEPOSITO_FISICO', 'RETIRO_FISICO')),
    cantidad_mg         NUMERIC(18,8) NOT NULL CHECK (cantidad_mg > 0),
    -- El costo de una adquisición o la contraprestación de una enajenación, en pesos.
    importe_mxn         NUMERIC(18,8) CHECK (importe_mxn >= 0),
    -- PRECIO_PACTADO: lo que se pagó o cobró. VALOR_REFERENCIA: el precio medio (sin precio pactado).
    base_importe        TEXT          CHECK (base_importe IN ('PRECIO_PACTADO', 'VALOR_REFERENCIA')),
    precio_referencia   NUMERIC(18,8) CHECK (precio_referencia > 0),
    costo_liberado      NUMERIC(24,8) CHECK (costo_liberado >= 0),
    ganancia            NUMERIC(24,8),
    saldo_mg_antes      NUMERIC(18,8) NOT NULL CHECK (saldo_mg_antes >= 0),
    costo_total_antes   NUMERIC(24,8) NOT NULL CHECK (costo_total_antes >= 0),
    saldo_mg_despues    NUMERIC(18,8) NOT NULL CHECK (saldo_mg_despues >= 0),
    costo_total_despues NUMERIC(24,8) NOT NULL CHECK (costo_total_despues >= 0),
    creado_en           TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_lotes_oro_secuencia UNIQUE (cliente_id, secuencia),
    CONSTRAINT ux_lotes_oro_tx UNIQUE (tx_oro_id, cliente_id),
    CONSTRAINT ck_lotes_oro_base CHECK ((base_importe = 'VALOR_REFERENCIA') = (precio_referencia IS NOT NULL)),
    CONSTRAINT ck_lotes_oro_forma CHECK (
        (evento = 'ADQUISICION' AND importe_mxn IS NOT NULL AND base_importe IS NOT NULL
            AND costo_liberado IS NULL AND ganancia IS NULL
            AND saldo_mg_despues = saldo_mg_antes + cantidad_mg AND costo_total_despues = costo_total_antes + importe_mxn)
     OR (evento = 'ENAJENACION' AND importe_mxn IS NOT NULL AND base_importe IS NOT NULL AND costo_liberado IS NOT NULL
            AND ganancia = importe_mxn - costo_liberado
            AND saldo_mg_despues = saldo_mg_antes - cantidad_mg AND costo_total_despues = costo_total_antes - costo_liberado)
     OR (evento = 'SALIDA_SIN_ENAJENACION' AND importe_mxn IS NULL AND base_importe IS NULL
            AND costo_liberado IS NOT NULL AND ganancia IS NULL
            AND saldo_mg_despues = saldo_mg_antes - cantidad_mg AND costo_total_despues = costo_total_antes - costo_liberado)),
    -- El costo promedio: la parte proporcional, exacta a 10^-8; todo, si sale todo.
    CONSTRAINT ck_lotes_oro_costo CHECK (
        costo_liberado IS NULL
        OR costo_liberado = CASE WHEN cantidad_mg = saldo_mg_antes THEN costo_total_antes
                                 ELSE round(costo_total_antes * cantidad_mg / saldo_mg_antes, 8) END)
);
CREATE INDEX ix_lotes_oro_cliente ON kyc.lotes_fiscales_oro (cliente_id, creado_en);
CREATE TRIGGER trg_lotes_oro_inmutable BEFORE UPDATE OR DELETE ON kyc.lotes_fiscales_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_lotes_oro_no_truncate BEFORE TRUNCATE ON kyc.lotes_fiscales_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- El siguiente lote del cliente, del anterior. Solo la llaman los triggers de
-- esta migración (ningún rol tiene EXECUTE).
CREATE FUNCTION kyc.registrar_lote_oro(p_cliente UUID, p_tx UUID, p_evento TEXT, p_motivo TEXT, p_cantidad NUMERIC,
                                       p_importe NUMERIC, p_base TEXT, p_precio NUMERIC)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_sec   INTEGER;
    v_saldo NUMERIC(18, 8);
    v_costo NUMERIC(24, 8);
    v_lib   NUMERIC(24, 8);
BEGIN
    -- Un cliente a la vez (la operación ya bloqueó su cuenta; esto lo asegura).
    PERFORM 1 FROM ifpe.cuentas_oro WHERE cliente_id = p_cliente FOR UPDATE;
    SELECT secuencia, saldo_mg_despues, costo_total_despues INTO v_sec, v_saldo, v_costo
      FROM kyc.lotes_fiscales_oro WHERE cliente_id = p_cliente ORDER BY secuencia DESC LIMIT 1;
    v_sec := coalesce(v_sec, 0) + 1;
    v_saldo := coalesce(v_saldo, 0);
    v_costo := coalesce(v_costo, 0);
    IF p_evento = 'ADQUISICION' THEN
        INSERT INTO kyc.lotes_fiscales_oro (cliente_id, secuencia, tx_oro_id, evento, motivo, cantidad_mg, importe_mxn,
                                            base_importe, precio_referencia, saldo_mg_antes, costo_total_antes,
                                            saldo_mg_despues, costo_total_despues, creado_en)
        VALUES (p_cliente, v_sec, p_tx, p_evento, p_motivo, p_cantidad, p_importe, p_base, p_precio, v_saldo, v_costo,
                v_saldo + p_cantidad, v_costo + p_importe, clock_timestamp());
        RETURN;
    END IF;
    IF p_cantidad > v_saldo THEN
        RAISE EXCEPTION 'SC_LOTES_INCOHERENTES: el cliente % saca % mg con % mg en sus lotes', p_cliente, p_cantidad, v_saldo;
    END IF;
    v_lib := CASE WHEN p_cantidad = v_saldo THEN v_costo ELSE round(v_costo * p_cantidad / v_saldo, 8) END;
    INSERT INTO kyc.lotes_fiscales_oro (cliente_id, secuencia, tx_oro_id, evento, motivo, cantidad_mg, importe_mxn,
                                        base_importe, precio_referencia, costo_liberado, ganancia, saldo_mg_antes,
                                        costo_total_antes, saldo_mg_despues, costo_total_despues, creado_en)
    VALUES (p_cliente, v_sec, p_tx, p_evento, p_motivo, p_cantidad, p_importe, p_base, p_precio, v_lib,
            CASE WHEN p_evento = 'ENAJENACION' THEN p_importe - v_lib END, v_saldo, v_costo, v_saldo - p_cantidad,
            v_costo - v_lib, clock_timestamp());
END
$$;
REVOKE ALL ON FUNCTION kyc.registrar_lote_oro(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, NUMERIC) FROM PUBLIC;

-- Las compras y las ventas, de su conversión.
CREATE FUNCTION ifpe.fn_lote_de_conversion_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.sentido = 'MXN_A_ORO' THEN
        PERFORM kyc.registrar_lote_oro(NEW.cliente_id, NEW.tx_oro_id, 'ADQUISICION', 'COMPRA', NEW.monto_mg,
                                       NEW.monto_mxn, 'PRECIO_PACTADO', NULL);
    ELSE
        PERFORM kyc.registrar_lote_oro(NEW.cliente_id, NEW.tx_oro_id, 'ENAJENACION',
                                       CASE NEW.motivo WHEN 'PAGO_SPEI' THEN 'PAGO_SPEI' ELSE 'VENTA' END,
                                       NEW.monto_mg, NEW.monto_mxn, 'PRECIO_PACTADO', NULL);
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_conversiones_oro_lote AFTER INSERT ON ifpe.conversiones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_lote_de_conversion_oro();

-- Las transferencias: salida de quien envía y adquisición de quien recibe, a valor de referencia.
CREATE FUNCTION ifpe.fn_lote_de_transferencia_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM kyc.registrar_lote_oro(NEW.cliente_origen_id, NEW.tx_oro_id, 'ENAJENACION', 'TRANSFERENCIA_ENVIADA',
                                   NEW.monto_mg, NEW.valor_mxn, 'VALOR_REFERENCIA', NEW.precio_referencia);
    PERFORM kyc.registrar_lote_oro(NEW.cliente_destino_id, NEW.tx_oro_id, 'ADQUISICION', 'TRANSFERENCIA_RECIBIDA',
                                   NEW.monto_mg, NEW.valor_mxn, 'VALOR_REFERENCIA', NEW.precio_referencia);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_transferencias_oro_lote AFTER INSERT ON ifpe.transferencias_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_lote_de_transferencia_oro();

-- La comisión cobrada en oro: salida a valor de referencia.
CREATE FUNCTION ifpe.fn_lote_de_cobro_custodia()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM kyc.registrar_lote_oro(NEW.cliente_id, NEW.tx_oro_id, 'ENAJENACION', 'COMISION_CUSTODIA', NEW.cobrado_mg,
                                   NEW.valor_mxn, 'VALOR_REFERENCIA', NEW.precio_referencia);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_cobros_custodia_lote AFTER INSERT ON ifpe.cobros_custodia_oro
    FOR EACH ROW WHEN (NEW.tx_oro_id IS NOT NULL) EXECUTE FUNCTION ifpe.fn_lote_de_cobro_custodia();

-- Los físicos (del dueño del esquema): el depósito, a valor de referencia; el retiro, sin enajenación.
CREATE FUNCTION ifpe.fn_lote_de_movimiento_fisico()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
    v_precio  NUMERIC(18, 8);
BEGIN
    IF NEW.tipo = 'DEPOSITO_ORO' THEN
        v_cliente := (SELECT cliente_id FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_destino_id);
        v_precio := (ifpe.precio_oro_vigente()).precio_gramo;
        PERFORM kyc.registrar_lote_oro(v_cliente, NEW.id, 'ADQUISICION', 'DEPOSITO_FISICO', NEW.monto_mg,
                                       trunc(NEW.monto_mg * v_precio / 1000, 2), 'VALOR_REFERENCIA', v_precio);
    ELSE
        v_cliente := (SELECT cliente_id FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_origen_id);
        PERFORM kyc.registrar_lote_oro(v_cliente, NEW.id, 'SALIDA_SIN_ENAJENACION', 'RETIRO_FISICO', NEW.monto_mg,
                                       NULL, NULL, NULL);
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_tx_oro_lote_fisico AFTER INSERT ON ifpe.transacciones_oro
    FOR EACH ROW WHEN (NEW.tipo IN ('DEPOSITO_ORO', 'RETIRO_ORO')) EXECUTE FUNCTION ifpe.fn_lote_de_movimiento_fisico();

-- Al COMMIT, los lotes del cliente cuadran con su cuenta en oro.
CREATE FUNCTION kyc.fn_lotes_cuadran()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_lotes  NUMERIC;
    v_cuenta NUMERIC;
BEGIN
    SELECT saldo_mg_despues INTO v_lotes FROM kyc.lotes_fiscales_oro
     WHERE cliente_id = NEW.cliente_id ORDER BY secuencia DESC LIMIT 1;
    SELECT saldo_mg INTO v_cuenta FROM ifpe.cuentas_oro WHERE cliente_id = NEW.cliente_id;
    IF v_lotes IS DISTINCT FROM v_cuenta THEN
        RAISE EXCEPTION 'SC_LOTES_INCOHERENTES: los lotes fiscales del cliente % suman % mg y su cuenta tiene % mg',
            NEW.cliente_id, v_lotes, v_cuenta USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_lotes_oro_cuadran AFTER INSERT ON kyc.lotes_fiscales_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kyc.fn_lotes_cuadran();

-- -----------------------------------------------------------------------------
-- 13. Cada movimiento con su explicación, en la misma transacción
-- -----------------------------------------------------------------------------
-- Al COMMIT: la conversión (COMPRA_ORO / VENTA_ORO, en los dos ledgers), la
-- transferencia o el cobro de cada movimiento del oro, escritos en la misma
-- transacción, y sus lotes fiscales (dos en una transferencia).
CREATE FUNCTION ifpe.fn_movimiento_oro_explicado()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    m_xmin  xid;
    e_xmin  xid;
    ligada  BOOLEAN;
    v_lotes INTEGER;
BEGIN
    IF TG_TABLE_NAME = 'transacciones' THEN
        SELECT x.xmin INTO m_xmin FROM ifpe.transacciones x WHERE x.id = NEW.id;
        SELECT x.xmin, x.tx_ifpe_id = NEW.id INTO e_xmin, ligada
          FROM ifpe.conversiones_oro x WHERE x.id = NEW.ref_movimiento_espejo;
        IF NOT coalesce(ligada AND e_xmin = m_xmin, FALSE) THEN
            RAISE EXCEPTION 'SC_ORO_SIN_EXPLICACION: el movimiento % no tiene su conversión en esta transacción', NEW.id;
        END IF;
        RETURN NULL;
    END IF;
    SELECT x.xmin INTO m_xmin FROM ifpe.transacciones_oro x WHERE x.id = NEW.id;
    CASE NEW.tipo
        WHEN 'COMPRA_ORO', 'VENTA_ORO' THEN
            SELECT x.xmin, x.tx_oro_id = NEW.id INTO e_xmin, ligada FROM ifpe.conversiones_oro x WHERE x.id = NEW.referencia_id;
        WHEN 'TRANSFERENCIA_ORO' THEN
            SELECT x.xmin, x.tx_oro_id = NEW.id INTO e_xmin, ligada FROM ifpe.transferencias_oro x WHERE x.id = NEW.referencia_id;
        WHEN 'COMISION_CUSTODIA_AUC' THEN
            SELECT x.xmin, x.tx_oro_id = NEW.id INTO e_xmin, ligada FROM ifpe.cobros_custodia_oro x WHERE x.id = NEW.referencia_id;
        ELSE
            e_xmin := m_xmin;
            ligada := TRUE;
    END CASE;
    IF NOT coalesce(ligada AND e_xmin = m_xmin, FALSE) THEN
        RAISE EXCEPTION 'SC_ORO_SIN_EXPLICACION: el movimiento % (%) no tiene su registro en esta transacción',
            NEW.id, NEW.tipo;
    END IF;
    SELECT count(*) INTO v_lotes FROM kyc.lotes_fiscales_oro WHERE tx_oro_id = NEW.id;
    IF v_lotes <> (CASE NEW.tipo WHEN 'TRANSFERENCIA_ORO' THEN 2 ELSE 1 END) THEN
        RAISE EXCEPTION 'SC_LOTES_INCOHERENTES: el movimiento % (%) tiene % lotes fiscales', NEW.id, NEW.tipo, v_lotes;
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_oro_explicado AFTER INSERT ON ifpe.transacciones_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_movimiento_oro_explicado();

-- -----------------------------------------------------------------------------
-- 14. Movimientos COMPRA_ORO y VENTA_ORO del ledger MXN
-- -----------------------------------------------------------------------------
-- NOT VALID, como en 0013, 0015 y 0030: las restricciones nuevas admiten todo lo anterior.
ALTER TABLE ifpe.transacciones DROP CONSTRAINT transacciones_tipo_check;
ALTER TABLE ifpe.transacciones ADD CONSTRAINT transacciones_tipo_check CHECK (tipo IN (
    'DEPOSITO', 'RETIRO', 'TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'RETORNO_DE_SOFOM', 'RETENCION', 'LIBERACION_RETENCION',
    'COMPRA_MERCADO', 'VENTA_MERCADO', 'COMPROMISO_ORDEN', 'LIBERACION_ORDEN', 'COMPRA_DIVISAS', 'VENTA_DIVISAS',
    'COMPRA_ORO',  -- sale de la bóveda y de la reserva en pesos: el cliente compra oro
    'VENTA_ORO'    -- entra a ambas: el cliente vende oro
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
    (tipo = 'COMPRA_DIVISAS'   AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo = 'VENTA_DIVISAS'    AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    -- 0036: su conversión va en ref_movimiento_espejo.
    (tipo = 'COMPRA_ORO'       AND cuenta_origen_id IS NOT NULL AND cuenta_destino_id IS NULL     AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)                                                         OR
    (tipo = 'VENTA_ORO'        AND cuenta_origen_id IS NULL     AND cuenta_destino_id IS NOT NULL AND reserva_id IS NOT NULL
                               AND ref_movimiento_espejo IS NOT NULL)
) NOT VALID;

-- Solo sc_oro escribe los movimientos de una conversión de oro, y sc_oro no escribe otros.
CREATE POLICY tx_oro_exclusivo ON ifpe.transacciones AS RESTRICTIVE FOR INSERT
    WITH CHECK (tipo NOT IN ('COMPRA_ORO', 'VENTA_ORO') OR pg_has_role(current_user, 'sc_oro', 'MEMBER'));
CREATE POLICY tx_oro_solo_sus_movimientos ON ifpe.transacciones AS RESTRICTIVE FOR INSERT TO sc_oro
    WITH CHECK (tipo IN ('COMPRA_ORO', 'VENTA_ORO'));

-- Al COMMIT, el movimiento en pesos tiene su conversión (y ella, su movimiento del oro).
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_oro_conversion AFTER INSERT ON ifpe.transacciones
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.tipo IN ('COMPRA_ORO', 'VENTA_ORO'))
    EXECUTE FUNCTION ifpe.fn_movimiento_oro_explicado();

-- La cobertura PLD al COMMIT incluye la compra de oro (aml.fn_cobertura_ifpe, abajo).
DROP TRIGGER trg_ifpe_tx_zz_aml_cobertura ON ifpe.transacciones;
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_zz_aml_cobertura AFTER INSERT ON ifpe.transacciones
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN ((NEW.tipo = 'DEPOSITO' AND NEW.clave_idempotencia LIKE 'spei:%')
          OR NEW.tipo IN ('TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS', 'COMPRA_ORO')
          OR (NEW.tipo = 'RETIRO' AND NEW.clave_idempotencia NOT LIKE 'spei-correccion:%'))
    EXECUTE FUNCTION aml.fn_cobertura_ifpe();

-- La velocidad de compras de oro de un cliente, como la de dólares.
CREATE INDEX ix_ifpe_tx_aml_oro ON ifpe.transacciones (cuenta_origen_id, creado_en)
    INCLUDE (monto, tipo, clave_idempotencia) WHERE tipo = 'COMPRA_ORO';

-- -----------------------------------------------------------------------------
-- 15. PLD: la compra de oro (IFPE) y la entidad ORO (transferencias de oro)
-- -----------------------------------------------------------------------------
-- La compra de oro es una SALIDA de la bóveda MXN (canal COMPRA_ORO, como
-- COMPRA_DIVISAS). Una transferencia de oro se evalúa en sus dos partes con la
-- entidad ORO (ORO_ENVIADO / ORO_RECIBIDO), valuada en pesos al precio medio:
-- entra a las bandas de estructuración, al paso rápido y al flujo circular
-- (R25) como una transferencia en pesos. Un oro recibido no se retiene (la
-- retención es de la bóveda MXN): un puntaje crítico congela al cliente, y un
-- cliente congelado no carga oro.
ALTER TABLE aml.evaluaciones DROP CONSTRAINT evaluaciones_entidad_check;
ALTER TABLE aml.evaluaciones ADD CONSTRAINT evaluaciones_entidad_check
    CHECK (entidad IN ('IFPE', 'SOFOM', 'ORO')) NOT VALID;
ALTER TABLE aml.alertas DROP CONSTRAINT alertas_entidad_check;
ALTER TABLE aml.alertas ADD CONSTRAINT alertas_entidad_check CHECK (entidad IN ('IFPE', 'SOFOM', 'ORO')) NOT VALID;
ALTER TABLE aml.operaciones_relevantes DROP CONSTRAINT operaciones_relevantes_entidad_check;
ALTER TABLE aml.operaciones_relevantes ADD CONSTRAINT operaciones_relevantes_entidad_check
    CHECK (entidad IN ('IFPE', 'SOFOM', 'ORO')) NOT VALID;

ALTER TABLE aml.evaluaciones DROP CONSTRAINT evaluaciones_canal_check;
ALTER TABLE aml.evaluaciones ADD CONSTRAINT evaluaciones_canal_check CHECK (canal IN (
    'SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO', 'TRANSFERENCIA_RECIBIDA', 'TRANSFERENCIA_ENVIADA', 'SPEI_ENVIADO',
    'INVERSION_MUTUO', 'COMPRA_MERCADO', 'DESEMBOLSO_CREDITO', 'COBRO_CREDITO', 'COMPRA_DIVISAS',
    'COMPRA_ORO', 'ORO_ENVIADO', 'ORO_RECIBIDO'  -- 0036
)) NOT VALID;

-- El monitoreo por lotes recorre también el ledger del oro.
ALTER TABLE aml.monitoreo_estado
    ADD COLUMN ultima_secuencia_oro BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN rango_hasta_oro      BIGINT;


-- Las redefiniciones de 0036 (cada una, la vigente con su cambio marcado "-- 0036").

-- Las sombras: VENTA_ORO entra a la bóveda y a la reserva; COMPRA_ORO sale de ambas.
CREATE OR REPLACE FUNCTION ifpe.fn_aplicar_tx_a_sombras()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    CASE NEW.tipo
        WHEN 'DEPOSITO', 'RETORNO_DE_SOFOM', 'VENTA_MERCADO', 'VENTA_DIVISAS', 'VENTA_ORO' THEN  -- 0030, 0036
            PERFORM nucleo.mover_sombra('ifpe.cuentas', NEW.cuenta_destino_id, NEW.monto, 0);
            PERFORM nucleo.mover_sombra('ifpe.reserva', NEW.reserva_id, NEW.monto);
        WHEN 'RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS', 'COMPRA_ORO' THEN  -- 0030, 0036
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
$$;

-- Comprar y vender oro es operar: KYC verificado, como las divisas.
CREATE OR REPLACE FUNCTION ifpe.kyc_permite_movimiento(p_tipo text, p_origen uuid, p_destino uuid, p_clave text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
        -- 0036: compra y venta de oro, solo quien puede operar.
        WHEN 'COMPRA_ORO'       THEN ifpe.cuenta_puede_operar(p_origen)
        WHEN 'VENTA_ORO'        THEN ifpe.cuenta_puede_operar(p_destino)
        -- Una compra pendiente (0015).
        WHEN 'COMPROMISO_ORDEN' THEN ifpe.cuenta_puede_operar(p_origen)
        -- RETORNO_DE_SOFOM, RETENCION, LIBERACION_RETENCION y LIBERACION_ORDEN.
        ELSE TRUE
    END
$$;

-- La guardia de débitos incluye la compra de oro.
CREATE OR REPLACE FUNCTION aml.fn_guardia_tx_ifpe()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_estado  TEXT;
    v_cliente UUID;
BEGIN
    IF NEW.tipo NOT IN ('RETIRO', 'TRANSFERENCIA', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS',
                        'COMPRA_ORO') THEN  -- 0030, 0036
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
$$;

-- La cobertura PLD al COMMIT incluye la compra de oro.
CREATE OR REPLACE FUNCTION aml.fn_cobertura_ifpe()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
        -- 0036: la compra de oro sale de la bóveda MXN.
        WHEN 'COMPRA_ORO' THEN
            PERFORM aml.fn_cubrir('IFPE', NEW.id, v_xmin, 'SALIDA', v_origen, NEW.monto, 'COMPRA_ORO',
                                  ARRAY['COMPRA_ORO'], NEW.clave_idempotencia);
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
$$;

-- Las bandas de estructuración incluyen el oro recibido y el enviado.
CREATE OR REPLACE FUNCTION aml.canal_en_banda(p_sentido text, p_canal text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE p_sentido
        WHEN 'ENTRADA' THEN p_canal IN ('SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO', 'TRANSFERENCIA_RECIBIDA', 'COBRO_CREDITO',
                                        'ORO_RECIBIDO')  -- 0036
        WHEN 'SALIDA'  THEN p_canal IN ('SPEI_ENVIADO', 'TRANSFERENCIA_ENVIADA', 'ORO_ENVIADO')  -- 0036
        ELSE FALSE
    END
$$;

-- Salidas hacia un tercero (paso rápido): también el oro enviado.
CREATE OR REPLACE FUNCTION aml.canal_de_salida(p_canal text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_canal IN ('SPEI_ENVIADO', 'TRANSFERENCIA_ENVIADA', 'ORO_ENVIADO')  -- 0036
$$;

-- Lo que abona la bóveda (paso rápido): también el oro recibido.
CREATE OR REPLACE FUNCTION aml.canal_abona_boveda(p_canal text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
SELECT p_canal IN ('SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO', 'TRANSFERENCIA_RECIBIDA',
                     'ORO_RECIBIDO')  -- 0036
$$;

-- La contraparte de una transferencia de oro es el otro cliente.
CREATE OR REPLACE FUNCTION aml.clave_contraparte(p_canal text, p_contraparte jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN p_canal IN ('SPEI_WEBHOOK', 'SPEI_OPERADOR', 'SPEI_DEMO') THEN
            CASE WHEN nullif(btrim(p_contraparte ->> 'cuenta'), '') IS NOT NULL THEN 'cuenta:' || btrim(p_contraparte ->> 'cuenta')
                 WHEN nullif(btrim(p_contraparte ->> 'rfc_curp'), '') IS NOT NULL
                     THEN 'rfc:' || upper(btrim(p_contraparte ->> 'rfc_curp'))
                 WHEN nullif(btrim(p_contraparte ->> 'nombre'), '') IS NOT NULL
                     THEN 'nombre:' || aml.normalizar_texto(p_contraparte ->> 'nombre')
            END
        WHEN p_canal IN ('TRANSFERENCIA_ENVIADA', 'TRANSFERENCIA_RECIBIDA', 'ORO_ENVIADO', 'ORO_RECIBIDO') THEN  -- 0036
            'cliente:' || nullif(btrim(p_contraparte ->> 'cliente_id'), '')
        WHEN p_canal IN ('SPEI_ENVIADO', 'DESEMBOLSO_CREDITO') THEN 'clabe:' || nullif(btrim(p_contraparte ->> 'cuenta'), '')
    END
$$;

-- Las combinaciones válidas: la compra de oro (IFPE) y las transferencias de oro (ORO).
CREATE OR REPLACE FUNCTION aml.evaluar_operacion(p_entidad text, p_cliente uuid, p_sentido text, p_canal text, p_monto numeric, p_transaccion_id uuid, p_clave text, p_contraparte jsonb)
RETURNS TABLE(evaluacion_id uuid, decision text, puntaje numeric, nivel text, monto_retener numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
                           'COMPRA_DIVISAS', 'COMPRA_ORO'))  -- 0030, 0036
        -- 0036: las transferencias de oro entre clientes, valuadas en pesos.
        OR (p_entidad = 'ORO' AND p_sentido = 'SALIDA' AND p_canal = 'ORO_ENVIADO')
        OR (p_entidad = 'ORO' AND p_sentido = 'ENTRADA' AND p_canal = 'ORO_RECIBIDO')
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
$$;

-- La ventana del cliente: la compra de oro y sus transferencias de oro.
CREATE OR REPLACE FUNCTION aml.movimientos_cliente(p_cliente uuid, p_desde timestamp with time zone, p_hasta timestamp with time zone, p_excluir uuid)
RETURNS TABLE(entidad text, transaccion_id uuid, sentido text, canal text, monto numeric, contraparte text, creado_en timestamp with time zone)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
    -- 0036: compra de oro. La venta, como la de dólares, no cuenta.
    SELECT 'IFPE', t.id, 'SALIDA', 'COMPRA_ORO', t.monto::numeric, NULL::text, t.creado_en
      FROM cuenta
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = cuenta.id
     WHERE t.tipo = 'COMPRA_ORO'
       AND t.creado_en > p_desde AND t.creado_en <= p_hasta AND t.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- 0036: oro enviado a otro cliente, valuado al precio medio del momento.
    SELECT 'ORO', x.id, 'SALIDA', 'ORO_ENVIADO', x.valor_mxn::numeric, 'cliente:' || x.cliente_destino_id::text,
           x.creado_en
      FROM ifpe.transferencias_oro x
     WHERE x.cliente_origen_id = p_cliente
       AND x.creado_en > p_desde AND x.creado_en <= p_hasta AND x.id IS DISTINCT FROM p_excluir
    UNION ALL
    -- 0036: oro recibido de otro cliente.
    SELECT 'ORO', x.id, 'ENTRADA', 'ORO_RECIBIDO', x.valor_mxn::numeric, 'cliente:' || x.cliente_origen_id::text,
           x.creado_en
      FROM ifpe.transferencias_oro x
     WHERE x.cliente_destino_id = p_cliente
       AND x.creado_en > p_desde AND x.creado_en <= p_hasta AND x.id IS DISTINCT FROM p_excluir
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
$$;

-- Una evaluación en línea, ligada a su movimiento: la compra de oro y la transferencia de oro.
CREATE OR REPLACE FUNCTION aml.fn_evaluacion_ligada()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    e_xmin    xid;
    t_xmin    xid;
    t         ifpe.transacciones;
    st        sofom.transacciones;
    ot        ifpe.transferencias_oro;  -- 0036
    v_cliente UUID;
    v_monto   NUMERIC;
    v_clave   TEXT;
    v_canal   TEXT;
BEGIN
    SELECT x.xmin INTO e_xmin FROM aml.evaluaciones x WHERE x.id = NEW.id;
    IF NEW.entidad = 'IFPE' THEN
        SELECT * INTO t FROM ifpe.transacciones WHERE id = NEW.transaccion_id;
        SELECT x.xmin INTO t_xmin FROM ifpe.transacciones x WHERE x.id = NEW.transaccion_id;
    ELSIF NEW.entidad = 'ORO' THEN  -- 0036: la transferencia de oro
        SELECT * INTO ot FROM ifpe.transferencias_oro WHERE id = NEW.transaccion_id;
        SELECT x.xmin INTO t_xmin FROM ifpe.transferencias_oro x WHERE x.id = NEW.transaccion_id;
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
        -- 0036: la compra de oro.
        ELSIF t.tipo = 'COMPRA_ORO' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'COMPRA_ORO';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'TRANSFERENCIA' AND NEW.sentido = 'SALIDA' THEN
            v_canal := 'TRANSFERENCIA_ENVIADA';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_origen_id);
        ELSIF t.tipo = 'TRANSFERENCIA' AND NEW.sentido = 'ENTRADA' THEN
            v_canal := 'TRANSFERENCIA_RECIBIDA';
            v_cliente := (SELECT cliente_id FROM ifpe.cuentas WHERE id = t.cuenta_destino_id);
        END IF;
    ELSIF NEW.entidad = 'ORO' THEN
        v_monto := ot.valor_mxn;
        v_clave := ot.clave_idempotencia;
        IF NEW.sentido = 'SALIDA' THEN
            v_canal := 'ORO_ENVIADO';
            v_cliente := ot.cliente_origen_id;
        ELSE
            v_canal := 'ORO_RECIBIDO';
            v_cliente := ot.cliente_destino_id;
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
$$;

-- La reevaluación de una transferencia de oro lee su fecha.
CREATE OR REPLACE FUNCTION aml.reevaluar(p_evaluacion uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    par       aml.parametros;
    e         aml.evaluaciones;
    v_creado  TIMESTAMPTZ;
    v_contra  TEXT;
    v         JSONB;
    v_eval    UUID;
    v_alerta  UUID;
    v_puntaje NUMERIC;
BEGIN
    PERFORM aml.fijar_actor(NULL);
    SELECT * INTO e FROM aml.evaluaciones WHERE id = p_evaluacion;
    IF e.id IS NULL OR e.resultado <> 'PENDIENTE_REEVALUACION' THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: la evaluación % no espera reevaluación', p_evaluacion;
    END IF;
    PERFORM aml.bloquear_cliente(e.cliente_id);
    par := aml.parametros_vigentes();
    IF e.entidad = 'IFPE' THEN
        SELECT creado_en INTO v_creado FROM ifpe.transacciones WHERE id = e.transaccion_id;
    ELSIF e.entidad = 'ORO' THEN  -- 0036
        SELECT creado_en INTO v_creado FROM ifpe.transferencias_oro WHERE id = e.transaccion_id;
    ELSE
        SELECT creado_en INTO v_creado FROM sofom.transacciones WHERE id = e.transaccion_id;
    END IF;
    IF v_creado IS NULL THEN
        RAISE EXCEPTION 'SC_AML_EVALUACION_HUERFANA: la evaluación % no tiene su movimiento %', e.id, e.transaccion_id;
    END IF;
    -- La contraparte como la ve el ledger (una marca DIFERIDA no trae hechos).
    SELECT m.contraparte INTO v_contra
      FROM aml.movimientos_cliente(e.cliente_id, v_creado - interval '1 second', v_creado, NULL) m
     WHERE m.transaccion_id = e.transaccion_id AND m.sentido = e.sentido
     LIMIT 1;
    v := aml.calcular(e.cliente_id, e.entidad, e.sentido, e.canal, e.monto, e.transaccion_id, v_creado,
                      coalesce(v_contra, aml.clave_contraparte(e.canal, e.contraparte)));
    v_puntaje := (v ->> 'puntaje')::numeric;
    INSERT INTO aml.evaluaciones (cliente_id, entidad, sentido, canal, monto, transaccion_id, clave_operacion, contraparte,
                                  puntaje, nivel, resultado, origen, evaluacion_origen_id, factores, reglas_aplicadas,
                                  parametros_id)
    VALUES (e.cliente_id, e.entidad, e.sentido, e.canal, e.monto, e.transaccion_id, e.clave_operacion, e.contraparte,
            v_puntaje, (v ->> 'nivel')::aml.nivel_riesgo, 'REEVALUADA', 'REEVALUACION', e.id, v,
            ARRAY(SELECT jsonb_array_elements_text(v -> 'reglas_aplicadas')::uuid), par.id)
    RETURNING id INTO v_eval;
    IF jsonb_array_length(v -> 'primarias') > 0 THEN
        v_alerta := aml.registrar_alerta(e.cliente_id, e.entidad, e.sentido, e.transaccion_id, v_eval,
            (v ->> 'dominante_regla_id')::uuid, 'DIFERIDA', 'REGISTRADA', v_puntaje, e.monto,
            jsonb_build_object(
                'operacion', jsonb_build_object('entidad', e.entidad, 'sentido', e.sentido, 'canal', e.canal,
                                                'monto', e.monto::text, 'transaccion_id', e.transaccion_id,
                                                'contraparte', e.contraparte),
                'evaluacion', v,
                'transacciones', CASE WHEN jsonb_array_length(v -> 'transacciones_patron') > 0
                                      THEN (v -> 'transacciones_patron') || to_jsonb(e.transaccion_id::text)
                                      ELSE jsonb_build_array(e.transaccion_id::text) END),
            FALSE, NULL, TRUE);
        IF (v ->> 'congelar')::boolean AND NOT par.modo_observacion AND NOT aml.cliente_congelado(e.cliente_id) THEN
            PERFORM aml.congelar(e.cliente_id, 'LOTE', v_alerta, v_eval, v_puntaje,
                format('Congelamiento por reevaluación: %s, puntaje %s', v ->> 'dominante', v_puntaje), NULL);
        END IF;
    END IF;
    RETURN TRUE;
END
$$;

-- Un turno nuevo olvida también el rango del ledger del oro.
CREATE OR REPLACE FUNCTION aml.monitoreo_tomar_turno(p_segundos integer)
RETURNS TABLE(turno uuid, ultima_secuencia_ifpe bigint, ultima_secuencia_sofom bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_segundos IS NULL OR p_segundos NOT BETWEEN 1 AND 600 THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: el turno dura entre 1 y 600 segundos';
    END IF;
    RETURN QUERY
    WITH u AS (
        UPDATE aml.monitoreo_estado m
           SET en_curso_hasta = clock_timestamp() + p_segundos * interval '1 second', turno = gen_random_uuid(),
               rango_hasta_ifpe = NULL, rango_hasta_sofom = NULL, rango_hasta_oro = NULL  -- 0036
         WHERE m.id AND m.en_curso_hasta < clock_timestamp()
        RETURNING m.turno AS t, m.ultima_secuencia_ifpe AS i, m.ultima_secuencia_sofom AS s)
    SELECT u.t, u.i, u.s FROM u;
END
$$;

-- El rango del ciclo incluye el ledger del oro (misma firma: el backend no cambia).
CREATE OR REPLACE FUNCTION aml.monitoreo_rango(p_turno uuid, p_lote integer)
RETURNS TABLE(hasta_ifpe bigint, hasta_sofom bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    est       aml.monitoreo_estado := aml.monitoreo_exigir_turno(p_turno);
    v_lote    INTEGER := LEAST(GREATEST(coalesce(p_lote, 1), 1), 100000);
    v_i       BIGINT;
    v_s       BIGINT;
    v_o       BIGINT;  -- 0036
    v_antiguo TIMESTAMPTZ;
BEGIN
    v_i := GREATEST(est.ultima_secuencia_ifpe,
                    LEAST(coalesce((SELECT max(secuencia) FROM ifpe.transacciones), est.ultima_secuencia_ifpe),
                          est.ultima_secuencia_ifpe + v_lote));
    v_s := GREATEST(est.ultima_secuencia_sofom,
                    LEAST(coalesce((SELECT max(secuencia) FROM sofom.transacciones), est.ultima_secuencia_sofom),
                          est.ultima_secuencia_sofom + v_lote));
    -- 0036: el ledger del oro (sus transferencias entre clientes).
    v_o := GREATEST(est.ultima_secuencia_oro,
                    LEAST(coalesce((SELECT max(secuencia) FROM ifpe.transacciones_oro), est.ultima_secuencia_oro),
                          est.ultima_secuencia_oro + v_lote));
    UPDATE aml.monitoreo_estado SET rango_hasta_ifpe = v_i, rango_hasta_sofom = v_s, rango_hasta_oro = v_o
     WHERE id AND turno = p_turno;
    v_antiguo := LEAST((SELECT creado_en FROM ifpe.transacciones
                         WHERE secuencia = est.ultima_secuencia_ifpe + 1 AND secuencia <= v_i),
                       (SELECT creado_en FROM sofom.transacciones
                         WHERE secuencia = est.ultima_secuencia_sofom + 1 AND secuencia <= v_s),
                       (SELECT creado_en FROM ifpe.transacciones_oro
                         WHERE secuencia = est.ultima_secuencia_oro + 1 AND secuencia <= v_o));
    IF v_antiguo < clock_timestamp() - interval '24 hours'
       AND (est.rezago_notificado_en IS NULL OR est.rezago_notificado_en < clock_timestamp() - interval '1 hour') THEN
        PERFORM aml.notificar('COBERTURA', 'ALTA', NULL, NULL, NULL, NULL, NULL,
                              'monitoreo por lotes rezagado: el rango revisado empieza hace más de 24 h');
        UPDATE aml.monitoreo_estado SET rezago_notificado_en = clock_timestamp() WHERE id;
    END IF;
    RETURN QUERY SELECT v_i, v_s;
END
$$;

-- Candidatos del ciclo: la compra de oro y las transferencias de oro.
CREATE OR REPLACE FUNCTION aml.monitoreo_candidatos(p_turno uuid)
RETURNS TABLE(cliente_id uuid, anclas timestamp with time zone[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
           AND t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'RETIRO', 'TRASPASO_A_SOFOM', 'COMPRA_MERCADO', 'COMPRA_DIVISAS',
                          'COMPRA_ORO')  -- 0030, 0036
        UNION ALL
        SELECT cr.acreditado_id, t.creado_en
          FROM sofom.transacciones t
          JOIN sofom.creditos cr ON cr.id = t.credito_id
         WHERE t.secuencia > est.ultima_secuencia_sofom AND t.secuencia <= est.rango_hasta_sofom
           AND t.tipo IN ('DESEMBOLSO_CREDITO', 'COBRO_CREDITO')
        UNION ALL
        -- 0036: las dos partes de una transferencia de oro.
        SELECT o.cliente_id, t.creado_en
          FROM ifpe.transacciones_oro t
          JOIN ifpe.cuentas_oro o ON o.id IN (t.cuenta_origen_id, t.cuenta_destino_id)
         WHERE t.secuencia > est.ultima_secuencia_oro AND t.secuencia <= est.rango_hasta_oro
           AND t.tipo = 'TRANSFERENCIA_ORO'),
    horas AS (SELECT m.cliente, max(m.creado_en) AS ancla FROM mov m GROUP BY m.cliente, date_trunc('hour', m.creado_en))
    SELECT h.cliente, (array_agg(h.ancla ORDER BY h.ancla DESC))[1:48]
      FROM horas h GROUP BY h.cliente ORDER BY 1;
END
$$;

-- La marca avanza también en el ledger del oro.
CREATE OR REPLACE FUNCTION aml.monitoreo_avanzar_marca(p_turno uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    UPDATE aml.monitoreo_estado
       SET ultima_secuencia_ifpe = GREATEST(ultima_secuencia_ifpe, rango_hasta_ifpe),
           ultima_secuencia_sofom = GREATEST(ultima_secuencia_sofom, rango_hasta_sofom),
           ultima_secuencia_oro = GREATEST(ultima_secuencia_oro, coalesce(rango_hasta_oro, ultima_secuencia_oro)),  -- 0036
           rango_hasta_ifpe = NULL, rango_hasta_sofom = NULL, rango_hasta_oro = NULL
     WHERE id AND turno = p_turno AND en_curso_hasta > clock_timestamp() AND rango_hasta_ifpe IS NOT NULL;
    RETURN FOUND;
END
$$;

-- R25 (flujo circular): una transferencia de oro es un tramo, como una en pesos.
CREATE OR REPLACE FUNCTION aml.barrer_cliente(p_cliente uuid, p_ahora timestamp with time zone, p_anclas timestamp with time zone[] DEFAULT NULL::timestamp with time zone[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    par        aml.parametros := aml.parametros_vigentes();
    v_reloj    TIMESTAMPTZ := clock_timestamp();
    v_anclas   TIMESTAMPTZ[];
    a          TIMESTAMPTZ;
    v_semana   TEXT;
    v_perfil   JSONB;
    v_tier     TEXT;
    v_ingreso  NUMERIC;
    v_mod      RECORD;
    v_m        aml.movimiento[];
    v_w        aml.movimiento[];
    r          aml.reglas_riesgo;
    v_wm       TIMESTAMPTZ;
    v_desde    TIMESTAMPTZ;
    v_n        BIGINT;
    v_dias     BIGINT;
    v_suma     NUMERIC;
    v_e        NUMERIC;
    v_o        NUMERIC;
    v_ids      JSONB;
    v_ultimo   TIMESTAMPTZ;
    v_disparo  BOOLEAN;
    v_evid     JSONB;
    v_disparos JSONB := '{}';
    d          JSONB;
    v_base     TEXT;
    v_clave    TEXT;
    v_prev     aml.alertas;
    v_puntaje  NUMERIC;
    v_detalles JSONB;
    v_alerta   UUID;
    v_creadas  INTEGER := 0;
BEGIN
    PERFORM aml.fijar_actor(NULL);
    -- 1. Anclas (nunca en el futuro del servidor).
    v_anclas := ARRAY(SELECT DISTINCT LEAST(x, v_reloj) FROM unnest(p_anclas) x WHERE x IS NOT NULL ORDER BY 1 DESC LIMIT 48);
    IF cardinality(v_anclas) = 0 THEN
        v_anclas := ARRAY[aml.reloj(p_ahora)];
    END IF;
    v_perfil := aml.perfil_cliente(p_cliente, v_anclas[1]);
    IF v_perfil IS NULL THEN
        RETURN 0;
    END IF;
    v_tier := v_perfil ->> 'nivel_riesgo_pld';
    v_ingreso := (v_perfil ->> 'ingreso_mensual_estimado')::numeric;
    SELECT * INTO v_mod FROM aml.modificadores(v_perfil);
    v_m := ARRAY(SELECT ROW(m.entidad, m.transaccion_id, m.sentido, m.canal, m.monto, m.contraparte,
                            m.creado_en)::aml.movimiento
                   FROM aml.movimientos_cliente(p_cliente,
                                                greatest(v_anclas[cardinality(v_anclas)] - interval '720 hours',
                                                         par.alertar_desde),
                                                v_anclas[1], NULL) m
                  ORDER BY m.creado_en, m.transaccion_id);

    -- 2. Lectura: las reglas en cada ancla (la más reciente primero; por regla
    --    y semana se conserva el disparo del ancla más reciente).
    FOREACH a IN ARRAY v_anclas LOOP
        v_semana := to_char(a AT TIME ZONE 'America/Mexico_City', 'IYYY-IW');
        v_w := ARRAY(SELECT ROW(m.entidad, m.transaccion_id, m.sentido, m.canal, m.monto, m.contraparte,
                                m.creado_en)::aml.movimiento
                       FROM unnest(v_m) m WHERE m.creado_en <= a AND m.creado_en > a - interval '720 hours');

        -- R20: (A) abonos en banda en la ventana, en al menos 3 días distintos;
        -- o (B) abonos bajo el umbral en 30 días que suman el doble del umbral.
        r := aml.regla('R20_ESTRUCTURACION_LENTA', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_wm := aml.marca_falso_positivo(p_cliente, r.codigo, 'ENTRADA');
            v_desde := greatest(a - r.ventana_horas * interval '1 hour', v_wm);
            SELECT count(*), count(DISTINCT (m.creado_en AT TIME ZONE 'America/Mexico_City')::date),
                   coalesce(sum(m.monto), 0), coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en), '[]'),
                   max(m.creado_en)
              INTO v_n, v_dias, v_suma, v_ids, v_ultimo
              FROM unnest(v_w) m
             WHERE m.sentido = 'ENTRADA' AND aml.canal_en_banda('ENTRADA', m.canal)
               AND m.monto >= r.banda_inferior * r.umbral_monto AND m.monto < r.umbral_monto AND m.creado_en > v_desde;
            v_disparo := v_n >= r.frecuencia_min AND v_dias >= 3;
            v_evid := jsonb_build_object('variante', 'A', 'n', v_n, 'dias', v_dias, 'monto', v_suma::text, 'desde', v_desde);
            IF NOT v_disparo THEN
                v_desde := greatest(a - interval '720 hours', v_wm);
                SELECT count(*), coalesce(sum(m.monto), 0), coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en), '[]'),
                       max(m.creado_en)
                  INTO v_n, v_suma, v_ids, v_ultimo
                  FROM unnest(v_w) m
                 WHERE m.sentido = 'ENTRADA' AND aml.canal_en_banda('ENTRADA', m.canal) AND m.monto < r.umbral_monto
                   AND m.creado_en > v_desde;
                v_disparo := v_n >= r.operaciones_max AND v_suma >= 2 * r.umbral_monto;
                v_evid := jsonb_build_object('variante', 'B', 'n', v_n, 'monto', v_suma::text, 'desde', v_desde);
            END IF;
            IF v_disparo THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_suma::text, 'ultimo', v_ultimo,
                    'evidencia', v_evid || jsonb_build_object('transacciones', v_ids)));
            END IF;
        END IF;

        -- R21: volumen de entradas de 30 días.
        r := aml.regla('R21_VOLUMEN_MENSUAL', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_desde := greatest(a - r.ventana_horas * interval '1 hour',
                                aml.marca_falso_positivo(p_cliente, r.codigo, 'ENTRADA'));
            SELECT coalesce(sum(m.monto), 0), coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en), '[]'),
                   max(m.creado_en)
              INTO v_suma, v_ids, v_ultimo
              FROM unnest(v_w) m WHERE m.sentido = 'ENTRADA' AND m.creado_en > v_desde;
            IF v_suma > r.volumen_max OR (v_ingreso > 0 AND v_suma > r.multiplo_ingreso * v_ingreso) THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_suma::text, 'ultimo', v_ultimo,
                    'evidencia', jsonb_build_object(
                        'entradas', v_suma::text, 'volumen_max', r.volumen_max::text,
                        'ingreso_mensual_estimado', v_ingreso::text, 'desde', v_desde, 'transacciones', v_ids)));
            END IF;
        END IF;

        -- R22 / R23: concentración de entradas y dispersión de salidas.
        r := aml.regla('R22_CONCENTRACION_ENTRADAS', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_desde := greatest(a - r.ventana_horas * interval '1 hour',
                                aml.marca_falso_positivo(p_cliente, r.codigo, 'ENTRADA'));
            SELECT count(DISTINCT m.contraparte), coalesce(sum(m.monto), 0),
                   coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en), '[]'), max(m.creado_en)
              INTO v_n, v_suma, v_ids, v_ultimo
              FROM unnest(v_w) m WHERE m.sentido = 'ENTRADA' AND m.contraparte IS NOT NULL AND m.creado_en > v_desde;
            IF v_n >= r.contrapartes_min AND v_suma >= r.umbral_monto THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_suma::text, 'ultimo', v_ultimo,
                    'evidencia', jsonb_build_object(
                        'contrapartes', v_n, 'monto', v_suma::text, 'desde', v_desde, 'transacciones', v_ids)));
            END IF;
        END IF;
        r := aml.regla('R23_DISPERSION_SALIDAS', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_desde := greatest(a - r.ventana_horas * interval '1 hour',
                                aml.marca_falso_positivo(p_cliente, r.codigo, 'SALIDA'));
            SELECT count(DISTINCT m.contraparte), coalesce(sum(m.monto), 0),
                   coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en), '[]'), max(m.creado_en)
              INTO v_n, v_suma, v_ids, v_ultimo
              FROM unnest(v_w) m
             WHERE m.sentido = 'SALIDA' AND aml.canal_de_salida(m.canal) AND m.contraparte IS NOT NULL
               AND m.creado_en > v_desde;
            IF v_n >= r.contrapartes_min AND v_suma >= r.umbral_monto THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_suma::text, 'ultimo', v_ultimo,
                    'evidencia', jsonb_build_object(
                        'contrapartes', v_n, 'monto', v_suma::text, 'desde', v_desde, 'transacciones', v_ids)));
            END IF;
        END IF;

        -- R24: paso rápido de fondos en 48 h (solo entradas que abonan la bóveda).
        r := aml.regla('R24_PASO_RAPIDO_48H', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_desde := greatest(a - r.ventana_horas * interval '1 hour',
                                aml.marca_falso_positivo(p_cliente, r.codigo, 'SALIDA'));
            SELECT coalesce(sum(m.monto) FILTER (WHERE m.sentido = 'ENTRADA' AND aml.canal_abona_boveda(m.canal)), 0),
                   coalesce(sum(m.monto) FILTER (WHERE m.sentido = 'SALIDA' AND aml.canal_de_salida(m.canal)), 0),
                   coalesce(jsonb_agg(m.transaccion_id ORDER BY m.creado_en)
                                FILTER (WHERE (m.sentido = 'ENTRADA' AND aml.canal_abona_boveda(m.canal))
                                           OR (m.sentido = 'SALIDA' AND aml.canal_de_salida(m.canal))), '[]'),
                   max(m.creado_en) FILTER (WHERE (m.sentido = 'ENTRADA' AND aml.canal_abona_boveda(m.canal))
                                               OR (m.sentido = 'SALIDA' AND aml.canal_de_salida(m.canal)))
              INTO v_e, v_o, v_ids, v_ultimo
              FROM unnest(v_w) m WHERE m.creado_en > v_desde;
            IF v_e >= r.umbral_monto AND v_o >= r.porcentaje_min * v_e THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_o::text, 'ultimo', v_ultimo,
                    'evidencia', jsonb_build_object(
                        'entradas', v_e::text, 'salidas', v_o::text, 'porcentaje_min', r.porcentaje_min::text,
                        'desde', v_desde, 'transacciones', v_ids)));
            END IF;
        END IF;

        -- R25: flujo circular con otro cliente (envía y recibe, cada tramo >=
        -- umbral). Cada tramo cuenta una vez (sin el producto cruzado de las
        -- dos listas): la suma es la evidencia real y el costo es lineal.
        r := aml.regla('R25_CIRCULAR', v_tier);
        IF r.id IS NOT NULL AND NOT v_disparos ? (r.codigo || '|' || v_semana) THEN
            v_desde := greatest(a - r.ventana_horas * interval '1 hour',
                                aml.marca_falso_positivo(p_cliente, r.codigo, 'NINGUNO'));
            WITH s AS (SELECT * FROM unnest(v_w) m
                        WHERE m.sentido = 'SALIDA' AND m.canal IN ('TRANSFERENCIA_ENVIADA', 'ORO_ENVIADO')  -- 0036
                          AND m.monto >= r.umbral_monto
                          AND m.creado_en > v_desde),
                 e AS (SELECT * FROM unnest(v_w) m
                        WHERE m.sentido = 'ENTRADA' AND m.canal IN ('TRANSFERENCIA_RECIBIDA', 'ORO_RECIBIDO')  -- 0036
                          AND m.monto >= r.umbral_monto
                          AND m.creado_en > v_desde),
                 c AS (SELECT s.contraparte FROM s INTERSECT SELECT e.contraparte FROM e),
                 x AS (SELECT s.* FROM s WHERE s.contraparte IN (SELECT c.contraparte FROM c)
                       UNION ALL
                       SELECT e.* FROM e WHERE e.contraparte IN (SELECT c.contraparte FROM c))
            SELECT (SELECT count(*) FROM c), coalesce(sum(x.monto), 0),
                   coalesce(jsonb_agg(x.transaccion_id ORDER BY x.creado_en), '[]'), max(x.creado_en)
              INTO v_n, v_suma, v_ids, v_ultimo
              FROM x;
            IF v_n >= 1 THEN
                v_disparos := v_disparos || jsonb_build_object(r.codigo || '|' || v_semana, jsonb_build_object(
                    'regla', r.id, 'semana', v_semana, 'monto', v_suma::text, 'ultimo', v_ultimo,
                    'evidencia', jsonb_build_object('contrapartes', v_n, 'desde', v_desde, 'transacciones', v_ids)));
            END IF;
        END IF;
    END LOOP;

    IF v_disparos = '{}' THEN
        DELETE FROM aml.monitoreo_fallos WHERE cliente_id = p_cliente;
        RETURN 0;
    END IF;

    -- 3. Escritura: el candado del cliente (sin esperar) solo para alertar y congelar.
    IF EXISTS (SELECT 1 FROM ifpe.cuentas WHERE cliente_id = p_cliente AND moneda = 'MXN') THEN
        PERFORM 1 FROM ifpe.cuentas WHERE cliente_id = p_cliente AND moneda = 'MXN' FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
            RETURN -1;
        END IF;
    END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended('aml:cliente:' || p_cliente::text, 0)) THEN
        RETURN -1;
    END IF;

    FOR d IN SELECT value FROM jsonb_each(v_disparos) ORDER BY key LOOP
        SELECT * INTO r FROM aml.reglas_riesgo WHERE id = (d ->> 'regla')::uuid;
        v_base := r.codigo || ':' || p_cliente || ':' || (d ->> 'semana');
        v_ultimo := (d ->> 'ultimo')::timestamptz;
        v_detalles := jsonb_build_object(
            'lote', jsonb_build_object('regla', r.codigo, 'version', r.version, 'semana', d ->> 'semana',
                                       'evidencia', d -> 'evidencia', 'modificadores', v_mod.factores,
                                       'puntos', r.puntos::text),
            'transacciones', d -> 'evidencia' -> 'transacciones');
        SELECT * INTO v_prev FROM aml.alertas
         WHERE cliente_id = p_cliente AND regla_codigo = r.codigo AND origen = 'LOTE'
           AND (clave_deduplicacion = v_base OR starts_with(clave_deduplicacion, v_base || ':'))
         ORDER BY folio DESC LIMIT 1;
        IF v_prev.estado IN ('PENDIENTE', 'EN_REVISION') THEN
            -- Abierta: no se duplica; la evidencia posterior a una propuesta de
            -- falso positivo la retira (el segundo oficial no aprueba a ciegas).
            IF v_prev.resolucion_propuesta IS NOT NULL AND v_ultimo > v_prev.propuesta_en THEN
                PERFORM aml.fijar_motivo('Evidencia nueva del monitoreo por lotes después de la propuesta de falso positivo');
                UPDATE aml.alertas
                   SET ocurrencias = ocurrencias + 1, ultima_ocurrencia_en = clock_timestamp(),
                       detalles = aml.fusionar_detalles(detalles, v_detalles),
                       resolucion_propuesta = NULL, propuesta_por = NULL, dictamen_propuesto = NULL,
                       propuesta_en = NULL, solicitud_propuesta_id = NULL
                 WHERE id = v_prev.id;
                PERFORM aml.fijar_motivo(NULL);
            END IF;
            CONTINUE;
        ELSIF v_prev.id IS NOT NULL THEN
            -- Cerrada: solo un patrón con evidencia posterior al cierre.
            CONTINUE WHEN v_ultimo IS NULL OR v_ultimo <= v_prev.resuelta_en;
            v_clave := v_base || ':' || v_prev.folio;
        ELSE
            v_clave := v_base;
        END IF;
        v_puntaje := LEAST(100, r.puntos + v_mod.puntos);
        v_alerta := aml.registrar_alerta(p_cliente, 'IFPE', CASE WHEN r.sentido IN ('ENTRADA', 'SALIDA') THEN r.sentido
                                                                 ELSE 'NINGUNO' END,
            NULL, NULL, r.id, 'LOTE', 'REGISTRADA', v_puntaje, nullif((d ->> 'monto')::numeric, 0), v_detalles,
            FALSE, v_clave, FALSE);
        v_creadas := v_creadas + 1;
        IF v_puntaje >= par.umbral_critico AND r.permite_congelar AND NOT par.modo_observacion
           AND NOT aml.cliente_congelado(p_cliente) THEN
            PERFORM aml.congelar(p_cliente, 'LOTE', v_alerta, NULL, v_puntaje,
                format('Congelamiento por monitoreo: %s, puntaje %s', r.codigo, v_puntaje), NULL);
        END IF;
    END LOOP;
    DELETE FROM aml.monitoreo_fallos WHERE cliente_id = p_cliente;
    RETURN v_creadas;
END
$$;

-- sc_oro evalúa la compra de oro (SALIDA de la bóveda MXN).
CREATE OR REPLACE FUNCTION ifpe.aml_evaluar(p_cliente uuid, p_sentido text, p_canal text, p_monto numeric, p_transaccion_id uuid, p_clave text, p_contraparte jsonb)
RETURNS TABLE(evaluacion_id uuid, decision text, puntaje numeric, nivel text, monto_retener numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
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
            OR (v_rol = 'sc_divisas' AND p_sentido = 'SALIDA' AND p_canal = 'COMPRA_DIVISAS')
            -- 0036: la compra de oro.
            OR (v_rol = 'sc_oro' AND p_sentido = 'SALIDA' AND p_canal = 'COMPRA_ORO')) THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: el rol % no evalúa operaciones (%, %)', v_rol, p_sentido, p_canal;
    END IF;
    RETURN QUERY SELECT * FROM aml.evaluar_operacion('IFPE', p_cliente, p_sentido, p_canal, p_monto, p_transaccion_id,
                                                     p_clave, p_contraparte);
END
$$;

-- El expediente de la consola PLD muestra también la cuenta en oro.
CREATE OR REPLACE FUNCTION aml.cuentas_json(p_cliente uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'ifpe', (SELECT jsonb_build_object(
                     'id', i.id, 'clabe', i.clabe::text, 'estado', i.estado,
                     'saldo_disponible', i.saldo_disponible::text, 'saldo_bloqueado', i.saldo_bloqueado::text,
                     'retenido_aml', (SELECT coalesce(sum(r.monto), 0)::numeric(18, 8)::text
                                        FROM aml.retenciones r WHERE r.cuenta_id = i.id AND r.estado = 'VIGENTE'),
                     'creado_en', i.creado_en)
                   FROM ifpe.cuentas i WHERE i.cliente_id = p_cliente AND i.moneda = 'MXN'),
        'sofom', (SELECT jsonb_build_object(
                      'id', s.id, 'estado', s.estado, 'saldo_disponible', s.saldo_disponible::text,
                      'saldo_bloqueado', s.saldo_bloqueado::text, 'creado_en', s.creado_en)
                    FROM sofom.cuentas s WHERE s.cliente_id = p_cliente AND s.moneda = 'MXN'),
        -- 0036: el oro en custodia, en miligramos.
        'oro', (SELECT jsonb_build_object('id', o.id, 'saldo_mg', o.saldo_mg::text, 'creado_en', o.creado_en)
                  FROM ifpe.cuentas_oro o WHERE o.cliente_id = p_cliente))
$$;


-- La evaluación en línea de una transferencia de oro: solo sc_oro, sus dos canales.
CREATE FUNCTION ifpe.aml_evaluar_oro(p_cliente UUID, p_sentido TEXT, p_canal TEXT, p_monto NUMERIC, p_transaccion_id UUID,
                                     p_clave TEXT, p_contraparte JSONB)
RETURNS TABLE (evaluacion_id UUID, decision TEXT, puntaje NUMERIC, nivel TEXT, monto_retener NUMERIC)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_rol TEXT := current_setting('role');
BEGIN
    IF NOT (v_rol = 'none'
            OR (v_rol = 'sc_oro' AND ((p_sentido = 'SALIDA' AND p_canal = 'ORO_ENVIADO')
                                      OR (p_sentido = 'ENTRADA' AND p_canal = 'ORO_RECIBIDO')))) THEN
        RAISE EXCEPTION 'SC_AML_PARAMETRO_INVALIDO: el rol % no evalúa operaciones de oro (%, %)', v_rol, p_sentido, p_canal;
    END IF;
    RETURN QUERY SELECT * FROM aml.evaluar_operacion('ORO', p_cliente, p_sentido, p_canal, p_monto, p_transaccion_id,
                                                     p_clave, p_contraparte);
END
$$;
REVOKE ALL ON FUNCTION ifpe.aml_evaluar_oro(UUID, TEXT, TEXT, NUMERIC, UUID, TEXT, JSONB) FROM PUBLIC;

-- Al COMMIT, las dos partes de una transferencia de oro tienen su evaluación
-- en línea (o una DIFERIDA, con su aviso).
CREATE FUNCTION aml.fn_cobertura_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_xmin xid;
BEGIN
    SELECT x.xmin INTO v_xmin FROM ifpe.transferencias_oro x WHERE x.id = NEW.id;
    PERFORM aml.fn_cubrir('ORO', NEW.id, v_xmin, 'SALIDA', NEW.cliente_origen_id, NEW.valor_mxn, 'ORO_ENVIADO',
                          ARRAY['ORO_ENVIADO'], NEW.clave_idempotencia);
    PERFORM aml.fn_cubrir('ORO', NEW.id, v_xmin, 'ENTRADA', NEW.cliente_destino_id, NEW.valor_mxn, 'ORO_RECIBIDO',
                          ARRAY['ORO_RECIBIDO'], NEW.clave_idempotencia);
    RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION aml.fn_cobertura_oro() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER trg_ifpe_transferencias_oro_zz_aml_cobertura AFTER INSERT ON ifpe.transferencias_oro
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION aml.fn_cobertura_oro();


-- -----------------------------------------------------------------------------
-- 16. Proof of Reserve: el árbol de las cuentas en oro y los lingotes
-- -----------------------------------------------------------------------------
-- Cada corte compromete las cuentas en oro con saldo en un árbol de sumas
-- propio (hoja = bóveda MXN del cliente y su saldo en mg, con su sal), la
-- reserva en oro, los lingotes en custodia (lista publicada y su hash de
-- inventario) y el ancla del ledger del oro. Obligatorio en cuanto hay
-- movimientos de oro o lingotes en custodia.
CREATE TABLE ifpe.cortes_reserva_oro (
    corte_id          UUID          PRIMARY KEY REFERENCES ifpe.cortes_reserva(id) ON DELETE RESTRICT,
    metal             CHAR(3)       NOT NULL DEFAULT 'XAU' CHECK (metal = 'XAU'),
    merkle_root       CHAR(64)      NOT NULL CHECK (merkle_root ~ '^[0-9a-f]{64}$'),
    num_hojas         INTEGER       NOT NULL CHECK (num_hojas >= 0),
    total_pasivo_mg   NUMERIC(24,8) NOT NULL CHECK (total_pasivo_mg >= 0),
    total_reserva_mg  NUMERIC(24,8) NOT NULL CHECK (total_reserva_mg >= 0),
    num_lingotes      INTEGER       NOT NULL CHECK (num_lingotes >= 0),
    total_lingotes_mg NUMERIC(24,8) NOT NULL CHECK (total_lingotes_mg >= 0),
    hash_inventario   CHAR(64)      NOT NULL CHECK (hash_inventario ~ '^[0-9a-f]{64}$'),
    -- Ancla: la cabeza del ledger del oro en la foto del corte.
    secuencia_ledger  BIGINT        NOT NULL CHECK (secuencia_ledger >= 0),
    hash_ledger       CHAR(64)      NOT NULL CHECK (hash_ledger ~ '^[0-9a-f]{64}$'),
    CONSTRAINT ck_cortes_oro_100 CHECK (total_reserva_mg = total_pasivo_mg),
    CONSTRAINT ck_cortes_oro_respaldo CHECK (total_reserva_mg <= total_lingotes_mg)
);

CREATE TABLE ifpe.cortes_reserva_hojas_oro (
    corte_id  UUID          NOT NULL REFERENCES ifpe.cortes_reserva_oro(corte_id) ON DELETE RESTRICT,
    indice    INTEGER       NOT NULL CHECK (indice >= 0),
    -- La bóveda MXN del cliente: la misma identidad que en el efectivo, las posiciones y los dólares.
    cuenta_id UUID          NOT NULL REFERENCES ifpe.cuentas(id) ON DELETE RESTRICT,
    saldo_mg  NUMERIC(18,8) NOT NULL CHECK (saldo_mg > 0),
    sal       CHAR(64)      NOT NULL CHECK (sal ~ '^[0-9a-f]{64}$'),
    hoja_hash CHAR(64)      NOT NULL CHECK (hoja_hash ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (corte_id, indice),
    CONSTRAINT ux_cortes_hojas_oro_cuenta UNIQUE (corte_id, cuenta_id)
);

-- La foto de los lingotes en custodia, en el orden canónico (folio, refinador,
-- número de serie; COLLATE "C"). Sin la ubicación dentro de la bóveda.
CREATE TABLE ifpe.cortes_reserva_lingotes_oro (
    corte_id               UUID          NOT NULL REFERENCES ifpe.cortes_reserva_oro(corte_id) ON DELETE RESTRICT,
    indice                 INTEGER       NOT NULL CHECK (indice >= 0),
    lingote_id             UUID          NOT NULL REFERENCES ifpe.lingotes_fideicomiso(id) ON DELETE RESTRICT,
    reserva_oro_id         UUID          NOT NULL REFERENCES ifpe.reserva_oro(id) ON DELETE RESTRICT,
    institucion_fiduciaria TEXT          NOT NULL,
    folio_fideicomiso      TEXT          NOT NULL,
    refinador              TEXT          NOT NULL,
    numero_serie           TEXT          NOT NULL,
    ley                    NUMERIC(5,1)  NOT NULL,
    peso_fino_mg           NUMERIC(18,8) NOT NULL CHECK (peso_fino_mg > 0),
    es_demostracion        BOOLEAN       NOT NULL,
    PRIMARY KEY (corte_id, indice),
    CONSTRAINT ux_cortes_lingotes_oro UNIQUE (corte_id, lingote_id)
);

CREATE TRIGGER trg_cortes_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.cortes_reserva_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_oro_no_truncate BEFORE TRUNCATE ON ifpe.cortes_reserva_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_hojas_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.cortes_reserva_hojas_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_hojas_oro_no_truncate BEFORE TRUNCATE ON ifpe.cortes_reserva_hojas_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_lingotes_oro_inmutable BEFORE UPDATE OR DELETE ON ifpe.cortes_reserva_lingotes_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_cortes_lingotes_oro_no_truncate BEFORE TRUNCATE ON ifpe.cortes_reserva_lingotes_oro
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Los campos de un lingote en el inventario publicado (como el payload del ledger).
CREATE FUNCTION ifpe.campos_lingote(p_institucion TEXT, p_folio TEXT, p_refinador TEXT, p_serie TEXT, p_ley NUMERIC,
                                    p_peso_mg NUMERIC, p_demostracion BOOLEAN)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
AS $$
    SELECT concat_ws('|', nucleo.campo(p_institucion), nucleo.campo(p_folio), nucleo.campo(p_refinador),
                     nucleo.campo(p_serie), nucleo.campo(p_ley::text), nucleo.campo(p_peso_mg::text),
                     nucleo.campo(CASE WHEN p_demostracion THEN 'DEMOSTRACION' ELSE 'CUSTODIA' END))
$$;

-- inventario = SHA256(campo('SC-POR-v1:lingotes') | campo(n) | lingote_1 | ... | lingote_n), en el orden
-- canónico. Del inventario vivo (para el corte) y de la foto de un corte (para verificarlo).
CREATE FUNCTION ifpe.hash_inventario_lingotes()
RETURNS CHAR(64)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT nucleo.sha256_hex(concat_ws('|', nucleo.campo('SC-POR-v1:lingotes'), nucleo.campo(count(*)::text),
               string_agg(ifpe.campos_lingote(l.institucion_fiduciaria, l.folio_fideicomiso, l.refinador, l.numero_serie,
                                              l.ley, l.peso_fino_mg, l.es_demostracion), '|'
                          ORDER BY l.folio_fideicomiso COLLATE "C", l.refinador COLLATE "C", l.numero_serie COLLATE "C")))
      FROM ifpe.lingotes_fideicomiso l
     WHERE l.estado = 'EN_CUSTODIA'
$$;

CREATE FUNCTION ifpe.hash_inventario_corte(p_corte UUID)
RETURNS CHAR(64)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT nucleo.sha256_hex(concat_ws('|', nucleo.campo('SC-POR-v1:lingotes'), nucleo.campo(count(*)::text),
               string_agg(ifpe.campos_lingote(s.institucion_fiduciaria, s.folio_fideicomiso, s.refinador, s.numero_serie,
                                              s.ley, s.peso_fino_mg, s.es_demostracion), '|' ORDER BY s.indice)))
      FROM ifpe.cortes_reserva_lingotes_oro s
     WHERE s.corte_id = p_corte
$$;

-- Al COMMIT del corte: el árbol del oro es exactamente el de las cuentas
-- vivas, con sus sumas, índices y hashes; la reserva y los lingotes, los de
-- la foto (cada fideicomiso respaldado por sus lingotes); el ancla, la cabeza.
CREATE FUNCTION ifpe.fn_verificar_oro_corte()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    arbol        ifpe.cortes_reserva_oro%ROWTYPE;
    cabeza       ifpe.ledger_oro_cabeza%ROWTYPE;
    v_estado     ifpe.estado_reserva_oro%ROWTYPE;
    reserva      NUMERIC(24, 8);
    ancla_previa BIGINT;
    malos        BIGINT;
    n            INTEGER;
    suma         NUMERIC(24, 8);
    minimo       INTEGER;
    maximo       INTEGER;
BEGIN
    SELECT * INTO cabeza FROM ifpe.ledger_oro_cabeza WHERE id;
    SELECT * INTO arbol FROM ifpe.cortes_reserva_oro WHERE corte_id = NEW.id;
    IF arbol.corte_id IS NULL THEN
        -- Sin movimientos de oro ni lingotes no hay nada que comprometer.
        IF cabeza.ultima_secuencia > 0 OR EXISTS (SELECT 1 FROM ifpe.lingotes_fideicomiso WHERE estado = 'EN_CUSTODIA') THEN
            RAISE EXCEPTION 'SC_CORTE_INCOMPLETO: el corte % no compromete el oro en custodia', NEW.id
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
    END IF;

    -- El ancla es la cabeza del ledger del oro y no retrocede.
    IF (arbol.secuencia_ledger, arbol.hash_ledger) IS DISTINCT FROM (cabeza.ultima_secuencia, cabeza.ultimo_hash) THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el ancla del oro del corte (%, %) no es la cabeza de su ledger (%, %)',
            arbol.secuencia_ledger, arbol.hash_ledger, cabeza.ultima_secuencia, cabeza.ultimo_hash
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT max(secuencia_ledger) INTO ancla_previa FROM ifpe.cortes_reserva_oro WHERE corte_id <> NEW.id;
    IF ancla_previa IS NOT NULL AND arbol.secuencia_ledger < ancla_previa THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el ancla del oro retrocede (% < % publicada antes): el ledger fue truncado',
            arbol.secuencia_ledger, ancla_previa
            USING ERRCODE = 'check_violation';
    END IF;

    -- Pasivo con clientes y reserva en oro, los de esta foto.
    SELECT * INTO v_estado FROM ifpe.estado_reserva_oro WHERE metal = 'XAU';
    SELECT coalesce(sum(saldo_mg), 0) INTO reserva FROM ifpe.reserva_oro;
    IF arbol.total_pasivo_mg <> v_estado.pasivo_clientes_mg OR arbol.total_reserva_mg <> reserva
       OR reserva <> v_estado.activo_reserva_mg THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el corte declara pasivo % mg y reserva % mg en oro; son % y % (Σ reserva %)',
            arbol.total_pasivo_mg, arbol.total_reserva_mg, v_estado.pasivo_clientes_mg, v_estado.activo_reserva_mg, reserva
            USING ERRCODE = 'check_violation';
    END IF;

    -- Los lingotes: la foto es exactamente el inventario en custodia, en el orden canónico.
    SELECT count(*) INTO malos FROM (
        (SELECT l.id, l.reserva_oro_id, l.institucion_fiduciaria, l.folio_fideicomiso, l.refinador, l.numero_serie, l.ley,
                l.peso_fino_mg, l.es_demostracion
           FROM ifpe.lingotes_fideicomiso l WHERE l.estado = 'EN_CUSTODIA'
         EXCEPT
         SELECT s.lingote_id, s.reserva_oro_id, s.institucion_fiduciaria, s.folio_fideicomiso, s.refinador, s.numero_serie,
                s.ley, s.peso_fino_mg, s.es_demostracion
           FROM ifpe.cortes_reserva_lingotes_oro s WHERE s.corte_id = NEW.id)
        UNION ALL
        (SELECT s.lingote_id, s.reserva_oro_id, s.institucion_fiduciaria, s.folio_fideicomiso, s.refinador, s.numero_serie,
                s.ley, s.peso_fino_mg, s.es_demostracion
           FROM ifpe.cortes_reserva_lingotes_oro s WHERE s.corte_id = NEW.id
         EXCEPT
         SELECT l.id, l.reserva_oro_id, l.institucion_fiduciaria, l.folio_fideicomiso, l.refinador, l.numero_serie, l.ley,
                l.peso_fino_mg, l.es_demostracion
           FROM ifpe.lingotes_fideicomiso l WHERE l.estado = 'EN_CUSTODIA')
    ) x;
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: los lingotes del corte no son los que están en custodia (% diferencias)', malos
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO malos FROM (
        SELECT s.indice, row_number() OVER (ORDER BY s.folio_fideicomiso COLLATE "C", s.refinador COLLATE "C",
                                                     s.numero_serie COLLATE "C") - 1 AS canonico
          FROM ifpe.cortes_reserva_lingotes_oro s WHERE s.corte_id = NEW.id) o
     WHERE o.indice <> o.canonico;
    SELECT count(*), coalesce(sum(peso_fino_mg), 0) INTO n, suma
      FROM ifpe.cortes_reserva_lingotes_oro WHERE corte_id = NEW.id;
    IF malos > 0 OR n <> arbol.num_lingotes OR suma <> arbol.total_lingotes_mg
       OR arbol.hash_inventario <> ifpe.hash_inventario_corte(NEW.id) THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el inventario del corte % no corresponde a su lista de lingotes', NEW.id
            USING ERRCODE = 'check_violation';
    END IF;
    -- Cada fideicomiso, respaldado por sus propios lingotes.
    SELECT count(*) INTO malos
      FROM ifpe.reserva_oro r
     WHERE r.saldo_mg > (SELECT coalesce(sum(s.peso_fino_mg), 0) FROM ifpe.cortes_reserva_lingotes_oro s
                          WHERE s.corte_id = NEW.id AND s.reserva_oro_id = r.id);
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_LINGOTES_RESPALDO_100: % fideicomisos del corte tienen más reserva que lingotes', malos
            USING ERRCODE = 'check_violation';
    END IF;

    -- Las hojas son exactamente las cuentas en oro con saldo (por su bóveda MXN).
    SELECT count(*) INTO malos FROM (
        (SELECT o.cuenta_ifpe_id AS cuenta_id, o.saldo_mg FROM ifpe.cuentas_oro o WHERE o.saldo_mg > 0
         EXCEPT
         SELECT cuenta_id, saldo_mg FROM ifpe.cortes_reserva_hojas_oro WHERE corte_id = NEW.id)
        UNION ALL
        (SELECT cuenta_id, saldo_mg FROM ifpe.cortes_reserva_hojas_oro WHERE corte_id = NEW.id
         EXCEPT
         SELECT o.cuenta_ifpe_id, o.saldo_mg FROM ifpe.cuentas_oro o WHERE o.saldo_mg > 0)
    ) x;
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: las hojas del oro no coinciden con las cuentas vivas (% diferencias)', malos
            USING ERRCODE = 'check_violation';
    END IF;

    SELECT count(*), coalesce(sum(saldo_mg), 0), min(indice), max(indice) INTO n, suma, minimo, maximo
      FROM ifpe.cortes_reserva_hojas_oro WHERE corte_id = NEW.id;
    IF n <> arbol.num_hojas OR suma <> arbol.total_pasivo_mg OR (n > 0 AND (minimo <> 0 OR maximo <> n - 1)) THEN
        RAISE EXCEPTION 'SC_CORTE_INCOMPLETO: el árbol del oro del corte % declara % hojas / % mg, pero tiene % hojas / % mg',
            NEW.id, arbol.num_hojas, arbol.total_pasivo_mg, n, suma
            USING ERRCODE = 'check_violation';
    END IF;
    -- Un árbol vacío tiene la raíz vacía de SHA256("SC-POR-v1:vacio").
    IF n = 0 AND arbol.merkle_root <> encode(sha256(convert_to('SC-POR-v1:vacio', 'UTF8')), 'hex') THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: el árbol del oro vacío del corte % no tiene la raíz vacía', NEW.id
            USING ERRCODE = 'check_violation';
    END IF;

    -- hoja = SHA256("SC-POR-v1:oro" 0x00 || cuenta_id[16] || saldo_u128_be[16] || sal[32]), saldo en mg × 10^8.
    SELECT count(*) INTO malos
      FROM ifpe.cortes_reserva_hojas_oro h
     WHERE h.corte_id = NEW.id
       AND h.hoja_hash <> encode(sha256(
               convert_to('SC-POR-v1:oro', 'UTF8') || '\x00'::bytea || uuid_send(h.cuenta_id)
               || '\x0000000000000000'::bytea || int8send((h.saldo_mg * 100000000)::bigint)
               || decode(h.sal, 'hex')), 'hex');
    IF malos > 0 THEN
        RAISE EXCEPTION 'SC_CORTE_INVALIDO: % hojas del oro tienen un hash que no corresponde a su contenido', malos
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_cortes_oro_completas AFTER INSERT ON ifpe.cortes_reserva
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ifpe.fn_verificar_oro_corte();

-- Las constancias de la fiduciaria: a una fecha, cuántos lingotes y cuánto
-- oro fino custodia el fideicomiso, con el hash del documento firmado. Las
-- registra el dueño del esquema (consola de operación), nunca la API.
CREATE TABLE ifpe.constancias_fideicomiso (
    id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    reserva_oro_id       UUID          NOT NULL REFERENCES ifpe.reserva_oro(id) ON DELETE RESTRICT,
    fecha_constancia     DATE          NOT NULL,
    num_lingotes         INTEGER       NOT NULL CHECK (num_lingotes >= 0),
    peso_fino_total_mg   NUMERIC(24,8) NOT NULL CHECK (peso_fino_total_mg >= 0),
    -- El hash de inventario de los lingotes del fideicomiso, si la fiduciaria lo hace constar.
    hash_inventario      CHAR(64)      CHECK (hash_inventario ~ '^[0-9a-f]{64}$'),
    -- SHA-256 del documento firmado por la fiduciaria (el documento vive fuera de la base).
    documento_sha256     CHAR(64)      NOT NULL CHECK (documento_sha256 ~ '^[0-9a-f]{64}$'),
    referencia_documento TEXT          NOT NULL CHECK (length(btrim(referencia_documento)) BETWEEN 1 AND 120
                                                       AND referencia_documento !~ '[\x00-\x1f]'),
    registrada_en        TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_constancias_fideicomiso_fecha UNIQUE (reserva_oro_id, fecha_constancia)
);
CREATE TRIGGER trg_constancias_fideicomiso_inmutable BEFORE UPDATE OR DELETE ON ifpe.constancias_fideicomiso
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_constancias_fideicomiso_no_truncate BEFORE TRUNCATE ON ifpe.constancias_fideicomiso
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE ifpe.constancias_fideicomiso IS
    'Constancias de la institución fiduciaria (0036): lingotes y oro fino que custodia el fideicomiso a una fecha, con '
    'el SHA-256 del documento firmado. La firma de la fiduciaria es un paso externo; la base guarda su huella.';

-- -----------------------------------------------------------------------------
-- 17. La actividad del cliente con sus conversiones de oro
-- -----------------------------------------------------------------------------
-- COMPRA_ORO es CAMBIO_A_ORO y VENTA_ORO es CAMBIO_DE_ORO (OPERACIONES), con
-- divisa XAU: monto_divisa en miligramos y tasa_cambio en MXN por gramo.
CREATE OR REPLACE VIEW ifpe.v_actividad WITH (security_invoker = true) AS
SELECT x.cliente_id, x.id, x.secuencia, x.ocurrida_en, x.categoria, x.tipo, x.sentido, x.monto,
       x.ticker, x.nombre_activo, x.cantidad, x.precio, x.tipo_orden, x.orden_id,
       x.contraparte, x.banco, x.cuenta, x.spei_id, x.folio_plazo, x.plazo_dias, x.tasa_anual, x.vence_el,
       x.principal, x.interes,
       x.divisa, x.monto_divisa, x.tasa_cambio, x.conversion_id,
       x.isr
  FROM (
    -- Lo que sale de la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en AS ocurrida_en,
           CASE t.tipo WHEN 'COMPRA_MERCADO' THEN 'OPERACIONES' WHEN 'COMPRA_DIVISAS' THEN 'OPERACIONES'
                       WHEN 'COMPRA_ORO' THEN 'OPERACIONES'
                       WHEN 'TRASPASO_A_SOFOM' THEN 'RENDIMIENTO' ELSE 'RETIROS' END AS categoria,
           CASE t.tipo
               WHEN 'RETIRO' THEN CASE WHEN so.id IS NOT NULL AND so.cuenta_vinculada_id IS NULL THEN 'PAGO'
                                       ELSE 'RETIRO' END
               WHEN 'TRANSFERENCIA' THEN 'TRANSFERENCIA_ENVIADA'
               WHEN 'COMPRA_MERCADO' THEN 'COMPRA'
               WHEN 'COMPRA_DIVISAS' THEN 'CAMBIO_A_USD'
               WHEN 'COMPRA_ORO' THEN 'CAMBIO_A_ORO'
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
           coalesce(cv.moneda::text, CASE WHEN co.id IS NOT NULL THEN 'XAU' END) AS divisa,
           coalesce(cv.monto_usd, co.monto_mg) AS monto_divisa, coalesce(cv.tasa, co.precio) AS tasa_cambio,
           coalesce(cv.id, co.id) AS conversion_id,
           NULL::numeric AS isr
      FROM ifpe.cuentas c
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = c.id
      LEFT JOIN ifpe.spei_outbound so ON t.tipo = 'RETIRO' AND so.tx_retiro_id = t.id
      LEFT JOIN mercado.ordenes o ON t.tipo = 'COMPRA_MERCADO' AND o.tx_ifpe_id = t.id
      LEFT JOIN mercado.activos a ON a.ticker = o.ticker
      LEFT JOIN mercado.ordenes_pendientes p ON p.orden_ejecutada_id = o.id
      LEFT JOIN mercado.eventos_plan e ON e.orden_id = o.id AND e.evento = 'EJECUTADO'
      LEFT JOIN sofom.contratos_mutuo m ON t.tipo = 'TRASPASO_A_SOFOM' AND m.tx_aportacion_ifpe_id = t.id
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'COMPRA_DIVISAS' AND cv.tx_ifpe_id = t.id
      LEFT JOIN ifpe.conversiones_oro co ON t.tipo = 'COMPRA_ORO' AND co.tx_ifpe_id = t.id
     WHERE t.tipo IN ('RETIRO', 'TRANSFERENCIA', 'COMPRA_MERCADO', 'TRASPASO_A_SOFOM', 'COMPRA_DIVISAS', 'COMPRA_ORO')
    UNION ALL
    -- Lo que entra a la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIROS'
                WHEN t.tipo IN ('DEPOSITO', 'TRANSFERENCIA') THEN 'DEPOSITOS'
                WHEN t.tipo IN ('VENTA_MERCADO', 'VENTA_DIVISAS', 'VENTA_ORO') THEN 'OPERACIONES'
                ELSE 'RENDIMIENTO' END,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIRO_DEVUELTO'
                WHEN t.tipo = 'DEPOSITO' THEN 'DEPOSITO'
                WHEN t.tipo = 'TRANSFERENCIA' THEN 'TRANSFERENCIA_RECIBIDA'
                WHEN t.tipo = 'VENTA_MERCADO' THEN 'VENTA'
                WHEN t.tipo = 'VENTA_DIVISAS' THEN 'CAMBIO_A_MXN'
                WHEN t.tipo = 'VENTA_ORO' THEN 'CAMBIO_DE_ORO'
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
           coalesce(cv.moneda::text, CASE WHEN co.id IS NOT NULL THEN 'XAU' END), coalesce(cv.monto_usd, co.monto_mg),
           coalesce(cv.tasa, co.precio), coalesce(cv.id, co.id), ir.monto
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
      LEFT JOIN sofom.isr_retenido ir ON ir.contrato_id = m.id AND ir.tipo = 'RETENCION'
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'VENTA_DIVISAS' AND cv.tx_ifpe_id = t.id
      LEFT JOIN ifpe.conversiones_oro co ON t.tipo = 'VENTA_ORO' AND co.tx_ifpe_id = t.id
     WHERE t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'VENTA_MERCADO', 'RETORNO_DE_SOFOM', 'VENTA_DIVISAS', 'VENTA_ORO')
  ) x;

COMMENT ON VIEW ifpe.v_actividad IS
    'Actividad financiera del cliente (0029, 0030, 0033, 0036): cada movimiento de dinero de su bóveda, con su SPEI, '
    'orden, contrato, ISR retenido o conversión (dólares u oro: divisa XAU en mg y MXN por gramo); security_invoker. '
    'Sin retenciones, compromisos de órdenes ni conceptos libres (aviso indebido).';

-- -----------------------------------------------------------------------------
-- 18. Tesorería de personas morales
-- -----------------------------------------------------------------------------
-- La empresa es un cliente MORAL con su propia bóveda y su propio acceso. Su
-- expediente: RFC de 12 posiciones, razón social, acta constitutiva (escritura,
-- fedatario y entidad), folio mercantil electrónico y su representante legal,
-- que es una persona física con su propia bóveda y su KYC (el vínculo al KYC
-- del representante). Lo dictamina la mesa de KYC; verificado, la cuenta de la
-- empresa queda VERIFICADO y opera mientras su representante aceptado pueda
-- operar (kyc.puede_operar).
CREATE TABLE kyc.empresas_perfil (
    cliente_id               UUID        PRIMARY KEY REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    rfc                      CHAR(12)    NOT NULL CHECK (rfc ~ '^[A-ZÑ&]{3}[0-9]{6}[A-Z0-9]{3}$'),
    razon_social             TEXT        NOT NULL CHECK (length(btrim(razon_social)) BETWEEN 2 AND 250
                                                         AND razon_social !~ '[\x00-\x1f]'),
    fecha_constitucion       DATE        NOT NULL CHECK (fecha_constitucion >= DATE '1900-01-01'),
    -- Acta constitutiva: número de escritura, fedatario público (notario o corredor) y entidad.
    acta_numero_escritura    TEXT        NOT NULL CHECK (acta_numero_escritura ~ '^[0-9A-Za-z][0-9A-Za-z/-]{0,29}$'),
    acta_fedatario_nombre    TEXT        NOT NULL CHECK (length(btrim(acta_fedatario_nombre)) BETWEEN 2 AND 200
                                                         AND acta_fedatario_nombre !~ '[\x00-\x1f]'),
    acta_fedatario_numero    TEXT        NOT NULL CHECK (acta_fedatario_numero ~ '^[0-9A-Za-z][0-9A-Za-z-]{0,9}$'),
    acta_entidad             TEXT        NOT NULL CHECK (length(btrim(acta_entidad)) BETWEEN 2 AND 60
                                                         AND acta_entidad !~ '[\x00-\x1f]'),
    -- Folio mercantil electrónico del Registro Público de Comercio.
    folio_mercantil          TEXT        NOT NULL CHECK (folio_mercantil ~ '^[0-9A-Za-z][0-9A-Za-z*/-]{0,39}$'),
    -- Representante legal: persona física con su propia bóveda y su KYC, y su poder.
    representante_cliente_id UUID        NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    poder_numero_escritura   TEXT        NOT NULL CHECK (poder_numero_escritura ~ '^[0-9A-Za-z][0-9A-Za-z/-]{0,29}$'),
    poder_fecha              DATE        NOT NULL,
    estado                   TEXT        NOT NULL DEFAULT 'EN_REVISION'
                                         CHECK (estado IN ('EN_REVISION', 'VERIFICADA', 'RECHAZADA')),
    motivo_rechazo           TEXT        CHECK (motivo_rechazo IS NULL OR (length(btrim(motivo_rechazo)) BETWEEN 1 AND 500
                                                                           AND motivo_rechazo !~ '[\x00-\x09\x0b-\x1f]')),
    -- La credencial del operador de la mesa de KYC que dictaminó.
    revisado_por             UUID,
    revisado_en              TIMESTAMPTZ,
    enviado_en               TIMESTAMPTZ NOT NULL DEFAULT now(),
    creado_en                TIMESTAMPTZ NOT NULL DEFAULT now(),
    actualizado_en           TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_empresas_perfil_rfc UNIQUE (rfc),
    CONSTRAINT ck_empresas_perfil_partes CHECK (representante_cliente_id <> cliente_id),
    CONSTRAINT ck_empresas_perfil_poder CHECK (poder_fecha >= fecha_constitucion),
    CONSTRAINT ck_empresas_perfil_dictamen CHECK (
        (estado = 'EN_REVISION' AND revisado_por IS NULL AND revisado_en IS NULL AND motivo_rechazo IS NULL)
     OR (estado = 'VERIFICADA' AND revisado_por IS NOT NULL AND revisado_en IS NOT NULL AND motivo_rechazo IS NULL)
     OR (estado = 'RECHAZADA' AND revisado_por IS NOT NULL AND revisado_en IS NOT NULL AND motivo_rechazo IS NOT NULL))
);
CREATE INDEX ix_empresas_perfil_representante ON kyc.empresas_perfil (representante_cliente_id);
CREATE INDEX ix_empresas_perfil_revision ON kyc.empresas_perfil (enviado_en) WHERE estado = 'EN_REVISION';

-- Personas físicas que operan la tesorería de la empresa. El representante
-- legal es ADMIN_TESORERIA (es_representante); cada persona acepta o rechaza
-- su papel desde su propia sesión; la empresa lo revoca.
CREATE TABLE kyc.usuarios_empresa (
    id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id       UUID        NOT NULL REFERENCES kyc.empresas_perfil(cliente_id) ON DELETE RESTRICT,
    usuario_id       UUID        NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    rol              TEXT        NOT NULL CHECK (rol IN ('ADMIN_TESORERIA', 'OPERADOR_PAGOS', 'AUDITOR_EXTERNO')),
    es_representante BOOLEAN     NOT NULL DEFAULT FALSE,
    estado           TEXT        NOT NULL DEFAULT 'PENDIENTE'
                                 CHECK (estado IN ('PENDIENTE', 'ACTIVO', 'RECHAZADO', 'REVOCADO')),
    otorgado_por     UUID        NOT NULL REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    otorgado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
    respondido_en    TIMESTAMPTZ,
    revocado_por     UUID        REFERENCES kyc.clientes(id) ON DELETE RESTRICT,
    revocado_en      TIMESTAMPTZ,
    CONSTRAINT ck_usuarios_empresa_partes CHECK (usuario_id <> empresa_id),
    CONSTRAINT ck_usuarios_empresa_representante CHECK (NOT es_representante OR rol = 'ADMIN_TESORERIA'),
    CONSTRAINT ck_usuarios_empresa_estado CHECK (
        (estado = 'PENDIENTE' AND respondido_en IS NULL AND revocado_por IS NULL AND revocado_en IS NULL)
     OR (estado IN ('ACTIVO', 'RECHAZADO') AND respondido_en IS NOT NULL AND revocado_por IS NULL AND revocado_en IS NULL)
     OR (estado = 'REVOCADO' AND revocado_por IS NOT NULL AND revocado_en IS NOT NULL))
);
-- Un papel vigente por persona y empresa; un representante vigente por empresa.
CREATE UNIQUE INDEX ux_usuarios_empresa_vigente ON kyc.usuarios_empresa (empresa_id, usuario_id)
    WHERE estado IN ('PENDIENTE', 'ACTIVO');
CREATE UNIQUE INDEX ux_usuarios_empresa_representante ON kyc.usuarios_empresa (empresa_id)
    WHERE es_representante AND estado IN ('PENDIENTE', 'ACTIVO');
CREATE INDEX ix_usuarios_empresa_usuario ON kyc.usuarios_empresa (usuario_id) WHERE estado IN ('PENDIENTE', 'ACTIVO');

-- El papel de una persona en una empresa: TITULAR (la sesión de la propia
-- empresa), el rol de su papel ACTIVO, o NULL.
CREATE FUNCTION kyc.rol_en_empresa(p_empresa UUID, p_usuario UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN p_empresa IS NULL OR p_usuario IS NULL THEN NULL
        WHEN p_empresa = p_usuario AND EXISTS (SELECT 1 FROM kyc.empresas_perfil WHERE cliente_id = p_empresa) THEN 'TITULAR'
        ELSE (SELECT u.rol FROM kyc.usuarios_empresa u
               WHERE u.empresa_id = p_empresa AND u.usuario_id = p_usuario AND u.estado = 'ACTIVO')
    END
$$;
REVOKE ALL ON FUNCTION kyc.rol_en_empresa(UUID, UUID) FROM PUBLIC;

-- El expediente: de un cliente MORAL, con un representante persona física.
-- La empresa lo captura y lo corrige (sc_kyc): vuelve a la fila de revisión.
-- Lo dictamina un operador de la mesa de KYC (sc_kyc_verificador, con su
-- credencial en sc.operador_id, nunca la empresa ni su representante), sobre
-- los datos tal como se enviaron. VERIFICADA es final y exige al
-- representante aceptado y en condiciones de operar.
CREATE FUNCTION kyc.fn_empresa_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_operador UUID;
BEGIN
    IF (SELECT tipo_persona FROM kyc.clientes WHERE id = NEW.cliente_id) IS DISTINCT FROM 'MORAL' THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el expediente de empresa es de una persona moral' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT tipo_persona FROM kyc.clientes WHERE id = NEW.representante_cliente_id) IS DISTINCT FROM 'FISICA' THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el representante legal es una persona física con su propia bóveda'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.fecha_constitucion > current_date OR NEW.poder_fecha > current_date THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: las fechas del acta y del poder no son futuras' USING ERRCODE = 'check_violation';
    END IF;
    NEW.actualizado_en := now();
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'EN_REVISION' THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: un expediente nace en revisión' USING ERRCODE = 'check_violation';
        END IF;
        NEW.revisado_por   := NULL;
        NEW.revisado_en    := NULL;
        NEW.motivo_rechazo := NULL;
        NEW.enviado_en     := clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.cliente_id <> OLD.cliente_id THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el expediente no cambia de empresa' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.estado = 'VERIFICADA' THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: un expediente verificado no cambia (un cambio de representante o de datos '
                        'se tramita con la mesa de KYC)' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.estado = 'EN_REVISION' THEN
        -- Captura en revisión o corrección de un expediente rechazado: vuelve a la
        -- fila de revisión con una marca de envío nueva (un dictamen sobre el
        -- envío anterior ya no aplica).
        NEW.revisado_por   := NULL;
        NEW.revisado_en    := NULL;
        NEW.motivo_rechazo := NULL;
        NEW.enviado_en     := clock_timestamp();
        RETURN NEW;
    END IF;

    -- El dictamen.
    IF current_setting('role') NOT IN ('none', 'sc_kyc_verificador') THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el expediente lo dictamina la mesa de KYC' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.estado <> 'EN_REVISION' THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: solo se dictamina un expediente en revisión' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.rfc, NEW.razon_social, NEW.fecha_constitucion, NEW.acta_numero_escritura, NEW.acta_fedatario_nombre,
        NEW.acta_fedatario_numero, NEW.acta_entidad, NEW.folio_mercantil, NEW.representante_cliente_id,
        NEW.poder_numero_escritura, NEW.poder_fecha, NEW.enviado_en)
       IS DISTINCT FROM (OLD.rfc, OLD.razon_social, OLD.fecha_constitucion, OLD.acta_numero_escritura,
                         OLD.acta_fedatario_nombre, OLD.acta_fedatario_numero, OLD.acta_entidad, OLD.folio_mercantil,
                         OLD.representante_cliente_id, OLD.poder_numero_escritura, OLD.poder_fecha, OLD.enviado_en) THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el dictamen no cambia los datos del expediente' USING ERRCODE = 'check_violation';
    END IF;
    v_operador := nullif(current_setting('sc.operador_id', true), '')::uuid;
    IF v_operador IS NULL
       OR NOT EXISTS (SELECT 1 FROM kyc.credenciales WHERE cliente_id = v_operador AND rol = 'OPERADOR') THEN
        RAISE EXCEPTION 'SC_KYC_OPERADOR_INVALIDO: el dictamen de un expediente de empresa es de un operador'
            USING ERRCODE = 'check_violation';
    END IF;
    IF v_operador IN (NEW.cliente_id, NEW.representante_cliente_id) THEN
        RAISE EXCEPTION 'SC_KYC_AUTODICTAMEN: un operador no dictamina el expediente de su empresa'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.revisado_por := v_operador;
    NEW.revisado_en  := clock_timestamp();
    -- El motivo de un rechazo lo lee la empresa: la regla de las notas para el
    -- cliente (0025, completa en 0033), como el de una persona física (0032).
    IF NEW.estado = 'RECHAZADA' AND NOT ifpe.nota_neutral(NEW.motivo_rechazo) THEN
        RAISE EXCEPTION 'SC_KYC_MOTIVO: el motivo del rechazo del expediente de empresa % lo lee la empresa y no puede '
                        'nombrar la prevención de lavado de dinero', NEW.cliente_id;
    END IF;
    IF NEW.estado = 'VERIFICADA' THEN
        NEW.motivo_rechazo := NULL;
        IF NOT EXISTS (SELECT 1 FROM kyc.usuarios_empresa u
                        WHERE u.empresa_id = NEW.cliente_id AND u.usuario_id = NEW.representante_cliente_id
                          AND u.es_representante AND u.estado = 'ACTIVO') THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el representante legal no ha aceptado la representación'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NOT kyc.puede_operar(NEW.representante_cliente_id) THEN
            RAISE EXCEPTION 'SC_KYC_REQUERIDO: el representante legal debe tener su KYC verificado'
                USING ERRCODE = 'check_violation';
        END IF;
        IF (SELECT estatus_kyc NOT IN ('PENDIENTE', 'VERIFICADO') OR en_lista_bloqueadas
              FROM kyc.clientes WHERE id = NEW.cliente_id) THEN
            RAISE EXCEPTION 'SC_KYC_REQUERIDO: la cuenta de la empresa no está en condiciones de verificarse'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_empresas_perfil_coherente BEFORE INSERT OR UPDATE ON kyc.empresas_perfil
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_empresa_coherente();
CREATE TRIGGER trg_empresas_perfil_no_borrar BEFORE DELETE ON kyc.empresas_perfil
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Verificado el expediente, la cuenta de la empresa queda VERIFICADO con la
-- identidad comprobada (razón social, RFC y acta constitutiva), como la
-- biometría lo hace con una persona física (kyc.fn_sincronizar_cliente).
CREATE FUNCTION kyc.fn_empresa_verificada()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    UPDATE kyc.clientes
       SET estatus_kyc                = 'VERIFICADO',
           kyc_verificado_en          = NEW.revisado_en,
           nombre                     = NEW.razon_social,
           rfc                        = NEW.rfc,
           documento_identidad_tipo   = 'ACTA_CONSTITUTIVA',
           documento_identidad_numero = NEW.acta_numero_escritura
     WHERE id = NEW.cliente_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_empresas_perfil_verificada AFTER UPDATE OF estado ON kyc.empresas_perfil
    FOR EACH ROW WHEN (NEW.estado = 'VERIFICADA' AND OLD.estado <> 'VERIFICADA')
    EXECUTE FUNCTION kyc.fn_empresa_verificada();

-- El expediente biométrico (kyc.kyc_perfiles) es de personas físicas: el de una
-- persona moral no cambia de estado (se verifica con su expediente de empresa).
CREATE FUNCTION kyc.fn_perfil_persona_moral()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.estado_kyc IS DISTINCT FROM OLD.estado_kyc
       AND (SELECT tipo_persona FROM kyc.clientes WHERE id = NEW.cliente_id) = 'MORAL' THEN
        RAISE EXCEPTION 'SC_KYC_TRANSICION: una persona moral se verifica con su expediente de empresa'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_perfiles_persona_moral BEFORE UPDATE OF estado_kyc ON kyc.kyc_perfiles
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_perfil_persona_moral();

-- El espejo de la cuenta (0006): una persona moral está VERIFICADO con su
-- expediente de empresa VERIFICADA (su expediente biométrico sigue PENDIENTE).
CREATE OR REPLACE FUNCTION kyc.fn_verificar_espejo_kyc()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.clientes;
    e kyc.estado_kyc;
BEGIN
    SELECT * INTO c FROM kyc.clientes WHERE id = NEW.id;
    IF c.id IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT estado_kyc INTO e FROM kyc.kyc_perfiles WHERE cliente_id = NEW.id;
    IF e IS NULL OR NOT (c.estatus_kyc = e::text OR (c.estatus_kyc = 'SUSPENDIDO' AND e = 'RECHAZADO')
                         -- 0036
                         OR (c.tipo_persona = 'MORAL' AND c.estatus_kyc = 'VERIFICADO' AND e = 'PENDIENTE'
                             AND EXISTS (SELECT 1 FROM kyc.empresas_perfil x
                                          WHERE x.cliente_id = NEW.id AND x.estado = 'VERIFICADA'))) THEN
        RAISE EXCEPTION 'SC_KYC_ESPEJO: estatus_kyc % del cliente % no coincide con su expediente (%)',
            c.estatus_kyc, NEW.id, e;
    END IF;
    RETURN NULL;
END
$$;

-- Los papeles: los otorga la empresa (su propia sesión) a personas físicas;
-- el del representante nace con el expediente, los demás con la empresa
-- verificada. Aceptar exige el KYC de la persona; los estados finales no
-- cambian; el representante de una empresa verificada no se revoca aquí.
CREATE FUNCTION kyc.fn_usuario_empresa_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    e kyc.empresas_perfil%ROWTYPE;
BEGIN
    SELECT * INTO e FROM kyc.empresas_perfil WHERE cliente_id = NEW.empresa_id;
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'PENDIENTE' THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: un papel nace pendiente de aceptación' USING ERRCODE = 'check_violation';
        END IF;
        IF (SELECT tipo_persona FROM kyc.clientes WHERE id = NEW.usuario_id) IS DISTINCT FROM 'FISICA' THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: los usuarios de una empresa son personas físicas'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.otorgado_por <> NEW.empresa_id THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: los papeles los otorga la empresa' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.es_representante AND NEW.usuario_id <> e.representante_cliente_id THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el papel de representante es del representante del expediente'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NOT NEW.es_representante AND e.estado <> 'VERIFICADA' THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: la empresa delega su tesorería una vez verificada'
                USING ERRCODE = 'check_violation';
        END IF;
        NEW.otorgado_en := clock_timestamp();
        RETURN NEW;
    END IF;
    IF (NEW.empresa_id, NEW.usuario_id, NEW.rol, NEW.es_representante, NEW.otorgado_por, NEW.otorgado_en)
       IS DISTINCT FROM (OLD.empresa_id, OLD.usuario_id, OLD.rol, OLD.es_representante, OLD.otorgado_por, OLD.otorgado_en) THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: un papel no cambia de empresa, persona ni rol (se revoca y se otorga otro)'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.estado IN ('RECHAZADO', 'REVOCADO') OR NEW.estado = OLD.estado THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el papel ya está %', lower(OLD.estado) USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.estado IN ('ACTIVO', 'RECHAZADO') THEN
        IF OLD.estado <> 'PENDIENTE' THEN
            RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: solo se responde un papel pendiente' USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.estado = 'ACTIVO' AND NOT kyc.puede_operar(NEW.usuario_id) THEN
            RAISE EXCEPTION 'SC_KYC_REQUERIDO: aceptar un papel en una empresa exige el KYC verificado'
                USING ERRCODE = 'check_violation';
        END IF;
        NEW.respondido_en := clock_timestamp();
        RETURN NEW;
    END IF;
    -- REVOCADO: por la empresa; el representante de una empresa verificada no se revoca aquí.
    IF NEW.revocado_por IS DISTINCT FROM NEW.empresa_id THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: los papeles los revoca la empresa' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.es_representante AND e.estado = 'VERIFICADA' THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el cambio de representante legal se tramita con la mesa de KYC'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.revocado_en := clock_timestamp();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_usuarios_empresa_coherente BEFORE INSERT OR UPDATE ON kyc.usuarios_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_usuario_empresa_coherente();
CREATE TRIGGER trg_usuarios_empresa_no_borrar BEFORE DELETE ON kyc.usuarios_empresa
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE kyc.empresas_perfil IS
    'Expediente de una persona moral (0036): RFC de 12, razón social, acta constitutiva, folio mercantil y representante '
    'legal (persona física con su KYC). Lo dictamina un operador de la mesa de KYC; VERIFICADA es final y deja la '
    'cuenta de la empresa VERIFICADO.';
COMMENT ON TABLE kyc.usuarios_empresa IS
    'Papeles en la tesorería de una persona moral (0036): ADMIN_TESORERIA, OPERADOR_PAGOS, AUDITOR_EXTERNO. Los otorga '
    'y revoca la empresa; cada persona los acepta desde su sesión.';

-- Operar: el cliente con su KYC verificado (como hasta 0035) o, 0036, la persona moral con su expediente verificado y su representante legal.
CREATE OR REPLACE FUNCTION kyc.puede_operar(p_cliente uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
          FROM kyc.clientes c
          JOIN kyc.kyc_perfiles p ON p.cliente_id = c.id
         WHERE c.id = p_cliente
           AND c.estatus_kyc = 'VERIFICADO'
           AND p.estado_kyc = 'VERIFICADO'
           AND NOT c.en_lista_bloqueadas)
    -- 0036: una persona moral opera con su expediente de empresa verificado (su
    -- expediente biométrico no aplica) y su representante legal (persona física,
    -- con su KYC) aceptado y en condiciones de operar.
    OR EXISTS (
        SELECT 1
          FROM kyc.clientes c
          JOIN kyc.empresas_perfil e ON e.cliente_id = c.id
          JOIN kyc.usuarios_empresa u ON u.empresa_id = e.cliente_id AND u.usuario_id = e.representante_cliente_id
                                     AND u.es_representante AND u.estado = 'ACTIVO'
          JOIN kyc.clientes r ON r.id = e.representante_cliente_id
          JOIN kyc.kyc_perfiles rp ON rp.cliente_id = r.id
         WHERE c.id = p_cliente
           AND c.tipo_persona = 'MORAL'
           AND c.estatus_kyc = 'VERIFICADO'
           AND e.estado = 'VERIFICADA'
           AND NOT c.en_lista_bloqueadas
           AND r.tipo_persona = 'FISICA'
           AND r.estatus_kyc = 'VERIFICADO'
           AND rp.estado_kyc = 'VERIFICADO'
           AND NOT r.en_lista_bloqueadas)
$$;

-- -----------------------------------------------------------------------------
-- 19. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- sc_oro: el camino del oro. En la IFPE, lo mismo que las divisas.
GRANT USAGE ON SCHEMA nucleo, kyc, ifpe TO sc_oro;
GRANT SELECT ON kyc.clientes TO sc_oro;
GRANT SELECT, UPDATE (saldo_disponible) ON ifpe.cuentas TO sc_oro;
GRANT SELECT, UPDATE (saldo) ON ifpe.reserva_custodia TO sc_oro;
GRANT SELECT, INSERT ON ifpe.transacciones TO sc_oro;
GRANT EXECUTE ON FUNCTION ifpe.aml_evaluar(UUID, TEXT, TEXT, NUMERIC, UUID, TEXT, JSONB),
                          ifpe.aml_evaluar_oro(UUID, TEXT, TEXT, NUMERIC, UUID, TEXT, JSONB)
    TO sc_oro;
GRANT SELECT ON ifpe.precios_oro, ifpe.estado_reserva_oro, ifpe.ledger_oro_cabeza, ifpe.lingotes_fideicomiso,
                ifpe.tarifas_custodia, ifpe.pagos_oro_spei, kyc.lotes_fiscales_oro,
                -- El destino de una transferencia de oro se identifica por su CLABE, como en pesos.
                ifpe.clabes_asignadas
    TO sc_oro;
GRANT SELECT, UPDATE (saldo_mg) ON ifpe.reserva_oro TO sc_oro;
GRANT SELECT, INSERT (id, cliente_id) ON ifpe.cotizaciones_oro TO sc_oro;
GRANT SELECT, INSERT (id, cliente_id, cuenta_ifpe_id), UPDATE (saldo_mg) ON ifpe.cuentas_oro TO sc_oro;
GRANT SELECT, INSERT (id, tipo, cuenta_origen_id, cuenta_destino_id, reserva_oro_id, monto_mg, referencia_id,
                      clave_idempotencia)
    ON ifpe.transacciones_oro TO sc_oro;
GRANT SELECT, INSERT (id, cliente_id, cuenta_ifpe_id, cuenta_oro_id, cotizacion_id, sentido, motivo, precio, precio_medio,
                      diferencial_pb, monto_mxn, monto_mg, costo_diferencial, tx_ifpe_id, tx_oro_id, clave_idempotencia)
    ON ifpe.conversiones_oro TO sc_oro;
GRANT SELECT, INSERT (id, cliente_origen_id, cuenta_oro_origen_id, cliente_destino_id, cuenta_oro_destino_id, monto_mg,
                      precio_referencia, valor_mxn, concepto, tx_oro_id, clave_idempotencia)
    ON ifpe.transferencias_oro TO sc_oro;
GRANT SELECT, INSERT (id, cliente_id, cuenta_oro_id, periodo, dias, tarifa_id, tasa_anual_pb, saldo_promedio_mg,
                      comision_mg, cobrado_mg, condonado_mg, precio_referencia, valor_mxn, tx_oro_id)
    ON ifpe.cobros_custodia_oro TO sc_oro;
REVOKE ALL ON FUNCTION ifpe.precio_oro_vigente(), ifpe.comision_custodia_oro(UUID, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ifpe.precio_oro_vigente(), ifpe.comision_custodia_oro(UUID, DATE) TO sc_oro;

-- sc_ifpe: la orden SPEI que paga una venta de oro.
GRANT SELECT, INSERT (id, cliente_id, conversion_oro_id, spei_outbound_id, monto_pago, excedente_mxn)
    ON ifpe.pagos_oro_spei TO sc_ifpe;

-- El cliente lee el precio, la tarifa, su oro, sus cotizaciones, conversiones,
-- transferencias, cobros, pagos y lotes fiscales; no escribe nada.
GRANT SELECT ON ifpe.precios_oro, ifpe.tarifas_custodia, ifpe.cuentas_oro, ifpe.cotizaciones_oro, ifpe.conversiones_oro,
                ifpe.transferencias_oro, ifpe.transacciones_oro, ifpe.cobros_custodia_oro, ifpe.pagos_oro_spei,
                kyc.lotes_fiscales_oro, kyc.empresas_perfil, kyc.usuarios_empresa
    TO sc_cliente;
GRANT EXECUTE ON FUNCTION kyc.rol_en_empresa(UUID, UUID) TO sc_cliente, sc_kyc;

-- sc_kyc: el centro fiscal (lotes del oro y su contexto) y los expedientes de
-- empresa (la captura y los papeles); el dictamen es de sc_kyc_verificador.
GRANT SELECT ON kyc.lotes_fiscales_oro, ifpe.cuentas_oro, ifpe.conversiones_oro, ifpe.transferencias_oro,
                ifpe.cobros_custodia_oro, ifpe.pagos_oro_spei, ifpe.tarifas_custodia
    TO sc_kyc;
GRANT SELECT,
      INSERT (cliente_id, rfc, razon_social, fecha_constitucion, acta_numero_escritura, acta_fedatario_nombre,
              acta_fedatario_numero, acta_entidad, folio_mercantil, representante_cliente_id, poder_numero_escritura,
              poder_fecha),
      UPDATE (rfc, razon_social, fecha_constitucion, acta_numero_escritura, acta_fedatario_nombre, acta_fedatario_numero,
              acta_entidad, folio_mercantil, representante_cliente_id, poder_numero_escritura, poder_fecha, estado)
    ON kyc.empresas_perfil TO sc_kyc;
GRANT SELECT, INSERT (empresa_id, usuario_id, rol, es_representante, otorgado_por),
      UPDATE (estado, revocado_por)
    ON kyc.usuarios_empresa TO sc_kyc;
GRANT SELECT, UPDATE (estado, motivo_rechazo) ON kyc.empresas_perfil TO sc_kyc_verificador;
GRANT SELECT ON kyc.usuarios_empresa TO sc_kyc_verificador;

-- El auditor (Proof of Reserve, verificador de cadenas) lee todo y publica cortes.
GRANT SELECT ON ifpe.precios_oro, ifpe.reserva_oro, ifpe.reserva_oro_ledger, ifpe.estado_reserva_oro,
                ifpe.lingotes_fideicomiso, ifpe.cuentas_oro, ifpe.saldos_oro_ledger, ifpe.ledger_oro_cabeza,
                ifpe.transacciones_oro, ifpe.cotizaciones_oro, ifpe.conversiones_oro, ifpe.transferencias_oro,
                ifpe.pagos_oro_spei, ifpe.tarifas_custodia, ifpe.cobros_custodia_oro, ifpe.constancias_fideicomiso,
                kyc.lotes_fiscales_oro
    TO sc_auditor;
GRANT SELECT, INSERT ON ifpe.cortes_reserva_oro, ifpe.cortes_reserva_hojas_oro, ifpe.cortes_reserva_lingotes_oro
    TO sc_auditor;
REVOKE ALL ON FUNCTION ifpe.hash_inventario_lingotes(), ifpe.hash_inventario_corte(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ifpe.hash_inventario_lingotes(), ifpe.hash_inventario_corte(UUID) TO sc_auditor;

-- Las funciones internas no se llaman directamente.
REVOKE ALL ON FUNCTION ifpe.fn_movimiento_oro_explicado(), kyc.fn_lotes_cuadran(), ifpe.fn_lote_de_conversion_oro(),
                       ifpe.fn_lote_de_transferencia_oro(), ifpe.fn_lote_de_cobro_custodia(),
                       ifpe.fn_lote_de_movimiento_fisico(), ifpe.fn_validar_cobro_custodia(),
                       ifpe.fn_verificar_oro_corte(), kyc.fn_empresa_coherente(), kyc.fn_usuario_empresa_coherente(),
                       kyc.fn_empresa_verificada(), kyc.fn_perfil_persona_moral()
    FROM PUBLIC;

-- RLS: los demás roles ven lo que sus privilegios les dan; sc_cliente, solo lo suyo.
ALTER TABLE ifpe.cuentas_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.cuentas_oro USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.cuentas_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

ALTER TABLE ifpe.cotizaciones_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.cotizaciones_oro USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.cotizaciones_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

-- Convertir es operar: KYC verificado, como las divisas.
ALTER TABLE ifpe.conversiones_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY conversiones_lectura ON ifpe.conversiones_oro FOR SELECT USING (true);
CREATE POLICY conversiones_alta_con_kyc ON ifpe.conversiones_oro FOR INSERT WITH CHECK (kyc.puede_operar(cliente_id));
CREATE POLICY solo_del_cliente ON ifpe.conversiones_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

ALTER TABLE ifpe.transferencias_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.transferencias_oro USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.transferencias_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (nucleo.cliente_actual() IN (cliente_origen_id, cliente_destino_id))
    WITH CHECK (cliente_origen_id = nucleo.cliente_actual());

ALTER TABLE ifpe.transacciones_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.transacciones_oro USING (true) WITH CHECK (true);
-- El depósito y el retiro de lingotes son de la consola de operación (el dueño del esquema), nunca de la API.
CREATE POLICY tx_oro_sin_fisicos ON ifpe.transacciones_oro AS RESTRICTIVE FOR INSERT TO sc_oro
    WITH CHECK (tipo NOT IN ('DEPOSITO_ORO', 'RETIRO_ORO'));
CREATE POLICY solo_del_cliente ON ifpe.transacciones_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cuenta_origen_id IN (SELECT o.id FROM ifpe.cuentas_oro o WHERE o.cliente_id = nucleo.cliente_actual())
           OR cuenta_destino_id IN (SELECT o.id FROM ifpe.cuentas_oro o WHERE o.cliente_id = nucleo.cliente_actual()))
    WITH CHECK (false);

ALTER TABLE ifpe.cobros_custodia_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.cobros_custodia_oro USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.cobros_custodia_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false);

ALTER TABLE ifpe.pagos_oro_spei ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.pagos_oro_spei USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.pagos_oro_spei AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false);

ALTER TABLE kyc.lotes_fiscales_oro ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.lotes_fiscales_oro USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.lotes_fiscales_oro AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false);

-- Una empresa ve su expediente y sus papeles; una persona, las empresas en las
-- que tiene un papel (o la representación que se le pide) y el suyo; el
-- administrador y el auditor externo, los papeles de su empresa.
ALTER TABLE kyc.empresas_perfil ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.empresas_perfil USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.empresas_perfil AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual() OR representante_cliente_id = nucleo.cliente_actual()
           OR kyc.rol_en_empresa(cliente_id, nucleo.cliente_actual()) IS NOT NULL)
    WITH CHECK (false);

ALTER TABLE kyc.usuarios_empresa ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.usuarios_empresa USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.usuarios_empresa AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual() OR usuario_id = nucleo.cliente_actual()
           OR kyc.rol_en_empresa(empresa_id, nucleo.cliente_actual()) IN ('ADMIN_TESORERIA', 'AUDITOR_EXTERNO'))
    WITH CHECK (false);
