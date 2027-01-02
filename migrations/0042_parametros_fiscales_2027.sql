-- =============================================================================
--  Synthetic Capital — 0042: parámetros fiscales del ejercicio 2027
-- =============================================================================
--
--  La fila que 0021 pide para cada ejercicio (`kyc.parametros_fiscales`):
--    - retención anual sobre el capital que genera intereses: 0.68 % (LIF 2027,
--      art. 24, DOF 13 de noviembre de 2026; LISR arts. 54 y 135), en por
--      ciento, como las de 2025 (0.50) y 2026 (0.90);
--    - ganancia neta por enajenar acciones en bolsa: 10 % (LISR art. 129);
--    - dividendos de fuente estadounidense: 10 % con un W-8BEN vigente (tratado
--      México–EUA) y 30 % sin él.
--
--  Queda para revisión del asesor fiscal antes de operar con dinero real: la
--  Resolución Miscelánea Fiscal 2027 (regla 3.5.4) y la reglamentación del
--  W-8BEN (Treas. Reg. §1.1441-1).
--
--  Rollback: la tabla es inmutable (0021); una fila publicada no se corrige ni
--  se borra. Ver DEPLOYMENT.md §10.8.
-- =============================================================================

INSERT INTO kyc.parametros_fiscales
    (ejercicio, tasa_retencion_intereses, fundamento_intereses, tasa_ganancia_acciones, fundamento_acciones,
     tasa_dividendos_eua_tratado, tasa_dividendos_eua_sin_w8ben, fundamento_dividendos_eua)
VALUES
    (2027, 0.6800, 'LIF 2027, art. 24; LISR arts. 54 y 135', 10.0000, 'LISR art. 129',
     10.0000, 30.0000,
     'Tratado México–EUA, art. 10(2)(b) (Segundo Protocolo Adicional de 2002); IRC §871(a)(1)(A) y §1441(a)-(b)');
