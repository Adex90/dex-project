-- =============================================================================
-- 0037 · Papeles efectivos en la tesorería de una persona moral, beneficiarios
--        controladores, oráculo de precios del oro y del dólar, y contratos
--        legales con su versión y su aceptación
-- =============================================================================
--
--  1. Rol `sc_oraculo`: el único que publica precios de mercado. Solo inserta
--     observaciones en `ifpe.observaciones_oraculo` (XAU/USD, USD/MXN y
--     XAU/MXN, con la hora en que se observaron); la base de datos las valida
--     (frescas, no del futuro, más nuevas que la anterior, las tres
--     cotizaciones cuadradas al 0.5 % y sin un salto de más del 10 % frente a
--     una observación todavía vigente), deriva el precio por gramo
--     (XAU/MXN ÷ 31.1034768, al cuarto decimal) y el tipo de cambio, y los
--     aplica a `ifpe.precios_oro` y `ifpe.tasas_cambio` con fuente ORACULO. El
--     oráculo no cambia el diferencial, la vigencia de una cotización ni el
--     interruptor de operación (son del dueño del esquema). Las observaciones
--     son la historia de precios: inmutables.
--  2. Actuar por una persona moral: la persona física con un papel ACTIVO en
--     la tesorería de una empresa opera la bóveda de la empresa desde su propia
--     sesión. El backend fija en la transacción `sc.cliente_actual` (la
--     empresa) y `sc.actor_empresa` (la persona); `kyc.actor_empresa()` lo lee.
--     Con la persona fijada, la base de datos exige su papel en cada escritura:
--     - cada movimiento de los ledgers de pesos, dólares y oro de la empresa:
--       ADMIN_TESORERIA u OPERADOR_PAGOS. Lo que sale de la empresa (un cargo,
--       valuado en pesos al precio o tipo de cambio de referencia) cuenta en
--       los límites de un OPERADOR_PAGOS: por operación y por día (hora de la
--       Ciudad de México; una operación es una transacción de la base de
--       datos y cuenta su cargo mayor). Un OPERADOR_PAGOS sin límites no
--       mueve dinero (los papeles anteriores a 0037 se otorgan de nuevo);
--     - los papeles de la tesorería, los beneficiarios controladores y la
--       aceptación de un contrato a nombre de la empresa: ADMIN_TESORERIA;
--     - AUDITOR_EXTERNO no escribe nada (el backend, además, le abre
--       transacciones de solo lectura).
--     Cada escritura así queda en `kyc.operaciones_empresa` (inmutable): quién,
--     con qué papel, qué, por cuánto y en qué transacción.
--  3. Límites de un OPERADOR_PAGOS (`kyc.usuarios_empresa`): por operación y
--     por día, en pesos, fijados al otorgar el papel; no cambian (se revoca y
--     se otorga otro).
--  4. Beneficiarios controladores (`kyc.beneficiarios_controladores`, y sus
--     bajas en `kyc.bajas_beneficiarios_controladores`): nombre completo,
--     CURP (obligatoria para nacionalidad mexicana), RFC, nacionalidad,
--     participación directa o indirecta (NUMERIC(5,2)), mecanismo de control y
--     documento de identidad. Solo se agregan filas: una baja es otra fila. Los
--     registra la empresa desde su sesión, o su ADMIN_TESORERIA desde la suya,
--     con la ventana de verificación reforzada abierta. La participación
--     vigente nunca suma más de 100.00; una empresa no queda VERIFICADA sin al
--     menos un beneficiario controlador, y una verificada no se queda sin
--     ninguno.
--  5. Contratos legales (`kyc.contratos_legales`): el texto completo de cada
--     versión de IFPE_CUENTA, FIDEICOMISO_ORO, BROKER_MERCADO, SOFOM_MUTUO y
--     AVISO_PRIVACIDAD, con su SHA-256 (lo calcula la base de datos sobre el
--     texto en UTF-8) y su entrada en vigor; inmutables. Los publica el dueño
--     del esquema (los textos los entrega el área legal); los de
--     demostración (`es_demostracion`) solo se aceptan con MODO_DEMO.
--     `kyc.aceptaciones_contratos` (inmutable) guarda cada aceptación: el
--     cliente, quién aceptó, la versión, el SHA-256 del texto que aceptó (debe
--     ser el de esa versión), la IP, el navegador y la sesión con su ventana
--     de verificación reforzada abierta.
--
-- Rollback: las tablas y funciones nuevas no tienen dependientes fuera de esta
-- migración; las columnas de límites admiten NULL. Las observaciones del
-- oráculo, las operaciones delegadas, los beneficiarios y las aceptaciones son
-- registros inmutables. Ver DEPLOYMENT.md.

