-- =============================================================================
--  Synthetic Capital — 0029: perfil de inversionista y actividad financiera
-- =============================================================================
--
--  1. El perfil de inversionista (roadmap 19): la evaluación de la
--     razonabilidad que piden las Disposiciones de carácter general de la
--     CNBV para quien presta servicios de inversión (perfil del cliente:
--     horizonte, objetivos, liquidez, conocimiento y experiencia, tolerancia
--     a pérdidas). `kyc.perfiles_inversionista` guarda cada evaluación como
--     una versión nueva, inmutable y encadenada por hash (SC-PERFIL-v1), como
--     el W-8BEN (0021):
--     - el cliente da cinco respuestas; la base de datos calcula el puntaje
--       (0 a 15) y el perfil (CONSERVADOR, MODERADO o CRECIMIENTO) con la
--       metodología SC-PERFIL-v1 y un CHECK los ata a las respuestas: nadie
--       guarda un perfil que sus respuestas no den;
--     - solo un cliente con identidad verificada responde; responder lo mismo
--       que la versión vigente no crea otra;
--     - cada versión deja PERFIL_INVERSIONISTA_ACTUALIZADO en la bitácora de
--       seguridad del cliente (y en su centro de notificaciones, 0028), con la
--       sesión, la IP y el dispositivo de quien respondió.
--     Un cliente con la cuenta congelada responde como cualquiera: no mueve
--     dinero, y negarlo delataría el congelamiento.
--  2. La actividad financiera (roadmap 23): `ifpe.v_actividad` proyecta del
--     ledger de la bóveda (`ifpe.transacciones`) cada movimiento de dinero del
--     cliente, con lo que le da sentido: el SPEI (quién envió o recibió), la
--     orden (el activo, la cantidad, el precio y si fue de mercado, límite,
--     stop o un plan de ahorro), el contrato a plazo (folio, plazo, tasa,
--     principal e interés). Nada se copia. Ni las retenciones ni los
--     compromisos de órdenes (movimientos internos de la cuenta) ni el
--     concepto libre de un movimiento salen por aquí: aviso indebido.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. La metodología SC-PERFIL-v1
-- -----------------------------------------------------------------------------
-- Cinco respuestas, cada una con cuatro opciones que valen de 0 a 3 en el
-- orden en que aparecen (de la más prudente a la más dispuesta al riesgo):
--
--   horizonte    MENOS_DE_1 | DE_1_A_3 | DE_3_A_5 | MAS_DE_5            (años)
--   objetivo     PRESERVAR | INGRESOS | EQUILIBRIO | CRECIMIENTO
--   liquidez     TODO | MAS_DE_LA_MITAD | MENOS_DE_LA_MITAD | NADA       (lo que
--                podría necesitar en un año)
--   experiencia  NINGUNA | BASICA | INTERMEDIA | AVANZADA
--   tolerancia   VENDER_TODO | VENDER_PARTE | MANTENER | COMPRAR_MAS      (si
--                cayera 20% en un mes)
--
-- El puntaje es la suma (0 a 15): de 0 a 5, CONSERVADOR; de 6 a 10, MODERADO;
-- de 11 a 15, CRECIMIENTO. Con dos topes que mandan sobre el puntaje:
--   - dinero que se necesita en menos de un año, o completo dentro del año:
--     CONSERVADOR (no hay tiempo de recuperarse de una caída);
--   - sin experiencia en mercados, o vendería todo tras una caída de 20%: a
--     lo más MODERADO.

