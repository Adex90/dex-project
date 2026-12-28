# circuits — StrawberrySwap zero-knowledge circuits (Circom 2.1.9)

| Circuit | Constraints | Public inputs | Status |
|---|---|---|---|
| `joinsplit/joinsplit.circom` | 12,596 | 9 | complete; 20 adversarial witness tests; real proofs verified on-chain |
| `zkdeco_oracle/zkdeco_oracle.circom` | 7,164 | 5 | **skeleton** (see trust boundary); canonical single-object layout; 30 witness tests; real proof verified on-chain |
| `batch_swap/` | N=2: 17,250 · N=4: 32,410 · N=8: 62,730 · N=16: 123,370 | 13 + 3N | complete; 120 adversarial witness tests; **real proof settled on-chain end-to-end**; 41 circuit mutations (see below) |
| `poi/` | `poi`: 7,669 · `poi_path`: 32,229 | 4 · 5 | **prototype**, not deployed: proofs of innocence (`docs/POI_DESIGN.md`); 59 checks; 12 circuit mutations |

`npm run scan` runs `scripts/scan-underconstrained.mjs`: an exact single-wire analysis of the compiled R1CS (every
prover-controlled signal is checked for a second valid value with everything else fixed). All of them are
clean; the only alternatives are `IsZero` inverse hints at zero, which feed no other constraint.

## JoinSplit statement (one circuit for shield / transferZK / unshield, any `assetId`)
Public: `[root, nullifier0, nullifier1, commitment0, commitment1, publicIn, publicOut, extDataHash, assetId]`
(the order `NoteTree._applyJoinSplit` passes; asserted by `scripts/gen-fixtures.mjs`).
Proves ownership, Merkle membership (skipped for zero-value dummy inputs), correct nullifiers
(`n0 != n1`), 128-bit-range-checked value conservation `Σin + publicIn = Σout + publicOut`, well-formed
outputs of the same `assetId`, and constrains `extDataHash`. Hidden: keys, values, blindings, recipients,
and the Merkle path (so which leaf is spent). Note model and tree layout match `NoteTree.sol` exactly.

## zk-DECO oracle — trust boundary (read before relying on it)
The circuit does **not** verify TLS. It proves what follows from a committed response body: the hidden query
(`queryCommitment`), a price field, a timestamp field. Authenticity of the TLS plaintext rests on a registered
**notary** signature (`ZkDecoOracle.sol`) until in-circuit TLS verification exists. The body must be exactly the
object `{"symbol":"<SYM>","price":<I>.<F>,"ts":<10 digits>}`: every offset is pinned, so the price and timestamp
provably belong to the symbol's object (a free choice of offsets let a prover pick another instrument's price, a bid
or ask, or an older nested quote: Phase-8 audit C-3). A provider with another format needs its own pinned template.
Prices must contain a decimal point. Details in the circuit header.

## batch_swap
Aggregates N shielded swap intents into one net state transition at a single closed-form clearing price (header of
`batch_swap/batch_swap.circom`; full design and security argument in `docs/BATCH_SETTLEMENT.md`). Public inputs:
`[root, tNow, X, Y, netIn0, netIn1, netOut0, netOut1, P, feeBps, feeOut0, feeOut1, minSwaps, nullifier[N], commitment[N],
masked[N]]`.
`main_n{2,4,8,16}.circom` are the instantiations; N must equal `DarkPool.batchSize` and the verifier key. What v2 added (the
floor of two swaps, the bound against the oracle price `P`, the fee on the net flow) is explained in `docs/BATCH_V2.md`, and
what v3 added (what each owner was paid, masked for them) in `docs/BATCH_V3.md`.
`scripts/mutate-batch.sh` mutates the circuit one line at a time (drop `minOut`, deadline, net-flow, nullifier,
membership, remainder bounds, the floor, the oracle bound, each equation of the fee, …) and requires the adversarial suite
to fail for each; the first run found two survivors (remainder bounds) which led to the *consistent-remainder* attack
tests now in `test/batch.test.mjs`. It runs as many at a time as there are cores (`JOBS`).

## Proofs of innocence (prototype)
`poi/poi.circom` proves that a withdrawal spent a deposit from a list that anyone may publish, and nothing else;
`poi/poi_path.circom` proves it for a note that has been through up to four transfers and settlements since. The pool takes
no part. `poi/common.circom` explains why such a list holds more than commitments; the design is in `docs/POI_DESIGN.md`.

## Commands
```bash
npm ci
CIRCOM=/path/to/circom npm run compile          # needs circom >= 2.1.9; `node scripts/compile.mjs <name>` for one target
npm test                                        # witness suites, and what the deploy script asks of a ceremony
node scripts/headroom.mjs                       # constraints, domain and rows left of every compiled circuit
npm run scan                                    # exact under-constraint scan of the compiled circuits
CIRCOM=/path/to/circom scripts/mutate-batch.sh  # batch_swap mutation tests (about three minutes on 4 cores)
CIRCOM=/path/to/circom node scripts/mutate-poi.mjs   # poi mutation tests (about a minute; not in CI)
PLAYWRIGHT_MODULE=… node scripts/bench-browser.mjs   # proving times in headless Chromium (needs dev keys)
PTAU_POWER=15 node scripts/setup-dev.mjs joinsplit zkdeco_oracle batch_swap_n4   # DEV ONLY keys
node scripts/gen-fixtures.mjs                    # DarkPool's JoinSplit proofs + an oracle attestation (committed dev keys, or a fresh setup's)
node scripts/gen-golden.mjs                      # golden vectors for the Go Automator
AUTOMATOR_BIN=… node scripts/gen-batch-fixtures.mjs   # end-to-end batch: JS users + Go Automator + real proofs
```

CI (`.github/workflows/ci.yml`, job `circuits`) runs all of it but the setup, the generators, the poi mutations and the
benchmark on every pull request and push to `main`. It uses circom 2.1.9 pinned by SHA-256 and compiles every target. It
requires the witness generators committed beside the provers (`frontend/public/zk/`, `oracle/zk/`, `bots/automator/zk/`) to
equal this source's compile output byte for byte, so a circuit change must come with new artifacts, keys, verifiers and
fixtures. Then it runs the witness suites, the scan and the mutation tests. The scan exits 1 on any freedom it does not
classify as benign, and the mutation script exits 1 if a mutation survives, no longer applies or does not compile.

## ⚠ Trusted setup
`setup-dev.mjs` is a **single-party local setup**: whoever ran it holds the toxic waste and can forge
proofs. The verifiers in `contracts/test/fixtures/` are generated from those keys and are test fixtures only.
Production requires a public multi-party phase-2 ceremony on the public phase-1 ptau, and fresh verifiers:
`docs/CEREMONY_C0_RUNBOOK.md`. `scripts/ceremony-phase2.mjs` runs it step by step, and anyone can check the result with
`scripts/ceremony-check.mjs`: `transcript` for a finished ceremony, `record` for the file without which no verifier is
deployed to mainnet, `release` for the keys that the contracts, the wallet, the
relay and the oracle ship with (it fails today, as it should), and `rehearse` for a trial run with throwaway contributions.

## Not yet done (honest list)
Independent external circuit audit (the internal adversarial review is `docs/AUDIT_PHASE8.md`); formal
verification (e.g. Picus); in-circuit TLS; a ceremony; batch proofs for N=8/16 (compiled, not proven — they need a
2^16/2^17 ptau).
