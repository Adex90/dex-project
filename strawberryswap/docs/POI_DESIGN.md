# Proofs of Innocence: design

A proof of innocence lets the owner of private funds show that they came from an accepted source, without showing which
one. This document compares the two ways to add it, describes the prototype in `circuits/poi/`, and lists what has to be
decided before any of it is built for production.

**Status: design and prototype. Option B was chosen on 23 December 2026.** Nothing here is in `DarkPool.sol` or on any
network. The wallet has the one part that could not wait (§9). Not audited.

## 1. In short

* **Option B, a standalone proof.** The user makes it on their own device, for whoever they choose, against
  any list of deposits that anyone publishes. `DarkPool.sol` does not change. It knows no list and no publisher, and it
  serves everybody alike.
* **"My deposit is on the list" is not enough in this pool.** Three things that the pool allows would launder any note
  through an approved deposit (§4). The prototype closes all three.
* **It covers swaps.** One circuit proves a path of up to four steps, without saying which steps or how many.
* **It can ship after mainnet.** The proofs need the secrets of the empty notes that the wallet spends as padding. It used
  to throw them away, and a deposit made that way can never be proven. Now it derives them from the user's key (§9), so
  the rest can wait.
* **Today a proof would protect little.** The wallet sends orders and withdrawals from the user's own account, so whoever
  pays the gas already ties them together on the chain. Relayed withdrawals have to come first (§7).

## 2. Measurements

`circom --r1cs` 2.1.9; `node scripts/headroom.mjs` in `circuits/` prints this table. snarkjs proves in the smallest power of
two with room for the constraints, the public inputs and one more row.

| Circuit | Constraints | Public inputs | Domain | Rows left |
|---|---:|---:|---|---:|
| `joinsplit` | 12,596 | 9 | 2^14 = 16,384 | 3,778 |
| `batch_swap`, N = 2 | 17,250 | 19 | 2^15 = 32,768 | 15,498 |
| **`batch_swap`, N = 4** (the one in use) | 32,410 | 25 | 2^15 = 32,768 | **332** |
| `batch_swap`, N = 8 | 62,730 | 37 | 2^16 = 65,536 | 2,768 |
| `batch_swap`, N = 16 | 123,370 | 61 | 2^17 = 131,072 | 7,640 |
| `zkdeco_oracle` | 7,164 | 5 | 2^13 = 8,192 | 1,022 |
| `poi` (prototype) | 7,669 | 4 | 2^13 = 8,192 | 518 |
| `poi_path` (prototype, 4 steps) | 32,229 | 5 | 2^15 = 32,768 | 533 |

**The batch circuit is nearly full.** Before batch v3 (`BATCH_V3.md`) it had 132 rows left, and one more field in every note did
not fit in 2^15. Now it would, and take it to 32,602 constraints, with 140 rows left.

Proving time, measured in headless Chromium 158 with snarkjs in a Web Worker, as the wallet proves
(`scripts/bench-browser.mjs`; cloud machine, Xeon at 2.8 GHz, artifacts already downloaded):

| | 4 cores | 1 core | Proving key |
|---|---:|---:|---:|
| `joinsplit` (today) | 1.7 s | 4.8 s | 8.4 MB |
| `poi` | 1.1 s | 3.6 s | 5.1 MB |
| `poi_path` | 3.6 s | 12.2 s | 20.0 MB |
| `joinsplit` with option A, at its smallest (§3) | 3.0 s | 7.8 s | 14.2 MB |

Estimate for users: a recent laptop is close to the first column, and a phone lies between the two. No phone was measured;
do that before promising a time.

## 3. Option A or option B

**A** adds an optional public input `aspRoot` to `joinsplit`: 0 means no list. **B** leaves the pool alone and proves the
same thing in a circuit of its own.

| | A: `aspRoot` in `joinsplit` | B: standalone proof (recommended) |
|---|---|---|
| Contracts | New verifier, new `DarkPool` and new `OptionsMarket` (both use this circuit). Users move to a new pool | No change |
| Constraints | 25,880 with the guarantees of §4 (22,286 without them), instead of 12,596. The domain doubles | 7,669, in its own circuit |
| Who pays | Every deposit, order and withdrawal, with or without a proof: 3.0 s instead of 1.7 s | Whoever wants a proof, when they want it |
| On the chain | Every transaction says for ever which list its owner chose, or that they chose none. The anonymity set splits by list | Nothing |
| Pressure to censor | Any relay, site or token issuer can treat `aspRoot = 0` worse | The pool cannot tell who has a proof |
| Swaps | Not covered: a payout is not a deposit, so no list has it | `poi_path` |
| When | Fixed at the moment of the transaction | Any time later, once per reader |
| If its circuit or key is broken | It is the pool's own proof: funds are at risk | A reader believes something false. Funds are safe |

