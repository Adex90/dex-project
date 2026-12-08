-- =============================================================================
--  Synthetic Capital — 0032: la consola de operaciones (bitácora del personal
--  en las aclaraciones SPEI; motivo neutral en el rechazo KYC)
-- =============================================================================
--
--  La consola de operaciones (`/admin/operaciones`) trabaja dos colas que la
--  API del operador ya tenía: los expedientes KYC en revisión (0006, 0017) y
--  las aclaraciones SPEI (0025). El dictamen KYC ya deja a su operador en
--  `kyc.kyc_historial`; una aclaración no: la bitácora del cliente
--  (`kyc.eventos_autenticacion`) guarda cada paso sin la sesión, la IP ni el
--  dispositivo del personal (el cliente no los ve), y nadie podía decir qué
--  operador la revisó o la cerró, ni qué nota puso en cada paso.
--
--  1. `ifpe.aclaraciones_pasos`: la bitácora del personal, inmutable. Un
--     renglón por paso (abrirla y cada cambio de estado) con el estado
--     anterior y el nuevo, la nota vigente después del paso, el operador y el
--     rol de la base de datos. La escribe solo un trigger (SECURITY DEFINER):
--     ningún rol de la aplicación la inserta, la cambia ni la borra.
--  2. El operador: la transacción del operador SPEI (sc_spei) lo declara en
--     `sc.operador_id`, como el dictamen KYC (0006). Un cambio de estado de
--     sc_spei sin un OPERADOR declarado se rechaza
--     (SC_ACLARACION_SIN_OPERADOR). El dueño del esquema (un DBA, por el
--     acceso de emergencia) queda con su usuario y sin operador.
--  3. Los pasos que ya existían salen de la bitácora del cliente, sin
--     operador ni nota intermedia (no se registraban).
--  4. La leen el operador SPEI (la consola) y el auditor. El cliente sigue
--     viendo sus pasos en su propia bitácora, sin el personal.
--  5. El motivo con que un operador rechaza un expediente KYC lo lee el
--     cliente (su expediente, el asistente de verificación): cumple la misma
--     regla que la nota de una aclaración (`ifpe.nota_neutral`) o se rechaza
--     (SC_KYC_MOTIVO). Los rechazos sin operador (el proveedor biométrico,
--     con textos fijos del backend; el dueño del esquema) no cambian.
--
--  La regla de la nota para el cliente (`ifpe.nota_neutral`, 0025) no cambia.
--
--  Rollback: las tablas y funciones nuevas no tienen dependientes; ver
--  DEPLOYMENT.md.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. El operador de la transacción
-- -----------------------------------------------------------------------------
-- El OPERADOR que la transacción declaró en sc.operador_id; NULL si no declaró
-- ninguno o si el declarado no es un OPERADOR. Lee las credenciales: SECURITY
-- DEFINER, sin dar esa lectura a quien cambia la aclaración.
CREATE FUNCTION ifpe.operador_declarado() RETURNS UUID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_texto TEXT := nullif(current_setting('sc.operador_id', true), '');
    v_id    UUID;
BEGIN
    IF v_texto IS NULL
       OR v_texto !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RETURN NULL;
    END IF;
    v_id := v_texto::uuid;
    IF EXISTS (SELECT 1 FROM kyc.credenciales WHERE cliente_id = v_id AND rol = 'OPERADOR') THEN
        RETURN v_id;
    END IF;
    RETURN NULL;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. La bitácora del personal
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.aclaraciones_pasos (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    aclaracion_id   UUID NOT NULL REFERENCES ifpe.aclaraciones_spei (id) ON DELETE RESTRICT,
    -- NULL en el paso que la abrió.
    estado_anterior TEXT CONSTRAINT ck_pasos_estado_anterior CHECK (estado_anterior IN ('ABIERTA', 'EN_REVISION')),
    estado_nuevo    TEXT NOT NULL CONSTRAINT ck_pasos_estado_nuevo CHECK (estado_nuevo IN (
                        'ABIERTA', 'EN_REVISION', 'RESUELTA', 'RECHAZADA')),
    -- La nota para el cliente después del paso (la de la aclaración).
    nota            TEXT,
    -- El OPERADOR que dio el paso; NULL al abrirla (el cliente), en un paso
    -- del dueño del esquema o en uno anterior a esta migración.
    operador_id     UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- El rol de la transacción (sc_ifpe, sc_spei) o, sin uno, el usuario de
    -- la sesión (el dueño del esquema).
    rol             TEXT NOT NULL,
    ocurrido_en     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT ck_pasos_apertura CHECK ((estado_anterior IS NULL) = (estado_nuevo = 'ABIERTA'))
);
CREATE INDEX ix_aclaraciones_pasos ON ifpe.aclaraciones_pasos (aclaracion_id, id);