-- -----------------------------------------------------------------------------
-- 1. Rol del oráculo
-- -----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sc_oraculo') THEN
        CREATE ROLE sc_oraculo NOLOGIN;
    END IF;
    EXECUTE format('GRANT sc_oraculo TO %I', current_user);
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Observaciones del oráculo de precios
-- -----------------------------------------------------------------------------
CREATE TABLE ifpe.observaciones_oraculo (
    id           BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- La etiqueta de origen que da el relevo de precios (para la bitácora).
    fuente       TEXT          NOT NULL CHECK (char_length(fuente) BETWEEN 1 AND 100 AND fuente !~ '[[:cntrl:]]'),
    -- Dólares por onza troy de oro fino, pesos por dólar y pesos por onza troy.
    xau_usd      NUMERIC(18,8) NOT NULL CHECK (xau_usd > 0),
    usd_mxn      NUMERIC(18,8) NOT NULL CHECK (usd_mxn > 0),
    xau_mxn      NUMERIC(18,8) NOT NULL CHECK (xau_mxn > 0),
    observado_en TIMESTAMPTZ   NOT NULL,
    -- Lo deriva la base de datos (el oráculo no lo escribe).
    precio_gramo NUMERIC(18,8) NOT NULL CHECK (precio_gramo > 0),
    tasa_media   NUMERIC(18,8) NOT NULL CHECK (tasa_media > 0),
    recibido_en  TIMESTAMPTZ   NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ix_observaciones_oraculo_observado ON ifpe.observaciones_oraculo (observado_en DESC);

-- Gramos de oro fino en una onza troy.
CREATE FUNCTION ifpe.gramos_por_onza_troy() RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$ SELECT 31.1034768::numeric $$;

-- Antes de aceptarla: fresca, no del futuro, más nueva que la anterior,
-- cuadrada y sin un salto frente a un precio todavía vigente. Los renglones de
-- precio se bloquean primero: dos réplicas del backend que publican la misma
-- observación se ordenan y la segunda es SC_ORACULO_REPETIDO.
CREATE FUNCTION ifpe.fn_validar_observacion_oraculo()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    p        ifpe.precios_oro%ROWTYPE;
    t        ifpe.tasas_cambio%ROWTYPE;
    v_ultima TIMESTAMPTZ;
    v_maxima INTEGER;
BEGIN
    SELECT * INTO p FROM ifpe.precios_oro WHERE metal = 'XAU' FOR UPDATE;
    SELECT * INTO t FROM ifpe.tasas_cambio WHERE moneda = 'USD' FOR UPDATE;
    IF p.metal IS NULL OR t.moneda IS NULL THEN
        RAISE EXCEPTION 'SC_ORACULO_INVALIDO: faltan el precio del oro o el tipo de cambio de referencia'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.recibido_en := clock_timestamp();
    IF NEW.observado_en > NEW.recibido_en + interval '5 seconds' THEN
        RAISE EXCEPTION 'SC_ORACULO_INVALIDO: la observación es del futuro (% frente a %)', NEW.observado_en, NEW.recibido_en
            USING ERRCODE = 'check_violation';
    END IF;
    v_maxima := least(p.antiguedad_maxima_seg, t.antiguedad_maxima_seg);
    IF NEW.observado_en < NEW.recibido_en - make_interval(secs => v_maxima) THEN
        RAISE EXCEPTION 'SC_ORACULO_VENCIDO: la observación de % tiene más de % segundos', NEW.observado_en, v_maxima
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT max(observado_en) INTO v_ultima FROM ifpe.observaciones_oraculo;
    IF NEW.observado_en <= v_ultima THEN
        RAISE EXCEPTION 'SC_ORACULO_REPETIDO: ya se aplicó una observación de % o posterior', v_ultima
            USING ERRCODE = 'check_violation';
    END IF;
    -- XAU/MXN ≈ XAU/USD × USD/MXN, al 0.5 %.
    IF abs(NEW.xau_mxn - NEW.xau_usd * NEW.usd_mxn) > NEW.xau_mxn * 0.005 THEN
        RAISE EXCEPTION 'SC_ORACULO_INCOHERENTE: XAU/MXN % no cuadra con XAU/USD % × USD/MXN %',
            NEW.xau_mxn, NEW.xau_usd, NEW.usd_mxn USING ERRCODE = 'check_violation';
    END IF;
    NEW.precio_gramo := round(NEW.xau_mxn / ifpe.gramos_por_onza_troy(), 4);
    NEW.tasa_media   := round(NEW.usd_mxn, 4);
    -- Un salto de más del 10 % frente a un precio del oráculo todavía vigente
    -- se detiene: un error del relevo no se convierte en precio. Pasada la
    -- antigüedad máxima (el precio ya no cotiza), la siguiente observación
    -- fresca se acepta.
    IF p.fuente = 'ORACULO' AND p.precio_en >= NEW.recibido_en - make_interval(secs => v_maxima)
       AND abs(NEW.precio_gramo - p.precio_gramo) > p.precio_gramo * 0.10 THEN
        RAISE EXCEPTION 'SC_ORACULO_SALTO: el oro pasaría de % a % MXN por gramo', p.precio_gramo, NEW.precio_gramo
            USING ERRCODE = 'check_violation';
    END IF;
    IF t.fuente = 'ORACULO' AND t.tasa_en >= NEW.recibido_en - make_interval(secs => v_maxima)
       AND abs(NEW.tasa_media - t.tasa_media) > t.tasa_media * 0.10 THEN
        RAISE EXCEPTION 'SC_ORACULO_SALTO: el dólar pasaría de % a % MXN', t.tasa_media, NEW.tasa_media
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_observaciones_oraculo_validar BEFORE INSERT ON ifpe.observaciones_oraculo
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_validar_observacion_oraculo();

-- Aceptada, es el precio y el tipo de cambio de referencia (fuente ORACULO,
-- con la hora de la observación: su antigüedad la mide quien cotiza).
CREATE FUNCTION ifpe.fn_aplicar_observacion_oraculo()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    UPDATE ifpe.precios_oro
       SET precio_gramo = NEW.precio_gramo, fuente = 'ORACULO', precio_en = NEW.observado_en
     WHERE metal = 'XAU';
    UPDATE ifpe.tasas_cambio
       SET tasa_media = NEW.tasa_media, fuente = 'ORACULO', tasa_en = NEW.observado_en
     WHERE moneda = 'USD';
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_observaciones_oraculo_aplicar AFTER INSERT ON ifpe.observaciones_oraculo
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_aplicar_observacion_oraculo();
CREATE TRIGGER trg_observaciones_oraculo_inmutable BEFORE UPDATE OR DELETE ON ifpe.observaciones_oraculo
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_observaciones_oraculo_no_truncate BEFORE TRUNCATE ON ifpe.observaciones_oraculo
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE ifpe.observaciones_oraculo IS
    'Observaciones del oráculo de precios (0037): XAU/USD, USD/MXN y XAU/MXN con su hora. La base de datos las valida, '
    'deriva el precio por gramo y el tipo de cambio y los aplica con fuente ORACULO. Historia de precios inmutable.';

-- -----------------------------------------------------------------------------
-- 3. Quién actúa por una persona moral, y su bitácora
-- -----------------------------------------------------------------------------
-- La persona que opera la bóveda de una empresa desde su propia sesión (el
-- backend la fija en `sc.actor_empresa`, como `sc.cliente_actual`); NULL fuera
-- de una sesión delegada.
CREATE FUNCTION kyc.actor_empresa() RETURNS UUID
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('sc.actor_empresa', true), '')::uuid $$;

