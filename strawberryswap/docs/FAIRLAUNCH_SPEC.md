# BERRY on mainnet: who gets it, what it is for, and what the pool is quoted in

Three decisions that have to be taken before the first mainnet deployment, because none of them can be changed after it.

**Status: specification. The rules, the split and the quote asset were decided on 23 December 2026** (§5,
`docs/DECISIONS.md`). The contracts exist and are tested. The scripts that would build the mainnet list from chain data do
not exist yet, and no list has been generated. Market numbers are from December 2026, marked **[live]**: verify them live
before mainnet.

## 1. What the contracts already fix

| | |
|---|---|
| Supply | 21,000,000 BERRY, minted once, in the constructor, all of it to `FairLaunch`. No mint, no owner, no pause, no upgrade |
| Who gets it | The accounts and amounts under one Merkle root, fixed at deployment. Nobody can add, remove or change an entry |
| Claim | 90 days. Anyone may submit a claim, and it can only pay the account that it names |
| What is not in the list, or not claimed | After the 90 days, anyone can send it to `0x…dEaD` |
| Team, treasury, investors | Nothing, unless they are entries of the public list |

Two consequences shape everything below:

* **The list comes before the pool.** `DarkPool` takes BERRY's address in its constructor, so BERRY, its root and the list
  must exist first. Nobody can be rewarded for having used the pool on mainnet, unless an entry of the list is a contract
  that does it later (§3).
* **What is built today:** `frontend/scripts/fairlaunch.ts` turns `allocations.<network>.json` into the root and the proofs,
  the same for everybody, and refuses duplicates, bad addresses, development accounts and more than the supply. What is
  missing is the step before: from the chain to `allocations.mainnet.json`.

## 2. The list

### 2.1 Principles

1. **Only the past counts.** The snapshot block is older than the first public word about the rules. Nobody can do anything
   about it any more.
2. **Score what was really spent, in proportion.** Whoever split their activity over a hundred wallets spent the same money
   and gets the same total. Anything counted *per wallet* (days active, transactions, a minimum per person) pays whoever has
   more wallets, so it may only be used to leave wallets out.
3. **Testnet activity counts zero.** It costs nothing, so it says nothing.
4. **Rules and data, never judgement.** Two people who run the scripts get the same root. Nobody is added by hand.

### 2.2 Rules

Fixed on 23 December 2026, every number included. Nobody outside hears of them before they are published.

| Step | Rule |
|---|---|
| **Snapshot** | The first Arbitrum One block of a UTC day at least 30 days before the rules are published. Window: the 365 days before it |
| **Who can be in it** | Addresses without code at the snapshot (a delegation under EIP-7702 is not code for this) |
| **What counts** | Swaps with WETH on one side, sent by the address itself to a router on a published list. Arbitrage bots trade through contracts of their own, so they stay out without anyone having to name them |
| **Score** | For each of those swaps: the fee paid to the pool, plus the gas paid, in ETH at that day's price. The sum over the window |
| **Left out** | First transaction less than 180 days before the snapshot; fewer than 6 different months with activity; a score under 0.01 ETH; exchanges, bridges and routers, from public label lists pinned by commit |
| **Clusters** | Addresses that belong together count as one: the first ETH of both came from the same address (unless it funded more than 1,000, like an exchange), or one sent funds to the other within the window. The scores add up; the payout goes to the address with the highest score |
| **Cap** | 0.25 % of the supply per cluster. What it cuts off is shared out among the others in proportion, until nobody is over it |
| **Amount** | `part of the list × score ÷ sum of scores`, rounded down to whole BERRY. The rounding is not allocated, so it burns |

**Why the clusters, if the score is linear?** Because of the cap and the minimum, the only two places where splitting or
merging could change a result.

### 2.3 Reproducible

* **Input:** the logs and receipts that the rules need, and the price of ETH at the snapshot block (§3.1), extracted from
  any archive node, published with their SHA-256 and the query that produced them. Router, exchange and bridge lists: files
  in this repository.
