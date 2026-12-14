-- =============================================================================
--  Synthetic Capital — 0035: el RFC o CURP del titular en el CEP (STP)
-- =============================================================================
--
--  Cierra el riesgo residual 58 de 0034: la verificación de una CLABE compara
--  el nombre del titular que informa el banco receptor (el beneficiario del
--  CEP de Banxico) con el del expediente KYC, así que un homónimo exacto (otra
--  persona con el mismo nombre, titular de esa CLABE) pasaba. El CEP que
--  relaya el participante liquidador (STP) también puede traer el RFC o la
--  CURP del beneficiario (`rfcCurpBeneficiario`). Cuando el banco lo informa,
--  ahora tiene que ser el del cliente, además del nombre.
--
--  1. `ifpe.verificaciones_clabe.rfc_curp_devuelto` (el `returned_rfc_curp`
--     del requerimiento; en español como `titular_devuelto`, 0034): el RFC
--     (con o sin homoclave) o la CURP que informó el banco, ya normalizado
--     (mayúsculas, sin espacios ni guiones). NULL si no lo informó ("ND").
--     Solo con el titular, y como él se fija una sola vez, al terminar la
--     verificación desde ENVIADA.
--  2. `ifpe.rfc_curp_coincide(devuelto, rfc, curp)`: sin dato, o con un RFC
--     genérico (XAXX010101000, público en general; XEXX010101000,
--     extranjeros), no decide: TRUE, decide el nombre. De 18 caracteres, la
--     CURP del cliente; de 12 o 13, su RFC; de 9 o 10 (un RFC sin homoclave),
--     el inicio de su RFC, que tiene exactamente 3 más. Cualquier otra cosa,
--     o un dato que el expediente no tiene: FALSE (falla cerrado). La misma
--     regla está en backend/src/patrimonio/verificacion.rs, que la compara con
--     esta antes de decidir; tests/db/0035_stp_cep_rfc.sql y
--     backend/tests/vinculacion.rs comprueban que coinciden.
--  3. VERIFICADA exige el nombre (0034) y el RFC o CURP; RECHAZADA_TITULAR,
--     que falle alguno de los dos (un homónimo). La alta de una cuenta
--     vinculada VERIFICACION lo vuelve a exigir (un disparador más, después
--     del de 0016/0034).
--  4. Privilegios: sc_spei lo escribe (como el titular); el cliente no lo lee
--     (el centavo no es una consulta del RFC de nadie); el auditor, sí.
--
--  Las verificaciones y cuentas que ya existen no cambian: su RFC o CURP es
--  NULL, que no decide. Las que están en curso terminan con la regla nueva.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. La comparación del RFC o CURP
-- -----------------------------------------------------------------------------
CREATE FUNCTION ifpe.rfc_curp_coincide(p_devuelto TEXT, p_rfc TEXT, p_curp TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
    SELECT CASE
        WHEN p_devuelto IS NULL OR p_devuelto IN ('XAXX010101000', 'XEXX010101000') THEN TRUE
        WHEN char_length(p_devuelto) = 18 THEN p_devuelto = coalesce(p_curp, '')
        WHEN char_length(p_devuelto) IN (12, 13) THEN p_devuelto = coalesce(p_rfc, '')
        WHEN char_length(p_devuelto) IN (9, 10) THEN
            char_length(coalesce(p_rfc, '')) = char_length(p_devuelto) + 3 AND starts_with(p_rfc, p_devuelto)
        ELSE FALSE
    END
$$;

COMMENT ON FUNCTION ifpe.rfc_curp_coincide(TEXT, TEXT, TEXT) IS
    'El RFC o CURP que informa el banco es el del cliente (0035): sin dato o genérico no decide; CURP (18), RFC (12-13) o RFC sin homoclave (9-10) del expediente.';

-- -----------------------------------------------------------------------------
-- 2. La columna
-- -----------------------------------------------------------------------------
ALTER TABLE ifpe.verificaciones_clabe
    ADD COLUMN rfc_curp_devuelto VARCHAR(18),
    ADD CONSTRAINT ck_verificaciones_clabe_rfc_curp_formato CHECK (
        rfc_curp_devuelto ~ '^([A-ZÑ&]{3,4}[0-9]{6}([A-Z0-9]{3})?|[A-Z]{4}[0-9]{6}[HMX][A-Z]{5}[A-Z0-9][0-9])$'),
    ADD CONSTRAINT ck_verificaciones_clabe_rfc_curp_titular CHECK (
        rfc_curp_devuelto IS NULL OR titular_devuelto IS NOT NULL);

COMMENT ON COLUMN ifpe.verificaciones_clabe.rfc_curp_devuelto IS
    'RFC o CURP del titular según el banco receptor (CEP, 0035), normalizado; NULL si no lo informó. Nunca sale hacia el cliente.';

-- -----------------------------------------------------------------------------
-- 3. La máquina de estados (la de 0034 con el RFC o CURP)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ifpe.fn_transicion_verificacion_clabe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_nombre TEXT;
    v_rfc    TEXT;
    v_curp   TEXT;
BEGIN
    IF (NEW.id, NEW.cliente_id, NEW.clabe, NEW.banco, NEW.clave_rastreo, NEW.monto_centavos, NEW.fecha_solicitud,
        NEW.ordenante_nombre, NEW.ordenante_clabe, NEW.ordenante_rfc_curp, NEW.beneficiario_nombre, NEW.concepto,
        NEW.referencia_numerica, NEW.proveedor, NEW.sesion_id, NEW.ip, NEW.dispositivo, NEW.creado_en)
       IS DISTINCT FROM
       (OLD.id, OLD.cliente_id, OLD.clabe, OLD.banco, OLD.clave_rastreo, OLD.monto_centavos, OLD.fecha_solicitud,
        OLD.ordenante_nombre, OLD.ordenante_clabe, OLD.ordenante_rfc_curp, OLD.beneficiario_nombre, OLD.concepto,
        OLD.referencia_numerica, OLD.proveedor, OLD.sesion_id, OLD.ip, OLD.dispositivo, OLD.creado_en) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INMUTABLE: la orden del centavo % y quién la pidió no cambian',
            OLD.clave_rastreo;
    END IF;
    IF OLD.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA') THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_CERRADA: la verificación % ya terminó (%)', OLD.clave_rastreo, OLD.estado;
    END IF;
    IF NOT ((OLD.estado = 'PENDIENTE_ENVIO' AND NEW.estado IN ('PENDIENTE_ENVIO', 'ENVIADA', 'FALLIDA'))
            OR (OLD.estado = 'ENVIADA' AND NEW.estado IN ('ENVIADA', 'VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA'))) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_TRANSICION: la verificación % no pasa de % a %',
            OLD.clave_rastreo, OLD.estado, NEW.estado;
    END IF;
    -- Lo que informa el proveedor se fija una sola vez; los intentos solo suben.
    IF (OLD.id_proveedor IS NOT NULL AND NEW.id_proveedor IS DISTINCT FROM OLD.id_proveedor)
       OR (OLD.fecha_operacion IS NOT NULL AND NEW.fecha_operacion IS DISTINCT FROM OLD.fecha_operacion)
       OR (OLD.liquidada_en IS NOT NULL AND NEW.liquidada_en IS DISTINCT FROM OLD.liquidada_en)
       OR (OLD.causa_devolucion IS NOT NULL AND NEW.causa_devolucion IS DISTINCT FROM OLD.causa_devolucion)
       OR NEW.intentos_envio < OLD.intentos_envio THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INMUTABLE: el id del proveedor, la fecha de operación, la liquidación y la causa de devolución de % ya están fijados',
            OLD.clave_rastreo;
    END IF;
    -- Liquidado: solo un centavo que salió (ENVIADA). La hora la pone la base de datos.
    IF OLD.liquidada_en IS NULL AND NEW.liquidada_en IS NOT NULL THEN
        IF OLD.estado <> 'ENVIADA' THEN
            RAISE EXCEPTION 'SC_VERIFICACION_CLABE_TRANSICION: la verificación % no se liquida sin haberse enviado',
                OLD.clave_rastreo;
        END IF;
        NEW.liquidada_en := now();
    END IF;
    -- El titular que informa el banco se fija al terminar, desde ENVIADA.
    IF NEW.titular_devuelto IS DISTINCT FROM OLD.titular_devuelto
       AND NOT (OLD.estado = 'ENVIADA' AND NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA')) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INMUTABLE: el titular que informa el banco se fija al terminar la verificación %',
            OLD.clave_rastreo;
    END IF;
    -- Su RFC o CURP (0035), igual: con el titular, al terminar.
    IF NEW.rfc_curp_devuelto IS DISTINCT FROM OLD.rfc_curp_devuelto
       AND NOT (OLD.estado = 'ENVIADA' AND NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA')) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INMUTABLE: el RFC o CURP que informa el banco se fija al terminar la verificación %',
            OLD.clave_rastreo;
    END IF;
    IF NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR') THEN
        -- El CEP prueba la liquidación.
        IF NEW.liquidada_en IS NULL THEN
            NEW.liquidada_en := now();
        END IF;
        -- El titular es el cliente si coincide el nombre (0034) y, cuando el
        -- banco lo informa, el RFC o CURP de su expediente (0035): un
        -- homónimo exacto es RECHAZADA_TITULAR.
        SELECT concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno), c.rfc, c.curp
          INTO v_nombre, v_rfc, v_curp
          FROM kyc.clientes c WHERE c.id = NEW.cliente_id;
        IF NEW.titular_devuelto IS NULL
           OR (NEW.estado = 'VERIFICADA') IS DISTINCT FROM
              (ifpe.titular_coincide(NEW.titular_devuelto, v_nombre)
               AND ifpe.rfc_curp_coincide(NEW.rfc_curp_devuelto, v_rfc, v_curp)) THEN
            RAISE EXCEPTION 'SC_VERIFICACION_CLABE_TITULAR: VERIFICADA exige que el titular que informa el banco sea el cliente (su nombre y, si el banco lo informa, su RFC o CURP), y RECHAZADA_TITULAR que no lo sea (%)',
                OLD.clave_rastreo;
        END IF;
    END IF;
    IF NEW.estado = 'VERIFICADA' AND NEW.proveedor = 'simulada'
       AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_SIMULADA: el proveedor SPEI simulado solo verifica cuentas con MODO_DEMO';
    END IF;
    NEW.motivo_falla := nullif(btrim(NEW.motivo_falla), '');
    IF (NEW.estado = 'FALLIDA') IS DISTINCT FROM (NEW.motivo_falla IS NOT NULL) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_FALLA: una verificación FALLIDA lleva su motivo, y solo ella (%)',
            OLD.clave_rastreo;
    END IF;
    NEW.enviada_en := CASE WHEN OLD.estado = 'PENDIENTE_ENVIO' AND NEW.estado = 'ENVIADA' THEN now()
                           ELSE OLD.enviada_en END;
    NEW.verificada_en := CASE WHEN NEW.estado = 'VERIFICADA' THEN now() END;
    NEW.finalizada_en := CASE WHEN NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA') THEN now() END;
    NEW.actualizado_en := now();
    RETURN NEW;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. La alta de una cuenta vinculada lo vuelve a exigir
-- -----------------------------------------------------------------------------
-- Después de la revisión de 0016/0034 (los disparadores BEFORE corren en orden
-- alfabético): una cuenta VERIFICACION nace de una verificación cuyo RFC o
-- CURP según el banco es el del cliente.
CREATE FUNCTION ifpe.fn_validar_cuenta_vinculada_rfc_curp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.origen = 'VERIFICACION' AND NOT EXISTS (
        SELECT 1
          FROM ifpe.verificaciones_clabe v
          JOIN kyc.clientes c ON c.id = v.cliente_id
         WHERE v.id = NEW.verificacion_id AND v.cliente_id = NEW.cliente_id
           AND ifpe.rfc_curp_coincide(v.rfc_curp_devuelto, c.rfc, c.curp)) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_VERIFICACION: el RFC o CURP que informó el banco en la verificación no es el del cliente %',
            NEW.cliente_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_cuentas_vinculadas_validar_rfc_curp BEFORE INSERT ON ifpe.cuentas_vinculadas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_cuenta_vinculada_rfc_curp();

-- -----------------------------------------------------------------------------
-- 5. Privilegios
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION ifpe.fn_validar_cuenta_vinculada_rfc_curp() FROM PUBLIC;
-- sc_spei (despachador y webhooks firmados) lo registra con el titular. Los
-- que leen toda la tabla (sc_ifpe, sc_spei, sc_auditor) lo leen; el cliente
-- lee solo las columnas que 0034 le dio.
GRANT UPDATE (rfc_curp_devuelto) ON ifpe.verificaciones_clabe TO sc_spei;
