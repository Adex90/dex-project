-- =============================================================================
-- 0039 · La consola registra el oro con cuatro ojos, los documentos y el cambio
--        de representante de una empresa, y los contratos por aceptar
-- =============================================================================
--
--  1. Un candado entre lingotes y compras (riesgo 62). La base de datos compara
--     el oro de los clientes con los lingotes al COMMIT, sin bloquear: un retiro
--     a la vez que una compra podía dejar oro sin lingote. Ahora cada lingote que
--     entra o sale escribe el renglón de su fideicomiso, el que bloquea una
--     compra: van una después de la otra, también si el SQL se escribe a mano.
--  2. Altas y retiros de lingotes y constancias de la fiduciaria, desde la
--     consola (`ifpe.solicitudes_custodia_oro`): un operador los pide y otro los
--     aprueba. Aprobar y registrar son una sola transacción, que solo confirma si
--     el inventario que queda es el que se revisó (el hash SC-POR-v1:lingotes, que
--     no cambia). Ningún rol de la aplicación escribe los lingotes directamente:
--     lo hacen estas funciones, con el rol nuevo `sc_custodia`.
--  3. Los documentos de una empresa (riesgo 68, `kyc.documentos_empresa`): tipo,
--     nombre, formato, tamaño, SHA-256 y la clave con la que se guardan. Nunca el
--     archivo. Solo altas.
--  4. El cambio de representante legal de una empresa verificada
--     (`kyc.cambios_representante`): lo pide la empresa con el poder nuevo, lo
--     acepta la persona, lo revisa un operador y lo aprueba OTRO. Guarda a quién
--     releva y con qué poder; los papeles anteriores quedan REVOCADO, no se borran.
--  5. Los contratos vigentes que un cliente no ha aceptado (riesgo 72,
--     `kyc.contratos_pendientes`). Si se exigen lo decide el backend
--     (CONTRATOS_EXIGIR_ACEPTACION, apagado por omisión).
--
--  Cada paso de 2 y 4 queda en `nucleo.pasos_cuatro_ojos`, inmutable.
--  No recorre ni reescribe ninguna tabla del ledger: columnas nuevas sin valor,
--  tablas vacías y funciones (riesgo 11).

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sc_custodia') THEN
        CREATE ROLE sc_custodia NOLOGIN;
    END IF;
    EXECUTE format('GRANT sc_custodia TO %I', current_user);
END
$$;

-- -----------------------------------------------------------------------------
-- 1. La bitácora de cada paso
-- -----------------------------------------------------------------------------
CREATE TABLE nucleo.pasos_cuatro_ojos (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    asunto       TEXT        NOT NULL CHECK (asunto IN ('CUSTODIA_ORO', 'REPRESENTANTE')),
    solicitud_id UUID        NOT NULL,
    paso         TEXT        NOT NULL CHECK (paso IN ('SOLICITADA', 'ACEPTADA', 'DECLINADA', 'REVISADA', 'EJECUTADA',
                                                      'RECHAZADA', 'CANCELADA', 'VENCIDA')),
    -- Quién y desde qué sesión; una que venció no la cierra nadie.
    persona_id   UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_id    UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    -- SHA-256 de lo que se pidió, en cada paso el mismo.
    huella       CHAR(64)    NOT NULL,
    ocurrido_en  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_pasos_cuatro_ojos_quien CHECK ((paso = 'VENCIDA') = (persona_id IS NULL AND sesion_id IS NULL))
);
CREATE INDEX ix_pasos_cuatro_ojos_solicitud ON nucleo.pasos_cuatro_ojos (solicitud_id, id);
CREATE TRIGGER trg_pasos_cuatro_ojos_inmutable BEFORE UPDATE OR DELETE ON nucleo.pasos_cuatro_ojos
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_pasos_cuatro_ojos_no_truncate BEFORE TRUNCATE ON nucleo.pasos_cuatro_ojos
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
COMMENT ON TABLE nucleo.pasos_cuatro_ojos IS
    'Cada paso de una solicitud de cuatro ojos (0039): registros del oro en custodia y cambios de representante. Quién, '
    'desde qué sesión, cuándo y sobre qué huella. Inmutable; la escriben los triggers.';

-- Un operador con su segundo factor, desde su propia sesión vigente; con
-- `p_reforzada`, además, con su ventana de verificación reforzada abierta.
CREATE FUNCTION kyc.exigir_operador(p_operador UUID, p_sesion UUID, p_reforzada BOOLEAN) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM kyc.credenciales WHERE cliente_id = p_operador AND rol = 'OPERADOR' AND mfa_enabled)
       OR NOT EXISTS (SELECT 1 FROM kyc.sesiones s WHERE s.id = p_sesion AND s.cliente_id = p_operador
                         AND s.revocada_en IS NULL AND s.expira_en > now()) THEN
        RAISE EXCEPTION 'SC_OPERADOR_NO_AUTORIZADO: lo hace un operador desde su propia sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF p_reforzada AND kyc.sesion_con_ventana(p_operador, p_sesion) IS NOT TRUE THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: confirma tu identidad para continuar' USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Lo que se registra del oro en custodia
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.solicitudes_custodia_oro (
    id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    reserva_oro_id     UUID        NOT NULL REFERENCES ifpe.reserva_oro (id) ON DELETE RESTRICT,
    tipo               TEXT        NOT NULL CHECK (tipo IN ('ALTA_LINGOTES', 'RETIRO_LINGOTES', 'CONSTANCIA')),
    -- Lo que se registra, tal cual; los pesos, como texto.
    carga              JSONB       NOT NULL,
    -- El hash SC-POR-v1:lingotes de todo el inventario con el cambio hecho.
    hash_inventario    CHAR(64)    NOT NULL CHECK (hash_inventario ~ '^[0-9a-f]{64}$'),
    -- SHA-256 del fideicomiso, el tipo, la carga y el inventario: lo calcula la base de datos.
    huella             CHAR(64)    NOT NULL,
    clave_idempotencia TEXT        NOT NULL UNIQUE CHECK (length(clave_idempotencia) BETWEEN 1 AND 200),
    -- Quien la hizo (maker).
    creada_por         UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_creacion_id UUID        NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    creada_en          TIMESTAMPTZ NOT NULL,
    -- Pasada esta hora ya no se aprueba.
    expira_en          TIMESTAMPTZ NOT NULL,
    estado             TEXT        NOT NULL DEFAULT 'PENDIENTE'
                                   CHECK (estado IN ('PENDIENTE', 'EJECUTADA', 'RECHAZADA', 'CANCELADA')),
    -- Quien la aprobó o la rechazó (checker), o la canceló (el maker).
    cerrada_por        UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_cierre_id   UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    cerrada_en         TIMESTAMPTZ,
    motivo             TEXT        CHECK (char_length(motivo) BETWEEN 3 AND 300 AND motivo = btrim(motivo)
                                          AND motivo !~ '[[:cntrl:]]'),
    CONSTRAINT ck_custodia_oro_cuatro_ojos CHECK (
        CASE estado WHEN 'PENDIENTE' THEN cerrada_por IS NULL
                    WHEN 'CANCELADA' THEN cerrada_por = creada_por
                    ELSE cerrada_por <> creada_por AND sesion_cierre_id <> sesion_creacion_id END),
    CONSTRAINT ck_custodia_oro_cierre CHECK (
        (estado = 'PENDIENTE') = (cerrada_por IS NULL)
        AND (cerrada_por IS NULL) = (cerrada_en IS NULL) AND (cerrada_por IS NULL) = (sesion_cierre_id IS NULL)),
    CONSTRAINT ck_custodia_oro_motivo CHECK ((estado = 'RECHAZADA') = (motivo IS NOT NULL)),
    CONSTRAINT ck_custodia_oro_vigencia CHECK (expira_en > creada_en),
    CONSTRAINT ck_custodia_oro_carga CHECK (
        jsonb_typeof(carga) = 'object'
        AND CASE tipo
                WHEN 'CONSTANCIA' THEN carga ?& ARRAY['fecha_constancia', 'num_lingotes', 'peso_fino_total_mg',
                                                      'hash_inventario', 'documento_sha256', 'referencia_documento']
                ELSE coalesce(jsonb_typeof(carga -> 'lingotes') = 'array'
                              AND jsonb_array_length(carga -> 'lingotes') BETWEEN 1 AND 200, false)
            END)
);
CREATE INDEX ix_custodia_oro_lista ON ifpe.solicitudes_custodia_oro (creada_en DESC);
COMMENT ON TABLE ifpe.solicitudes_custodia_oro IS
    'Altas y retiros de lingotes y constancias de la fiduciaria que un operador pide y otro aprueba (0039), con la copia '
    'inmutable de lo que se registra, su SHA-256 y el hash del inventario que debe quedar.';

