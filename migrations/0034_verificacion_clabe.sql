-- =============================================================================
--  Synthetic Capital — 0034: verificación de CLABE (centavo SPEI + CEP)
-- =============================================================================
--
--  Cierra el pendiente de 0016 (roadmap 16): fuera de MODO_DEMO, una cuenta
--  vinculada (la lista blanca de retiros) nace solo de una verificación con el
--  banco. El cliente da su CLABE; la institución envía $0.01 MXN por SPEI a
--  esa cuenta desde su cuenta operativa (nunca desde la bóveda del cliente:
--  ni su saldo ni la reserva cambian) y, al liquidarse, el banco receptor
--  informa el nombre del titular: el beneficiario del CEP de Banxico. Si es el
--  nombre del cliente (la regla de 0016), la cuenta queda vinculada; si no, la
--  verificación se rechaza.
--
--  1. `ifpe.verificaciones_clabe`: una fila por intento. Nombres del
--     requerimiento -> columnas (en español, como todo el esquema):
--       client_id             -> cliente_id
--       clabe                 -> clabe
--       bank_code             -> banco
--       status                -> estado
--       tracking_key          -> clave_rastreo
--       penny_amount_centavos -> monto_centavos
--       returned_holder_name  -> titular_devuelto
--       failure_reason        -> motivo_falla
--       created_at            -> creado_en
--       verified_at           -> verificada_en
--     Además: la orden del centavo (ordenante, beneficiario, concepto,
--     referencia, fecha de solicitud y proveedor), lo que informa el
--     proveedor (id, fecha de operación, causa de devolución, intentos) y
--     quién la pidió (la sesión de 0019, la IP y el dispositivo).
--  2. Estados: PENDIENTE_ENVIO -> ENVIADA -> VERIFICADA | RECHAZADA_TITULAR |
--     FALLIDA, y PENDIENTE_ENVIO -> FALLIDA (el banco no aceptó el envío).
--     Los tres últimos son finales. Nada se borra; la orden del centavo y
--     quién la pidió no cambian.
--  3. Al pedirla, la base de datos exige: la sesión viva del propio cliente
--     con su ventana de Step-Up abierta (0022); que el cliente pueda operar
--     (KYC verificado, fuera de la Lista de Personas Bloqueadas); una CLABE
--     válida (dígito verificador de Banxico) y externa (ni de un cliente de
--     Synthetic Capital ni una cuenta operativa); que no sea ya una cuenta
--     vinculada activa (suya ni de otro cliente) ni esté en verificación; a lo
--     más 3 cuentas activas o en verificación por cliente y 5 verificaciones
--     por cliente en 24 horas; el centavo para el cliente (beneficiario: su
--     nombre) desde una cuenta que no es de ningún cliente; y el proveedor
--     simulado solo con MODO_DEMO. Las de un cliente se piden de una en una:
--     el candado de su cuenta IFPE (el mismo de retiros y bajas).
--  4. VERIFICADA exige el nombre que informó el banco y que sea el del
--     cliente (`ifpe.titular_coincide`: la comparación de 0016, sin acentos,
--     mayúsculas, signos ni espacios repetidos, y el corte de SPEI a 40
--     caracteres); RECHAZADA_TITULAR, que no lo sea; FALLIDA, su motivo. Al
--     pasar a VERIFICADA la base de datos crea la cuenta vinculada (origen
--     VERIFICACION) en la misma transacción.
--  5. `ifpe.cuentas_vinculadas`: una cuenta VERIFICACION solo nace de una
--     verificación VERIFICADA del mismo cliente y la misma CLABE con el
--     titular del cliente (y una DEMO, sin verificación, solo con MODO_DEMO);
--     nunca con una CLABE de Synthetic Capital ni activa para otro cliente; a
--     lo más 3 activas por cliente. La baja que pide el cliente lleva su
--     sesión con la ventana de Step-Up abierta (y su IP y dispositivo) y es
--     definitiva. Una orden de retiro a una cuenta DEMO solo sale con
--     MODO_DEMO.
--  6. Bitácora de seguridad (`kyc.eventos_autenticacion`): pedirla escribe
--     CLABE_VERIFICACION_INICIADA con la sesión, la IP y el dispositivo;
--     VERIFICADA, CUENTA_VINCULADA; RECHAZADA_TITULAR o FALLIDA,
--     CLABE_VERIFICACION_RECHAZADA (los dos sin ellos: los escribe la
--     institución); la baja, CUENTA_VINCULADA_RETIRADA con quién la pidió.
--     `detalle` son los últimos 4 dígitos de la CLABE. Ningún paso se guarda
--     sin su evento, y cada rol escribe solo los suyos.
--  7. Roles: sc_ifpe (las rutas del cliente) pide verificaciones y da de baja
--     cuentas; sc_spei (despachador y webhooks firmados) registra lo que
--     informa el proveedor; el cliente (sc_cliente, RLS como en 0011) lee de
--     sus verificaciones el estado y las fechas, nunca el nombre que informó
--     el banco; el auditor lee todo.
--  8. Pedirla, cada cambio de estado y una baja suben la versión de la bóveda
--     del cliente: el WebSocket avisa y la pantalla se actualiza.
--
--  Antes de cambiar nada, la migración audita las cuentas vinculadas que ya
--  existen: una activa con origen VERIFICACION no tiene verificación que la
--  respalde y detiene la migración (darla de baja primero; DEPLOYMENT.md
--  §6.2). Las de demostración activas fuera de MODO_DEMO se cuentan: desde
--  aquí no reciben retiros.
--
--  Orden de candados: verificación (la fila) -> cuenta IFPE del cliente ->
--  cuenta vinculada nueva. Pedir una verificación y dar de baja toman primero
--  la cuenta IFPE; el retiro, el de 0005/0016.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Auditoría previa
-- -----------------------------------------------------------------------------
DO $$
DECLARE
    sin_verificacion BIGINT;
    demo_fuera       BIGINT;
