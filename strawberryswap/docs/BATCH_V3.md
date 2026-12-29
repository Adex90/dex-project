# Batch v3: every owner reads what they were paid from the chain

It closes the gap that `docs/BATCH_SETTLEMENT.md` §6 described until 28 December 2026: **a relay could lock what a swap
paid.** Nobody can spend a note without its exact amount, and its owner learned it only from a message that the relay sealed
with it, which no proof covered. They could not work it out either, because an order's share of the fee depends on what the
others on its side were paid. So a dishonest relay could not take the money, but it could ask for something in return for the
number. Refunds were safe: their amount is the order's.

Everything else is as in `docs/BATCH_V2.md`.

## 1. What changes

| | v2 | v3 |
|---|---|---|
| An output's amount reaches its owner | Sealed by the relay. Nothing proves it | In the proof, masked for the owner alone |
| What the relay can do about it | Send anything | Nothing: with another number there is no batch |
| `encryptedNotes[i]` in `settleBatch` | Up to 61 bytes of its choice | 32 bytes, a public input of the proof |
| Public inputs at N = 4 | 21 | 25 |
| Constraints at N = 4 | 32,614 | **32,410**: fewer, see §3 |
| Gas of a full batch, and of verifying its proof | 3.13 M, 331,000 | 3.17 M, 358,000 |
| The pool says which batches it settles | No | `BATCH_VERSION = 3` |

The function's signature is the same, so **the vault that signs the relay's batches does not change**: it looks at the shape of
the call and at its amounts, and allows notes of up to 256 bytes.

## 2. The mask

For every order in a batch, whether it is filled or refunded, the proof publishes

```text
masked = amount + Poseidon(destBlinding, commitment)        in the circuit's field
```

`commitment` is the output's, which is public. `destBlinding` is the order's secret: 248 random bits that the wallet draws for
each order, which only its owner and whoever holds the opening know. The owner subtracts the hash and checks that the amount
gives the commitment. An empty slot has 0.

* **It is fresh for every amount**, because the commitment is. That matters when a batch fails on the chain, where it is public
  all the same, and its orders go in another one at another price. With one mask for each order, the difference between the two
  numbers would be the difference between the two payouts, and with the two prices that gives the order's size.
* **A refund looks like a swap**, as before.
* **The wallet needs nothing new.** It finds `destBlinding` in its own order's ciphertext on the chain, on any device.

## 3. Room for it: three checks that were written twice

The hash takes 964 constraints more, and 132 rows were free. Three checks said the same thing twice. Written once they take
1,168 less, and 332 rows are free now. What each order proves is the same:

* **The fee's range.** `fee < 2^112` was checked and also follows from the rest. The payout `o` and what is paid, `o − fee`, are
  both checked to be in `[0, 2^112)`, so the fee is between −2^112 and 2^112. Its equation, `fee·G = F·o + rem` with
  `0 ≤ rem < G < 2^120` and `F < 2^112`, then holds between whole numbers and not only in the field: no term reaches 2^233, and
  the field has 254 bits. The right side is not negative, so neither is the fee.
* **The minimum.** Instead of a range for `minOut` and a comparison, one range: `paid − minOut` is in `[0, 2^112)`.
* **The deadline.** Instead of a range for `deadline` and a comparison, one range: `deadline − now` for a swap, and
  `now − deadline − 1` for a refund, are in `[0, 2^64)`.

The last two differ from v2 only for numbers that no wallet writes and that only the order's own owner could: a minimum or a
deadline "below zero", at the far end of the field. An order with such a deadline could never be filled or refunded; now it can
be refunded.

## 4. Contract, relay and wallet

* **`DarkPool`** takes the 32 bytes of each note as a public input, refuses any other length, and emits them in `NoteInserted`.
  `BATCH_VERSION` tells relays and wallets what to make for it. Three lines more.
* **The relay** seals nothing any more. It does not start on a pool of another version, and `/v1/info` says `version: 3`.
* **The wallet** tries the mask of each of its open orders on every output, and also when it refunds an order by itself. In an
  older pool it still reads what its relay sealed: what was paid there can be withdrawn as always.
* **The deployment scripts** share one definition of the circuit's public inputs, refuse a verifier that takes any other number
  of them, on the testnet too, and write `batchVersion` in the manifest. The site is not built for a manifest of another version
  (`frontend/scripts/env-from-manifest.mjs`), so it is never published for a pool that would take no orders from it.

## 5. What it does not do

The relay still reads the orders that it settles, and chooses when and with which others. It can refuse one, and then the owner
takes it back from their browser once it has expired (`docs/CLIENT_SIDE_PROVING.md` §5).

## 6. Order of publication

It needs new proving keys, a new pool and a new relay, like v2 did. **No pool of batch v2 has been deployed**, so the next one on
the testnet can be of v3, and there is one move instead of two (`docs/BATCH_V2.md` §7). The development keys in this repository
are new; the ceremony has not been held, so nothing of it is lost.

## 7. Tests

| Layer | What is new |
|---|---|
| Witness tests (N = 4, 8 and 16) | 39 more, 120 in all: every way to tell an owner something else, in a swap and in a refund; the three checks of §3 at their exact edges; fees below zero, with everything else made consistent |
| Under-constraint scan | All targets, as before: no loose wire |
| Mutations | 41 in all, every one caught. One of them, a remainder of the fee that is not checked to be at least zero, was in nobody's tests: only with orders of a thousandth of a token does nothing else stop it |
| `forge test` | With real proofs: each owner reads their amount from the event, with the pool's own hash. A relay that sends 0, 1 wei more or less, noise, another owner's number, or anything that is not 32 bytes, settles nothing |
| Go | The same vectors as the circuit; what is sent is what is proven; pools of versions 1, 2 and 4 are refused |
| Wallet | The relay's batch, read by each owner and by nobody else; both kinds of pool; real proofs |
| Vault | Its own tests pass on batches with the new notes, without a change to it |
| Browser e2e | The relay settles two orders, and the browser reads from the chain what each was paid, 199.946 tUSD and 50 tWETH, and withdraws both. With the relay killed, two expired orders still come back |
