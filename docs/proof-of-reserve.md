# Proof of Reserve: encodings, what was audited and what it proves

The code is the reference: `backend/src/crypto/merkle.rs` (trees),
`backend/src/reserva.rs` (bar inventory, proofs), `backend/src/ledger/hash.rs`
(field framing) and `backend/src/patrimonio/documentos.rs` (statements).

## Merkle-sum trees

Each node is a pair `(hash, sum)`. Amounts are unsigned integers in units of
10^-8 (pesos, dollars, asset units, or milligrams of gold), big-endian `u128`.

```text
cash leaf   = SHA256("SC-POR-v1:hoja" 0x00 ‖ account_id[16] ‖ balance[16] ‖ salt[32])
position    = SHA256("SC-POR-v1:posicion" 0x00 ‖ ticker 0x00 ‖ account_id[16] ‖ quantity[16] ‖ salt[32])
currency    = SHA256("SC-POR-v1:divisa" 0x00 ‖ currency 0x00 ‖ account_id[16] ‖ balance[16] ‖ salt[32])
gold leaf   = SHA256("SC-POR-v1:oro" 0x00 ‖ account_id[16] ‖ balance_mg[16] ‖ salt[32])
node        = SHA256("SC-POR-v1:nodo" 0x01 ‖ left.hash[32] ‖ left.sum[16] ‖ right.hash[32] ‖ right.sum[16])
empty tree  = SHA256("SC-POR-v1:vacio"), sum 0
```

A level with an odd node carries it up unchanged (it is not duplicated).

### Soundness audit

- **Each parent commits to both children separately**, hash and sum, not only to
  their total. A parent cannot claim a smaller sum for one side without changing
  its hash (test `detecta_suma_de_hermano_reducida`).
- **No negative amounts.** Sums and balances are `u128`; a proof whose JSON
  carries a negative balance or sibling sum is refused before hashing (test
  `una_prueba_con_saldo_o_suma_negativos_se_rechaza`). Addition is checked:
  overflow is an error (`desbordamiento_detectado`).
- **Domain separation** keeps a leaf from passing as a node, and a leaf of one
  tree from passing into another.

## Bar inventory: `SC-POR-v1:lingotes`

Each field is framed as `<length in UTF-8 bytes>:<value>` and the fields are
joined with `|`. The fields are:

1. `SC-POR-v1:lingotes`
2. the number of bars
3. then, for each bar in canonical order (trust folio, refiner, serial number,
   compared byte by byte): fiduciary, trust folio, refiner, serial number,
   fineness with exactly **one** decimal, **fine weight in milligrams** with
   exactly **eight** decimals, and `CUSTODIA` or `DEMOSTRACION`.

The inventory hash is the SHA-256 of that text, in hex.

### Worked example (the database's test vector)

One live bar of 1 kg fine (1,000,000 mg), fineness 999.9, serial `AB1001`,
refiner `Refinadora Uno`, trust folio `F/1234`, fiduciary `Fiduciaria Ejemplo`:

```text
18:SC-POR-v1:lingotes|1:1|18:Fiduciaria Ejemplo|6:F/1234|14:Refinadora Uno|6:AB1001|5:999.9|16:1000000.00000000|8:CUSTODIA
```

SHA-256: `fca490bd104789740891b76d480c4313db6c9b59cbca5954466aedc89c4c1c78`
(test `el_inventario_es_el_del_vector_de_referencia`, and
`tests/db/0036_fideicomiso_oro_y_b2b.sql`).

A 999.900 g bar writes its weight as `999900.00000000`.

## Statement reference: `SC-EDC-v1`

An account statement's `reference` is the SHA-256 of fields framed the same way:
`SC-EDC-v1`, client id, account id, period (`YYYY-MM`), opening balance, closing
balance, available, on hold, held for orders (each without trailing zeros), then
each movement of the month as `sequence:tx_hash`, then each order of the month
as `sequence:tx_hash`.

The statement's JSON (the download and `GET /api/v1/wealth/documentos/ec_YYYY-MM`)
carries what is not already among its figures in `reference_inputs`, so anyone
holding the file can recompute the reference without the server
(`backend/tests/documentos.rs`, `referencia_recalculada`). Before PR 4 the
export left out the ids and the movement and order hashes, so it could not be
verified offline.

The reference covers the balances and the movements and orders behind them. It
does **not** cover the holder's name, the CLABE, or the totals of credits,
debits and trades: those follow from the movements but are not hashed
themselves. A PDF shows the reference; verifying needs the JSON.

A trade confirmation's reference is its order's hash in the market ledger.

## What the proof shows, and what it does not

It shows that:

- your balance is inside the published root, and every step up to it adds up;
- the published cash in custody covers the published total owed;
- the list of bars is the one the snapshot committed to.

It does not show that:

- **the root is independent of us.** Unless someone outside keeps the published
  roots (or they are anchored somewhere we cannot rewrite), we could publish a
  different one later;
- **nobody was left out.** Only each client checking their own inclusion catches
  an omitted account;
- **the money or the metal physically exists.** The cash figure is our record of
  the custody account, and the inventory hash proves the list has not changed,
  not that the bars are in a vault. That needs the fiduciary's attestation and an
  outside audit.
