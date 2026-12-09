-- =============================================================================
--  Synthetic Capital — 0033: la regla completa de la nota para el cliente
--  (riesgo 56) y la retención de ISR de los intereses del plazo fijo
--  (riesgo 31)
-- =============================================================================
--
--  1. La nota para el cliente (`ifpe.nota_neutral`, 0025). La consola de
--     operaciones (0032) rechazaba además lavado, ilícito, terrorismo,
--     sanciones, OFAC, Lista de Personas Bloqueadas, monitoreo y
--     restricciones; la base de datos no (riesgo 56). La regla los suma: la
--     nota de una aclaración (`ck_aclaracion_nota` y la transición, 0025) y el
--     motivo con que un operador rechaza un expediente KYC (0032) ya no los
--     aceptan, por ningún camino.
--     Antes de exigirla, la migración audita lo que el cliente ya lee: las
--     notas de las aclaraciones y los motivos de rechazo que escribió un
--     operador. Si alguno no cumple la regla nueva, no migra y nombra los
--     renglones (sus ids, nunca su texto). La bitácora del personal (0032)
--     solo se cuenta: no la lee el cliente y es inmutable.
--     `ck_aclaracion_nota` se vuelve a crear para que la base de datos revise
--     cada nota existente con la regla nueva.
--  2. La retención de ISR (LISR art. 54; la tasa anual de la LIF de cada
--     ejercicio, `kyc.parametros_fiscales`, 0021). Al pagar el interés de un
--     mutuo, la SOFOM (integrante del sistema financiero) retiene ISR sobre
--     el capital que lo generó:
--         ISR = Σ capital × tasa(ejercicio) / 100 × días(ejercicio) / 365
--     redondeado a 10^-8 (la mitad hacia arriba) y nunca mayor que el
--     interés. Los días del plazo [inicio, vencimiento) se reparten por año
--     calendario. Un año del plazo sin tasa publicada detiene la liquidación
--     (SC_ISR_TASA_NO_PUBLICADA): la tasa nunca se supone.
--     Movimientos nuevos del ledger SOFOM:
--         RETENCION_ISR   -disponible de la cuenta del inversionista (el
--                         interés bruto entró con PAGO_INTERES_MUTUO); el
--                         efectivo se queda en la caja, por enterar al SAT
--         ENTERO_ISR      -caja: el pago al SAT de lo retenido en un periodo
--     y el pasivo `sofom.isr_retenido`, inmutable: un renglón por retención
--     (su movimiento, el contrato, el capital, el interés bruto y el neto y
--     los tramos con su tasa) y uno por entero (su movimiento, el periodo, la
--     referencia del pago y el operador que lo registró). Lo retenido nace
--     solo de su movimiento (un trigger con el cálculo de la base de datos);
--     lo enterado de un periodo nunca excede lo retenido en él.
--  3. La liquidación: el RETORNO_A_IFPE (y su RETORNO_DE_SOFOM, 0007) lleva
--     principal + interés - ISR. Al pasar a LIQUIDADO, el contrato tiene
--     exactamente la retención que la base de datos calcula y lo devuelto a la
--     bóveda cuadra con ella (SC_ISR_SIN_RETENCION). La reserva de la IFPE
--     sigue 1:1: entra a la custodia exactamente lo que se abona al cliente.
--  4. La liquidez: la caja de la SOFOM cubre además el ISR por enterar
--     (`sofom.requerido_liquidez`): el dinero del SAT no se presta ni paga
--     intereses.
--  5. La actividad del cliente (`ifpe.v_actividad`) suma el ISR retenido de
--     cada vencimiento. El cliente lee sus retenciones (RLS); el operador
--     SOFOM y el auditor, el pasivo completo.
--
--  Lo que ya existía no cambia: un contrato liquidado antes de esta
--  migración no tiene retención (el Centro Fiscal la sigue estimando).
--  Rollback: ver DEPLOYMENT.md (migración 0033).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. La nota para el cliente, completa (riesgo 56)
-- -----------------------------------------------------------------------------
-- Las vocales acentuadas van también en mayúscula: ~* las pliega según el
-- locale de la base de datos, y la regla no depende de él.
CREATE OR REPLACE FUNCTION ifpe.nota_neutral(p_nota TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
    SELECT p_nota !~* ('(\maml\M|\mpld\M|\muif\M|\mpep\M|alerta|\malerts?\M|cumplimiento|compliance|sospech|'
                       || 'suspicious|congel|frozen|freez|preventiv|investig|riesgo|\mrisks?\M|retenid|inusual|'
                       || 'lavado|launder|il+[iíÍ]cit|terroris|sanci[oóÓ]n|sanciones|sanction|\mofac\M|'
                       || 'personas\s+bloqueadas|blocked\s+persons?|\mlpb\M|monitore|monitoring|restric|restring)')
$$;
COMMENT ON FUNCTION ifpe.nota_neutral(TEXT) IS
    'Verdadero si el texto para el cliente no nombra la prevención de lavado de dinero, en español ni en inglés '
    '(0025; completa en 0033: la misma lista que la consola de operaciones).';

-- La auditoría: lo que el cliente ya lee cumple la regla nueva, o no se migra.
DO $$
DECLARE
    v_aclaraciones TEXT;
    v_expedientes  TEXT;
    v_n_aclaraciones BIGINT;
    v_n_expedientes  BIGINT;
    v_n_pasos        BIGINT;
BEGIN
    SELECT count(*), string_agg(id::text, ', ' ORDER BY id)
      INTO v_n_aclaraciones, v_aclaraciones
      FROM ifpe.aclaraciones_spei
     WHERE nota_resolucion IS NOT NULL AND NOT ifpe.nota_neutral(nota_resolucion);
    -- El motivo vigente de un expediente RECHAZADO que escribió un operador
    -- (0032 solo revisa los suyos: el proveedor biométrico usa textos fijos).
    SELECT count(*), string_agg(p.cliente_id::text, ', ' ORDER BY p.cliente_id)
      INTO v_n_expedientes, v_expedientes
      FROM kyc.kyc_perfiles p
     WHERE p.estado_kyc = 'RECHAZADO' AND p.motivo_rechazo IS NOT NULL AND NOT ifpe.nota_neutral(p.motivo_rechazo)
       AND EXISTS (SELECT 1 FROM kyc.kyc_historial h
                    WHERE h.cliente_id = p.cliente_id AND h.estado_nuevo = 'RECHAZADO'
                      AND h.operador_id IS NOT NULL AND h.motivo = p.motivo_rechazo);
    SELECT count(*) INTO v_n_pasos
      FROM ifpe.aclaraciones_pasos WHERE nota IS NOT NULL AND NOT ifpe.nota_neutral(nota);
    RAISE NOTICE 'Auditoría de la nota neutral (0033): % notas de aclaraciones, % motivos de rechazo de un operador y % notas de la bitácora del personal no cumplen la regla nueva',
        v_n_aclaraciones, v_n_expedientes, v_n_pasos;
    IF v_n_aclaraciones > 0 OR v_n_expedientes > 0 THEN
        RAISE EXCEPTION 'SC_NOTA_NO_NEUTRAL: textos que el cliente lee no cumplen la regla nueva: aclaraciones [%]; expedientes KYC [%]. Neutralizarlos antes de migrar (DEPLOYMENT.md, migración 0033)',
            coalesce(v_aclaraciones, ''), coalesce(v_expedientes, '');
    END IF;
END
$$;

-- La base de datos revisa cada nota existente con la regla nueva.
ALTER TABLE ifpe.aclaraciones_spei DROP CONSTRAINT ck_aclaracion_nota;
ALTER TABLE ifpe.aclaraciones_spei ADD CONSTRAINT ck_aclaracion_nota
    CHECK (char_length(nota_resolucion) BETWEEN 10 AND 500 AND ifpe.nota_neutral(nota_resolucion));

-- -----------------------------------------------------------------------------
-- 2. Los tramos y la retención (LISR art. 54)
-- -----------------------------------------------------------------------------
-- Los días del plazo [inicio, inicio + plazo) por año calendario, cada uno con
-- la tasa de su ejercicio: [{"ejercicio", "dias", "tasa", "publicada"}].
-- Estricto (la liquidación): un año sin tasa publicada es un error. No
-- estricto (la proyección de un contrato vigente): ese año usa la última tasa
-- publicada antes de él (o, sin ninguna, la primera después) con
-- "publicada": false. SECURITY DEFINER: el puente no lee el esquema kyc.
CREATE FUNCTION sofom.isr_tramos(p_inicio DATE, p_plazo_dias INTEGER, p_estricto BOOLEAN DEFAULT true) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_fin       DATE;
    v_desde     DATE := p_inicio;
    v_hasta     DATE;
    v_anio      INTEGER;
    v_tasa      NUMERIC(6, 4);
    v_publicada BOOLEAN;
    v_tramos    JSONB := '[]';
BEGIN
    IF p_inicio IS NULL OR p_plazo_dias IS NULL OR p_plazo_dias < 1 OR p_estricto IS NULL THEN
        RAISE EXCEPTION 'SC_ISR_PLAZO_INVALIDO: el plazo de la retención no es válido (inicio %, % días)', p_inicio, p_plazo_dias
            USING ERRCODE = 'check_violation';
    END IF;
    v_fin := p_inicio + p_plazo_dias;
    WHILE v_desde < v_fin LOOP
        v_anio  := extract(year FROM v_desde)::integer;
        v_hasta := least(v_fin, make_date(v_anio + 1, 1, 1));
        SELECT tasa_retencion_intereses INTO v_tasa FROM kyc.parametros_fiscales WHERE ejercicio = v_anio;
        v_publicada := FOUND;
        IF NOT v_publicada THEN
            IF p_estricto THEN
                RAISE EXCEPTION 'SC_ISR_TASA_NO_PUBLICADA: no hay tasa de retención de ISR para el ejercicio % (LIF; LISR art. 54); se carga con una migración antes de liquidar',
                    v_anio
                    USING ERRCODE = 'check_violation';
            END IF;
            SELECT tasa_retencion_intereses INTO v_tasa FROM kyc.parametros_fiscales
             ORDER BY (ejercicio > v_anio), abs(ejercicio - v_anio) LIMIT 1;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'SC_ISR_TASA_NO_PUBLICADA: no hay ninguna tasa de retención de ISR publicada'
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;
        v_tramos := v_tramos || jsonb_build_array(jsonb_build_object(
            'ejercicio', v_anio, 'dias', v_hasta - v_desde, 'tasa', v_tasa, 'publicada', v_publicada));
        v_desde := v_hasta;
    END LOOP;
    RETURN v_tramos;
END
$$;
COMMENT ON FUNCTION sofom.isr_tramos(DATE, INTEGER, BOOLEAN) IS
    'Los días de un plazo por ejercicio con la tasa de retención de ISR de cada uno (LISR art. 54; 0033). '
    'Estricto: un ejercicio sin tasa publicada es SC_ISR_TASA_NO_PUBLICADA.';

-- La retención en aritmética entera: capital en 10^-8, tasa en 10^-4 de por
-- ciento; Σ capital × tasa × días / (100 × 365), a 10^-8 con la mitad hacia
-- arriba, y nunca mayor que el interés. backend/src/sofom/isr.rs hace la
-- misma cuenta.
CREATE FUNCTION sofom.isr_retencion(p_capital NUMERIC, p_tramos JSONB, p_interes NUMERIC) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
    SELECT least(p_interes,
                 div(coalesce(sum(round(p_capital * 100000000) * round((t ->> 'tasa')::numeric * 10000)
                                  * (t ->> 'dias')::integer), 0) + 182500000,
                     365000000) * 0.00000001)
      FROM jsonb_array_elements(p_tramos) t
$$;
COMMENT ON FUNCTION sofom.isr_retencion(NUMERIC, JSONB, NUMERIC) IS
    'ISR a retener sobre un capital por sus tramos (sofom.isr_tramos): a 10^-8, sin exceder el interés (0033).';

-- -----------------------------------------------------------------------------
-- 3. Los movimientos del ledger SOFOM
-- -----------------------------------------------------------------------------
ALTER TABLE sofom.transacciones DROP CONSTRAINT transacciones_tipo_check;
ALTER TABLE sofom.transacciones ADD CONSTRAINT transacciones_tipo_check CHECK (tipo IN (
    'APORTACION_MUTUO',   -- efectivo llega de la IFPE: +caja, +bloqueado
    'VENCIMIENTO_MUTUO',  -- bloqueado -> disponible
    'PAGO_INTERES_MUTUO', -- +disponible (gasto de la SOFOM; el efectivo sale de caja en RETORNO_A_IFPE)
    'RETORNO_A_IFPE',     -- -caja, -disponible (efectivo regresa a la IFPE)
    'DESEMBOLSO_CREDITO', -- -caja, +cartera
    'COBRO_CREDITO',      -- +caja, -cartera (principal y/o intereses)
    'APORTACION_CAPITAL', -- +caja (capital propio de la SOFOM)
    'RETENCION_ISR',      -- -disponible: el ISR del interés queda en caja, por enterar (0033)
    'ENTERO_ISR'          -- -caja: el ISR retenido se paga al SAT (0033)
));

ALTER TABLE sofom.transacciones DROP CONSTRAINT ck_sofom_tx_forma;
ALTER TABLE sofom.transacciones ADD CONSTRAINT ck_sofom_tx_forma CHECK (
    (tipo = 'APORTACION_MUTUO'   AND cuenta_id IS NOT NULL AND contrato_id IS NOT NULL AND caja_id IS NOT NULL
                                 AND credito_id IS NULL AND ref_movimiento_espejo IS NOT NULL) OR
    (tipo = 'VENCIMIENTO_MUTUO'  AND cuenta_id IS NOT NULL AND contrato_id IS NOT NULL AND caja_id IS NULL
                                 AND credito_id IS NULL) OR
    (tipo = 'PAGO_INTERES_MUTUO' AND cuenta_id IS NOT NULL AND contrato_id IS NOT NULL AND caja_id IS NOT NULL
                                 AND credito_id IS NULL) OR
    (tipo = 'RETORNO_A_IFPE'     AND cuenta_id IS NOT NULL AND caja_id IS NOT NULL
                                 AND credito_id IS NULL AND ref_movimiento_espejo IS NOT NULL) OR
    (tipo IN ('DESEMBOLSO_CREDITO', 'COBRO_CREDITO')
                                 AND credito_id IS NOT NULL AND caja_id IS NOT NULL
                                 AND cuenta_id IS NULL AND contrato_id IS NULL) OR
    (tipo = 'APORTACION_CAPITAL' AND caja_id IS NOT NULL
                                 AND cuenta_id IS NULL AND contrato_id IS NULL AND credito_id IS NULL
                                 AND ref_movimiento_espejo IS NULL) OR
    (tipo = 'RETENCION_ISR'      AND cuenta_id IS NOT NULL AND contrato_id IS NOT NULL
                                 AND caja_id IS NULL AND credito_id IS NULL AND ref_movimiento_espejo IS NULL) OR
    (tipo = 'ENTERO_ISR'         AND caja_id IS NOT NULL
                                 AND cuenta_id IS NULL AND contrato_id IS NULL AND credito_id IS NULL
                                 AND ref_movimiento_espejo IS NULL)
);

-- Efecto de cada tipo de movimiento SOFOM en las sombras (0004), con los dos nuevos.
CREATE OR REPLACE FUNCTION sofom.fn_aplicar_tx_a_sombras() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    CASE NEW.tipo
        WHEN 'APORTACION_MUTUO' THEN
            PERFORM nucleo.mover_sombra('sofom.cuentas', NEW.cuenta_id, 0, NEW.monto);
            PERFORM nucleo.mover_sombra('sofom.caja', NEW.caja_id, NEW.monto);
        WHEN 'VENCIMIENTO_MUTUO' THEN
            PERFORM nucleo.mover_sombra('sofom.cuentas', NEW.cuenta_id, NEW.monto, -NEW.monto);
        WHEN 'PAGO_INTERES_MUTUO' THEN
            PERFORM nucleo.mover_sombra('sofom.cuentas', NEW.cuenta_id, NEW.monto, 0);
        WHEN 'RETORNO_A_IFPE' THEN
            PERFORM nucleo.mover_sombra('sofom.cuentas', NEW.cuenta_id, -NEW.monto, 0);
            PERFORM nucleo.mover_sombra('sofom.caja', NEW.caja_id, -NEW.monto);
        WHEN 'DESEMBOLSO_CREDITO' THEN
            PERFORM nucleo.mover_sombra('sofom.caja', NEW.caja_id, -NEW.monto);
            PERFORM nucleo.mover_sombra('sofom.creditos', NEW.credito_id, NEW.monto);
        WHEN 'COBRO_CREDITO', 'APORTACION_CAPITAL' THEN
            PERFORM nucleo.mover_sombra('sofom.caja', NEW.caja_id, NEW.monto);
        WHEN 'RETENCION_ISR' THEN
            PERFORM nucleo.mover_sombra('sofom.cuentas', NEW.cuenta_id, -NEW.monto, 0);
        WHEN 'ENTERO_ISR' THEN
            PERFORM nucleo.mover_sombra('sofom.caja', NEW.caja_id, -NEW.monto);
    END CASE;
    RETURN NULL;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. El pasivo: `sofom.isr_retenido`
-- -----------------------------------------------------------------------------
CREATE TABLE sofom.isr_retenido (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tipo           TEXT NOT NULL CONSTRAINT ck_isr_tipo CHECK (tipo IN ('RETENCION', 'ENTERO')),
    -- El movimiento del ledger SOFOM (RETENCION_ISR o ENTERO_ISR) con su hash.
    transaccion_id UUID NOT NULL UNIQUE REFERENCES sofom.transacciones (id) ON DELETE RESTRICT,
    -- El mes del pasivo (CDMX): el de la retención, o el que el entero paga.
    periodo        CHAR(7) NOT NULL CONSTRAINT ck_isr_periodo CHECK (periodo ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
    monto          NUMERIC(18, 8) NOT NULL CONSTRAINT ck_isr_monto CHECK (monto > 0),
    -- La retención: el contrato (una por contrato), su titular, el capital,
    -- el interés bruto y el neto (lo que se abonó) y los tramos con su tasa.
    contrato_id    UUID UNIQUE REFERENCES sofom.contratos_mutuo (id) ON DELETE RESTRICT,
    cliente_id     UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    capital        NUMERIC(18, 8),
    interes_bruto  NUMERIC(18, 8),
    interes_neto   NUMERIC(18, 8),
    tramos         JSONB,
    -- El entero: la referencia del pago al SAT y el operador que lo registró.
    referencia_sat TEXT,
    operador_id    UUID REFERENCES kyc.clientes (id) ON DELETE RESTRICT,
    creado_en      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT ck_isr_forma CHECK (
        (tipo = 'RETENCION' AND contrato_id IS NOT NULL AND cliente_id IS NOT NULL AND capital > 0
                            AND interes_bruto >= monto AND interes_neto = interes_bruto - monto
                            AND jsonb_typeof(tramos) = 'array'
                            AND referencia_sat IS NULL AND operador_id IS NULL) OR
        (tipo = 'ENTERO'    AND contrato_id IS NULL AND cliente_id IS NULL AND capital IS NULL
                            AND interes_bruto IS NULL AND interes_neto IS NULL AND tramos IS NULL
                            AND referencia_sat ~ '^[A-Za-z0-9-]{6,40}$' AND operador_id IS NOT NULL)
    )
);
CREATE INDEX ix_isr_retenido_periodo ON sofom.isr_retenido (periodo, tipo);
CREATE INDEX ix_isr_retenido_cliente ON sofom.isr_retenido (cliente_id, creado_en) WHERE cliente_id IS NOT NULL;
CREATE TRIGGER trg_isr_retenido_inmutable BEFORE UPDATE OR DELETE ON sofom.isr_retenido
    FOR EACH ROW EXECUTE FUNCTION nucleo.fn_ledger_inmutable();
CREATE TRIGGER trg_isr_retenido_no_truncate BEFORE TRUNCATE ON sofom.isr_retenido
    FOR EACH STATEMENT EXECUTE FUNCTION nucleo.fn_ledger_inmutable();

COMMENT ON TABLE sofom.isr_retenido IS
    'El ISR retenido de los intereses de los mutuos (LISR art. 54) y sus enteros al SAT (0033): un pasivo inmutable; '
    'cada renglón tiene su movimiento RETENCION_ISR o ENTERO_ISR en el ledger SOFOM.';

-- Lo retenido nace de su movimiento: la base de datos hace su propio cálculo
-- y lo exige al centavo de 10^-8. Va después de PAGO_INTERES_MUTUO y antes
-- del RETORNO_A_IFPE de la liquidación (el contrato está VENCIDO).
CREATE FUNCTION sofom.fn_registrar_retencion_isr() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    c        sofom.contratos_mutuo;
    v_tramos JSONB;
    v_isr    NUMERIC;
BEGIN
    SELECT * INTO c FROM sofom.contratos_mutuo WHERE id = NEW.contrato_id;
    IF c.id IS NULL OR c.cuenta_sofom_id <> NEW.cuenta_id OR c.estado <> 'VENCIDO' OR c.interes_pagado <= 0 THEN
        RAISE EXCEPTION 'SC_ISR_RETENCION_INVALIDA: la retención % no es de un mutuo vencido con interés de esa cuenta', NEW.id;
    END IF;
    v_tramos := sofom.isr_tramos(c.fecha_inicio, c.plazo_dias, true);
    v_isr := sofom.isr_retencion(c.principal, v_tramos, c.interes_pagado);
    IF NEW.monto <> v_isr THEN
        RAISE EXCEPTION 'SC_ISR_RETENCION_INVALIDA: la retención del mutuo folio % es % y no %', c.folio, v_isr, NEW.monto;
    END IF;
    INSERT INTO sofom.isr_retenido (tipo, transaccion_id, periodo, monto, contrato_id, cliente_id, capital,
                                    interes_bruto, interes_neto, tramos, creado_en)
    VALUES ('RETENCION', NEW.id, to_char(NEW.creado_en AT TIME ZONE 'America/Mexico_City', 'YYYY-MM'), NEW.monto,
            c.id, c.cliente_id, c.principal, c.interes_pagado, c.interes_pagado - NEW.monto, v_tramos, NEW.creado_en);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_sofom_tx_retencion_isr AFTER INSERT ON sofom.transacciones
    FOR EACH ROW WHEN (NEW.tipo = 'RETENCION_ISR')
    EXECUTE FUNCTION sofom.fn_registrar_retencion_isr();

-- Cada renglón del pasivo, validado: una retención solo la escribe el trigger
-- de su movimiento; un entero corresponde a su movimiento ENTERO_ISR, lo
-- registra un OPERADOR declarado (0032) y no excede lo retenido en su periodo
-- menos lo ya enterado (la caja serializa dos enteros: ambos la mueven).
CREATE FUNCTION sofom.fn_validar_isr_retenido() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    t          sofom.transacciones;
    v_operador UUID;
    v_retenido NUMERIC(20, 8);
    v_enterado NUMERIC(20, 8);
BEGIN
    IF NEW.tipo = 'RETENCION' THEN
        IF pg_trigger_depth() < 2 THEN
            RAISE EXCEPTION 'SC_ISR_RETENCION_DIRECTA: una retención de ISR solo nace de su movimiento RETENCION_ISR';
        END IF;
        RETURN NEW;
    END IF;
    SELECT * INTO t FROM sofom.transacciones WHERE id = NEW.transaccion_id;
    IF t.id IS NULL OR t.tipo <> 'ENTERO_ISR' OR t.monto <> NEW.monto THEN
        RAISE EXCEPTION 'SC_ISR_ENTERO_INCOHERENTE: el entero no corresponde a un movimiento ENTERO_ISR por %', NEW.monto;
    END IF;
    v_operador := ifpe.operador_declarado();
    IF v_operador IS NULL THEN
        RAISE EXCEPTION 'SC_ISR_ENTERO_SIN_OPERADOR: el entero de ISR del periodo % exige un OPERADOR declarado', NEW.periodo;
    END IF;
    SELECT coalesce(sum(monto) FILTER (WHERE tipo = 'RETENCION'), 0), coalesce(sum(monto) FILTER (WHERE tipo = 'ENTERO'), 0)
      INTO v_retenido, v_enterado
      FROM sofom.isr_retenido WHERE periodo = NEW.periodo;
    IF v_enterado + NEW.monto > v_retenido THEN
        RAISE EXCEPTION 'SC_ISR_ENTERO_EXCEDE: el periodo % retuvo % y ya enteró %; % excede lo que queda por enterar',
            NEW.periodo, v_retenido, v_enterado, NEW.monto
            USING ERRCODE = 'check_violation';
    END IF;
    NEW.operador_id := v_operador;
    NEW.creado_en   := t.creado_en;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_isr_retenido_validar BEFORE INSERT ON sofom.isr_retenido
    FOR EACH ROW EXECUTE FUNCTION sofom.fn_validar_isr_retenido();

-- Todo ENTERO_ISR tiene su entero en el pasivo, en la misma transacción.
CREATE FUNCTION sofom.fn_verificar_entero_isr() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM sofom.isr_retenido
                    WHERE transaccion_id = NEW.id AND tipo = 'ENTERO' AND monto = NEW.monto) THEN
        RAISE EXCEPTION 'SC_ISR_ENTERO_SIN_REGISTRO: el movimiento ENTERO_ISR % no tiene su entero en sofom.isr_retenido', NEW.id;
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_sofom_tx_entero_isr
    AFTER INSERT ON sofom.transacciones
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.tipo = 'ENTERO_ISR')
    EXECUTE FUNCTION sofom.fn_verificar_entero_isr();