CREATE FUNCTION ifpe.huella_custodia_oro(p_reserva UUID, p_tipo TEXT, p_carga JSONB, p_hash TEXT) RETURNS CHAR(64)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT nucleo.sha256_hex(jsonb_build_object('fideicomiso', p_reserva, 'tipo', p_tipo, 'carga', p_carga,
                                                'inventario', p_hash)::text)
$$;

-- Nace PENDIENTE, con su huella y 72 horas, y se cierra una sola vez. Cada paso, a la bitácora.
CREATE FUNCTION ifpe.fn_proteger_custodia_oro() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_cambian CONSTANT TEXT[] := ARRAY['estado', 'cerrada_por', 'sesion_cierre_id', 'cerrada_en', 'motivo'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'PENDIENTE' THEN
            RAISE EXCEPTION 'SC_CUSTODIA_ORO_INMUTABLE: una solicitud nace PENDIENTE' USING ERRCODE = 'restrict_violation';
        END IF;
        NEW.creada_en := clock_timestamp();
        NEW.expira_en := NEW.creada_en + interval '72 hours';
        NEW.huella := ifpe.huella_custodia_oro(NEW.reserva_oro_id, NEW.tipo, NEW.carga, NEW.hash_inventario);
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.estado <> 'PENDIENTE' OR NEW.estado = 'PENDIENTE'
       OR (to_jsonb(NEW) - c_cambian) IS DISTINCT FROM (to_jsonb(OLD) - c_cambian) THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_INMUTABLE: una solicitud no cambia y se decide una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.estado = 'EJECUTADA' AND OLD.expira_en <= clock_timestamp() THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_VENCIDA: la solicitud venció; revisa el cambio y pídelo otra vez'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.cerrada_en := clock_timestamp();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_custodia_oro_proteger BEFORE INSERT OR UPDATE OR DELETE ON ifpe.solicitudes_custodia_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_proteger_custodia_oro();
CREATE TRIGGER trg_custodia_oro_no_truncate BEFORE TRUNCATE ON ifpe.solicitudes_custodia_oro
    FOR EACH STATEMENT EXECUTE FUNCTION ifpe.fn_proteger_custodia_oro();

CREATE FUNCTION ifpe.fn_paso_custodia_oro() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO nucleo.pasos_cuatro_ojos (asunto, solicitud_id, paso, persona_id, sesion_id, huella)
    VALUES ('CUSTODIA_ORO', NEW.id, CASE NEW.estado WHEN 'PENDIENTE' THEN 'SOLICITADA' ELSE NEW.estado END,
            coalesce(NEW.cerrada_por, NEW.creada_por), coalesce(NEW.sesion_cierre_id, NEW.sesion_creacion_id), NEW.huella);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_custodia_oro_pasos AFTER INSERT OR UPDATE OF estado ON ifpe.solicitudes_custodia_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_paso_custodia_oro();

-- De qué solicitud salió cada registro. NULL: lo escribió el dueño del esquema.
ALTER TABLE ifpe.lingotes_fideicomiso
    ADD COLUMN solicitud_alta_id   UUID REFERENCES ifpe.solicitudes_custodia_oro (id) ON DELETE RESTRICT,
    ADD COLUMN solicitud_retiro_id UUID REFERENCES ifpe.solicitudes_custodia_oro (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.constancias_fideicomiso
    ADD COLUMN solicitud_id UUID REFERENCES ifpe.solicitudes_custodia_oro (id) ON DELETE RESTRICT;
COMMENT ON COLUMN ifpe.lingotes_fideicomiso.solicitud_alta_id IS
    'La solicitud de cuatro ojos que lo registró (0039); NULL si lo escribió el dueño del esquema. No entra en el hash.';
COMMENT ON COLUMN ifpe.lingotes_fideicomiso.solicitud_retiro_id IS
    'La solicitud de cuatro ojos que lo retiró (0039); NULL si lo escribió el dueño del esquema o sigue en custodia.';

-- La transición de 0036, con el candado de su fideicomiso y las dos columnas nuevas.
CREATE OR REPLACE FUNCTION ifpe.fn_lingote_transicion()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    f ifpe.reserva_oro%ROWTYPE;
BEGIN
    -- 0039: un lingote que entra o sale escribe el renglón de su fideicomiso, el
    -- mismo que bloquea una compra. Una espera a la otra, y la segunda compara al
    -- COMMIT con lo que dejó la primera. Es una escritura, no solo un bloqueo: así
    -- una transacción con una foto anterior (REPEATABLE READ) aborta en vez de pasar.
    IF TG_OP = 'INSERT' OR NEW.estado IS DISTINCT FROM OLD.estado THEN
        UPDATE ifpe.reserva_oro SET actualizado_en = now() WHERE id = NEW.reserva_oro_id;
    END IF;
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
        NEW.solicitud_retiro_id := NULL;
        NEW.ingresado_en := clock_timestamp();
        RETURN NEW;
    END IF;
    IF (NEW.reserva_oro_id, NEW.institucion_fiduciaria, NEW.folio_fideicomiso, NEW.numero_serie, NEW.refinador,
        NEW.ley, NEW.peso_fino_mg, NEW.es_demostracion, NEW.ingresado_en, NEW.solicitud_alta_id)
       IS DISTINCT FROM (OLD.reserva_oro_id, OLD.institucion_fiduciaria, OLD.folio_fideicomiso, OLD.numero_serie,
                         OLD.refinador, OLD.ley, OLD.peso_fino_mg, OLD.es_demostracion, OLD.ingresado_en,
                         OLD.solicitud_alta_id) THEN
        RAISE EXCEPTION 'SC_LINGOTE_INMUTABLE: el número de serie, el refinador, la ley, el peso y el fideicomiso no cambian'
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.estado = 'RETIRADO' THEN
        RAISE EXCEPTION 'SC_LINGOTE_INMUTABLE: un lingote retirado no vuelve ni cambia' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.estado = 'RETIRADO' THEN
        NEW.retirado_en := clock_timestamp();
    ELSE
        NEW.solicitud_retiro_id := NULL;
    END IF;
    RETURN NEW;
END
$$;

-- Solo oro de verdad en operación: el de demostración, solo con MODO_DEMO.
CREATE FUNCTION ifpe.exigir_fideicomiso_registrable(p_reserva UUID, p_activo BOOLEAN) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    f ifpe.reserva_oro%ROWTYPE;
BEGIN
    SELECT * INTO f FROM ifpe.reserva_oro WHERE id = p_reserva;
    IF f.id IS NULL THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_NO_ENCONTRADA: el fideicomiso no existe' USING ERRCODE = 'no_data_found';
    END IF;
    IF f.es_demostracion AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), false) THEN
        RAISE EXCEPTION 'SC_FIDEICOMISO_DE_DEMOSTRACION: es un fideicomiso de demostración: sus lingotes no existen y fuera de MODO_DEMO no se usa'
            USING ERRCODE = 'check_violation';
    END IF;
    IF p_activo AND NOT f.activa THEN
        RAISE EXCEPTION 'SC_FIDEICOMISO_INACTIVO: el fideicomiso no está activo: no recibe registros'
            USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- Pide un registro. La misma clave con lo mismo devuelve la misma solicitud (`nueva` = false).