* **Code:** in `ops/fairlaunch/`, integers only, no network access in the scoring step. Output: `allocations.mainnet.json`,
  then `npm run fairlaunch -- --network mainnet`.
* **Acceptance tests**, before it runs on real data:
  * splitting one wallet's history over *k* wallets of one cluster changes nobody's amount;
  * without the cap, splitting it over *k* unrelated wallets never gives a larger total;
  * the order of the input does not matter, and the sum never passes the supply;
  * a small fixed data set gives a root committed to the repository.
* **Two independent runs.** Someone outside the project extracts the data again and gets the same root. The deployment waits
  for that.

### 2.4 Published with the list

Accounts and clusters; how many clusters have more than one address, and the largest; the share of the ten largest; the
Gini coefficient; what each filter left out; every entry that is a contract, with its source; how much is not allocated.
**Do not deploy** if the ten largest, the LPs' contract aside, hold more than 10 % between them, or if any entry cannot be
explained by a rule.

### 2.5 Calendar

| When | What |
|---|---|
| T − 45 days | The checklist of the quote asset is run again, and has to pass (§4.3). Rules, lists and code are published. The snapshot block is already in the past. The account that will deploy is fixed too: the address of the LPs' contract, an entry of the list, follows from it (§3.2) |
| T − 35 | The extracted data and the first list |
| T − 35 to T − 14 | Public review. An objection has to show that a rule was applied wrongly. There are no exceptions |
| T − 14 | Final list and root. Second, independent run |
| **T** | The checklist of §4.3 once more, and then the deployment. The 90 days start |
| T + 90 | Anyone calls `burnUnclaimed` |

### 2.6 What to know about it

* **It ties addresses to a history**, one that was already public. A claim is public too. The recipient can then deposit the
  BERRY into the pool and keep it as a private note.
* **A list of users of privacy tools would be a gift to whoever wants one.** It is not among the criteria for that reason.
* **Drawing up the list is an act of whoever draws it up**, unlike running a pool that nobody controls. Sanctioned
  addresses, securities law and tax are questions for a lawyer before T − 45 (§5).

## 3. What BERRY is for

**Today, nothing beyond being held in private.** In the pool, BERRY is `token2`: it can be deposited, moved and withdrawn as
notes. Batches trade `token0` and `token1` only. It gives no vote, pays no fee and secures nothing.

| Option | What it would take | Judgement |
|---|---|---|
| **A. Genesis incentive for LPs** | A contract, immutable, that provides liquidity for its depositors and pays them BERRY by time and amount over 12 months. It has to be its own contract because the pool's shares cannot be transferred. Its address is an entry of the list | **First choice, and written** (§3.1). The one use that answers a problem the pool has: rebalances take some 2.9 % a year from its LPs at today's volatility (`ops/economics/README.md`), and at the start there will not be enough fees to make up for it. Needs auditing *before* the list closes |
| **B. Bond for relayers** | A relay would sign a promise with each withdrawal it accepts ("on the chain before time T"), and a contract would burn the bond of whoever breaks it: the signature, and a note still unspent after T, prove it. Today's relay signs nothing | **Second version**, with relayed withdrawals. It cannot cover orders: a batch may rightly leave one out, for lack of a second order or because of its price. Nor can it see a leaked order. And a bond is worth what BERRY is worth, which at the start is nothing certain: ask for part of it in ETH |
| **C. Collateral in `OptionsMarket`** | Nothing in the contract: it takes any plain ERC-20, so covered calls on BERRY can be written today. The site's form only offers the pool's pair | **Yes, for the cost of a form.** Always 100 % collateralised, so BERRY's price endangers nobody. Somebody has to want to buy the calls |
| **D. Collateral for loans** ("Lombard") | A lending module, which this folder does not have, liquidations, and a price feed for BERRY that is hard to manipulate | **No, for now.** A new and thin token is the worst collateral there is. One bad debt would be the end of it |
| **E. A share of fees or of the Treasury** | A staking contract and a change to the Treasury | **Not without a lawyer.** It is what most looks like a security |
| **F. A discount on the fee** | A proof of ownership inside the batch circuit, which has 132 rows left | **Not possible** with batches of four |