-- Al pasar a LIQUIDADO, el contrato tiene exactamente su retención y la
-- bóveda recibió principal + interés - ISR (estricto: sin la tasa de un año
-- del plazo, no se liquida; sin interés no hay retención ni tasa que buscar).
CREATE FUNCTION sofom.fn_verificar_liquidacion_neta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_esperada NUMERIC := 0;
    v_retenida NUMERIC(20, 8);
    v_devuelto NUMERIC(20, 8);
BEGIN
    IF NEW.interes_pagado > 0 THEN
        v_esperada := sofom.isr_retencion(NEW.principal, sofom.isr_tramos(NEW.fecha_inicio, NEW.plazo_dias, true),
                                          NEW.interes_pagado);
    END IF;
    SELECT coalesce(sum(monto), 0) INTO v_retenida
      FROM sofom.isr_retenido WHERE contrato_id = NEW.id AND tipo = 'RETENCION';
    SELECT coalesce(sum(monto), 0) INTO v_devuelto
      FROM sofom.transacciones WHERE contrato_id = NEW.id AND tipo = 'RETORNO_A_IFPE';
    IF v_retenida <> v_esperada OR v_devuelto <> NEW.principal + NEW.interes_pagado - v_retenida THEN
        RAISE EXCEPTION 'SC_ISR_SIN_RETENCION: el mutuo folio % se liquida con % de ISR retenido (debe ser %) y % devuelto a la bóveda (debe ser %)',
            NEW.folio, v_retenida, v_esperada, v_devuelto, NEW.principal + NEW.interes_pagado - v_esperada;
    END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER trg_mutuo_liquidacion_neta
    AFTER UPDATE OF estado ON sofom.contratos_mutuo
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.estado = 'LIQUIDADO' AND OLD.estado <> 'LIQUIDADO')
    EXECUTE FUNCTION sofom.fn_verificar_liquidacion_neta();