CREATE FUNCTION ifpe.solicitar_custodia_oro(p_reserva UUID, p_tipo TEXT, p_carga JSONB, p_hash TEXT, p_clave TEXT,
                                            p_operador UUID, p_sesion UUID)
RETURNS TABLE (solicitud_id UUID, nueva BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s ifpe.solicitudes_custodia_oro%ROWTYPE;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, false);
    PERFORM ifpe.exigir_fideicomiso_registrable(p_reserva, p_tipo <> 'RETIRO_LINGOTES');
    INSERT INTO ifpe.solicitudes_custodia_oro (reserva_oro_id, tipo, carga, hash_inventario, clave_idempotencia, creada_por,
                                               sesion_creacion_id)
    VALUES (p_reserva, p_tipo, p_carga, p_hash, p_clave, p_operador, p_sesion)
    ON CONFLICT (clave_idempotencia) DO NOTHING
    RETURNING * INTO s;
    IF s.id IS NOT NULL THEN
        RETURN QUERY SELECT s.id, true;
        RETURN;
    END IF;
    SELECT * INTO s FROM ifpe.solicitudes_custodia_oro WHERE clave_idempotencia = p_clave;
    IF (s.reserva_oro_id, s.tipo, s.carga, s.creada_por) IS DISTINCT FROM (p_reserva, p_tipo, p_carga, p_operador) THEN
        RAISE EXCEPTION 'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA: la clave de idempotencia ya se usó para otro registro'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN QUERY SELECT s.id, false;
END
$$;

CREATE FUNCTION ifpe.bloquear_custodia_oro(p_solicitud UUID) RETURNS ifpe.solicitudes_custodia_oro
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s ifpe.solicitudes_custodia_oro%ROWTYPE;
BEGIN
    SELECT * INTO s FROM ifpe.solicitudes_custodia_oro WHERE id = p_solicitud FOR UPDATE;
    IF s.id IS NULL THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_NO_ENCONTRADA: la solicitud no existe' USING ERRCODE = 'no_data_found';
    END IF;
    IF s.estado <> 'PENDIENTE' THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_NO_PENDIENTE: la solicitud ya no está pendiente (%)', s.estado
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN s;
END
$$;

