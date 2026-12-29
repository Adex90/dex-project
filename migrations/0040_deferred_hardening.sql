-- =============================================================================
-- 0040 · Lo que quedó pendiente de 0039: sesión obligatoria en los pagos
--        personales, llaves del personal, factores perdidos, declaraciones
--        tardías, reclamos de depósito, notas aprobadas, avisos sin perder,
--        estados de cuenta guardados y totales de actividad
-- =============================================================================
--
--  1. La sesión de cada salida, también para una persona física (riesgo 36).
--     0038 la exige a las empresas; aquí un CHECK se la exige a todo pago nuevo.
--     NOT VALID: los pagos anteriores a 0038 no la tienen y se quedan como están.
--  2. Llaves de acceso del personal (riesgos 2 y 47): solo de los modelos de
--     `kyc.autenticadores_permitidos`, con la atestación del fabricante
--     verificada, y además de su TOTP. La lista nace vacía: hasta que el dueño
--     del esquema autorice un modelo, el personal sigue solo con su TOTP.
--  3. Un cliente que perdió todos sus factores (riesgo 48): un operador lo pide
--     con su evidencia, OTRO lo aprueba, y se ejecuta 24 horas después. El
--     cliente recibe aviso de cada paso y puede cancelarlo.
--  4. Las cuentas vinculadas en el centro de notificaciones, y una bandeja de
--     salida de correos (riesgo 30): el aviso se escribe con el cambio.
--  5. Un recordatorio por aclaración y plazo (riesgo 45).
--  6. Lo que lee el cliente en una aclaración o un reclamo sale de una plantilla
--     aprobada por cumplimiento o lo aprueba un segundo operador (riesgo 44).
--  7. El reclamo de un depósito que no llegó, con folio y estados (riesgo 46).
--  8. Las declaraciones de quien se verificó antes de 0017 (riesgo 24), sin
--     reabrir su expediente.
--  9. Cada estado de cuenta de un mes cerrado, guardado una vez (riesgo 28). La
--     base de datos recalcula su referencia SC-EDC-v1 antes de guardarlo.
-- 10. Los totales de actividad de cada cliente (riesgo 52), al día con el ledger
--     en la misma transacción.
--
--  No recorre ni reescribe ninguna tabla del ledger (riesgo 11): columnas con
--  valor constante, restricciones NOT VALID, tablas vacías y funciones. No toca
--  saldos, reserva, lingotes ni hashes: el Proof of Reserve es el mismo.

-- -----------------------------------------------------------------------------
-- 1. Ningún pago nuevo sin su sesión
-- -----------------------------------------------------------------------------
-- Estas tres tablas no admiten UPDATE: NOT VALID solo mira las filas nuevas. De
-- los movimientos del ledger, la transferencia es la única salida que pide el
-- cliente ahí; el RETIRO es de una orden SPEI, que lleva la suya.
ALTER TABLE ifpe.transacciones ADD CONSTRAINT ck_ifpe_tx_sesion
    CHECK (tipo <> 'TRANSFERENCIA' OR sesion_id IS NOT NULL) NOT VALID;
ALTER TABLE ifpe.transferencias_oro ADD CONSTRAINT ck_transferencias_oro_sesion
    CHECK (sesion_id IS NOT NULL) NOT VALID;
ALTER TABLE ifpe.pagos_oro_spei ADD CONSTRAINT ck_pagos_oro_spei_sesion
    CHECK (sesion_id IS NOT NULL) NOT VALID;

-- Una orden SPEI sí cambia de estado, y PostgreSQL revisa un CHECK NOT VALID en
-- cada UPDATE: una orden anterior a 0038 no podría liquidarse ni devolverse. Se
-- exime a las creadas antes de esta migración (`creado_en` es inmutable, 0005).
DO $$
BEGIN
    LOCK TABLE ifpe.spei_outbound IN ACCESS EXCLUSIVE MODE;
    EXECUTE format('ALTER TABLE ifpe.spei_outbound ADD CONSTRAINT ck_spei_outbound_sesion '
                   'CHECK (sesion_id IS NOT NULL OR creado_en < %L::timestamptz) NOT VALID', clock_timestamp());
END
$$;
-- ...y esa fecha no sirve para meter una orden nueva con fecha vieja.
CREATE FUNCTION ifpe.fn_orden_con_sesion() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'SC_SALIDA_SIN_SESION: una orden de pago lleva la sesión que la pidió' USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER trg_spei_outbound_a_con_sesion BEFORE INSERT ON ifpe.spei_outbound
    FOR EACH ROW WHEN (NEW.sesion_id IS NULL) EXECUTE FUNCTION ifpe.fn_orden_con_sesion();

-- -----------------------------------------------------------------------------
-- 2. Llaves de acceso del personal
-- -----------------------------------------------------------------------------
-- La escribe solo el dueño del esquema, con el modelo y la raíz que publica el
-- fabricante. Aquí no se siembra ninguno.
CREATE TABLE kyc.autenticadores_permitidos (
    aaguid         UUID        PRIMARY KEY,
    nombre         TEXT        NOT NULL CHECK (char_length(nombre) BETWEEN 1 AND 80),
    -- SHA-256 del certificado raíz (DER) con el que se verifica su atestación.
    raiz_sha256    BYTEA       NOT NULL CHECK (octet_length(raiz_sha256) = 32),
    autorizado_por TEXT        NOT NULL,
    autorizado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
    retirado_en    TIMESTAMPTZ CHECK (retirado_en >= autorizado_en)
);
COMMENT ON TABLE kyc.autenticadores_permitidos IS
    'Modelos de autenticador que el personal puede registrar (0040), por su AAGUID y el SHA-256 de la raíz de su fabricante. '
    'Los escribe solo el dueño del esquema; retirar uno deja de aceptar sus llaves de inmediato.';

CREATE FUNCTION kyc.fn_proteger_autenticador() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP <> 'UPDATE' OR OLD.retirado_en IS NOT NULL OR NEW.retirado_en IS NULL
       OR (to_jsonb(NEW) - 'retirado_en') IS DISTINCT FROM (to_jsonb(OLD) - 'retirado_en') THEN
        RAISE EXCEPTION 'SC_AUTENTICADOR_INMUTABLE: de un modelo autorizado solo se marca, una vez, su retiro'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_autenticadores_proteger BEFORE UPDATE OR DELETE ON kyc.autenticadores_permitidos
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_proteger_autenticador();
CREATE TRIGGER trg_autenticadores_no_truncate BEFORE TRUNCATE ON kyc.autenticadores_permitidos
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_proteger_autenticador();

-- Con qué atestación nació cada llave. Las que ya existen son de clientes, sin fabricante verificado.
ALTER TABLE kyc.credenciales_webauthn
    ADD COLUMN atestacion TEXT NOT NULL DEFAULT 'none'
        CONSTRAINT ck_credenciales_webauthn_atestacion CHECK (atestacion IN ('none', 'packed-self', 'packed-x5c')),
    ADD COLUMN atestacion_verificada BOOLEAN NOT NULL DEFAULT FALSE,
    ADD CONSTRAINT ck_credenciales_webauthn_verificada CHECK (atestacion_verificada = (atestacion = 'packed-x5c'));

-- Quién puede tener (y usar) una llave: un cliente, cualquiera; el personal, con
-- su TOTP activo, solo una de un modelo permitido y con su atestación verificada.
CREATE FUNCTION kyc.exigir_titular_de_passkey(p_cliente UUID, p_aaguid UUID, p_verificada BOOLEAN) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_rol TEXT;
    v_mfa BOOLEAN;
BEGIN
    SELECT rol, mfa_enabled INTO v_rol, v_mfa FROM kyc.credenciales WHERE cliente_id = p_cliente;
    IF v_rol = 'CLIENTE' THEN
        RETURN;
    END IF;
    IF v_rol IS NULL OR NOT v_mfa OR p_verificada IS NOT TRUE OR NOT EXISTS (
        SELECT 1 FROM kyc.autenticadores_permitidos WHERE aaguid = p_aaguid AND retirado_en IS NULL) THEN
        RAISE EXCEPTION 'SC_PASSKEY_PERSONAL: el personal registra solo autenticadores permitidos y atestados'
            USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- El identificador WebAuthn ya no es solo de clientes.
CREATE OR REPLACE FUNCTION kyc.fn_nuevo_usuario_webauthn() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    NEW.creado_en := now();
    RETURN NEW;
END
$$;

-- La de 0027, con la regla nueva en vez de «solo clientes».
CREATE OR REPLACE FUNCTION kyc.fn_registrar_passkey() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM kyc.exigir_titular_de_passkey(NEW.cliente_id, NEW.aaguid, NEW.atestacion_verificada);
    IF NOT kyc.sesion_con_ventana(NEW.cliente_id, NEW.sesion_id) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: registrar una llave de acceso pide verificar de nuevo tu identidad en esta sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.usos <> 0 OR NEW.ultimo_uso_en IS NOT NULL OR NEW.revocada_en IS NOT NULL OR NEW.revocada_sesion_id IS NOT NULL
       OR NEW.revocada_ip IS NOT NULL OR NEW.revocada_dispositivo IS NOT NULL THEN
        RAISE EXCEPTION 'SC_PASSKEY_INCOHERENTE: una llave de acceso nace sin usar ni revocar'
            USING ERRCODE = 'check_violation';
    END IF;
    -- De una en una por cliente: el máximo no se cruza.
    PERFORM pg_advisory_xact_lock(hashtextextended('kyc.passkeys:' || NEW.cliente_id::text, 0));
    IF (SELECT count(*) FROM kyc.credenciales_webauthn
         WHERE cliente_id = NEW.cliente_id AND revocada_en IS NULL) >= kyc.maximo_passkeys() THEN
        RAISE EXCEPTION 'SC_LIMITE_PASSKEYS: a lo más % llaves de acceso activas; revoca una para registrar otra',
            kyc.maximo_passkeys()
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.creada_en := now();
    RETURN NEW;
END
$$;

-- La de 0027, con la atestación entre lo que no cambia.
CREATE OR REPLACE FUNCTION kyc.fn_proteger_passkey() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_uso BOOLEAN := NEW.usos IS DISTINCT FROM OLD.usos;
BEGIN
    IF (NEW.id, NEW.cliente_id, NEW.credencial, NEW.clave_publica, NEW.algoritmo, NEW.nombre, NEW.transportes,
        NEW.aaguid, NEW.respaldo_elegible, NEW.sesion_id, NEW.ip, NEW.dispositivo, NEW.creada_en,
        NEW.atestacion, NEW.atestacion_verificada)
       IS DISTINCT FROM
       (OLD.id, OLD.cliente_id, OLD.credencial, OLD.clave_publica, OLD.algoritmo, OLD.nombre, OLD.transportes,
        OLD.aaguid, OLD.respaldo_elegible, OLD.sesion_id, OLD.ip, OLD.dispositivo, OLD.creada_en,
        OLD.atestacion, OLD.atestacion_verificada) THEN
        RAISE EXCEPTION 'SC_PASSKEY_INMUTABLE: de la llave % solo cambian su uso y su revocación', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.revocada_en IS NOT NULL THEN
        RAISE EXCEPTION 'SC_PASSKEY_REVOCADA: la llave % está revocada', OLD.id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.revocada_en IS NOT NULL THEN
        -- Revocar no es usar.
        IF v_uso OR NEW.contador <> OLD.contador OR NEW.respaldada <> OLD.respaldada
           OR NEW.ultimo_uso_en IS DISTINCT FROM OLD.ultimo_uso_en THEN
            RAISE EXCEPTION 'SC_PASSKEY_INCOHERENTE: revocar la llave % no la usa', OLD.id
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.revocada_sesion_id IS NULL THEN
            IF NOT pg_has_role(current_user, (SELECT nspowner FROM pg_namespace WHERE nspname = 'kyc'), 'MEMBER') THEN
                RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: revocar una llave de acceso pide verificar de nuevo tu identidad en esta sesión'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;
        ELSIF NOT kyc.sesion_con_ventana(OLD.cliente_id, NEW.revocada_sesion_id) THEN
            RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: revocar una llave de acceso pide verificar de nuevo tu identidad en esta sesión'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
        NEW.revocada_en := now();
        RETURN NEW;
    END IF;
    IF (NEW.revocada_sesion_id, NEW.revocada_ip, NEW.revocada_dispositivo) IS DISTINCT FROM (NULL::uuid, NULL::inet, NULL::text) THEN
        RAISE EXCEPTION 'SC_PASSKEY_INCOHERENTE: los datos de la revocación van con ella'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT v_uso THEN
        IF NEW.contador <> OLD.contador OR NEW.respaldada <> OLD.respaldada
           OR NEW.ultimo_uso_en IS DISTINCT FROM OLD.ultimo_uso_en THEN
            RAISE EXCEPTION 'SC_PASSKEY_INMUTABLE: el contador, el respaldo y el último uso de la llave % cambian solo al usarla',
                OLD.id
                USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.usos <> OLD.usos + 1 THEN
        RAISE EXCEPTION 'SC_PASSKEY_INCOHERENTE: los usos de la llave % se cuentan de uno en uno', OLD.id
            USING ERRCODE = 'check_violation';
    END IF;
    -- Un uso: el contador avanza (si el autenticador cuenta). Uno que no avanza
    -- puede ser una copia de la llave.
    IF NOT (NEW.contador > OLD.contador OR (NEW.contador = 0 AND OLD.contador = 0)) THEN
        RAISE EXCEPTION 'SC_PASSKEY_CONTADOR: el contador de la llave % no avanza (% -> %): pudo clonarse',
            OLD.id, OLD.contador, NEW.contador
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.ultimo_uso_en := now();
    RETURN NEW;
