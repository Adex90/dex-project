-- =============================================================================
--  Synthetic Capital — 0028: el centro de notificaciones
-- =============================================================================
--
--  El cliente revisa en un solo lugar lo que pasó en su cuenta (roadmap 30):
--  sus objetivos de precio alcanzados, las compras de sus planes de ahorro
--  (hechas u omitidas), sus SPEI liquidados o devueltos y cada paso de sus
--  aclaraciones, y los cambios de seguridad y de su cuenta (un inicio de
--  sesión desde un dispositivo nuevo, la contraseña, el segundo factor, las
--  llaves de acceso, los códigos de recuperación, los beneficiarios y el
--  W-8BEN). Las marca como leídas, una o todas, en cualquier dispositivo.
--
--  1. Nada se copia: `kyc.v_notificaciones` proyecta cada notificación de la
--     tabla que ya registra el hecho (`mercado.alertas_precio`,
--     `mercado.eventos_plan`, `ifpe.spei_outbound`, `ifpe.spei_inbound`,
--     `ifpe.aclaraciones_spei` y la bitácora `kyc.eventos_autenticacion`).
--     La vista corre con los privilegios de quien la consulta
--     (security_invoker): el cliente la lee con sc_cliente y la RLS de cada
--     tabla (0011 y siguientes) le deja ver solo lo suyo.
--  2. Aviso indebido (art. 115 de la Ley de Instituciones de Crédito y sus
--     disposiciones): la vista no lee ninguna tabla de `aml`, ni el estado de
--     la cuenta, ni el nivel de riesgo, ni la causa o el motivo de una
--     devolución SPEI, ni la nota o la descripción de una aclaración. Una
--     compra omitida de un plan dice su motivo solo si es uno de los cinco de
--     cara al cliente; cualquier otro (una cuenta que no opera, entre ellos)
--     sale como NO_DISPONIBLE. Una revocación de sesiones que hizo un
--     operador (sin sesión del cliente) no se notifica.
--  3. Leído: `kyc.notificaciones_leidas` guarda, por cliente, cada
--     notificación que marcó: una, o todas las que veía al pedirlo (las que
--     lleguen después siguen sin leer, aunque su hecho sea de antes). Lo
--     ocurrido antes de esta migración cuenta como leído
--     (`kyc.notificaciones_inicio()`): los clientes de hoy no amanecen con su
--     historia sin leer. Las notificaciones cubren 90 días
--     (`kyc.notificaciones_horizonte()`); una marca de algo más viejo sobra y
--     puede borrarse. Nadie desmarca.
--  4. Escribe sc_kyc, y solo las marcas del cliente de la transacción
--     (`sc.cliente_actual`, la variable de la RLS de sc_cliente, 0011): un id
--     de cliente equivocado no marca nada ajeno. sc_cliente sigue sin
--     escribir nada.
--  5. En tiempo real: un evento notificable de la bitácora y cada marca nueva
--     avisan por `sc_boveda` (0012) {tipo: avisos, cliente_id}, sin más
--     datos; el backend lo reenvía a los sockets del cliente como
--     `notifications.changed` y el navegador vuelve a leer con su rol. Los
--     demás hechos ya suben la versión de la bóveda (0023, 0024, 0025, 0026).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Desde cuándo y hasta dónde
-- -----------------------------------------------------------------------------
-- El instante de esta migración, fijo: lo anterior cuenta como leído.
DO $$
BEGIN
    EXECUTE format(
        'CREATE FUNCTION kyc.notificaciones_inicio() RETURNS TIMESTAMPTZ LANGUAGE sql STABLE PARALLEL SAFE AS %L',
        format('SELECT %L::timestamptz', now()));
END
$$;
COMMENT ON FUNCTION kyc.notificaciones_inicio() IS
    'El instante de la migración 0028: las notificaciones de hechos anteriores cuentan como leídas.';

CREATE FUNCTION kyc.notificaciones_horizonte() RETURNS INTERVAL
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT interval '90 days' $$;
COMMENT ON FUNCTION kyc.notificaciones_horizonte() IS
    'Cuánto tiempo atrás llegan las notificaciones; la historia completa sigue en Orders, Transfers y la bitácora.';

-- -----------------------------------------------------------------------------
-- 2. Las marcas de leído
-- -----------------------------------------------------------------------------
CREATE TABLE kyc.notificaciones_leidas (
    cliente_id      UUID NOT NULL REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    -- El id de `kyc.v_notificaciones`: el tipo de hecho y su llave.
    notificacion_id TEXT NOT NULL CONSTRAINT ck_notificacion_id
                        CHECK (notificacion_id ~ '^(pt|sp|ts|tr|td|tb|ev)-[0-9a-f-]{1,36}$'),
    -- Cuándo ocurrió lo notificado: fuera del horizonte, la marca sobra.
    ocurrida_en     TIMESTAMPTZ NOT NULL,
    -- La pone la base de datos.
    leida_en        TIMESTAMPTZ NOT NULL DEFAULT now(),

    PRIMARY KEY (cliente_id, notificacion_id),
    -- Solo se marca lo que ya ocurrió.
    CONSTRAINT ck_notificacion_leida_despues CHECK (ocurrida_en <= leida_en)
);