BEGIN
    SELECT count(*) INTO sin_verificacion
      FROM ifpe.cuentas_vinculadas WHERE origen = 'VERIFICACION' AND estado = 'ACTIVA';
    SELECT count(*) INTO demo_fuera
      FROM ifpe.cuentas_vinculadas
     WHERE origen = 'DEMO' AND estado = 'ACTIVA'
       AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE);
    RAISE NOTICE '0034: cuentas vinculadas activas VERIFICACION sin verificación: %; DEMO fuera de MODO_DEMO: %',
        sin_verificacion, demo_fuera;
    IF sin_verificacion > 0 THEN
        RAISE EXCEPTION 'SC_MIGRACION_0034: % cuentas vinculadas activas con origen VERIFICACION no tienen una verificación con el banco que las respalde; darlas de baja antes de aplicar 0034 (DEPLOYMENT.md §6.2)',
            sin_verificacion;
    END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 1. Parámetros y la comparación del titular
-- -----------------------------------------------------------------------------
-- Cuentas vinculadas activas (más las que están en verificación) por cliente.
CREATE FUNCTION ifpe.maximo_cuentas_vinculadas() RETURNS INTEGER
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT 3 $$;

-- Verificaciones de CLABE por cliente en 24 horas (de cualquier resultado): el
-- centavo dice si un nombre es el titular de una CLABE, y no se ofrece como
-- consulta.
CREATE FUNCTION ifpe.maximo_verificaciones_clabe() RETURNS INTEGER
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT 5 $$;