-- Lo que queda por enterar, por periodo (la consola y el auditor).
CREATE VIEW sofom.v_isr_por_enterar WITH (security_invoker = true) AS
SELECT periodo,
       coalesce(sum(monto) FILTER (WHERE tipo = 'RETENCION'), 0) AS retenido,
       coalesce(sum(monto) FILTER (WHERE tipo = 'ENTERO'), 0) AS enterado,
       coalesce(sum(monto) FILTER (WHERE tipo = 'RETENCION'), 0)
           - coalesce(sum(monto) FILTER (WHERE tipo = 'ENTERO'), 0) AS por_enterar,
       count(*) FILTER (WHERE tipo = 'RETENCION') AS retenciones,
       count(*) FILTER (WHERE tipo = 'ENTERO') AS enteros
  FROM sofom.isr_retenido
 GROUP BY periodo;
COMMENT ON VIEW sofom.v_isr_por_enterar IS
    'ISR retenido, enterado y por enterar de cada periodo (0033); security_invoker.';

-- -----------------------------------------------------------------------------
-- 5. La liquidez: la caja cubre también el ISR por enterar
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sofom.requerido_liquidez(excluir_contrato UUID DEFAULT NULL) RETURNS NUMERIC
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT (SELECT coalesce(sum(principal), 0) FROM sofom.contratos_mutuo
             WHERE estado = 'VIGENTE' AND id IS DISTINCT FROM excluir_contrato)
         - (SELECT coalesce(sum(saldo_insoluto), 0) FROM sofom.creditos WHERE estado IN ('VIGENTE', 'VENCIDO'))
         + (SELECT coalesce(sum(CASE tipo WHEN 'RETENCION' THEN monto ELSE -monto END), 0) FROM sofom.isr_retenido)