COMMENT ON TABLE kyc.notificaciones_leidas IS
    'Notificaciones que el cliente marcó como leídas (0028): una, o todas las que veía. Escribe sc_kyc con sc.cliente_actual.';

-- La hora la pone la base de datos, la escriba quien la escriba.
CREATE FUNCTION kyc.fn_notificacion_leida() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    NEW.leida_en := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_notificaciones_leidas_hora BEFORE INSERT ON kyc.notificaciones_leidas
    FOR EACH ROW EXECUTE FUNCTION kyc.fn_notificacion_leida();
-- Una marca no se corrige: se borra solo cuando lo marcado sale del horizonte.
CREATE TRIGGER trg_notificaciones_leidas_inmutable BEFORE UPDATE ON kyc.notificaciones_leidas
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
REVOKE ALL ON FUNCTION kyc.fn_notificacion_leida() FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 3. Las notificaciones
-- -----------------------------------------------------------------------------
-- Una fila por notificación, con columnas que cada tipo llena o deja en NULL:
--
--   categoria       tipo                         id    lleva
--   MERCADO         OBJETIVO_ALCANZADO           pt-   ticker, precio (el que la disparó), objetivo, sentido
--                                                      (ARRIBA | ABAJO); referencia: el objetivo
--                   COMPRA_PROGRAMADA            sp-   ticker, cantidad, precio, monto (cobrado), sentido (la
--                                                      frecuencia); referencia: el plan
--                   COMPRA_PROGRAMADA_OMITIDA    sp-   ticker, monto (del plan), sentido, motivo
--   TRANSFERENCIAS  DEPOSITO_RECIBIDO            td-   monto, nombre (quien envió), banco, cuenta (sus 4
--                   DEPOSITO_DEVUELTO            tb-   últimos dígitos); referencia: el SPEI recibido
--                   ENVIO_LIQUIDADO              ts-   monto, sentido (RETIRO | PAGO), nombre (el
--                   ENVIO_DEVUELTO               tr-   beneficiario), banco, cuenta; referencia: la orden
--                   ENVIO_RECHAZADO              tr-
--                   ACLARACION_ABIERTA, _EN_REVISION, _RESUELTA, _RECHAZADA
--                                                ev-   numero (el folio); referencia: el SPEI aclarado
--   SEGURIDAD       INICIO_NUEVO_DISPOSITIVO     ev-   nombre (el dispositivo), ip
--                   el evento de la bitácora     ev-   nombre e ip de quien lo hizo; numero: el detalle
--                                                      (sesiones cerradas, llaves activas, códigos que
--                                                      quedan, minutos, la versión guardada)
--
-- Banco: la clave de 3 dígitos del catálogo (la CLABE del beneficiario, o la
-- institución emisora sin el prefijo de participante). Ni la causa ni el
-- motivo de una devolución, ni la nota de una aclaración (se lee, sin
-- palabras de prevención, en Transfers).
CREATE VIEW kyc.v_notificaciones WITH (security_invoker = true) AS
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
                         'PREFERENCIAS_ACTUALIZADAS', 'BENEFICIARIOS_DESIGNADOS', 'W8BEN_CERTIFICADO')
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

COMMENT ON VIEW kyc.v_notificaciones IS
    'Notificaciones del cliente (0028), proyectadas de los hechos de los últimos 90 días; security_invoker: sc_cliente '
    'la lee con RLS. Sin datos de prevención de lavado de dinero (aviso indebido).';

-- Lo que la vista busca por cliente y por fecha.
CREATE INDEX ix_mercado_eventos_plan_cliente ON mercado.eventos_plan (cliente_id, ocurrido_en)
    WHERE evento IN ('EJECUTADO', 'OMITIDO');
CREATE INDEX ix_mercado_alertas_disparadas ON mercado.alertas_precio (cliente_id, disparada_en)
    WHERE estado = 'DISPARADA';
CREATE INDEX ix_eventos_autenticacion_cliente_fecha ON kyc.eventos_autenticacion (cliente_id, ocurrido_en);
CREATE INDEX ix_eventos_autenticacion_inicios ON kyc.eventos_autenticacion (cliente_id, dispositivo, id)
    WHERE evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY');

