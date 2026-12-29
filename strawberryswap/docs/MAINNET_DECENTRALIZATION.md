# Mainnet without a single point of failure

The pool has no owner. What people use to reach it does: today one AWS account serves the site and runs the only relay, and
one company makes the price. This document says how the site leaves AWS, how anyone can run a relay, what still depends on
somebody, and what an auditor has to read before real money goes in.

**Status: specification.** The pieces marked *exists* are in the repository and tested; the rest is to be written. Facts
about other services are of December 2026: verify them live before mainnet.

**The chain, the quote asset and the three notaries are open** (`docs/DECISIONS.md`, `docs/FAIRLAUNCH_SPEC.md` §4.5). Where
this document says Arbitrum One or DAI, it is the provisional answer, not a decision.

## 1. What depends on whom

| Piece | Today (testnet) | If it disappears | Mainnet |
|---|---|---|---|
| Contracts | Nobody can change or pause them | – | The same |
| The coin that ETH trades against | A test token | – | **Open.** Provisionally DAI, on Arbitrum One. A public vote of Sky's can destroy DAI there, with two days' notice, the pool's too. Everything else gets out (`docs/FAIRLAUNCH_SPEC.md` §4.3) |
| Site | S3 and CloudFront, one account | Users cannot reach the pool with a click. Funds are safe | IPFS and ENS (§2, §3) |
| Relay | One, its address and key built into the site | No orders are filled. Each one waits until its deadline, and then its owner takes it back (§4.5) | Any number (§4) |
| Way out without a relay | The browser: withdrawals at any time, and an order's refund once it has expired (§4.5) | – | The same |
| Price | One endpoint, one notary, one relayer, one operator | After 60 seconds, no batches or rebalances. Withdrawals go on | Independent providers (`docs/ORACLE.md`); **the least decentralised piece** |
| What that coin is worth | Not asked: a test token | – | Chainlink's feed on the chain. While it is silent, or says that the coin is no dollar, there are no batches or rebalances: for good, if it is ever retired. Withdrawals go on (`docs/FAIRLAUNCH_SPEC.md` §4.1) |
| Signing keys | AWS KMS (relay, price relayer, notary, operator) | Their services stop. None of them can move users' funds | Not AWS (§5) |
| RPC | One public endpoint built into the site | The site stops reading the chain | Several, and the user's own |
| Treasury | One admin account | – | Multisig or MPC |

## 2. The site on IPFS

### 2.1 The same build gives the same address

*Exists.* The site is static files and nothing else: no server, no third-party fonts, no API. Every address, the relay's key
and the hashes of the proving keys are inside the bundle, so its CID says exactly which contracts and keys it uses.
`ops/release/publish-ipfs.sh` computes it with fixed options (CIDv1, raw leaves, fixed chunks).

**Checked:** two clean installs and builds of the same commit, in two different folders, give the same CID. Until this
change they did not. Next numbered its modules with a hash that included the folder's path, so two people got two CIDs from
the same code, and nobody could have confirmed a release. `next.config.mjs` now leaves the path out. This was tested on one
system (Linux, Node 22.23): build with the same Node version, and compare another operating system before relying on it.

**The release**, for the tagged commit and the deployment's manifest:

```bash
cd strawberryswap/frontend && npm ci
export NEXT_BUILD_ID=<tag> ZK_PRODUCTION_KEYS=1 ZK_SRC=<the ceremony's build/joinsplit>    # for the whole build
node scripts/env-from-manifest.mjs ../contracts/deployments/42161.json --automator-url … --automator-pubkey …
npm run build
(cd ../circuits && node scripts/ceremony-check.mjs release)
```

The variables are exported because `npm run build` prepares the proving keys itself: without them it would mark the
ceremony's keys as development ones. The last line would catch that.

Two people who do not share a machine run it and compare CIDs. **No CID is published before both have the same.**

*To write:* `publish-ipfs.sh` refuses any chain but the testnets, on purpose. For mainnet it has to require
`ceremony-check.mjs release` to pass and no testnet banner, instead of the opposite.

### 2.2 Kept alive

IPFS serves what somebody keeps. For each release:

* pin it with **three** services in different companies and countries, plus a node of the project's own and one that is
  not. `ipfs pin remote` is already in the script, for one service;
