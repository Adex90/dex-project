# Unit economics and cold start

`batch_model.py` works out who earns what from a batch, what it takes to break even, and how long orders wait while there
are few of them. Standard library only.

```bash
cd strawberryswap
python3 ops/economics/batch_model.py                                      # every table
python3 ops/economics/batch_model.py --eth 3000 --gwei 0.1 --sigma 0.8    # with other market numbers
python3 -m unittest discover -s ops/economics/tests -t ops/economics      # 23 tests, about a second
```

The clearing is the pool's own integer arithmetic. The tests check it to the wei against the relay's golden batch, the
constants against `DarkPool.sol`, and the closed forms against simulations. CI does not run them: that takes one more line
in `.github/workflows/ci.yml`, outside this folder.

**Verify live before mainnet**, on the chain that is chosen: Arbitrum One is provisional (`docs/FAIRLAUNCH_SPEC.md` §4.5), and
on Ethereum gas is another number. Three inputs are market numbers of 23 December 2026: ETH at $1,515, its volatility at 62 % a
year (77 % over the last 30 days), and Arbitrum One's floor of 0.02 gwei. That floor went from 0.01 to 0.02 in January 2026,
and since August it can be set anywhere from 0.01 to 0.10
([Arbitrum](https://docs.arbitrum.io/run-arbitrum-node/arbos-releases/arbos61)). At those numbers a full batch (3.17 M gas)
costs $0.096 and an order $0.049, before the L1 data fee.

## What it shows

**1. The fee alone pays for a batch from $1,000 of net flow, at today's gas.** The Treasury keeps 1 bp of the net flow (20 %
of 5 bps). Orders matched inside the batch pay nothing, so they do not count.

| Cost of a batch | Gas price it means | Net flow to break even | Gross, half of it matched | Gross, 70 % matched |
|---|---:|---:|---:|---:|
| $0.05 | 0.010 gwei | $500 | $1,000 | $1,667 |
| $0.10 | 0.021 gwei | $1,000 | $2,000 | $3,333 |
| $0.50 | 0.104 gwei | $5,000 | $10,000 | $16,667 |
| $1.00 | 0.208 gwei | $10,000 | $20,000 | $33,333 |

**2. The rebalance after the batch halves that.** A net flow moves the pool's price, a searcher moves it back through
`flashRebalance`, and the Treasury takes 10 % of what that is worth. On a depth of $1M, a $0.10 batch then breaks even at
$500 of net flow ($391 with 20 %, $221 with the 80 % it had before). It is not free money: it is the price impact that the
batch's own users paid. It also needs somebody running a searcher from the first day, and one that goes all the way to the
oracle. The pool keeps 80 % of the gain, so a searcher that wants something for its risk stops five times that much away, while
the 5 bps of the fee are all that covers the net flow of a batch in the wrong direction. On the testnet, $0.90 for each ETH left
the pool between 0.28 % and 0.39 % from the market, and one pair of opposite orders in four would have waited more than five
minutes. `bots/hft-engine-rust` has `--no-markup` for that (`ops/testnet/README.md` has the numbers).

**3. What the rebalances cost the LPs is the split's decision.** `flashRebalance` measures the *harvest* as the value that
the pool loses at the oracle price. All of it comes from the LPs. For a constant-product pool that is σ²/8 of its depth a
year, however often it is rebalanced. With virtual reserves equal to the real ones, as on the testnet, it is 9.6 % of the
TVL. Until 23 December 2026 none of it came back: 80 % went to the Treasury and 20 % to the searcher. That day the founder
chose 70 % for the LPs, 10 % for the Treasury and 20 % for the searcher.

| Harvest that returns to the LPs | Taken from the LPs, % of TVL a year | Net flow a day that makes up for it |
|---|---:|---:|
| 0 % (before) | 9.6 % | 66 % of the TVL ($658,000 on $1M) |
| 50 % | 4.8 % | 33 % |
| **70 % (as built)** | **2.9 %** | **20 % ($197,000 on $1M)** |
| 80 % | 1.9 % | 13 % |

The Treasury's 10 % is worth up to $26 a day on $1M. A batch every 15 minutes costs $9 a day, so it pays for them from a
TVL of $350,000 on, and the fees come on top. With 80 % for the LPs it would live on the fees alone. The split is a constant
of the pool: after the deployment it cannot change.

**4. An APY needs turnover, not size.** Fees alone pay the LPs 1 % a year with 6.8 % of the TVL a day in net flow, 5 % with
34 % and 10 % with 68 %, before the 2.9 % of point 3. In gross volume per day:

| APY from fees | TVL | Nothing matched | Half matched | 70 % matched |
|---|---:|---:|---:|---:|
| 1 % | $250,000 | $17,000 | $34,000 | $57,000 |
| 1 % | $1M | $68,000 | $137,000 | $228,000 |
| 1 % | $10M | $685,000 | $1.4M | $2.3M |
| 5 % | $250,000 | $86,000 | $171,000 | $285,000 |
| 5 % | $1M | $342,000 | $685,000 | $1.1M |
| 5 % | $10M | $3.4M | $6.8M | $11.4M |
| 10 % | $250,000 | $171,000 | $342,000 | $571,000 |
| 10 % | $1M | $685,000 | $1.4M | $2.3M |
| 10 % | $10M | $6.8M | $13.7M | $22.8M |

Matching is what users come for, and it earns the LPs nothing.

**5. The curve cannot serve large orders at the start.** On a depth of $2M ($1M of TVL), a net buy of $10,000 pays 100 bps
and one of $50,000 pays 500. Orders of that size need somebody on the other side of the batch.

## Cold start: a floor of two orders

A batch needs two swaps, so an order can only wait for another one. If they arrive at random:

| Orders a day | Cutoff every | Average wait | Orders per cutoff | Refunded if valid for two cutoffs |
|---|---:|---:|---:|---:|
| 4 | 15 min | 3.1 h | 2.0 | 46 % |
| 4 | 12 h | 7.4 h | 3.0 | 1 % |
| 12 | 15 min | 1.1 h | 2.1 | 40 % |
| 12 | 4 h | 2.5 h | 3.0 | 1 % |
| 48 | 15 min | 0.3 h | 2.3 | 21 % |
| 48 | 1 h | 0.6 h | 3.0 | 1 % |
| 192 | 15 min | 0.2 h | 3.0 | 1 % |

### Policy

1. **Few cutoffs, at announced times.** One for every two orders that arrive on average: two or three a day at first, then
   hourly, then every 15 minutes from about 200 orders a day. Announced times draw orders together, so the real waits are
   shorter than the table's. Move to the next step when a week's `BatchSettled` events show the volume.
2. **The validity follows the cutoffs.** Two cutoffs at least, which the wallet already requires. Its default of 30 minutes
   has to follow the relay's schedule, or every order is refused in the first phase.
3. **The relay needs two changes for this.** Its epochs count from its own start, with jitter, and not from the clock. And
   it settles one batch of four orders per epoch, with up to two of the four slots for refunds; with about three orders per
   cutoff, 7 % of the cutoffs would need a second batch.
4. **Fund the Treasury before the first batch.** It starts empty, and then nobody pays the relayer back. A batch every
   15 minutes costs at most $9 a day at today's gas.

### Market maker, with no privileges

It is a user like any other: it deposits, sends private orders through the public endpoint, and gets no order flow, no logs,
no rebate and no say over the oracle. If the project runs one, it says so in public.

* **Peg, do not quote.** `maxSlipBps` is a bound against the oracle price *at settlement*. An order with `maxSlipBps`
  between 0 and 10, no other limit and a validity of a day fills only at the oracle's price or that much worse (plus the
  pool's own margin of 10 bps). It is never stale. Quotes with a fixed `minOut` have to be placed again before every cutoff:
  $9.46 a day every 15 minutes, against $0.30 for three rounds a day, plus the refund of whatever did not fill, which takes
  slots from the users.
* **Avellaneda-Stoikov decides the side and the size.** The reservation price `r = s − q·γ·σ²·τ` moves away from the oracle
  as inventory `q` builds up (`as_quotes`, the same as `hft-engine/python-sim`). Post both sides while `r` is within the
  allowance, and only the side that brings `q` back when it is not. γ = 0.0041 is the testnet's calibration: calibrate
  again.
* **Small, round, several.** An order fills whole or not at all, and one larger than the users' net flow pushes the price
  through its own bound and stays out. So 1, 2 and 5 units, not one of 8.
* **Stops.** Oracle older than 60 seconds, an inventory cap, a daily loss cap.
* **What it does for privacy.** A maker makes the batch possible. It does not hide a user from the maker: in a batch of two,
  each side can work out the other's order. The brief for clients must say so.

### Round amounts

Orders are private, but deposits and withdrawals are not. Someone who withdraws a whole payout shows its exact amount.
Among 300 batches, three days of quarter-hours, the payout of a 5 ETH order fits 3 on average.

* **Deposit** 1, 2 or 5 times a power of ten. Three such parts leave at most 15 % of any amount out.
* **Withdraw** round amounts too, and keep the rest as a note. The circuit and the pool allow it. The wallet does not yet:
  it withdraws whole notes only (`proveWithdraw`). It is a change to the wallet alone.
* Leave time, and other people's deposits, between one and the other.
