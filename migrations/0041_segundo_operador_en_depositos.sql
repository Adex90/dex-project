-- =============================================================================
-- 0041 · Un depósito capturado a mano lo aprueba otro operador (riesgo 74)
-- =============================================================================
--
--  Hasta aquí, un operador solo creaba pesos disponibles: capturaba un SPEI
--  recibido y se abonaba en ese momento. Ahora lo pide
--  (`ifpe.solicitudes_deposito`), no toca ningún saldo, y se abona cuando OTRO
--  operador lo aprueba, en la misma transacción que la aprobación.
--
--  Lo exige la base de datos: al COMMIT, un registro ABONADO de origen OPERADOR
--  debe ser el de una solicitud aprobada en esa transacción, por alguien que no
--  la pidió, con la misma identidad de pago, CLABE, cuenta y monto.
--
--  No cambia:
--    * lo que informa el proveedor (WEBHOOK) ni los depósitos simulados (DEMO);
--    * la devolución de una orden nuestra (DEVOLUCION_DE_ORDEN), que el
--      proveedor confirma en ese momento y nunca pasa del monto de la orden;
--    * los registros anteriores: el trigger solo mira los nuevos.
--
--  No depende de 0038, 0039 ni 0040 (en revisión): se aplica antes o después.
--  Solo una tabla vacía, funciones y triggers: no recorre el ledger (riesgo 11).

CREATE TABLE ifpe.solicitudes_deposito (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- El pago, como quedará en ifpe.spei_inbound.
    institucion_emisora CHAR(5) NOT NULL CHECK (institucion_emisora ~ '^[0-9]{5}$'),
    clave_rastreo       VARCHAR(30) NOT NULL CHECK (clave_rastreo ~ '^[A-Z0-9]{1,30}$'),
    fecha_operacion     DATE NOT NULL,
    receptor_clabe      CHAR(18) NOT NULL REFERENCES ifpe.clabes_asignadas (clabe) ON DELETE RESTRICT,
    cuenta_id           UUID NOT NULL REFERENCES ifpe.cuentas (id) ON DELETE RESTRICT,
    monto               NUMERIC(18, 8) NOT NULL CHECK (monto > 0 AND monto = round(monto, 2)),
    concepto            TEXT CHECK (length(concepto) <= 210),
    -- El abono previo parecido del que se declara distinto, con su motivo.
    distinto_de_tx      UUID REFERENCES ifpe.transacciones (id) ON DELETE RESTRICT,
    motivo_distinto     TEXT CHECK (length(btrim(motivo_distinto)) BETWEEN 5 AND 200),
    -- Quien lo captura.
    solicitada_por      UUID NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    solicitada_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
    estado              TEXT NOT NULL DEFAULT 'PENDIENTE'
                             CHECK (estado IN ('PENDIENTE', 'APROBADA', 'RECHAZADA', 'CANCELADA')),
    -- Quien lo aprueba o lo rechaza (otro operador), o lo cancela (quien lo pidió).
    decidida_por        UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    decidida_en         TIMESTAMPTZ,
    motivo_rechazo      TEXT CHECK (length(btrim(motivo_rechazo)) BETWEEN 5 AND 200),
    -- El abono que produjo.
    spei_inbound_id     UUID UNIQUE REFERENCES ifpe.spei_inbound (id) ON DELETE RESTRICT,

    CONSTRAINT ck_solicitudes_deposito_distinto CHECK ((distinto_de_tx IS NULL) = (motivo_distinto IS NULL)),
    CONSTRAINT ck_solicitudes_deposito_cierre CHECK (
        (estado = 'PENDIENTE') = (decidida_por IS NULL) AND (decidida_por IS NULL) = (decidida_en IS NULL)
        AND (estado = 'APROBADA') = (spei_inbound_id IS NOT NULL)
        AND (estado = 'RECHAZADA') = (motivo_rechazo IS NOT NULL)),
    CONSTRAINT ck_solicitudes_deposito_cuatro_ojos CHECK (
        CASE estado WHEN 'PENDIENTE' THEN true
                    WHEN 'CANCELADA' THEN decidida_por = solicitada_por
                    ELSE decidida_por <> solicitada_por END)
);
-- Un pago tiene a lo más una solicitud por decidir.
CREATE UNIQUE INDEX ux_solicitudes_deposito_pendiente
    ON ifpe.solicitudes_deposito (institucion_emisora, clave_rastreo, fecha_operacion) WHERE estado = 'PENDIENTE';
CREATE INDEX ix_solicitudes_deposito_lista ON ifpe.solicitudes_deposito (solicitada_en DESC);
COMMENT ON TABLE ifpe.solicitudes_deposito IS
    'SPEI recibidos que un operador captura a mano y otro aprueba (0041). Hasta la aprobación no hay abono. Lo pedido no '
    'cambia y se decide una sola vez.';

-- Quien pide o decide es un operador, y nunca el dueño de la cuenta que recibe.
CREATE FUNCTION ifpe.exigir_operador_de_deposito(p_operador UUID, p_cuenta UUID) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM kyc.credenciales WHERE cliente_id = p_operador AND rol = 'OPERADOR') THEN
        RAISE EXCEPTION 'SC_DEPOSITO_NO_AUTORIZADO: un depósito lo captura y lo decide un operador'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.cuentas WHERE id = p_cuenta AND cliente_id = p_operador) THEN
        RAISE EXCEPTION 'SC_DEPOSITO_PROPIO: un operador no captura ni aprueba depósitos a su propia cuenta'
            USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- Nace PENDIENTE; lo pedido no cambia y se decide una sola vez.