-- ¿El titular que informa el banco es la persona? La regla de 0016
-- (`ifpe.nombre_comparable`: sin acentos, mayúsculas, signos ni espacios
-- repetidos) y el corte de SPEI: un nombre de más de 40 caracteres llega con
-- 39 o 40 (sin el espacio final) y entonces es el inicio del de la persona.
-- El largo se mide ya limpio: espacios o signos de relleno no alargan un
-- nombre parcial.
CREATE FUNCTION ifpe.titular_coincide(p_titular TEXT, p_nombre TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
    SELECT coalesce(n.t <> '' AND n.k <> ''
                    AND (n.t = n.k OR (char_length(n.t) BETWEEN 39 AND 40 AND starts_with(n.k, n.t))), FALSE)
      FROM (SELECT ifpe.nombre_comparable(p_titular) AS t, ifpe.nombre_comparable(p_nombre) AS k) n
$$;

COMMENT ON FUNCTION ifpe.titular_coincide(TEXT, TEXT) IS
    'El titular que informa el banco es la persona (0034): nombre_comparable igual, o el corte de SPEI a 39-40 caracteres.';

-- -----------------------------------------------------------------------------
-- 2. Verificaciones de CLABE
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.verificaciones_clabe (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cliente_id          UUID NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- La cuenta por verificar y la clave de 3 dígitos de su banco.
    clabe               CHAR(18) NOT NULL CHECK (nucleo.clabe_valida(clabe)),
    banco               CHAR(3) NOT NULL,
    estado              TEXT NOT NULL DEFAULT 'PENDIENTE_ENVIO'
                            CHECK (estado IN ('PENDIENTE_ENVIO', 'ENVIADA', 'VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA')),
    -- La orden del centavo: única para siempre, del mismo consecutivo que las
    -- órdenes SPEI (`ifpe.spei_rastreo_seq`).
    clave_rastreo       VARCHAR(30) NOT NULL UNIQUE CHECK (clave_rastreo ~ '^[A-Z0-9]{1,30}$'),
    monto_centavos      SMALLINT NOT NULL DEFAULT 1 CHECK (monto_centavos = 1),
    fecha_solicitud     DATE NOT NULL,
    -- Ordenante: la cuenta operativa de la institución (no la de un cliente).
    ordenante_nombre    TEXT NOT NULL CHECK (length(ordenante_nombre) BETWEEN 1 AND 40),
    ordenante_clabe     CHAR(18) NOT NULL CHECK (nucleo.clabe_valida(ordenante_clabe)),
    ordenante_rfc_curp  TEXT CHECK (ordenante_rfc_curp ~ '^[A-Z0-9&Ñ]{12,18}$'),
    -- Beneficiario: el cliente, con su nombre del expediente (en SPEI, a lo más 40 caracteres).
    beneficiario_nombre TEXT NOT NULL CHECK (length(beneficiario_nombre) BETWEEN 1 AND 40),
    concepto            TEXT NOT NULL CHECK (concepto ~ '^[A-Za-z0-9 .,/-]{1,40}$'),
    referencia_numerica INTEGER NOT NULL CHECK (referencia_numerica BETWEEN 1 AND 9999999),
    -- La pasarela que lleva el centavo ('simulada' solo con MODO_DEMO).
    proveedor           TEXT NOT NULL CHECK (proveedor ~ '^[a-z][a-z0-9_]{1,19}$'),
    -- Lo que informa el proveedor.
    id_proveedor        TEXT CHECK (length(id_proveedor) <= 64),
    fecha_operacion     DATE,
    -- Intentos de envío iniciados con el proveedor (se cuentan ANTES de llamarlo).
    intentos_envio      INTEGER NOT NULL DEFAULT 0 CHECK (intentos_envio >= 0),
    proximo_intento_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ultimo_error        TEXT CHECK (length(ultimo_error) <= 500),
    causa_devolucion    SMALLINT CHECK (causa_devolucion BETWEEN 1 AND 99),
    -- El titular de la cuenta según el banco receptor (beneficiario del CEP).
    -- Lo lee la institución; el cliente, nunca: el centavo no es una consulta
    -- del nombre del titular de una CLABE.
    titular_devuelto    TEXT CHECK (length(btrim(titular_devuelto)) BETWEEN 1 AND 120),
    motivo_falla        TEXT CHECK (length(btrim(motivo_falla)) BETWEEN 1 AND 200),
    -- Quién la pidió.
    sesion_id           UUID NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ip                  INET,
    dispositivo         TEXT CHECK (length(dispositivo) BETWEEN 1 AND 80),
    creado_en           TIMESTAMPTZ NOT NULL DEFAULT now(),
    actualizado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
    enviada_en          TIMESTAMPTZ,
    liquidada_en        TIMESTAMPTZ,
    verificada_en       TIMESTAMPTZ,
    finalizada_en       TIMESTAMPTZ,

    CONSTRAINT ck_verificaciones_clabe_banco CHECK (banco = substr(clabe, 1, 3)),
    CONSTRAINT ck_verificaciones_clabe_enviada CHECK (estado IN ('PENDIENTE_ENVIO', 'FALLIDA') OR enviada_en IS NOT NULL),
    CONSTRAINT ck_verificaciones_clabe_titular CHECK (
        estado NOT IN ('VERIFICADA', 'RECHAZADA_TITULAR') OR (titular_devuelto IS NOT NULL AND liquidada_en IS NOT NULL)),
    CONSTRAINT ck_verificaciones_clabe_verificada CHECK ((estado = 'VERIFICADA') = (verificada_en IS NOT NULL)),
    CONSTRAINT ck_verificaciones_clabe_falla CHECK ((estado = 'FALLIDA') = (motivo_falla IS NOT NULL)),
    CONSTRAINT ck_verificaciones_clabe_final CHECK (
        (estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA')) = (finalizada_en IS NOT NULL))
);
-- Una CLABE en verificación una sola vez por cliente.
CREATE UNIQUE INDEX ux_verificaciones_clabe_en_curso ON ifpe.verificaciones_clabe (cliente_id, clabe)
    WHERE estado IN ('PENDIENTE_ENVIO', 'ENVIADA');
CREATE INDEX ix_verificaciones_clabe_cliente ON ifpe.verificaciones_clabe (cliente_id, creado_en);
CREATE INDEX ix_verificaciones_clabe_despacho ON ifpe.verificaciones_clabe (proximo_intento_en)
    WHERE estado IN ('PENDIENTE_ENVIO', 'ENVIADA');
CREATE INDEX ix_verificaciones_clabe_proveedor ON ifpe.verificaciones_clabe (id_proveedor) WHERE id_proveedor IS NOT NULL;
CREATE INDEX ix_verificaciones_clabe_ordenante ON ifpe.verificaciones_clabe (ordenante_clabe);

COMMENT ON TABLE ifpe.verificaciones_clabe IS
    'Verificación de CLABE (0034): centavo SPEI desde la cuenta operativa y titular del CEP contra el nombre KYC. Sin borrado.';

-- Al pedirla: quién (sesión con Step-Up), el cliente puede operar, la CLABE es
-- externa y libre, los máximos, y la orden del centavo es para el cliente.
-- Lee sesiones, expedientes, cuentas y órdenes: SECURITY DEFINER, sin dar esas
-- lecturas a quien la pide.
CREATE FUNCTION ifpe.fn_validar_verificacion_clabe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cuenta UUID;
    v_nombre TEXT;
BEGIN
    -- Primero quién: el propio cliente, desde una sesión viva con su ventana
    -- de Step-Up abierta (sin excepción por rol).
    IF NOT EXISTS (
        SELECT 1 FROM kyc.sesiones s
         WHERE s.id = NEW.sesion_id
           AND s.cliente_id = NEW.cliente_id
           AND s.revocada_en IS NULL
           AND s.expira_en > now()
           AND s.step_up_valido_hasta > now()) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: vincular una cuenta pide verificar de nuevo tu identidad en esta sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.estado IS DISTINCT FROM 'PENDIENTE_ENVIO' OR NEW.intentos_envio IS DISTINCT FROM 0
       OR num_nonnulls(NEW.id_proveedor, NEW.fecha_operacion, NEW.ultimo_error, NEW.causa_devolucion,
                       NEW.titular_devuelto, NEW.motivo_falla, NEW.enviada_en, NEW.liquidada_en, NEW.verificada_en,
                       NEW.finalizada_en) > 0 THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INCOHERENTE: una verificación nace PENDIENTE_ENVIO, sin intentos ni resultado';
    END IF;
    IF NOT kyc.puede_operar(NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_KYC: el cliente % no puede operar y no vincula cuentas', NEW.cliente_id;
    END IF;
    -- Externa: ni de un cliente de Synthetic Capital ni una cuenta operativa.
    IF EXISTS (SELECT 1 FROM ifpe.clabes_asignadas a WHERE a.clabe = NEW.clabe)
       OR EXISTS (SELECT 1 FROM ifpe.cuentas c WHERE c.clabe = NEW.clabe)
       OR NEW.clabe = NEW.ordenante_clabe
       OR EXISTS (SELECT 1 FROM ifpe.verificaciones_clabe x WHERE x.ordenante_clabe = NEW.clabe) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_PROPIA: la CLABE % es de Synthetic Capital, no una cuenta externa', NEW.clabe;
    END IF;
    -- El centavo sale de la cuenta operativa de la institución: nunca de la
    -- cuenta de un cliente (su saldo y la reserva no cambian).
    IF EXISTS (SELECT 1 FROM ifpe.clabes_asignadas a WHERE a.clabe = NEW.ordenante_clabe)
       OR EXISTS (SELECT 1 FROM ifpe.cuentas c WHERE c.clabe = NEW.ordenante_clabe) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INCOHERENTE: el centavo sale de la cuenta operativa, no de la cuenta de un cliente';
    END IF;
    IF NEW.proveedor = 'simulada'
       AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_SIMULADA: el proveedor SPEI simulado solo verifica cuentas con MODO_DEMO';
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.spei_outbound o WHERE o.clave_rastreo = NEW.clave_rastreo) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INCOHERENTE: la clave de rastreo % ya es de una orden SPEI', NEW.clave_rastreo;
    END IF;
    -- El beneficiario del centavo es el cliente: su nombre del expediente (o
    -- su inicio, si SPEI lo corta a 40 caracteres).
    SELECT concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) INTO v_nombre
      FROM kyc.clientes c WHERE c.id = NEW.cliente_id;
    IF NOT ifpe.titular_coincide(NEW.beneficiario_nombre, v_nombre) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_INCOHERENTE: el beneficiario del centavo es el cliente, con su nombre del expediente';
    END IF;

    -- Las de un cliente, de una en una: su cuenta IFPE ordena los máximos (el
    -- mismo candado que retiros y bajas).
    SELECT c.id INTO v_cuenta FROM ifpe.cuentas c
     WHERE c.cliente_id = NEW.cliente_id AND c.moneda = 'MXN' FOR NO KEY UPDATE;
    IF v_cuenta IS NULL THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_KYC: el cliente % no tiene cuenta en la bóveda IFPE', NEW.cliente_id;
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.cuentas_vinculadas cv
                WHERE cv.clabe = NEW.clabe AND cv.estado = 'ACTIVA' AND cv.cliente_id = NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_DUPLICADA: la CLABE % ya es una cuenta vinculada activa del cliente', NEW.clabe;
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.cuentas_vinculadas cv
                WHERE cv.clabe = NEW.clabe AND cv.estado = 'ACTIVA' AND cv.cliente_id <> NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_OTRO_CLIENTE: la CLABE % está vinculada a otro cliente', NEW.clabe;
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.verificaciones_clabe x
                WHERE x.cliente_id = NEW.cliente_id AND x.clabe = NEW.clabe
                  AND x.estado IN ('PENDIENTE_ENVIO', 'ENVIADA')) THEN
        RAISE EXCEPTION 'SC_VERIFICACION_CLABE_EN_CURSO: la CLABE % ya está en verificación', NEW.clabe;
    END IF;
    IF (SELECT count(*) FROM ifpe.cuentas_vinculadas cv WHERE cv.cliente_id = NEW.cliente_id AND cv.estado = 'ACTIVA')
       + (SELECT count(*) FROM ifpe.verificaciones_clabe x
           WHERE x.cliente_id = NEW.cliente_id AND x.estado IN ('PENDIENTE_ENVIO', 'ENVIADA'))
       >= ifpe.maximo_cuentas_vinculadas() THEN
        RAISE EXCEPTION 'SC_CUENTAS_VINCULADAS_LIMITE: a lo más % cuentas vinculadas activas (o en verificación) por cliente',
            ifpe.maximo_cuentas_vinculadas();
    END IF;
    IF (SELECT count(*) FROM ifpe.verificaciones_clabe x
         WHERE x.cliente_id = NEW.cliente_id AND x.creado_en > now() - interval '24 hours')
       >= ifpe.maximo_verificaciones_clabe() THEN
        RAISE EXCEPTION 'SC_VERIFICACIONES_CLABE_LIMITE: a lo más % verificaciones de CLABE por cliente en 24 horas',
            ifpe.maximo_verificaciones_clabe();
    END IF;

    NEW.creado_en := now();
    NEW.actualizado_en := now();
    NEW.proximo_intento_en := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_verificaciones_clabe_a_validar BEFORE INSERT ON ifpe.verificaciones_clabe
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_verificacion_clabe();

-- Los cambios: por la máquina de estados; la orden del centavo y quién la
-- pidió no cambian, ni para el dueño del esquema; terminada, no cambia más.
-- Lee el expediente y los parámetros: SECURITY DEFINER.
CREATE FUNCTION ifpe.fn_transicion_verificacion_clabe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_nombre TEXT;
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
    IF NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR') THEN
        -- El CEP prueba la liquidación.
        IF NEW.liquidada_en IS NULL THEN
            NEW.liquidada_en := now();
        END IF;
        SELECT concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) INTO v_nombre
          FROM kyc.clientes c WHERE c.id = NEW.cliente_id;
        IF NEW.titular_devuelto IS NULL
           OR (NEW.estado = 'VERIFICADA') IS DISTINCT FROM ifpe.titular_coincide(NEW.titular_devuelto, v_nombre) THEN
            RAISE EXCEPTION 'SC_VERIFICACION_CLABE_TITULAR: VERIFICADA exige que el titular que informa el banco sea el cliente, y RECHAZADA_TITULAR que no lo sea (%)',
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
CREATE TRIGGER trg_verificaciones_clabe_a_transicion BEFORE UPDATE ON ifpe.verificaciones_clabe
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_transicion_verificacion_clabe();

