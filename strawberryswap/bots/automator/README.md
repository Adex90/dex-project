# automator — shielded batch relayer

Receives swap **intents** from retail users, batches them, has the `batch_swap` circuit proven, and submits ONE
`DarkPool.settleBatch` transaction. Written in Go, stdlib-only apart from the canonical Poseidon (`go-iden3-crypto`)
and `x/crypto` for Keccak.

```
 user wallet                     Automator (this service)                         chain
 ───────────                     ────────────────────────                         ─────
 1. JoinSplit proof  ──────────────────────────────────────────────────────────►  transferNote
    (own key): note → INTENT NOTE  [owner = unspendable BATCH key; terms in blinding]
 2. intent opening ─(sealed, Tor)─► POST /v1/ohttp ─► open ─► validate ─► queue (RAM only)
                                    every epoch (± jitter):
                                      sync note tree ◄──────────────── NoteInserted events
                                      batcher: choose feasible intents, uniform price, payouts, nets
                                      prover:  batch_swap Groth16 proof (private tmpfs, wiped)
                                      chain:   settleBatch(calldata) ─► automator vault (local, KMS key) ─► tx
                                                                      or ─(Tor)─► signer gateway ─► tx
 3. scan NoteInserted, take the mask off its amount (keyed by destBlinding) ────  payout note
 4. JoinSplit proof (own key): withdrawNote ───────────────────────────────────►  tokens
```

**Trust:** the Automator learns each intent (it must, to prove it) but can *never* spend, redirect or keep a user's
funds — the circuit only pays `destPubKey`, at least `minOut` and at most `maxSlipBps` below the oracle, before the
deadline, or refunds `refundPubKey` after it. It can censor; any user can then run `automator batch-witness`/`prove` over
their own intents (two or more: a batch with swaps has no fewer), or wait for the deadline and take the order back from
their browser, without any Automator. Nor can it keep from an owner what they were paid: that is in the proof, masked for
them alone (`docs/BATCH_V3.md`).

**Batches (v3, `docs/BATCH_V2.md` and `docs/BATCH_V3.md`):** at least two swaps, or refunds only; a fee of 5 bps on
the net flow. Fee, floor and price margin are the pool's constants: the node reads them when it starts, and does not
start on a pool of another batch version. A batch with swaps pays for its own gas: the pool's Treasury pays it back to
the account that sends it. The node tries each batch on the latest state before it sends it. If the pool refuses it
because somebody else has closed one of its orders in the meantime, the others go again at once without that one,
twice at most in an epoch. If it refuses the swaps for another reason, because one of its tokens lost part of the
balance, say, the refunds go without them. If a batch fails on the chain all the same, or gets lost, its orders go in
the next one: a proof is good for five minutes, and after that they are `queued` again.

## Packages

| package | role | verified by |
|---|---|---|
| `field`, `notetree` | BN254/Poseidon, incremental tree mirroring `NoteTree.sol` | golden vectors from the JS reference |
| `intent` | intent terms, note commitment/nullifier, the mask over what was paid | unit tests + golden |
| `batcher` | selection, closed-form clearing price, payouts, nets, witness | golden (entire witness), property test K'≥K, scenario tests |
| `prover` | `snarkjs` wrapper (private tmpfs, process-group kill, public-signal check) | fake-prover tests + **real proof settled on-chain** |
| `chain` | ABI encoder (== `cast`), JSON-RPC reader, the automator vault's client (EIP-1559 RLP, capped fees, broadcast) or the remote-signer client | `cast calldata` golden; the EIP-1559 payload == alloy's (`testdata/eip1559.vault.json`, also checked by the vault); stand-in vault and node |
| `privacy` | listener/log/HTTP/egress guarantees G1–G5 | `privacy_test.go` |
| `ohttp` | sealed requests and answers (G6): Oblivious HTTP over the standard library's HPKE | the RFCs' own examples; the wallet's implementation and a third one (`e2e/ohttp-gateway.mjs`) in the frontend's tests |
| `server`, `service` | HTTP intake, epoch loop | fake-chain end-to-end tests |

## API (sealed requests only)
The node answers `POST /v1/ohttp` and `GET /healthz`, nothing else. The first takes Oblivious HTTP (RFC 9458): a request
encrypted to the relay's public key (HPKE with P-256, HKDF-SHA256 and AES-128-GCM) and its answer encrypted back to that
request, both padded to 1 KiB blocks. Inside:

* `POST /v1/intents` (JSON, ≤2 KiB, big integers as strings) → `202 {receipt}`; `GET /v1/intents/{receipt}` →
  `{state: queued|inflight|settled|refunded|dropped, txHash}`; `GET /v1/info`, whose `version` is the batch format
  (3): a wallet made for another one refuses before it moves funds;
* `POST /v1/relay` (JSON, ≤32 KiB) → `202 {txHash}`: a proven withdrawal or transfer, sent from the relay's account.

A note must exist in the tree before its intent is accepted — that is the anti-spam rule, because per-IP limits are
impossible by design.

The private key comes from `AUTOMATOR_OHTTP_KEY` (64 hex characters, `openssl rand -hex 32`); `serve` does not start
without it. `automator pubkey` prints the public half, which the site is built with (`NEXT_PUBLIC_AUTOMATOR_PUBKEY`). A
wallet never takes that key from the network, where whoever is in front of the relay could swap it, and never falls back
to a clear request: with a new key, rebuild the site.

## Privacy guarantees (and their limits) — see `deploy/README.md`
G1 no non-loopback listener · G2 no peer address or identifying header reaches any handler · G3 logs cannot contain
IPs, onion names, identifiers or fine timestamps · G4 all egress via Tor with per-destination isolation · G5 intents
in RAM only, no core dumps · G6 nothing in front of the node can read a request or an answer. **Not** hidden: that a user
connects to Tor (from their ISP); a browser's address and the times it asks, from a CDN in front of the relay when the
browser is not Tor Browser; traffic-timing correlation by a global adversary; the intent *contents* from the Automator
itself.

## Run
```bash
go test ./... && go vet ./...
go build -o automator ./cmd/automator
./automator serve --config deploy/config.vault.example.json  # testnet: Tor + the automator vault, see deploy/README.md
./automator serve --config deploy/config.example.json        # or Tor + a remote signer gateway
./automator batch-witness --state state.json --out witness.json && ./automator prove --witness witness.json --snarkjs … --wasm … --zkey … --out proof.json
```
