# C-0: the trusted-setup ceremony

Every proof in this system rests on a key that was made with a secret. Whoever knows the secret can prove anything: withdraw
notes that do not exist, settle batches that nobody ordered, publish any price. Today's keys were made on one machine
(audit finding **C-0**, critical), which is why they are for tests only.

A ceremony replaces that secret with one that nobody knows. Many people add their own, one after another, and each destroys
theirs. **It is enough that one of them does.** This document says how to hold it, and how anyone can check it afterwards.

**Status: rehearsed with throwaway contributions. The real one has not been held** (§9). Nothing here touches a network.

## 1. What needs a key

| Circuit | Constraints | Domain | Who verifies its proofs | What the secret would allow |
|---|---:|---|---|---|
| `joinsplit` | 12,596 | 2^14 | `DarkPool`, `OptionsMarket` | Withdrawing everything in custody |
| `batch_swap_n4` (v2) | 32,614 | 2^15 | `DarkPool` | The same: notes out of nothing, and then withdrawing them |
| `zkdeco_oracle` | 7,164 | 2^13 | `ZkDecoOracle` | Any price, on top of any signature the notary ever gave |
| `poi`, `poi_path` | 7,669 · 32,229 | 2^13 · 2^15 | Nobody on the chain | Lying to whoever reads a proof. No funds |

`zkdeco_oracle` has to be in the ceremony too: the pool trades at its price. The two `poi` circuits can come later, because
the pool does not depend on them (`docs/POI_DESIGN.md`).

**A key belongs to one exact circuit.** Changing a line of it means another ceremony. So the order is: finish the circuits,
have them audited, freeze them, hold the ceremony, deploy.

## 2. Phase 1: reuse the public one

The first half of a setup does not depend on the circuit, so the whole field shares one: the *perpetual powers of tau*, in
the version that Hermez closed with 54 contributions and a beacon. **Never make your own**: it would put the same problem
back.

* **File:** `powersOfTau28_hez_final_16.ptau`. 2^16 is more than the four orders per batch need (2^15) and enough for eight.
* **What identifies it is its hash**, not where it comes from. BLAKE2b-512, as printed in the README of snarkjs 0.7.5, whose
  package is itself pinned by `circuits/package-lock.json`:

  ```text
  6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125
  ```
* **The link in that README no longer works**: on 23 December 2026 it answers 403 for every size. Copies exist elsewhere, on
  GitHub among other places. Any copy will do if the hash matches. Pin one on IPFS next to the ceremony's own files, so that
  whoever checks it in five years can.

```bash
node scripts/ceremony-check.mjs phase1 powersOfTau28_hez_final_16.ptau
```

checks the hash, the size, that it is ready for phase 2, and that its `alpha` and `beta` are the public ones. Those two
numbers stay in every key made from it, which makes it possible to tell where a finished key comes from (§9). One of the
people who verify should also run `snarkjs powersoftau verify` once. It recomputes all 54 contributions and takes long.

## 3. Who

| Role | How many | Does |
|---|---|---|
| Coordinator | 1 | Publishes the files, keeps the queue. Cannot cheat: every step can be checked |
| Contributors | At least 10, and 7 of them **not** from the project, in several countries, some with a name to lose | Take the last file, add their secret, publish the result and an attestation, destroy the secret |
| Verifiers | At least 2 from outside | Run §6 on their own machine and publish what they got |

A contributor needs a computer with Node 22, about half an hour, and nothing from the project but this repository. The first
50 from outside get 21,000 BERRY each for it, if they want to and others can check who they are (`FAIRLAUNCH_SPEC.md` §2).

## 4. Before starting

- [ ] The circuits are audited, and the commit they come from is tagged. No change after that.
- [ ] Everyone compiles them and gets the same files:
      `node scripts/compile.mjs joinsplit batch_swap_n4 zkdeco_oracle poi poi_path` with circom 2.1.9. Publish the SHA-256
      of each `.r1cs`.
- [ ] The phase 1 file is checked and pinned.
- [ ] The beacon is announced (§5.3).
- [ ] The rehearsal passes on the coordinator's machine (§8).

## 5. Phase 2

All commands run in `strawberryswap/circuits`, once per circuit. Files stay in `build/<circuit>/ceremony/`.

### 5.1 The coordinator starts

```bash
node scripts/ceremony-phase2.mjs init joinsplit powersOfTau28_hez_final_16.ptau
```

It refuses a phase 1 that is not the public one. Publish `step_0000.zkey` and `step_0000.json`.

### 5.2 Each contributor, in turn

1. Clone the repository at the tagged commit, `npm ci`, and compile the circuits as in §4.
2. Download the last `step_NNNN.zkey` and `.json` of every circuit into `build/<circuit>/ceremony/`. Check their SHA-256
   against what the previous person published.
3. For every circuit:

   ```bash
   node scripts/ceremony-phase2.mjs contribute joinsplit "Your name or handle"
   ```

   The secret comes from the machine's own randomness and only ever exists in the memory of that process.