-- Nada se borra.
CREATE TRIGGER trg_verificaciones_clabe_no_borrar BEFORE DELETE ON ifpe.verificaciones_clabe
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_verificaciones_clabe_no_truncate BEFORE TRUNCATE ON ifpe.verificaciones_clabe
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- VERIFICADA: la cuenta queda vinculada en la misma transacción, a nombre del
-- cliente (el titular de sus retiros, en mayúsculas como la de demostración).
-- SECURITY DEFINER: quien registra lo que informa el proveedor no inserta
-- cuentas vinculadas; la alta de 0016 (aquí ampliada) revisa todo otra vez.
CREATE FUNCTION ifpe.fn_vincular_verificada() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen, verificacion_id)
    SELECT c.id, NEW.clabe, NEW.banco, upper(concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno)),
           'VERIFICACION', NEW.id
      FROM kyc.clientes c
     WHERE c.id = NEW.cliente_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_verificaciones_clabe_b_vincular AFTER UPDATE OF estado ON ifpe.verificaciones_clabe
    FOR EACH ROW WHEN (OLD.estado IS DISTINCT FROM 'VERIFICADA' AND NEW.estado = 'VERIFICADA')
    EXECUTE FUNCTION ifpe.fn_vincular_verificada();

-- -----------------------------------------------------------------------------
-- 3. Cuentas vinculadas: activación, baja con Step-Up y cuentas DEMO
-- -----------------------------------------------------------------------------
ALTER TABLE ifpe.cuentas_vinculadas
    -- La verificación que la respalda (origen VERIFICACION).
    ADD COLUMN verificacion_id  UUID UNIQUE REFERENCES ifpe.verificaciones_clabe (id) ON DELETE RESTRICT,
    -- Quién la dio de baja: la sesión del cliente (con su ventana de Step-Up),
    -- su IP y su dispositivo. Sin ellos, una baja de la institución.
    ADD COLUMN baja_sesion_id   UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ADD COLUMN baja_ip          INET,
    ADD COLUMN baja_dispositivo TEXT CHECK (length(baja_dispositivo) BETWEEN 1 AND 80),
    ADD CONSTRAINT ck_cuentas_vinculadas_baja_quien CHECK (
        estado = 'BAJA' OR (baja_sesion_id IS NULL AND baja_ip IS NULL AND baja_dispositivo IS NULL));