-- Límites de un OPERADOR_PAGOS, en pesos; NULL para los demás papeles (y para
-- los OPERADOR_PAGOS otorgados antes de 0037, que no mueven dinero).
ALTER TABLE kyc.usuarios_empresa
    ADD COLUMN limite_operacion_mxn NUMERIC(18,2),
    ADD COLUMN limite_diario_mxn    NUMERIC(18,2),
    ADD CONSTRAINT ck_usuarios_empresa_limites CHECK (
        (limite_operacion_mxn IS NULL AND limite_diario_mxn IS NULL)
        OR (rol = 'OPERADOR_PAGOS' AND limite_operacion_mxn > 0 AND limite_diario_mxn >= limite_operacion_mxn
            AND limite_diario_mxn <= 999999999.99));

COMMENT ON COLUMN kyc.usuarios_empresa.limite_operacion_mxn IS
    'Solo OPERADOR_PAGOS (0037): lo más que saca de la empresa una operación, en pesos. NULL: no mueve dinero.';
COMMENT ON COLUMN kyc.usuarios_empresa.limite_diario_mxn IS
    'Solo OPERADOR_PAGOS (0037): lo más que saca de la empresa en un día de la Ciudad de México, en pesos.';

CREATE TABLE kyc.operaciones_empresa (
    id            BIGINT        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    empresa_id    UUID          NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    usuario_id    UUID          NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    papel_id      UUID          NOT NULL REFERENCES kyc.usuarios_empresa (id) ON DELETE RESTRICT,
    rol           TEXT          NOT NULL CHECK (rol IN ('ADMIN_TESORERIA', 'OPERADOR_PAGOS', 'AUDITOR_EXTERNO')),
    accion        TEXT          NOT NULL CHECK (accion ~ '^[A-Z_]{3,60}$'),
    referencia_id UUID,
    -- Lo que la escritura saca de la empresa, valuado en pesos; NULL si no saca nada.
    monto_mxn     NUMERIC(18,2) CHECK (monto_mxn >= 0),
    -- La transacción de la base de datos: los movimientos de una sola operación.
    txid          BIGINT        NOT NULL,
    creado_en     TIMESTAMPTZ   NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ix_operaciones_empresa_dia ON kyc.operaciones_empresa (empresa_id, usuario_id, creado_en);
CREATE INDEX ix_operaciones_empresa_tx ON kyc.operaciones_empresa (txid);
CREATE TRIGGER trg_operaciones_empresa_inmutable BEFORE UPDATE OR DELETE ON kyc.operaciones_empresa
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_operaciones_empresa_no_truncate BEFORE TRUNCATE ON kyc.operaciones_empresa
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE kyc.operaciones_empresa IS
    'Lo que hace una persona en la tesorería de una persona moral desde su propia sesión (0037): su papel, la acción, '
    'lo que saca de la empresa valuado en pesos y la transacción. La escriben los triggers; inmutable.';

-- Con una persona actuando por la empresa: exige que su papel ACTIVO sea uno de
-- `p_papeles`, que la persona pueda operar y, si la escritura saca `p_monto`
-- pesos de la empresa y es OPERADOR_PAGOS, sus límites. Lo deja en la
-- bitácora. Sin persona (la sesión de la propia empresa, el backend, el dueño
-- del esquema), no hace nada. Un cargo bloquea el papel de la persona hasta el
-- final de la transacción: sus operaciones se ordenan, y una revocación espera.
CREATE FUNCTION kyc.autorizar_por_papel(p_empresa UUID, p_papeles TEXT[], p_accion TEXT, p_referencia UUID,
                                        p_monto NUMERIC)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_actor  UUID := kyc.actor_empresa();
    u        kyc.usuarios_empresa%ROWTYPE;
    v_monto  NUMERIC(18,2) := round(p_monto, 2);
    v_tx     BIGINT := txid_current();
    v_previo NUMERIC;
    v_esta   NUMERIC;
BEGIN
    IF v_actor IS NULL THEN
        RETURN;
    END IF;
    IF p_monto IS NULL THEN
        SELECT * INTO u FROM kyc.usuarios_empresa
         WHERE empresa_id = p_empresa AND usuario_id = v_actor AND estado = 'ACTIVO';
    ELSE
        SELECT * INTO u FROM kyc.usuarios_empresa
         WHERE empresa_id = p_empresa AND usuario_id = v_actor AND estado = 'ACTIVO'
         FOR NO KEY UPDATE;
    END IF;
    IF u.id IS NULL OR NOT (u.rol = ANY (p_papeles)) THEN
        RAISE EXCEPTION 'SC_ROL_EMPRESA_INSUFICIENTE: tu papel en la tesorería de la empresa no permite esta operación (%)',
            p_accion USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT kyc.puede_operar(v_actor) THEN
        RAISE EXCEPTION 'SC_ROL_EMPRESA_INSUFICIENTE: tu cuenta no está en condiciones de operar por la empresa'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF u.rol = 'OPERADOR_PAGOS' AND p_monto IS NOT NULL THEN
        IF u.limite_operacion_mxn IS NULL OR u.limite_diario_mxn IS NULL THEN
            RAISE EXCEPTION 'SC_LIMITE_PAPEL_EXCEDIDO: tu papel no tiene límites; la empresa debe otorgarlo de nuevo con sus límites'
                USING ERRCODE = 'check_violation';
        END IF;
        IF v_monto > u.limite_operacion_mxn THEN
            RAISE EXCEPTION 'SC_LIMITE_PAPEL_EXCEDIDO: la operación (% MXN) excede tu límite por operación (% MXN)',
                v_monto, u.limite_operacion_mxn USING ERRCODE = 'check_violation';
        END IF;
        -- Lo usado hoy: el cargo mayor de cada operación anterior del día.
        SELECT coalesce(sum(m), 0) INTO v_previo
          FROM (SELECT max(o.monto_mxn) AS m
                  FROM kyc.operaciones_empresa o
                 WHERE o.empresa_id = p_empresa AND o.usuario_id = v_actor AND o.txid <> v_tx
                   AND o.creado_en >= ifpe.fin_dia_cdmx(ifpe.dia_cdmx(clock_timestamp()) - 1)
                 GROUP BY o.txid) x;
        SELECT greatest(v_monto, coalesce(max(o.monto_mxn), 0)) INTO v_esta
          FROM kyc.operaciones_empresa o
         WHERE o.txid = v_tx AND o.empresa_id = p_empresa AND o.usuario_id = v_actor;
        IF v_previo + v_esta > u.limite_diario_mxn THEN
            RAISE EXCEPTION 'SC_LIMITE_PAPEL_EXCEDIDO: con esta operación (% MXN) excederías tu límite diario (% MXN; usado hoy: % MXN)',
                v_monto, u.limite_diario_mxn, v_previo USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    INSERT INTO kyc.operaciones_empresa (empresa_id, usuario_id, papel_id, rol, accion, referencia_id, monto_mxn, txid)
    VALUES (p_empresa, v_actor, u.id, u.rol, p_accion, p_referencia, v_monto, v_tx);
END
$$;

-- Los movimientos de los tres ledgers. Un cargo a la empresa (lo que sale de
-- ella) cuenta en los límites; un abono solo exige el papel. Las liberaciones
-- (de una retención o del compromiso de una orden) devuelven dinero: abono.
CREATE FUNCTION ifpe.fn_papel_en_movimiento()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
BEGIN
    IF kyc.actor_empresa() IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.cuenta_origen_id IS NOT NULL AND NEW.tipo NOT IN ('LIBERACION_RETENCION', 'LIBERACION_ORDEN') THEN
        SELECT cliente_id INTO v_cliente FROM ifpe.cuentas WHERE id = NEW.cuenta_origen_id;
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'MXN_' || NEW.tipo,
                                        NEW.id, NEW.monto);
    ELSE
        SELECT cliente_id INTO v_cliente FROM ifpe.cuentas WHERE id = coalesce(NEW.cuenta_destino_id, NEW.cuenta_origen_id);
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'MXN_' || NEW.tipo,
                                        NEW.id, NULL);
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_tx_papel_empresa BEFORE INSERT ON ifpe.transacciones
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_papel_en_movimiento();