END
$$;

-- Un desafío más: el segundo paso de un inicio de sesión con contraseña.
ALTER TABLE kyc.desafios_webauthn
    DROP CONSTRAINT ck_desafios_webauthn_proposito,
    DROP CONSTRAINT ck_desafios_webauthn_dueno,
    ADD CONSTRAINT ck_desafios_webauthn_proposito
        CHECK (proposito IN ('REGISTRO', 'INICIO', 'STEP_UP', 'SEGUNDO_FACTOR')),
    ADD CONSTRAINT ck_desafios_webauthn_dueno CHECK (
        (proposito = 'INICIO') = (cliente_id IS NULL)
        AND (proposito IN ('REGISTRO', 'STEP_UP')) = (sesion_id IS NOT NULL));

CREATE OR REPLACE FUNCTION kyc.fn_desafio_webauthn() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.usado_en IS NOT NULL THEN
            RAISE EXCEPTION 'SC_DESAFIO_INCOHERENTE: un desafío nace sin usar' USING ERRCODE = 'check_violation';
        END IF;
        -- El segundo paso de un inicio de sesión: todavía no hay sesión, pero sí una persona con su llave.
        IF NEW.proposito = 'SEGUNDO_FACTOR' AND NOT EXISTS (
            SELECT 1 FROM kyc.credenciales cr JOIN kyc.credenciales_webauthn p ON p.cliente_id = cr.cliente_id
             WHERE cr.cliente_id = NEW.cliente_id AND cr.mfa_enabled AND p.revocada_en IS NULL) THEN
            RAISE EXCEPTION 'SC_DESAFIO_INCOHERENTE: un segundo factor es de quien tiene una llave activa'
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.sesion_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM kyc.sesiones s
             WHERE s.id = NEW.sesion_id AND s.cliente_id = NEW.cliente_id
               AND s.revocada_en IS NULL AND s.expira_en > now()) THEN
            RAISE EXCEPTION 'SC_DESAFIO_INCOHERENTE: el desafío es de una sesión vigente del cliente'
                USING ERRCODE = 'check_violation';
        END IF;
        NEW.creado_en := now();
        NEW.expira_en := now() + kyc.vigencia_desafio_webauthn();
        RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF OLD.expira_en > now() - interval '1 day' THEN
            RAISE EXCEPTION 'SC_DESAFIO_VIGENTE: solo se borran los desafíos vencidos hace más de un día'
                USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN OLD;
    END IF;
    IF (NEW.id, NEW.proposito, NEW.desafio, NEW.cliente_id, NEW.sesion_id, NEW.creado_en, NEW.expira_en)
       IS DISTINCT FROM (OLD.id, OLD.proposito, OLD.desafio, OLD.cliente_id, OLD.sesion_id, OLD.creado_en, OLD.expira_en)
       OR NEW.usado_en IS NULL THEN
        RAISE EXCEPTION 'SC_DESAFIO_INMUTABLE: de un desafío solo se marca su uso' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.usado_en IS NOT NULL THEN
        RAISE EXCEPTION 'SC_DESAFIO_USADO: el desafío % ya se usó', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.expira_en <= now() THEN
        RAISE EXCEPTION 'SC_DESAFIO_VENCIDO: el desafío % venció', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    NEW.usado_en := now();
    RETURN NEW;
END
$$;

-- -----------------------------------------------------------------------------
-- 3. Un cliente que perdió sus factores
-- -----------------------------------------------------------------------------
-- Solo crece: las filas que ya hay cumplieron la lista anterior. NOT VALID para no
-- recorrer la bitácora con la tabla bloqueada.
ALTER TABLE kyc.eventos_autenticacion DROP CONSTRAINT ck_eventos_autenticacion_evento;
ALTER TABLE kyc.eventos_autenticacion ADD CONSTRAINT ck_eventos_autenticacion_evento CHECK (evento IN (
    -- 0010
    'MFA_SECRETO_GENERADO',
    'MFA_ACTIVADO',
    'MFA_VERIFICADO',
    'MFA_CODIGO_RECHAZADO',
    'MFA_DESACTIVADO',
    'RESTABLECIMIENTO_SOLICITADO',
    'CONTRASENA_RESTABLECIDA',
    -- 0019
    'INICIO_SESION',
    'INICIO_FALLIDO',
    'CUENTA_BLOQUEADA',
    'SESION_CERRADA',
    'SESION_REVOCADA',
    'SESIONES_REVOCADAS',
    'CONTRASENA_CAMBIADA',
    'CAMBIO_CONTRASENA_RECHAZADO',
    'PREFERENCIAS_ACTUALIZADAS',
    -- 0020: `detalle` es la versión guardada
    'BENEFICIARIOS_DESIGNADOS',
    -- 0021: `detalle` es la versión del W-8BEN
    'W8BEN_CERTIFICADO',
    -- 0022: `detalle` son los segundos de la ventana abierta
    'STEP_UP_VERIFICADO',
    'STEP_UP_FALLIDO',
    -- 0025: `detalle` es el folio de la aclaración
    'ACLARACION_SPEI_ABIERTA',
    'ACLARACION_SPEI_EN_REVISION',
    'ACLARACION_SPEI_RESUELTA',
    'ACLARACION_SPEI_RECHAZADA',
    -- 0027: `detalle` son las llaves activas, los códigos generados o los que quedan
    'PASSKEY_REGISTRADA',
    'PASSKEY_REVOCADA',
    'PASSKEY_RECHAZADA',
    'INICIO_SESION_PASSKEY',
    'CODIGOS_RECUPERACION_GENERADOS',
    'CODIGO_RECUPERACION_USADO',
    'CODIGO_RECUPERACION_RECHAZADO',
    -- 0029: `detalle` es la versión del perfil de inversionista
    'PERFIL_INVERSIONISTA_ACTUALIZADO',
    -- 0034: `detalle` son los últimos 4 dígitos de la CLABE
    'CLABE_VERIFICACION_INICIADA',
    'CUENTA_VINCULADA',
    'CLABE_VERIFICACION_RECHAZADA',
    'CUENTA_VINCULADA_RETIRADA',
    -- 0040: el retiro de los factores perdidos de un cliente; `detalle` de una decisión: 1 si se aprobó
    'FACTOR_RETIRO_SOLICITADO',
    'FACTOR_RETIRO_DECIDIDO',
    'FACTOR_RETIRO_CANCELADO',
    'FACTOR_RETIRADO')) NOT VALID;
-- Nadie los escribe a mano desde la aplicación: van con el paso que registran (las
-- funciones de abajo, del dueño del esquema).
CREATE POLICY factores_solo_con_su_paso ON kyc.eventos_autenticacion AS RESTRICTIVE FOR INSERT TO sc_auth, sc_kyc
    WITH CHECK (evento NOT IN ('FACTOR_RETIRO_SOLICITADO', 'FACTOR_RETIRO_DECIDIDO', 'FACTOR_RETIRO_CANCELADO',
                               'FACTOR_RETIRADO'));

-- La bitácora de cuatro ojos de 0039, con dos asuntos más. Un retiro aprobado lo
-- ejecuta el sistema al cumplirse la espera: ese paso no tiene persona.
ALTER TABLE nucleo.pasos_cuatro_ojos
    DROP CONSTRAINT pasos_cuatro_ojos_asunto_check,
    DROP CONSTRAINT pasos_cuatro_ojos_paso_check,
    DROP CONSTRAINT ck_pasos_cuatro_ojos_quien,
    ADD CONSTRAINT pasos_cuatro_ojos_asunto_check
        CHECK (asunto IN ('CUSTODIA_ORO', 'REPRESENTANTE', 'RETIRO_FACTOR', 'NOTA_CLIENTE')),
    ADD CONSTRAINT pasos_cuatro_ojos_paso_check
        CHECK (paso IN ('SOLICITADA', 'ACEPTADA', 'DECLINADA', 'REVISADA', 'APROBADA', 'EJECUTADA', 'RECHAZADA', 'CANCELADA',
                        'VENCIDA')),
    ADD CONSTRAINT ck_pasos_cuatro_ojos_quien CHECK (
        (paso = 'VENCIDA' OR (asunto = 'RETIRO_FACTOR' AND paso = 'EJECUTADA')) = (persona_id IS NULL AND sesion_id IS NULL));

CREATE TABLE kyc.retiros_factor (
    id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id     UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    alcance        TEXT        NOT NULL CHECK (alcance IN ('PASSKEYS', 'TOTP', 'TODOS')),
    -- Cómo se comprobó que es la persona. Interna: el cliente no la lee.
    evidencia      TEXT        NOT NULL CHECK (char_length(evidencia) BETWEEN 10 AND 500 AND evidencia = btrim(evidencia)),
    solicitado_por UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    solicitado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
    decidido_por   UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    decidido_en    TIMESTAMPTZ,
    aprobado       BOOLEAN,
    efectivo_desde TIMESTAMPTZ,
    ejecutado_en   TIMESTAMPTZ,
    -- El cliente, un operador, o (sin persona) porque quien lo pidió o lo aprobó ya no es operador.
    cancelado_por  UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    cancelado_en   TIMESTAMPTZ,
    CONSTRAINT ck_retiros_factor_dos_personas CHECK (decidido_por <> solicitado_por),
    CONSTRAINT ck_retiros_factor_del_cliente CHECK (solicitado_por <> cliente_id AND decidido_por <> cliente_id),
    CONSTRAINT ck_retiros_factor_decision CHECK (
        (decidido_por IS NULL) = (decidido_en IS NULL) AND (decidido_por IS NULL) = (aprobado IS NULL)),
    CONSTRAINT ck_retiros_factor_espera CHECK (
        (efectivo_desde IS NOT NULL) = coalesce(aprobado, FALSE)
        AND efectivo_desde >= decidido_en + interval '24 hours'),
    CONSTRAINT ck_retiros_factor_ejecucion CHECK (
        ejecutado_en IS NULL OR (efectivo_desde IS NOT NULL AND ejecutado_en >= efectivo_desde AND cancelado_en IS NULL)),
    CONSTRAINT ck_retiros_factor_cancelacion CHECK (
        (cancelado_por IS NULL OR cancelado_en IS NOT NULL) AND (cancelado_en IS NULL OR aprobado IS DISTINCT FROM FALSE))
);
-- Uno abierto por cliente: sin decidir, o aprobado y en espera.
CREATE UNIQUE INDEX ux_retiros_factor_abierto ON kyc.retiros_factor (cliente_id)
    WHERE ejecutado_en IS NULL AND cancelado_en IS NULL AND aprobado IS DISTINCT FROM FALSE;