-- Aprueba y registra. `p_huella`: la de lo que el aprobador tiene en pantalla.
CREATE FUNCTION ifpe.aprobar_custodia_oro(p_solicitud UUID, p_operador UUID, p_sesion UUID, p_huella TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s        ifpe.solicitudes_custodia_oro%ROWTYPE;
    v_n      INTEGER;
    v_cuenta INTEGER;
    v_barras NUMERIC(24, 8);
    v_saldo  NUMERIC(24, 8);
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, false);
    s := ifpe.bloquear_custodia_oro(p_solicitud);
    IF p_operador = s.creada_por THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien pide un registro no lo aprueba; lo decide otro operador'
            USING ERRCODE = 'check_violation';
    END IF;
    PERFORM kyc.exigir_operador(p_operador, p_sesion, true);
    IF s.huella::text IS DISTINCT FROM p_huella
       OR s.huella <> ifpe.huella_custodia_oro(s.reserva_oro_id, s.tipo, s.carga, s.hash_inventario) THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_DISTINTA: lo que apruebas no es lo que se pidió; vuelve a cargar la solicitud'
            USING ERRCODE = 'check_violation';
    END IF;
    PERFORM ifpe.exigir_fideicomiso_registrable(s.reserva_oro_id, s.tipo <> 'RETIRO_LINGOTES');

    -- Nadie más cambia el inventario hasta el COMMIT (leerlo, sí). La tabla antes
    -- que el fideicomiso, como quien escribe un lingote; una compra solo bloquea
    -- el fideicomiso, así que no se cruzan.
    LOCK TABLE ifpe.lingotes_fideicomiso IN SHARE ROW EXCLUSIVE MODE;
    UPDATE ifpe.reserva_oro SET actualizado_en = now() WHERE id = s.reserva_oro_id;

    IF s.tipo = 'ALTA_LINGOTES' THEN
        INSERT INTO ifpe.lingotes_fideicomiso (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso, numero_serie,
                                               refinador, ley, peso_fino_mg, ubicacion_boveda, es_demostracion, solicitud_alta_id)
        SELECT r.id, r.institucion_fiduciaria, r.folio_fideicomiso, l ->> 'numero_serie', l ->> 'refinador',
               (l ->> 'ley')::numeric, (l ->> 'peso_fino_mg')::numeric, l ->> 'ubicacion_boveda', r.es_demostracion, s.id
          FROM ifpe.reserva_oro r CROSS JOIN jsonb_array_elements(s.carga -> 'lingotes') l
         WHERE r.id = s.reserva_oro_id;
    ELSIF s.tipo = 'RETIRO_LINGOTES' THEN
        UPDATE ifpe.lingotes_fideicomiso SET estado = 'RETIRADO', solicitud_retiro_id = s.id
         WHERE reserva_oro_id = s.reserva_oro_id AND estado = 'EN_CUSTODIA'
           AND id IN (SELECT (l ->> 'id')::uuid FROM jsonb_array_elements(s.carga -> 'lingotes') l);
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF v_n <> jsonb_array_length(s.carga -> 'lingotes') THEN
            RAISE EXCEPTION 'SC_CUSTODIA_ORO_DESACTUALIZADA: algún lingote ya no está en custodia; revisa el cambio y pídelo otra vez'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    SELECT count(*), coalesce(sum(peso_fino_mg), 0) INTO v_cuenta, v_barras
      FROM ifpe.lingotes_fideicomiso WHERE reserva_oro_id = s.reserva_oro_id AND estado = 'EN_CUSTODIA';
    SELECT saldo_mg INTO v_saldo FROM ifpe.reserva_oro WHERE id = s.reserva_oro_id;
    -- El COMMIT lo comprueba otra vez (SC_LINGOTES_RESPALDO_100).
    IF v_saldo > v_barras THEN
        RAISE EXCEPTION 'SC_RETIRO_SIN_RESPALDO: quedarían % mg en lingotes para % mg de clientes: esos lingotes no pueden salir',
            trim_scale(v_barras), trim_scale(v_saldo) USING ERRCODE = 'check_violation';
    END IF;
    IF ifpe.hash_inventario_lingotes() <> s.hash_inventario THEN
        RAISE EXCEPTION 'SC_CUSTODIA_ORO_DESACTUALIZADA: el inventario cambió desde que se pidió; revisa el cambio y pídelo otra vez'
            USING ERRCODE = 'check_violation';
    END IF;

    IF s.tipo = 'CONSTANCIA' THEN
        IF v_cuenta <> (s.carga ->> 'num_lingotes')::integer OR v_barras <> (s.carga ->> 'peso_fino_total_mg')::numeric THEN
            RAISE EXCEPTION 'SC_INVENTARIO_NO_CUADRA: la constancia no declara lo que hay en custodia'
                USING ERRCODE = 'check_violation';
        END IF;
        IF EXISTS (SELECT 1 FROM ifpe.constancias_fideicomiso
                    WHERE reserva_oro_id = s.reserva_oro_id AND fecha_constancia >= (s.carga ->> 'fecha_constancia')::date) THEN
            RAISE EXCEPTION 'SC_CONSTANCIA_DUPLICADA: el fideicomiso ya tiene una constancia de esa fecha o posterior'
                USING ERRCODE = 'check_violation';
        END IF;
        INSERT INTO ifpe.constancias_fideicomiso (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg,
                                                  hash_inventario, documento_sha256, referencia_documento, solicitud_id)
        VALUES (s.reserva_oro_id, (s.carga ->> 'fecha_constancia')::date, v_cuenta, v_barras, s.carga ->> 'hash_inventario',
                s.carga ->> 'documento_sha256', s.carga ->> 'referencia_documento', s.id);
    END IF;

    UPDATE ifpe.solicitudes_custodia_oro
       SET estado = 'EJECUTADA', cerrada_por = p_operador, sesion_cierre_id = p_sesion
     WHERE id = s.id;
END
$$;

-- La rechaza otro operador, con su motivo; la cancela quien la pidió (sin motivo).
CREATE FUNCTION ifpe.cerrar_custodia_oro(p_solicitud UUID, p_operador UUID, p_sesion UUID, p_motivo TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s ifpe.solicitudes_custodia_oro%ROWTYPE;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, false);
    s := ifpe.bloquear_custodia_oro(p_solicitud);
    IF (p_operador = s.creada_por) <> (p_motivo IS NULL) THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien pide un registro solo puede cancelarlo; otro operador lo aprueba o lo rechaza'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE ifpe.solicitudes_custodia_oro
       SET estado = CASE WHEN p_motivo IS NULL THEN 'CANCELADA' ELSE 'RECHAZADA' END,
           cerrada_por = p_operador, sesion_cierre_id = p_sesion, motivo = p_motivo
     WHERE id = s.id;
END
$$;

-- -----------------------------------------------------------------------------
-- 3. Los documentos de una empresa
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.documentos_empresa (
    id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id           UUID        NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    tipo                 TEXT        NOT NULL CHECK (tipo IN ('ACTA_CONSTITUTIVA', 'PODER_NOTARIAL', 'IDENTIFICACION',
                                                              'CONSTANCIA_FISCAL', 'COMPROBANTE_DOMICILIO', 'OTRO')),
    -- La identificación de un beneficiario controlador, si es de uno.
    beneficiario_id      UUID        REFERENCES kyc.beneficiarios_controladores (id) ON DELETE RESTRICT,
    nombre_archivo       TEXT        NOT NULL CHECK (char_length(nombre_archivo) BETWEEN 1 AND 150
                                                     AND nombre_archivo = btrim(nombre_archivo)
                                                     AND nombre_archivo !~ '[[:cntrl:]/\\]'),
    mime                 TEXT        NOT NULL CHECK (mime IN ('application/pdf', 'image/jpeg', 'image/png')),
    tamano_bytes         INTEGER     NOT NULL CHECK (tamano_bytes BETWEEN 1 AND 20971520),
    -- SHA-256 del archivo, como lo declaró quien lo registró.
    sha256               CHAR(64)    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- Dónde se guarda el archivo, fuera de la base de datos: la pone la base, nunca quien lo registra.
    clave_almacenamiento TEXT        NOT NULL UNIQUE,
    registrado_por       UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_id            UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    registrado_en        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ux_documentos_empresa_archivo UNIQUE (empresa_id, tipo, sha256),
    CONSTRAINT ck_documentos_empresa_beneficiario CHECK (beneficiario_id IS NULL OR tipo = 'IDENTIFICACION')
);
CREATE INDEX ix_documentos_empresa ON kyc.documentos_empresa (empresa_id, registrado_en DESC);
COMMENT ON TABLE kyc.documentos_empresa IS
    'Los documentos de una persona moral (0039): tipo, nombre, formato, tamaño, SHA-256 y la clave con la que se guarda '
    'el archivo, que nunca está en la base de datos. Solo altas: uno corregido es otro renglón.';

CREATE FUNCTION kyc.fn_documento_empresa() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- Serializa las altas de la empresa: el tope se cuenta bien.
    PERFORM 1 FROM kyc.empresas_perfil WHERE cliente_id = NEW.empresa_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: la empresa no tiene expediente' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.beneficiario_id IS NOT NULL
       AND (SELECT empresa_id FROM kyc.beneficiarios_controladores WHERE id = NEW.beneficiario_id)
           IS DISTINCT FROM NEW.empresa_id THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el beneficiario controlador no es de esa empresa' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM kyc.documentos_empresa WHERE empresa_id = NEW.empresa_id) >= 200 THEN
        RAISE EXCEPTION 'SC_DOCUMENTOS_LIMITE: la empresa ya registró 200 documentos' USING ERRCODE = 'check_violation';
    END IF;
    -- La empresa, o su ADMIN_TESORERIA, con verificación reforzada (0037).
    NEW.registrado_por := kyc.registrante_beneficiarios(NEW.empresa_id, NEW.sesion_id, NEW.registrado_por,
                                                        'DOCUMENTO_REGISTRADO', NEW.id);
    NEW.registrado_en := clock_timestamp();
    NEW.clave_almacenamiento := 'empresas/' || NEW.empresa_id || '/documentos/' || NEW.id;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_documentos_empresa_alta BEFORE INSERT ON kyc.documentos_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_documento_empresa();