-- El oro sale valuado al precio de referencia (por gramo).
CREATE FUNCTION ifpe.fn_papel_en_movimiento_oro()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
    v_precio  NUMERIC;
BEGIN
    IF kyc.actor_empresa() IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.cuenta_origen_id IS NOT NULL THEN
        SELECT cliente_id INTO v_cliente FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_origen_id;
        SELECT precio_gramo INTO v_precio FROM ifpe.precios_oro WHERE metal = 'XAU';
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'ORO_' || NEW.tipo,
                                        NEW.id, NEW.monto_mg * v_precio / 1000);
    ELSE
        SELECT cliente_id INTO v_cliente FROM ifpe.cuentas_oro WHERE id = NEW.cuenta_destino_id;
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'ORO_' || NEW.tipo,
                                        NEW.id, NULL);
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_tx_oro_papel_empresa BEFORE INSERT ON ifpe.transacciones_oro
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_papel_en_movimiento_oro();

-- Los dólares salen (VENTA_DIVISAS) valuados al tipo de cambio de referencia.
CREATE FUNCTION ifpe.fn_papel_en_movimiento_divisas()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cliente UUID;
    v_tasa    NUMERIC;
BEGIN
    IF kyc.actor_empresa() IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT cliente_id INTO v_cliente FROM ifpe.cuentas_divisas WHERE id = NEW.cuenta_divisas_id;
    IF NEW.tipo = 'VENTA_DIVISAS' THEN
        SELECT tasa_media INTO v_tasa FROM ifpe.tasas_cambio WHERE moneda = NEW.moneda;
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'USD_' || NEW.tipo,
                                        NEW.id, NEW.monto * v_tasa);
    ELSE
        PERFORM kyc.autorizar_por_papel(v_cliente, ARRAY['ADMIN_TESORERIA', 'OPERADOR_PAGOS'], 'USD_' || NEW.tipo,
                                        NEW.id, NULL);
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ifpe_tx_divisas_papel_empresa BEFORE INSERT ON ifpe.transacciones_divisas
    FOR EACH ROW EXECUTE FUNCTION ifpe.fn_papel_en_movimiento_divisas();

-- Los papeles de la tesorería: con una persona actuando por la empresa, los
-- otorga y los revoca su ADMIN_TESORERIA (aceptar o rechazar uno es de la
-- persona a quien se le ofrece, desde su propia sesión). Los límites de un
-- papel no cambian (se revoca y se otorga otro).
CREATE FUNCTION kyc.fn_papel_empresa_por_actor()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND (NEW.limite_operacion_mxn, NEW.limite_diario_mxn) IS DISTINCT FROM (OLD.limite_operacion_mxn, OLD.limite_diario_mxn) THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: los límites de un papel no cambian (se revoca y se otorga otro)'
            USING ERRCODE = 'check_violation';
    END IF;
    IF kyc.actor_empresa() IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.estado IN ('ACTIVO', 'RECHAZADO') THEN
        RAISE EXCEPTION 'SC_ROL_EMPRESA_INSUFICIENTE: aceptar o rechazar un papel es de la persona, desde su propia sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM kyc.autorizar_por_papel(NEW.empresa_id, ARRAY['ADMIN_TESORERIA'],
                                    CASE TG_OP WHEN 'INSERT' THEN 'PAPEL_OTORGADO' ELSE 'PAPEL_REVOCADO' END,
                                    NEW.id, NULL);
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_usuarios_empresa_actor BEFORE INSERT OR UPDATE ON kyc.usuarios_empresa
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_papel_empresa_por_actor();