COMMENT ON COLUMN ifpe.cuentas_vinculadas.origen IS
    'DEMO: con MODO_DEMO, una CLABE de demostración a nombre del cliente. VERIFICACION: centavo SPEI y CEP con el titular del cliente (0034).';

-- Alta (la de 0016, ampliada): el cliente opera, el titular es el cliente, la
-- CLABE es externa y no está activa para otro cliente, a lo más 3 activas por
-- cliente, y el origen se prueba: VERIFICACION con su verificación VERIFICADA
-- (mismo cliente, misma CLABE, titular del banco = el cliente); DEMO sin
-- verificación y solo con MODO_DEMO.
CREATE OR REPLACE FUNCTION ifpe.fn_validar_cuenta_vinculada() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_nombre  TEXT;
    v_cliente TEXT;
    v_cuenta  UUID;
    v         ifpe.verificaciones_clabe;
BEGIN
    IF NEW.estado <> 'ACTIVA' OR NEW.baja_en IS NOT NULL
       OR num_nonnulls(NEW.baja_sesion_id, NEW.baja_ip, NEW.baja_dispositivo) > 0 THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA: una cuenta se vincula activa';
    END IF;
    IF NOT kyc.puede_operar(NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_KYC: el cliente % no puede operar y no vincula cuentas', NEW.cliente_id;
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.clabes_asignadas a WHERE a.clabe = NEW.clabe)
       OR EXISTS (SELECT 1 FROM ifpe.cuentas c WHERE c.clabe = NEW.clabe)
       OR EXISTS (SELECT 1 FROM ifpe.verificaciones_clabe x WHERE x.ordenante_clabe = NEW.clabe) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_PROPIA: la CLABE % es de Synthetic Capital, no una cuenta externa', NEW.clabe;
    END IF;
    SELECT concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno) INTO v_nombre
      FROM kyc.clientes c WHERE c.id = NEW.cliente_id;
    v_cliente := ifpe.nombre_comparable(v_nombre);
    IF coalesce(v_cliente, '') = '' OR ifpe.nombre_comparable(NEW.titular) IS DISTINCT FROM v_cliente THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_TITULAR: el titular de la cuenta no es el cliente %', NEW.cliente_id;
    END IF;
    IF NEW.origen = 'DEMO' THEN
        IF NEW.verificacion_id IS NOT NULL THEN
            RAISE EXCEPTION 'SC_CUENTA_VINCULADA_ORIGEN: una cuenta de demostración no lleva verificación';
        END IF;
        IF NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE) THEN
            RAISE EXCEPTION 'SC_CUENTA_VINCULADA_ORIGEN: una cuenta de demostración solo se vincula con MODO_DEMO; fuera de él, toda cuenta nace de una verificación con el banco';
        END IF;
    ELSIF NEW.origen = 'VERIFICACION' THEN
        -- (Un origen fuera del catálogo lo rechaza su CHECK, después de este disparador.)
        SELECT * INTO v FROM ifpe.verificaciones_clabe x WHERE x.id = NEW.verificacion_id;
        IF v.id IS NULL OR v.estado IS DISTINCT FROM 'VERIFICADA' OR v.cliente_id <> NEW.cliente_id
           OR v.clabe <> NEW.clabe OR NOT ifpe.titular_coincide(v.titular_devuelto, v_nombre) THEN
            RAISE EXCEPTION 'SC_CUENTA_VINCULADA_VERIFICACION: una cuenta se vincula con una verificación VERIFICADA del mismo cliente y la misma CLABE, cuyo titular según el banco es el cliente';
        END IF;
    END IF;
    -- Las de un cliente, de una en una (su cuenta IFPE, como al pedir una verificación).
    SELECT c.id INTO v_cuenta FROM ifpe.cuentas c
     WHERE c.cliente_id = NEW.cliente_id AND c.moneda = 'MXN' FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM ifpe.cuentas_vinculadas cv
                WHERE cv.clabe = NEW.clabe AND cv.estado = 'ACTIVA' AND cv.cliente_id <> NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_OTRO_CLIENTE: la CLABE % está vinculada a otro cliente', NEW.clabe;
    END IF;
    IF (SELECT count(*) FROM ifpe.cuentas_vinculadas cv WHERE cv.cliente_id = NEW.cliente_id AND cv.estado = 'ACTIVA')
       >= ifpe.maximo_cuentas_vinculadas() THEN
        RAISE EXCEPTION 'SC_CUENTAS_VINCULADAS_LIMITE: a lo más % cuentas vinculadas activas por cliente',
            ifpe.maximo_cuentas_vinculadas();
    END IF;
    NEW.creado_en := now();
    RETURN NEW;