CREATE TRIGGER trg_documentos_empresa_inmutable BEFORE UPDATE OR DELETE ON kyc.documentos_empresa
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_documentos_empresa_no_truncate BEFORE TRUNCATE ON kyc.documentos_empresa
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 4. El cambio de representante legal
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.cambios_representante (
    id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id                UUID        NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    -- A quién releva y con qué poder actuaba: la historia que el expediente ya no tiene.
    representante_anterior_id UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    poder_anterior_numero     TEXT        NOT NULL,
    poder_anterior_fecha      DATE        NOT NULL,
    representante_nuevo_id    UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    poder_numero_escritura    TEXT        NOT NULL CHECK (poder_numero_escritura ~ '^[0-9A-Za-z][0-9A-Za-z/-]{0,29}$'),
    poder_fecha               DATE        NOT NULL,
    documento_poder_id        UUID        NOT NULL REFERENCES kyc.documentos_empresa (id) ON DELETE RESTRICT,
    huella                    CHAR(64)    NOT NULL,
    estado                    TEXT        NOT NULL DEFAULT 'SOLICITADA' CHECK (estado IN (
                                  'SOLICITADA', 'REVISADA', 'APROBADA', 'EJECUTADA', 'RECHAZADA', 'DECLINADA', 'CANCELADA',
                                  'VENCIDA')),
    -- La empresa, o su ADMIN_TESORERIA.
    solicitada_por            UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_solicitud_id       UUID        NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    solicitada_en             TIMESTAMPTZ NOT NULL,
    expira_en                 TIMESTAMPTZ NOT NULL,
    -- La persona que será representante.
    sesion_aceptacion_id      UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    aceptada_en               TIMESTAMPTZ,
    -- El primer operador (maker del dictamen).
    revisada_por              UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_revision_id        UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    revisada_en               TIMESTAMPTZ,
    -- El segundo (checker), o quien la cerró sin hacerse.
    cerrada_por               UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_cierre_id          UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    cerrada_en                TIMESTAMPTZ,
    motivo                    TEXT        CHECK (char_length(motivo) BETWEEN 3 AND 500 AND motivo !~ '[\x00-\x09\x0b-\x1f]'),
    CONSTRAINT ck_cambio_representante_partes CHECK (
        representante_nuevo_id NOT IN (empresa_id, representante_anterior_id) AND solicitada_por <> representante_nuevo_id),
    CONSTRAINT ck_cambio_representante_cuatro_ojos CHECK (
        estado NOT IN ('APROBADA', 'EJECUTADA')
        OR (aceptada_en IS NOT NULL AND revisada_por IS NOT NULL AND cerrada_por <> revisada_por
            AND sesion_cierre_id <> sesion_revision_id)),
    CONSTRAINT ck_cambio_representante_ajenos CHECK (
        revisada_por NOT IN (empresa_id, solicitada_por, representante_nuevo_id, representante_anterior_id)),
    CONSTRAINT ck_cambio_representante_revision CHECK (
        (revisada_por IS NULL) = (revisada_en IS NULL) AND (revisada_por IS NULL) = (sesion_revision_id IS NULL)
        AND (estado <> 'REVISADA' OR revisada_por IS NOT NULL) AND (estado <> 'SOLICITADA' OR revisada_por IS NULL)),
    CONSTRAINT ck_cambio_representante_cierre CHECK (
        (estado IN ('SOLICITADA', 'REVISADA')) = (cerrada_en IS NULL)
        AND (estado IN ('SOLICITADA', 'REVISADA', 'VENCIDA')) = (cerrada_por IS NULL)
        AND (cerrada_por IS NULL) = (sesion_cierre_id IS NULL)),
    CONSTRAINT ck_cambio_representante_motivo CHECK ((estado = 'RECHAZADA') = (motivo IS NOT NULL))
);
CREATE UNIQUE INDEX ux_cambio_representante_activo ON kyc.cambios_representante (empresa_id)
    WHERE estado IN ('SOLICITADA', 'REVISADA', 'APROBADA');
CREATE INDEX ix_cambio_representante_nuevo ON kyc.cambios_representante (representante_nuevo_id);
COMMENT ON TABLE kyc.cambios_representante IS
    'Cambios de representante legal de una empresa verificada (0039): a quién releva y con qué poder, quién lo pidió, la '
    'aceptación de la persona, el operador que lo revisó y el OTRO que lo aprobó. Nada se borra.';

