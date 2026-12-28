# The first ten: from nobody to ten counterparties who come back

**The idea in one line: sell the match, not the pool.** At the start the pool is thin, and an order that finds nobody on the
other side pays as much here as in any AMM of the same size (§2.6). What an AMM cannot offer is two large orders in opposite
directions that trade with each other at one price, for nothing, without the market learning the size of either. So the
first users are chosen in pairs.

**Status: plan.** The product runs on a testnet, is not audited and uses development keys. Nobody should be asked for real
money before §5. Market facts are of December 2026, marked **[live]**: verify them live.

## 1. The brief

*One page to send, once the script of §2 exists. It promises nothing that the code does not do today, and says what is
missing.*

---

### StrawberrySwap: trade large amounts of WETH without showing how much

**The problem.** On a public chain, a large order is news before it is filled. It pays for its own impact on the price, for
whoever trades ahead of it, and afterwards everybody can read who traded how much.

**What it does.** You deposit, and place orders whose size nobody can read on the chain. At set times, all waiting orders
are settled together, at **one price for everybody**, with a single mathematical proof. The chain shows the difference
between buyers and sellers, and not who received what.

**What it costs.**

* Orders that meet each other: **no fee and no price impact.**
* The rest trades with the pool: **5 basis points**, plus its impact on the pool's price.
* Your limit is measured against an outside price at the moment of settlement. If the batch cannot respect it, your order is
  not filled, and after its deadline a relay returns your funds.

**Who controls it.** Nobody can change, pause or upgrade the contracts that hold your funds. There is no registration.
Nobody, us included, can hold back a withdrawal.

**The exception is DAI**, the coin that ETH trades against. Sky, which issues it, can destroy DAI on Arbitrum by a public
vote, in this pool as anywhere else, from two days after the vote passes. If that happened, the DAI you hold here could be
lost. Your ETH would not be touched. No contract of ours can change that.

**If somebody asks where your funds come from.** We have designed a proof that they come from a list of accepted deposits,
without revealing which one was yours. You would make it, on your own machine, for whoever you choose. It is a prototype.

**What you should know before you say yes.**

* It is on a testnet. It has not been audited, and mainnet waits for that and for a public key ceremony.
* Which chain mainnet will run on, and which dollar ETH will trade against, is not decided. This page describes Arbitrum with
  DAI, the provisional answer.
* The pool is small. An order that meets nobody pays its full impact: on $2M of depth, about 500 bps for $50,000. **It is
  only worth your while if there is flow against yours.** Bringing that together is our job in the first months.
* A batch has up to four orders. In a batch of two, each side can work out the size of the other.
* The chain does show that your account placed an order, when, and which of the two assets it sells. Sending orders through
  a relay hides the account; our wallet cannot do that yet.
* Whoever runs the relay that settles your order can read it. Today that is us.
* Deposits and withdrawals are public, with their amounts.
* The outside price comes from three exchanges, through a service that we run.
* If you are a regulated firm in the European Union, talk to your lawyer first: from 10 July 2027 you may not be able to use
  a service like this one.

**What we ask.** One hour, and your last hundred WETH trades run through a tool on your own computer. It tells you what they
would have cost here. It sends us nothing.

---

## 2. The shadow benchmark (specification)

A script that the client runs on their own trades. It answers: *what would these have cost here, against what I pay now?*
Not written yet.

### 2.1 What a batch fills at

Not at the feed. A batch fills at the pool's own uniform price,

```text
p = (Y + bought) / (X + sold)        X, Y = the pool's effective reserves; sold in WETH, bought in the quote asset
```

`ZkPriceFeed` does two other things: it is the reference that the user's limit is measured against, and it stops the pool
from trading at a loss. **When the batch balances and the pool is at the feed's price, the two coincide**: that is the ideal
case, a fill at `ZkPriceFeed`. The script has to compute `p` and show how far from the feed it was. Assuming the feed's
price would be the most flattering mistake in the whole benchmark.