* attach the site as a CAR file, with its SHA-256, to the release on GitHub: anyone can put it back with `ipfs dag import`;
* once a day, from outside, fetch `index.html` and the proving key through two public gateways and compare their hashes;
* never unpin a release while its pool is in use. People keep old links.

## 3. ENS

A name, for instance `strawberryswap.eth`, points to the current CID.

```bash
CID=$(…)                                                            # from publish-ipfs.sh
echo "0xe301$(ipfs cid format -v 1 -b base16 "$CID" | cut -c2-)"    # the contenthash (EIP-1577; checked against its example)
```

1. The name belongs to a multisig, never to one person's wallet. **Whoever controls it can replace the site with one that
   steals.** It is the last piece of central power, and the most dangerous.
2. The multisig calls `setContenthash(namehash(name), contenthash)` on the resolver. Each signer builds the site first and
   compares the CID.
3. The new CID is announced 72 hours before, with the commit and how to reproduce it.
4. Each version also gets a name that never changes: `v1.strawberryswap.eth`, a wrapped name cut off from its parent (its
   fuses burned) and then sent to an address that nobody controls. It lasts while the main name is renewed, and anybody can
   pay for that. Whoever does not want to trust the multisig uses that one.
5. The site shows its own version and CID, and a link to how to check them.