4. Publish the new `step_NNNN.zkey` and `.json`, and the attestation below, somewhere of your own: your site, a signed post,
   a gist.
5. Destroy the secret: switch the machine off. If you used one for this only, or a live system without a disk, better.

**Attestation** (copy, fill in, sign, publish):

```text
STRAWBERRYSWAP TRUSTED SETUP — CONTRIBUTION

Who:                 name or handle, and where people can find you
Address for BERRY:   an Ethereum address, or none (docs/FAIRLAUNCH_SPEC.md, 2)
When (UTC):          2027-01-15 18:30
Repository commit:   the tagged one
For each circuit:    circuit, step number
                     SHA-256 of the file I received
                     SHA-256 of the file I published
                     contribution hash (from step_NNNN.json)
Machine:             what it was, its system, how it was kept apart
Randomness:          the system's own; anything I added
Afterwards:          what I did with the machine
I did not keep the secret and I gave it to nobody.

Signature:           PGP, SSH or an Ethereum address, over all of the above
```

If somebody drops out, the queue goes on from the last published file. If a file does not verify, throw it away and go on
from the one before. Nothing is lost.

### 5.3 The beacon

The last word belongs to a random number that nobody could have known when they contributed. Otherwise the last person could
try many secrets and keep the most convenient one.