CREATE FUNCTION kyc.opciones_perfil(p_pregunta TEXT) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE p_pregunta
        WHEN 'horizonte'   THEN ARRAY['MENOS_DE_1', 'DE_1_A_3', 'DE_3_A_5', 'MAS_DE_5']
        WHEN 'objetivo'    THEN ARRAY['PRESERVAR', 'INGRESOS', 'EQUILIBRIO', 'CRECIMIENTO']
        WHEN 'liquidez'    THEN ARRAY['TODO', 'MAS_DE_LA_MITAD', 'MENOS_DE_LA_MITAD', 'NADA']
        WHEN 'experiencia' THEN ARRAY['NINGUNA', 'BASICA', 'INTERMEDIA', 'AVANZADA']
        WHEN 'tolerancia'  THEN ARRAY['VENDER_TODO', 'VENDER_PARTE', 'MANTENER', 'COMPRAR_MAS']
    END
$$;
COMMENT ON FUNCTION kyc.opciones_perfil(TEXT) IS
    'Opciones de cada pregunta del perfil de inversionista (SC-PERFIL-v1), de la más prudente (0) a la más dispuesta (3).';

-- Exactamente las cinco preguntas, cada una con una opción suya.
CREATE FUNCTION kyc.respuestas_perfil_validas(r JSONB) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN r IS NULL OR jsonb_typeof(r) <> 'object' THEN false
        ELSE (SELECT count(*) FROM jsonb_object_keys(r)) = 5
         AND jsonb_typeof(r -> 'horizonte') = 'string'
         AND jsonb_typeof(r -> 'objetivo') = 'string'
         AND jsonb_typeof(r -> 'liquidez') = 'string'
         AND jsonb_typeof(r -> 'experiencia') = 'string'
         AND jsonb_typeof(r -> 'tolerancia') = 'string'
         AND (r ->> 'horizonte') = ANY (kyc.opciones_perfil('horizonte'))
         AND (r ->> 'objetivo') = ANY (kyc.opciones_perfil('objetivo'))
         AND (r ->> 'liquidez') = ANY (kyc.opciones_perfil('liquidez'))
         AND (r ->> 'experiencia') = ANY (kyc.opciones_perfil('experiencia'))
         AND (r ->> 'tolerancia') = ANY (kyc.opciones_perfil('tolerancia'))
    END
$$;

-- La suma de las cinco respuestas: cada una vale su posición (0 a 3).
CREATE FUNCTION kyc.puntaje_perfil(r JSONB) RETURNS SMALLINT
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN NOT kyc.respuestas_perfil_validas(r) THEN NULL
        ELSE (array_position(kyc.opciones_perfil('horizonte'), r ->> 'horizonte')
            + array_position(kyc.opciones_perfil('objetivo'), r ->> 'objetivo')
            + array_position(kyc.opciones_perfil('liquidez'), r ->> 'liquidez')
            + array_position(kyc.opciones_perfil('experiencia'), r ->> 'experiencia')
            + array_position(kyc.opciones_perfil('tolerancia'), r ->> 'tolerancia') - 5)::smallint
    END
$$;

-- El perfil: el puntaje, con los dos topes que mandan sobre él.
CREATE FUNCTION kyc.nivel_perfil(r JSONB) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN NOT kyc.respuestas_perfil_validas(r) THEN NULL
        WHEN r ->> 'horizonte' = 'MENOS_DE_1' OR r ->> 'liquidez' = 'TODO' THEN 'CONSERVADOR'
        WHEN kyc.puntaje_perfil(r) <= 5 THEN 'CONSERVADOR'
        WHEN kyc.puntaje_perfil(r) <= 10 OR r ->> 'experiencia' = 'NINGUNA' OR r ->> 'tolerancia' = 'VENDER_TODO'
            THEN 'MODERADO'
        ELSE 'CRECIMIENTO'
    END
$$;