-- -----------------------------------------------------------------------------
-- 4. Beneficiarios controladores
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.beneficiarios_controladores (
    id                       UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    empresa_id               UUID         NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    nombre_completo          TEXT         NOT NULL CHECK (char_length(nombre_completo) BETWEEN 3 AND 200
                                                          AND nombre_completo = btrim(nombre_completo)
                                                          AND nombre_completo !~ '[[:cntrl:]]'),
    curp                     VARCHAR(18)  CHECK (curp ~ '^[A-Z]{4}[0-9]{6}[HMX][A-Z]{5}[A-Z0-9][0-9]$'),
    rfc                      VARCHAR(13)  CHECK (rfc ~ '^[A-ZÑ&]{4}[0-9]{6}[A-Z0-9]{3}$'),
    -- ISO 3166-1 alfa-2.
    nacionalidad             CHAR(2)      NOT NULL CHECK (nacionalidad ~ '^[A-Z]{2}$'),
    tipo_participacion       TEXT         NOT NULL CHECK (tipo_participacion IN ('DIRECTA', 'INDIRECTA')),
    porcentaje_participacion NUMERIC(5,2) NOT NULL CHECK (porcentaje_participacion BETWEEN 0 AND 100),
    mecanismo_control        TEXT         NOT NULL CHECK (mecanismo_control IN ('PROPIEDAD', 'DERECHOS_DE_VOTO',
                                                                                'DESIGNACION_ADMINISTRACION', 'OTRO')),
    descripcion_control      TEXT         CHECK (char_length(descripcion_control) BETWEEN 3 AND 300
                                                 AND descripcion_control !~ '[[:cntrl:]]'),
    documento_tipo           TEXT         NOT NULL CHECK (documento_tipo IN ('INE', 'PASAPORTE', 'CEDULA_PROFESIONAL',
                                                                             'TARJETA_RESIDENCIA', 'OTRO')),
    documento_numero         TEXT         NOT NULL CHECK (documento_numero ~ '^[A-Z0-9-]{3,40}$'),
    -- Quién lo registró: la empresa o la persona que actuó por ella (lo pone la base de datos).
    registrado_por           UUID         NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- La sesión, con su ventana de verificación reforzada abierta (NULL: el dueño del esquema).
    sesion_id                UUID         REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    registrado_en            TIMESTAMPTZ  NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_beneficiarios_controladores_propiedad CHECK (mecanismo_control <> 'PROPIEDAD' OR porcentaje_participacion > 0),
    CONSTRAINT ck_beneficiarios_controladores_otro CHECK (mecanismo_control <> 'OTRO' OR descripcion_control IS NOT NULL),
    CONSTRAINT ck_beneficiarios_controladores_curp CHECK (nacionalidad <> 'MX' OR curp IS NOT NULL)
);
CREATE INDEX ix_beneficiarios_controladores_empresa ON kyc.beneficiarios_controladores (empresa_id, registrado_en);