CREATE INDEX ix_retiros_factor_lista ON kyc.retiros_factor (solicitado_en DESC);
COMMENT ON TABLE kyc.retiros_factor IS
    'Retiro de los factores perdidos de un cliente (0040): lo pide un operador con su evidencia, lo aprueba otro y se ejecuta '
    '24 horas después. Lo escriben solo sus funciones.';

CREATE FUNCTION kyc.huella_retiro_factor(r kyc.retiros_factor) RETURNS CHAR(64)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT nucleo.sha256_hex(jsonb_build_object('id', r.id, 'cliente', r.cliente_id, 'alcance', r.alcance,
                                                'evidencia', r.evidencia, 'solicitado_por', r.solicitado_por)::text)
$$;

CREATE FUNCTION kyc.fn_proteger_retiro_factor() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_decision CONSTANT TEXT[] := ARRAY['decidido_por', 'decidido_en', 'aprobado', 'efectivo_desde'];
    c_cierre   CONSTANT TEXT[] := ARRAY['ejecutado_en', 'cancelado_por', 'cancelado_en'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.decidido_por IS NOT NULL OR NEW.ejecutado_en IS NOT NULL OR NEW.cancelado_en IS NOT NULL THEN
            RAISE EXCEPTION 'SC_RETIRO_FACTOR_INMUTABLE: un retiro nace sin decidir' USING ERRCODE = 'restrict_violation';
        END IF;
        NEW.solicitado_en := now();
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.ejecutado_en IS NOT NULL OR OLD.cancelado_en IS NOT NULL
       OR (to_jsonb(NEW) - c_decision - c_cierre) IS DISTINCT FROM (to_jsonb(OLD) - c_decision - c_cierre)
       OR (OLD.decidido_por IS NOT NULL
           AND (NEW.decidido_por, NEW.decidido_en, NEW.aprobado, NEW.efectivo_desde)
               IS DISTINCT FROM (OLD.decidido_por, OLD.decidido_en, OLD.aprobado, OLD.efectivo_desde)) THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_INMUTABLE: un retiro no cambia y se decide y se cierra una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_retiros_factor_proteger BEFORE INSERT OR UPDATE OR DELETE ON kyc.retiros_factor
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_proteger_retiro_factor();
CREATE TRIGGER trg_retiros_factor_no_truncate BEFORE TRUNCATE ON kyc.retiros_factor
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_proteger_retiro_factor();

-- Un paso: a la bitácora de cuatro ojos (quién) y a la del cliente (qué, sin decir quién).
CREATE FUNCTION kyc.anotar_retiro_factor(r kyc.retiros_factor, p_paso TEXT, p_persona UUID, p_sesion UUID, p_evento TEXT,
                                         p_detalle TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO nucleo.pasos_cuatro_ojos (asunto, solicitud_id, paso, persona_id, sesion_id, huella)
    VALUES ('RETIRO_FACTOR', r.id, p_paso, p_persona, p_sesion, kyc.huella_retiro_factor(r));
    INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle) VALUES (r.cliente_id, p_evento, p_detalle);
END
$$;

CREATE FUNCTION kyc.solicitar_retiro_factor(p_cliente UUID, p_alcance TEXT, p_evidencia TEXT, p_operador UUID, p_sesion UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r       kyc.retiros_factor%ROWTYPE;
    v_totp  BOOLEAN;
    v_llave BOOLEAN;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, true);
    -- Solo de un cliente: el segundo factor del personal lo restablece el dueño del esquema.
    SELECT mfa_enabled INTO v_totp FROM kyc.credenciales WHERE cliente_id = p_cliente AND rol = 'CLIENTE' FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_NO_ENCONTRADO: no hay un cliente con esa cuenta' USING ERRCODE = 'no_data_found';
    END IF;
    v_llave := EXISTS (SELECT 1 FROM kyc.credenciales_webauthn WHERE cliente_id = p_cliente AND revocada_en IS NULL);
    IF NOT (CASE p_alcance WHEN 'TOTP' THEN v_totp WHEN 'PASSKEYS' THEN v_llave ELSE v_totp OR v_llave END) THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_SIN_FACTOR: el cliente no tiene activo lo que se pide retirar'
            USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM kyc.retiros_factor WHERE cliente_id = p_cliente AND ejecutado_en IS NULL
                  AND cancelado_en IS NULL AND aprobado IS DISTINCT FROM FALSE) THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_ABIERTO: el cliente ya tiene un retiro abierto' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO kyc.retiros_factor (cliente_id, alcance, evidencia, solicitado_por)
    VALUES (p_cliente, p_alcance, btrim(p_evidencia), p_operador) RETURNING * INTO r;
    PERFORM kyc.anotar_retiro_factor(r, 'SOLICITADA', p_operador, p_sesion, 'FACTOR_RETIRO_SOLICITADO', NULL);
    RETURN r.id;
END
$$;

CREATE FUNCTION kyc.bloquear_retiro_factor(p_retiro UUID) RETURNS kyc.retiros_factor
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r kyc.retiros_factor%ROWTYPE;
BEGIN
    SELECT * INTO r FROM kyc.retiros_factor WHERE id = p_retiro FOR UPDATE;
    IF r.id IS NULL THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_NO_ENCONTRADO: el retiro no existe' USING ERRCODE = 'no_data_found';
    END IF;
    IF r.ejecutado_en IS NOT NULL OR r.cancelado_en IS NOT NULL OR r.aprobado IS FALSE THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_NO_PENDIENTE: el retiro ya se cerró' USING ERRCODE = 'check_violation';
    END IF;
    RETURN r;
END
$$;