$$;
COMMENT ON FUNCTION sofom.requerido_liquidez(UUID) IS
    'Efectivo que la caja SOFOM debe tener: el principal no prestado de los mutuos vigentes más el ISR retenido '
    'por enterar (0004; 0033).';

-- -----------------------------------------------------------------------------
-- 6. La actividad del cliente con el ISR retenido de cada vencimiento
-- -----------------------------------------------------------------------------
--   RENDIMIENTO   VENCIMIENTO_PLAZO   ENTRADA   el monto es lo abonado (principal + interés - ISR); isr, el
--                                               ISR que la SOFOM retuvo del interés (NULL antes de 0033)
-- La columna se llama `isr`: la actividad nunca dice «retención» (0029, aviso indebido: en la bóveda,
-- una retención es otra cosa).
CREATE OR REPLACE VIEW ifpe.v_actividad WITH (security_invoker = true) AS
SELECT x.cliente_id, x.id, x.secuencia, x.ocurrida_en, x.categoria, x.tipo, x.sentido, x.monto,
       x.ticker, x.nombre_activo, x.cantidad, x.precio, x.tipo_orden, x.orden_id,
       x.contraparte, x.banco, x.cuenta, x.spei_id, x.folio_plazo, x.plazo_dias, x.tasa_anual, x.vence_el,
       x.principal, x.interes,
       x.divisa, x.monto_divisa, x.tasa_cambio, x.conversion_id,
       x.isr
  FROM (
    -- Lo que sale de la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en AS ocurrida_en,
           CASE t.tipo WHEN 'COMPRA_MERCADO' THEN 'OPERACIONES' WHEN 'COMPRA_DIVISAS' THEN 'OPERACIONES'
                       WHEN 'TRASPASO_A_SOFOM' THEN 'RENDIMIENTO' ELSE 'RETIROS' END AS categoria,
           CASE t.tipo
               WHEN 'RETIRO' THEN CASE WHEN so.id IS NOT NULL AND so.cuenta_vinculada_id IS NULL THEN 'PAGO'
                                       ELSE 'RETIRO' END
               WHEN 'TRANSFERENCIA' THEN 'TRANSFERENCIA_ENVIADA'
               WHEN 'COMPRA_MERCADO' THEN 'COMPRA'
               WHEN 'COMPRA_DIVISAS' THEN 'CAMBIO_A_USD'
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
           NULL::numeric AS interes,
           cv.moneda::text AS divisa, cv.monto_usd AS monto_divisa, cv.tasa AS tasa_cambio, cv.id AS conversion_id,
           NULL::numeric AS isr
      FROM ifpe.cuentas c
      JOIN ifpe.transacciones t ON t.cuenta_origen_id = c.id
      LEFT JOIN ifpe.spei_outbound so ON t.tipo = 'RETIRO' AND so.tx_retiro_id = t.id
      LEFT JOIN mercado.ordenes o ON t.tipo = 'COMPRA_MERCADO' AND o.tx_ifpe_id = t.id
      LEFT JOIN mercado.activos a ON a.ticker = o.ticker
      LEFT JOIN mercado.ordenes_pendientes p ON p.orden_ejecutada_id = o.id
      LEFT JOIN mercado.eventos_plan e ON e.orden_id = o.id AND e.evento = 'EJECUTADO'
      LEFT JOIN sofom.contratos_mutuo m ON t.tipo = 'TRASPASO_A_SOFOM' AND m.tx_aportacion_ifpe_id = t.id
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'COMPRA_DIVISAS' AND cv.tx_ifpe_id = t.id
     WHERE t.tipo IN ('RETIRO', 'TRANSFERENCIA', 'COMPRA_MERCADO', 'TRASPASO_A_SOFOM', 'COMPRA_DIVISAS')
    UNION ALL
    -- Lo que entra a la bóveda.
    SELECT c.cliente_id, t.id, t.secuencia, t.creado_en,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIROS'
                WHEN t.tipo IN ('DEPOSITO', 'TRANSFERENCIA') THEN 'DEPOSITOS'
                WHEN t.tipo IN ('VENTA_MERCADO', 'VENTA_DIVISAS') THEN 'OPERACIONES'
                ELSE 'RENDIMIENTO' END,
           CASE WHEN t.tipo = 'DEPOSITO' AND sr.id IS NOT NULL THEN 'RETIRO_DEVUELTO'
                WHEN t.tipo = 'DEPOSITO' THEN 'DEPOSITO'
                WHEN t.tipo = 'TRANSFERENCIA' THEN 'TRANSFERENCIA_RECIBIDA'
                WHEN t.tipo = 'VENTA_MERCADO' THEN 'VENTA'
                WHEN t.tipo = 'VENTA_DIVISAS' THEN 'CAMBIO_A_MXN'
                ELSE 'VENCIMIENTO_PLAZO' END,
           'ENTRADA', t.monto,
           o.ticker, a.nombre, o.cantidad, o.precio,
           CASE WHEN o.id IS NULL THEN NULL WHEN p.id IS NOT NULL THEN p.tipo WHEN e.plan_id IS NOT NULL THEN 'PLAN'
                ELSE 'MERCADO' END,
           o.id,
           coalesce(si.nombre_ordenante, sr.beneficiario_nombre),
           coalesce(right(si.institucion_emisora::text, 3), sr.banco_receptor::text),
           coalesce(right(si.cuenta_ordenante, 4), right(sr.beneficiario_clabe::text, 4)), coalesce(si.id, sr.id),
           m.folio, m.plazo_dias, m.tasa_anual, m.fecha_vencimiento, m.principal, m.interes_pagado,
           cv.moneda::text, cv.monto_usd, cv.tasa, cv.id, ir.monto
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
      LEFT JOIN sofom.isr_retenido ir ON ir.contrato_id = m.id AND ir.tipo = 'RETENCION'
      LEFT JOIN ifpe.conversiones_divisas cv ON t.tipo = 'VENTA_DIVISAS' AND cv.tx_ifpe_id = t.id
     WHERE t.tipo IN ('DEPOSITO', 'TRANSFERENCIA', 'VENTA_MERCADO', 'RETORNO_DE_SOFOM', 'VENTA_DIVISAS')
  ) x;