* **Announce it before the queue closes**: one future round of [drand](https://drand.love), at least 24 hours after the last
  contribution. Its `randomness` is 64 hex digits, and anyone can look it up.
* When it comes out, the coordinator runs:

```bash
node scripts/ceremony-phase2.mjs beacon joinsplit powersOfTau28_hez_final_16.ptau <randomness> "drand mainnet, round 5000000"
```

This writes `joinsplit.prod.zkey`, `joinsplit.prod.vkey.json`, `joinsplit.ProdVerifier.sol` and `ceremony-attestation.json`.
Publish them all.

## 6. How anyone checks it

With the published files in `build/<circuit>/`, the circuits compiled from the tagged commit, and the phase 1 file:

```bash
node scripts/ceremony-check.mjs transcript joinsplit powersOfTau28_hez_final_16.ptau
```

It holds only if:

* the phase 1 file is the public one;
* `snarkjs zkey verify` accepts the key: it was made for *this* circuit from *this* phase 1, and no contribution was skipped
  or replaced;
* there are at least 10 contributions, by different names, and each attestation names the one that is in the key;
* it was closed with the announced beacon;
* the JSON key and the Solidity verifier are, byte for byte, what the proving key exports, and hold the same points;
* somebody contributed at all. In a key without contributions one number (`delta`) is the generator of the curve, and anyone
  can forge proofs for it.

Then look at what no script can see. Do the attestations exist where the contributors published them? Is there **one**
person in the list whom you believe? And look up the beacon's round yourself.

## 7. Into the release

The testnet and CI use the development keys that are committed today. So the mainnet release is built from its own checkout,
never by replacing them on `main`.

| From the ceremony | To | Read by |
|---|---|---|
| `joinsplit.prod.zkey`, `.prod.vkey.json` | `npm run build` in `frontend/`, with `ZK_PRODUCTION_KEYS=1` and `ZK_SRC=<build/joinsplit>` exported, puts them in `public/zk/`, and writes `devKeys: false` and their hashes into the bundle | The wallet |
| `batch_swap_n4.prod.zkey`, `.prod.vkey.json` | `bots/automator/zk/`, without `.prod`, and new `SHA256SUMS`. **Before the site is built:** the build takes its copy from there | Every relay, and the wallet that takes an order back without one |
| `zkdeco_oracle.prod.zkey`, `.prod.vkey.json` | `oracle/zk/`, without `.prod`, and new `SHA256SUMS` | The price relayer |
| Each `ProdVerifier.sol` | `contracts/src/verifiers/`, with the contract renamed: `JoinSplitGroth16Verifier`, `BatchSwapN4Groth16Verifier`, `ZkDecoOracleGroth16Verifier` | `DeployVerifiers.s.sol` |

**The record.** With everything in its place:

```bash
node scripts/ceremony-check.mjs record powersOfTau28_hez_final_16.ptau
```

checks the ceremony of the three circuits once more, as in §6, and that what the table put in place came out of it. Only if
all of it holds does it write `contracts/src/verifiers/ceremony.json`: the hash of phase 1 and, for each verifier, how many
people contributed, the beacon, and the hashes of its source and of its proving key. Commit it with the three verifiers.

```bash
node scripts/ceremony-check.mjs release
```

then compares all of it, now and whenever something changes: one key per circuit, the same in the contract and in whoever
proves, made from the public phase 1, named in the record, and `devKeys: false`. `ops/release/mainnet-preflight.sh` runs it
and stops if it fails.

**The deployment of the verifiers.** `ops/mainnet/deploy-verifiers.sh` runs `release` first, before it loads any key. Then
`DeployVerifiers.s.sol` looks for itself (`contracts/script/CeremonyVerifiers.sol`) and deploys all three or none. For each:

| It asks for | Which stops |
|---|---|
| The record: of the public phase 1, with at least 10 contributions and a beacon | A verifier that nobody checked |
| The hash of the source, as in the record | One that changed after the check |
| `alpha` and `beta`, in the source, of the public phase 1 | One made from another phase 1, whatever the record says |
| `delta` other than the generator | A key that nobody contributed to |
| That same key in the compiled code | Code that is not the source's |

**A record is a file like any other**: whoever can change this repository can write one. It says that somebody ran the
check. So whoever deploys runs `record` too, from the files that the ceremony published, and gets the same file.

After the deployment, compare the code at the three addresses with what `forge build` gives, and publish the addresses
beside the transcript. `DeployMainnet.s.sol` takes those addresses from the environment and does not look at whose keys they
hold.

## 8. Rehearsal

```bash
node scripts/compile.mjs joinsplit batch_swap_n4 zkdeco_oracle poi poi_path
PTAU_POWER=15 node scripts/setup-dev.mjs poi              # makes a development phase 1, if there is none
node scripts/ceremony-check.mjs rehearse                  # poi, about a minute
node scripts/ceremony-check.mjs rehearse joinsplit batch_swap_n4 zkdeco_oracle poi poi_path
```

It holds a whole ceremony in a temporary directory with the real tools: three throwaway contributors, a beacon, the exports,
and the wallet's own release step. It checks the result as in §6 and §7. Then it breaks things and expects each one to be
refused:

| Broken on purpose | Refused by |
|---|---|
| Fewer contributors than required | The count |
| A key that nobody contributed to | `delta` is the generator |
| One digit changed in the Solidity verifier, or in the JSON key | The comparison with the proving key |
| The right key in a verifier with other code | The same, byte for byte |
| An attestation for a contribution that is not in the key | The hashes in the key |
| Another beacon than the announced one | The beacon in the key |
| The key of one circuit said to be another's | `zkey verify` |
| A phase 1 that is not the public one | Its hash |
| A record of another phase 1, of fewer contributions than required, or without a beacon | `release` |
| A verifier or a proving key that the record does not name, or no record at all | `release` |
| Recording a ceremony with too few contributors, or with the wallet on development keys | `record`, which then writes nothing |

**On 23 December 2026:** the five circuits, with three contributions and a beacon each. All 85 checks held, and the 17
forgeries among them were refused. It took 369 seconds on four cores, and 82 with `poi` alone.

The gate of `DeployVerifiers.s.sol` has tests of its own (`contracts/test/mainnet/DeployVerifiers.t.sol`), and
`circuits/test/ceremony.test.mjs` checks that it asks for the same phase 1 and as many people as the checker.

## 9. Where things stand today

`node scripts/ceremony-check.mjs release` fails, as it should: 5 checks out of 6. There are no mainnet verifiers and no
record, and the wallet, the relay and the oracle ship development keys, as the testnet needs. So `DeployVerifiers.s.sol`
reverts, and it will until the ceremony has been held.

* **The verifiers that came in for mainnet are gone** (23 December 2026). `JoinSplitGroth16Verifier.sol` and
  `ZkDecoOracleGroth16Verifier.sol` came with [#52](https://github.com/Adex90/dex-project/pull/52), and
  `DeployVerifiers.s.sol` would have deployed them. Their `alpha` and `beta` were not the public phase 1's, nor those of the
  other file in common use (PSE's `ppot_0080`). They were the same as in the batch verifier of the pool that is live on the
  testnet. Nothing says who ran that phase 1, and whoever did can forge proofs. The batch verifier of #52 went before, with
  batch v2.
* **The testnet does not use the two that were deleted.** On the chain, the live pool's join-split verifier holds the
  development key committed here, and its price comes from a test contract, without proofs. New deployments take their
  verifiers from `test/fixtures`.
* **`main` has them all until this is merged**, together with the script that deploys them. Until then, deploy no verifiers
  from `main`.
* The public phase 1 file has not been checked here. Its official address no longer serves it, and this environment did not
  download it from a third party. That is the first step of the real ceremony.

What this change fixes in the tools: contributions no longer pass their secret on the command line, where other programs on
the machine can read it; `init` refuses an unknown phase 1; every step writes its attestation; and there is a checker.

## 10. Decisions

| # | Decision | Proposal |
|---|---|---|
| 1 | What to do with the two verifiers of #52 | **Decided on 23 December 2026, and done** (§9): removed, and `DeployVerifiers.s.sol` takes only the ceremony's |
| 2 | Orders per batch on mainnet: 4 or 8 | **Decided: 4.** With 8 the proof is about twice as slow |
| 3 | Whether `poi` and `poi_path` are part of it | **Decided: yes**, audited with the rest |
| 4 | Minimum number of contributors | **Decided: 10, at least 7 of them from outside.** The checks ask for the 10 (`MIN_CONTRIBUTORS`). Who is from outside, only people can tell |
| 5 | Who is invited, and who verifies | Names, before anything is announced |
| 6 | The beacon | A drand round, announced with the queue |
