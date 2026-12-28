# Batch v2: a floor on every batch, prices tied to the oracle, and a fee on the net flow

Design of PR D. It closes audit findings **M-6** (the anonymity floor was only an Automator setting) and **P-9 / H-4** (an
intent had no oracle-relative price bound), charges the first protocol fee, and settles the `TODO` that
`DarkPool.settleBatch` had: the relayer's gas. The wallet's side of the bound also closes **M-4**.

**One thing has changed since: `docs/BATCH_V3.md`.** What each order was paid is now in the proof, masked for its
owner, instead of in a message from the relay. The rest of this document stands.

It needs new proving keys, a new pool and a new Automator. **A v1 pool cannot settle v2 orders, nor the other way round**
(§7).

## 1. What changes

| | v1 | v2 |
|---|---|---|
| Batch with swaps | One swap is enough on chain | At least 2, checked in the proof |
| Price protection | `minOut`, an absolute amount | `minOut` **and** `maxSlipBps` against the oracle price |
| Fee | 0 | 5 bps of the **net** flow, 80 % to LPs, 20 % to the Treasury |
| Orders matched inside a batch | 0 | 0 |
| Relayer's gas | Unpaid | Treasury pays it back in tUSD, within limits |
| Public inputs at N = 4 | 16 | 21 |

## 2. Public inputs (13 + 2N)

```text
[0..7]  root, tNow, X, Y, netIn0, netIn1, netOut0, netOut1     as before; netOut is after the fee
[8]     P           oracle price, 1e18. Zero exactly when the batch has no swap
[9]     feeBps      DarkPool.FEE_BPS
[10,11] feeOut0/1   the fee withheld, in the asset the pool pays
[12]    minSwaps    DarkPool.MIN_SWAPS
[13..)  nullifier[N], commitment[N]
```

`feeBps` and `minSwaps` are constants of the contract, never the submitter's choice.

## 3. What the circuit proves, beyond v1

* **Floor (M-6).** The number of swap slots is 0 or at least `minSwaps`. `P = 0` if and only if it is 0, so a refund-only
  batch never needs the oracle and a batch with swaps always does.
* **Slippage (P-9).** The intent also commits to `maxSlipBps`:
  `intentBlinding = Poseidon(destPubKey, refundPubKey, destBlinding, minOut, maxSlipBps, deadline)`. What a swap receives
  after the fee, `o'`, must satisfy both `o' >= minOut` and
  * token0 sellers: `o'·WAD·10⁴ >= value·P·(10⁴ − maxSlipBps)`
  * token1 sellers: `o'·P·10⁴ >= value·WAD·(10⁴ − maxSlipBps)`

  Neither bound touches a refund, which depends on the deadline alone. An order that a faulty wallet wrote with a bound
  out of range can never be filled, but it is refunded like any other.
* **Fee.** Let `Z` be the net amount the pool pays of an asset before the fee, `F = ⌊feeBps·Z/10⁴⌋`, and `G` the gross
  payouts of that asset. Each swap paid in it gives up `fee = ⌈F·o/G⌉`, its share of `F`. The published `feeOut` is their
  sum, so `F <= feeOut < F + N`. With no net flow, `F = 0` and nobody pays.

`Z` is already public in v1, so the fee reveals nothing new, but for a rounding of fewer than N wei. A fee on each order's
own size would: anyone could solve for each side's total from the public numbers.

