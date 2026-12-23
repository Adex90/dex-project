-- =============================================================================
-- 0038 · Cuatro ojos en los pagos salientes de una persona moral, y la sesión
--        que ordenó cada salida
-- =============================================================================
--
--  1. La sesión de cada salida (riesgo 36). Las órdenes SPEI, los movimientos
--     del ledger MXN, las transferencias de oro y los pagos SPEI con oro llevan
--     `sesion_id`: la sesión autenticada que los pidió (o que los aprobó, si son
--     de una empresa). El backend la fija en `sc.sesion_actual` y la columna la
--     toma por omisión. Las filas anteriores a 0038 quedan en NULL. Con ella,
--     la base de datos exige que la sesión sea de quien paga y que su ventana de
--     verificación reforzada siga abierta (como en los beneficiarios, 0020).
--  2. Cuatro ojos (riesgo 67). Ningún pago sale de la bóveda de una persona
--     moral sin una solicitud (`kyc.solicitudes_pago_empresa`) que otra persona
--     aprueba:
--     - la hace una persona que actúa por la empresa (ADMIN_TESORERIA u
--       OPERADOR_PAGOS, dentro de sus límites) desde su propia sesión; guarda
--       una copia inmutable de lo que se paga y su SHA-256, y vence a las 24
--       horas. La cuenta de la empresa no pide ni aprueba pagos: no dice qué
--       persona la usa, y podría ser la misma que aprueba;
--     - la aprueba o la rechaza otra persona con papel ADMIN_TESORERIA, desde su
--       propia sesión; aprobar pide verificación reforzada. Solo quien la hizo
--       la cancela;
--     - aprobar y pagar son una sola transacción: el trigger de cada salida
--       (orden SPEI, transferencia en pesos, transferencia de oro) exige la
--       solicitud pendiente y vigente, a su aprobador, y que lo que se escribe
--       sea exactamente lo que se guardó; ahí mismo la deja EJECUTADA, ligada a
--       la salida y al renglón de `kyc.operaciones_empresa` de la aprobación.
--       Una solicitud APROBADA que no se ejecutó no llega al COMMIT;
--     - el pago corre a nombre de quien lo pidió (`sc.actor_empresa`): su papel
--       y sus límites se revisan otra vez al ejecutar (0037);
--     - un pago con oro fija los pesos, el destino y el oro máximo (a lo más
--       0.5 % sobre el que se vio al pedirlo): se vende al precio del momento de
--       la aprobación y no se paga si pide más oro.
--     Las personas físicas operan como antes.
--  3. Avisos (el centro de notificaciones, 0028): quienes pueden aprobar un pago
--     se enteran cuando se pide, y quien lo pidió, cuando se paga, se rechaza,
--     vence o no puede hacerse. Sin correo.
--
--  Estados: PENDIENTE (pending), APROBADA (approved, solo dentro de la
--  transacción), EJECUTADA (executed), RECHAZADA (rejected), CANCELADA
--  (cancelled), VENCIDA (expired), FALLIDA (failed: se aprobó y el pago no pudo
--  hacerse).

-- -----------------------------------------------------------------------------
-- 1. La sesión de cada salida
-- -----------------------------------------------------------------------------
CREATE FUNCTION nucleo.sesion_actual() RETURNS UUID
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('sc.sesion_actual', true), '')::uuid $$;

COMMENT ON FUNCTION nucleo.sesion_actual() IS
    'La sesión autenticada que pidió la operación (sc.sesion_actual, SET LOCAL); NULL si no hay (0038).';

-- Columnas sin valor para las filas que ya existen: no reescriben la tabla ni
-- la recorren para validar la llave foránea.
ALTER TABLE ifpe.transacciones      ADD COLUMN sesion_id UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.spei_outbound      ADD COLUMN sesion_id UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.transferencias_oro ADD COLUMN sesion_id UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.pagos_oro_spei     ADD COLUMN sesion_id UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.transacciones      ALTER COLUMN sesion_id SET DEFAULT nucleo.sesion_actual();
ALTER TABLE ifpe.spei_outbound      ALTER COLUMN sesion_id SET DEFAULT nucleo.sesion_actual();
ALTER TABLE ifpe.transferencias_oro ALTER COLUMN sesion_id SET DEFAULT nucleo.sesion_actual();
ALTER TABLE ifpe.pagos_oro_spei     ALTER COLUMN sesion_id SET DEFAULT nucleo.sesion_actual();

COMMENT ON COLUMN ifpe.transacciones.sesion_id IS
    'La sesión que pidió el movimiento (0038), si salió de una petición de pago; NULL en los demás y en los anteriores. '
    'No entra en la cadena de hashes.';
COMMENT ON COLUMN ifpe.spei_outbound.sesion_id IS
    'La sesión que pidió la orden, o la de quien la aprobó si es de una empresa (0038); NULL antes de 0038.';
COMMENT ON COLUMN ifpe.transferencias_oro.sesion_id IS
    'La sesión que pidió la transferencia, o la de quien la aprobó si es de una empresa (0038); NULL antes de 0038.';
COMMENT ON COLUMN ifpe.pagos_oro_spei.sesion_id IS
    'La sesión que pidió el pago, o la de quien lo aprobó si es de una empresa (0038); NULL antes de 0038.';

-- Las otras tres tablas ya son inmutables; una orden SPEI sí cambia de estado.
CREATE FUNCTION ifpe.fn_sesion_de_orden_inmutable() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'SC_SPEI_INMUTABLE: la sesión de la orden SPEI % no se modifica', OLD.clave_rastreo;
END
$$;
CREATE TRIGGER trg_spei_outbound_sesion BEFORE UPDATE OF sesion_id ON ifpe.spei_outbound
    FOR EACH ROW WHEN (NEW.sesion_id IS DISTINCT FROM OLD.sesion_id)
    EXECUTE FUNCTION ifpe.fn_sesion_de_orden_inmutable();