**Decided:** A at launch, if its contract is written in time for this audit. If not, launch with the whole list for users
and say so, rather than promise a use. B is for the second version; D, E and F no. C waits for `OptionsMarket`, which is not
in the first version.

**Split of the 21,000,000:**

| | Users, by §2 | Genesis incentive (A) | Team |
|---|---:|---:|---:|
| With A | 14,700,000 (70 %) | 6,300,000 (30 %) | 0 |
| Without A | 21,000,000 | – | 0 |

What rounding leaves out, and what nobody claims, burns. The team has no entry.

### 3.1 The LPs' contract

`contracts/src/tokens/LiquidityRewards.sol`, written on 24 December 2026. *Not audited.* Whoever provides liquidity through
it earns BERRY by the second for 365 days, and can take the liquidity out at any time. It has no owner, and withdrawing does
not touch BERRY, so nothing about the reward can hold anybody's money back.

**What a share earns.** There is a *target*: the liquidity with which all of the 6,300,000 are paid out. Below it, each
share earns the same whoever else is there. Above it, all of them split the full amount. What is not earned that way burns
at the end.

Without a target, a deposit of one dollar that happened to be alone would earn 17,000 BERRY a day. With one, it earns what
a dollar earns, and an LP knows from the first day how much BERRY that is.

**The target is $1M**, decided on 24 December 2026. With ETH at $1,515 **[live]**:

| Target | In shares | BERRY a year for each $1,000, up to the target | Paid out if there is $250,000 on average | Price of BERRY that makes up for what rebalances take (2.9 % a year) |
|---|---:|---:|---:|---:|
| $250,000 | 3,211 | 25,200 | 100 % | $0.0011 |
| **$1M** | 12,846 | 6,300 | 25 % | $0.0046 |
| $5M | 64,229 | 1,260 | 5 % | $0.0229 |

All of it is then paid out only if the pool reaches the size that the rest of the documents count on, where an order of
$50,000 that meets no other in its batch costs 5 % (`GTM_FIRST_10.md` §2.6). A lower target would have paid more for each
dollar, and all of it even to a pool that stays smaller than that.

**In the contract it is a number of shares**, √(token0 · token1). `DeployMainnet` works it out from the million and one
setting, `REWARDS_ETH_PRICE`: the price of ETH at the list's snapshot block (§2.2), from Chainlink's ETH / USD feed on that
chain **[live]**, rounded down to whole dollars. The contract's address follows from it and is an entry of the list, so with
another price the second builder would get another root. The shares do not change afterwards, and the target in dollars
moves with ETH: if ETH doubles between the snapshot and the launch, the pool opens with a target of $1.41M.

* **It ends.** After a year only fees are left. If they are not enough by then, the liquidity will leave.
* **It is tied to one pool.** Nobody can change it, so if the pool had to be replaced, this BERRY could not follow. The LPs
  would take their liquidity out, and what they had not earned by then would burn at the end of the year.
* **The project earns nothing from it.** The first deposit goes to the pool directly (§3.2). Should the project ever provide
  liquidity through this contract, it says so in public.
* **Liquidity that goes to the pool directly earns no BERRY**, and put there in this contract's name it is lost. This
  contract also takes the exact proportion of the two tokens, and leaves the rest with its owner. The pool would keep it.

### 3.2 How the list can pay a contract that does not exist yet

It looks like a circle: the list is in BERRY's constructor, BERRY's address in the pool's, the pool's in the LPs' contract,
and the address of that contract in the list. It opens in one place. `PoolLauncher` creates the pool, so the pool's address
follows from the launcher's, and the launcher's from the account that deploys. BERRY does not come into it.

