-- What a restored copy must still contain, one line per fact (scripts/dr-drill.sh): the
-- head of each ledger and the Proof of Reserve snapshots of the last ones published.
-- Every line describes rows that can never change, so take the manifest BEFORE the dump:
--
--   sudo scripts/db-client.sh -- -q -At -f - < scripts/dr-manifest.sql > manifest.txt
--
-- It holds no client data: sequences, counts, totals and hashes, all public or derived.
SELECT concat_ws('|', 'ledger_ifpe', ultima_secuencia, ultimo_hash) FROM ifpe.ledger_cabeza
UNION ALL
SELECT concat_ws('|', 'ledger_oro', ultima_secuencia, ultimo_hash) FROM ifpe.ledger_oro_cabeza
UNION ALL
SELECT concat_ws('|', 'corte', id, merkle_root, num_hojas, total_pasivo, secuencia_ledger, hash_ledger)
  FROM (SELECT * FROM ifpe.cortes_reserva ORDER BY creado_en DESC, id LIMIT 10) c
UNION ALL
SELECT concat_ws('|', 'corte_oro', corte_id, merkle_root, num_hojas, total_pasivo_mg, num_lingotes, hash_inventario,
                 secuencia_ledger, hash_ledger)
  FROM (SELECT o.* FROM ifpe.cortes_reserva_oro o JOIN ifpe.cortes_reserva c ON c.id = o.corte_id
         ORDER BY c.creado_en DESC, c.id LIMIT 10) g;
