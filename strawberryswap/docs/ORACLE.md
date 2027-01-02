# The zk price feed

> **⚠ Testnet is a TRUSTED BOOTSTRAP.**
>
> On testnet, Rothbard Tecnologías Financieras operates both the price endpoint and the notary that vouches for it.
> The proof verifier uses single-party DEV keys. **Testnet prices are therefore only as trustworthy as the operator.**
> The zero-knowledge proof shows that the price came from the endpoint's response. It does not make the endpoint or
> the notary honest.
>
> This disclosure must appear wherever testnet prices are shown: this document, the contracts' NatSpec, and the app's
> testnet build. It stays until independent providers and a decentralized notary are in place.

`DarkPool` takes its price from an `IZKOracle`, fixed at deployment, and refuses any price older than 60 s or stamped
in the future. Until Phase 1, the only `IZKOracle` implementations were test mocks; the README listed this as mainnet
blocker #2. `ZkPriceFeed` (`contracts/src/oracle/ZkPriceFeed.sol`) is the production implementation. Phase 2 adds the
off-chain pipeline that keeps it fresh: the price endpoint, the notary and the relayer (`oracle/`, below).

## How a price reaches the pool

```text
price endpoint ──TLS──► notary (signs the body's commitment)
       │
       ▼
relayer: Groth16 proof of circuits/zkdeco_oracle ──submit──► ZkPriceFeed ──latestVerifiedPrice──► DarkPool
                                                                │
                                                     ZkDecoOracle.verifyAttestation
                                                     (proof + registered notaries)
```

1. **The endpoint** serves the circuit's canonical object, `{"symbol":"ETHUSD","price":3456.789012,"ts":1767225600}`,
   which must fit in 96 bytes. On mainnet the price is in the pool's quote asset, not in dollars. With DAI, which is
   provisional (`docs/DECISIONS.md`, 2), the symbol is `ETHDAI`.
