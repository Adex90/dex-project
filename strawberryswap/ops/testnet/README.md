# The testnet, version 3: one machine, one line per step

Installs on AWS everything that the version 3 testnet needs, and moves the public site's relay to it: the relay, the ETH/USD
prices, and the bot that keeps the pool next to them. It is all done from AWS CloudShell, in the browser. Nobody logs into the
machine, and nothing has to be copied from one step to the next.

**Testnet only.** Development keys, tokens without value, and prices that we sign ourselves (`docs/ORACLE.md`). Nothing here
is for mainnet.

## The steps

The first line brings the script. `COMMIT` is the one to install, its 40 characters, and everything is taken from it:

```bash
V=COMMIT; curl -fsSL https://raw.githubusercontent.com/Adex90/dex-project/$V/strawberryswap/ops/testnet/cloudshell.sh -o ~/testnet && bash ~/testnet use $V
```

| | Step | What it does | What it changes |
|---|---|---|---|
| 1 | `bash ~/testnet use COMMIT` | Is this the account that holds the site? | Nothing |
| 2 | `bash ~/testnet create` | Shows what it will create and asks. Five keys, a firewall and a machine, which then compiles its programs: 10 to 20 minutes | New things in AWS, about $28 a month |
| 3 | `bash ~/testnet deploy` | Says how much test ETH to send, and where. Then tries the deployment without sending anything, sends it, and checks every contract | Arbitrum Sepolia |
| 4 | `bash ~/testnet prices` | Starts the prices and the bot, and waits for a price on the chain that agrees with the market | The new machine |
| 5 | `bash ~/testnet relay` | Starts the relay. Nobody reaches it yet | The new machine |
| 6 | `bash ~/testnet switch` | Keeps a copy of the site, asks, and points the public address to the new relay | CloudFront: one origin |

Every step checks the account before anything else, ends with a line that starts with `RESULT`, and can be repeated: it does
what is missing. If CloudShell closes in the middle, run the same line again.

After the sixth, the site is published from GitHub: the variable `AUTOMATOR_PUBKEY` gets the relay's public key, and the
deployment's manifest is merged as `contracts/deployments/421614.json`. Both are at `https://SITE/v1/deployment`, which the
machine serves. Compare the key's mark, 16 characters, with the one that `relay` printed: a key from the network alone proves
nothing.

**And whenever it is needed:**

* `bash ~/testnet status`: every service, the price and its age, the gas that is left and for how many hours of prices, memory
  and disk. Before any of the three runs out of gas it says **SEND TEST ETH**, and where to. A service that ends is started
  again 5 seconds later, and here it says how many times. `prices` ends by itself after 3 minutes of trying in vain.
* `bash ~/testnet stop relay`, `start relay`, and the same with `prices`. Without prices no swap settles, and withdrawals and
  refunds go on. Without the relay the site takes no orders, and withdrawals go on.

## The way back

* **Until step 6** nothing public has changed. The version 1 relay and site do not know about any of this.
* **After step 6:** `bash ~/testnet back` points CloudFront to the version 1 relay again and puts the copy of the site back.
  Keep the old machine until the new site has been tried on a real phone.
* **`bash ~/testnet delete`** removes what `create` made. It refuses while the site uses the machine. The keys go 7 days later.
* **To another commit:** `use` with it, and `create` again: the machine compiles it beside the one in use, which goes on
  working, and changes over at the end. If no program changed, or it already has that commit, it takes seconds.

## What is on the machine

```text
CloudFront ──8088──► front (nginx) ──socket──► relay ──► vault: automator ─┐
  (nobody else)        │                                                   │
Coinbase, Kraken,      │ TLS, inside                                       ├─► AWS KMS, a key each
Bitstamp ──► endpoint ─┴──► notary ──► prices ──► vault: relayer ──────────┤
                              └──────────────────────────────── signs ─────┤
                            rebalancer ──► vault: operator ────────────────┘
```

* **Who signs.** Four roles and four keys in KMS, plus the deployer's, which the machine cannot use. A key's own rules say
  that nobody but its signer signs with it, whatever other permissions they have (`stack.yaml`). Each vault signs one function
  of one contract, within limits of gas and amount per hour (`vaults/threshold-signer`).
* **Who gets in.** CloudFront, to one port. There is no port 22: AWS Systems Manager reaches the machine from the inside.
  Only root and the four signers reach the machine's own credentials.