-- -----------------------------------------------------------------------------
-- 2. Las versiones del perfil
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.perfiles_inversionista (
    id            UUID PRIMARY KEY,
    cliente_id    UUID NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- La pone la base de datos: la anterior más uno.
    version       INTEGER NOT NULL CONSTRAINT ck_perfil_version CHECK (version > 0),
    -- Lo único que escribe el cliente.
    respuestas    JSONB NOT NULL CONSTRAINT ck_perfil_respuestas CHECK (kyc.respuestas_perfil_validas(respuestas)),
    -- Los calcula la base de datos de las respuestas.
    puntaje       SMALLINT NOT NULL CONSTRAINT ck_perfil_puntaje CHECK (puntaje BETWEEN 0 AND 15),
    perfil_riesgo TEXT NOT NULL CONSTRAINT ck_perfil_riesgo
                      CHECK (perfil_riesgo IN ('CONSERVADOR', 'MODERADO', 'CRECIMIENTO')),
    metodologia   TEXT NOT NULL DEFAULT 'SC-PERFIL-v1' CONSTRAINT ck_perfil_metodologia
                      CHECK (metodologia = 'SC-PERFIL-v1'),
    -- Quién respondió: la sesión (0019), su IP y su dispositivo.
    sesion_id     UUID REFERENCES kyc.sesiones (id) ON DELETE RESTRICT,
    ip            INET,
    dispositivo   TEXT CONSTRAINT ck_perfil_dispositivo CHECK (char_length(dispositivo) BETWEEN 1 AND 80),
    -- La pone la base de datos.
    creado_en     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- La cadena.
    hash_anterior CHAR(64) NOT NULL CONSTRAINT ck_perfil_hash_anterior CHECK (hash_anterior ~ '^[0-9a-f]{64}$'),
    hash          CHAR(64) NOT NULL UNIQUE CONSTRAINT ck_perfil_hash CHECK (hash ~ '^[0-9a-f]{64}$'),

    CONSTRAINT ux_perfil_version UNIQUE (cliente_id, version),
    -- El puntaje y el perfil son los de la metodología, nunca los de quien escribe.
    CONSTRAINT ck_perfil_coherente CHECK (puntaje = kyc.puntaje_perfil(respuestas)
                                          AND perfil_riesgo = kyc.nivel_perfil(respuestas))
);
CREATE INDEX ix_perfiles_cliente ON kyc.perfiles_inversionista (cliente_id, version DESC);

COMMENT ON TABLE kyc.perfiles_inversionista IS
    'Versiones inmutables y encadenadas (SC-PERFIL-v1) del perfil de inversionista de cada cliente (0029); la vigente es la mayor.';

-- Payload canónico v1 (backend/src/kyc/perfil.rs y frontend/src/lib/investor-profile.ts lo verifican):
--   'SC-PERFIL-v1' | cliente_id | version | creado_en(epoch µs) | horizonte | objetivo | liquidez
--   | experiencia | tolerancia | puntaje | perfil_riesgo | metodologia | sesion_id | host(ip)
--   | dispositivo | hash_anterior
-- Se calcula de la fila tal como está: si alguien cambiara un campo, el hash ya no cuadraría.
CREATE FUNCTION kyc.payload_perfil(f kyc.perfiles_inversionista) RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT concat_ws('|',
        nucleo.campo('SC-PERFIL-v1'),
        nucleo.campo(f.cliente_id::text),
        nucleo.campo(f.version::text),
        nucleo.campo(nucleo.epoch_micros(f.creado_en)),
        nucleo.campo(f.respuestas ->> 'horizonte'),
        nucleo.campo(f.respuestas ->> 'objetivo'),
        nucleo.campo(f.respuestas ->> 'liquidez'),
        nucleo.campo(f.respuestas ->> 'experiencia'),
        nucleo.campo(f.respuestas ->> 'tolerancia'),
        nucleo.campo(f.puntaje::text),
        nucleo.campo(f.perfil_riesgo),
        nucleo.campo(f.metodologia),
        nucleo.campo(f.sesion_id::text),
        nucleo.campo(host(f.ip)),
        nucleo.campo(f.dispositivo),
        nucleo.campo(f.hash_anterior::text)
    )
$$;
REVOKE ALL ON FUNCTION kyc.payload_perfil(kyc.perfiles_inversionista) FROM PUBLIC;