-- -----------------------------------------------------------------------------
-- 4. Avisos en tiempo real
-- -----------------------------------------------------------------------------
-- Sin datos: el navegador vuelve a leer con su rol. PostgreSQL entrega los
-- avisos al confirmar, y uno solo por transacción con la misma carga.
CREATE FUNCTION kyc.fn_avisar_notificaciones() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM pg_notify('sc_boveda', json_build_object('tipo', 'avisos', 'cliente_id', NEW.cliente_id)::text);
    RETURN NULL;
END
$$;
COMMENT ON FUNCTION kyc.fn_avisar_notificaciones() IS
    'Avisa por sc_boveda que cambiaron las notificaciones de un cliente (0028): {tipo: avisos, cliente_id}.';

-- Los inicios de sesión, todos: si el dispositivo es nuevo lo decide la vista.
CREATE TRIGGER trg_eventos_autenticacion_avisos AFTER INSERT ON kyc.eventos_autenticacion
    FOR EACH ROW
    WHEN (NEW.evento IN ('INICIO_SESION', 'INICIO_SESION_PASSKEY', 'CONTRASENA_CAMBIADA', 'CONTRASENA_RESTABLECIDA',
                         'RESTABLECIMIENTO_SOLICITADO', 'MFA_ACTIVADO', 'MFA_DESACTIVADO', 'PASSKEY_REGISTRADA',
                         'PASSKEY_REVOCADA', 'CODIGOS_RECUPERACION_GENERADOS', 'CODIGO_RECUPERACION_USADO',
                         'CUENTA_BLOQUEADA', 'SESIONES_REVOCADAS', 'PREFERENCIAS_ACTUALIZADAS',
                         'BENEFICIARIOS_DESIGNADOS', 'W8BEN_CERTIFICADO', 'ACLARACION_SPEI_ABIERTA',
                         'ACLARACION_SPEI_EN_REVISION', 'ACLARACION_SPEI_RESUELTA', 'ACLARACION_SPEI_RECHAZADA'))
    EXECUTE FUNCTION kyc.fn_avisar_notificaciones();

-- Marcar en una pestaña apaga el contador de las demás (y de otros dispositivos).
CREATE FUNCTION kyc.fn_avisar_marcas() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM pg_notify('sc_boveda', json_build_object('tipo', 'avisos', 'cliente_id', m.cliente_id)::text)
       FROM (SELECT DISTINCT cliente_id FROM nuevas) m;
    RETURN NULL;
END
$$;
COMMENT ON FUNCTION kyc.fn_avisar_marcas() IS
    'Avisa por sc_boveda, una vez por cliente y sentencia, que se marcaron notificaciones como leídas (0028).';

CREATE TRIGGER trg_notificaciones_leidas_avisos AFTER INSERT ON kyc.notificaciones_leidas
    REFERENCING NEW TABLE AS nuevas
    FOR EACH STATEMENT EXECUTE FUNCTION kyc.fn_avisar_marcas();

REVOKE ALL ON FUNCTION kyc.fn_avisar_notificaciones() FROM PUBLIC;
REVOKE ALL ON FUNCTION kyc.fn_avisar_marcas() FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 5. Privilegios y RLS
-- -----------------------------------------------------------------------------
-- El cliente lee sus notificaciones y sus marcas; no escribe.
GRANT SELECT ON kyc.v_notificaciones TO sc_cliente;
GRANT SELECT ON kyc.notificaciones_leidas TO sc_cliente, sc_kyc, sc_auditor;
-- sc_kyc marca (sin elegir la hora) y borra las marcas que salieron del horizonte.
GRANT INSERT (cliente_id, notificacion_id, ocurrida_en) ON kyc.notificaciones_leidas TO sc_kyc;
GRANT DELETE ON kyc.notificaciones_leidas TO sc_kyc;
GRANT EXECUTE ON FUNCTION nucleo.cliente_actual() TO sc_kyc;

-- Como en 0011: una política abierta para los roles con privilegios y
-- RESTRICTIVE para quien actúa a nombre de un cliente. sc_kyc solo toca las
-- marcas del cliente de la transacción (sin variable, ninguna).
ALTER TABLE kyc.notificaciones_leidas ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON kyc.notificaciones_leidas USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON kyc.notificaciones_leidas AS RESTRICTIVE FOR ALL TO sc_cliente, sc_kyc
    USING (cliente_id = nucleo.cliente_actual()) WITH CHECK (cliente_id = nucleo.cliente_actual());
-- Nadie desmarca: se borra una marca solo cuando lo marcado salió del horizonte.
CREATE POLICY solo_fuera_del_horizonte ON kyc.notificaciones_leidas AS RESTRICTIVE FOR DELETE TO sc_kyc
    USING (ocurrida_en < now() - kyc.notificaciones_horizonte());