END
$$;

-- Sin borrado ni cambios: solo la baja (ACTIVA -> BAJA), que fija su fecha y,
-- si la pide el cliente, quién la pidió.
CREATE OR REPLACE FUNCTION ifpe.fn_proteger_cuenta_vinculada() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_INMUTABLE: una cuenta vinculada no se borra (se da de baja)';
    END IF;
    IF (NEW.id, NEW.cliente_id, NEW.clabe, NEW.banco, NEW.titular, NEW.origen, NEW.creado_en, NEW.verificacion_id)
       IS DISTINCT FROM
       (OLD.id, OLD.cliente_id, OLD.clabe, OLD.banco, OLD.titular, OLD.origen, OLD.creado_en, OLD.verificacion_id) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_INMUTABLE: los datos de la cuenta vinculada % no cambian', OLD.id;
    END IF;
    IF OLD.estado = 'ACTIVA' AND NEW.estado = 'BAJA' THEN
        NEW.baja_en := now();
    ELSIF (NEW.estado, NEW.baja_en, NEW.baja_sesion_id, NEW.baja_ip, NEW.baja_dispositivo)
          IS DISTINCT FROM (OLD.estado, OLD.baja_en, OLD.baja_sesion_id, OLD.baja_ip, OLD.baja_dispositivo) THEN
        RAISE EXCEPTION 'SC_CUENTA_VINCULADA_INMUTABLE: la cuenta vinculada % solo pasa de ACTIVA a BAJA (una baja es definitiva)',
            OLD.id;
    END IF;
    RETURN NEW;
END
$$;

-- La baja que pide el cliente: desde su sesión viva con la ventana de Step-Up
-- abierta. Corre antes de `trg_cuentas_vinculadas_proteger` (orden
-- alfabético): primero quién escribe, después qué escribe.
CREATE FUNCTION ifpe.fn_exigir_step_up_baja() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.baja_sesion_id IS NOT NULL AND NEW.baja_sesion_id IS DISTINCT FROM OLD.baja_sesion_id
       AND NOT EXISTS (
        SELECT 1 FROM kyc.sesiones s
         WHERE s.id = NEW.baja_sesion_id
           AND s.cliente_id = NEW.cliente_id
           AND s.revocada_en IS NULL
           AND s.expira_en > now()
           AND s.step_up_valido_hasta > now()) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: retirar una cuenta vinculada pide verificar de nuevo tu identidad en esta sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_cuentas_vinculadas_exigir_step_up BEFORE UPDATE ON ifpe.cuentas_vinculadas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_exigir_step_up_baja();

-- La orden de un retiro (la de 0016, ampliada): una cuenta DEMO solo recibe
-- con MODO_DEMO.
CREATE OR REPLACE FUNCTION ifpe.fn_validar_orden_vinculada() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v            ifpe.cuentas_vinculadas;
    titular      TEXT;
    beneficiario TEXT;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.cuenta_vinculada_id IS DISTINCT FROM OLD.cuenta_vinculada_id THEN
            RAISE EXCEPTION 'SC_SPEI_INMUTABLE: la cuenta vinculada de la orden % no cambia', OLD.clave_rastreo;
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.cuenta_vinculada_id IS NULL THEN
        RETURN NEW;
    END IF;
    -- FOR SHARE: una baja concurrente espera a que esta orden termine, o esta
    -- orden ve la baja confirmada y se rechaza.
    SELECT * INTO v FROM ifpe.cuentas_vinculadas WHERE id = NEW.cuenta_vinculada_id FOR SHARE;
    IF v.id IS NULL OR v.cliente_id <> NEW.cliente_id OR v.estado <> 'ACTIVA' OR v.clabe <> NEW.beneficiario_clabe THEN
        RAISE EXCEPTION 'SC_SPEI_CUENTA_VINCULADA: la orden % no va a una cuenta vinculada activa de su cliente',
            NEW.clave_rastreo;
    END IF;
    IF v.origen = 'DEMO' AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE) THEN
        RAISE EXCEPTION 'SC_SPEI_CUENTA_VINCULADA: la orden % va a una cuenta de demostración, que solo recibe con MODO_DEMO',
            NEW.clave_rastreo;
    END IF;
    titular := ifpe.nombre_comparable(v.titular);
    beneficiario := ifpe.nombre_comparable(NEW.beneficiario_nombre);
    -- SPEI admite 40 caracteres en el nombre: uno más largo llega cortado (39
    -- o 40 caracteres sin el espacio final) y entonces es el inicio del titular.
    IF NOT (beneficiario = titular
            OR (char_length(NEW.beneficiario_nombre) >= 39 AND beneficiario <> ''
                AND starts_with(titular, beneficiario))) THEN
        RAISE EXCEPTION 'SC_SPEI_CUENTA_VINCULADA: el beneficiario de la orden % no es el titular de su cuenta vinculada',
            NEW.clave_rastreo;
    END IF;
    RETURN NEW;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. Bitácora de seguridad: cada verificación, su resultado y cada baja
