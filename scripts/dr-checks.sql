-- The checks of a restored copy (scripts/dr-drill.sh, as a superuser). Read only: what it
-- creates is temporary. Any failure is an error with its reason.
--   :manifest_lines  text of the manifest taken before the dump, or empty
\set ON_ERROR_STOP on
SET client_min_messages = warning;
SET bytea_output = 'hex';

-- 1. The manifest: each fact of the source is in the copy.
CREATE TEMP TABLE esperado (linea text);
INSERT INTO esperado SELECT l FROM regexp_split_to_table(:'manifest_lines', E'\n') l WHERE l <> '';
CREATE TEMP TABLE faltan AS
SELECT e.linea FROM esperado e
 WHERE NOT CASE split_part(e.linea, '|', 1)
     -- Sequence 0 is the genesis hash of an empty ledger.
     WHEN 'ledger_ifpe' THEN split_part(e.linea, '|', 2) = '0' OR EXISTS (
         SELECT 1 FROM ifpe.transacciones t
          WHERE t.secuencia = split_part(e.linea, '|', 2)::bigint AND t.tx_hash = split_part(e.linea, '|', 3))
     WHEN 'ledger_oro' THEN split_part(e.linea, '|', 2) = '0' OR EXISTS (
         SELECT 1 FROM ifpe.transacciones_oro t
          WHERE t.secuencia = split_part(e.linea, '|', 2)::bigint AND t.tx_hash = split_part(e.linea, '|', 3))
     WHEN 'corte' THEN EXISTS (
         SELECT 1 FROM ifpe.cortes_reserva c WHERE c.id = split_part(e.linea, '|', 2)::uuid
            AND e.linea = concat_ws('|', 'corte', id, merkle_root, num_hojas, total_pasivo, secuencia_ledger, hash_ledger))
     WHEN 'corte_oro' THEN EXISTS (
         SELECT 1 FROM ifpe.cortes_reserva_oro o WHERE o.corte_id = split_part(e.linea, '|', 2)::uuid
            AND e.linea = concat_ws('|', 'corte_oro', corte_id, merkle_root, num_hojas, total_pasivo_mg, num_lingotes,
                                    hash_inventario, secuencia_ledger, hash_ledger))
     ELSE false
 END;
SELECT format('ok - %s facts of the source are in the copy', count(*)) AS " " FROM esperado HAVING count(*) > 0;
DO $$
DECLARE l text;
BEGIN
    SELECT linea INTO l FROM faltan LIMIT 1;
    IF FOUND THEN RAISE EXCEPTION 'the copy does not have, or changed: %', l; END IF;
END $$;

-- 2. Proof of Reserve, recomputed from the leaves and bars of every snapshot. A Merkle-sum
--    node is SHA256("SC-POR-v1:nodo" 0x01 || left hash || left sum || right hash || right
--    sum), sums as 16 big-endian bytes; an odd last node goes up unchanged
--    (backend/src/crypto/merkle.rs).
CREATE FUNCTION pg_temp.suma16(n numeric) RETURNS bytea LANGUAGE sql IMMUTABLE AS
$$ SELECT int8send(div(n, 18446744073709551616)::bigint) || int8send((CASE WHEN r >= 9223372036854775808
          THEN r - 18446744073709551616 ELSE r END)::bigint) FROM (SELECT mod(n, 18446744073709551616) AS r) x $$;

CREATE FUNCTION pg_temp.raiz(hashes bytea[], sumas numeric[]) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    h bytea[]; s numeric[]; i int;
BEGIN
    IF coalesce(cardinality(hashes), 0) = 0 THEN
        RETURN encode(sha256(convert_to('SC-POR-v1:vacio', 'UTF8')), 'hex');
    END IF;
    WHILE cardinality(hashes) > 1 LOOP
        h := '{}'; s := '{}'; i := 1;
        WHILE i < cardinality(hashes) LOOP
            h := h || sha256(convert_to('SC-POR-v1:nodo', 'UTF8') || '\x01'::bytea || hashes[i] || pg_temp.suma16(sumas[i])
                             || hashes[i + 1] || pg_temp.suma16(sumas[i + 1]));
            s := s || (sumas[i] + sumas[i + 1]);
            i := i + 2;
        END LOOP;
        IF i = cardinality(hashes) THEN h := h || hashes[i]; s := s || sumas[i]; END IF;
        hashes := h; sumas := s;
    END LOOP;
    RETURN encode(hashes[1], 'hex');
END $$;

CREATE TEMP TABLE hojas_pesos AS
SELECT corte_id, indice, saldo_total * 100000000 AS suma,
       sha256(convert_to('SC-POR-v1:hoja', 'UTF8') || '\x00'::bytea || uuid_send(cuenta_id)
              || pg_temp.suma16(saldo_total * 100000000) || decode(sal, 'hex')) AS hash, hoja_hash
  FROM ifpe.cortes_reserva_hojas;
CREATE TEMP TABLE hojas_oro AS
SELECT corte_id, indice, saldo_mg * 100000000 AS suma,
       sha256(convert_to('SC-POR-v1:oro', 'UTF8') || '\x00'::bytea || uuid_send(cuenta_id)
              || pg_temp.suma16(saldo_mg * 100000000) || decode(sal, 'hex')) AS hash, hoja_hash
  FROM ifpe.cortes_reserva_hojas_oro;