Option A's one advantage is that other contracts can read the result. Option B can offer that too: anyone can deploy a
verifier for the standalone proof, and the pool need not know.

**What others do.** The idea is from Buterin, Illum, Nadler, Schär and Soleimani,
[*Blockchain Privacy and Regulatory Compliance: Towards a Practical Equilibrium*](https://cif.unibas.ch/en/news/details/blockchain-privacy-and-regulatory-compliance-towards-a-practical-equilibrium/).
Privacy Pools is close to option A with a mandatory list: every private withdrawal proves membership in the operator's
latest list, and a deposit that is not approved can only leave in public
([L2BEAT](https://l2beat.com/privacy/projects/privacy-pools)). RAILGUN is close to option B: its proofs sit beside the
contracts, not in them, although its relayers do require them
([RAILGUN](https://docs.railgun.org/wiki/assurance/private-proofs-of-innocence)). Checked in December 2026; both change.

## 4. Why "my deposit is on the list" is not enough here

A publisher sees a deposit's sender, asset and amount, and the two notes it made. If the list held those two commitments,
and the proof were "my note's commitment is in this Merkle tree", each of these would pass:

1. **The same note twice.** The pool accepts a commitment that it already has (`NoteTree._append` does not compare).
   Deposit 100 WETH from a clean address, then 100 WETH from another one *with the same secrets*. The second note has the
   same commitment as the approved one.
2. **An approved deposit that carries an old note.** `depositNote` is a join-split, so it can also spend notes of the pool,
   and nobody sees that it does. Deposit one wei from a clean address and spend a 900 WETH note in the same transaction. The
   new note holds 900 WETH and one wei; the publisher saw a deposit of one wei.
3. **A dirty deposit that spends an approved wei.** Read as a transfer, it ties 800 WETH to a clean source.

These apply to option A as well. The pool's own circuit accepts the first two (`circuits/test/poi.test.mjs` runs it), and
that is fine for a pool: no value is created. It only means that a list needs more care than a list of commitments.

**What the prototype does instead.** The pool's events show, for every note, which nullifiers were spent to make it. The
*record* of the note at position `i` of the pool's tree is

```text
record_i = Poseidon(commitment_i, a, b)    a, b = the two nullifiers of the join-split that made the note, or
                                           a = its own order's nullifier and b = 1, when settleBatch made it
```

Two trees hold records, each at its note's own position, with the pool's empty leaf elsewhere:

* **SET**: the notes of the deposits that one publisher vouches for. Its root is `aspRoot`.
* **HISTORY**: every note that was *not* made by a deposit. There is one per pool, and anyone can rebuild it. Its root is
  `historyRoot`.

The position goes into the nullifier, which closes the first hole. The proof shows that the approved deposit spent two empty
notes and nothing else, which closes the second. Deposits are not in HISTORY, which closes the third.

Everything comes from four public events (`Nullified`, `NoteInserted`, `NoteDeposited`, `BatchSettled`). Rebuilt from the
live testnet pool, read-only: 144 events give 55 notes, as many as the contract's `nextLeafIndex`.

## 5. The prototype

| | `poi.circom` | `poi_path.circom` |
|---|---|---|
| For | A deposit withdrawn, or ordered with, directly | Any path of up to 4 steps since the deposit, or none |
| Public inputs | `[aspRoot, nullifier0, nullifier1, tag]` | `[aspRoot, historyRoot, nullifier0, nullifier1, tag]` |
| Proves | One of the two nullifiers is that of a note from a deposit in the set, which spent nothing but empty notes. The other nullifier is an empty note's | The same, for a note that such steps lead to. In every transfer on the way, too, the other input was empty |
| Hides | Which deposit, its amount, which of the inputs was empty | Also which steps, and how many: idle ones look like any other |

`tag` is `keccak256(chain, pool, recipient, reader, expiry) mod p`. The circuit only fixes it: a proof made for one purpose
does not verify for another (checked with real proofs).

**What a reader must check.** The proof alone says nothing. A reader accepts it only if all of this holds:

1. The Groth16 proof verifies with the key of a public ceremony (`docs/CEREMONY_C0_RUNBOOK.md`).
2. The pool published both nullifiers in one transaction, and that is the withdrawal in question. The chain also shows its
   recipient and amount. **The circuit cannot check this: a proof about made-up nullifiers is easy to make.**
3. `aspRoot` is the root of the published list, recomputed from its positions and the chain's events, and every position on
   it was made by a deposit.
4. `historyRoot` is what the pool's events give at some block.
5. `tag` is the hash of this chain, this pool, this recipient, this reader and an expiry that has not passed.

**Tests.** 59 checks, most of them attacks, each stopped by the constraint meant for it. Every attack of §4 is there, and so
are forgeries with selectors that are not bits. 12 mutations of the circuits are all caught (`scripts/mutate-poi.mjs`), and
the under-constraint scan finds nothing. CI compiles both circuits and runs the tests and the scan. It does not run the
mutations: that needs a line in `.github/workflows/ci.yml`, outside this folder.

## 6. Provenance across a swap

`deposit → transferNote → settleBatch → withdrawNote`, hop by hop:

| Step | The chain shows | Stays hidden | In the proof |
|---|---|---|---|
| `depositNote` | Sender, asset, amount, two new notes | Whether it also spent notes of the pool | In SET, and it spent only empty notes |
| `transferNote` (an order) | Sender, asset, two nullifiers, two new notes | The amount, and which note is the order | A step |
| `settleBatch` | The batch's net flows, fee and price; for each order, a nullifier and the note it was paid with | Each order's size, side and owner | A step |
| `withdrawNote` | Sender, recipient, asset, amount, two nullifiers | Which note it spent | The two public nullifiers |

`poi` alone would cover the first and last rows only: nobody who had traded could use it. Three ways to get through the
middle:

| | A path through the history (prototype) | A list that grows | A label in every note |
|---|---|---|---|
| How | The user proves that recorded steps lead from an approved deposit to the note | Each time a note moves, its owner proves it to a publisher, who adds the new notes. RAILGUN works like this | The deposit's label is copied into each note that comes from it |
| Cost | 32,229 constraints | One `poi` at every hop | `joinsplit` 12,692; `batch_swap` N = 4 32,602, which leaves it 140 rows for anything else |
| Pool | No change | No change | New pool, new keys |
| Limit | 4 steps | The user must be online at every hop, and one gap breaks the chain | Notes with different labels cannot be merged |

**Recommendation: the path.** An order and its settlement are two steps; ordering again from the change of an order adds
one; a swap and a swap back are four. For longer paths, combine it with the second way: a publisher who is shown a path
proof can add that payout to its list, and the count starts again. That needs a variant of `poi_path` that names the payout
instead of the withdrawal. It is not written.

**What it does not cover**, by construction:

* a transfer with two real inputs (the wallet never makes one);
* a note received from somebody else, because the sender's keys are needed. No feature of the wallet sends notes to others;
* a path that leaves one pool tree for the next. A tree holds 1,048,576 notes.

**What it does not say.** It speaks for what the user *put in*. The coins received in a swap come from the other orders of
the batch and from the LPs, as in any AMM.

## 7. What a proof gives away

* **The size of the list.** The reader learns that the source is one of the list's deposits. The wallet must show the number
  that matters: how many of them were made before the withdrawal and could have paid for it. It refuses under 10 and warns
  under 50.
* **Several proofs intersect.** Two proofs of the same withdrawal against two lists, or two versions of one list, narrow
  it down to what they share. So: one list version per withdrawal, and the wallet remembers what it has shown.
* **Personal lists.** A publisher who gives each visitor a different list learns who a proof belongs to. So the wallet takes
  lists by content address only, and shows the list's size, date and rule.
* **Downloading.** Asking a server for "my path" names the deposit. So the wallet downloads whole lists and computes the
  path itself. One bit per note is enough: 128 KB for a full tree.
* **Time.** `historyRoot` dates the proof. Use a daily checkpoint, not the latest block.
* **Who pays the gas.** `transferNote` and `withdrawNote` are sent from the user's own account today
  (`frontend/src/hooks/usePrivateSwap.ts`), usually the one that made the deposit. The chain then links them, and a proof
  has nothing left to hide. The pool has relayed versions of both, but the wallet does not use them
  (`docs/MAINNET_DECENTRALIZATION.md` specifies that). **This comes before proofs of innocence.**
* **The reader can pass it on.** `tag` shows whom it was made for, but a copy still convinces others. A variant for one
  reader only ("..., or I know this reader's key") would cost one Poseidon hash (213 constraints) and a selector, and both
  circuits have room for it. A candidate for a second version.
* **Its absence says something too.** Where most withdrawals come with a proof, one without it stands out. The pool cannot
  prevent that. The project can avoid adding to it (§8).

## 8. Lists

Anyone publishes one: a file on IPFS, found by its CID or by an ENS name that points to it. Nobody registers, and no
contract knows it.

```json
{
  "format": "strawberryswap.poi-set.v1",
  "chainId": 42161, "pool": "0x…", "tree": 0, "block": 123456789,
  "rule": "every deposit older than 24 hours whose sender is not on list X as of that block",
  "script": "ipfs://…",
  "notes": "<one bit per position, base64>",
  "root": "0x…"
}
```

* **Positions, not commitments.** The wallet takes the records from the chain. A list cannot name a note that the pool does
  not have, and the wallet refuses a position that no deposit made.
* **A rule that anyone can rerun.** `rule` and `script` let a reader rebuild the list. A list that nobody can rebuild is
  somebody's opinion, and the wallet should say so.
* **The project stays out.** The pool, the relay and the Treasury never read a list. The site preselects none. The relay
  must not ask for a proof; if a relay does, the user can send the transaction themselves or use another one.

## 9. The wallet

**Done: the empty notes.** Every deposit spends two of them, and every order and withdrawal one. Both circuits need their
secrets. The wallet used to make them from random numbers and forget them. `paddingNote` (`frontend/src/zk/notes.ts`) now
derives them:

```text
seed        = the nullifier of the note being spent or, in a deposit, the commitment of the new note
key_j       = Poseidon(label("StrawberrySwap.padding.key"),      user key, seed, j)      j = which of the two inputs, 0 or 1
blinding_j  = Poseidon(label("StrawberrySwap.padding.blinding"), user key, seed, j)      label(s) = keccak256(s) mod p
```

The seed is public and different for every note, and the user's key keeps the rest secret: without it, an empty note's
nullifier looks like any other. The wallet can make the notes again on any device, from the user's signature and the chain.
No contract, circuit or proving key changed, and nothing new shows on the chain.

**Once there are deposits on mainnet, this derivation is fixed for good**: with another one, those already made could no
longer be proven. `circuits/test/wallet-path.golden.json` keeps it in place. It is a path recorded by the wallet's own
engine: a deposit, an order, a batch shared with somebody else and a withdrawal. The wallet's tests have to find its empty
notes again, and the circuits' tests have to prove the whole path, with an implementation of their own and nothing but the
events and the signature.

**The flow, later:**

1. The history shows "Prove where this came from" beside a finished withdrawal.
2. The user picks a list: an ENS name, a CID or a file. The wallet shows its rule, date and size, and "this proof hides you
   among N deposits". If the deposit is not on it, the wallet says so. Nothing leaves the device.
3. The user says who it is for and until when. That is the `tag`.
4. The wallet proves (3.6 s on four cores, §2) and saves a file with the proof, its public inputs, the transaction, the
   list's CID and the block of the history. It sends nothing to anyone.
5. The reader opens a static page on the same IPFS site, drops the file in, and the page runs the five checks of §5 against
   an RPC of the reader's choice.

## 10. Decisions before production code

| # | Decision | Recommendation |
|---|---|---|
| 1 | Option A or B | **Decided on 23 December 2026: B.** No new pool, no trace on the chain |
| 2 | Deriving the padding notes in the wallet before mainnet | **Decided, and done** (§9). It was the only part that could not be added later |
| 3 | Relayed orders and withdrawals before proofs of innocence | **Decided: yes.** Without them a proof hides nothing that the gas payer does not show |
| 4 | Does the site suggest a list? | **Decided: none preselected.** A default list is a curator in practice |
| 5 | Does the project publish a list itself? | *Open.* No |
| 6 | The smallest number of deposits the wallet accepts to hide among | **Decided: refuse under 10, warn under 50** |
| 7 | Include `poi` and `poi_path` in the ceremony of the pool's circuits | **Decided: yes, and in the same audit.** Should they not be ready, a second ceremony: the pool does not depend on them |
| 8 | Proofs that convince only one reader | *Open.* Leave it for a second version |

All the decided ones on 23 December 2026 (`docs/DECISIONS.md`).

## 11. Run it

```bash
cd strawberryswap/circuits && npm ci
node scripts/compile.mjs joinsplit poi poi_path      # needs circom 2.1.9
node test/poi.test.mjs                               # 59 checks
node scripts/headroom.mjs                            # the table of §2
node scripts/mutate-poi.mjs                          # 12 mutations, about a minute
node scripts/setup-dev.mjs joinsplit poi poi_path    # single-party DEV keys, for the next line only
PLAYWRIGHT_MODULE=… node scripts/bench-browser.mjs   # proving times
```