-- -----------------------------------------------------------------------------
-- La bitácora es inmutable (filas); cambiar su catálogo es DDL y no la toca.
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
    'CUENTA_VINCULADA_RETIRADA'));

-- Corre con el rol de quien pide la verificación (sc_ifpe) o registra lo que
-- informa el proveedor (sc_spei), o el DBA, que queda en `registrado_por`; si
-- el cambio no llega al COMMIT, su evento tampoco. Los pasos de la
-- institución van sin sesión, IP ni dispositivo.
CREATE FUNCTION ifpe.fn_auditar_verificacion_clabe() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
        VALUES (NEW.cliente_id, 'CLABE_VERIFICACION_INICIADA', NEW.ip, NEW.sesion_id, NEW.dispositivo,
                right(NEW.clabe::text, 4));
    ELSIF NEW.estado = 'VERIFICADA' THEN
        INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
        VALUES (NEW.cliente_id, 'CUENTA_VINCULADA', right(NEW.clabe::text, 4));
    ELSE
        INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, detalle)
        VALUES (NEW.cliente_id, 'CLABE_VERIFICACION_RECHAZADA', right(NEW.clabe::text, 4));
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_verificaciones_clabe_c_auditar_alta AFTER INSERT ON ifpe.verificaciones_clabe
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_auditar_verificacion_clabe();
CREATE TRIGGER trg_verificaciones_clabe_c_auditar_final AFTER UPDATE OF estado ON ifpe.verificaciones_clabe
    FOR EACH ROW
    WHEN (OLD.estado IS DISTINCT FROM NEW.estado AND NEW.estado IN ('VERIFICADA', 'RECHAZADA_TITULAR', 'FALLIDA'))
    EXECUTE FUNCTION ifpe.fn_auditar_verificacion_clabe();
REVOKE ALL ON FUNCTION ifpe.fn_auditar_verificacion_clabe() FROM PUBLIC;

-- La baja: con quién la pidió (el cliente desde su sesión) o sin nadie (la institución).
CREATE FUNCTION ifpe.fn_auditar_baja_vinculada() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
    VALUES (NEW.cliente_id, 'CUENTA_VINCULADA_RETIRADA', NEW.baja_ip, NEW.baja_sesion_id, NEW.baja_dispositivo,
            right(NEW.clabe::text, 4));
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_cuentas_vinculadas_auditar_baja AFTER UPDATE OF estado ON ifpe.cuentas_vinculadas
    FOR EACH ROW WHEN (OLD.estado = 'ACTIVA' AND NEW.estado = 'BAJA')
    EXECUTE FUNCTION ifpe.fn_auditar_baja_vinculada();
REVOKE ALL ON FUNCTION ifpe.fn_auditar_baja_vinculada() FROM PUBLIC;

-- sc_ifpe escribe en la bitácora estos eventos y ningún otro: el de una
-- aclaración ABIERTA (0025), el de una verificación que pide en esta
-- transacción y el de una baja que hace en esta transacción, cada uno con su
-- misma sesión, IP y dispositivo. Reemplaza la política de 0025.
DROP POLICY solo_aclaraciones_abiertas ON kyc.eventos_autenticacion;
CREATE POLICY solo_eventos_ifpe ON kyc.eventos_autenticacion AS RESTRICTIVE FOR INSERT TO sc_ifpe
    WITH CHECK (
        (evento = 'ACLARACION_SPEI_ABIERTA' AND EXISTS (
            SELECT 1 FROM ifpe.aclaraciones_spei a
             WHERE a.cliente_id = eventos_autenticacion.cliente_id
               AND a.numero::text = eventos_autenticacion.detalle
               AND a.estado = 'ABIERTA'
               AND a.sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND a.ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND a.dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo))
        OR (evento = 'CLABE_VERIFICACION_INICIADA' AND EXISTS (
            SELECT 1 FROM ifpe.verificaciones_clabe v
             WHERE v.cliente_id = eventos_autenticacion.cliente_id
               AND right(v.clabe::text, 4) = eventos_autenticacion.detalle
               AND v.estado = 'PENDIENTE_ENVIO'
               AND v.creado_en = now()
               AND v.sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND v.ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND v.dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo))
        OR (evento = 'CUENTA_VINCULADA_RETIRADA' AND EXISTS (
            SELECT 1 FROM ifpe.cuentas_vinculadas cv
             WHERE cv.cliente_id = eventos_autenticacion.cliente_id
               AND right(cv.clabe::text, 4) = eventos_autenticacion.detalle
               AND cv.estado = 'BAJA'
               AND cv.baja_en = now()
               AND cv.baja_sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND cv.baja_ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND cv.baja_dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo)));