COMMENT ON TABLE ifpe.aclaraciones_pasos IS
    'Bitácora del personal de las aclaraciones SPEI (0032): cada paso con su operador, su rol y la nota; inmutable.';

-- Nada se cambia ni se borra.
CREATE TRIGGER trg_aclaraciones_pasos_inmutable BEFORE UPDATE OR DELETE ON ifpe.aclaraciones_pasos
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_aclaraciones_pasos_no_truncate BEFORE TRUNCATE ON ifpe.aclaraciones_pasos
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Cada paso, en la misma transacción que el cambio: si el cambio no llega al
-- COMMIT, su paso tampoco. Corre después de los triggers de 0025 (orden
-- alfabético), con la aclaración ya validada.
CREATE FUNCTION ifpe.fn_registrar_paso_aclaracion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    -- El rol de la transacción (SET LOCAL ROLE); 'none' sin uno.
    v_rol      TEXT := nullif(current_setting('role'), 'none');
    v_operador UUID;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.estado IS NOT DISTINCT FROM OLD.estado THEN
            RETURN NULL;
        END IF;
        v_operador := ifpe.operador_declarado();
        IF v_rol = 'sc_spei' AND v_operador IS NULL THEN
            RAISE EXCEPTION 'SC_ACLARACION_SIN_OPERADOR: el cambio de la aclaración % no declara a su operador',
                NEW.numero;
        END IF;
    END IF;
    INSERT INTO ifpe.aclaraciones_pasos (aclaracion_id, estado_anterior, estado_nuevo, nota, operador_id, rol)
    VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.estado END, NEW.estado, NEW.nota_resolucion, v_operador,
            coalesce(v_rol, session_user));
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_aclaraciones_e_pasos AFTER INSERT OR UPDATE OF estado ON ifpe.aclaraciones_spei
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_registrar_paso_aclaracion();

-- -----------------------------------------------------------------------------
-- 3. Los pasos que ya existían, de la bitácora del cliente
-- -----------------------------------------------------------------------------
-- Un evento por folio y estado (ux_eventos_autenticacion_aclaracion, 0025), en
-- el orden en que ocurrieron; la nota solo se conoce en el cierre.
INSERT INTO ifpe.aclaraciones_pasos (aclaracion_id, estado_anterior, estado_nuevo, nota, operador_id, rol, ocurrido_en)
SELECT a.id,
       lag(substr(e.evento, 17)) OVER (PARTITION BY a.id ORDER BY e.id),
       substr(e.evento, 17),
       CASE WHEN substr(e.evento, 17) IN ('RESUELTA', 'RECHAZADA') THEN a.nota_resolucion END,
       NULL,
       e.registrado_por,
       e.ocurrido_en
  FROM kyc.eventos_autenticacion e
  JOIN ifpe.aclaraciones_spei a ON a.cliente_id = e.cliente_id AND a.numero::text = e.detalle
 WHERE e.evento LIKE 'ACLARACION\_SPEI\_%'
 ORDER BY e.id;

-- -----------------------------------------------------------------------------
-- 4. El motivo del rechazo KYC de un operador lo lee el cliente
-- -----------------------------------------------------------------------------
-- Corre después de trg_perfiles_proteger (orden alfabético), con la
-- transición ya validada. Solo con un operador declarado (el dictamen de la
-- consola, `kyc::dictamen`); SECURITY DEFINER para llamar a la regla de 0025
-- sin dar a sc_kyc_verificador el esquema ifpe.
CREATE FUNCTION kyc.fn_motivo_rechazo_neutral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF nullif(current_setting('sc.operador_id', true), '') IS NOT NULL
       AND NOT ifpe.nota_neutral(NEW.motivo_rechazo) THEN
        RAISE EXCEPTION 'SC_KYC_MOTIVO: el motivo del rechazo del expediente % lo lee el cliente y no puede nombrar la prevención de lavado de dinero',
            NEW.cliente_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_perfiles_zz_motivo_neutral BEFORE UPDATE OF estado_kyc, motivo_rechazo ON kyc.kyc_perfiles
    FOR EACH ROW
    WHEN (NEW.estado_kyc = 'RECHAZADO' AND NEW.motivo_rechazo IS NOT NULL
          AND NEW.motivo_rechazo IS DISTINCT FROM OLD.motivo_rechazo)
    EXECUTE FUNCTION kyc.fn_motivo_rechazo_neutral();

-- -----------------------------------------------------------------------------
-- 5. Permisos
-- -----------------------------------------------------------------------------
REVOKE ALL ON ifpe.aclaraciones_pasos FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.operador_declarado() FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_registrar_paso_aclaracion() FROM PUBLIC;
REVOKE ALL ON FUNCTION kyc.fn_motivo_rechazo_neutral() FROM PUBLIC;
GRANT SELECT ON ifpe.aclaraciones_pasos TO sc_spei, sc_auditor;