-- Antes de insertar una versión: quién responde, las respuestas, que cambien,
-- la versión, la fecha, el puntaje, el perfil y la cadena.
CREATE FUNCTION kyc.fn_preparar_perfil() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_estatus  TEXT;
    v_anterior kyc.perfiles_inversionista%ROWTYPE;
BEGIN
    -- Las versiones de un cliente se escriben de una en una: la versión y la cadena no se cruzan.
    PERFORM pg_advisory_xact_lock(hashtextextended('sc-perfil:' || NEW.cliente_id::text, 0));
    SELECT estatus_kyc INTO v_estatus FROM kyc.clientes WHERE id = NEW.cliente_id;
    IF v_estatus IS DISTINCT FROM 'VERIFICADO' THEN
        RAISE EXCEPTION 'SC_KYC_NO_VERIFICADO: solo un cliente con identidad verificada responde el perfil de inversionista'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.sesion_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM kyc.sesiones s WHERE s.id = NEW.sesion_id AND s.cliente_id = NEW.cliente_id) THEN
        RAISE EXCEPTION 'SC_PERFIL_SESION: la sesión no es del cliente que responde'
            USING ERRCODE = 'check_violation';
    END IF;
    IF NOT kyc.respuestas_perfil_validas(NEW.respuestas) THEN
        RAISE EXCEPTION 'SC_PERFIL_RESPUESTAS: se esperan las cinco respuestas, cada una con una de sus opciones'
            USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO v_anterior FROM kyc.perfiles_inversionista
     WHERE cliente_id = NEW.cliente_id ORDER BY version DESC LIMIT 1;
    IF v_anterior.id IS NOT NULL AND v_anterior.respuestas = NEW.respuestas THEN
        RAISE EXCEPTION 'SC_PERFIL_SIN_CAMBIOS: son las mismas respuestas de la versión %', v_anterior.version
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := coalesce(v_anterior.version, 0) + 1;
    NEW.puntaje := kyc.puntaje_perfil(NEW.respuestas);
    NEW.perfil_riesgo := kyc.nivel_perfil(NEW.respuestas);
    NEW.metodologia := 'SC-PERFIL-v1';
    NEW.creado_en := now();
    NEW.hash_anterior := coalesce(v_anterior.hash, nucleo.hash_genesis());
    NEW.hash := repeat('0', 64);  -- marcador: el payload no lo incluye
    NEW.hash := nucleo.sha256_hex(kyc.payload_perfil(NEW));
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_perfil_preparar BEFORE INSERT ON kyc.perfiles_inversionista
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_preparar_perfil();

-- Inmutable: una evaluación no se corrige ni se borra; se responde otra vez.
CREATE TRIGGER trg_perfil_inmutable BEFORE UPDATE OR DELETE ON kyc.perfiles_inversionista
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_perfil_no_truncate BEFORE TRUNCATE ON kyc.perfiles_inversionista
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

-- Verificación de la cadena de un cliente (para el DBA y las pruebas): la
-- primera versión que no cuadra, o NULL si todas.
CREATE FUNCTION kyc.verificar_perfiles(p_cliente UUID) RETURNS INTEGER
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    f          kyc.perfiles_inversionista%ROWTYPE;
    v_anterior CHAR(64) := nucleo.hash_genesis();
    v_esperada INTEGER := 1;
BEGIN
    FOR f IN SELECT * FROM kyc.perfiles_inversionista WHERE cliente_id = p_cliente ORDER BY version LOOP
        IF f.version <> v_esperada OR f.hash_anterior <> v_anterior
           OR f.hash <> nucleo.sha256_hex(kyc.payload_perfil(f)) THEN
            RETURN f.version;
        END IF;
        v_anterior := f.hash;
        v_esperada := v_esperada + 1;
    END LOOP;
    RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION kyc.verificar_perfiles(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION kyc.fn_preparar_perfil() FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 3. Bitácora de seguridad: cada versión, también en la del cliente
-- -----------------------------------------------------------------------------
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
    'PERFIL_INVERSIONISTA_ACTUALIZADO'));