-- sc_spei escribe los pasos de la institución y ningún otro evento, sin
-- sesión, IP ni dispositivo: el del estado vigente de una aclaración (0025) y
-- el resultado de una verificación que termina en esta transacción.
-- Reemplaza la política de 0025.
DROP POLICY solo_pasos_de_aclaracion ON kyc.eventos_autenticacion;
CREATE POLICY solo_eventos_spei ON kyc.eventos_autenticacion AS RESTRICTIVE FOR INSERT TO sc_spei
    WITH CHECK (sesion_id IS NULL AND ip IS NULL AND dispositivo IS NULL AND (
        (evento IN ('ACLARACION_SPEI_EN_REVISION', 'ACLARACION_SPEI_RESUELTA', 'ACLARACION_SPEI_RECHAZADA')
         AND EXISTS (
            SELECT 1 FROM ifpe.aclaraciones_spei a
             WHERE a.cliente_id = eventos_autenticacion.cliente_id
               AND a.numero::text = eventos_autenticacion.detalle
               AND 'ACLARACION_SPEI_' || a.estado = eventos_autenticacion.evento))
        OR (evento = 'CUENTA_VINCULADA' AND EXISTS (
            SELECT 1 FROM ifpe.verificaciones_clabe v
             WHERE v.cliente_id = eventos_autenticacion.cliente_id
               AND right(v.clabe::text, 4) = eventos_autenticacion.detalle
               AND v.estado = 'VERIFICADA'
               AND v.verificada_en = now()))
        OR (evento = 'CLABE_VERIFICACION_RECHAZADA' AND EXISTS (
            SELECT 1 FROM ifpe.verificaciones_clabe v
             WHERE v.cliente_id = eventos_autenticacion.cliente_id
               AND right(v.clabe::text, 4) = eventos_autenticacion.detalle
               AND v.estado IN ('RECHAZADA_TITULAR', 'FALLIDA')
               AND v.finalizada_en = now()))));

-- -----------------------------------------------------------------------------
-- 5. La bóveda avisa
-- -----------------------------------------------------------------------------
-- Sube la versión de la bóveda del cliente: el WebSocket empuja una foto nueva
-- y la pantalla vuelve a leer sus cuentas vinculadas. SECURITY DEFINER: quien
-- pide, confirma o da de baja no actualiza cuentas.
CREATE FUNCTION ifpe.fn_avisar_boveda_vinculacion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    UPDATE ifpe.cuentas SET version_ordenes = version_ordenes + 1 WHERE cliente_id = NEW.cliente_id AND moneda = 'MXN';
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_verificaciones_clabe_d_avisar_alta AFTER INSERT ON ifpe.verificaciones_clabe
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_avisar_boveda_vinculacion();
CREATE TRIGGER trg_verificaciones_clabe_d_avisar AFTER UPDATE OF estado ON ifpe.verificaciones_clabe
    FOR EACH ROW WHEN (OLD.estado IS DISTINCT FROM NEW.estado)
    EXECUTE FUNCTION ifpe.fn_avisar_boveda_vinculacion();
CREATE TRIGGER trg_cuentas_vinculadas_avisar AFTER UPDATE OF estado ON ifpe.cuentas_vinculadas
    FOR EACH ROW WHEN (OLD.estado = 'ACTIVA' AND NEW.estado = 'BAJA')
    EXECUTE FUNCTION ifpe.fn_avisar_boveda_vinculacion();

-- -----------------------------------------------------------------------------
-- 6. Privilegios y RLS
-- -----------------------------------------------------------------------------
REVOKE ALL ON ifpe.verificaciones_clabe FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_validar_verificacion_clabe() FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_transicion_verificacion_clabe() FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_vincular_verificada() FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_exigir_step_up_baja() FROM PUBLIC;
REVOKE ALL ON FUNCTION ifpe.fn_avisar_boveda_vinculacion() FROM PUBLIC;

-- sc_ifpe pide: la CLABE, la orden del centavo y quién la pide; el estado, los
-- resultados y las fechas los ponen la base de datos y el despachador.
GRANT SELECT ON ifpe.verificaciones_clabe TO sc_ifpe;
GRANT INSERT (id, cliente_id, clabe, banco, clave_rastreo, fecha_solicitud, ordenante_nombre, ordenante_clabe,
              ordenante_rfc_curp, beneficiario_nombre, concepto, referencia_numerica, proveedor, sesion_id, ip,
              dispositivo) ON ifpe.verificaciones_clabe TO sc_ifpe;
-- sc_spei (despachador y webhooks firmados) registra lo que informa el proveedor.
GRANT SELECT ON ifpe.verificaciones_clabe TO sc_spei;
GRANT UPDATE (estado, id_proveedor, fecha_operacion, intentos_envio, proximo_intento_en, ultimo_error,
              causa_devolucion, liquidada_en, titular_devuelto, motivo_falla) ON ifpe.verificaciones_clabe TO sc_spei;
-- El auditor lee todo; el cliente, de lo suyo, el estado y las fechas: nunca
-- el nombre que informó el banco, el motivo interno ni la orden del centavo.
GRANT SELECT ON ifpe.verificaciones_clabe TO sc_auditor;
GRANT SELECT (id, cliente_id, clabe, banco, estado, creado_en, actualizado_en, enviada_en, verificada_en,
              finalizada_en) ON ifpe.verificaciones_clabe TO sc_cliente;

ALTER TABLE ifpe.verificaciones_clabe ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON ifpe.verificaciones_clabe USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON ifpe.verificaciones_clabe AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());

-- sc_ifpe da de baja solo desde la sesión del cliente (el trigger exige su
-- ventana de Step-Up); una baja sin sesión es de la institución (el DBA).
GRANT UPDATE (estado, baja_sesion_id, baja_ip, baja_dispositivo) ON ifpe.cuentas_vinculadas TO sc_ifpe;
CREATE POLICY baja_desde_sesion ON ifpe.cuentas_vinculadas AS RESTRICTIVE FOR UPDATE TO sc_ifpe
    USING (true) WITH CHECK (baja_sesion_id IS NOT NULL);