-- Lo decide otro operador. `p_huella`: la de lo que tiene en pantalla. Aprobado,
-- espera 24 horas: el tiempo que tiene el dueño de la cuenta para cancelarlo.
CREATE FUNCTION kyc.decidir_retiro_factor(p_retiro UUID, p_operador UUID, p_sesion UUID, p_aprobar BOOLEAN, p_huella TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r kyc.retiros_factor%ROWTYPE;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, true);
    r := kyc.bloquear_retiro_factor(p_retiro);
    IF r.aprobado IS NOT NULL THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_NO_PENDIENTE: el retiro ya se decidió' USING ERRCODE = 'check_violation';
    END IF;
    IF p_operador IN (r.solicitado_por, r.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien pide el retiro no lo decide; lo decide otro operador'
            USING ERRCODE = 'check_violation';
    END IF;
    IF kyc.huella_retiro_factor(r)::text IS DISTINCT FROM p_huella THEN
        RAISE EXCEPTION 'SC_RETIRO_FACTOR_DISTINTO: lo que decides no es lo que se pidió; vuelve a cargar el retiro'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE kyc.retiros_factor
       SET decidido_por = p_operador, decidido_en = now(), aprobado = p_aprobar,
           efectivo_desde = CASE WHEN p_aprobar THEN now() + interval '24 hours' END
     WHERE id = r.id;
    PERFORM kyc.anotar_retiro_factor(r, CASE WHEN p_aprobar THEN 'APROBADA' ELSE 'RECHAZADA' END, p_operador, p_sesion,
                                     'FACTOR_RETIRO_DECIDIDO', CASE WHEN p_aprobar THEN '1' ELSE '0' END);
END
$$;

-- El dueño de la cuenta, desde su sesión, o cualquier operador; hasta que se ejecuta.
CREATE FUNCTION kyc.cancelar_retiro_factor(p_retiro UUID, p_persona UUID, p_sesion UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r kyc.retiros_factor%ROWTYPE;
BEGIN
    r := kyc.bloquear_retiro_factor(p_retiro);
    IF p_persona = r.cliente_id THEN
        PERFORM kyc.exigir_sesion_de(p_persona, p_sesion, false);
    ELSE
        PERFORM kyc.exigir_operador(p_persona, p_sesion, false);
    END IF;
    UPDATE kyc.retiros_factor SET cancelado_por = p_persona, cancelado_en = now() WHERE id = r.id;
    PERFORM kyc.anotar_retiro_factor(r, 'CANCELADA', p_persona, p_sesion, 'FACTOR_RETIRO_CANCELADO', NULL);
END
$$;

-- Ejecuta un retiro aprobado cuya espera ya pasó y devuelve su cliente (NULL: no hay
-- ninguno). La llama el backend cada minuto. Vuelve a comprobar que quienes lo
-- pidieron y lo aprobaron siguen siendo operadores: si no, lo cancela.
CREATE FUNCTION kyc.ejecutar_retiro_factor() RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    r kyc.retiros_factor%ROWTYPE;
BEGIN
    SELECT * INTO r FROM kyc.retiros_factor
     WHERE aprobado AND ejecutado_en IS NULL AND cancelado_en IS NULL AND efectivo_desde <= now()
     ORDER BY efectivo_desde LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF r.id IS NULL THEN
        RETURN NULL;
    END IF;
    IF (SELECT count(*) FROM kyc.credenciales
         WHERE cliente_id IN (r.solicitado_por, r.decidido_por) AND rol = 'OPERADOR' AND mfa_enabled) <> 2 THEN
        UPDATE kyc.retiros_factor SET cancelado_en = now() WHERE id = r.id;
        PERFORM kyc.anotar_retiro_factor(r, 'VENCIDA', NULL, NULL, 'FACTOR_RETIRO_CANCELADO', NULL);
        RETURN r.cliente_id;
    END IF;
    -- Lo mismo que hacía el dueño del esquema a mano (DEPLOYMENT §10.3).
    IF r.alcance IN ('PASSKEYS', 'TODOS') THEN
        UPDATE kyc.credenciales_webauthn SET revocada_en = now() WHERE cliente_id = r.cliente_id AND revocada_en IS NULL;
    END IF;
    -- Los códigos que quedaban pudieron perderse con lo demás.
    UPDATE kyc.lotes_recuperacion SET reemplazado_en = now() WHERE cliente_id = r.cliente_id AND reemplazado_en IS NULL;
    UPDATE kyc.credenciales
       SET mfa_enabled      = mfa_enabled AND r.alcance = 'PASSKEYS',
           totp_secret      = CASE WHEN r.alcance = 'PASSKEYS' THEN totp_secret END,
           totp_ultimo_paso = CASE WHEN r.alcance = 'PASSKEYS' THEN totp_ultimo_paso END,
           tokens_validos_desde = now()
     WHERE cliente_id = r.cliente_id;
    UPDATE kyc.sesiones SET revocada_en = now(), motivo_revocacion = 'OPERADOR'
     WHERE cliente_id = r.cliente_id AND revocada_en IS NULL;
    UPDATE kyc.retiros_factor SET ejecutado_en = now() WHERE id = r.id;
    PERFORM kyc.anotar_retiro_factor(r, 'EJECUTADA', NULL, NULL, 'FACTOR_RETIRADO', NULL);
    RETURN r.cliente_id;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. Notificaciones y bandeja de salida
-- -----------------------------------------------------------------------------
-- La vista de 0038 con una rama más. Sus privilegios y su comentario se conservan.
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
    -- A qué cuentas puede salir el dinero (la terminación, en `cuenta`), y el retiro de los factores que
    -- pidió soporte (0040; `numero`: 1 si se aprobó). Sin decir quién del personal.
    SELECT e.cliente_id, 'ev-' || e.id, 'SEGURIDAD', e.evento, e.ocurrido_en, NULL, NULL, NULL, NULL, NULL, NULL,
           e.dispositivo, NULL, CASE WHEN e.evento NOT LIKE 'FACTOR\_%' THEN e.detalle END, host(e.ip),
           CASE WHEN e.evento LIKE 'FACTOR\_%' THEN e.detalle::integer END, NULL, NULL
      FROM kyc.eventos_autenticacion e
     WHERE e.evento IN ('CLABE_VERIFICACION_INICIADA', 'CUENTA_VINCULADA', 'CUENTA_VINCULADA_RETIRADA',
                        'FACTOR_RETIRO_SOLICITADO', 'FACTOR_RETIRO_DECIDIDO', 'FACTOR_RETIRO_CANCELADO', 'FACTOR_RETIRADO')
       AND e.ocurrido_en > now() - kyc.notificaciones_horizonte()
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
CREATE TRIGGER trg_eventos_autenticacion_avisos_cuentas AFTER INSERT ON kyc.eventos_autenticacion
    FOR EACH ROW
    WHEN (NEW.evento IN ('CLABE_VERIFICACION_INICIADA', 'CUENTA_VINCULADA', 'CUENTA_VINCULADA_RETIRADA',
                         'FACTOR_RETIRO_SOLICITADO', 'FACTOR_RETIRO_DECIDIDO', 'FACTOR_RETIRO_CANCELADO', 'FACTOR_RETIRADO'))
    EXECUTE FUNCTION kyc.fn_avisar_notificaciones();

-- El correo de un cambio de la cuenta, escrito en la transacción del cambio: si el
-- proceso muere después del COMMIT, lo envía otro. Sin dirección ni texto: se arman al
-- enviarlo, con el evento.
CREATE TABLE kyc.avisos_correo (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),   -- la Idempotency-Key del proveedor
    cliente_id UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    evento_id  BIGINT      NOT NULL UNIQUE REFERENCES kyc.eventos_autenticacion (id) ON DELETE RESTRICT,
    creado_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
    enviado_en TIMESTAMPTZ,
    intentos   SMALLINT    NOT NULL DEFAULT 0 CHECK (intentos BETWEEN 0 AND 10)
);
CREATE INDEX ix_avisos_correo_pendientes ON kyc.avisos_correo (creado_en) WHERE enviado_en IS NULL;
COMMENT ON TABLE kyc.avisos_correo IS
    'Bandeja de salida (0040): un correo por cambio sensible de la cuenta, escrito con su evento. `intentos` se cuenta antes '
    'de enviar; el proveedor entrega uno por `id` aunque se repita.';

CREATE FUNCTION kyc.fn_encolar_correo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO kyc.avisos_correo (cliente_id, evento_id) VALUES (NEW.cliente_id, NEW.id);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_eventos_autenticacion_correo AFTER INSERT ON kyc.eventos_autenticacion
    FOR EACH ROW
    WHEN (NEW.evento IN ('BENEFICIARIOS_DESIGNADOS', 'CLABE_VERIFICACION_INICIADA', 'CUENTA_VINCULADA',
                         'CUENTA_VINCULADA_RETIRADA', 'FACTOR_RETIRO_SOLICITADO', 'FACTOR_RETIRO_DECIDIDO',
                         'FACTOR_RETIRO_CANCELADO', 'FACTOR_RETIRADO'))
    EXECUTE FUNCTION kyc.fn_encolar_correo();

CREATE FUNCTION kyc.fn_proteger_aviso_correo() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP <> 'UPDATE' OR OLD.enviado_en IS NOT NULL OR NEW.intentos < OLD.intentos
       OR (NEW.id, NEW.cliente_id, NEW.evento_id, NEW.creado_en)
          IS DISTINCT FROM (OLD.id, OLD.cliente_id, OLD.evento_id, OLD.creado_en) THEN
        RAISE EXCEPTION 'SC_AVISO_CORREO_INMUTABLE: de un aviso solo cambian sus intentos y, una vez, su envío'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_avisos_correo_proteger BEFORE UPDATE OR DELETE ON kyc.avisos_correo
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_proteger_aviso_correo();
CREATE TRIGGER trg_avisos_correo_no_truncate BEFORE TRUNCATE ON kyc.avisos_correo
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_proteger_aviso_correo();

-- Toma los que toca enviar y cuenta el intento antes de enviarlos. Se reintenta a los 30 s, 90 s,
-- 3.5 min... (unas 4 h en total), a lo más 10 veces. Dos procesos a la vez no toman el mismo.
CREATE FUNCTION kyc.tomar_avisos_correo(p_limite INTEGER)
RETURNS TABLE (id UUID, cliente_id UUID, email TEXT, evento TEXT, dispositivo TEXT, detalle TEXT, ocurrido_en TIMESTAMPTZ,
               intentos SMALLINT)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    WITH tomados AS (
        UPDATE kyc.avisos_correo a SET intentos = a.intentos + 1
         WHERE a.id IN (SELECT p.id FROM kyc.avisos_correo p
                         WHERE p.enviado_en IS NULL AND p.intentos < 10
                           AND p.creado_en + interval '30 seconds' * (power(2, p.intentos) - 1) <= now()
                         ORDER BY p.creado_en LIMIT p_limite FOR UPDATE SKIP LOCKED)
        RETURNING a.id, a.cliente_id, a.evento_id, a.intentos)
    SELECT t.id, t.cliente_id, c.email, e.evento, e.dispositivo, e.detalle, e.ocurrido_en, t.intentos
      FROM tomados t JOIN kyc.clientes c ON c.id = t.cliente_id JOIN kyc.eventos_autenticacion e ON e.id = t.evento_id
     ORDER BY e.id
$$;
CREATE FUNCTION kyc.marcar_aviso_enviado(p_aviso UUID) RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ UPDATE kyc.avisos_correo SET enviado_en = now() WHERE id = p_aviso AND enviado_en IS NULL $$;

-- -----------------------------------------------------------------------------
-- 5. Cada recordatorio de una aclaración
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.aclaraciones_recordatorios (
    aclaracion_id UUID        NOT NULL REFERENCES ifpe.aclaraciones_spei (id) ON DELETE RESTRICT,
    umbral        TEXT        NOT NULL CHECK (umbral IN ('7_DIAS', '1_DIA', 'VENCIDA')),
    enviado_en    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (aclaracion_id, umbral)
);
COMMENT ON TABLE ifpe.aclaraciones_recordatorios IS
    'Recordatorios enviados al personal por aclaración y plazo (0040): uno por umbral, sin importar cuántas tareas corran. '
    'Inmutable.';
CREATE TRIGGER trg_aclaraciones_recordatorios_inmutable BEFORE UPDATE OR DELETE ON ifpe.aclaraciones_recordatorios
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_aclaraciones_recordatorios_no_truncate BEFORE TRUNCATE ON ifpe.aclaraciones_recordatorios
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- -----------------------------------------------------------------------------
-- 6. El reclamo de un depósito que no llegó
-- -----------------------------------------------------------------------------
-- Una aclaración (0025) es de un SPEI que tenemos. Este es del que el cliente
-- espera y no está entre los suyos: lo que dio su banco para rastrearlo, con folio.
CREATE TABLE ifpe.reclamos_deposito (
    id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id         UUID          NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- Folio por cliente: lo pone la base de datos.
    numero             INTEGER       NOT NULL CHECK (numero BETWEEN 1 AND 999999),
    clave_rastreo      VARCHAR(30)   NOT NULL CHECK (clave_rastreo ~ '^[A-Z0-9]{1,30}$'),
    enviado_el         DATE          NOT NULL,
    monto              NUMERIC(20,8) NOT NULL CHECK (monto > 0 AND monto = round(monto, 2)),
    banco_emisor       CHAR(3)       NOT NULL CHECK (banco_emisor ~ '^[0-9]{3}$'),
    estado             TEXT          NOT NULL DEFAULT 'ABIERTO'
                                     CHECK (estado IN ('ABIERTO', 'EN_REVISION', 'LOCALIZADO', 'NO_LOCALIZADO')),
    spei_inbound_id    UUID          REFERENCES ifpe.spei_inbound (id) ON DELETE RESTRICT,
    nota_resolucion    TEXT          CHECK (char_length(nota_resolucion) BETWEEN 10 AND 500
                                            AND ifpe.nota_neutral(nota_resolucion)),
    clave_idempotencia TEXT          NOT NULL UNIQUE,
    sesion_id          UUID          NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ip                 INET,
    dispositivo        TEXT          CHECK (char_length(dispositivo) BETWEEN 1 AND 80),
    creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    cerrado_en         TIMESTAMPTZ,
    CONSTRAINT ux_reclamos_deposito_numero UNIQUE (cliente_id, numero),
    CONSTRAINT ck_reclamos_deposito_cierre CHECK (
        (estado IN ('LOCALIZADO', 'NO_LOCALIZADO')) = (cerrado_en IS NOT NULL AND nota_resolucion IS NOT NULL)),
    CONSTRAINT ck_reclamos_deposito_localizado CHECK ((estado = 'LOCALIZADO') = (spei_inbound_id IS NOT NULL))
);
CREATE UNIQUE INDEX ux_reclamos_deposito_activo ON ifpe.reclamos_deposito (cliente_id, clave_rastreo, enviado_el)
    WHERE estado IN ('ABIERTO', 'EN_REVISION');
CREATE INDEX ix_reclamos_deposito_activos ON ifpe.reclamos_deposito (creado_en) WHERE estado IN ('ABIERTO', 'EN_REVISION');
COMMENT ON TABLE ifpe.reclamos_deposito IS
    'Reclamos de un depósito SPEI que el cliente no ve en su cuenta (0040): folio, lo que dio su banco, estado y nota. Si está '
    'retenido para revisión no se dice: la respuesta es la misma.';

CREATE FUNCTION ifpe.fn_validar_reclamo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_hoy CONSTANT DATE := (now() - interval '6 hours')::timestamptz AT TIME ZONE 'UTC';
BEGIN
    IF NEW.estado IS DISTINCT FROM 'ABIERTO' OR NEW.nota_resolucion IS NOT NULL OR NEW.spei_inbound_id IS NOT NULL THEN
        RAISE EXCEPTION 'SC_RECLAMO_INCOHERENTE: un reclamo nace abierto y sin nota' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM kyc.sesiones s WHERE s.id = NEW.sesion_id AND s.cliente_id = NEW.cliente_id
                      AND s.revocada_en IS NULL AND s.expira_en > now()) THEN
        RAISE EXCEPTION 'SC_RECLAMO_INCOHERENTE: la sesión que abre el reclamo no es del cliente' USING ERRCODE = 'check_violation';
    END IF;
    -- Los de un cliente, de uno en uno: el folio y el máximo no se cruzan.
    PERFORM pg_advisory_xact_lock(hashtextextended('ifpe.reclamos_deposito:' || NEW.cliente_id::text, 0));
    IF (SELECT estatus_kyc FROM kyc.clientes WHERE id = NEW.cliente_id) IS DISTINCT FROM 'VERIFICADO' THEN
        RAISE EXCEPTION 'SC_KYC_NO_VERIFICADO: solo un cliente con identidad verificada abre un reclamo';
    END IF;
    IF NEW.enviado_el > c_hoy OR NEW.enviado_el < c_hoy - ifpe.plazo_aclaracion_dias() THEN
        RAISE EXCEPTION 'SC_ACLARACION_VENCIDA: un reclamo es de un depósito de los últimos % días', ifpe.plazo_aclaracion_dias();
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.reclamos_deposito r WHERE r.cliente_id = NEW.cliente_id
                  AND r.clave_rastreo = NEW.clave_rastreo AND r.enviado_el = NEW.enviado_el
                  AND r.estado IN ('ABIERTO', 'EN_REVISION')) THEN
        RAISE EXCEPTION 'SC_RECLAMO_ACTIVO: ese depósito ya tiene un reclamo activo' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM ifpe.reclamos_deposito r WHERE r.cliente_id = NEW.cliente_id
           AND r.estado IN ('ABIERTO', 'EN_REVISION')) >= ifpe.maximo_aclaraciones_activas() THEN
        RAISE EXCEPTION 'SC_LIMITE_RECLAMOS: a lo más % reclamos activos por cliente', ifpe.maximo_aclaraciones_activas()
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.numero := (SELECT coalesce(max(r.numero), 0) + 1 FROM ifpe.reclamos_deposito r WHERE r.cliente_id = NEW.cliente_id);
    NEW.creado_en := now();
    NEW.cerrado_en := NULL;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_reclamos_a_validar BEFORE INSERT ON ifpe.reclamos_deposito
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_reclamo();