**Reaching it.** A browser with IPFS and ENS, or IPFS Companion with a local node, needs nobody. Most people will use a
gateway like `eth.limo`, and a gateway is a company with a domain: in April 2026 attackers
[took over that of eth.limo](https://discuss.ens.domains/t/resolved-eth-limo-was-down-dns-hijacked/22068) for a time through
its registrar. ENS and IPFS were not touched, but whoever came through the gateway could have been given anything. So:
publish at least two ways in, say which one trusts whom, and never use a DNS name of the project's own as the only door.

*Works today:* the site needs the root of an address (`<cid>.ipfs.<gateway>`, an ENS name). It does not work under
`gateway/ipfs/<cid>/`.

## 4. Any number of relays

### 4.1 Where it starts from

* The wallet knows **one** relay. Its address and key are in the build (`NEXT_PUBLIC_AUTOMATOR_URL`, `…_PUBKEY`), and
  requests are sealed to that key (*exists*).
* A relay cannot steal, change an order, invent one, or keep from an owner what they were paid: the proof decides. It can read
  the orders sent to it, delay them, and choose which to put together.
* **Nobody has to be authorised.** `settleBatch` takes a batch from anyone. An operator needs the code, a key with some ETH
  for gas, and the committed proving key.
* `POST /v1/relay` sends a proven withdrawal or transfer from the relay's account (*exists*). **It is not usable yet:** the
  wallet has no code for relayed withdrawals, the relay's vault signs `settleBatch` and nothing else, and the relay does not
  say what fee it wants (it has one minimum for all assets, in units that mean different things for WETH and for dollars).

### 4.2 Discovery

A list, not a registry: `relays.json`, built into the site and replaceable by the user. (A registry comes with version 2 of
BERRY, as a second list that asks nobody: `BERRY_V2_BOND.md`. This one stays.)

```json
{
  "format": "strawberryswap.relays.v1",
  "relays": [
    { "url": "https://relay.example", "onion": "http://….onion", "key": "<HPKE public key, hex>", "operator": "who", "since": "2027-02-01" }
  ]
}
```

* The key comes from the list, never from the relay: whoever stands in front of it could swap it. A relay with a new key
  needs a new list.
* The one in the site changes with a release, so it is covered by the CID. Adding a relay to it is a pull request with three
  requirements, all mechanical: it answers, it has settled batches on the testnet for 14 days, and somebody answers for it.
* **The user can add their own**, by address and key, in the settings. That is what keeps the list from being a permission.

`GET /v1/info` gains `fees: { "0": "…", "1": "…", "2": "…" }` (the minimum for a relayed withdrawal, per asset, in that
asset's units), `nextCutoff`, `lastBatch` and `syncedBlock`. The wallet refuses a relay with another version, batch key or
batch size, as it does now.

### 4.3 Orders: one relay at a time, the same for everybody

A batch needs two orders. If each wallet chose a relay at random, five relays would have a fifth of the orders each, and at
the start none of them could fill anything (`ops/economics/README.md`). So relays are a queue and not a pool:

1. The wallet takes the **first healthy one in the list's order**. Healthy: `/v1/info` answers within 5 seconds, and its
   `syncedBlock` is less than two minutes old.
2. If the order is not on the chain after two cutoffs, the wallet offers to send it to the next. The note is the same;
   nothing has to be signed or proven again.
3. If two relays end up with the same order, only one batch can include it. The slower one finds out when it tries its batch
   before sending it, and makes another at once without that order (*exists*): the others in it keep their turn, for one
   more proof. In the second or two after the try its transaction can still fail. Then it pays the gas, and the others wait
   some five minutes, until that batch cannot settle any more. So the wallet moves on only after the wait, and never sends
   to two at once.
4. The order's owner is told what that costs: one more operator has read it.

When there are enough orders for several relays (as a guide, 200 a day), the rule can change to a choice by the order's
size or pair. It is a rule of the client: no contract changes.

### 4.4 Withdrawals: a proof per relay

`withdrawNoteRelayed` binds the relay's address and its fee into the proof, and only that relay can send it. To change
relay, the wallet proves again: 1.7 s on four cores.

1. The wallet asks the relays for their fees and takes the first healthy one below the user's limit.
2. It proves, sends, and waits for the transaction: two minutes.
3. If it does not come, it proves again for the next one. There is no risk of paying twice: both spend the same note.

**Here the choice should be random** among healthy relays: withdrawals need no company, and spreading them keeps any one
relay from seeing them all.

**Orders can leave the same way** (`transferNoteRelayed`), and should. Today the user's own account sends the transaction
that places an order, so the chain shows who placed one, when, and which asset it sells; only the size is hidden. Through a
relay the account disappears. The asset stays visible: hiding it takes another circuit.

*To write:* the wallet's side (proof, fee, failover); fees per asset in the relay; and a vault policy for
`withdrawNoteRelayed` and `transferNoteRelayed`, with its own limits, best with a key of its own.

### 4.5 No relay at all

An open order's note can only be spent by a batch, so if every relay vanished its owner would be stuck. They are not: anyone
may send a batch, and one with refunds only needs neither a price nor a second order. **So the wallet takes an expired order
back by itself** (*exists*, `docs/CLIENT_SIDE_PROVING.md` §5). Nobody's funds depend on a relay being online. It took no
change to the contracts or the circuits.

* **When:** from the order's deadline on. Until then the order is a promise that nobody can take back, its owner included. A
  relay gives expired orders back with its next batch, so this is for when none does, or for who would rather not wait.
* **What it costs:** the gas, 1.87 million for two orders, because the Treasury pays for batches with swaps only. And 26 MB the
  first time: the batch circuit's key and program, the same that every relay uses, checked against the hashes in the bundle.
* **What it shows:** that this account took back so many orders. Not which ones, of what asset, or how much.
* **What it needs:** the site, from wherever it came, some node of the chain, and a little ETH in the account.

## 5. Keys and services outside AWS

* **The relay** runs on any Linux machine: one binary, its proving key, Tor. What ties it to AWS is where its gas key lives
  (KMS, behind the vault). For independence, the vault needs a second way to sign: an HSM or a cloud other than AWS. The
  relay already supports a remote signer (`signerUrl`).
* **The notaries' keys** matter more: they vouch for prices, and they cannot be replaced, because `ZkDecoOracle` fixes them
  when it is deployed. With one key, losing it would end the pool's trading for good, and whoever stole it could sign
  prices. So mainnet has three notaries in different hands, and a price needs two of them: one key can be lost or stolen
  without consequence (`docs/ORACLE.md`). Withdrawals are safe either way.
* **No service of the project can stop withdrawals.** That is true today and has to stay true.

## 6. The chain underneath

Which one is open: Arbitrum One is provisional, and Ethereum has to be compared with it first (`docs/FAIRLAUNCH_SPEC.md`
§4.5). What follows is about Arbitrum One, and is part of that comparison.

* **Arbitrum's sequencer** can delay a transaction but not refuse it for ever: sent through Ethereum, it can be
  [forced in after about a day](https://docs.arbitrum.io/sequencer). The site should link to how to do that with a
  withdrawal.
* **Its software can now filter by address.** Since August 2026 the code is there, for forced transactions too, and it is
  [switched off on Arbitrum One](https://developer.arbitrum.io/launch-arbitrum-chain/chain-config/sequencer/compliance-filtering).
  Switching it on is up to those who govern the chain and takes effect after 7 days. A pool that nobody can stop is only as
  unstoppable as its chain. Watch that setting, and tell users the day it changes.

## 7. What has to be audited

Lines of code without comments or blank lines, measured on this commit.

### In scope: it holds or moves funds, and cannot be changed afterwards

| | Lines |
|---|---:|
| `DarkPool.sol` | 519 |
| `NoteTree.sol` (notes, nullifiers, tree) | 132 |
| `Treasury.sol` | 95 |
| `ZkDecoOracle.sol`, `ZkPriceFeed.sol` | 185 |
| `FairLaunch.sol`, `Berrycoin.sol` | 115 |
| `LiquidityRewards.sol` (BERRY for LPs, over a year) | 112 |
| `PoolLauncher.sol` (the pool and its first deposit; used once) | 37 |
| `Groth16Adapters.sol`, `GenericGroth16Adapter.sol` | 77 |
| `Math`, `SafeTransfer`, `ReentrancyGuard`, interfaces | 131 |
| **Solidity** | **1,403** |
| `batch_swap.circom` (N = 4) | 300 |
| `joinsplit.circom` | 129 |
| `zkdeco_oracle.circom` | 150 |
| `merkle.circom` | 22 |
| `poi.circom`, `poi_path.circom` and what they share | 231 |
| **Circom** | **832** |

The proof-of-innocence circuits move no funds and the pool does not depend on them. They are here because they share the
ceremony, and because a mistake in them would let somebody pass off a bad origin as a good one.

And three things that are not lines: `DeployMainnet.s.sol` with its parameters; the ceremony
(`docs/CEREMONY_C0_RUNBOOK.md`), where the auditor runs the check; and that contracts and circuits agree on the order of the
public inputs. **Two separate teams**, one for the circuits and one for the contracts: few do both well, and the serious
bugs live in between.

### Next in line: it cannot take the pool's funds, but it can lose a user's

The wallet's core, `frontend/src/zk` (902 lines of TypeScript): how keys come from a signature, how notes are encrypted
and found again, and how an order is taken back without a relay. A mistake there loses notes for ever, whatever the
contracts do. A focused review, before large amounts.

### Out of scope for the first version

| | Why it can wait |
|---|---|
| `OptionsMarket.sol` (242) | A contract and funds of its own; the pool does not know it. Do not deploy it until it is audited |
| The rest of the site | It shows and sends. What it can break is covered by the wallet's core and by the CID |
| `SearcherExecutor`, `EngineLens` (90) | The searcher's own money |
| The relay, the vault, the price services | They cannot take users' funds. They need a review of their own as services |
| `TestToken`, `TestnetDisclosure`; the bank, fund and RWA modules in `contracts/src` | Not part of the pool, and not deployed |

**What had to be frozen before the audit was decided on 23 December 2026** (`docs/DECISIONS.md`): the split of the rebalance
harvest, 70 % to the LPs; four orders per batch; two notaries out of three. **Not yet frozen**, and to settle before the
audit: the chain and the quote asset, because the price feed's band and perhaps the price relayer depend on them.

## 8. Decisions

| # | Decision | Proposal, or what was chosen |
|---|---|---|
| 1 | Who holds the ENS name | A multisig of 3 out of 5, with at least two people from outside the project |
| 2 | A name per version whose record cannot be changed | Yes |
| 3 | The refund from the browser (§4.5) before launch | **Decided: yes, and done.** It is what makes "nobody can stop you leaving" true |
| 4 | Orders and withdrawals through a relay before launch | **Decided: yes.** Without that, whoever pays the gas ties them to their owner |
| 5 | Who runs the second and third relay | Two operators from outside, named before launch |
| 6 | One notary or several | **Decided: two out of three, and done in the contracts and the services** (`docs/ORACLE.md`). Who runs the three is still open |
| 7 | Whether to launch without `OptionsMarket` | **Decided: yes** |