-- Lo que se pide no cambia; un estado final es para siempre. Cada paso, a la bitácora.
CREATE FUNCTION kyc.fn_proteger_cambio_representante() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_cambian CONSTANT TEXT[] := ARRAY['estado', 'sesion_aceptacion_id', 'aceptada_en', 'revisada_por', 'sesion_revision_id',
                                       'revisada_en', 'cerrada_por', 'sesion_cierre_id', 'cerrada_en', 'motivo'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'SOLICITADA' OR NEW.aceptada_en IS NOT NULL THEN
            RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_INMUTABLE: un cambio nace SOLICITADA' USING ERRCODE = 'restrict_violation';
        END IF;
        NEW.solicitada_en := clock_timestamp();
        NEW.expira_en := NEW.solicitada_en + interval '30 days';
        NEW.huella := nucleo.sha256_hex(jsonb_build_object(
            'empresa', NEW.empresa_id, 'anterior', NEW.representante_anterior_id, 'nuevo', NEW.representante_nuevo_id,
            'poder', NEW.poder_numero_escritura, 'poder_fecha', NEW.poder_fecha,
            'documento', (SELECT sha256 FROM kyc.documentos_empresa WHERE id = NEW.documento_poder_id))::text);
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE')
       OR (to_jsonb(NEW) - c_cambian) IS DISTINCT FROM (to_jsonb(OLD) - c_cambian)
       OR (OLD.aceptada_en IS NOT NULL AND (NEW.aceptada_en, NEW.sesion_aceptacion_id)
                                           IS DISTINCT FROM (OLD.aceptada_en, OLD.sesion_aceptacion_id))
       OR (OLD.revisada_por IS NOT NULL AND (NEW.revisada_por, NEW.sesion_revision_id, NEW.revisada_en)
                                            IS DISTINCT FROM (OLD.revisada_por, OLD.sesion_revision_id, OLD.revisada_en))
       OR NOT ((OLD.estado = 'SOLICITADA' AND NEW.estado IN ('SOLICITADA', 'REVISADA', 'RECHAZADA', 'DECLINADA', 'CANCELADA',
                                                             'VENCIDA'))
               OR (OLD.estado = 'REVISADA' AND NEW.estado IN ('APROBADA', 'RECHAZADA', 'CANCELADA', 'VENCIDA'))
               OR (OLD.estado = 'APROBADA' AND NEW.estado = 'EJECUTADA'
                   AND (to_jsonb(NEW) - 'estado') = (to_jsonb(OLD) - 'estado'))) THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_INMUTABLE: un cambio de representante no se modifica y se decide una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_cambio_representante_proteger BEFORE INSERT OR UPDATE OR DELETE ON kyc.cambios_representante
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_proteger_cambio_representante();
CREATE TRIGGER trg_cambio_representante_no_truncate BEFORE TRUNCATE ON kyc.cambios_representante
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_proteger_cambio_representante();

CREATE FUNCTION kyc.fn_paso_cambio_representante() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_paso TEXT := NEW.estado;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.estado = OLD.estado THEN
        v_paso := 'ACEPTADA';
    ELSIF NEW.estado = 'APROBADA' THEN
        RETURN NULL;  -- dura lo que tarda en ejecutarse
    END IF;
    INSERT INTO nucleo.pasos_cuatro_ojos (asunto, solicitud_id, paso, persona_id, sesion_id, huella)
    VALUES ('REPRESENTANTE', NEW.id, v_paso,
            CASE v_paso WHEN 'SOLICITADA' THEN NEW.solicitada_por WHEN 'ACEPTADA' THEN NEW.representante_nuevo_id
                        WHEN 'REVISADA' THEN NEW.revisada_por ELSE NEW.cerrada_por END,
            CASE v_paso WHEN 'SOLICITADA' THEN NEW.sesion_solicitud_id WHEN 'ACEPTADA' THEN NEW.sesion_aceptacion_id
                        WHEN 'REVISADA' THEN NEW.sesion_revision_id ELSE NEW.sesion_cierre_id END,
            NEW.huella);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_cambio_representante_pasos AFTER INSERT OR UPDATE ON kyc.cambios_representante
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_paso_cambio_representante();

-- Al COMMIT: lo aprobado se ejecutó en la misma transacción, y el expediente y el papel lo reflejan.
CREATE FUNCTION kyc.fn_cambio_representante_completo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    SELECT * INTO c FROM kyc.cambios_representante WHERE id = NEW.id;
    IF c.estado = 'APROBADA' THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_INCOHERENTE: el cambio % se aprobó sin hacerse', c.id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_cambio_representante_completo AFTER UPDATE ON kyc.cambios_representante
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kyc.fn_cambio_representante_completo();

-- El expediente (0036): verificado, solo cambia su representante, y solo así.
CREATE OR REPLACE FUNCTION kyc.fn_empresa_coherente()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_operador UUID;
    -- 0039: lo único que cambia en un expediente verificado.
    c_representacion CONSTANT TEXT[] := ARRAY['representante_cliente_id', 'poder_numero_escritura', 'poder_fecha',
                                              'actualizado_en'];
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
        -- 0039: el cambio de representante que aprobaron dos operadores, y solo ese.
        IF (to_jsonb(NEW) - c_representacion) = (to_jsonb(OLD) - c_representacion)
           AND EXISTS (SELECT 1 FROM kyc.cambios_representante c
                        WHERE c.empresa_id = NEW.cliente_id AND c.estado = 'APROBADA'
                          AND c.representante_anterior_id = OLD.representante_cliente_id
                          AND c.representante_nuevo_id = NEW.representante_cliente_id
                          AND c.poder_numero_escritura = NEW.poder_numero_escritura
                          AND c.poder_fecha = NEW.poder_fecha) THEN
            RETURN NEW;
        END IF;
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

-- Los papeles (0036): el del representante de una empresa verificada solo se revoca con ese cambio.
CREATE OR REPLACE FUNCTION kyc.fn_usuario_empresa_coherente()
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
    -- 0039: salvo que dos operadores hayan aprobado, en esta transacción, el cambio que lo releva.
    IF NEW.es_representante AND e.estado = 'VERIFICADA'
       AND NOT EXISTS (SELECT 1 FROM kyc.cambios_representante c
                        WHERE c.empresa_id = NEW.empresa_id AND c.estado = 'APROBADA'
                          AND c.representante_anterior_id = NEW.usuario_id) THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el cambio de representante legal se tramita con la mesa de KYC'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.revocado_en := clock_timestamp();
    RETURN NEW;
END
$$;

CREATE FUNCTION kyc.bloquear_cambio_representante(p_cambio UUID) RETURNS kyc.cambios_representante
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    SELECT * INTO c FROM kyc.cambios_representante WHERE id = p_cambio FOR UPDATE;
    IF c.id IS NULL THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_NO_ENCONTRADO: el cambio de representante no existe'
            USING ERRCODE = 'no_data_found';
    END IF;
    IF c.estado NOT IN ('SOLICITADA', 'REVISADA') OR c.expira_en <= clock_timestamp() THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_CERRADO: el cambio de representante ya se decidió o venció'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN c;
END
$$;

-- Lo pide la empresa, o su ADMIN_TESORERIA, con verificación reforzada.
CREATE FUNCTION kyc.solicitar_cambio_representante(p_empresa UUID, p_nuevo UUID, p_poder_numero TEXT, p_poder_fecha DATE,
                                                   p_documento UUID, p_sesion UUID) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    e       kyc.empresas_perfil%ROWTYPE;
    v_id    UUID := gen_random_uuid();
    v_quien UUID;
BEGIN
    SELECT * INTO e FROM kyc.empresas_perfil WHERE cliente_id = p_empresa FOR UPDATE;
    IF e.estado IS DISTINCT FROM 'VERIFICADA' THEN
        RAISE EXCEPTION 'SC_EMPRESA_NO_VERIFICADA: antes de verificarse, el representante se corrige en el expediente'
            USING ERRCODE = 'check_violation';
    END IF;
    v_quien := kyc.registrante_beneficiarios(p_empresa, p_sesion, NULL, 'REPRESENTANTE_SOLICITADO', v_id);
    IF p_nuevo IN (e.representante_cliente_id, v_quien) THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_INVALIDO: el representante nuevo es otra persona, y no quien lo pide'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM kyc.clientes c JOIN kyc.credenciales k ON k.cliente_id = c.id
                    WHERE c.id = p_nuevo AND c.tipo_persona = 'FISICA' AND k.rol = 'CLIENTE') THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_INVALIDO: el representante legal es una persona física con su propia cuenta'
            USING ERRCODE = 'check_violation';
    END IF;
    IF p_poder_fecha < e.fecha_constitucion OR p_poder_fecha > current_date THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_INVALIDO: la fecha del poder no es anterior a la empresa ni futura'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM kyc.documentos_empresa d
                    WHERE d.id = p_documento AND d.empresa_id = p_empresa AND d.tipo = 'PODER_NOTARIAL') THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_INVALIDO: registra primero el poder notarial entre los documentos de la empresa'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE kyc.cambios_representante SET estado = 'VENCIDA', cerrada_en = clock_timestamp()
     WHERE empresa_id = p_empresa AND estado IN ('SOLICITADA', 'REVISADA') AND expira_en <= clock_timestamp();
    IF EXISTS (SELECT 1 FROM kyc.cambios_representante WHERE empresa_id = p_empresa AND estado IN ('SOLICITADA', 'REVISADA')) THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_ACTIVO: la empresa ya tiene un cambio de representante en curso'
            USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO kyc.cambios_representante (id, empresa_id, representante_anterior_id, poder_anterior_numero,
                                           poder_anterior_fecha, representante_nuevo_id, poder_numero_escritura, poder_fecha,
                                           documento_poder_id, solicitada_por, sesion_solicitud_id)
    VALUES (v_id, p_empresa, e.representante_cliente_id, e.poder_numero_escritura, e.poder_fecha, p_nuevo, p_poder_numero,
            p_poder_fecha, p_documento, v_quien, p_sesion);
    RETURN v_id;