CREATE FUNCTION ifpe.fn_proteger_solicitud_deposito() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_cambian CONSTANT TEXT[] := ARRAY['estado', 'decidida_por', 'decidida_en', 'motivo_rechazo', 'spei_inbound_id'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'PENDIENTE' THEN
            RAISE EXCEPTION 'SC_DEPOSITO_INMUTABLE: una solicitud nace PENDIENTE' USING ERRCODE = 'restrict_violation';
        END IF;
        PERFORM ifpe.exigir_operador_de_deposito(NEW.solicitada_por, NEW.cuenta_id);
        IF NOT EXISTS (SELECT 1 FROM ifpe.clabes_asignadas
                        WHERE clabe = NEW.receptor_clabe AND cuenta_id = NEW.cuenta_id AND activa) THEN
            RAISE EXCEPTION 'SC_SPEI_DESCUADRE: la cuenta de la solicitud no es dueña de la CLABE';
        END IF;
        NEW.solicitada_en := now();
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.estado <> 'PENDIENTE' OR NEW.estado = 'PENDIENTE'
       OR (to_jsonb(NEW) - c_cambian) IS DISTINCT FROM (to_jsonb(OLD) - c_cambian) THEN
        RAISE EXCEPTION 'SC_DEPOSITO_INMUTABLE: una solicitud no cambia y se decide una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    PERFORM ifpe.exigir_operador_de_deposito(NEW.decidida_por, NEW.cuenta_id);
    IF (NEW.decidida_por = OLD.solicitada_por) <> (NEW.estado = 'CANCELADA') THEN
        RAISE EXCEPTION 'SC_DEPOSITO_CUATRO_OJOS: quien captura un depósito solo puede cancelarlo; lo aprueba o lo rechaza otro operador'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.decidida_en := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_solicitudes_deposito_proteger BEFORE INSERT OR UPDATE OR DELETE ON ifpe.solicitudes_deposito
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_proteger_solicitud_deposito();
CREATE TRIGGER trg_solicitudes_deposito_no_truncate BEFORE TRUNCATE ON ifpe.solicitudes_deposito
    FOR EACH STATEMENT EXECUTE FUNCTION ifpe.fn_proteger_solicitud_deposito();
-- La misma regla que en spei_inbound (0008), desde que se pide: el abono previo
-- es de la misma cuenta, monto y clave de rastreo.
CREATE TRIGGER trg_solicitudes_deposito_distinto AFTER INSERT ON ifpe.solicitudes_deposito
    FOR EACH ROW WHEN (NEW.distinto_de_tx IS NOT NULL) EXECUTE FUNCTION ifpe.fn_verificar_spei_distinto();

-- Al COMMIT: el abono de una captura y su aprobación son la misma transacción y el mismo pago.
CREATE FUNCTION ifpe.fn_verificar_deposito_aprobado() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_abono  UUID := CASE TG_TABLE_NAME WHEN 'spei_inbound' THEN (to_jsonb(NEW) ->> 'id')::uuid
                                        ELSE (to_jsonb(NEW) ->> 'spei_inbound_id')::uuid END;
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM ifpe.spei_inbound s JOIN ifpe.solicitudes_deposito d ON d.spei_inbound_id = s.id
         WHERE s.id = v_abono AND s.xmin = d.xmin
           AND s.origen = 'OPERADOR' AND s.estado = 'ABONADO' AND d.estado = 'APROBADA'
           AND s.registrado_por = d.solicitada_por AND d.decidida_por <> d.solicitada_por
           AND (s.institucion_emisora, s.clave_rastreo, s.fecha_operacion, s.receptor_clabe::text, s.cuenta_id, s.monto)
             = (d.institucion_emisora, d.clave_rastreo, d.fecha_operacion, d.receptor_clabe::text, d.cuenta_id, d.monto)
           AND s.distinto_de_tx IS NOT DISTINCT FROM d.distinto_de_tx) THEN
        RAISE EXCEPTION 'SC_DEPOSITO_SIN_APROBACION: un depósito capturado a mano se abona al aprobarlo otro operador';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_spei_inbound_segundo_operador
    AFTER INSERT ON ifpe.spei_inbound
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.origen = 'OPERADOR' AND NEW.estado = 'ABONADO')
    EXECUTE FUNCTION ifpe.fn_verificar_deposito_aprobado();
CREATE CONSTRAINT TRIGGER trg_solicitudes_deposito_abono
    AFTER UPDATE ON ifpe.solicitudes_deposito
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.estado = 'APROBADA')
    EXECUTE FUNCTION ifpe.fn_verificar_deposito_aprobado();

REVOKE ALL ON FUNCTION ifpe.exigir_operador_de_deposito(UUID, UUID), ifpe.fn_proteger_solicitud_deposito(),
                       ifpe.fn_verificar_deposito_aprobado() FROM PUBLIC;
GRANT SELECT ON ifpe.solicitudes_deposito TO sc_spei, sc_auditor;
GRANT INSERT (institucion_emisora, clave_rastreo, fecha_operacion, receptor_clabe, cuenta_id, monto, concepto,
              distinto_de_tx, motivo_distinto, solicitada_por)
    ON ifpe.solicitudes_deposito TO sc_spei;
GRANT UPDATE (estado, decidida_por, motivo_rechazo, spei_inbound_id) ON ifpe.solicitudes_deposito TO sc_spei;