-- Uno por versión.
CREATE UNIQUE INDEX ux_eventos_autenticacion_perfil ON kyc.eventos_autenticacion (cliente_id, detalle)
    WHERE evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO';

-- Corre con el rol de quien responde (sc_kyc, o el DBA), que queda en
-- `registrado_por`; si la versión no llega al COMMIT, su evento tampoco.
CREATE FUNCTION kyc.fn_auditar_perfil() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    INSERT INTO kyc.eventos_autenticacion (cliente_id, evento, ip, sesion_id, dispositivo, detalle)
    VALUES (NEW.cliente_id, 'PERFIL_INVERSIONISTA_ACTUALIZADO', NEW.ip, NEW.sesion_id, NEW.dispositivo,
            NEW.version::text);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_perfil_auditar AFTER INSERT ON kyc.perfiles_inversionista
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_auditar_perfil();
REVOKE ALL ON FUNCTION kyc.fn_auditar_perfil() FROM PUBLIC;

-- sc_kyc escribe en la bitácora estos tres eventos y ningún otro: el de una
-- versión que existe (de beneficiarios, del W-8BEN o del perfil), con su misma
-- sesión, IP y dispositivo. Reemplaza la política de 0021.
DROP POLICY solo_eventos_kyc ON kyc.eventos_autenticacion;
CREATE POLICY solo_eventos_kyc ON kyc.eventos_autenticacion AS RESTRICTIVE FOR INSERT TO sc_kyc
    WITH CHECK (
        (evento = 'BENEFICIARIOS_DESIGNADOS' AND EXISTS (
            SELECT 1 FROM kyc.designaciones_beneficiarios d
             WHERE d.cliente_id = eventos_autenticacion.cliente_id
               AND d.version::text = eventos_autenticacion.detalle
               AND d.sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND d.ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND d.dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo))
        OR (evento = 'W8BEN_CERTIFICADO' AND EXISTS (
            SELECT 1 FROM kyc.formularios_w8ben f
             WHERE f.cliente_id = eventos_autenticacion.cliente_id
               AND f.version::text = eventos_autenticacion.detalle
               AND f.sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND f.ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND f.dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo))
        OR (evento = 'PERFIL_INVERSIONISTA_ACTUALIZADO' AND EXISTS (
            SELECT 1 FROM kyc.perfiles_inversionista p
             WHERE p.cliente_id = eventos_autenticacion.cliente_id
               AND p.version::text = eventos_autenticacion.detalle
               AND p.sesion_id IS NOT DISTINCT FROM eventos_autenticacion.sesion_id
               AND p.ip IS NOT DISTINCT FROM eventos_autenticacion.ip
               AND p.dispositivo IS NOT DISTINCT FROM eventos_autenticacion.dispositivo)));

-- -----------------------------------------------------------------------------
-- 4. El centro de notificaciones (0028) avisa del perfil, como del W-8BEN
-- -----------------------------------------------------------------------------
-- La vista de 0028, igual salvo por PERFIL_INVERSIONISTA_ACTUALIZADO entre los
-- cambios de la cuenta (como el W-8BEN; `numero` es la versión). Sus privilegios
-- y su comentario se conservan.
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
  ) n;