-- La bitácora del personal, como la de las aclaraciones (0032).
CREATE TABLE ifpe.reclamos_pasos (
    id              BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reclamo_id      UUID        NOT NULL REFERENCES ifpe.reclamos_deposito (id) ON DELETE RESTRICT,
    estado_anterior TEXT,
    estado_nuevo    TEXT        NOT NULL,
    nota            TEXT,
    -- El OPERADOR que dio el paso; NULL al abrirlo (el cliente) o si lo dio el dueño del esquema.
    operador_id     UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    ocurrido_en     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ix_reclamos_pasos ON ifpe.reclamos_pasos (reclamo_id, id);
CREATE TRIGGER trg_reclamos_pasos_inmutable BEFORE UPDATE OR DELETE ON ifpe.reclamos_pasos
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_reclamos_pasos_no_truncate BEFORE TRUNCATE ON ifpe.reclamos_pasos
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
COMMENT ON TABLE ifpe.reclamos_pasos IS 'Cada paso de un reclamo de depósito, con su operador y la nota (0040); inmutable.';

-- -----------------------------------------------------------------------------
-- 7. Lo que lee el cliente: una plantilla aprobada, o una segunda persona
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.plantillas_nota (
    codigo       TEXT        PRIMARY KEY CHECK (codigo ~ '^[A-Z_]{3,40}$'),
    texto        TEXT        NOT NULL CHECK (char_length(texto) BETWEEN 10 AND 500 AND ifpe.nota_neutral(texto)
                                             AND texto = btrim(texto)),
    aprobada_por UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    aprobada_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
    retirada_en  TIMESTAMPTZ
);
COMMENT ON TABLE ifpe.plantillas_nota IS
    'Textos para el cliente que aprobó un oficial de cumplimiento (0040). El texto no cambia: se retira y se aprueba otro código. '
    'Nace vacía: ninguna migración escribe textos.';

CREATE FUNCTION ifpe.fn_proteger_plantilla() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP <> 'UPDATE' OR OLD.retirada_en IS NOT NULL OR NEW.retirada_en IS NULL
       OR (to_jsonb(NEW) - 'retirada_en') IS DISTINCT FROM (to_jsonb(OLD) - 'retirada_en') THEN
        RAISE EXCEPTION 'SC_PLANTILLA_INMUTABLE: de una plantilla solo se marca, una vez, su retiro'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_plantillas_proteger BEFORE UPDATE OR DELETE ON ifpe.plantillas_nota
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_proteger_plantilla();
CREATE TRIGGER trg_plantillas_no_truncate BEFORE TRUNCATE ON ifpe.plantillas_nota
    FOR EACH STATEMENT EXECUTE FUNCTION ifpe.fn_proteger_plantilla();

-- Las aprueba y las retira un oficial de cumplimiento, con verificación reforzada.
CREATE FUNCTION ifpe.aprobar_plantilla_nota(p_codigo TEXT, p_texto TEXT, p_oficial UUID, p_sesion UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM aml.exigir_oficial(p_oficial);
    PERFORM kyc.exigir_sesion_de(p_oficial, p_sesion, true);
    IF EXISTS (SELECT 1 FROM ifpe.plantillas_nota WHERE codigo = p_codigo) THEN
        RAISE EXCEPTION 'SC_PLANTILLA_DUPLICADA: ya hay una plantilla con ese código; usa otro' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT ifpe.nota_neutral(p_texto) THEN
        RAISE EXCEPTION 'SC_ACLARACION_NOTA: el texto lo lee el cliente y no puede nombrar revisiones internas'
            USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO ifpe.plantillas_nota (codigo, texto, aprobada_por) VALUES (p_codigo, btrim(p_texto), p_oficial);
END
$$;
CREATE FUNCTION ifpe.retirar_plantilla_nota(p_codigo TEXT, p_oficial UUID, p_sesion UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM aml.exigir_oficial(p_oficial);
    PERFORM kyc.exigir_sesion_de(p_oficial, p_sesion, true);
    UPDATE ifpe.plantillas_nota SET retirada_en = now() WHERE codigo = p_codigo AND retirada_en IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SC_PLANTILLA_NO_ENCONTRADA: no hay una plantilla vigente con ese código' USING ERRCODE = 'no_data_found';
    END IF;
END
$$;

-- De dónde salió la nota de cada caso. Las notas anteriores quedan sin origen.
ALTER TABLE ifpe.aclaraciones_spei
    ADD COLUMN plantilla_nota TEXT REFERENCES ifpe.plantillas_nota (codigo) ON DELETE RESTRICT,
    ADD COLUMN nota_aprobada_por UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT;
ALTER TABLE ifpe.reclamos_deposito
    ADD COLUMN plantilla_nota TEXT REFERENCES ifpe.plantillas_nota (codigo) ON DELETE RESTRICT,
    ADD COLUMN nota_aprobada_por UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT;

-- Un texto libre que un operador propone y otro aprueba. Mientras tanto el cliente no lo ve.
CREATE TABLE ifpe.notas_por_aprobar (
    id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    aclaracion_id      UUID        REFERENCES ifpe.aclaraciones_spei (id) ON DELETE RESTRICT,
    reclamo_id         UUID        REFERENCES ifpe.reclamos_deposito (id) ON DELETE RESTRICT,
    -- A qué estado pasa el caso al aprobarla (y, si se localizó, con qué depósito).
    estado_final       TEXT        NOT NULL,
    spei_inbound_id    UUID        REFERENCES ifpe.spei_inbound (id) ON DELETE RESTRICT,
    nota               TEXT        NOT NULL CHECK (char_length(nota) BETWEEN 10 AND 500 AND ifpe.nota_neutral(nota)
                                                   AND nota = btrim(nota)),
    huella             CHAR(64)    NOT NULL,
    propuesta_por      UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_id          UUID        NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    propuesta_en       TIMESTAMPTZ NOT NULL DEFAULT now(),
    decidida_por       UUID        REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_decision_id UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    decidida_en        TIMESTAMPTZ,
    aprobada           BOOLEAN,
    CONSTRAINT ck_notas_por_aprobar_asunto CHECK ((aclaracion_id IS NULL) <> (reclamo_id IS NULL)),
    CONSTRAINT ck_notas_por_aprobar_estado CHECK (
        CASE WHEN aclaracion_id IS NOT NULL
             THEN estado_final IN ('EN_REVISION', 'RESUELTA', 'RECHAZADA') AND spei_inbound_id IS NULL
             ELSE estado_final IN ('EN_REVISION', 'LOCALIZADO', 'NO_LOCALIZADO')
                  AND (estado_final = 'LOCALIZADO') = (spei_inbound_id IS NOT NULL) END),
    CONSTRAINT ck_notas_por_aprobar_decision CHECK (
        (decidida_por IS NULL) = (decidida_en IS NULL) AND (decidida_por IS NULL) = (aprobada IS NULL)
        AND (decidida_por IS NULL) = (sesion_decision_id IS NULL)),
    -- Aprobarla, solo otra persona; quien la propuso puede retirarla.
    CONSTRAINT ck_notas_por_aprobar_dos_personas CHECK (
        aprobada IS NOT TRUE OR (decidida_por <> propuesta_por AND sesion_decision_id <> sesion_id))
);
CREATE UNIQUE INDEX ux_notas_por_aprobar_aclaracion ON ifpe.notas_por_aprobar (aclaracion_id) WHERE decidida_por IS NULL;
CREATE UNIQUE INDEX ux_notas_por_aprobar_reclamo ON ifpe.notas_por_aprobar (reclamo_id) WHERE decidida_por IS NULL;
COMMENT ON TABLE ifpe.notas_por_aprobar IS
    'Notas de texto libre para el cliente (0040): un operador la propone y otro la aprueba; aprobarla cambia el caso en la misma '
    'transacción. Las escriben solo sus funciones.';

CREATE FUNCTION ifpe.fn_proteger_nota_por_aprobar() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_decision CONSTANT TEXT[] := ARRAY['decidida_por', 'sesion_decision_id', 'decidida_en', 'aprobada'];
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.huella := nucleo.sha256_hex(jsonb_build_object('aclaracion', NEW.aclaracion_id, 'reclamo', NEW.reclamo_id,
            'estado', NEW.estado_final, 'deposito', NEW.spei_inbound_id, 'nota', NEW.nota)::text);
        NEW.propuesta_en := now();
        RETURN NEW;
    END IF;
    IF TG_OP IN ('DELETE', 'TRUNCATE') OR OLD.decidida_por IS NOT NULL OR NEW.decidida_por IS NULL
       OR (to_jsonb(NEW) - c_decision) IS DISTINCT FROM (to_jsonb(OLD) - c_decision) THEN
        RAISE EXCEPTION 'SC_NOTA_INMUTABLE: una nota propuesta no cambia y se decide una sola vez'
            USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.decidida_en := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_notas_por_aprobar_proteger BEFORE INSERT OR UPDATE OR DELETE ON ifpe.notas_por_aprobar
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_proteger_nota_por_aprobar();
CREATE TRIGGER trg_notas_por_aprobar_no_truncate BEFORE TRUNCATE ON ifpe.notas_por_aprobar
    FOR EACH STATEMENT EXECUTE FUNCTION ifpe.fn_proteger_nota_por_aprobar();
CREATE FUNCTION ifpe.fn_paso_nota_por_aprobar() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO nucleo.pasos_cuatro_ojos (asunto, solicitud_id, paso, persona_id, sesion_id, huella)
    VALUES ('NOTA_CLIENTE', NEW.id,
            CASE WHEN NEW.decidida_por IS NULL THEN 'SOLICITADA' WHEN NEW.aprobada THEN 'EJECUTADA'
                 WHEN NEW.decidida_por = NEW.propuesta_por THEN 'CANCELADA' ELSE 'RECHAZADA' END,
            coalesce(NEW.decidida_por, NEW.propuesta_por), coalesce(NEW.sesion_decision_id, NEW.sesion_id), NEW.huella);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_notas_por_aprobar_pasos AFTER INSERT OR UPDATE ON ifpe.notas_por_aprobar
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_paso_nota_por_aprobar();

-- La regla, para los dos casos: una nota nueva es el texto de una plantilla vigente, o la
-- aprobó una segunda persona (ifpe.decidir_nota, en esta transacción y para este caso).
CREATE FUNCTION ifpe.exigir_nota_aprobada(p_caso UUID, p_nota TEXT, p_plantilla TEXT, p_aprobada_por UUID) RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_plantilla IS NOT NULL THEN
        IF p_nota IS NULL OR NOT EXISTS (
            SELECT 1 FROM ifpe.plantillas_nota WHERE codigo = p_plantilla AND retirada_en IS NULL AND texto = p_nota) THEN
            RAISE EXCEPTION 'SC_NOTA_SIN_APROBAR: la nota no es el texto de una plantilla vigente' USING ERRCODE = 'check_violation';
        END IF;
    ELSIF NOT EXISTS (
        SELECT 1 FROM ifpe.notas_por_aprobar n
         WHERE coalesce(n.aclaracion_id, n.reclamo_id) = p_caso AND n.aprobada AND n.nota = p_nota
           AND n.decidida_por = p_aprobada_por AND n.decidida_en = now()) THEN
        RAISE EXCEPTION 'SC_NOTA_SIN_APROBAR: una nota de texto libre la aprueba un segundo operador antes de que la lea el cliente'
            USING ERRCODE = 'check_violation';
    END IF;
END
$$;

-- La de 0025, con esa regla.
CREATE OR REPLACE FUNCTION ifpe.fn_transicion_aclaracion() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF (NEW.id, NEW.cliente_id, NEW.numero, NEW.spei_outbound_id, NEW.spei_inbound_id, NEW.clave_rastreo, NEW.motivo,
        NEW.descripcion, NEW.clave_idempotencia, NEW.sesion_id, NEW.ip, NEW.dispositivo, NEW.creada_en)
       IS DISTINCT FROM
       (OLD.id, OLD.cliente_id, OLD.numero, OLD.spei_outbound_id, OLD.spei_inbound_id, OLD.clave_rastreo, OLD.motivo,
        OLD.descripcion, OLD.clave_idempotencia, OLD.sesion_id, OLD.ip, OLD.dispositivo, OLD.creada_en) THEN
        RAISE EXCEPTION 'SC_ACLARACION_INMUTABLE: los términos de la aclaración % no cambian', OLD.numero;
    END IF;
    IF OLD.estado IN ('RESUELTA', 'RECHAZADA') THEN
        RAISE EXCEPTION 'SC_ACLARACION_CERRADA: la aclaración % ya se cerró (%)', OLD.numero, OLD.estado;
    END IF;
    IF NOT ((OLD.estado = 'ABIERTA' AND NEW.estado IN ('EN_REVISION', 'RESUELTA', 'RECHAZADA'))
            OR (OLD.estado = 'EN_REVISION' AND NEW.estado IN ('RESUELTA', 'RECHAZADA'))) THEN
        RAISE EXCEPTION 'SC_ACLARACION_TRANSICION: la aclaración % no pasa de % a %', OLD.numero, OLD.estado, NEW.estado;
    END IF;
    NEW.nota_resolucion := nullif(btrim(NEW.nota_resolucion), '');
    IF (NEW.estado IN ('RESUELTA', 'RECHAZADA') AND NEW.nota_resolucion IS NULL)
       OR (NEW.nota_resolucion IS NOT NULL
           AND (char_length(NEW.nota_resolucion) NOT BETWEEN 10 AND 500 OR NOT ifpe.nota_neutral(NEW.nota_resolucion))) THEN
        RAISE EXCEPTION 'SC_ACLARACION_NOTA: la nota la lee el cliente: de 10 a 500 caracteres (obligatoria al cerrar), sin nombrar la prevención de lavado de dinero, alertas, congelamientos, sospechas ni riesgos';
    END IF;
    -- 0040: una nota nueva es una plantilla aprobada o la aprobó una segunda persona.
    IF NEW.plantilla_nota IS NOT NULL THEN
        NEW.nota_aprobada_por := NULL;
    END IF;
    IF (NEW.nota_resolucion, NEW.plantilla_nota, NEW.nota_aprobada_por)
       IS DISTINCT FROM (OLD.nota_resolucion, OLD.plantilla_nota, OLD.nota_aprobada_por) THEN
        PERFORM ifpe.exigir_nota_aprobada(NEW.id, NEW.nota_resolucion, NEW.plantilla_nota, NEW.nota_aprobada_por);
    END IF;
    NEW.actualizada_en := now();
    NEW.cerrada_en := CASE WHEN NEW.estado IN ('RESUELTA', 'RECHAZADA') THEN now() END;
    RETURN NEW;
END
$$;
CREATE FUNCTION ifpe.fn_transicion_reclamo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c_cambian CONSTANT TEXT[] := ARRAY['estado', 'spei_inbound_id', 'nota_resolucion', 'plantilla_nota', 'nota_aprobada_por',
                                       'cerrado_en'];
    v_cierra  CONSTANT BOOLEAN := NEW.estado IN ('LOCALIZADO', 'NO_LOCALIZADO');
BEGIN
    IF (to_jsonb(NEW) - c_cambian) IS DISTINCT FROM (to_jsonb(OLD) - c_cambian) THEN
        RAISE EXCEPTION 'SC_RECLAMO_INMUTABLE: los términos del reclamo % no cambian', OLD.numero USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.estado IN ('LOCALIZADO', 'NO_LOCALIZADO') THEN
        RAISE EXCEPTION 'SC_RECLAMO_CERRADO: el reclamo % ya se cerró', OLD.numero USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (v_cierra OR (OLD.estado = 'ABIERTO' AND NEW.estado = 'EN_REVISION')) THEN
        RAISE EXCEPTION 'SC_RECLAMO_TRANSICION: el reclamo % no pasa de % a %', OLD.numero, OLD.estado, NEW.estado
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.nota_resolucion := nullif(btrim(NEW.nota_resolucion), '');
    IF v_cierra AND NEW.nota_resolucion IS NULL THEN
        RAISE EXCEPTION 'SC_ACLARACION_NOTA: cerrar un reclamo lleva una nota para el cliente' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.plantilla_nota IS NOT NULL THEN
        NEW.nota_aprobada_por := NULL;
    END IF;
    IF (NEW.nota_resolucion, NEW.plantilla_nota, NEW.nota_aprobada_por)
       IS DISTINCT FROM (OLD.nota_resolucion, OLD.plantilla_nota, OLD.nota_aprobada_por) THEN
        PERFORM ifpe.exigir_nota_aprobada(NEW.id, NEW.nota_resolucion, NEW.plantilla_nota, NEW.nota_aprobada_por);
    END IF;
    -- El depósito que se encontró es uno del propio cliente, con esa clave y ese monto.
    IF NEW.estado = 'LOCALIZADO' AND NOT EXISTS (
        SELECT 1 FROM ifpe.spei_inbound i JOIN ifpe.cuentas c ON c.id = i.cuenta_id
         WHERE i.id = NEW.spei_inbound_id AND c.cliente_id = NEW.cliente_id AND i.estado IN ('ABONADO', 'DEVUELTO')
           AND upper(i.clave_rastreo) = NEW.clave_rastreo AND i.monto = NEW.monto) THEN
        RAISE EXCEPTION 'SC_RECLAMO_DEPOSITO_AJENO: el depósito no es de este cliente o no es el que reclama'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.cerrado_en := CASE WHEN v_cierra THEN now() END;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_reclamos_b_transicion BEFORE UPDATE ON ifpe.reclamos_deposito
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_transicion_reclamo();
CREATE TRIGGER trg_reclamos_no_borrar BEFORE DELETE ON ifpe.reclamos_deposito
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_reclamos_no_truncate BEFORE TRUNCATE ON ifpe.reclamos_deposito
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

CREATE FUNCTION ifpe.fn_registrar_paso_reclamo() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_operador UUID;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        v_operador := ifpe.operador_declarado();
        IF nullif(current_setting('role'), 'none') = 'sc_spei' AND v_operador IS NULL THEN
            RAISE EXCEPTION 'SC_ACLARACION_SIN_OPERADOR: el cambio del reclamo % no declara a su operador', NEW.numero;
        END IF;
    END IF;
    INSERT INTO ifpe.reclamos_pasos (reclamo_id, estado_anterior, estado_nuevo, nota, operador_id)
    VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.estado END, NEW.estado, NEW.nota_resolucion, v_operador);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_reclamos_c_pasos AFTER INSERT OR UPDATE ON ifpe.reclamos_deposito
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_registrar_paso_reclamo();
-- La pantalla del cliente se entera (0025).
CREATE TRIGGER trg_reclamos_d_avisar AFTER INSERT OR UPDATE OF estado ON ifpe.reclamos_deposito
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_avisar_boveda_aclaracion();

CREATE FUNCTION ifpe.proponer_nota(p_aclaracion UUID, p_reclamo UUID, p_estado TEXT, p_deposito UUID, p_nota TEXT,
                                   p_operador UUID, p_sesion UUID) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id UUID;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, false);
    IF NOT EXISTS (SELECT 1 FROM ifpe.aclaraciones_spei WHERE id = p_aclaracion AND estado IN ('ABIERTA', 'EN_REVISION')
                   UNION ALL
                   SELECT 1 FROM ifpe.reclamos_deposito WHERE id = p_reclamo AND estado IN ('ABIERTO', 'EN_REVISION')) THEN
        RAISE EXCEPTION 'SC_NOTA_CASO_CERRADO: el caso no existe o ya se cerró' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT ifpe.nota_neutral(p_nota) THEN
        RAISE EXCEPTION 'SC_ACLARACION_NOTA: la nota la lee el cliente y no puede nombrar revisiones internas'
            USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.notas_por_aprobar
                WHERE (aclaracion_id = p_aclaracion OR reclamo_id = p_reclamo) AND decidida_por IS NULL) THEN
        RAISE EXCEPTION 'SC_NOTA_PENDIENTE: el caso ya tiene una nota por aprobar' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO ifpe.notas_por_aprobar (aclaracion_id, reclamo_id, estado_final, spei_inbound_id, nota, propuesta_por, sesion_id)
    VALUES (p_aclaracion, p_reclamo, p_estado, p_deposito, btrim(p_nota), p_operador, p_sesion) RETURNING id INTO v_id;
    RETURN v_id;