1. **Before the list is final**, four things are fixed: the account that will deploy, `RELEASE`, the price of ETH that turns
   the target into shares (§3.1), and the commit. `forge script script/DeployMainnet.s.sol --sig 'forTheList()'` then prints
   the contract's address.
2. That address goes into `allocations.mainnet.json` with 6300000 BERRY, like any other entry.
3. **On the day**, `DeployMainnet` checks that the list pays that address before it sends anything. It deploys BERRY,
   launches the pool, claims the entry, and deploys the contract on top of its BERRY.
4. If it stops half way, anybody can finish it within the 90 days: `--sig 'finishRewards()'`.

**Until that day** one has to believe that the deployer will launch the published pool, as one has to believe that they will
use the published list. The address of the LPs' contract already fixes its code, its target and where its pool will be, but
not what will be there. **From then on** there is nothing to believe: anyone can compare the code at each address.

**The pool comes with its first deposit**, in one transaction. That deposit fixes how much of the reserves is virtual, for
good. A stranger who made it first, with one dollar, would leave a pool that a small move of the price empties; with a few
wei, one that never trades. The deployer puts in `VIRTUAL0` and `VIRTUAL1`, some $1,500 are enough, and the treasury's
admin owns it.

## 4. The quote asset

`token1` is what prices are given in, what half of the liquidity is, and what LPs, relayers and the Treasury are paid in.

### 4.1 Two things the code asks for

* **18 decimals.** `DarkPool`'s constructor refuses anything else. USDC and USDT have 6: they would need a wrapper or
  another version of the pool.
* **A price in the quote asset, not in dollars.** `ZkPriceFeed` holds one number and assumes that it is WETH in `token1`.
  `minPrice` and `maxPrice` are limits against typing errors, not against a depeg.

A pool quoted in DAI with a price in dollars would take for granted that DAI is worth one. What happens when it is not is no
theory. LUSD is at $1.03 today **[live]**. WETH is then worth 1,472 LUSD while a feed in dollars says 1,515. Whoever notices
sells WETH until the pool is at 1,472, and from there hardly anybody can trade: a seller of WETH gets 2.8 % less than the
feed says, more than the bound of a normal order allows, and a buyer is refused because the pool would be selling below its
oracle (`ValueLeak`). Orders end in refunds until the two agree again.

**So the price is in DAI, and there is none while DAI is not a dollar.** Built on 24 December 2026, all of it outside the
contracts:

1. **The price endpoint** serves `ETHDAI`: ETH-USD divided by DAI-USD, each the median of three public sources, of which two
   have to be there and agree (`oracle/src/sources.rs`).
2. **It stops** when DAI is more than 2 % away from a dollar, or when its sources disagree. What Chainlink says is enough by
   itself, because an exchange that halts goes on answering with its last trade. After 60 seconds the pool has no price, and
   batches and rebalances end. Withdrawals and refunds go on.
3. **The site says why.** It reads what DAI is worth from Chainlink's feed, on the chain itself, so it needs no server.

**The drill**, in CI, with the real pool and every service as its own process
(`bots/hft-engine-rust/tests/live_e2e.rs`): DAI falls to $0.975, the prices stop, and the pool refuses as soon as the last
one is 60 seconds old. DAI comes back to $0.999, and so does the pool, at 3,503.50 DAI for an ETH of 3,500 dollars.

### 4.2 Candidates on Arbitrum One **[live]**