DROP TRIGGER trg_eventos_autenticacion_avisos ON kyc.eventos_autenticacion;
-- El de 0028, con el perfil: los inicios de sesión, todos (si el dispositivo es nuevo lo decide la vista).
CREATE TRIGGER trg_eventos_autenticacion_avisos AFTER INSERT ON kyc.eventos_autenticacion
    FOR EACH ROW
    WHEN (NEW.evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY', 'CONTRASENA_CAMBIADA', 'CONTRASENA_RESTABLECIDA',
                         'RESTABLECIMIENTO_SOLICITADO', 'MFA_ACTIVADO', 'MFA_DESACTIVADO', 'PASSKEY_REGISTRADA',
                         'PASSKEY_REVOCADA', 'CODIGOS_RECUPERACION_GENERADOS', 'CODIGO_RECUPERACION_USADO',
                         'CUENTA_BLOQUEADA', 'SESIONES_REVOCADAS', 'PREFERENCIAS_ACTUALIZADAS',
                         'BENEFICIARIOS_DESIGNADOS', 'W8BEN_CERTIFICADO', 'PERFIL_INVERSIONISTA_ACTUALIZADO',
                         'ACLARACION_SPEI_ABIERTA',
                         'ACLARACION_SPEI_EN_REVISION', 'ACLARACION_SPEI_RESUELTA', 'ACLARACION_SPEI_RECHAZADA'))
    EXECUTE FUNCTION kyc.fn_avisar_notificaciones();