**Kept from v1:** `minOut` stays next to `maxSlipBps`. The audit suggested replacing it, but limit orders
([#51](https://github.com/Adex90/dex-project/pull/51)) are an absolute price and need it.

## 4. Contract

* `Batch` gains `P`, `feeOut0`, `feeOut1`. The proof's `P` must be within `ORACLE_MARGIN_BPS = 10` of the oracle's price
  when it settles, so a proof survives a small update. A user's worst price against the oracle is therefore `maxSlipBps`
  plus 10 bps.
* The fee stays in the reserves; `TREASURY_FEE_SHARE_BPS = 2000` of it is sent to the Treasury in the same call. The LPs'
  80 % raises `K`.
* **I1** (`K' >= K`) and **I5** (no value leaves at the oracle price) are checked after the Treasury's share is gone.
* `getAmountOut` quotes what a lone order would get, fee included. It is the worst case: matching lowers the fee.
* `FEE_BPS`, `MIN_SWAPS`, `TREASURY_FEE_SHARE_BPS` and `ORACLE_MARGIN_BPS` are constants. Changing one is a new pool.

## 5. Treasury v2: the relayer's gas

After a batch with swaps, the pool asks the Treasury to pay back `msg.sender`, in token1 (tUSD):

```text
wei  = gasUsed · block.basefee + L1 data fee     L1: ArbGasInfo(0x6C).getCurrentTxL1GasFees(), 0 where it does not exist
owed = wei · P / 1e18                            P is ETH/USD because token0 is (t)WETH
paid = min(owed, maxPerBatch, what is left of maxPerDay, balance)
```

| Risk | Answer |
|---|---|
| A failed payment blocks a batch | The pool catches any failure. An empty Treasury pays nothing and the batch settles |
| One transaction with several batches is paid the L1 fee several times | Only a plain account that calls the pool directly is paid (`tx.origin`, no code), so one transaction is one batch |
| Earning from the refund | Every estimate is on the low side (calldata at its cheapest, the payment's own gas rounded down). Measured on a local chain: 95–97 % of what the receipt says |
| Self-matched batches drain it | They earn nothing, cost four proofs each, and stop at `maxPerDay` |
| Refund-only batches | Not paid: they cost nothing to repeat |
| A pool that is not priced in ETH | `registerPool(pool, gasToken)`: with no token, its relayers are never paid |

Its income is 20 % of the fees and 10 % of what rebalances harvest (80 % until 23 December 2026, when 70 % went to the
LPs instead). Its admin is still one account on the testnet; mainnet needs a multisig or MPC.

## 6. Automator, vault and wallet

* **Automator.** Prices with the fee, drops the orders whose bound fails, plans with a fresh oracle price and checks the
  10 bps margin again before sending. It reads the constants from the pool, does not start on a v1 pool, and raises a
  configured `minSwaps` to the pool's. `/v1/info` says `version: 2`.
* **Vault** (`threshold-signer`). Decodes the new `Batch`, whose volumes count the fee, and refuses flows without a price.
* **Wallet.** Each market order commits to `maxSlipBps`: its own price impact and fee on the curve, plus the user's
  slippage. The pool's distance from the oracle is not in it, so a pool pushed away from the oracle makes the order wait
  instead of widening its bound (M-4), and the form says so. A limit order leaves the bound at 100 %, since its price is
  the limit. The wallet refuses a relay or a pool that is not v2 before anything is spent, still withdraws from a v1
  pool, and says that an order waits for a second one.

**Cost of the floor:** a lone order waits. If no other arrives before its deadline, it is refunded in full.

**What the floor does not do:** whoever runs the Automator can pair a user with an order of their own and learn its size.
They already see every order they relay. The floor stops everybody else from learning it from the chain.

## 7. Compatibility and order of publication

The pool that is live today is v1. The site built from this version takes no new orders on it, with a notice. It still
reads that pool's notes, those that earlier orders were paid included, so everything in it but a pending order can be
withdrawn. The publishing workflow refuses a pool that does not settle batch v2, so merging this changes nothing for the
public site.

The order of publication:

1. publish PR C (the relay's key, then the site) from a `main` without this change;
2. merge this, and PR E;
3. deploy the new pool, move the relay to it, and publish the site from the deployment's manifest.

Only a relay of batch v1 can settle or refund the orders of the old pool. Let them close before the relay moves: a limit
order can last 7 days.

## 8. Tests

| Layer | What is new |
|---|---|
| Witness tests (N = 4) | Floor, `P` and swaps, both slippage bounds, `minOut` after the fee, every way to misstate the fee |
| Property test | Fee bounds, `K' >= K` and the pool's value after the Treasury's share, over random batches |
| Under-constraint scan | All targets, as before |
| Mutations | One per new constraint: 31 in all, every one caught |
| `forge test` | Real proofs end to end, exact split, oracle margin, reimbursement limits, an empty or failing Treasury, invariants with fees |
| Go | Golden vectors against the JS reference, planner with fees and bounds, encoder against `cast` |
| Vault | Strict decoding of the new calldata |
| Wallet | Golden vectors, engine, refusal of v1 |
| Browser e2e | Two orders in opposite directions: only the net pays the fee, the Treasury gets its share and pays the relayer |

**Measured.** N = 4 has 32,614 constraints (28,748 in v1), so the 2¹⁵ setup still fits. Settling four orders costs 3.13 M
gas (2.96 M in v1): the proof's check takes 331 k, and nearly all the rest is the four Merkle insertions.

## 9. Still mainnet-only

The new keys come from the same kind of single-party setup as before (**C-0**): whoever ran it can forge proofs. Testnet
only. The verifier made earlier for mainnet was for the v1 circuit, so it is gone from `contracts/src/verifiers`:
`DeployMainnet` needs one from this circuit's own ceremony and refuses any that does not take its public inputs.