2. **The notary** signs `(providerId, bodyCommitment)` for that response. The testnet has one. On mainnet there are three,
   and two of them have to sign the same response ([below](#two-notaries-out-of-three)).
3. **The relayer** proves that the committed body contains the hidden instrument, the price and the timestamp. Proving
   takes about a second for 7,164 constraints. The relayer then calls `submit`. Relaying is permissionless: the relayer
   pays the gas and is trusted for nothing.
4. **`ZkPriceFeed`** checks the attestation and keeps the newest one. On mainnet it gives it to nobody while Chainlink's
   feed says that the quote asset is not worth a dollar ([below](#what-the-quote-asset-is-worth)).
5. **`DarkPool`** reads it on every rebalance and every value-moving batch.

## The off-chain pipeline (Phase 2)

`oracle/` is one Rust crate, `zk-oracle`, with three services. The notary's key lives in AWS KMS: the notary holds a
key id, never key material. The relayer's gas key lives in KMS too, behind the relayer vault
(`vaults/threshold-signer --role relayer`, Phase 4). The vault signs `ZkPriceFeed.submit` only, and the relayer holds no
key and no KMS permission.

```text
Coinbase ┐
Kraken   ├─► price-endpoint ──HTTPS──► notary ──► relayer ──EIP-1559, signed by the relayer vault (KMS)──► ZkPriceFeed.submit
Bitstamp ┘   GET /v1/ETHUSD           POST /v1/attest    Groth16 proof (snarkjs)
             (fail closed)            KMS signs the       preflight eth_call
                                      body's commitment   every ~15 s
```

### price-endpoint: the data provider

* **Sources.** It polls the public ETH-USD tickers of Coinbase, Kraken and Bitstamp every 2 s. Their prices are
  strings, parsed exactly: no floating point anywhere.
* **In DAI,** the provisional quote asset of mainnet. With `--symbol ETHDAI` it also polls DAI-USD every 4 s, and serves
  one divided by the other. Coinbase and Bitstamp no longer trade DAI. So its sources are Kraken; Coinbase's market of
  USDS, which Sky's converter turns into DAI one for one; and Chainlink's feed on Arbitrum One, which it reads through
  an RPC. At start it checks that the contract at that address is that feed.
* **The rule.** Quotes received in the last 10 s count. The endpoint takes their median, drops any quote more than
  1 % away from it, and needs **two** quotes left. The price is the median of those.
* **DAI has to be a dollar.** While it is more than 2 % away from one there is no price, however well its sources agree
  (`docs/FAIRLAUNCH_SPEC.md` §4.1). It is enough that Chainlink says so: an exchange that halts goes on answering with its
  last trade, and two of them would outvote it. No exchange can stop the price alone, because Kraken's market is thin.
  `ZkPriceFeed` checks it too, by itself ([below](#what-the-quote-asset-is-worth)).
* **Fail closed.** With fewer than two agreeing quotes, `GET /v1/ETHUSD` answers 503: no price, so the notary attests
  nothing, the feed ages out, and DarkPool stops trading on it. A stale feed stops the pool; a wrong price would be
  traded against.
* **One body a second.** The first request in a second makes the body, and everybody else who asks in that second gets the
  same one. On mainnet two notaries have to sign the very same body, and each fetches it by itself.
* **The body.** Otherwise it serves the circuit's canonical object, stamped with its clock:
  `{"symbol":"ETHUSD","price":3456.78,"ts":1767225600}`. Digits are canonical: no leading or trailing zeros, at
  most 10 decimals. It sends `Cache-Control: no-store`, and TLS is terminated in front of it.

### notary: the trust anchor

On `POST /v1/attest`:

1. **It fetches the body itself**, over HTTPS, without following redirects, at most 96 bytes. A relayer cannot hand
   it a body to sign. This is model (a) of the circuit: the notary vouches that the body came from the provider.
2. **It checks** the body against the circuit's grammar, byte for byte. It must be for the configured instrument and
   stamped within 5 s before, or 2 s after, the notary's clock.
3. **It commits and signs.** It computes the body's Poseidon commitment and has KMS sign
   `ZkDecoOracle.notaryDigest(providerId, bodyCommitment)`.
4. **It self-checks.** It encodes the signature as the contract wants it (low s, `v` of 27 or 28) and recovers its
   own address from it before handing it out.

`GET /v1/info` names the notary's address, which `ZkDecoOracle` must have registered for the provider. A request within
a second of the last attestation gets that attestation again, so KMS signs at most once a second however often the
notary is asked.

### relayer: trusted for nothing

Every 15 s, one cycle:

1. **Attest.** It asks all the notaries at once, and goes on with the first ones that signed the same body: as many as the
   oracle's `threshold`. It waits for nobody else. If that is more than one, it asks just after a second begins; and if the
   second changed between them all the same, it asks again, up to three times.
2. **Check.** It checks each attestation as the contract will: the provider, the canonical body, the commitment, and
   a low-s signature by a notary registered on chain.
3. **Skip what is not new.** If the feed already holds this observation or a newer one, the cycle ends here.
4. **Prove.** `circuits/scripts/prove-zkdeco.mjs` proves the statement in a child process, in about a second.
   * The witness holds the query salt. It goes to the child on stdin only, never to disk or the command line.
   * The child gets an empty environment and a deadline.
   * The child verifies the proof against the verification key. The relayer then checks its five public signals
     against the attestation.
5. **Preflight.** `submit` runs as an `eth_call` first. If the chain's clock trails the observation's stamp
   (`FromTheFuture`), the relayer waits for it, up to 4 s. Any other refusal ends the cycle without a transaction.
6. **Push.** It sends an EIP-1559 transaction signed by its KMS key, bound to the chain id. The caps:

   | cap | default |
   |---|---|
   | max fee | 2 gwei |
   | priority fee | 0.1 gwei |
   | gas | 2 M, which covers Arbitrum's L1 data cost on top of ~260 k execution gas |

   When twice the base fee is above the cap, it does not push. What others tip never stops it: the tip is cut to its own cap
   first. The nonce is the chain's next one, asked for each time. So a push that the node refused, or whose answer got lost,
   costs that price and none of the next ones. Nor does it ask for the signature of a push that it cannot pay: without gas it
   goes on trying, and uses up none of the signatures that its vault gives an hour. Prices are back a few seconds after
   somebody sends it some.
7. **Try again.** After a cycle that was refused or failed, the next one comes 5 seconds later instead of a whole interval.
8. **Or start afresh.** Each request has its limit: 5 s for a notary or the vault, 10 s for the node. After 3 minutes of trying
   in vain (`--give-up-after-secs`), whatever the reason, the relayer ends with an error. Run it under something that starts
   it again, as the testnet's machine does.

**At start**, the relayer checks three things and refuses to run on any mismatch:

* the salt and symbol commit to the feed's `queryCommitment`;
* the notaries that answer are ones `ZkDecoOracle` registered for the feed's provider, none of them twice, and enough for
  its `threshold`;
* the RPC's chain id is the one given.

Each cycle prints one line: `PUSHED` (and whose signatures it carried), `NOTHING_NEW`, `QUOTE_OFF` (the feed gives nobody a
price, so a push would only cost gas), `REFUSED` or `FAILED`. When a notary stops answering, the relayer says so, once, and
again when it is back.

### Keys and custody (testnet)

| key | where | permissions | what a compromise allows |
|---|---|---|---|
| notary | KMS, `ECC_SECG_P256K1`, `SIGN_VERIFY` | the notary's role: `kms:GetPublicKey`, `kms:Sign` on this key only | attesting any price within the feed's bounds, until a new oracle and feed are deployed (the registry is immutable) |
| relayer gas key | KMS, same spec, behind the relayer vault | the relayer vault's principal, on this key only; the relayer itself has none | through the relayer: only what the vault's policy allows, submits of this feed's own attestations within the window's caps; through the vault's principal: spending its gas balance. Neither can push anything the feed would refuse |
| query salt | a file, mode 0600 | read by the relayer | revealing the instrument behind `queryCommitment` |

* **Low s.** KMS returns DER signatures, which may have a high s. alloy's `AwsSigner` normalizes them to low s and
  recovers the parity from the key's public key.
* **Audit trail.** Every signature is a KMS call, logged by CloudTrail.
* **Interim custody.** KMS is the testnet's interim custody (decision 3). A threshold (MPC) signer replaces it before
  mainnet, behind the same `Signer` trait.
* **Never on the command line.** No service takes a key, or the salt, on its command line or from its environment.
  The relayer never shows its RPC URL, which may hold an API key: not at start, and not in its errors, which are
  redacted.

### Proving artifacts

* **Committed, not rebuilt.** `oracle/zk/` holds the circuit's wasm, the DEV proving key and its verification key,
  with `SHA256SUMS`. The setup draws fresh randomness, so a rebuilt key would not match the committed verifier.
* **Checked against the verifier.** `tests/zk_artifacts.rs` checks every constant of `OracleGroth16Verifier.dev.sol`
  against the verification key, and CI checks the hashes.
* **DEV keys.** Like every verifier today, mainnet needs keys from a multi-party ceremony.

### Running it

```bash
# On the endpoint's host (TLS in front of 127.0.0.1:8080)
price-endpoint --listen 127.0.0.1:8080

# On the notary's host: AWS credentials from the instance role
notary --provider-url https://<endpoint host>/v1/ETHUSD --provider-id 0x<providerId> \
       --kms-key-id <notary key ARN> --kms-region <region>

# On the relayer's host: the relayer vault (its own user; AWS credentials for the relayer key only), then the relayer
threshold-signer --role relayer --chain-id 421614 --rpc-url <Arbitrum Sepolia RPC> --kms-key-id <relayer key ARN> \
        --feed 0x<ZkPriceFeed> --executor 0x<SearcherExecutor> --max-fee-eth-per-window 1 \
        --socket /run/strawberryswap-vault/relayer.sock --allow-uid <relayer uid>
relayer --rpc-url <Arbitrum Sepolia RPC> --chain-id 421614 --feed 0x<ZkPriceFeed> \
        --notary-url https://<notary host> --salt-file /etc/zk-oracle/ethusd.salt \
        --vault-socket /run/strawberryswap-vault/relayer.sock
```

On mainnet, `--notary-url` takes all three, separated by commas. The endpoint, the notaries and the relayer get
`--symbol ETHDAI`, and the endpoint `--rpc-url` with an RPC of Arbitrum One. `query-commitment --symbol ETHDAI` prints what
the feed is deployed with. Each binary documents its flags with `--help` and prints
the trusted-bootstrap disclosure when it starts.

## The rules `submit` enforces

Cheap checks come first and the proof last. A refused push changes nothing.

| rule | refused with |
|---|---|
| Only the configured provider is accepted. | `WrongProvider` |
| Only the configured instrument (its `queryCommitment`) is accepted. A valid XAUUSD proof cannot be pushed to an ETHUSD feed. | `WrongInstrument` |
| The observation must be strictly newer than the stored one. There are no replays and no going back. | `NotNewer` |
| The observation must not be in the future. DarkPool would treat a future stamp as stale and stop until the chain caught up. | `FromTheFuture` |
| The observation must be at most `maxSubmissionDelay` old when pushed (at most 60 s; 30 s on testnet). A relayer cannot hold attestations back and pick the price it prefers. | `TooOld` |
| `minPrice <= price <= maxPrice <= 1e24` (DarkPool's `MAX_PRICE`). This is a sanity range against unit or parsing errors, not a substitute for honesty. | `PriceOutOfBounds` |
| The attestation must verify in `ZkDecoOracle`: the Groth16 proof, plus the signatures of as many different registered notaries as its `threshold`. The call is a STATICCALL and cannot re-enter. | `InvalidAttestation` |

**Units.** The circuit attests the price of one whole token0 in token1, scaled by 1e18. DarkPool prices raw units, but
it only accepts 18-decimal tokens (`BadDecimals`), so the attested value *is* the pool's price. For the same reason,
the testnet pool needs an **18-decimal USD stablecoin**. Circle's test USDC has 6 decimals, so we will deploy an
18-decimal test USD.

**Freshness.** `latestVerifiedPrice()` returns the **observation** time, so DarkPool's 60 s window measures how old the
data really is. Before the first push it returns `(0, 0)`, which DarkPool treats as stale. Keeping the feed fresh is
the relayers' job. On testnet, a relayer pushes every ~15 s, and anyone can run another.

**Cost.** A push costs the relayer **260,661 gas** with one notary: the first push, into a cold storage slot, as measured in
CI by `test_gasOfAPush`. Most of that is the Groth16 pairing check. As whole transactions (base cost and calldata included),
the pipeline's end-to-end test measures about 285,000 gas for the first push and 268,000 for each one after it, and some
7,000 more with two notaries (the calldata cost moves by a few dozen gas with each proof's bytes). Proving takes 0.8 to 1 s
in CI, and a full cycle under 2 s. At one push every 15 s, that is about 1.5 B gas a day: affordable on an L2 such as
Arbitrum, and not on Ethereum mainnet.

## Trust model

A price is as honest as:

1. **The data provider.** On testnet, our endpoint.
2. **The provider's notaries**, registered immutably in `ZkDecoOracle`. Until in-circuit TLS verification exists, they are
   the trust anchor. On the testnet there is one, and its key alone can attest any price within the feed's bounds. On
   mainnet it takes two of three.
3. **The circuit and its trusted setup.** Today these are DEV keys from a single party.
4. **The chain's clock.** Freshness is measured against `block.timestamp`. On Arbitrum the sequencer sets it, and the
   protocol only keeps it within hours of L1 time. So the feed's windows, and DarkPool's own 60 s rule, assume an honest
   sequencer clock. A sequencer that backdated blocks could make a stale price look fresh.

On mainnet Chainlink can stop the pool, and nothing else (next section).

A wrong price is not harmless. `flashRebalance` moves the pool toward the oracle, so a false price lets a searcher move
the pool to it and keep the difference at true prices. That is why the price source is a mainnet blocker, not a detail.

### What the quote asset is worth

*Decided and built on 24 December 2026. Mainnet only: the testnet's coin has no price to look up.*

`ZkPriceFeed.latestVerifiedPrice` first asks `quoteOk`, which reads Chainlink's price of token1 on the same chain. If that
is more than 2 % away from a dollar, older than `quoteMaxAge`, or not there, the answer is `(0, 0)`, no price, as before the
first push. It never reverts, whatever Chainlink's contract does.

* **It does not trust the service or its notaries.** They stop when the asset leaves the dollar as well, but somebody who
  could sign a wrong price could also not stop.
* **The price that was pushed is still there.** `lastObservation` gives it, for the relayer, which has to know what is
  newer, and for the site. Nobody should trade at it.
* **Chainlink can stop the pool, and nothing else.** No price comes from there. If it retires that feed, trading ends for
  good, and everything can be taken out (`docs/FAIRLAUNCH_SPEC.md` §4.1).
* **After a stop of the sequencer** Chainlink's answer may be hours old and still count. The service looks at the market
  itself, and is what stops the pool then.

### Before mainnet

* **Independent providers.** Each has its own pinned response template. The feed takes a median across k of n.
* **Three notaries in different hands** (below), by name: who they are is open (`docs/FAIRLAUNCH_SPEC.md` §4.5).
  In-circuit TLS verification would remove them one day. `IZKDecoOracle`'s public inputs are designed so that this swap
  needs no contract change.
* **A multi-party trusted-setup ceremony** for every circuit (audit item C-0).
* **An external audit.**

### Two notaries out of three

*Decided on 23 December 2026, and done in the contracts and in the services.*

`ZkDecoOracle` keeps a set of notaries per provider and one `threshold`, both fixed when it is deployed. A proof carries
exactly that many signatures, by different notaries, over the same `(providerId, bodyCommitment)`. `DeployMainnet` accepts
three notaries and a threshold of two, and nothing else. `DeployTestnet` registers its one notary with a threshold of one,
which is a proof of 353 bytes.

| | One notary | Two that must both sign | **Two out of three** |
|---|---|---|---|
| A stolen key | Can attest any price | Can do nothing | Can do nothing |
| A lost key | No price ever again | No price ever again | Nothing happens |
| Two stolen, or two lost | – | Any price, or none | Any price, or none |

* **They sign the same body, not two prices that are close.** With a tolerance, whoever stole a key could shade the price by
  that much every time. This way there is none.
* **It costs little:** one more signature to check, about 7,000 gas on a push of some 270,000, and still one proof.
* **It cannot be repaired.** Nobody can replace a notary. When one key is lost, plan a new oracle, feed and pool, before a
  second one is.

**How two of them get the same body**, when each fetches it by itself:

1. **The endpoint** has one body a second.
2. **The relayer** asks the three at once, just after a second begins, and takes the first two signatures over the same
   body, ordered by address. On the testnet the same program works with one.
3. **Its vault** signs a push whose proof carries one signature (353 bytes) or two (418).
4. **The notary** did not change: it signs what it always signed.

**When one stops answering**, prices go on with the other two, and `WARNING: notary <URL>` in the relayer's log is the only
sign. Whoever runs a relayer has to watch for it: with one more gone, the prices end.

**What is missing is who runs the three.** Each needs its own machine, its own key and its own account. Whoever reaches two
of them can sign any price.

## Testnet configuration (decided)

| | |
|---|---|
| Chain | Arbitrum Sepolia: sub-second blocks, first-come-first-served sequencing |
| Market | WETH / 18-decimal test USD, priced by attested ETHUSD |
| Heartbeat | a push every ~15 s, decoupled from rebalances |
| `maxSubmissionDelay` | 30 s (inside the engine's 45 s and the pool's 60 s windows) |
| Endpoint and notary | operated by Rothbard: the trusted bootstrap disclosed above |
| Operator key | AWS KMS, interim. A threshold (MPC) vault replaces it before mainnet. |

## Tests

| suite | what it shows |
|---|---|
| `test/ZkPriceFeed.t.sol` | Every rule above, one by one, against a verifier the test controls. The verifier is called with STATICCALL. A fuzzed sequence of pushes is accepted exactly when the rules allow, and the stored time never goes back. |
| `test/ZkPriceFeedQuote.t.sol` | **The quote asset.** The band and the age to the last unit. Chainlink's feed failing in eleven ways, a call that reverts, an answer cut short and one that burns its gas among them: no price, no revert, and it comes back without another push. What it says beyond its answer, however long, does not matter. A fuzzed answer, time and settings follow exactly the rule of the price service. With a real `DarkPool`, trading stops in the same second and refunds, notes and the LPs' part get out. Settings that could not work, and a coin that is no dollar today, are not deployed. |
| `test/ZkPriceFeedIntegration.t.sol` | Real Groth16 proofs of an ETHUSD series 15 s apart, against the DEV verifier and a test notary, read by a real DarkPool. Freshness ages out at 60 s from the observation. The series advances and replays are refused. Tampered price, time, body commitment, signer or length are refused, as is another provider's genuine attestation. A flash rebalance lands the pool on the attested price and pays the Treasury 80 % of the harvest. |

`test/fixtures/FeedFixtures.sol` is generated by `circuits/scripts/gen-feed-fixtures.mjs`. Every proof is verified
locally before it is written, and the proving key matches the committed `OracleGroth16Verifier.dev.sol`. The CI job
"Contracts (Foundry; build, tests)" runs these suites with every other Foundry suite. `test/NotaryVector.t.sol` pins
`notaryDigest` to the vector the Rust notary is tested against.

The pipeline's suites (`oracle/`, CI job "Oracle pipeline"):

| suite | what it shows |
|---|---|
| unit (`src/`) | **The circuit's grammar.** The canonical body matches the fixture generator. Poseidon commitments match circomlibjs on the ETHUSD and XAUUSD fixtures. The notary digest matches the contract's. **Aggregation.** The median, outlier and quorum rule. **The command line.** Flags, and the salt file's mode. |
| `tests/kms.rs` | **AWS KMS, through the production code path.** A stand-in speaks KMS's wire protocol and signs with a test key, so alloy's `AwsSigner` runs as in production. Signatures come out low s even when KMS answers high s. Transactions are signed for the configured chain only. |
| `src/vault.rs` (unit) | **The relayer's vault signer.** The relayer signs through the vault as an alloy `TxSigner`: only a relayer vault is accepted, one whose chain, feed or caps would refuse every push is named at start, and a signature that does not recover to the vault is rejected. |
| `tests/endpoint.rs` | **The endpoint over stand-in exchanges.** The median, two of three, an outlier dropped. It fails closed with one source, a split, or malformed tickers, and recovers. However fast the market moves, a second has one body. In DAI it follows both prices, stops when DAI is more than 2 % away from a dollar on either side, when its sources disagree or one is left, when Chainlink alone says so, and comes back. Chainlink's feed is checked before it is used. |
| `tests/notary.rs` | **The notary over KMS.** It signs only a fresh canonical body of its instrument. It refuses stale or future stamps, another symbol, padding, a non-canonical price, reordered keys, oversize bodies, errors and redirects, and KMS sees none of these. It signs at most once a second under load, and it needs https. |
| `tests/notaries.rs` | **Three notaries, of which two have to sign,** each the real service with its own key. One of them is lost, hangs, or is somebody else's and signs a false price: the price is still the endpoint's, nobody waits for it, and a lost one is named. With two lost there is none. A stranger, one notary behind two URLs and another instrument do not count. |
| `tests/relayer.rs` | **The relayer with the real notary and the real prover.** The pushed attestation and the proof are exactly what the feed checks, with one notary (353 bytes) and with two (418). It refuses an unregistered notary, a wrong salt, and a feed preflight refusal, all without a transaction. It pushes nothing while the feed's own check of its quote asset fails. It waits for a lagging chain clock. It runs on its heartbeat and stops on shutdown. It gives up on a node that does not answer, and leaves after trying in vain for long enough. Its errors never show the RPC URL's key. The prover rejects other public signals, a bad witness and a missed deadline. |
| `tests/zk_artifacts.rs` | **The committed verification key is the deployed verifier's.** All 26 constants. |
| `tests/e2e_anvil.rs` | **End to end, in CI.** The three binaries and the relayer vault run as processes against stand-in exchanges and KMS. The dev verifier, `ZkDecoOracle` and `ZkPriceFeed` are deployed on anvil. Four cycles push proven prices, signed by the relayer vault, and when the market moves to 3,500 the feed follows. Every `PriceUpdated` comes from the relayer's KMS address, and KMS signs exactly one digest per push. A relayer with the wrong salt refuses to start. Then the same with three notaries, of which two have to sign, and the price in DAI, which the feed checks, as on mainnet: one is killed, and the pushes go on with the signatures of the other two; another one is killed, and a market at 9,000 never gets in. And with a node that refuses one push and loses its answer to another: the next ones get there. |
| `cargo audit`, in CI (`ops/ci/cargo-audit.sh`) | **The dependencies.** Cargo.lock has no known vulnerability, unsound crate or yanked version beyond the documented exception in `oracle/.cargo/audit.toml`. The production build has no local private-key signer. |

## Not done yet

* **The local stack.** The local deployment (`script/DeployLocal.s.sol`) keeps `DevLiveOracle`. The pipeline runs
  against `ZkPriceFeed` in the anvil end-to-end test, but no deploy script wires them together yet.
* **The engine's live reads** are done (Phase 3): every tick it reads this feed through the pool, as DarkPool does,
  in its one batched request. `bots/hft-engine-rust/tests/live_e2e.rs` runs the pipeline, the vault and the engine
  together on anvil.
* **The testnet deployment** comes in Phase 5: the KMS keys, the hosts, the 18-decimal test USD, and the app's testnet
  disclaimer.