END
$$;

-- La persona acepta (con su KYC y verificación reforzada) o declina, desde su propia sesión.
CREATE FUNCTION kyc.responder_cambio_representante(p_cambio UUID, p_persona UUID, p_sesion UUID, p_acepta BOOLEAN) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    c := kyc.bloquear_cambio_representante(p_cambio);
    -- Para quien no es la persona, no existe; y no se responde a nombre de una empresa.
    IF c.representante_nuevo_id <> p_persona OR kyc.actor_empresa() IS NOT NULL THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_NO_ENCONTRADO: el cambio de representante no existe'
            USING ERRCODE = 'no_data_found';
    END IF;
    IF c.aceptada_en IS NOT NULL THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_CERRADO: ya respondiste a esa representación' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM kyc.exigir_sesion_de(p_persona, p_sesion, p_acepta);
    IF p_acepta AND NOT kyc.puede_operar(p_persona) THEN
        RAISE EXCEPTION 'SC_KYC_NO_VERIFICADO: para aceptar la representación verifica primero tu identidad'
            USING ERRCODE = 'check_violation';
    END IF;
    IF p_acepta THEN
        UPDATE kyc.cambios_representante SET aceptada_en = clock_timestamp(), sesion_aceptacion_id = p_sesion WHERE id = c.id;
    ELSE
        UPDATE kyc.cambios_representante
           SET estado = 'DECLINADA', cerrada_por = p_persona, sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp()
         WHERE id = c.id;
    END IF;
END
$$;

CREATE FUNCTION kyc.cancelar_cambio_representante(p_cambio UUID, p_empresa UUID, p_sesion UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    c := kyc.bloquear_cambio_representante(p_cambio);
    IF c.empresa_id <> p_empresa THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_NO_ENCONTRADO: el cambio de representante no existe'
            USING ERRCODE = 'no_data_found';
    END IF;
    UPDATE kyc.cambios_representante
       SET estado = 'CANCELADA', sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp(),
           cerrada_por = kyc.registrante_beneficiarios(p_empresa, p_sesion, NULL, 'REPRESENTANTE_CANCELADO', c.id)
     WHERE id = c.id;
END
$$;

-- Un operador que no es parte del cambio.
CREATE FUNCTION kyc.exigir_operador_ajeno(c kyc.cambios_representante, p_operador UUID, p_sesion UUID, p_reforzada BOOLEAN)
RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, p_reforzada);
    IF p_operador IN (c.empresa_id, c.solicitada_por, c.representante_nuevo_id, c.representante_anterior_id) THEN
        RAISE EXCEPTION 'SC_KYC_AUTODICTAMEN: un operador no decide sobre su propia empresa' USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- El primer operador: cotejó el poder y la identidad. No cambia nada todavía.
