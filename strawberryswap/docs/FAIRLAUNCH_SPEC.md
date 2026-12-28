# BERRY on mainnet: who gets it, what it is for, and what the pool is quoted in

Three decisions that have to be taken before the first mainnet deployment, because none of them can be changed after it.

**Status: specification.** The founder decided it on 23 and 24 December 2026 (§5, `docs/DECISIONS.md`). The contracts exist
and are tested. No list has been made. Market numbers are from December 2026, marked **[live]**: verify them live before
mainnet.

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
  the same for everybody, and refuses duplicates, bad addresses, development accounts and more than the supply. The list of
  §2 needs nothing else: it is short, and every entry can be looked up.

## 2. The list

### 2.1 Who is on it, and nobody else

**Version 1 is locked: 21,000,000 BERRY, once, as a reward for making the pool safer or deeper.** That was decided on 24
December 2026, and it replaces the rules of the day before, which gave 70 % to whoever had traded WETH on Arbitrum in the
last year (they are in this file's history, at `6325d29`).

| Who | For what | What proves it |
|---|---|---|
| **Contributors to C-0**, the key ceremony | Their secret: if one single contributor destroys theirs, nobody can forge a proof | Their step in the ceremony's record, and their published attestation, with the address to pay (`CEREMONY_C0_RUNBOOK.md` §5.2) |
| **Reviewers** | A fault that was confirmed; or a check that the launch depends on, done again on their own machine before it: the ceremony's record, or the release | The report, the commit it is about and the grade it got; or the published result |
| **Genesis LPs** | Their liquidity in the first year, by amount and time | The contract counts it (§3.1) |

### 2.2 Principles

The third was decided on 23 December 2026. The others go with the amounts of §2.3.

1. **Only what was done.** Every entry points to something that anybody can look up. There is none for a promise, for being
   known, or for activity on the testnet, which costs nothing and says nothing.
2. **An amount per head only where the head is known.** Otherwise it pays whoever has more accounts. C-0 pays contributors
   who put a name to their attestation that others can check. Liquidity pays by amount and time, never per account.
3. **Nobody from the project.** Its own people may take part in the ceremony, and are not paid for it.
4. **Whoever judges is not paid in BERRY.** The external auditor grades the reports, not the project, and somebody else from
   outside checks this list (§2.4). Neither has an entry: a token that is worth something only if the launch goes ahead is a
   reason to let it go ahead.
5. **What is not earned burns.** No group gets what another did not use.

### 2.3 Amounts

**Decided on 24 December 2026:**

| | BERRY | Of the supply |
|---|---:|---:|
| Genesis LPs (§3.1) | 6,300,000 | 30 % |
| C-0: 21,000 each, for the first 50 from outside | 1,050,000 | 5 % |
| Reviewers: at most | 1,050,000 | 5 % |
| Nobody: at least. It stays in `FairLaunch`, and burns after the 90 days | 12,600,000 | 60 % |

**Reviewers**, by the grade of what they found: critical 105,000 · high 42,000 · medium 10,500 · low 2,100. A check done
again: 21,000. Of two who report the same fault, the first. If all of it adds up to more than the limit, everybody gets less
in the same proportion.

**Not chosen:** the 60 % for the LPs as well. It would have paid three times as much BERRY for the same liquidity, out of a
supply two and a half times as large. Their part of all the BERRY that ever moves would have gone from 75 % to 90 %, and
little else would have changed.

### 2.4 How it is made

* `allocations.mainnet.json` has one entry for each contributor and reviewer, and one for the LPs' contract. In each, `for`
  says which of the three it is (`ceremony`, `review` or `liquidity`), and `note` what proves it. An address can be there
  once: whoever is on the list twice gives two.
* **The tool that turns it into the claim list refuses one that breaks §2.3** (`checkSplit` in
  `frontend/src/lib/fairlaunch.ts`), and so does CI from the day the file is there. It cannot tell who is from outside, nor
  whether a note is true.
* **Somebody from outside the project checks it again**, by name: every entry against its proof, and the same root out of
  `npm run fairlaunch -- --network mainnet`. The deployment waits for that.
* **Published with it:** the entries and their proofs, how much each group gets, and how much nobody gets.
* **Do not deploy** if an entry cannot be explained by its proof.

### 2.5 Calendar

| When | What |
|---|---|
| T − 45 days | The checklist of the quote asset is run again, and has to pass (§4.3). Rules, amounts and code are published. The chain and the quote asset are chosen by now (§4.5). The *snapshot block* is the first one of that chain on this day (UTC): the price of ETH there gives the LPs' target (§3.1). The account that will deploy is fixed too: the address of the LPs' contract, an entry of the list, follows from it (§3.2) |
| Until T − 14 | The ceremony ends, and its record is published. Reports are taken and graded |
| T − 14 | Final list and root. The second person's check |
| **T** | The checklist of §4.3 once more, and then the deployment. The 90 days start |
| T + 90 | Anyone calls `burnUnclaimed` |

### 2.6 What to know about it

* **It ties names to addresses.** A contributor can give one that they have never used. A claim is public, and after it the
  BERRY can be deposited into the pool and kept as a private note.
* **It pays for work in a token.** What that means for taxes and securities law, for the project and for those who are paid,
  is a question for a lawyer before T − 45 (§5).
* **The rules are public before the work is done**, and that is right here: nothing in them can be had without doing it.

## 3. What BERRY is for

**In version 1, nothing beyond being held in private.** In the pool, BERRY is `token2`: it can be deposited, moved and
withdrawn as notes. Batches trade `token0` and `token1` only. It gives no vote, pays no fee and secures nothing.

**Three rules for every version**, decided on 24 December 2026:

1. **No governance.** BERRY never gives a vote. There is nothing to vote on: no contract has an owner or a setting.
2. **No collateral that a price feed can liquidate**, as long as BERRY has no deep market outside this project. In a thin
   token, whoever moves the price for a minute takes the collateral.
3. **No change to `batch_swap` for BERRY.** It has 332 rows left of 32,768 (`POI_DESIGN.md`), and they are for the pool's own
   safety, like batch v3 was. A use for BERRY has to work without the pool's circuits, and without the pool.

| Option | What it would take | Judgement |
|---|---|---|
| **A. Genesis incentive for LPs** | A contract, immutable, that provides liquidity for its depositors and pays them BERRY by time and amount over 12 months. It has to be its own contract because the pool's shares cannot be transferred. Its address is an entry of the list | **First choice, and written** (§3.1). The one use that answers a problem the pool has: rebalances take some 2.9 % a year from its LPs at today's volatility (`ops/economics/README.md`), and at the start there will not be enough fees to make up for it. Needs auditing *before* the list closes |
| **B. Bond for relayers** | A registry apart from the pool, where a relay leaves a fixed amount of BERRY to be on a list that nobody curates. It loses it only for a lie that its own signatures prove | **Version 2, specified in `BERRY_V2_BOND.md`.** What stood here until 24 December, burning the bond for a withdrawal that came late, is out: others can bring that about |
| **C. Collateral in `OptionsMarket`** | Nothing in the contract: it takes any plain ERC-20, so covered calls on BERRY can be written today. The site's form only offers the pool's pair | **Yes, for the cost of a form.** Always 100 % collateralised, with no feed and no liquidation, so rule 2 does not touch it. Somebody has to want to buy the calls |
| **D. Collateral for loans** ("Lombard") | A lending module, which this folder does not have, liquidations, and a price feed for BERRY that is hard to manipulate | **No**, by rule 2. A new and thin token is the worst collateral there is. One bad debt would be the end of it |
| **E. A share of fees or of the Treasury** | A staking contract and a change to the Treasury | **Not without a lawyer.** It is what most looks like a security |
| **F. A discount on the fee** | A proof of ownership inside the batch circuit, which has 332 rows left | **No**, by rule 3 |

**Decided:** A at launch. If its contract were not in this audit, the launch would wait for it or go without: there is
nobody else to give that part to. B is for the second version; D, E and F no. C waits for `OptionsMarket`, which is not in
the first version.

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
setting, `REWARDS_ETH_PRICE`: the price of ETH at the snapshot block (§2.5), from Chainlink's ETH / USD feed on that chain
**[live]**, rounded down to whole dollars. The contract's address follows from it and is an entry of the list, so with
another price whoever checks the list would get another root. The shares do not change afterwards, and the target in dollars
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
2. That address goes into `allocations.mainnet.json` with 6300000 BERRY, `for` liquidity (§2.4).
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

**The rule**, decided on 24 December 2026:

1. The pool is quoted in a dollar that **nobody can freeze**, and better one that nobody can destroy either: LUSD, or
   another that answers the same questions as well.
2. **Never in USDC.** If there is ever a pool in USDC, it is another one, apart (§4.4).
3. **The price feed's contract itself checks** that the asset is worth a dollar (§4.1).
4. It has a market on the pool's own chain, looked up live before mainnet (§4.3).

**Which asset, and on which chain, is open.** Arbitrum One with DAI is provisional. It is what this section was written and
tried with, and not the last word: Ethereum, with BOLD or LUSD, has to be compared with it first (§4.5).

**On Arbitrum the rule gives DAI.** LUSD comes first and fails the fourth: there were $68,000 of it on all of Arbitrum on 24
December **[live]**, and the pool asks for some $10M. DAI passes, nobody can freeze it, and Sky can destroy it. If the pool
goes there, the checklist begins with LUSD and its like 45 days before the launch, and DAI is the answer only if none of them
passes.

### 4.1 What the code asks for

* **18 decimals.** `DarkPool`'s constructor refuses anything else. USDC and USDT have 6: they would need a wrapper or
  another version of the pool.
* **A price in the quote asset, not in dollars.** `ZkPriceFeed` holds one number and assumes that it is WETH in `token1`.
  `minPrice` and `maxPrice` are limits against typing errors, not against a depeg.

A pool quoted in DAI with a price in dollars would take for granted that DAI is worth one. What happens when it is not is no
theory. LUSD was at $1.03 on 23 December **[live]**. WETH is then worth 1,472 LUSD while a feed in dollars says 1,515.
Whoever notices sells WETH until the pool is at 1,472, and from there hardly anybody can trade: a seller of WETH gets 2.8 %
less than the feed says, more than the bound of a normal order allows, and a buyer is refused because the pool would be
selling below its oracle (`ValueLeak`). Orders end in refunds until the two agree again.

**So the price is in DAI, and there is none while DAI is not a dollar.** Two checks see to that, built on 24 December 2026.
Each stops trading by itself, and lets everything out: withdrawals and refunds need no price.

**In the price service**, which looks at the market (`oracle/src/sources.rs`):

* It serves `ETHDAI`: ETH-USD divided by DAI-USD, each the median of three public sources, of which two have to be there and
  agree.
* It stops when DAI is more than 2 % away from a dollar, or when its sources disagree. What Chainlink says is enough by
  itself, because an exchange that halts goes on answering with its last trade. After 60 seconds the pool has no price.

**In `ZkPriceFeed`**, the contract that the pool reads. If the service were wrong, or two of the three notaries signed what
they should not, nothing else on the chain would notice.

* It asks Chainlink's feed of the quote asset, on the same chain. While that says more than 2 % away from a dollar, or
  nothing, or nothing recent, `ZkPriceFeed` has no price, just as before its first one. It asks when a price is used and not
  when it is pushed, so trading ends at once, and comes back by itself. **The pool did not change.**
* **Its settings are for good:** which feed (`QUOTE_FEED`), the 2 %, and how old its answer may be (`QUOTE_MAX_AGE`).
  `DeployMainnet` refuses a feed that is not that asset's, by its name. The contract refuses to be deployed while the asset
  is off the dollar.
* **How old:** 25 hours, because Chainlink writes at least once a day. It
  [announced in April](https://dev.chain.link/changelog/lower-heartbeat-and-deviation-thresholds-on-select-arbitrum-data-feeds)
  that it would write DAI's more often: look up how often before the launch, and set the age to a little more **[live]**.
* The relayer does not pay for a push while nobody could use it.
* The testnet's coin has no such feed. There the check is off, and the manifest says so (`quoteCheck`).

**The site says why** there is no price: what DAI is worth, or that Chainlink has no recent price of it. It asks the pool's
own price feed where to look, so the reason is the contract's, and no build can get it wrong.

What it costs: trading needs one party more, for good. Chainlink could stop it, by mistake or on purpose, and could do
nothing else: the pool's price does not come from there, and withdrawals do not ask. The feed's address is in the contract,
and Chainlink [retires feeds](https://docs.chain.link/data-feeds/deprecating-feeds), on Arbitrum too. The day it retired
this one, this pool would trade for the last time, and everything in it could be taken out. The check could have lapsed
after a month of silence instead, and left the pool to the service's word. **Decided: it stops.** A dollar that nobody
prices any more is not one to trade against.

For LUSD the band needs another look first. Its price may stay above a dollar for long, and it was at $1.017 on 24 December:
with 2 % on either side the pool would stop again and again.

**The drill**, in CI, with the real pool and every service as its own process (`bots/hft-engine-rust/tests/live_e2e.rs`).
First DAI falls to $0.975 for Chainlink alone: the service goes on signing prices, and the pool refuses at once, with one a
few seconds old. Then it falls everywhere: the prices stop, and the pool refuses as soon as the last one is 60 seconds old.
DAI comes back to $0.999, and so does the pool, at 3,503.50 DAI for an ETH of 3,500 dollars.

### 4.2 Candidates on Arbitrum One **[live]**

| | Decimals | Can the issuer freeze it? | On Arbitrum | Judgement |
|---|---|---|---|---|
| **LUSD** | 18 | No function for it. ETH-backed, immutable on Ethereum | $68,000 in all, at $1.017. [Aave voted to wind it down there](https://messari.io/project/liquity-usd) for lack of liquidity | **First in line, the day it has a market.** The best properties of all. It has [a feed on Arbitrum](https://data.chain.link/feeds/arbitrum/mainnet/lusd-usd) that a contract can read |
| **BOLD** | 18 | No | [About 700 BOLD](https://www.diadata.org/map/global-stablecoins/stablecoin/bold-liquity/) | Not there yet |
| **DAI** | 18 | Not freeze: **Sky's governance can destroy it**, with 48 hours' notice (§4.3) | $10.95M, half of a year ago | **Today's answer:** the only one that fits today's code and is not tiny. §4.3 has all of it |
| **GHO**, **crvUSD** | 18 | Not checked | $1.5M and $0.7M | Thin |
| **USDC** | 6 | **Yes, by address** | $1.9 billion | By far the most liquid, and **not for this pool** (§4.4) |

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

An asset is accepted only if every answer is yes. Verify each one live, on the day, and begin with LUSD and its like (§4).

**DAI on Arbitrum One, on 24 December 2026 between 03:00 and 03:30 UTC.** Read from the chains and from the exchanges' own
interfaces, with nothing signed or sent:

| | Question | Answer |
|---|---|---|
| 1 | 18 decimals, a plain ERC-20: no fee on transfer, no rebasing, no hooks | **Yes.** On a local copy of the chain a transfer moved exactly its amount |
| 2 | No function in its bytecode on **this** chain to freeze, blacklist or pause. And a written answer to: who can upgrade it, or the bridge that mints it? | **Yes to the letter, and no to the reason for asking.** Nobody can freeze it or change its code. But Sky's governance can destroy anybody's DAI (below) |
| 3 | At least 20 times what the pool would hold of it, in circulation on this chain | **Yes, for now.** $10.95M, and a pool of $1M asks for $10M. It was $17.6M on 4 November and $22.2M a year ago |
| 4 | Trading $50,000 of it against WETH or USDC on this chain costs less than 30 bps | **Yes.** 4.6 bps to USDC and nothing back, over eight venues at once. $100,000 costs 8.8 bps, and $250,000, 10 %: the market ends in between |
| 5 | Two independent sources for its price in dollars, neither of them this chain's own thin market, and one of them a feed that a contract on this chain can read | **Yes.** Chainlink's feed, and Kraken, where only $21,700 a day are traded. Coinbase has closed DAI and trades USDS, which Sky's fixed converter turns into DAI one for one. Bitstamp has neither. Pyth asks for a key since August |
| 6 | Over the last 365 days it has not been more than 2 % away from a dollar for longer than a day | **Yes.** In 702 rounds of Chainlink's feed it was between $0.9931 and $1.0062, and more than half a cent away only for minutes |
| 7 | Its backing is known, with the part of it that somebody could freeze | **Yes.** $9.65 billion of debt stand behind DAI and USDS. $3.52 billion of that, 36 %, are USDC at one address, which Circle could freeze. The rest was not broken down |
| 8 | §4.1 is built and tested, in the service and in `ZkPriceFeed`, with a drill: the quote asset leaves the band and the pool stops | **Yes** |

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

**Provisional since 24 December 2026: DAI, if the pool goes to Arbitrum One and nothing better passes there.** LUSD, which
comes first (§4), has no market on this chain. The other chain is open again (§4.5).

| | For it | Against it |
|---|---|---|
| **DAI, and telling users what Sky can do** (provisional) | It works today, and nothing on this chain comes closer to the promise | The promise needs that sentence. And DAI is leaving: at the pace since November, question 3 fails before the launch |
| **USDC** | $1.9 billion on this chain | One company can freeze the pool and every note in USDC, at once. Ruled out for this pool (§4.4) |
| **Another chain** (open, §4.5) | On Ethereum nobody can touch somebody's DAI, and there are $4.2 billion of it. LUSD and BOLD live there | A price every 15 seconds costs too much there (`ORACLE.md`) |

Three things go with DAI:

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

### 4.4 A pool in USDC, if there is ever one

An option, not planned for the first version, and never part of the core pool. Decided on 24 December 2026: apart, and with
the warning in front.

* **Apart** is another deployment: its own pool, notes, liquidity and page. The two share no balance, so what Circle does to
  one cannot reach the other. The LPs' BERRY belongs to the core pool (§3.1) and stays there.
* **The warning**, before anybody holds USDC there: *Circle can freeze the USDC in this pool at any moment and without
  notice. You could then not take yours out.* The site has the place for it, by the token's address
  (`frontend/src/lib/issuerNote.ts`). The site never chooses that pool for anybody.
* **What has to exist first.** USDC has 6 decimals and the pool takes 18, so it needs a wrapper, written and audited. The
  wrapper has to refuse to move while its USDC is frozen, and a batch has to check that it still moves, which is a change to
  that pool's contract and another audit. Otherwise whoever holds frozen USDC trades it for the LPs' WETH (`INVARIANTS.md`,
  I-EXIT).

### 4.5 Open before mainnet: which chain, which dollar, and who signs the prices

Reopened by the founder on 28 December 2026. Until the three are settled, *Arbitrum One with DAI* is a placeholder. No text for
clients may promise it, and nothing in the contracts depends on it: `DeployMainnet` runs on Ethereum too, and the coin, its
feed and the three notaries are settings (`ops/mainnet/`).

**1. The chain, and the coin that goes with it.** Everything here is to be looked up live, on the same day for both columns.

| | Arbitrum One, WETH/DAI (provisional) | Ethereum, WETH/BOLD or WETH/LUSD |
|---|---|---|
| Who can freeze or destroy the coin | Sky, by a vote, with 48 hours' notice (§4.3) | According to the project, nobody: LUSD and BOLD have no function for it. Read both contracts, and what BOLD's backing depends on **[live]** |
| Is there a market for a pool of $1M | $10.95M in all on 24 December, half of a year before | To look up: how much circulates, and what trading $50,000 costs (§4.3, questions 3 and 4) **[live]** |
| Does it stay at a dollar | Yes, a whole year (§4.3, question 6) | LUSD stays above for long, and 2 % on either side would stop the pool again and again (§4.1): it needs another band. BOLD is young: look up its whole history **[live]** |
| Can a contract there read its price | Yes, Chainlink's DAI / USD | LUSD / USD, and whether there is one of BOLD **[live]** |
| Who can stop the chain | One sequencer delays, and a filter by address exists, switched off (§4.2) | Nobody alone |
| A batch of four, 3.17M gas | $0.096 (`ops/economics/README.md`) | $4.80 for each gwei that gas costs, with ETH at $1,515 **[live]** |
| A price every 15 seconds, 1.5 billion gas a day | About $47 a day | $2,300 a day for each gwei: only possible with prices on demand, right before a batch, which is a change to the relayer |

**2. What somebody could do to the coin.** Whichever wins, §4.3 is answered for it in full on its own chain: freezing,
destroying, who can change its code or its bridge, and how much of its backing a company could freeze.

**3. The three notaries.** Three operators, by name, independent of each other and of the project: another company, another
country and another cloud for each, a key of their own that nobody else can use, and a written answer to what they do if
somebody orders them to stop. Two of them are enough to sign a wrong price or to stop trading, and `ZkDecoOracle` fixes them
for good (`ORACLE.md`). None can touch a withdrawal.

**Before the audit**, because the answer changes what is audited: the feed's band, and the relayer if prices go on demand.

## 5. Decisions

The third, the sixth and the seventh were taken on 23 December 2026, and the others the day after. The fourth is open again
since the 28th.

| # | Decision | Chosen |
|---|---|---|
| 1 | Who is on the list | 30 % genesis LPs, 5 % contributors to C-0, up to 5 % reviewers, and nobody else: the rest burns (§2.1, §2.3) |
| 2 | What BERRY is for | In version 1, nothing but the reward itself, with three rules for every version (§3). In version 2, a bond for relays (`BERRY_V2_BOND.md`) |
| 3 | Whether the team has an entry | No entry |
| 4 | Chain and quote asset | **Open (§4.5).** Decided: a dollar that nobody can freeze, LUSD or an equivalent first, and not USDC. Provisional: Arbitrum One with DAI and its three conditions, among them **the name** of who watches Sky's votes |
| 5 | How far from a dollar the quote asset may go before the feed stops | 2 %, on either side, in the service and in `ZkPriceFeed` (§4.1) |
| 6 | Who checks the list a second time | Someone outside the project, named in advance. **The name is missing** |
| 7 | Lawyer: paying for work in a token, sanctioned addresses in the list, securities, tax, the founder's own liability | Before T − 45. **The name is missing** |
| 8 | The target of the LPs' contract: from how much liquidity on all of its BERRY is paid | $1M, turned into shares at the price of ETH at the snapshot block (§3.1) |
| 9 | A pool in USDC | Only as another pool, apart, with Circle's power to freeze said in front (§4.4) |