* **What the front door lets through:** `POST /v1/ohttp`, sealed to the relay's key, and `GET /v1/deployment`, which is public.
  No header of the request goes further, so the relay never sees an address, and nothing is written down.
* **The relay talks to the chain directly**, not through Tor, and says so when it starts. Its operator is known here, and the
  same machine pushes the prices. A relay that hides where it is needs `bots/automator/deploy`.
* **Orders that wait** are kept encrypted on the disk, so a restart does not forget them.

## Gas, in test ETH

The deployer needs 0.065: 0.02 for each of the three that send transactions, and the deployment itself, about 0.001. At the
testnet's 0.02 gwei, as measured on the chain from 29 December 2026 to 1 January 2027:

| | Each | A day |
|---|---|---|
| A price, every 30 seconds | 286,000 gas | **0.017** |
| A rebalance | 176,000 gas | 0.001, for some 300 of them |
| A batch | 2.0M gas | 0.00004 each |

So **0.02 pays for 29 hours of prices**, and `status` says how many are left and where to send more. When nobody is trying
anything, `bash ~/testnet stop prices` costs nothing. Without gas neither the prices nor the bot ask their vaults for
signatures, which are so many an hour: once there is test ETH they go on by themselves, within seconds.

## Why some numbers are what they are

* **A price every 30 seconds** and not every 15: `DarkPool` takes prices up to 60 seconds old, and it costs half.
* **The bot reads the chain every 3 seconds** and not ten times a second: Arbitrum's public node answered 2 of 50 such reads
  with something else than *too many requests*, and every one at one a second.
* **Its gas limit is 900,000:** Arbitrum adds a part for Ethereum, which has reached 409,000 on this testnet.
* **The bot runs without its model's markup** (`--no-markup`). With it, some $0.90, 70 rebalances on this testnet started only
  from 0.39 % away from the market, and left the pool at 0.28 %: the pool keeps 80 % of what a rebalance earns, so the markup
  counts five times. The fee covers a difference of 0.05 %, and a batch that takes more than that out of the pool waits. On the
  31 hours of prices of those rebalances, one pair of opposite orders in four would have waited more than five minutes, and one
  in twenty more than thirty, which is when an order expires. Replayed without the markup, the bot starts from 0.11 % and goes
  all the way: one pair in 300 waits more than five minutes, and none thirty. It makes some 290 moves a day instead of 55, and
  the pool and the bot earn about the same.
* **`calibration.json`** is the lab's (`hft-engine/python-sim`), from ETH's prices of 8 to 28 December 2026. Without the markup
  it only says how much the bot's own inventory weighs in its price. Make another when ETH moves a lot:
  `python run_sim.py --symbol ETH --days 20 --gamma 0.0041 --horizon 1 --label eth-testnet`.
* **2 GB of memory:** compiling peaked at 1.4 GB. The machine adds 3 GB of disk as extra memory.

## How it was tried

**On every change, by CI** (`ops/soak/tests/test_testnet.py`): the template's firewall, keys and metadata; that every service
is started with options that its program has; what `status` says about gas; and what `cloudshell.sh` does with a stand-in for
the `aws` command: nothing in the wrong account, nothing without a *yes*, one origin changed and put back.

**By hand, on 28 December 2026,** from the first line to `delete`: a machine with Amazon Linux 2023, 2 processors and 2 GB,
stand-ins for AWS ([moto](https://github.com/getmoto/moto), and one of our own for STS and KMS, where each role can use only
its own key), a local chain with the testnet's id, and the real prices of Coinbase, Kraken and Bitstamp.

* The machine compiled its programs in 11 minutes. With the wallet's own code, two opposite swaps were settled there about a
  minute after the second. Another device, which never spoke with the relay, found both payouts and withdrew them **with the
  relay switched off**. The same went well while the machine compiled an update.
* `ops/release/verify-live.mts` passed against the site built from this deployment's manifest, with everything behind one
  address.
* **And what went wrong on purpose:** the deployment cut off after 9, 15 and 27 of its 28 transactions, every service killed
  at once, the machine restarted, no notary for a minute, another machine's manifest, a commit that does not exist and one
  that does not compile. Each time it went on by itself or with the same line again, and what was running went on.

**Not tried:** AWS itself. The stand-ins check neither permissions nor the firewall's rule for CloudFront. Nor days on end on
the public node, or a real phone.