COMMENT ON VIEW ifpe.v_actividad IS
    'Actividad financiera del cliente (0029, 0030, 0033): cada movimiento de dinero de su bóveda, con su SPEI, orden, '
    'contrato, conversión de divisas o ISR retenido del vencimiento; security_invoker. Sin los apartados de saldo, '
    'compromisos de órdenes ni conceptos libres (aviso indebido).';

-- -----------------------------------------------------------------------------
-- 7. Privilegios y RLS
-- -----------------------------------------------------------------------------
ALTER TABLE sofom.isr_retenido ENABLE ROW LEVEL SECURITY;
CREATE POLICY por_privilegios ON sofom.isr_retenido USING (true) WITH CHECK (true);
CREATE POLICY solo_del_cliente ON sofom.isr_retenido AS RESTRICTIVE FOR ALL TO sc_cliente
    USING (cliente_id = nucleo.cliente_actual());

REVOKE ALL ON sofom.isr_retenido, sofom.v_isr_por_enterar FROM PUBLIC;
-- El puente lee la retención que su liquidación escribió (el trigger la inserta).
GRANT SELECT ON sofom.isr_retenido TO sc_puente, sc_sofom, sc_auditor, sc_cliente;
-- El operador SOFOM registra los enteros; nada más del renglón es suyo.
GRANT INSERT (tipo, transaccion_id, periodo, monto, referencia_sat) ON sofom.isr_retenido TO sc_sofom;
GRANT SELECT ON sofom.v_isr_por_enterar TO sc_sofom, sc_auditor;

REVOKE ALL ON FUNCTION sofom.isr_tramos(DATE, INTEGER, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sofom.isr_tramos(DATE, INTEGER, BOOLEAN) TO sc_puente, sc_sofom, sc_auditor, sc_cliente;
REVOKE ALL ON FUNCTION sofom.fn_registrar_retencion_isr() FROM PUBLIC;
REVOKE ALL ON FUNCTION sofom.fn_validar_isr_retenido() FROM PUBLIC;
REVOKE ALL ON FUNCTION sofom.fn_verificar_entero_isr() FROM PUBLIC;
REVOKE ALL ON FUNCTION sofom.fn_verificar_liquidacion_neta() FROM PUBLIC;