END
$$;

-- Aprobar cambia el caso a nombre de quien escribió la nota; `nota_aprobada_por` dice quién la
-- aprobó. No aprobar: la rechaza otro operador o la retira quien la propuso.
CREATE FUNCTION ifpe.decidir_nota(p_nota UUID, p_operador UUID, p_sesion UUID, p_aprobar BOOLEAN, p_huella TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    n ifpe.notas_por_aprobar%ROWTYPE;
BEGIN
    PERFORM kyc.exigir_operador(p_operador, p_sesion, false);
    SELECT * INTO n FROM ifpe.notas_por_aprobar WHERE id = p_nota FOR UPDATE;
    IF n.id IS NULL THEN
        RAISE EXCEPTION 'SC_NOTA_NO_ENCONTRADA: la nota no existe' USING ERRCODE = 'no_data_found';
    END IF;
    IF n.decidida_por IS NOT NULL THEN
        RAISE EXCEPTION 'SC_NOTA_NO_PENDIENTE: la nota ya se decidió' USING ERRCODE = 'check_violation';
    END IF;
    IF p_aprobar AND p_operador = n.propuesta_por THEN
        RAISE EXCEPTION 'SC_CUATRO_OJOS: quien escribe una nota no la aprueba; la aprueba otro operador'
            USING ERRCODE = 'check_violation';
    END IF;
    IF p_aprobar AND n.huella::text IS DISTINCT FROM p_huella THEN
        RAISE EXCEPTION 'SC_NOTA_DISTINTA: lo que apruebas no es lo que se propuso; vuelve a cargar el caso'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE ifpe.notas_por_aprobar SET decidida_por = p_operador, sesion_decision_id = p_sesion, aprobada = p_aprobar WHERE id = n.id;
    IF NOT p_aprobar THEN
        RETURN;
    END IF;
    PERFORM set_config('sc.operador_id', n.propuesta_por::text, true);
    IF n.aclaracion_id IS NOT NULL THEN
        UPDATE ifpe.aclaraciones_spei
           SET estado = n.estado_final, nota_resolucion = n.nota, plantilla_nota = NULL, nota_aprobada_por = p_operador
         WHERE id = n.aclaracion_id;
    ELSE
        UPDATE ifpe.reclamos_deposito
           SET estado = n.estado_final, spei_inbound_id = n.spei_inbound_id, nota_resolucion = n.nota, plantilla_nota = NULL,
               nota_aprobada_por = p_operador
         WHERE id = n.reclamo_id;
    END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 8. Declaraciones de quien se verificó antes de 0017
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.declaraciones_complementarias (
    cliente_id      UUID        PRIMARY KEY REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    ocupacion       TEXT        NOT NULL CHECK (char_length(btrim(ocupacion)) BETWEEN 3 AND 80),
    -- El catálogo de kyc.kyc_perfiles (0017).
    origen_recursos TEXT        NOT NULL CHECK (origen_recursos IN (
                                    'SALARIO', 'NEGOCIO_PROPIO', 'HONORARIOS', 'INVERSIONES', 'PENSION', 'HERENCIA_O_DONACION',
                                    'VENTA_DE_BIENES', 'APOYO_FAMILIAR')),
    declara_pep     BOOLEAN     NOT NULL,
    sesion_id       UUID        NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ip              INET,
    dispositivo     TEXT        NOT NULL,
    creada_en       TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE kyc.declaraciones_complementarias IS
    'Las declaraciones de conocimiento del cliente que faltan en un expediente verificado antes de 0017 (0040), sin reabrirlo. '
    'Una vez por cliente; inmutable.';
CREATE TRIGGER trg_declaraciones_comp_inmutable BEFORE UPDATE OR DELETE ON kyc.declaraciones_complementarias
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_declaraciones_comp_no_truncate BEFORE TRUNCATE ON kyc.declaraciones_complementarias
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

CREATE FUNCTION kyc.fn_declaracion_complementaria() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' AND TG_WHEN = 'BEFORE' THEN
        IF NOT EXISTS (SELECT 1 FROM kyc.sesiones s WHERE s.id = NEW.sesion_id AND s.cliente_id = NEW.cliente_id
                          AND s.revocada_en IS NULL AND s.expira_en > now()) THEN
            RAISE EXCEPTION 'SC_DECLARACION_INCOHERENTE: la sesión no es del cliente' USING ERRCODE = 'check_violation';
        END IF;
        -- La misma regla que FALTANTES en el backend: verificado, persona física y con algún hueco.
        IF NOT EXISTS (
            SELECT 1 FROM kyc.kyc_perfiles p JOIN kyc.clientes c ON c.id = p.cliente_id
              JOIN kyc.credenciales cr ON cr.cliente_id = p.cliente_id
             WHERE p.cliente_id = NEW.cliente_id AND p.estado_kyc = 'VERIFICADO' AND c.tipo_persona = 'FISICA'
               AND cr.rol = 'CLIENTE'
               AND (p.ocupacion IS NULL OR p.origen_recursos IS NULL OR p.declara_pep IS NULL)) THEN
            RAISE EXCEPTION 'SC_DECLARACION_NO_APLICA: tu expediente no tiene declaraciones pendientes'
                USING ERRCODE = 'check_violation';
        END IF;
        NEW.creada_en := now();
        RETURN NEW;
    END IF;
    -- Como al verificar (0017): una declaración PEP marca al cliente y sube su riesgo; nunca lo baja.
    UPDATE kyc.clientes
       SET ocupacion          = coalesce(ocupacion, NEW.ocupacion),
           origen_recursos    = coalesce(origen_recursos, NEW.origen_recursos),
           es_pep             = es_pep OR NEW.declara_pep,
           nivel_riesgo_pld   = CASE WHEN NEW.declara_pep THEN 'ALTO' ELSE nivel_riesgo_pld END,
           riesgo_evaluado_en = CASE WHEN NEW.declara_pep AND nivel_riesgo_pld IS DISTINCT FROM 'ALTO'
                                     THEN clock_timestamp() ELSE riesgo_evaluado_en END
     WHERE id = NEW.cliente_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_declaraciones_comp_a_validar BEFORE INSERT ON kyc.declaraciones_complementarias
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_declaracion_complementaria();
CREATE TRIGGER trg_declaraciones_comp_b_aplicar AFTER INSERT ON kyc.declaraciones_complementarias
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_declaracion_complementaria();

-- -----------------------------------------------------------------------------
-- 9. Cada mes cerrado, una vez
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.estados_cuenta (
    cliente_id        UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    periodo           CHAR(7)     NOT NULL CHECK (periodo ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    version           TEXT        NOT NULL DEFAULT 'SC-EDC-v1' CHECK (version = 'SC-EDC-v1'),
    -- Lo que devuelve la API, sin el sello de reserva (llega después).
    contenido         JSONB       NOT NULL,
    referencia        CHAR(64)    NOT NULL CHECK (referencia ~ '^[0-9a-f]{64}$'),
    secuencia_ifpe    BIGINT      NOT NULL,
    secuencia_mercado BIGINT      NOT NULL,
    creado_en         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (cliente_id, periodo)
);
COMMENT ON TABLE ifpe.estados_cuenta IS
    'El estado de cuenta de cada mes cerrado (0040), guardado la primera vez que se lee. Inmutable; al guardarlo la base de datos '
    'recalcula su referencia SC-EDC-v1 y sus saldos desde los ledgers.';
CREATE TRIGGER trg_estados_cuenta_inmutable BEFORE UPDATE OR DELETE ON ifpe.estados_cuenta
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_estados_cuenta_no_truncate BEFORE TRUNCATE ON ifpe.estados_cuenta
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Los límites de un mes de la Ciudad de México (UTC-6 fijo, como el backend).
CREATE FUNCTION ifpe.inicio_periodo(p_periodo TEXT) RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT make_timestamptz(left(p_periodo, 4)::integer, right(p_periodo, 2)::integer, 1, 6, 0, 0, 'UTC') $$;

-- SC-EDC-v1 desde los ledgers: debe dar, byte por byte, lo que calcula
-- backend/src/patrimonio/documentos.rs.
CREATE FUNCTION ifpe.calcular_estado_cuenta(p_cliente UUID, p_periodo TEXT,
    OUT referencia TEXT, OUT apertura NUMERIC, OUT cierre NUMERIC, OUT retenido NUMERIC, OUT comprometido NUMERIC,
    OUT secuencia_ifpe BIGINT, OUT secuencia_mercado BIGINT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_inicio TIMESTAMPTZ := ifpe.inicio_periodo(p_periodo);
    v_fin    TIMESTAMPTZ := ifpe.inicio_periodo(to_char((p_periodo || '-01')::date + interval '1 month', 'YYYY-MM'));
    v_cuenta UUID;
    v_partes TEXT[];
BEGIN
    SELECT id INTO v_cuenta FROM ifpe.cuentas WHERE cliente_id = p_cliente AND moneda = 'MXN';
    SELECT coalesce(sum(m.efecto) FILTER (WHERE m.creado_en < v_inicio), 0), coalesce(sum(m.efecto), 0),
           coalesce(sum(CASE m.tipo WHEN 'RETENCION' THEN m.monto WHEN 'LIBERACION_RETENCION' THEN -m.monto END), 0),
           coalesce(sum(CASE m.tipo WHEN 'COMPROMISO_ORDEN' THEN m.monto WHEN 'LIBERACION_ORDEN' THEN -m.monto END), 0),
           coalesce(max(m.secuencia), 0),
           array_agg(m.secuencia || ':' || m.tx_hash ORDER BY m.secuencia) FILTER (WHERE m.creado_en >= v_inicio)
      INTO apertura, cierre, retenido, comprometido, secuencia_ifpe, v_partes
      FROM (SELECT t.*, CASE
                       WHEN t.tipo IN ('RETENCION', 'LIBERACION_RETENCION', 'COMPROMISO_ORDEN', 'LIBERACION_ORDEN') THEN 0
                       WHEN t.cuenta_destino_id = v_cuenta THEN t.monto ELSE -t.monto END AS efecto
              FROM ifpe.transacciones t
             WHERE (t.cuenta_origen_id = v_cuenta OR t.cuenta_destino_id = v_cuenta) AND t.creado_en < v_fin) m;
    SELECT coalesce(max(o.secuencia), 0),
           v_partes || array_agg(o.secuencia || ':' || o.tx_hash ORDER BY o.secuencia) FILTER (WHERE o.creado_en >= v_inicio)
      INTO secuencia_mercado, v_partes
      FROM mercado.ordenes o WHERE o.cliente_id = p_cliente AND o.creado_en < v_fin;
    v_partes := ARRAY['SC-EDC-v1', p_cliente::text, v_cuenta::text, p_periodo, trim_scale(apertura)::text,
                      trim_scale(cierre)::text, trim_scale(cierre - retenido - comprometido)::text,
                      trim_scale(retenido)::text, trim_scale(comprometido)::text] || v_partes;
    SELECT nucleo.sha256_hex(string_agg(octet_length(p.x) || ':' || p.x, '|' ORDER BY p.n))
      INTO referencia FROM unnest(v_partes) WITH ORDINALITY p (x, n);
END
$$;

CREATE FUNCTION ifpe.fn_guardar_estado_cuenta() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c RECORD;
BEGIN
    -- Una hora de margen: un movimiento toma su fecha antes de confirmar.
    IF ifpe.inicio_periodo(to_char((NEW.periodo || '-01')::date + interval '1 month', 'YYYY-MM')) > now() - interval '1 hour' THEN
        RAISE EXCEPTION 'SC_ESTADO_CUENTA_ABIERTO: el mes % todavía no cierra', NEW.periodo USING ERRCODE = 'check_violation';
    END IF;
    c := ifpe.calcular_estado_cuenta(NEW.cliente_id, NEW.periodo);
    IF (NEW.referencia::text, NEW.secuencia_ifpe, NEW.secuencia_mercado)
           IS DISTINCT FROM (c.referencia, c.secuencia_ifpe, c.secuencia_mercado)
       OR (NEW.contenido ->> 'reference', NEW.contenido ->> 'period', (NEW.contenido ->> 'provisional')::boolean,
           (NEW.contenido ->> 'opening_balance')::numeric, (NEW.contenido ->> 'closing_balance')::numeric,
           (NEW.contenido #>> '{closing_breakdown,on_hold}')::numeric,
           (NEW.contenido #>> '{closing_breakdown,held_for_orders}')::numeric)
           IS DISTINCT FROM (c.referencia, NEW.periodo::text, false, c.apertura, c.cierre, c.retenido, c.comprometido) THEN
        RAISE EXCEPTION 'SC_ESTADO_CUENTA_DISTINTO: el estado de cuenta de % no es el de los ledgers', NEW.periodo
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.creado_en := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_estados_cuenta_guardar BEFORE INSERT ON ifpe.estados_cuenta
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_guardar_estado_cuenta();

-- -----------------------------------------------------------------------------
-- 10. Los totales de actividad, al día con el ledger
-- -----------------------------------------------------------------------------
-- `hasta`: el último movimiento sumado, el mismo en las cuatro filas de un cliente. Lo
-- posterior se suma de `ifpe.v_actividad`, así que unos totales atrasados nunca mienten.
CREATE TABLE ifpe.totales_actividad (
    cliente_id UUID          NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    categoria  TEXT          NOT NULL CHECK (categoria IN ('DEPOSITOS', 'RETIROS', 'OPERACIONES', 'RENDIMIENTO')),
    cuantos    BIGINT        NOT NULL CHECK (cuantos >= 0),
    entradas   NUMERIC(30,8) NOT NULL CHECK (entradas >= 0),
    salidas    NUMERIC(30,8) NOT NULL CHECK (salidas >= 0),
    hasta      BIGINT        NOT NULL,
    PRIMARY KEY (cliente_id, categoria)
);
COMMENT ON TABLE ifpe.totales_actividad IS
    'Totales de la actividad de cada cliente por categoría (0040), derivados de ifpe.v_actividad hasta el movimiento `hasta`. Los '
    'mueve un trigger al confirmar cada movimiento; ningún rol los escribe.';

-- Suma lo que falta. El candado va antes de leer `hasta`: dos a la vez no suman lo mismo dos
-- veces. El ledger asigna la secuencia con su cabeza bloqueada hasta el COMMIT, así que lo que
-- se ve hasta una secuencia ya está completo.
CREATE FUNCTION ifpe.sumar_actividad(p_cliente UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_hasta  BIGINT;
    v_ultima BIGINT;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('ifpe.totales_actividad:' || p_cliente::text, 0));
    SELECT coalesce(min(hasta), 0) INTO v_hasta FROM ifpe.totales_actividad WHERE cliente_id = p_cliente;
    SELECT coalesce(max(greatest((SELECT max(t.secuencia) FROM ifpe.transacciones t WHERE t.cuenta_origen_id = c.id),
                                 (SELECT max(t.secuencia) FROM ifpe.transacciones t WHERE t.cuenta_destino_id = c.id))), 0)
      INTO v_ultima FROM ifpe.cuentas c WHERE c.cliente_id = p_cliente;
    INSERT INTO ifpe.totales_actividad AS t (cliente_id, categoria, cuantos, entradas, salidas, hasta)
    SELECT p_cliente, k.categoria, count(a.id), coalesce(sum(a.monto) FILTER (WHERE a.sentido = 'ENTRADA'), 0),
           coalesce(sum(a.monto) FILTER (WHERE a.sentido = 'SALIDA'), 0), v_ultima
      FROM (VALUES ('DEPOSITOS'), ('RETIROS'), ('OPERACIONES'), ('RENDIMIENTO')) k (categoria)
      LEFT JOIN (SELECT v.id, v.categoria, v.sentido, v.monto FROM ifpe.v_actividad v
                  WHERE v.cliente_id = p_cliente AND v.secuencia > v_hasta AND v.secuencia <= v_ultima) a
             ON a.categoria = k.categoria
     GROUP BY k.categoria
    ON CONFLICT (cliente_id, categoria) DO UPDATE
       SET cuantos = t.cuantos + excluded.cuantos, entradas = t.entradas + excluded.entradas,
           salidas = t.salidas + excluded.salidas, hasta = excluded.hasta
     WHERE t.hasta < excluded.hasta;
END
$$;

-- Al COMMIT, no antes: que un depósito sea la devolución de un envío se sabe cuando la orden
-- queda ligada a él, después de insertarlo. A quien todavía no tiene totales no se le suma aquí:
-- sería recorrer toda su historia con el ledger bloqueado.
CREATE FUNCTION ifpe.fn_sumar_actividad() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
BEGIN
    FOR v_cliente IN
        SELECT DISTINCT c.cliente_id FROM ifpe.cuentas c
          JOIN ifpe.totales_actividad t ON t.cliente_id = c.cliente_id AND t.categoria = 'DEPOSITOS' AND t.hasta < NEW.secuencia
         WHERE c.id IN (NEW.cuenta_origen_id, NEW.cuenta_destino_id)
         ORDER BY c.cliente_id
    LOOP
        PERFORM ifpe.sumar_actividad(v_cliente);
    END LOOP;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_ifpe_tx_zzz_totales AFTER INSERT ON ifpe.transacciones
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (NEW.tipo NOT IN ('RETENCION', 'LIBERACION_RETENCION', 'COMPROMISO_ORDEN', 'LIBERACION_ORDEN'))
    EXECUTE FUNCTION ifpe.fn_sumar_actividad();

-- Una cuenta nueva empieza en cero.
CREATE FUNCTION ifpe.fn_totales_en_cero() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO ifpe.totales_actividad (cliente_id, categoria, cuantos, entradas, salidas, hasta)
    SELECT NEW.cliente_id, k, 0, 0, 0, 0 FROM unnest(ARRAY['DEPOSITOS', 'RETIROS', 'OPERACIONES', 'RENDIMIENTO']) k
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_ifpe_cuentas_totales AFTER INSERT ON ifpe.cuentas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_totales_en_cero();

-- Las que ya existían: una por llamada (y por transacción), fuera de la migración. La llama el
-- backend al arrancar hasta que no queda ninguna.
CREATE FUNCTION ifpe.sembrar_totales() RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
BEGIN
    SELECT c.cliente_id INTO v_cliente FROM ifpe.cuentas c
     WHERE NOT EXISTS (SELECT 1 FROM ifpe.totales_actividad t WHERE t.cliente_id = c.cliente_id) LIMIT 1;
    IF v_cliente IS NOT NULL THEN
        PERFORM ifpe.sumar_actividad(v_cliente);
    END IF;
    RETURN v_cliente;
END
$$;

-- -----------------------------------------------------------------------------
-- 11. Privilegios y RLS
-- -----------------------------------------------------------------------------
REVOKE ALL ON kyc.autenticadores_permitidos, kyc.retiros_factor, kyc.avisos_correo, kyc.declaraciones_complementarias,
              ifpe.aclaraciones_recordatorios, ifpe.reclamos_deposito, ifpe.reclamos_pasos, ifpe.plantillas_nota,
              ifpe.notas_por_aprobar, ifpe.estados_cuenta, ifpe.totales_actividad FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_orden_con_sesion(), kyc.fn_proteger_autenticador(),
                       kyc.exigir_titular_de_passkey(UUID, UUID, BOOLEAN), kyc.huella_retiro_factor(kyc.retiros_factor),
                       kyc.fn_proteger_retiro_factor(),
                       kyc.anotar_retiro_factor(kyc.retiros_factor, TEXT, UUID, UUID, TEXT, TEXT),
                       kyc.solicitar_retiro_factor(UUID, TEXT, TEXT, UUID, UUID), kyc.bloquear_retiro_factor(UUID),
                       kyc.decidir_retiro_factor(UUID, UUID, UUID, BOOLEAN, TEXT),
                       kyc.cancelar_retiro_factor(UUID, UUID, UUID), kyc.ejecutar_retiro_factor(), kyc.fn_encolar_correo(),
                       kyc.fn_proteger_aviso_correo(), kyc.tomar_avisos_correo(INTEGER), kyc.marcar_aviso_enviado(UUID),
                       ifpe.fn_validar_reclamo(), ifpe.fn_proteger_plantilla(),
                       ifpe.aprobar_plantilla_nota(TEXT, TEXT, UUID, UUID), ifpe.retirar_plantilla_nota(TEXT, UUID, UUID),
                       ifpe.fn_proteger_nota_por_aprobar(), ifpe.fn_paso_nota_por_aprobar(),
                       ifpe.exigir_nota_aprobada(UUID, TEXT, TEXT, UUID), ifpe.fn_transicion_reclamo(),
                       ifpe.fn_registrar_paso_reclamo(), ifpe.proponer_nota(UUID, UUID, TEXT, UUID, TEXT, UUID, UUID),
                       ifpe.decidir_nota(UUID, UUID, UUID, BOOLEAN, TEXT), kyc.fn_declaracion_complementaria(),
                       ifpe.inicio_periodo(TEXT), ifpe.calcular_estado_cuenta(UUID, TEXT), ifpe.fn_guardar_estado_cuenta(),
                       ifpe.sumar_actividad(UUID), ifpe.fn_sumar_actividad(), ifpe.fn_totales_en_cero(),
                       ifpe.sembrar_totales()
    FROM PUBLIC;

GRANT SELECT ON kyc.autenticadores_permitidos TO sc_auth, sc_auditor;
GRANT INSERT (atestacion, atestacion_verificada) ON kyc.credenciales_webauthn TO sc_auth;
GRANT EXECUTE ON FUNCTION kyc.exigir_titular_de_passkey(UUID, UUID, BOOLEAN) TO sc_auth;

-- El retiro de factores: sc_auth llama a las funciones y lee la tabla; el cliente ve lo suyo
-- sin la evidencia ni quién del personal lo pidió o lo aprobó.
GRANT EXECUTE ON FUNCTION kyc.solicitar_retiro_factor(UUID, TEXT, TEXT, UUID, UUID),
                          kyc.decidir_retiro_factor(UUID, UUID, UUID, BOOLEAN, TEXT),
                          kyc.cancelar_retiro_factor(UUID, UUID, UUID), kyc.ejecutar_retiro_factor(),
                          kyc.huella_retiro_factor(kyc.retiros_factor) TO sc_auth;
GRANT SELECT ON kyc.retiros_factor TO sc_auth, sc_auditor;
GRANT SELECT (id, cliente_id, alcance, solicitado_en, decidido_en, aprobado, efectivo_desde, ejecutado_en, cancelado_en)
    ON kyc.retiros_factor TO sc_cliente;

-- sc_auth sigue sin leer la bitácora (0019): de la bandeja recibe solo lo que lleva el correo.
GRANT EXECUTE ON FUNCTION kyc.tomar_avisos_correo(INTEGER), kyc.marcar_aviso_enviado(UUID) TO sc_auth;
GRANT SELECT ON kyc.avisos_correo TO sc_auditor;

GRANT SELECT, INSERT (aclaracion_id, umbral) ON ifpe.aclaraciones_recordatorios TO sc_spei;
GRANT SELECT ON ifpe.aclaraciones_recordatorios TO sc_auditor;

GRANT SELECT, INSERT (id, cliente_id, clave_rastreo, enviado_el, monto, banco_emisor, clave_idempotencia, sesion_id, ip,
                      dispositivo) ON ifpe.reclamos_deposito TO sc_ifpe;
GRANT SELECT, UPDATE (estado, spei_inbound_id, nota_resolucion, plantilla_nota) ON ifpe.reclamos_deposito TO sc_spei;
GRANT SELECT ON ifpe.reclamos_deposito TO sc_cliente, sc_auditor;
GRANT SELECT ON ifpe.reclamos_pasos TO sc_spei, sc_auditor;

GRANT UPDATE (plantilla_nota) ON ifpe.aclaraciones_spei TO sc_spei;
GRANT SELECT ON ifpe.plantillas_nota TO sc_spei, sc_auditor;
GRANT SELECT ON ifpe.notas_por_aprobar TO sc_spei, sc_auditor;
GRANT EXECUTE ON FUNCTION ifpe.exigir_nota_aprobada(UUID, TEXT, TEXT, UUID),
                          ifpe.proponer_nota(UUID, UUID, TEXT, UUID, TEXT, UUID, UUID),
                          ifpe.decidir_nota(UUID, UUID, UUID, BOOLEAN, TEXT),
                          ifpe.aprobar_plantilla_nota(TEXT, TEXT, UUID, UUID),
                          ifpe.retirar_plantilla_nota(TEXT, UUID, UUID) TO sc_spei;

GRANT SELECT, INSERT (cliente_id, ocupacion, origen_recursos, declara_pep, sesion_id, ip, dispositivo)
    ON kyc.declaraciones_complementarias TO sc_kyc;
GRANT SELECT ON kyc.declaraciones_complementarias TO sc_kyc_verificador, sc_cliente, sc_auditor;

GRANT SELECT, INSERT (cliente_id, periodo, contenido, referencia, secuencia_ifpe, secuencia_mercado)
    ON ifpe.estados_cuenta TO sc_ifpe;
GRANT SELECT ON ifpe.estados_cuenta TO sc_cliente, sc_auditor;

GRANT SELECT ON ifpe.totales_actividad TO sc_cliente, sc_auditor;
GRANT EXECUTE ON FUNCTION ifpe.sembrar_totales() TO sc_ifpe;

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['kyc.autenticadores_permitidos', 'kyc.retiros_factor', 'kyc.avisos_correo',
                             'kyc.declaraciones_complementarias', 'ifpe.aclaraciones_recordatorios', 'ifpe.reclamos_deposito',
                             'ifpe.reclamos_pasos', 'ifpe.plantillas_nota', 'ifpe.notas_por_aprobar', 'ifpe.estados_cuenta',
                             'ifpe.totales_actividad'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY por_privilegios ON %s USING (true) WITH CHECK (true)', t);
    END LOOP;
    -- Las que lee el cliente: solo lo suyo, y ninguna la escribe.
    FOREACH t IN ARRAY ARRAY['kyc.retiros_factor', 'kyc.declaraciones_complementarias', 'ifpe.reclamos_deposito',
                             'ifpe.estados_cuenta', 'ifpe.totales_actividad'] LOOP
        EXECUTE format('CREATE POLICY solo_del_cliente ON %s AS RESTRICTIVE FOR ALL TO sc_cliente '
                       'USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false)', t);
    END LOOP;
END
$$;