### 2.2 What it compares

For each order, at the same block, in basis points against the feed's price at that block:

| | Venue | Cost |
|---|---|---|
| **S** | StrawberrySwap | `batch_model.clear` (`ops/economics`), which is the pool's own arithmetic, with the fee on the net flow. Plus an order's gas |
| **A** | A constant-product AMM **of the same depth** | `y·q(1 − f) / (y + q(1 − f))`, with f = 5 and 30 bps. Plus a swap's gas |
| **B** | The best price that was really to be had | A quote from the market's main pools at that block (`eth_call` to their quoter), or the client's own fill. Plus gas |

A shows what the design is worth. **B is what the client cares about**, and it is a hard rival: the main WETH pools
concentrate their liquidity, and $50,000 cost there little more than the fee **[live]**. The report always shows both.

### 2.3 Input and output

```bash
python3 ops/economics/shadow.py --orders trades.csv --rpc <URL> [--depth 2000000] [--matched 0,0.5,0.7,1] [--cutoff 4h]
```

* `trades.csv`: time, side, amount. Nothing else: no addresses, no names. It never leaves the machine. The script talks to
  the RPC only, and asks for blocks, never for addresses.
* **Output:** a table per order size (under $10,000, to $50,000, to $250,000, above) with the median, the 10th and 90th
  percentile of the saving against A and B, the share of orders that did **worse** here, and the share that would not have
  been filled.

### 2.4 Who is on the other side

The result depends on this more than on anything else, so it is an assumption that the reader sees and can change:

* `--matched 0,0.5,0.7,1`: the same order with nobody, somebody or enough on the other side;
* `--replay`: only matches that exist inside the file, among orders waiting for the same cutoff. It is the honest lower
  bound.

### 2.5 Rules against fooling oneself

1. The same block for every venue, and no information from after it.
2. **Waiting costs.** The order is filled at the next cutoff, not when it was sent. What the price moved in between is part
   of the result, whichever way it went, and it is shown on its own.
3. An order that is not filled counts at venue B's price when it expires.
4. An order whose limit would have refused the batch's price is not filled.
5. Medians and percentiles, never the average alone.
6. The price five and thirty minutes after each fill, so that nobody confuses a cheap fill with a bad moment.

### 2.6 What it should give

From the pool's own arithmetic, a buy of that size, cost in bps against mid, before gas:

| Depth | Order | AMM, 5 bps | AMM, 30 bps | Here, nobody opposite | Half matched | 70 % matched | Fully matched |
|---|---:|---:|---:|---:|---:|---:|---:|
| $2M | $10,000 | 104 | 128 | 104 | 69 | 48 | **0** |
| $2M | $50,000 | 481 | 503 | 481 | 321 | 222 | **0** |
| $2M | $250,000 | 2,003 | 2,019 | 2,004 | 1,336 | 925 | **0** |
| $20M | $10,000 | 15 | 40 | 15 | 10 | 7 | **0** |
| $20M | $50,000 | 55 | 80 | 55 | 36 | 25 | **0** |
| $20M | $250,000 | 249 | 273 | 249 | 166 | 115 | **0** |

**With nobody opposite, the saving against an AMM of the same depth and fee is zero.** Everything comes from matching. "Half
matched" means a third as much on the other side; "70 %", a little over half.

### 2.7 It is correct when

* with nobody opposite and f = 5 bps, S and A agree within 1 bp;
* with an equal order opposite, S costs less than 0.01 bp;
* the relay's golden batch gives the relay's own numbers, to the wei;
* turning every buy into a sale at the same prices gives the same report;
* with the network cut off after the blocks are read, it still finishes: nothing else is asked for.

## 3. Who, and how

### 3.1 Two or three anchors, chosen to trade with each other