| | Decimals | Can the issuer freeze it? | On Arbitrum | Judgement |
|---|---|---|---|---|
| **LUSD** | 18 | No function for it. ETH-backed, immutable on Ethereum | $68,000 in all, at $1.017. [Aave voted to wind it down there](https://messari.io/project/liquity-usd) for lack of liquidity | The best properties and no market. And so close to 2 % above a dollar that the stop of §4.1 would close the pool again and again |
| **BOLD** | 18 | No | [About 700 BOLD](https://www.diadata.org/map/global-stablecoins/stablecoin/bold-liquity/) | Not there yet |
| **DAI** | 18 | Not freeze: **Sky's governance can destroy it**, with 48 hours' notice (§4.3) | $10.95M, half of a year ago | **The only one that fits today's code and is not tiny.** §4.3 has all of it |
| **GHO**, **crvUSD** | 18 | Not checked | $1.5M and $0.7M | Thin |
| **USDC** | 6 | **Yes, by address** | $1.9 billion | By far the most liquid. See below |

The amounts are of 24 December 2026, from [DefiLlama](https://defillama.com/stablecoins/Arbitrum). USDai, USDX and rwaUSDi
are larger than DAI there; each has an issuer behind it, and none was checked.

**USDC in this pool.** One call from Circle, with the pool's address, would freeze half of the liquidity *and every private
note in USDC*, of all users at once. Batches would not see it, so until the price fell those notes could be traded for the
LPs' WETH (`docs/INVARIANTS.md`, I-EXIT). A wrapper does not help: its address can be frozen too. It has happened: on 8
August 2022, the day the United States sanctioned Tornado Cash (it lifted that in 2025),
[Circle froze the USDC in its contracts](https://www.theblock.co/post/162172/circle-freezes-usdc-funds-in-tornado-cashs-us-treasury-sanctioned-wallets).
A pool that promises that nobody can stop it cannot be quoted in an asset that one company can stop with a call. (DAI is not
out of everybody's reach either, but it takes a public vote and two days: §4.3.)

**The chain itself.** Since August 2026 Arbitrum's software can filter transactions by address, those forced from Ethereum
included. It is
[switched off on Arbitrum One](https://developer.arbitrum.io/launch-arbitrum-chain/chain-config/sequencer/compliance-filtering),
and switching it on takes effect after 7 days. Whatever the quote asset, watch that.

### 4.3 Checklist

An asset is accepted only if every answer is yes. Verify each one live, on the day.

**DAI on Arbitrum One, on 24 December 2026 between 03:00 and 03:30 UTC.** Read from the chains and from the exchanges' own
interfaces, with nothing signed or sent:

| | Question | Answer |
|---|---|---|
| 1 | 18 decimals, a plain ERC-20: no fee on transfer, no rebasing, no hooks | **Yes.** On a local copy of the chain a transfer moved exactly its amount |
| 2 | No function in its bytecode on **this** chain to freeze, blacklist or pause. And a written answer to: who can upgrade it, or the bridge that mints it? | **Yes to the letter, and no to the reason for asking.** Nobody can freeze it or change its code. But Sky's governance can destroy anybody's DAI (below) |
| 3 | At least 20 times what the pool would hold of it, in circulation on this chain | **Yes, for now.** $10.95M, and a pool of $1M asks for $10M. It was $17.6M on 4 November and $22.2M a year ago |
| 4 | Trading $50,000 of it against WETH or USDC on this chain costs less than 30 bps | **Yes.** 4.6 bps to USDC and nothing back, over eight venues at once. $100,000 costs 8.8 bps, and $250,000, 10 %: the market ends in between |
| 5 | Two independent sources for its price in dollars, neither of them this chain's own thin market | **Yes.** Chainlink's feed, and Kraken, where only $21,700 a day are traded. Coinbase has closed DAI and trades USDS, which Sky's fixed converter turns into DAI one for one. Bitstamp has neither. Pyth asks for a key since August |
| 6 | Over the last 365 days it has not been more than 2 % away from a dollar for longer than a day | **Yes.** In 702 rounds of Chainlink's feed it was between $0.9931 and $1.0062, and more than half a cent away only for minutes |
| 7 | Its backing is known, with the part of it that somebody could freeze | **Yes.** $9.65 billion of debt stand behind DAI and USDS. $3.52 billion of that, 36 %, are USDC at one address, which Circle could freeze. The rest was not broken down |
| 8 | §4.1 is built and tested, with a drill: the quote asset leaves the band and the pool stops | **Yes** |

**What Sky can do.** Two accounts have power over DAI on Arbitrum One: Sky's bridge
(`0x467194771dAe2967Aef3ECbEDD3Bf9a310C76C65`) and the relay of its governance
(`0x10E6593CDda8c58a1d0f14C5164B376352a55f2F`). Both can create any amount of it, and destroy anybody's without asking. On a
local copy of the chain the relay destroyed all the DAI of somebody else's pool in one call, and an account without power
was refused. A vote takes effect 48 hours later (`MCD_PAUSE.delay()`), in public. Whether it has ever been used like that
was not checked. On Ethereum not even an account with power over DAI can take somebody else's.

**It would not reach the rest of the pool** (`docs/INVARIANTS.md`, I-EXIT). Trading would end. Everything else would get
out: notes in WETH and BERRY in full, the LPs' WETH in full, and every order as a refund. What were left of the DAI would go
to the notes in it first, and to the LPs what is above them. Until 24 December this was not so: every withdrawal asked for
all three tokens, and a large loss of DAI would have locked them all (finding 11 there).

**A vote could still empty the pool of its DAI**, private notes included. That is slower and more public than what Circle
can do with USDC, one call and no notice, and it leaves 48 hours to withdraw, which nobody can stop. It is still not what a
pool promises when it says that nobody can stop it.

**Decided on 24 December 2026: DAI.** The other ways were worse, or not there: LUSD, the way out that was written here, has
no market on this chain (§4.2).

| | For it | Against it |
|---|---|---|
| **DAI, and telling users what Sky can do** (chosen) | It works today, and nothing on this chain comes closer to the promise | The promise needs that sentence. And DAI is leaving: at the pace since November, question 3 fails before the launch |
| **USDC**, in a wrapper with 18 decimals | $1.9 billion on this chain | One company can freeze the pool and every note in USDC, at once. The wrapper has to be written and audited |
| **Another chain** | On Ethereum nobody can touch somebody's DAI, and there are $4.2 billion of it | A price every 15 seconds costs too much there (`ORACLE.md`) |

Three things go with it:

1. **Users are told, in plain words, before they hold it.** The site says it in the two forms after which somebody has DAI
   in the pool, a deposit of it and an order that pays it out, and on its front page. It recognises DAI by the address that
   the pool itself has (`frontend/src/lib/issuerNote.ts`), so no build can forget it. The brief for the first clients says
   it (`GTM_FIRST_10.md` §1), and the terms of service will have to.
2. **Somebody watches Sky's votes, and tells users the day one touches DAI on Arbitrum.** 48 hours to withdraw are worth
   nothing to those who do not hear of it. That means the votes that call either of the two accounts above, or that shorten
   the 48 hours, which the site's text and the brief give as two days. **The name is missing.**
3. **This checklist is run again** 45 days before the launch and on the day (§2.5). If one of the numbers fails there is no
   launch with DAI.

A pool is immutable but not unique: another one with another quote asset can follow.

## 5. Decisions

The fourth, the fifth and the eighth were taken on 24 December 2026, and the others the day before.

| # | Decision | Chosen |
|---|---|---|
| 1 | The rules and numbers of §2.2, before anyone outside hears of them | As written |
| 2 | Genesis incentive (A) at launch, or the whole list for users | A, if its contract is in this audit; otherwise the whole list |
| 3 | The split of the supply, and whether the team has an entry | §3; no entry |
| 4 | Quote asset | DAI, with the three conditions of §4.3. **The name is missing** of who watches Sky's votes |
| 5 | How far from a dollar the quote asset may go before the feed stops | 2 %, on either side (§4.1) |
| 6 | Who runs the second, independent build of the list | Someone outside the project, named in advance. **The name is missing** |
| 7 | Lawyer: sanctioned addresses in the list, securities, tax, the founder's own liability | Before T − 45. **The name is missing** |
| 8 | The target of the LPs' contract: from how much liquidity on all of its BERRY is paid | $1M, turned into shares at the price of ETH at the snapshot block (§3.1) |
