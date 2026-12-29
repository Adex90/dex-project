-- =============================================================================
--  Para las pruebas anteriores a 0040: sus datos de prueba son pagos sin sesión y
--  notas de texto libre, que 0040 ya no acepta. Aquí se les da lo que hoy les
--  daría el backend, sin tocar ninguna regla: la sesión de quien paga, con su
--  ventana de verificación reforzada, y una plantilla con el texto de la nota.
--
--  Se incluye con \ir justo después del BEGIN de cada archivo; se deshace con su
--  ROLLBACK. Las reglas de 0040 las prueba backend/tests/endurecimiento.rs.
-- =============================================================================
CREATE FUNCTION nucleo.prueba_sesion_de_pago() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_cliente UUID;
    v_sesion  UUID;
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'spei_outbound', 'pagos_oro_spei' THEN v_cliente := NEW.cliente_id;
        WHEN 'transferencias_oro' THEN v_cliente := NEW.cliente_origen_id;
        ELSE SELECT cliente_id INTO v_cliente FROM ifpe.cuentas WHERE id = NEW.cuenta_origen_id;
    END CASE;
    IF NEW.sesion_id IS NOT NULL OR v_cliente IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT id INTO v_sesion FROM kyc.sesiones
     WHERE cliente_id = v_cliente AND dispositivo = 'Pruebas 0040' AND kyc.sesion_con_ventana(v_cliente, id) LIMIT 1;
    IF v_sesion IS NULL THEN
        INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo)
        VALUES (gen_random_uuid(), v_cliente, now() + interval '60 minutes', false, 'Pruebas 0040') RETURNING id INTO v_sesion;
        UPDATE kyc.sesiones SET step_up_valido_hasta = now() WHERE id = v_sesion;
    END IF;
    NEW.sesion_id := v_sesion;
    RETURN NEW;
END
$$;
CREATE TRIGGER aaa_prueba_sesion BEFORE INSERT ON ifpe.spei_outbound
    FOR EACH ROW EXECUTE FUNCTION nucleo.prueba_sesion_de_pago();
CREATE TRIGGER aaa_prueba_sesion BEFORE INSERT ON ifpe.pagos_oro_spei
    FOR EACH ROW EXECUTE FUNCTION nucleo.prueba_sesion_de_pago();
CREATE TRIGGER aaa_prueba_sesion BEFORE INSERT ON ifpe.transferencias_oro
    FOR EACH ROW EXECUTE FUNCTION nucleo.prueba_sesion_de_pago();
CREATE TRIGGER aaa_prueba_sesion BEFORE INSERT ON ifpe.transacciones
    FOR EACH ROW WHEN (NEW.tipo = 'TRANSFERENCIA') EXECUTE FUNCTION nucleo.prueba_sesion_de_pago();

CREATE FUNCTION ifpe.prueba_plantilla_de_nota() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_texto TEXT := btrim(NEW.nota_resolucion);
BEGIN
    NEW.plantilla_nota := NULL;
    IF char_length(v_texto) BETWEEN 10 AND 500 AND ifpe.nota_neutral(v_texto) THEN
        SELECT codigo INTO NEW.plantilla_nota FROM ifpe.plantillas_nota WHERE texto = v_texto;
        IF NEW.plantilla_nota IS NULL THEN
            INSERT INTO ifpe.plantillas_nota (codigo, texto, aprobada_por)
            VALUES ('PRUEBA_' || translate(left(md5(v_texto), 20), '0123456789abcdef', 'ABCDEFGHIJKLMNOP'), v_texto, NEW.cliente_id)
            RETURNING codigo INTO NEW.plantilla_nota;
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER aaa_prueba_plantilla BEFORE UPDATE ON ifpe.aclaraciones_spei
    FOR EACH ROW WHEN (NEW.nota_resolucion IS DISTINCT FROM OLD.nota_resolucion
                       AND NEW.plantilla_nota IS NOT DISTINCT FROM OLD.plantilla_nota)
    EXECUTE FUNCTION ifpe.prueba_plantilla_de_nota();