| Role | Who | Why they would come | What to ask first |
|---|---|---|---|
| **Seller** | The treasury of a protocol, a validator operator or a foundation that sells WETH every month to pay its bills | Its sales are announced in a forum or visible on the chain, and the market is waiting for them | "What did your last three sales cost you?" |
| **Buyer** | A fund, a treasury or a payment company that buys WETH regularly | The same, the other way round | "At what times do you buy?" |
| **In between** | A trading firm that takes either side | Fills the gap when the two do not balance, and moves its own inventory without saying so | "What spread would you need to be there at every cutoff?" |

The first two make the case: the same size, opposite directions, the same hour. The third one makes it work on the days that
they do not coincide. It has no privileges (`ops/economics/README.md`, "Market maker"). If the project itself takes that
role, it says so.

### 3.2 Seven more, medium-sized

Quantitative funds of $5–50M that rebalance daily. Desks that hedge over-the-counter trades. Structured-product and staking
protocols that convert rewards on a schedule. Family offices with a trader. And one **aggregator or solver**, which brings
the flow of many: [Renegade](https://renegade.fi/) looks for its own there too **[live]**.

**Not yet:** regulated firms in the European Union (§5), anyone whose main interest is to hide where money comes from, and
anyone who asks about the token before the execution.

### 3.3 How to find them

* Treasury reports and diversification proposals in governance forums: public, with amounts and dates.
* Validator operators and protocols that publish their payment schedule.
* Meetups and private groups of trading firms: by introduction, one at a time.

**A line not to cross:** do not trace wallets and write to their owners. Whoever sells privacy cannot start by showing that
they looked.

### 3.4 First message

> You sold 400 ETH in three parts last month, according to your own report. I am building a pool on Arbitrum where a sale
> like that can meet a buyer of the same size, at one price, and the chain does not show how much either of you traded. It
> is on a testnet and not audited, so I am not asking you for money. I would like an hour: we run your last trades through
> a script on your machine and see whether it would have been worth it. If it would not, I want to know that too.

### 3.5 Week by week

| Weeks | What | Go on only if |
|---|---|---|
| 1–3 | 20 conversations. 5 run the benchmark on their own trades | 3 of the 5 would have saved, with a plausible counterparty |
| 3–6 | Three anchors on the testnet: two cutoffs a week at a fixed hour, with orders of their real size | 10 batches with two or more orders, and nobody needed help to withdraw |
| – | **The gates of §5** | All of them |
| 1–4 on mainnet | The three anchors. By agreement, no more than $25,000 each at a time; the pool cannot enforce that | Four weeks without an incident; the Treasury is not losing |
| 5–12 | Seven more, two a week at most | §4 |

### 3.6 Honest answers

| They will say | The answer |
|---|---|
| "Why not Renegade?" | It is a good product: live since 2024, over $340M traded, at the exchange's midpoint and for about 1–2 bps **[live]**. If it fills you, use it. Here, what finds no counterpart trades with a pool in the same batch instead of waiting. And no contract can be upgraded: Renegade lost some $209,000 in May 2026 through [the upgrade mechanism of an old version](https://cointelegraph.com/news/whitehat-returns-190k-renegade-hours-after-hacking-the-protocol), and got most of it back |
| "Can you see my orders?" | Yes, the relay reads what it settles. Today it is ours. You can run your own: nobody has to authorise it |
| "Is it legal?" | We are not lawyers. In the United States, FinCEN [withdrew](https://www.federalregister.gov/documents/2026/10/06/2026-20429/proposal-of-special-measure-regarding-convertible-virtual-currency-mixing-as-a-class-of-transactions) its proposed rule on mixers in October 2026, but a developer of Tornado Cash [was found guilty in 2025](https://www.theblock.co/news/regulation/2026-08-26-tornado-cash-roman-storm-retrial-april-2027-412761) of conspiring to run an unlicensed money transmitter. In the European Union, regulated firms may not keep accounts that allow anonymity [from 10 July 2027](https://www.springlex.eu/en/packages/aml/amlr-regulation/article-79/) |
| "What does my auditor see?" | Your own notes, with your key: every deposit, order and withdrawal. Exporting them as a statement is not built yet |
| "Is there a token?" | There is one, and it gives you nothing here. Do not come for it |
| "Can anybody take my money?" | Your DAI, Sky can: by a public vote, with two days' notice, on Arbitrum as a whole and not only here. Hold it for as long as you need it, and no longer. Your ETH, only whoever can change Arbitrum itself, as anywhere on that chain |
| "What if you disappear?" | Withdrawals go on: they need nobody. An order that nobody fills comes back too: once its time is over, your browser can take it back by itself, for the gas |

**Never promise:** an allocation of BERRY, a yield, a minimum volume, or anonymity towards an authority.

## 4. Four numbers

Reviewed every Monday. The first two come from public events; nobody has to be asked.

| | What it is | Where it comes from | Target after 90 days | Stop and think if |
|---|---|---|---|---|
| **1. Batches that pay for themselves** | Batches with swaps per day (the proof already demands two orders). And the Treasury's result: its part of the fees and the rebalances, less the gas it paid back | `BatchSettled`, when `P` is not zero in its transaction; `BatchFee.treasury0/1`, `Rebalanced.treasuryPaid`, `Reimbursed.amount` | 3 a day over 30 days, and a result above zero | Two weeks in a row below zero |
| **2. Money that stays** | Value in private notes, and how long it stays: custody ÷ daily withdrawals, averaged over 30 days. Nobody can see the age of a single note, and that is on purpose | `custody0`, `custody1`, `NoteDeposited`, `NoteWithdrawn` | $1M, and 7 days | It falls for three weeks |
| **3. Points really saved** | The median saving against venue B (§2.2), weighted by volume, on the orders they really placed | Each client runs the benchmark and tells us **one number** | 10 bps, and better in 6 orders out of 10 | It is negative for two of the anchors |
| **4. They come back** | Of those who placed a first order, how many place another within 30 days | By asking the ten. **Never by tracing them** | 6 out of 10 | An anchor leaves, whatever the reason |

If only one can be watched, watch the fourth. The other three explain it.

*To write:* a script that takes numbers 1 and 2 from the events.

## 5. Before the first real dollar

- [ ] External audit of the contracts and the circuits, its findings fixed (`docs/MAINNET_DECENTRALIZATION.md`).
- [ ] The public ceremony, checked by people from outside (`docs/CEREMONY_C0_RUNBOOK.md`).
- [ ] The chain, the quote asset and the three notaries: open (`docs/FAIRLAUNCH_SPEC.md` §4.5). This plan speaks of Arbitrum
  and DAI because they are the provisional answer: promise neither to anybody, and correct the brief when it is settled.
- [ ] The quote asset: its checklist run again, 45 days before and on the day; and with DAI, the name of who watches Sky's votes
  (`docs/FAIRLAUNCH_SPEC.md` §4.3). The check that it is worth a dollar is done, in the price service and in the contract
  that the pool reads (§4.1 there).
- [x] Who gets the harvest of the rebalances: 70 % returns to the LPs, who used to get none, and without LPs there is no
  pool (`ops/economics/README.md`).
- [x] A refund that needs no relay (`docs/MAINNET_DECENTRALIZATION.md` §4.5).
- [ ] Orders and withdrawals sent through a relay, so that the chain does not show whose they are; and withdrawals of part
  of a note.

## 6. To decide

| # | Decision | Proposal |
|---|---|---|
| 1 | Who the first three are | One seller, one buyer and one firm in between, by name, before anything else |
| 2 | Hours of the cutoffs in the pilot | Two a week, at 14:00 UTC: Europe and the American east coast are both at work |
| 3 | Does the project itself act as the firm in between? | Only if no one else does, in public, and with a limit of its own |
| 4 | Countries to leave out | With the lawyer |
| 5 | An aggregator among the first ten | Yes, but not among the first three: its flow comes only when the price is better |
| 6 | Whether to write the benchmark now | Yes. It is what every conversation starts with, and it needs no audit |