CREATE FUNCTION kyc.revisar_cambio_representante(p_cambio UUID, p_operador UUID, p_sesion UUID, p_huella TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    c := kyc.bloquear_cambio_representante(p_cambio);
    PERFORM kyc.exigir_operador_ajeno(c, p_operador, p_sesion, true);
    IF c.estado <> 'SOLICITADA' THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_CERRADO: otro operador ya lo revisó' USING ERRCODE = 'check_violation';
    END IF;
    IF c.aceptada_en IS NULL THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_SIN_ACEPTAR: el representante legal aún no acepta la representación'
            USING ERRCODE = 'check_violation';
    END IF;
    IF c.huella::text IS DISTINCT FROM p_huella THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_DISTINTO: lo que revisas no es lo que se pidió; vuelve a cargarlo'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE kyc.cambios_representante
       SET estado = 'REVISADA', revisada_por = p_operador, sesion_revision_id = p_sesion, revisada_en = clock_timestamp()
     WHERE id = c.id;
END
$$;

-- El segundo operador lo aprueba y se hace: releva al anterior y sus papeles, en una sola transacción.
CREATE FUNCTION kyc.aprobar_cambio_representante(p_cambio UUID, p_operador UUID, p_sesion UUID, p_huella TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c       kyc.cambios_representante%ROWTYPE;
    v_papel UUID;
BEGIN
    -- El expediente primero, como quien pide un cambio.
    PERFORM 1 FROM kyc.empresas_perfil
      WHERE cliente_id = (SELECT empresa_id FROM kyc.cambios_representante WHERE id = p_cambio) FOR UPDATE;
    c := kyc.bloquear_cambio_representante(p_cambio);
    PERFORM kyc.exigir_operador_ajeno(c, p_operador, p_sesion, false);
    IF p_operador = c.revisada_por THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien revisó el cambio no lo aprueba; lo aprueba otro operador'
            USING ERRCODE = 'check_violation';
    END IF;
    PERFORM kyc.exigir_operador(p_operador, p_sesion, true);
    IF c.estado <> 'REVISADA' THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_SIN_REVISAR: otro operador debe revisarlo antes' USING ERRCODE = 'check_violation';
    END IF;
    IF c.huella::text IS DISTINCT FROM p_huella THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_DISTINTO: lo que apruebas no es lo que se pidió; vuelve a cargarlo'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT kyc.puede_operar(c.representante_nuevo_id) THEN
        RAISE EXCEPTION 'SC_REPRESENTANTE_SIN_KYC: el representante legal debe tener su identidad verificada y su cuenta en condiciones de operar'
            USING ERRCODE = 'check_violation';
    END IF;

    UPDATE kyc.cambios_representante
       SET estado = 'APROBADA', cerrada_por = p_operador, sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp()
     WHERE id = c.id;
    -- El papel del anterior, y el que ya tuviera el nuevo: quedan en la historia, REVOCADO.
    UPDATE kyc.usuarios_empresa SET estado = 'REVOCADO', revocado_por = c.empresa_id
     WHERE empresa_id = c.empresa_id AND estado IN ('PENDIENTE', 'ACTIVO')
       AND (es_representante OR usuario_id = c.representante_nuevo_id);
    UPDATE kyc.empresas_perfil
       SET representante_cliente_id = c.representante_nuevo_id, poder_numero_escritura = c.poder_numero_escritura,
           poder_fecha = c.poder_fecha
     WHERE cliente_id = c.empresa_id AND representante_cliente_id = c.representante_anterior_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SC_CAMBIO_REPRESENTANTE_DISTINTO: el representante de la empresa ya no es el que se releva'
            USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO kyc.usuarios_empresa (empresa_id, usuario_id, rol, es_representante, otorgado_por)
    VALUES (c.empresa_id, c.representante_nuevo_id, 'ADMIN_TESORERIA', TRUE, c.empresa_id) RETURNING id INTO v_papel;
    -- Ya la aceptó, desde su sesión.
    UPDATE kyc.usuarios_empresa SET estado = 'ACTIVO' WHERE id = v_papel;
    UPDATE kyc.cambios_representante SET estado = 'EJECUTADA' WHERE id = c.id;
END
$$;

-- Cualquiera de los operadores lo rechaza, con un motivo que lee la empresa.
CREATE FUNCTION kyc.rechazar_cambio_representante(p_cambio UUID, p_operador UUID, p_sesion UUID, p_motivo TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.cambios_representante%ROWTYPE;
BEGIN
    c := kyc.bloquear_cambio_representante(p_cambio);
    PERFORM kyc.exigir_operador_ajeno(c, p_operador, p_sesion, false);
    IF NOT ifpe.nota_neutral(p_motivo) THEN
        RAISE EXCEPTION 'SC_KYC_MOTIVO: el motivo lo lee la empresa y no puede nombrar la prevención de lavado de dinero'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE kyc.cambios_representante
       SET estado = 'RECHAZADA', cerrada_por = p_operador, sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp(),
           motivo = p_motivo
     WHERE id = c.id;
END
$$;

-- -----------------------------------------------------------------------------
-- 5. Los contratos por aceptar
-- -----------------------------------------------------------------------------
-- De los códigos pedidos, los que tienen una versión en vigor que el cliente no
-- ha aceptado. Uno sin versión publicada no aparece: no hay qué aceptar.
CREATE FUNCTION kyc.contratos_pendientes(p_cliente UUID, p_codigos TEXT[], p_demostracion BOOLEAN)
RETURNS TABLE (contrato_id UUID, codigo TEXT, version TEXT, titulo TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT v.id, v.codigo, v.version, v.titulo
      FROM (SELECT DISTINCT ON (c.codigo) c.id, c.codigo, c.version, c.titulo
              FROM kyc.contratos_legales c
             WHERE c.codigo = ANY (p_codigos) AND c.vigente_desde <= now() AND (NOT c.es_demostracion OR p_demostracion)
             ORDER BY c.codigo, c.vigente_desde DESC) v
     WHERE NOT EXISTS (SELECT 1 FROM kyc.aceptaciones_contratos a WHERE a.cliente_id = p_cliente AND a.contrato_id = v.id)
     ORDER BY v.codigo
$$;

-- -----------------------------------------------------------------------------
-- 6. Privilegios y RLS
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION kyc.exigir_operador(UUID, UUID, BOOLEAN),
                       ifpe.huella_custodia_oro(UUID, TEXT, JSONB, TEXT), ifpe.fn_proteger_custodia_oro(),
                       ifpe.fn_paso_custodia_oro(), ifpe.exigir_fideicomiso_registrable(UUID, BOOLEAN),
                       ifpe.solicitar_custodia_oro(UUID, TEXT, JSONB, TEXT, TEXT, UUID, UUID),
                       ifpe.bloquear_custodia_oro(UUID), ifpe.aprobar_custodia_oro(UUID, UUID, UUID, TEXT),
                       ifpe.cerrar_custodia_oro(UUID, UUID, UUID, TEXT),
                       kyc.fn_documento_empresa(), kyc.fn_proteger_cambio_representante(), kyc.fn_paso_cambio_representante(),
                       kyc.fn_cambio_representante_completo(), kyc.bloquear_cambio_representante(UUID),
                       kyc.solicitar_cambio_representante(UUID, UUID, TEXT, DATE, UUID, UUID),
                       kyc.responder_cambio_representante(UUID, UUID, UUID, BOOLEAN),
                       kyc.cancelar_cambio_representante(UUID, UUID, UUID),
                       kyc.exigir_operador_ajeno(kyc.cambios_representante, UUID, UUID, BOOLEAN),
                       kyc.revisar_cambio_representante(UUID, UUID, UUID, TEXT),
                       kyc.aprobar_cambio_representante(UUID, UUID, UUID, TEXT),
                       kyc.rechazar_cambio_representante(UUID, UUID, UUID, TEXT),
                       kyc.contratos_pendientes(UUID, TEXT[], BOOLEAN)
    FROM PUBLIC;

-- El rol de la consola del oro: pide, decide y lee solicitudes. Los lingotes, solo por estas funciones.
GRANT USAGE ON SCHEMA nucleo, kyc, ifpe TO sc_custodia;
GRANT EXECUTE ON FUNCTION ifpe.solicitar_custodia_oro(UUID, TEXT, JSONB, TEXT, TEXT, UUID, UUID),
                          ifpe.aprobar_custodia_oro(UUID, UUID, UUID, TEXT),
                          ifpe.cerrar_custodia_oro(UUID, UUID, UUID, TEXT) TO sc_custodia;
GRANT SELECT ON ifpe.solicitudes_custodia_oro TO sc_auditor;
GRANT SELECT ON nucleo.pasos_cuatro_ojos TO sc_auditor;

GRANT EXECUTE ON FUNCTION kyc.solicitar_cambio_representante(UUID, UUID, TEXT, DATE, UUID, UUID),
                          kyc.responder_cambio_representante(UUID, UUID, UUID, BOOLEAN),
                          kyc.cancelar_cambio_representante(UUID, UUID, UUID),
                          kyc.contratos_pendientes(UUID, TEXT[], BOOLEAN) TO sc_kyc;
GRANT EXECUTE ON FUNCTION kyc.revisar_cambio_representante(UUID, UUID, UUID, TEXT),
                          kyc.aprobar_cambio_representante(UUID, UUID, UUID, TEXT),
                          kyc.rechazar_cambio_representante(UUID, UUID, UUID, TEXT) TO sc_kyc_verificador;
GRANT SELECT, INSERT (id, empresa_id, tipo, beneficiario_id, nombre_archivo, mime, tamano_bytes, sha256, sesion_id)
    ON kyc.documentos_empresa TO sc_kyc;
GRANT SELECT ON kyc.documentos_empresa TO sc_kyc_verificador, sc_cliente, sc_auditor;
GRANT SELECT ON kyc.cambios_representante TO sc_kyc, sc_kyc_verificador, sc_cliente, sc_auditor;

ALTER TABLE kyc.documentos_empresa ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.documentos_empresa USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.documentos_empresa AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual()) WITH CHECK (false);

ALTER TABLE kyc.cambios_representante ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.cambios_representante USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.cambios_representante AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual() OR representante_nuevo_id = nucleo.cliente_actual()) WITH CHECK (false);