-- -----------------------------------------------------------------------------
-- 2. Las solicitudes de pago de una empresa
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.solicitudes_pago_empresa (
    id                   UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id           UUID          NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    tipo                 TEXT          NOT NULL CHECK (tipo IN (
                             'SPEI_TERCERO',        -- /spei/transfer
                             'RETIRO',              -- /wealth/withdraw y /ifpe/retiros
                             'PAGO_ORO_SPEI',       -- /wealth/gold/pay-spei
                             'TRANSFERENCIA_MXN',   -- /ifpe/transferencias
                             'TRANSFERENCIA_ORO')), -- /ifpe/oro/transferencias
    -- Lo que se paga, tal como se ejecutará; los importes, como texto.
    carga                JSONB         NOT NULL,
    -- SHA-256 de la empresa, el tipo y la carga: lo calcula la base de datos.
    huella               CHAR(64)      NOT NULL,
    -- Lo que saca de la empresa, en pesos (el oro, valuado al pedirlo).
    monto_mxn            NUMERIC(18,2) NOT NULL CHECK (monto_mxn > 0),
    clave_idempotencia   TEXT          NOT NULL UNIQUE CHECK (length(clave_idempotencia) BETWEEN 1 AND 200),

    -- Quien la hizo (maker): una persona con un papel; nunca la cuenta de la empresa.
    creada_por           UUID          NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_creacion_id   UUID          NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    creada_en            TIMESTAMPTZ   NOT NULL,
    expira_en            TIMESTAMPTZ   NOT NULL,

    estado               TEXT          NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN (
                             'PENDIENTE', 'APROBADA', 'RECHAZADA', 'CANCELADA', 'VENCIDA', 'EJECUTADA', 'FALLIDA')),
    -- Quien la aprobó o la rechazó (checker).
    decidida_por         UUID          REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- La sesión que la aprobó, la rechazó o la canceló.
    sesion_cierre_id     UUID          REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    cerrada_en           TIMESTAMPTZ,
    motivo               TEXT          CHECK (char_length(motivo) BETWEEN 3 AND 300 AND motivo = btrim(motivo)
                                              AND motivo !~ '[[:cntrl:]]'),
    -- Por qué no pudo pagarse: el código que respondió la API.
    codigo_fallo         TEXT          CHECK (codigo_fallo ~ '^[A-Z0-9_]{3,80}$'),

    -- La decisión en la bitácora, y la salida que hizo.
    operacion_id         BIGINT        UNIQUE REFERENCES kyc.operaciones_empresa (id) ON DELETE RESTRICT,
    spei_outbound_id     UUID          UNIQUE REFERENCES ifpe.spei_outbound (id) ON DELETE RESTRICT,
    transaccion_id       UUID          UNIQUE REFERENCES ifpe.transacciones (id) ON DELETE RESTRICT,
    transferencia_oro_id UUID          UNIQUE REFERENCES ifpe.transferencias_oro (id) ON DELETE RESTRICT,

    CONSTRAINT ck_pago_empresa_persona CHECK (creada_por <> empresa_id AND decidida_por <> empresa_id),
    CONSTRAINT ck_pago_empresa_cuatro_ojos CHECK (decidida_por <> creada_por),
    CONSTRAINT ck_pago_empresa_sesiones CHECK (decidida_por IS NULL OR sesion_cierre_id <> sesion_creacion_id),
    CONSTRAINT ck_pago_empresa_decisor CHECK (
        (estado IN ('APROBADA', 'RECHAZADA', 'EJECUTADA', 'FALLIDA'))
        = (decidida_por IS NOT NULL AND operacion_id IS NOT NULL)),
    CONSTRAINT ck_pago_empresa_cierre CHECK (
        (estado = 'PENDIENTE') = (cerrada_en IS NULL)
        AND (estado IN ('PENDIENTE', 'VENCIDA')) = (sesion_cierre_id IS NULL)),
    CONSTRAINT ck_pago_empresa_motivo CHECK ((estado = 'RECHAZADA') = (motivo IS NOT NULL)),
    CONSTRAINT ck_pago_empresa_fallo CHECK ((estado = 'FALLIDA') = (codigo_fallo IS NOT NULL)),
    CONSTRAINT ck_pago_empresa_salida CHECK (
        num_nonnulls(spei_outbound_id, transaccion_id, transferencia_oro_id)
        = CASE WHEN estado = 'EJECUTADA' THEN 1 ELSE 0 END),
    CONSTRAINT ck_pago_empresa_vigencia CHECK (expira_en > creada_en),
    CONSTRAINT ck_pago_empresa_carga CHECK (
        jsonb_typeof(carga) = 'object' AND carga ? 'clabe' AND carga ? 'concepto'
        AND CASE tipo
                WHEN 'SPEI_TERCERO'      THEN carga ?& ARRAY['monto', 'beneficiario_nombre', 'beneficiario_rfc_curp',
                                                             'referencia_numerica']
                WHEN 'RETIRO'            THEN carga ?& ARRAY['monto', 'cuenta_vinculada_id', 'referencia_numerica']
                WHEN 'PAGO_ORO_SPEI'     THEN carga ?& ARRAY['monto', 'oro_esperado_mg', 'oro_maximo_mg',
                                                             'cuenta_vinculada_id', 'beneficiario_nombre',
                                                             'beneficiario_rfc_curp', 'referencia_numerica']
                WHEN 'TRANSFERENCIA_MXN' THEN carga ? 'monto'
                ELSE carga ? 'oro_mg'
            END),
    -- El oro máximo no pasa de 0.5 % sobre el que se vio (backend: aprobaciones::MARGEN_ORO_PB).
    CONSTRAINT ck_pago_empresa_oro_maximo CHECK (
        tipo <> 'PAGO_ORO_SPEI'
        OR ((carga ->> 'oro_maximo_mg')::numeric >= (carga ->> 'oro_esperado_mg')::numeric
            AND (carga ->> 'oro_maximo_mg')::numeric <= (carga ->> 'oro_esperado_mg')::numeric * 1.005))
);
CREATE INDEX ix_pago_empresa_lista ON kyc.solicitudes_pago_empresa (empresa_id, creada_en DESC);
CREATE INDEX ix_pago_empresa_pendientes ON kyc.solicitudes_pago_empresa (expira_en) WHERE estado = 'PENDIENTE';

COMMENT ON TABLE kyc.solicitudes_pago_empresa IS
    'Pagos salientes de una persona moral que esperan a una segunda persona (0038): quién lo pidió y desde qué sesión, '
    'la copia inmutable de lo que se paga con su SHA-256, su vencimiento, quién decidió y la salida que hizo.';
COMMENT ON COLUMN kyc.solicitudes_pago_empresa.creada_por IS 'Maker: quien pidió el pago.';
COMMENT ON COLUMN kyc.solicitudes_pago_empresa.decidida_por IS 'Checker: quien lo aprobó o lo rechazó; nunca el maker.';

CREATE FUNCTION kyc.huella_pago_empresa(p_empresa UUID, p_tipo TEXT, p_carga JSONB) RETURNS CHAR(64)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nucleo.sha256_hex(jsonb_build_object('empresa', p_empresa, 'tipo', p_tipo, 'carga', p_carga)::text) $$;