CREATE TABLE kyc.bajas_beneficiarios_controladores (
    beneficiario_id UUID        PRIMARY KEY REFERENCES kyc.beneficiarios_controladores (id) ON DELETE RESTRICT,
    empresa_id      UUID        NOT NULL REFERENCES kyc.empresas_perfil (cliente_id) ON DELETE RESTRICT,
    motivo          TEXT        NOT NULL CHECK (char_length(motivo) BETWEEN 3 AND 300 AND motivo !~ '[[:cntrl:]]'),
    registrado_por  UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_id       UUID        REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    registrado_en   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- Los vigentes de una empresa (sin baja): cuántos y cuánto suman.
CREATE FUNCTION kyc.beneficiarios_vigentes(p_empresa UUID, OUT cuantos INTEGER, OUT suma NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT count(*)::integer, coalesce(sum(b.porcentaje_participacion), 0)
      FROM kyc.beneficiarios_controladores b
     WHERE b.empresa_id = p_empresa
       AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x WHERE x.beneficiario_id = b.id)
$$;

-- Quién escribe: el dueño del esquema (la mesa, con el expediente en papel) o,
-- por la API, la empresa desde su sesión o su ADMIN_TESORERIA desde la suya,
-- con la ventana de verificación reforzada abierta. Devuelve quién fue.
CREATE FUNCTION kyc.registrante_beneficiarios(p_empresa UUID, p_sesion UUID, p_registrado_por UUID, p_accion TEXT,
                                              p_referencia UUID)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_quien UUID;
BEGIN
    IF current_setting('role') = 'none' THEN
        RETURN coalesce(p_registrado_por, p_empresa);
    END IF;
    v_quien := coalesce(kyc.actor_empresa(), p_empresa);
    IF NOT EXISTS (
        SELECT 1 FROM kyc.sesiones s
         WHERE s.id = p_sesion
           AND s.cliente_id = v_quien
           AND s.revocada_en IS NULL
           AND s.expira_en > now()
           AND s.step_up_valido_hasta > now()) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: los beneficiarios controladores piden verificar de nuevo tu identidad en esta sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM kyc.autorizar_por_papel(p_empresa, ARRAY['ADMIN_TESORERIA'], p_accion, p_referencia, NULL);
    RETURN v_quien;
END
$$;

-- Un alta: la participación vigente con ella no pasa de 100.00 y la misma
-- CURP no está dos veces. El expediente de la empresa se bloquea primero:
-- dos altas, una baja y el dictamen se ordenan.
CREATE FUNCTION kyc.fn_beneficiario_controlador_alta()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_estado TEXT;
    v        RECORD;
BEGIN
    SELECT estado INTO v_estado FROM kyc.empresas_perfil WHERE cliente_id = NEW.empresa_id FOR NO KEY UPDATE;
    IF v_estado IS NULL THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: la empresa no tiene expediente' USING ERRCODE = 'check_violation';
    END IF;
    NEW.registrado_por := kyc.registrante_beneficiarios(NEW.empresa_id, NEW.sesion_id, NEW.registrado_por,
                                                        'BENEFICIARIO_ALTA', NEW.id);
    NEW.registrado_en := clock_timestamp();
    SELECT * INTO v FROM kyc.beneficiarios_vigentes(NEW.empresa_id);
    IF v.suma + NEW.porcentaje_participacion > 100 THEN
        RAISE EXCEPTION 'SC_BENEFICIARIOS_CONTROLADORES_PORCENTAJE: la participación declarada sumaría % %% (máximo 100.00 %%)',
            v.suma + NEW.porcentaje_participacion USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.curp IS NOT NULL AND EXISTS (
        SELECT 1 FROM kyc.beneficiarios_controladores b
         WHERE b.empresa_id = NEW.empresa_id AND b.curp = NEW.curp
           AND NOT EXISTS (SELECT 1 FROM kyc.bajas_beneficiarios_controladores x WHERE x.beneficiario_id = b.id)) THEN
        RAISE EXCEPTION 'SC_BENEFICIARIO_CONTROLADOR_DUPLICADO: esa CURP ya está registrada como beneficiario controlador vigente'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_beneficiarios_controladores_alta BEFORE INSERT ON kyc.beneficiarios_controladores
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_beneficiario_controlador_alta();
CREATE TRIGGER trg_beneficiarios_controladores_inmutable BEFORE UPDATE OR DELETE ON kyc.beneficiarios_controladores
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_beneficiarios_controladores_no_truncate BEFORE TRUNCATE ON kyc.beneficiarios_controladores
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Una baja: del beneficiario de esa empresa, una vez; una empresa verificada
-- conserva al menos uno (se registra el nuevo antes de dar de baja al anterior).
CREATE FUNCTION kyc.fn_beneficiario_controlador_baja()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_estado TEXT;
    v        RECORD;
BEGIN
    IF (SELECT empresa_id FROM kyc.beneficiarios_controladores WHERE id = NEW.beneficiario_id)
       IS DISTINCT FROM NEW.empresa_id THEN
        RAISE EXCEPTION 'SC_EMPRESA_INVALIDA: el beneficiario controlador no es de esa empresa' USING ERRCODE = 'check_violation';
    END IF;
    SELECT estado INTO v_estado FROM kyc.empresas_perfil WHERE cliente_id = NEW.empresa_id FOR NO KEY UPDATE;
    NEW.registrado_por := kyc.registrante_beneficiarios(NEW.empresa_id, NEW.sesion_id, NEW.registrado_por,
                                                        'BENEFICIARIO_BAJA', NEW.beneficiario_id);
    NEW.registrado_en := clock_timestamp();
    SELECT * INTO v FROM kyc.beneficiarios_vigentes(NEW.empresa_id);
    IF v_estado = 'VERIFICADA' AND v.cuantos <= 1 THEN
        RAISE EXCEPTION 'SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS: una empresa verificada conserva al menos un beneficiario controlador '
                        '(registra el nuevo antes de dar de baja al anterior)' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_bajas_beneficiarios_controladores BEFORE INSERT ON kyc.bajas_beneficiarios_controladores
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_beneficiario_controlador_baja();
CREATE TRIGGER trg_bajas_beneficiarios_controladores_inmutable BEFORE UPDATE OR DELETE ON kyc.bajas_beneficiarios_controladores
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_bajas_beneficiarios_controladores_no_truncate BEFORE TRUNCATE ON kyc.bajas_beneficiarios_controladores
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Una persona moral no queda VERIFICADA (ni su cuenta VERIFICADO) sin al
-- menos un beneficiario controlador vigente y con la participación declarada
-- en 100.00 % o menos. Corre después de `trg_empresas_perfil_coherente` (orden
-- alfabético): primero quién dictamina, después qué se verifica.
CREATE FUNCTION kyc.fn_empresa_con_beneficiarios()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v RECORD;
BEGIN
    SELECT * INTO v FROM kyc.beneficiarios_vigentes(NEW.cliente_id);
    IF v.cuantos = 0 THEN
        RAISE EXCEPTION 'SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS: la empresa no tiene beneficiarios controladores registrados'
            USING ERRCODE = 'check_violation';
    END IF;
    IF v.suma > 100 THEN
        RAISE EXCEPTION 'SC_BENEFICIARIOS_CONTROLADORES_PORCENTAJE: la participación declarada suma % %% (máximo 100.00 %%)', v.suma
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_empresas_perfil_requiere_beneficiarios BEFORE UPDATE OF estado ON kyc.empresas_perfil
    FOR EACH ROW WHEN (NEW.estado = 'VERIFICADA' AND OLD.estado IS DISTINCT FROM 'VERIFICADA')
    EXECUTE FUNCTION kyc.fn_empresa_con_beneficiarios();

COMMENT ON TABLE kyc.beneficiarios_controladores IS
    'Beneficiarios controladores de una persona moral (0037): nombre, CURP, RFC, nacionalidad, participación directa '
    'o indirecta, mecanismo de control y documento de identidad. Solo altas; las bajas, en '
    'kyc.bajas_beneficiarios_controladores. La participación vigente no pasa de 100.00; sin uno vigente la empresa no '
    'se verifica.';
COMMENT ON TABLE kyc.bajas_beneficiarios_controladores IS
    'La baja de un beneficiario controlador (0037), con su motivo. Inmutable.';

-- -----------------------------------------------------------------------------
-- 5. Contratos legales y sus aceptaciones
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.contratos_legales (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo          TEXT        NOT NULL CHECK (codigo IN ('IFPE_CUENTA', 'FIDEICOMISO_ORO', 'BROKER_MERCADO', 'SOFOM_MUTUO',
                                                           'AVISO_PRIVACIDAD')),
    version         TEXT        NOT NULL CHECK (version ~ '^[0-9]{4}-[0-9]{2}(\.[0-9]{1,3})?$'),
    titulo          TEXT        NOT NULL CHECK (char_length(titulo) BETWEEN 3 AND 200 AND titulo !~ '[[:cntrl:]]'),
    -- El texto completo, en UTF-8, con saltos de línea y tabuladores.
    texto           TEXT        NOT NULL CHECK (char_length(texto) BETWEEN 100 AND 200000
                                                AND texto !~ '[\x01-\x08\x0b-\x1f\x7f]'),
    -- SHA-256 del texto en UTF-8, en hexadecimal (lo calcula la base de datos).
    hash_contenido  CHAR(64)    NOT NULL CHECK (hash_contenido ~ '^[0-9a-f]{64}$'),
    vigente_desde   TIMESTAMPTZ NOT NULL,
    -- Texto de demostración, sin efectos jurídicos: solo se acepta con MODO_DEMO.
    es_demostracion BOOLEAN     NOT NULL,
    publicado_en    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ux_contratos_legales_version UNIQUE (codigo, version)
);
CREATE INDEX ix_contratos_legales_vigencia ON kyc.contratos_legales (codigo, vigente_desde DESC);

CREATE FUNCTION kyc.fn_contrato_legal_publicar()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_hash TEXT := encode(sha256(convert_to(NEW.texto, 'UTF8')), 'hex');
BEGIN
    IF NEW.hash_contenido IS NOT NULL AND NEW.hash_contenido <> v_hash THEN
        RAISE EXCEPTION 'SC_CONTRATO_INVALIDO: el SHA-256 % no es el del texto (%)', NEW.hash_contenido, v_hash
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.hash_contenido := v_hash;
    NEW.publicado_en := clock_timestamp();
    IF EXISTS (SELECT 1 FROM kyc.contratos_legales c
                WHERE c.codigo = NEW.codigo AND c.vigente_desde >= NEW.vigente_desde) THEN
        RAISE EXCEPTION 'SC_CONTRATO_INVALIDO: una versión nueva de % entra en vigor después de la anterior', NEW.codigo
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_contratos_legales_publicar BEFORE INSERT ON kyc.contratos_legales
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_contrato_legal_publicar();
CREATE TRIGGER trg_contratos_legales_inmutable BEFORE UPDATE OR DELETE ON kyc.contratos_legales
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_contratos_legales_no_truncate BEFORE TRUNCATE ON kyc.contratos_legales
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- La versión vigente de un contrato: la última que ya entró en vigor.
CREATE FUNCTION kyc.contrato_vigente(p_codigo TEXT)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT c.id FROM kyc.contratos_legales c
     WHERE c.codigo = p_codigo AND c.vigente_desde <= now()
     ORDER BY c.vigente_desde DESC
     LIMIT 1
$$;

CREATE TABLE kyc.aceptaciones_contratos (
    id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- El cliente que queda obligado (una persona moral, la empresa).
    cliente_id     UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    contrato_id    UUID        NOT NULL REFERENCES kyc.contratos_legales (id) ON DELETE RESTRICT,
    codigo         TEXT        NOT NULL,
    version        TEXT        NOT NULL,
    -- El SHA-256 del texto que se aceptó: el de esa versión.
    hash_contenido CHAR(64)    NOT NULL CHECK (hash_contenido ~ '^[0-9a-f]{64}$'),
    -- Quién aceptó: el cliente o, por una persona moral, su ADMIN_TESORERIA
    -- desde su propia sesión (lo pone la base de datos).
    aceptado_por   UUID        NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    sesion_id      UUID        NOT NULL REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ip             INET,
    user_agent     TEXT        CHECK (char_length(user_agent) <= 512 AND user_agent !~ '[[:cntrl:]]'),
    aceptado_en    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ux_aceptaciones_contratos UNIQUE (cliente_id, contrato_id)
);
CREATE INDEX ix_aceptaciones_contratos_cliente ON kyc.aceptaciones_contratos (cliente_id, aceptado_en DESC);

CREATE FUNCTION kyc.fn_aceptacion_contrato()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c kyc.contratos_legales%ROWTYPE;
BEGIN
    SELECT * INTO c FROM kyc.contratos_legales WHERE id = NEW.contrato_id;
    IF c.id IS NULL THEN
        RAISE EXCEPTION 'SC_CONTRATO_INVALIDO: el contrato no existe' USING ERRCODE = 'check_violation';
    END IF;
    IF kyc.contrato_vigente(c.codigo) IS DISTINCT FROM c.id THEN
        RAISE EXCEPTION 'SC_CONTRATO_NO_VIGENTE: la versión % de % no es la vigente', c.version, c.codigo
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.hash_contenido IS DISTINCT FROM c.hash_contenido THEN
        RAISE EXCEPTION 'SC_CONTRATO_HASH: el texto aceptado no es el de la versión % de %', c.version, c.codigo
            USING ERRCODE = 'check_violation';
    END IF;
    IF c.es_demostracion
       AND NOT coalesce((SELECT p.permite_proveedor_simulado FROM kyc.parametros p WHERE p.id), FALSE) THEN
        RAISE EXCEPTION 'SC_CONTRATO_DEMOSTRACION: un texto de demostración solo se acepta con MODO_DEMO'
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.codigo       := c.codigo;
    NEW.version      := c.version;
    NEW.aceptado_por := coalesce(kyc.actor_empresa(), NEW.cliente_id);
    NEW.aceptado_en  := clock_timestamp();
    IF NOT EXISTS (
        SELECT 1 FROM kyc.sesiones s
         WHERE s.id = NEW.sesion_id
           AND s.cliente_id = NEW.aceptado_por
           AND s.revocada_en IS NULL
           AND s.expira_en > now()
           AND s.step_up_valido_hasta > now()) THEN
        RAISE EXCEPTION 'SC_STEP_UP_REQUERIDO: aceptar un contrato pide verificar de nuevo tu identidad en esta sesión'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM kyc.autorizar_por_papel(NEW.cliente_id, ARRAY['ADMIN_TESORERIA'], 'CONTRATO_ACEPTADO', NEW.id, NULL);
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_aceptaciones_contratos BEFORE INSERT ON kyc.aceptaciones_contratos
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_aceptacion_contrato();
CREATE TRIGGER trg_aceptaciones_contratos_inmutable BEFORE UPDATE OR DELETE ON kyc.aceptaciones_contratos
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_aceptaciones_contratos_no_truncate BEFORE TRUNCATE ON kyc.aceptaciones_contratos
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE kyc.contratos_legales IS
    'Texto completo de cada versión de un contrato (0037), con su SHA-256 y su entrada en vigor. Inmutable; lo publica '
    'el dueño del esquema. es_demostracion: sin efectos jurídicos, solo se acepta con MODO_DEMO.';
COMMENT ON TABLE kyc.aceptaciones_contratos IS
    'Aceptación de la versión vigente de un contrato (0037): cliente, quién aceptó, versión, SHA-256 del texto, IP, '
    'navegador y la sesión con su verificación reforzada. Inmutable.';

-- -----------------------------------------------------------------------------
-- 6. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- sc_oraculo: solo publica observaciones (y lee lo que publicó y los precios).
GRANT USAGE ON SCHEMA ifpe TO sc_oraculo;
GRANT SELECT, INSERT (fuente, xau_usd, usd_mxn, xau_mxn, observado_en) ON ifpe.observaciones_oraculo TO sc_oraculo;
GRANT SELECT ON ifpe.precios_oro, ifpe.tasas_cambio TO sc_oraculo;
GRANT SELECT ON ifpe.observaciones_oraculo TO sc_auditor;

-- sc_kyc: los límites al otorgar un papel, los beneficiarios controladores y
-- las aceptaciones de contratos; lee los contratos y la bitácora delegada.
GRANT INSERT (limite_operacion_mxn, limite_diario_mxn) ON kyc.usuarios_empresa TO sc_kyc;
GRANT SELECT,
      INSERT (id, empresa_id, nombre_completo, curp, rfc, nacionalidad, tipo_participacion, porcentaje_participacion,
              mecanismo_control, descripcion_control, documento_tipo, documento_numero, sesion_id)
    ON kyc.beneficiarios_controladores TO sc_kyc;
GRANT SELECT, INSERT (beneficiario_id, empresa_id, motivo, sesion_id) ON kyc.bajas_beneficiarios_controladores TO sc_kyc;
GRANT SELECT ON kyc.contratos_legales, kyc.operaciones_empresa TO sc_kyc;
GRANT SELECT, INSERT (cliente_id, contrato_id, hash_contenido, sesion_id, ip, user_agent)
    ON kyc.aceptaciones_contratos TO sc_kyc;

-- La mesa de KYC revisa los beneficiarios con el expediente.
GRANT SELECT ON kyc.beneficiarios_controladores, kyc.bajas_beneficiarios_controladores TO sc_kyc_verificador;

-- El cliente lee lo suyo (RLS).
GRANT SELECT ON kyc.beneficiarios_controladores, kyc.bajas_beneficiarios_controladores, kyc.operaciones_empresa,
                kyc.contratos_legales, kyc.aceptaciones_contratos
    TO sc_cliente;

GRANT SELECT ON kyc.beneficiarios_controladores, kyc.bajas_beneficiarios_controladores, kyc.operaciones_empresa,
                kyc.contratos_legales, kyc.aceptaciones_contratos
    TO sc_auditor;

-- Las funciones internas no se llaman directamente.
REVOKE ALL ON FUNCTION ifpe.fn_validar_observacion_oraculo(), ifpe.fn_aplicar_observacion_oraculo(),
                       kyc.actor_empresa(), kyc.autorizar_por_papel(UUID, TEXT[], TEXT, UUID, NUMERIC),
                       ifpe.fn_papel_en_movimiento(), ifpe.fn_papel_en_movimiento_oro(),
                       ifpe.fn_papel_en_movimiento_divisas(), kyc.fn_papel_empresa_por_actor(),
                       kyc.beneficiarios_vigentes(UUID), kyc.registrante_beneficiarios(UUID, UUID, UUID, TEXT, UUID),
                       kyc.fn_beneficiario_controlador_alta(), kyc.fn_beneficiario_controlador_baja(),
                       kyc.fn_empresa_con_beneficiarios(), kyc.fn_contrato_legal_publicar(), kyc.contrato_vigente(TEXT),
                       kyc.fn_aceptacion_contrato()
    FROM PUBLIC;

-- RLS: los demás roles ven lo que sus privilegios les dan; sc_cliente, lo suyo.
ALTER TABLE kyc.beneficiarios_controladores ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.beneficiarios_controladores USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.beneficiarios_controladores AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual()) WITH CHECK (false);

ALTER TABLE kyc.bajas_beneficiarios_controladores ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.bajas_beneficiarios_controladores USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.bajas_beneficiarios_controladores AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual()) WITH CHECK (false);

-- La empresa (y quien actúa por ella) ve su bitácora; cada persona, lo que hizo.
ALTER TABLE kyc.operaciones_empresa ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.operaciones_empresa USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.operaciones_empresa AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (empresa_id = nucleo.cliente_actual() OR usuario_id = nucleo.cliente_actual()) WITH CHECK (false);

ALTER TABLE kyc.aceptaciones_contratos ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.aceptaciones_contratos USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.aceptaciones_contratos AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (false);