-- -----------------------------------------------------------------------------
-- 5. La actividad financiera del cliente
-- -----------------------------------------------------------------------------
-- Una fila por movimiento de dinero de la bóveda del cliente, con lo que le da
-- sentido:
--
--   categoria     tipo                       sentido   lleva
--   DEPOSITOS     DEPOSITO                   ENTRADA   contraparte, banco, cuenta (4 dígitos) y el SPEI, si llegó por SPEI
--                 TRANSFERENCIA_RECIBIDA     ENTRADA   (otra cuenta de Synthetic Capital: no se nombra)
--   RETIROS       RETIRO | PAGO              SALIDA    el beneficiario, su banco, su cuenta (4 dígitos) y la orden SPEI
--                 RETIRO_DEVUELTO            ENTRADA   el reembolso de un envío que regresó o no salió
--                 TRANSFERENCIA_ENVIADA      SALIDA
--   OPERACIONES   COMPRA | VENTA             SALIDA | ENTRADA   ticker, activo, cantidad, precio, tipo de
--                                                      orden (MERCADO, LIMITE, STOP o PLAN) y la orden
--   RENDIMIENTO   INVERSION_PLAZO            SALIDA    folio, plazo, tasa anual, vencimiento y principal del contrato
--                 VENCIMIENTO_PLAZO          ENTRADA   lo mismo, y el interés que pagó (lo devuelto es principal más interés)
--
-- `secuencia` es la del ledger: ordena la actividad y sirve de cursor. Las
-- retenciones, sus liberaciones y los compromisos de órdenes límite y stop
-- (dinero que se mueve dentro de la misma cuenta) no son actividad del
-- cliente y no salen; el concepto libre de un movimiento tampoco.
CREATE VIEW ifpe.v_actividad WITH (security_invoker = true) AS
SELECT x.cliente_id, x.id, x.secuencia, x.ocurrida_en, x.categoria, x.tipo, x.sentido, x.monto,
       x.ticker, x.nombre_activo, x.cantidad, x.precio, x.tipo_orden, x.orden_id,
       x.contraparte, x.banco, x.cuenta, x.spei_id, x.folio_plazo, x.plazo_dias, x.tasa_anual, x.vence_el,
       x.principal, x.interes
  FROM (
    -- Lo que sale de la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en AS ocurrida_en,
           CASE t.tipo WHEN 'COMPRA_MERCADO' THEN 'OPERACIONES' WHEN 'TRASPASO_A_SOFOM' THEN 'RENDIMIENTO'
                       ELSE 'RETIROS' END AS categoria,
           CASE t.tipo
               WHEN 'RETIRO' THEN CASE WHEN so.id IS NOT NULL AND so.cuenta_vinculada_id IS NULL THEN 'PAGO'
                                       ELSE 'RETIRO' END
               WHEN 'TRANSFERENCIA' THEN 'TRANSFERENCIA_ENVIADA'
               WHEN 'COMPRA_MERCADO' THEN 'COMPRA'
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
           NULL::numeric AS interes
      FROM ifpe.cuentas c
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = c.id
      LEFT JOIN ifpe.spei_outbound so ON t.tipo = 'RETIRO' AND so.tx_retiro_id = t.id
      LEFT JOIN mercado.ordenes o ON t.tipo = 'COMPRA_MERCADO' AND o.tx_ifpe_id = t.id
      LEFT JOIN mercado.activos a ON a.ticker = o.ticker
      LEFT JOIN mercado.ordenes_pendientes p ON p.orden_ejecutada_id = o.id
      LEFT JOIN mercado.eventos_plan e ON e.orden_id = o.id AND e.evento = 'EJECUTADO'
      LEFT JOIN sofom.contratos_mutuo m ON t.tipo = 'TRASPASO_A_SOFOM' AND m.tx_aportacion_ifpe_id = t.id
     WHERE t.tipo IN ('RETIRO', 'TRANSFERENCIA', 'COMPRA_MERCADO', 'TRASPASO_A_SOFOM')
    UNION ALL
    -- Lo que entra a la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIROS'
                WHEN t.tipo IN ('DEPOSITO', 'TRANSFERENCIA') THEN 'DEPOSITOS'
                WHEN t.tipo = 'VENTA_MERCADO' THEN 'OPERACIONES'
                ELSE 'RENDIMIENTO' END,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIRO_DEVUELTO'
                WHEN t.tipo = 'DEPOSITO' THEN 'DEPOSITO'
                WHEN t.tipo = 'TRANSFERENCIA' THEN 'TRANSFERENCIA_RECIBIDA'
                WHEN t.tipo = 'VENTA_MERCADO' THEN 'VENTA'
                ELSE 'VENCIMIENTO_PLAZO' END,
           'ENTRADA', t.monto,
           o.ticker, a.nombre, o.cantidad, o.precio,
           CASE WHEN o.id IS NULL THEN NULL WHEN p.id IS NOT NULL THEN p.tipo WHEN e.plan_id IS NOT NULL THEN 'PLAN'
                ELSE 'MERCADO' END,
           o.id,
           coalesce(si.nombre_ordenante, sr.beneficiario_nombre),
           coalesce(right(si.institucion_emisora::text, 3), sr.banco_receptor::text),
           coalesce(right(si.cuenta_ordenante, 4), right(sr.beneficiario_clabe::text, 4)), coalesce(si.id, sr.id),
           m.folio, m.plazo_dias, m.tasa_anual, m.fecha_vencimiento, m.principal, m.interes_pagado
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
     WHERE t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'VENTA_MERCADO', 'RETORNO_DE_SOFOM')
  ) x;

COMMENT ON VIEW ifpe.v_actividad IS
    'Actividad financiera del cliente (0029): cada movimiento de dinero de su bóveda, con su SPEI, orden o contrato; '
    'security_invoker. Sin retenciones, compromisos de órdenes ni conceptos libres (aviso indebido).';

-- -----------------------------------------------------------------------------
-- 6. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- sc_kyc responde: solo las respuestas y quién respondió; lo demás lo pone la base de datos.
GRANT SELECT ON kyc.perfiles_inversionista TO sc_kyc;
GRANT INSERT (id, cliente_id, respuestas, sesion_id, ip, dispositivo) ON kyc.perfiles_inversionista TO sc_kyc;
-- El cliente lee sus versiones y su actividad; no escribe nada. El auditor lee los perfiles.
GRANT SELECT ON kyc.perfiles_inversionista TO sc_cliente, sc_auditor;
GRANT SELECT ON ifpe.v_actividad TO sc_cliente;

ALTER TABLE kyc.perfiles_inversionista ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.perfiles_inversionista USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.perfiles_inversionista AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());