-- Nace PENDIENTE, con su huella y 24 horas; después solo cambian su estado y lo
-- que lo explica, y cada estado final es para siempre.
CREATE FUNCTION kyc.fn_proteger_pago_empresa() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_cambian CONSTANT TEXT[] := ARRAY['estado', 'decidida_por', 'sesion_cierre_id', 'cerrada_en', 'motivo', 'codigo_fallo',
                                       'operacion_id', 'spei_outbound_id', 'transaccion_id', 'transferencia_oro_id'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.estado <> 'PENDIENTE' THEN
            RAISE EXCEPTION 'SC_PAGO_EMPRESA_INMUTABLE: una solicitud de pago nace PENDIENTE'
                USING ERRCODE = 'restrict_violation';
        END IF;
        NEW.creada_en := clock_timestamp();
        NEW.expira_en := NEW.creada_en + interval '24 hours';
        NEW.huella := kyc.huella_pago_empresa(NEW.empresa_id, NEW.tipo, NEW.carga);
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE')
       OR (to_jsonb(NEW) - c_cambian) IS DISTINCT FROM (to_jsonb(OLD) - c_cambian)
       OR NOT ((OLD.estado = 'PENDIENTE' AND NEW.estado IN ('APROBADA', 'RECHAZADA', 'CANCELADA', 'VENCIDA', 'FALLIDA'))
               OR (OLD.estado = 'APROBADA' AND NEW.estado = 'EJECUTADA'
                   AND (NEW.decidida_por, NEW.sesion_cierre_id, NEW.cerrada_en, NEW.operacion_id)
                       IS NOT DISTINCT FROM (OLD.decidida_por, OLD.sesion_cierre_id, OLD.cerrada_en, OLD.operacion_id))) THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_INMUTABLE: una solicitud de pago no cambia y se decide una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF (NEW.estado = 'VENCIDA') <> (OLD.estado = 'PENDIENTE' AND OLD.expira_en <= clock_timestamp())
       AND OLD.estado = 'PENDIENTE' THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_VENCIDO: la solicitud venció el %; pide el pago otra vez', OLD.expira_en
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_pago_empresa_proteger BEFORE INSERT OR UPDATE OR DELETE ON kyc.solicitudes_pago_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_proteger_pago_empresa();
CREATE TRIGGER trg_pago_empresa_no_truncate BEFORE TRUNCATE ON kyc.solicitudes_pago_empresa
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_proteger_pago_empresa();

-- Al COMMIT: lo aprobado se pagó en la misma transacción, y un pago con oro
-- vendió oro.
CREATE FUNCTION kyc.fn_pago_empresa_completo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    SELECT * INTO s FROM kyc.solicitudes_pago_empresa WHERE id = NEW.id;
    IF s.estado = 'APROBADA'
       OR (s.estado = 'EJECUTADA' AND s.tipo = 'PAGO_ORO_SPEI'
           AND NOT EXISTS (SELECT 1 FROM ifpe.pagos_oro_spei p WHERE p.spei_outbound_id = s.spei_outbound_id)) THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_INCOHERENTE: la solicitud % se aprobó sin su pago', s.id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_pago_empresa_completo AFTER UPDATE ON kyc.solicitudes_pago_empresa
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kyc.fn_pago_empresa_completo();

-- -----------------------------------------------------------------------------
-- 3. Pedir, rechazar, cancelar y vencer
-- -----------------------------------------------------------------------------
-- Un paso de una persona en la bitácora de la empresa (0037), sin monto: no
-- cuenta en sus límites.
CREATE FUNCTION kyc.anotar_paso_pago(p_empresa UUID, p_usuario UUID, p_accion TEXT, p_solicitud UUID) RETURNS BIGINT
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    INSERT INTO kyc.operaciones_empresa (empresa_id, usuario_id, papel_id, rol, accion, referencia_id, txid)
    SELECT u.empresa_id, u.usuario_id, u.id, u.rol, p_accion, p_solicitud, txid_current()
      FROM kyc.usuarios_empresa u
     WHERE u.empresa_id = p_empresa AND u.usuario_id = p_usuario AND u.estado = 'ACTIVO'
    RETURNING id
$$;

-- La sesión es de la persona y está vigente; con `p_reforzada`, además, con su
-- ventana de verificación reforzada abierta.
CREATE FUNCTION kyc.exigir_sesion_de(p_persona UUID, p_sesion UUID, p_reforzada BOOLEAN) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_reforzada AND kyc.sesion_con_ventana(p_persona, p_sesion) IS NOT TRUE THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: confirma tu identidad para continuar' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM kyc.sesiones s
                    WHERE s.id = p_sesion AND s.cliente_id = p_persona AND s.revocada_en IS NULL AND s.expira_en > now()) THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_SESION: la sesión no es de quien decide' USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- Quiénes pueden aprobar un pago de la empresa que pidió `p_creada_por`: a
-- ellos se les avisa, y sin ninguno no se pide.
CREATE FUNCTION kyc.aprobadores_de_pago(p_empresa UUID, p_creada_por UUID) RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT u.usuario_id FROM kyc.usuarios_empresa u
     WHERE u.empresa_id = p_empresa AND u.usuario_id <> p_creada_por AND u.estado = 'ACTIVO'
       AND u.rol = 'ADMIN_TESORERIA' AND kyc.puede_operar(u.usuario_id)
$$;