DO $$
DECLARE
    malos bigint;
    c record;
BEGIN
    SELECT count(*) INTO malos FROM (SELECT * FROM hojas_pesos UNION ALL SELECT * FROM hojas_oro) h
     WHERE encode(h.hash, 'hex') <> h.hoja_hash;
    IF malos > 0 THEN RAISE EXCEPTION '% Proof of Reserve leaves do not match their content', malos; END IF;
    FOR c IN SELECT k.id, k.merkle_root,
                    pg_temp.raiz(array_agg(h.hash ORDER BY h.indice) FILTER (WHERE h.hash IS NOT NULL),
                                 array_agg(h.suma ORDER BY h.indice) FILTER (WHERE h.hash IS NOT NULL)) AS raiz
               FROM ifpe.cortes_reserva k LEFT JOIN hojas_pesos h ON h.corte_id = k.id GROUP BY k.id, k.merkle_root
    LOOP
        IF c.raiz <> c.merkle_root THEN RAISE EXCEPTION 'snapshot %: SC-POR-v1 root % is not the published %', c.id, c.raiz, c.merkle_root; END IF;
    END LOOP;
    FOR c IN SELECT k.corte_id AS id, k.merkle_root, k.hash_inventario, ifpe.hash_inventario_corte(k.corte_id) AS inventario,
                    pg_temp.raiz(array_agg(h.hash ORDER BY h.indice) FILTER (WHERE h.hash IS NOT NULL),
                                 array_agg(h.suma ORDER BY h.indice) FILTER (WHERE h.hash IS NOT NULL)) AS raiz
               FROM ifpe.cortes_reserva_oro k LEFT JOIN hojas_oro h ON h.corte_id = k.corte_id
              GROUP BY k.corte_id, k.merkle_root, k.hash_inventario
    LOOP
        IF c.raiz <> c.merkle_root THEN RAISE EXCEPTION 'snapshot %: SC-POR-v1:oro root % is not the published %', c.id, c.raiz, c.merkle_root; END IF;
        IF c.inventario <> c.hash_inventario THEN
            RAISE EXCEPTION 'snapshot %: SC-POR-v1:lingotes % is not the published %', c.id, c.inventario, c.hash_inventario;
        END IF;
    END LOOP;
END $$;
SELECT format('ok - %s snapshots: every SC-POR-v1 root recomputed equals the published one', count(*)) AS " " FROM ifpe.cortes_reserva;
SELECT format('ok - %s gold snapshots: SC-POR-v1:oro and SC-POR-v1:lingotes recomputed equal the published ones (%s leaves, %s bars)',
              count(*), (SELECT count(*) FROM hojas_oro), (SELECT count(*) FROM ifpe.cortes_reserva_lingotes_oro)) AS " "
  FROM ifpe.cortes_reserva_oro;

-- 3. The books: what is owed is what is held, and the AML log's chain is whole.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM ifpe.estado_reserva WHERE pasivo_clientes <> activo_reserva) THEN
        RAISE EXCEPTION 'pesos: the reserve does not equal what clients are owed';
    END IF;
    IF EXISTS (SELECT 1 FROM ifpe.estado_reserva_oro WHERE pasivo_clientes_mg <> activo_reserva_mg) THEN
        RAISE EXCEPTION 'gold: the reserve does not equal what clients are owed';
    END IF;
    IF EXISTS (SELECT 1 FROM aml.verificar_bitacora() v WHERE NOT v.valido) THEN
        RAISE EXCEPTION 'aml.verificar_bitacora() is not valid';
    END IF;
END $$;
SELECT 'ok - reserve equal to liabilities in pesos and gold; AML log chain valid' AS " ";

-- 4. Row-level security: the policies came with the dump, and they hold. Superusers skip
--    them, so this reads as the clients' role.
CREATE TEMP TABLE dos AS
SELECT cliente_id, row_number() OVER (ORDER BY n DESC, cliente_id) AS i
  FROM (SELECT cliente_id, count(*) AS n FROM ifpe.cuentas GROUP BY 1) x LIMIT 2;
GRANT SELECT ON dos TO sc_cliente;
BEGIN;
SET LOCAL ROLE sc_cliente;
DO $$
DECLARE c record; ajenas bigint; propias bigint;
BEGIN
    SELECT count(*) INTO ajenas FROM ifpe.cuentas;
    IF ajenas > 0 THEN RAISE EXCEPTION 'RLS: with no client set, sc_cliente sees % accounts', ajenas; END IF;
    FOR c IN SELECT * FROM dos LOOP
        PERFORM set_config('sc.cliente_actual', c.cliente_id::text, true);
        SELECT count(*) FILTER (WHERE cliente_id = c.cliente_id), count(*) FILTER (WHERE cliente_id <> c.cliente_id)
          INTO propias, ajenas FROM ifpe.cuentas;
        IF propias = 0 OR ajenas > 0 THEN
            RAISE EXCEPTION 'RLS: a client sees % accounts of their own and % of others', propias, ajenas;
        END IF;
    END LOOP;
END $$;
ROLLBACK;
SELECT format('ok - row-level security: %s tables and %s policies; tried as %s clients, each sees only their own',
              (SELECT count(*) FROM pg_class WHERE relrowsecurity), (SELECT count(*) FROM pg_policies), count(*)) AS " " FROM dos;