-- Quien decide: otra persona, con papel ADMIN_TESORERIA activo y en condiciones
-- de operar. Bloquea su papel: una revocación espera a que termine.
CREATE FUNCTION kyc.exigir_aprobador(p_empresa UUID, p_creada_por UUID, p_aprobador UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_aprobador = p_creada_por THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien pide un pago no puede aprobarlo ni rechazarlo; lo decide otra persona'
            USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM kyc.usuarios_empresa
      WHERE empresa_id = p_empresa AND usuario_id = p_aprobador AND estado = 'ACTIVO' AND rol = 'ADMIN_TESORERIA'
        FOR SHARE;
    IF NOT FOUND OR kyc.puede_operar(p_aprobador) IS NOT TRUE THEN
        RAISE EXCEPTION 'SC_APROBADOR_NO_AUTORIZADO: solo otra persona con papel ADMIN_TESORERIA decide un pago de la empresa'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
END
$$;

-- Pide un pago. Lo pide la persona que actúa por la empresa
-- (`sc.actor_empresa`); sin ella, la sesión es la de la cuenta de la empresa,
-- que no pide pagos. La misma clave con el mismo pago devuelve la misma
-- solicitud (`nueva` = false).
CREATE FUNCTION kyc.solicitar_pago_empresa(p_empresa UUID, p_tipo TEXT, p_carga JSONB, p_monto NUMERIC, p_clave TEXT,
                                           p_sesion UUID)
RETURNS TABLE (solicitud_id UUID, nueva BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor UUID := kyc.actor_empresa();
    v_monto NUMERIC(18,2) := round(p_monto, 2);
    v_usado NUMERIC;
    u       kyc.usuarios_empresa%ROWTYPE;
    s       kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    IF v_actor IS NULL OR v_actor = p_empresa THEN
        RAISE EXCEPTION 'SC_EMPRESA_NO_PIDE_PAGOS: la cuenta de la empresa no pide pagos: lo hace una persona con un papel en su tesorería, desde su propia sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM kyc.exigir_sesion_de(v_actor, p_sesion, true);
    SELECT * INTO u FROM kyc.usuarios_empresa
     WHERE empresa_id = p_empresa AND usuario_id = v_actor AND estado = 'ACTIVO';
    IF u.id IS NULL OR u.rol NOT IN ('ADMIN_TESORERIA', 'OPERADOR_PAGOS') OR kyc.puede_operar(v_actor) IS NOT TRUE THEN
        RAISE EXCEPTION 'SC_ROL_EMPRESA_INSUFICIENTE: tu papel en la tesorería de la empresa no permite pedir pagos'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO s FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = p_clave;
    IF s.id IS NULL THEN
        -- Los límites se revisan otra vez, con el dinero bloqueado, al ejecutar.
        IF u.rol = 'OPERADOR_PAGOS' THEN
            SELECT coalesce(sum(m), 0) INTO v_usado
              FROM (SELECT max(o.monto_mxn) AS m FROM kyc.operaciones_empresa o
                     WHERE o.empresa_id = p_empresa AND o.usuario_id = v_actor
                       AND o.creado_en >= ifpe.fin_dia_cdmx(ifpe.dia_cdmx(clock_timestamp()) - 1)
                     GROUP BY o.txid) x;
            IF u.limite_operacion_mxn IS NULL OR u.limite_diario_mxn IS NULL
               OR v_monto > u.limite_operacion_mxn OR v_usado + v_monto > u.limite_diario_mxn THEN
                RAISE EXCEPTION 'SC_LIMITE_PAPEL_EXCEDIDO: el pago (% MXN) excede tus límites (por operación: % MXN; por día: % MXN; usado hoy: % MXN)',
                    v_monto, coalesce(u.limite_operacion_mxn, 0), coalesce(u.limite_diario_mxn, 0), v_usado
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM kyc.aprobadores_de_pago(p_empresa, v_actor)) THEN
            RAISE EXCEPTION 'SC_SIN_SEGUNDO_APROBADOR: la empresa necesita otra persona con papel ADMIN_TESORERIA que apruebe sus pagos'
                USING ERRCODE = 'check_violation';
        END IF;
        INSERT INTO kyc.solicitudes_pago_empresa (empresa_id, tipo, carga, monto_mxn, clave_idempotencia, creada_por,
                                                  sesion_creacion_id)
        VALUES (p_empresa, p_tipo, p_carga, v_monto, p_clave, v_actor, p_sesion)
        ON CONFLICT (clave_idempotencia) DO NOTHING
        RETURNING * INTO s;
        IF s.id IS NOT NULL THEN
            PERFORM kyc.anotar_paso_pago(p_empresa, v_actor, 'PAGO_SOLICITADO', s.id);
            RETURN QUERY SELECT s.id, true;
            RETURN;
        END IF;
        -- Otra petición con la misma clave ganó.
        SELECT * INTO s FROM kyc.solicitudes_pago_empresa WHERE clave_idempotencia = p_clave;
    END IF;
    IF (s.empresa_id, s.tipo, s.carga, s.creada_por) IS DISTINCT FROM (p_empresa, p_tipo, p_carga, v_actor) THEN
        RAISE EXCEPTION 'SC_CLAVE_IDEMPOTENCIA_REUTILIZADA: la clave de idempotencia ya se usó para otro pago'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN QUERY SELECT s.id, false;
END
$$;

-- La solicitud de la empresa, bloqueada y todavía pendiente.
CREATE FUNCTION kyc.bloquear_pago_pendiente(p_solicitud UUID, p_empresa UUID) RETURNS kyc.solicitudes_pago_empresa
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    SELECT * INTO s FROM kyc.solicitudes_pago_empresa WHERE id = p_solicitud AND empresa_id = p_empresa FOR UPDATE;
    IF s.id IS NULL THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_NO_ENCONTRADO: la solicitud no existe' USING ERRCODE = 'no_data_found';
    END IF;
    IF s.estado <> 'PENDIENTE' THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_NO_PENDIENTE: la solicitud ya no está pendiente (%)', s.estado
            USING ERRCODE = 'check_violation';
    END IF;
    IF s.expira_en <= clock_timestamp() THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_VENCIDO: la solicitud venció el %; pide el pago otra vez', s.expira_en
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN s;
END
$$;

-- Lo que exige aprobar, antes de intentar el pago (el trigger de la salida lo
-- repite). `p_huella`: la de lo que el aprobador tiene en pantalla.
CREATE FUNCTION kyc.revisar_aprobacion_pago(p_solicitud UUID, p_empresa UUID, p_aprobador UUID, p_sesion UUID,
                                            p_huella TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    s := kyc.bloquear_pago_pendiente(p_solicitud, p_empresa);
    PERFORM kyc.exigir_aprobador(p_empresa, s.creada_por, p_aprobador);
    PERFORM kyc.exigir_sesion_de(p_aprobador, p_sesion, true);
    IF s.huella::text IS DISTINCT FROM p_huella THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_DISTINTO: lo que apruebas no es lo que se pidió; vuelve a cargar la solicitud'
            USING ERRCODE = 'check_violation';
    END IF;
END
$$;

CREATE FUNCTION kyc.rechazar_pago_empresa(p_solicitud UUID, p_empresa UUID, p_sesion UUID, p_motivo TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor UUID := coalesce(kyc.actor_empresa(), p_empresa);
    s       kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    s := kyc.bloquear_pago_pendiente(p_solicitud, p_empresa);
    PERFORM kyc.exigir_aprobador(p_empresa, s.creada_por, v_actor);
    PERFORM kyc.exigir_sesion_de(v_actor, p_sesion, false);
    UPDATE kyc.solicitudes_pago_empresa
       SET estado = 'RECHAZADA', decidida_por = v_actor, sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp(),
           motivo = p_motivo, operacion_id = kyc.anotar_paso_pago(p_empresa, v_actor, 'PAGO_RECHAZADO', s.id)
     WHERE id = s.id;
END
$$;

CREATE FUNCTION kyc.cancelar_pago_empresa(p_solicitud UUID, p_empresa UUID, p_sesion UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor UUID := coalesce(kyc.actor_empresa(), p_empresa);
    s       kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    s := kyc.bloquear_pago_pendiente(p_solicitud, p_empresa);
    IF s.creada_por <> v_actor THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_AJENO: solo quien pidió el pago lo cancela' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM kyc.exigir_sesion_de(v_actor, p_sesion, false);
    UPDATE kyc.solicitudes_pago_empresa
       SET estado = 'CANCELADA', sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp()
     WHERE id = s.id;
    PERFORM kyc.anotar_paso_pago(p_empresa, v_actor, 'PAGO_CANCELADO', s.id);
END
$$;

-- Se aprobó y el pago no pudo hacerse (sin saldo, sin límite, más oro del
-- máximo...): su transacción ya se deshizo y esta lo deja dicho. false: alguien
-- más la decidió entretanto, o venció.
CREATE FUNCTION kyc.registrar_fallo_pago_empresa(p_solicitud UUID, p_empresa UUID, p_aprobador UUID, p_sesion UUID,
                                                 p_codigo TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    SELECT * INTO s FROM kyc.solicitudes_pago_empresa WHERE id = p_solicitud AND empresa_id = p_empresa FOR UPDATE;
    IF s.id IS NULL OR s.estado <> 'PENDIENTE' OR s.expira_en <= clock_timestamp() THEN
        RETURN false;
    END IF;
    PERFORM kyc.exigir_aprobador(p_empresa, s.creada_por, p_aprobador);
    PERFORM kyc.exigir_sesion_de(p_aprobador, p_sesion, false);
    UPDATE kyc.solicitudes_pago_empresa
       SET estado = 'FALLIDA', decidida_por = p_aprobador, sesion_cierre_id = p_sesion, cerrada_en = clock_timestamp(),
           codigo_fallo = p_codigo, operacion_id = kyc.anotar_paso_pago(p_empresa, p_aprobador, 'PAGO_FALLIDO', s.id)
     WHERE id = s.id;
    RETURN true;
END
$$;

-- Deja VENCIDA cada solicitud pendiente que pasó su hora (el backend la llama
-- cada minuto; una vencida ya no se ejecuta aunque siga PENDIENTE).
CREATE FUNCTION kyc.vencer_pagos_empresa() RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    n INTEGER;
BEGIN
    UPDATE kyc.solicitudes_pago_empresa SET estado = 'VENCIDA', cerrada_en = clock_timestamp()
     WHERE id IN (SELECT id FROM kyc.solicitudes_pago_empresa
                   WHERE estado = 'PENDIENTE' AND expira_en <= clock_timestamp()
                   ORDER BY expira_en LIMIT 500 FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. Cada salida: su sesión y, si es de una empresa, su aprobación
-- -----------------------------------------------------------------------------
-- El backend fija, al ejecutar una solicitud, `sc.pago_empresa` (cuál) y
-- `sc.aprobador_empresa` (quién aprueba); la sesión es la del aprobador.
CREATE FUNCTION ifpe.fn_salida_autorizada() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente   UUID;
    v_destino   UUID;
    v_aprobador UUID := nullif(current_setting('sc.aprobador_empresa', true), '')::uuid;
    v_solicitud UUID := nullif(current_setting('sc.pago_empresa', true), '')::uuid;
    v_igual     BOOLEAN;
    v_op        BIGINT;
    s           kyc.solicitudes_pago_empresa%ROWTYPE;
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'spei_outbound' THEN v_cliente := NEW.cliente_id;
        WHEN 'transferencias_oro' THEN v_cliente := NEW.cliente_origen_id;
        ELSE SELECT cliente_id INTO v_cliente FROM ifpe.cuentas WHERE id = NEW.cuenta_origen_id;
    END CASE;

    -- 1. La sesión es de quien paga, de quien actúa por la empresa o de quien
    --    aprueba, y acaba de confirmar su identidad.
    IF NEW.sesion_id IS NOT NULL
       AND NOT (kyc.sesion_con_ventana(v_cliente, NEW.sesion_id)
                OR coalesce(kyc.sesion_con_ventana(kyc.actor_empresa(), NEW.sesion_id), false)
                OR coalesce(kyc.sesion_con_ventana(v_aprobador, NEW.sesion_id), false)) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: confirma tu identidad para continuar' USING ERRCODE = 'check_violation';
    END IF;

    -- 2. Cuatro ojos: solo las personas morales.
    IF (SELECT tipo_persona FROM kyc.clientes WHERE id = v_cliente) IS DISTINCT FROM 'MORAL' THEN
        RETURN NULL;
    END IF;
    IF v_solicitud IS NULL OR v_aprobador IS NULL THEN
        RAISE EXCEPTION 'SC_APROBACION_REQUERIDA: un pago de una empresa necesita la aprobación de una segunda persona'
            USING ERRCODE = 'check_violation';
    END IF;
    s := kyc.bloquear_pago_pendiente(v_solicitud, v_cliente);
    PERFORM kyc.exigir_aprobador(v_cliente, s.creada_por, v_aprobador);
    PERFORM kyc.exigir_sesion_de(v_aprobador, NEW.sesion_id, true);
    -- El pago corre a nombre de quien lo pidió: sus límites son los que cuentan.
    IF kyc.actor_empresa() IS DISTINCT FROM s.creada_por THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_INCOHERENTE: el pago no corre a nombre de quien lo pidió'
            USING ERRCODE = 'check_violation';
    END IF;

    -- 3. Lo que sale es lo que se guardó.
    IF s.huella <> kyc.huella_pago_empresa(s.empresa_id, s.tipo, s.carga) THEN
        v_igual := false;
    ELSIF TG_TABLE_NAME = 'spei_outbound' THEN
        v_igual := s.tipo IN ('SPEI_TERCERO', 'RETIRO', 'PAGO_ORO_SPEI')
            AND NEW.monto = (s.carga ->> 'monto')::numeric
            AND NEW.beneficiario_clabe = s.carga ->> 'clabe'
            AND NEW.concepto = s.carga ->> 'concepto'
            AND NEW.referencia_numerica = (s.carga ->> 'referencia_numerica')::integer
            AND NEW.cuenta_vinculada_id IS NOT DISTINCT FROM (s.carga ->> 'cuenta_vinculada_id')::uuid
            -- Sin cuenta vinculada, el pago es a un tercero: el que se guardó.
            AND (NEW.cuenta_vinculada_id IS NOT NULL
                 OR (NEW.beneficiario_nombre = s.carga ->> 'beneficiario_nombre'
                     AND NEW.beneficiario_rfc_curp IS NOT DISTINCT FROM s.carga ->> 'beneficiario_rfc_curp'));
    ELSE
        IF TG_TABLE_NAME = 'transferencias_oro' THEN
            v_igual := s.tipo = 'TRANSFERENCIA_ORO' AND NEW.monto_mg = (s.carga ->> 'oro_mg')::numeric;
            v_destino := NEW.cliente_destino_id;
        ELSE
            v_igual := s.tipo = 'TRANSFERENCIA_MXN' AND NEW.monto = (s.carga ->> 'monto')::numeric;
            SELECT cliente_id INTO v_destino FROM ifpe.cuentas WHERE id = NEW.cuenta_destino_id;
        END IF;
        v_igual := v_igual AND NEW.concepto IS NOT DISTINCT FROM s.carga ->> 'concepto'
            AND EXISTS (SELECT 1 FROM ifpe.clabes_asignadas a JOIN ifpe.cuentas c ON c.id = a.cuenta_id
                         WHERE a.clabe = s.carga ->> 'clabe' AND a.activa AND c.cliente_id = v_destino);
    END IF;
    IF v_igual IS NOT TRUE THEN
        RAISE EXCEPTION 'SC_PAGO_EMPRESA_INCOHERENTE: el pago no es el que se aprobó' USING ERRCODE = 'check_violation';
    END IF;

    -- 4. Aprobada y ejecutada, en esta misma transacción.
    v_op := kyc.anotar_paso_pago(v_cliente, v_aprobador, 'PAGO_APROBADO', s.id);
    UPDATE kyc.solicitudes_pago_empresa
       SET estado = 'APROBADA', decidida_por = v_aprobador, sesion_cierre_id = NEW.sesion_id,
           cerrada_en = clock_timestamp(), operacion_id = v_op
     WHERE id = s.id;
    UPDATE kyc.solicitudes_pago_empresa
       SET estado = 'EJECUTADA',
           spei_outbound_id     = CASE WHEN TG_TABLE_NAME = 'spei_outbound' THEN NEW.id END,
           transferencia_oro_id = CASE WHEN TG_TABLE_NAME = 'transferencias_oro' THEN NEW.id END,
           transaccion_id       = CASE WHEN TG_TABLE_NAME = 'transacciones' THEN NEW.id END
     WHERE id = s.id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_spei_outbound_cuatro_ojos AFTER INSERT ON ifpe.spei_outbound
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_salida_autorizada();
CREATE TRIGGER trg_ifpe_transferencias_oro_cuatro_ojos AFTER INSERT ON ifpe.transferencias_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_salida_autorizada();
-- Un RETIRO del ledger siempre es de una orden SPEI (0005): ahí se revisa.
CREATE TRIGGER trg_ifpe_tx_cuatro_ojos AFTER INSERT ON ifpe.transacciones
    FOR EACH ROW WHEN (NEW.tipo = 'TRANSFERENCIA') EXECUTE FUNCTION ifpe.fn_salida_autorizada();

-- Un pago con oro de una empresa no vende más oro del que se aprobó.
CREATE FUNCTION ifpe.fn_pago_oro_dentro_del_maximo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_mg     NUMERIC;
    v_maximo NUMERIC;
BEGIN
    IF (SELECT tipo_persona FROM kyc.clientes WHERE id = NEW.cliente_id) IS DISTINCT FROM 'MORAL' THEN
        RETURN NULL;
    END IF;
    SELECT monto_mg INTO v_mg FROM ifpe.conversiones_oro WHERE id = NEW.conversion_oro_id;
    SELECT (carga ->> 'oro_maximo_mg')::numeric INTO v_maximo
      FROM kyc.solicitudes_pago_empresa WHERE spei_outbound_id = NEW.spei_outbound_id AND tipo = 'PAGO_ORO_SPEI';
    IF v_maximo IS NULL OR v_mg > v_maximo THEN
        RAISE EXCEPTION 'SC_ORO_MAXIMO_EXCEDIDO: el pago vendería % mg de oro y se aprobaron hasta %', v_mg, v_maximo
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_pagos_oro_maximo AFTER INSERT ON ifpe.pagos_oro_spei
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_pago_oro_dentro_del_maximo();

-- -----------------------------------------------------------------------------
-- 5. Avisos: quién debe aprobar, y qué pasó con lo que se pidió
-- -----------------------------------------------------------------------------
-- Un renglón por persona y suceso, escrito en la misma transacción que lo
-- causa. Se copian la empresa y el importe: quien recibe el aviso lee lo suyo
-- con su propia cuenta, sin ver la solicitud (que es de la empresa). El motivo
-- de un rechazo o de una falla se lee en la tesorería, no aquí.
CREATE TABLE kyc.avisos_pago_empresa (
    id           BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    cliente_id   UUID          NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    solicitud_id UUID          NOT NULL REFERENCES kyc.solicitudes_pago_empresa (id) ON DELETE RESTRICT,
    tipo         TEXT          NOT NULL CHECK (tipo IN (
                     'PAGO_POR_APROBAR',                      -- a cada persona que puede aprobarlo
                     'PAGO_EMPRESA_APROBADO', 'PAGO_EMPRESA_RECHAZADO',
                     'PAGO_EMPRESA_VENCIDO', 'PAGO_EMPRESA_FALLIDO')), -- a quien lo pidió
    empresa      TEXT          NOT NULL,
    monto_mxn    NUMERIC(18,2) NOT NULL,
    ocurrido_en  TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT ux_aviso_pago_empresa UNIQUE (cliente_id, solicitud_id, tipo)
);
CREATE INDEX ix_avisos_pago_empresa_cliente ON kyc.avisos_pago_empresa (cliente_id, ocurrido_en);
COMMENT ON TABLE kyc.avisos_pago_empresa IS
    'Avisos de los pagos de una empresa (0038): a quienes pueden aprobar uno, cuando se pide; a quien lo pidió, cuando se '
    'paga, se rechaza, vence o no puede hacerse. Los muestra kyc.v_notificaciones.';

CREATE TRIGGER trg_avisos_pago_empresa_inmutable BEFORE UPDATE OR DELETE ON kyc.avisos_pago_empresa
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_avisos_pago_empresa_no_truncate BEFORE TRUNCATE ON kyc.avisos_pago_empresa
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
-- En tiempo real: el timbre de cada quien (0028).
CREATE TRIGGER trg_avisos_pago_empresa_avisar AFTER INSERT ON kyc.avisos_pago_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_avisar_notificaciones();

CREATE FUNCTION kyc.fn_anotar_avisos_pago() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_empresa TEXT;
    v_tipo    TEXT;
BEGIN
    SELECT left(razon_social, 120) INTO v_empresa FROM kyc.empresas_perfil WHERE cliente_id = NEW.empresa_id;
    IF TG_OP = 'INSERT' THEN
        INSERT INTO kyc.avisos_pago_empresa (cliente_id, solicitud_id, tipo, empresa, monto_mxn)
        SELECT a, NEW.id, 'PAGO_POR_APROBAR', v_empresa, NEW.monto_mxn
          FROM kyc.aprobadores_de_pago(NEW.empresa_id, NEW.creada_por) a;
        RETURN NULL;
    END IF;
    -- La cancela quien la pidió: no hay a quién avisar. APROBADA dura lo que tarda en pagarse.
    v_tipo := CASE NEW.estado WHEN 'EJECUTADA' THEN 'PAGO_EMPRESA_APROBADO' WHEN 'RECHAZADA' THEN 'PAGO_EMPRESA_RECHAZADO'
                              WHEN 'VENCIDA' THEN 'PAGO_EMPRESA_VENCIDO' WHEN 'FALLIDA' THEN 'PAGO_EMPRESA_FALLIDO' END;
    IF v_tipo IS NOT NULL THEN
        INSERT INTO kyc.avisos_pago_empresa (cliente_id, solicitud_id, tipo, empresa, monto_mxn)
        VALUES (NEW.creada_por, NEW.id, v_tipo, v_empresa, NEW.monto_mxn);
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_pago_empresa_avisos AFTER INSERT OR UPDATE OF estado ON kyc.solicitudes_pago_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_anotar_avisos_pago();

-- Marcarlos como leídos: el id de la vista lleva el prefijo `pe`.
ALTER TABLE kyc.notificaciones_leidas DROP CONSTRAINT ck_notificacion_id;
ALTER TABLE kyc.notificaciones_leidas ADD CONSTRAINT ck_notificacion_id
    CHECK (notificacion_id ~ '^(pt|sp|ts|tr|td|tb|ev|pe)-[0-9a-f-]{1,36}$');

-- La vista de 0029, igual salvo por los pagos de una empresa (`monto`, los
-- pesos; `nombre`, la razón social; `referencia`, la solicitud). Sus
-- privilegios y su comentario se conservan.
CREATE OR REPLACE VIEW kyc.v_notificaciones WITH (security_invoker = true) AS
SELECT n.cliente_id, n.id, n.categoria, n.tipo, n.ocurrida_en, n.ticker, n.cantidad, n.precio, n.objetivo, n.monto,
       n.sentido, n.nombre, n.banco, n.cuenta, n.ip, n.numero, n.motivo, n.referencia,
       (n.ocurrida_en <= kyc.notificaciones_inicio()
        OR EXISTS (SELECT 1 FROM kyc.notificaciones_leidas l
                    WHERE l.cliente_id = n.cliente_id AND l.notificacion_id = n.id)) AS leida
  FROM (
    -- Un objetivo de precio alcanzado.
    SELECT a.cliente_id, 'pt-' || a.id AS id, 'MERCADO' AS categoria, 'OBJETIVO_ALCANZADO' AS tipo,
           a.disparada_en AS ocurrida_en, a.ticker, NULL::numeric AS cantidad, a.precio_disparo AS precio,
           a.precio_objetivo AS objetivo, NULL::numeric AS monto, a.direccion AS sentido, NULL::text AS nombre,
           NULL::text AS banco, NULL::text AS cuenta, NULL::text AS ip, NULL::integer AS numero, NULL::text AS motivo,
           a.id AS referencia
      FROM mercado.alertas_precio a
     WHERE a.estado = 'DISPARADA' AND a.disparada_en > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Una compra de un plan de ahorro: hecha (con su orden) u omitida (con su motivo, si es de cara al cliente).
    SELECT e.cliente_id, 'sp-' || e.id, 'MERCADO',
           CASE e.evento WHEN 'EJECUTADO' THEN 'COMPRA_PROGRAMADA' ELSE 'COMPRA_PROGRAMADA_OMITIDA' END,
           e.ocurrido_en, p.ticker, o.cantidad, o.precio, NULL, coalesce(o.monto, e.monto), p.frecuencia, NULL, NULL,
           NULL, NULL, NULL,
           CASE WHEN e.evento = 'OMITIDO' THEN
               CASE WHEN e.motivo IN ('SALDO_INSUFICIENTE', 'MERCADO_CERRADO', 'MERCADO_NO_DISPONIBLE',
                                      'MONTO_INSUFICIENTE', 'KYC_NO_VERIFICADO')
                    THEN e.motivo ELSE 'NO_DISPONIBLE' END
           END,
           e.plan_id
      FROM mercado.eventos_plan e
      JOIN mercado.planes_ahorro p ON p.id = e.plan_id
      LEFT JOIN mercado.ordenes o ON o.id = e.orden_id
     WHERE e.evento IN ('EJECUTADO', 'OMITIDO') AND e.ocurrido_en > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Un envío liquidado (también el que después regresó: su devolución es otra notificación).
    SELECT s.cliente_id, 'ts-' || s.id, 'TRANSFERENCIAS', 'ENVIO_LIQUIDADO', s.liquidada_en, NULL, NULL, NULL, NULL,
           s.monto, CASE WHEN s.cuenta_vinculada_id IS NOT NULL THEN 'RETIRO' ELSE 'PAGO' END,
           s.beneficiario_nombre, s.banco_receptor::text, right(s.beneficiario_clabe::text, 4), NULL, NULL, NULL, s.id
      FROM ifpe.spei_outbound s
     WHERE s.liquidada_en > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Un envío cuyo dinero volvió a la bóveda: el banco receptor lo regresó, o no salió.
    SELECT s.cliente_id, 'tr-' || s.id, 'TRANSFERENCIAS',
           CASE s.estado WHEN 'DEVUELTA' THEN 'ENVIO_DEVUELTO' ELSE 'ENVIO_RECHAZADO' END,
           coalesce(s.finalizada_en, s.actualizado_en), NULL, NULL, NULL, NULL, s.monto,
           CASE WHEN s.cuenta_vinculada_id IS NOT NULL THEN 'RETIRO' ELSE 'PAGO' END,
           s.beneficiario_nombre, s.banco_receptor::text, right(s.beneficiario_clabe::text, 4), NULL, NULL, NULL, s.id
      FROM ifpe.spei_outbound s
     WHERE s.estado IN ('DEVUELTA', 'RECHAZADA')
       AND coalesce(s.finalizada_en, s.actualizado_en) > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Un depósito: abonado, o devuelto al emisor sin que la cuenta lo recibiera (sin causa).
    SELECT c.cliente_id, CASE i.estado WHEN 'ABONADO' THEN 'td-' ELSE 'tb-' END || i.id, 'TRANSFERENCIAS',
           CASE i.estado WHEN 'ABONADO' THEN 'DEPOSITO_RECIBIDO' ELSE 'DEPOSITO_DEVUELTO' END,
           i.recibido_en, NULL, NULL, NULL, NULL, i.monto, 'DEPOSITO', i.nombre_ordenante,
           right(i.institucion_emisora::text, 3), right(i.cuenta_ordenante, 4), NULL, NULL, NULL, i.id
      FROM ifpe.spei_inbound i
      JOIN ifpe.cuentas c ON c.id = i.cuenta_id
     WHERE i.estado IN ('ABONADO', 'DEVUELTO') AND i.recibido_en > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Cada paso de una aclaración SPEI (la bitácora, 0025), con su folio y el SPEI que aclara.
    SELECT e.cliente_id, 'ev-' || e.id, 'TRANSFERENCIAS', replace(e.evento, 'ACLARACION_SPEI_', 'ACLARACION_'),
           e.ocurrido_en, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, a.numero, NULL,
           coalesce(a.spei_outbound_id, a.spei_inbound_id)
      FROM kyc.eventos_autenticacion e
      JOIN ifpe.aclaraciones_spei a ON a.cliente_id = e.cliente_id AND a.numero = e.detalle::integer
     WHERE e.evento IN ('ACLARACION_SPEI_ABIERTA', 'ACLARACION_SPEI_EN_REVISION', 'ACLARACION_SPEI_RESUELTA',
                        'ACLARACION_SPEI_RECHAZADA')
       AND e.ocurrido_en > now() - kyc.notificaciones_horizonte()
    UNION ALL
    -- Seguridad y cuenta (la bitácora): cada cambio, con el dispositivo y la IP de quien lo hizo.
    SELECT e.cliente_id, 'ev-' || e.id, 'SEGURIDAD',
           CASE e.evento WHEN 'SESIONES_REVOCADAS' THEN 'SESIONES_CERRADAS'
                         WHEN 'PREFERENCIAS_ACTUALIZADAS' THEN 'INACTIVIDAD_ACTUALIZADA'
                         WHEN 'CUENTA_BLOQUEADA' THEN 'INICIO_PAUSADO'
                         ELSE e.evento END,
           e.ocurrido_en, NULL, NULL, NULL, NULL, NULL, NULL, e.dispositivo, NULL, NULL, host(e.ip),
           e.detalle::integer, NULL, NULL
      FROM kyc.eventos_autenticacion e
     WHERE e.ocurrido_en > now() - kyc.notificaciones_horizonte()
       AND (e.evento IN ('CONTRASENA_CAMBIADA', 'CONTRASENA_RESTABLECIDA', 'RESTABLECIMIENTO_SOLICITADO',
                         'MFA_ACTIVADO', 'MFA_DESACTIVADO', 'PASSKEY_REGISTRADA', 'PASSKEY_REVOCADA',
                         'CODIGOS_RECUPERACION_GENERADOS', 'CODIGO_RECUPERACION_USADO', 'CUENTA_BLOQUEADA',
                         'PREFERENCIAS_ACTUALIZADAS', 'BENEFICIARIOS_DESIGNADOS', 'W8BEN_CERTIFICADO',
                         'PERFIL_INVERSIONISTA_ACTUALIZADO')
            -- Las que cerró el propio cliente; no las que cerró un operador.
            OR (e.evento = 'SESIONES_REVOCADAS' AND e.sesion_id IS NOT NULL))
    UNION ALL
    -- Un inicio de sesión desde un dispositivo que la cuenta no usó en 180 días; nunca el primero de todos.
    SELECT e.cliente_id, 'ev-' || e.id, 'SEGURIDAD', 'INICIO_NUEVO_DISPOSITIVO', e.ocurrido_en, NULL, NULL, NULL,
           NULL, NULL, NULL, e.dispositivo, NULL, NULL, host(e.ip), NULL, NULL, NULL
      FROM kyc.eventos_autenticacion e
     WHERE e.evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY')
       AND e.ocurrido_en > now() - kyc.notificaciones_horizonte()
       AND EXISTS (SELECT 1 FROM kyc.eventos_autenticacion p
                    WHERE p.cliente_id = e.cliente_id AND p.evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY')
                      AND p.id < e.id)
       AND NOT EXISTS (SELECT 1 FROM kyc.eventos_autenticacion p
                        WHERE p.cliente_id = e.cliente_id
                          AND p.evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY')
                          AND p.dispositivo IS NOT DISTINCT FROM e.dispositivo AND p.id < e.id
                          AND p.ocurrido_en > e.ocurrido_en - interval '180 days')
    UNION ALL
    -- Los pagos de una empresa que esperan a esta persona, o que pidió ella (0038).
    SELECT a.cliente_id, 'pe-' || a.id, 'TRANSFERENCIAS', a.tipo, a.ocurrido_en, NULL, NULL, NULL, NULL, a.monto_mxn, NULL,
           a.empresa, NULL, NULL, NULL, NULL, NULL, a.solicitud_id
      FROM kyc.avisos_pago_empresa a
     WHERE a.ocurrido_en > now() - kyc.notificaciones_horizonte()
  ) n;

-- -----------------------------------------------------------------------------
-- 6. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- Nadie escribe la tabla directamente: solo estas funciones.
REVOKE ALL ON FUNCTION nucleo.sesion_actual(), ifpe.fn_sesion_de_orden_inmutable(),
                       kyc.huella_pago_empresa(UUID, TEXT, JSONB), kyc.fn_proteger_pago_empresa(),
                       kyc.fn_pago_empresa_completo(), kyc.anotar_paso_pago(UUID, UUID, TEXT, UUID),
                       kyc.exigir_sesion_de(UUID, UUID, BOOLEAN), kyc.exigir_aprobador(UUID, UUID, UUID),
                       kyc.aprobadores_de_pago(UUID, UUID), kyc.fn_anotar_avisos_pago(),
                       kyc.solicitar_pago_empresa(UUID, TEXT, JSONB, NUMERIC, TEXT, UUID),
                       kyc.bloquear_pago_pendiente(UUID, UUID),
                       kyc.revisar_aprobacion_pago(UUID, UUID, UUID, UUID, TEXT),
                       kyc.rechazar_pago_empresa(UUID, UUID, UUID, TEXT), kyc.cancelar_pago_empresa(UUID, UUID, UUID),
                       kyc.registrar_fallo_pago_empresa(UUID, UUID, UUID, UUID, TEXT), kyc.vencer_pagos_empresa(),
                       ifpe.fn_salida_autorizada(), ifpe.fn_pago_oro_dentro_del_maximo()
    FROM PUBLIC;
-- El valor por omisión de `sesion_id` corre con el rol que escribe el movimiento.
GRANT EXECUTE ON FUNCTION nucleo.sesion_actual()
    TO sc_ifpe, sc_puente, sc_spei, sc_mercado, sc_divisas, sc_oro;
GRANT EXECUTE ON FUNCTION kyc.solicitar_pago_empresa(UUID, TEXT, JSONB, NUMERIC, TEXT, UUID),
                          kyc.revisar_aprobacion_pago(UUID, UUID, UUID, UUID, TEXT),
                          kyc.rechazar_pago_empresa(UUID, UUID, UUID, TEXT),
                          kyc.cancelar_pago_empresa(UUID, UUID, UUID),
                          kyc.registrar_fallo_pago_empresa(UUID, UUID, UUID, UUID, TEXT),
                          kyc.vencer_pagos_empresa()
    TO sc_kyc;
GRANT SELECT ON kyc.solicitudes_pago_empresa TO sc_kyc, sc_cliente, sc_auditor;

ALTER TABLE kyc.solicitudes_pago_empresa ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.solicitudes_pago_empresa USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.solicitudes_pago_empresa AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual()) WITH CHECK (false);

GRANT SELECT ON kyc.avisos_pago_empresa TO sc_cliente, sc_auditor;
ALTER TABLE kyc.avisos_pago_empresa ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.avisos_pago_empresa USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.avisos_pago_empresa AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false);
