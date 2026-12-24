"""Checks batch_model.py against the pool's own code (constants, golden vector) and its closed forms against simulation."""

import json
import math
import random
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]  # strawberryswap/
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import batch_model as m  # noqa: E402

E = 10**18


class TheContract(unittest.TestCase):
    def test_constants_are_the_pools(self):
        source = (ROOT / "contracts/src/dex/DarkPool.sol").read_text()
        for name in ("FEE_BPS", "TREASURY_FEE_SHARE_BPS", "MIN_SWAPS", "EXTRACTION_BPS", "TREASURY_HARVEST_BPS"):
            value = int(re.search(rf"constant {name} = ([\d_]+);", source)[1].replace("_", ""))
            self.assertEqual(getattr(m, name), value, name)

    def test_clears_the_golden_batch_to_the_wei(self):
        g = json.loads((ROOT / "bots/automator/testdata/golden.json").read_text())
        orders = {i["label"]: (i["json"]["dir"], int(i["json"]["value"])) for i in g["intents"]}
        got, want = m.clear(int(g["pool"]["X"]), int(g["pool"]["Y"]), [orders[k] for k in ("a", "b", "c")]), g["clearing"]
        self.assertEqual(got.price, int(want["pLo"]))
        for ours, theirs in ((got.payouts, "payouts"), (got.fees, "fees"), (got.nets, "nets")):
            self.assertEqual(ours, [int(v) for v in want[theirs]])
        self.assertEqual([*got.fee_out, *got.net_in, *got.net_out], [int(want[k]) for k in ("feeOut0", "feeOut1", "netIn0", "netIn1", "netOut0", "netOut1")])


class OneBatch(unittest.TestCase):
    def test_random_batches_keep_the_pools_rules(self):
        rng = random.Random(1)
        for _ in range(2_000):
            x, y = rng.randrange(10**20, 10**25), rng.randrange(10**20, 10**25)
            orders = [(rng.randrange(2), rng.randrange(1, max(x, y) // 20)) for _ in range(rng.randint(2, 4))]
            c = m.clear(x, y, orders)
            cut = m.treasury_cut(c.fee_out)
            after = (x + c.net_in[0] - c.net_out[0] - cut[0], y + c.net_in[1] - c.net_out[1] - cut[1])
            self.assertGreaterEqual(after[0] * after[1], x * y)  # K never falls
            for k in (0, 1):
                self.assertTrue(c.net_in[k] == 0 or c.net_out[k] == 0)
                charged = m.FEE_BPS * (c.net_out[k] + c.fee_out[k]) // m.BPS  # on the net flow only, plus rounding
                self.assertTrue(charged <= c.fee_out[k] < charged + len(orders) or c.fee_out[k] == charged == 0)

    def test_what_orders_exchange_is_free(self):
        c = m.clear(1_000 * E, 2_000 * E, [(0, 10 * E), (1, 20 * E)])
        self.assertEqual(c.price, 2 * E)
        self.assertLessEqual(max(c.fee_out), 1)  # dust
        self.assertEqual(m.matched_share(20.0, 20.0), 1)
        self.assertAlmostEqual(m.matched_share(30.0, 10.0), 0.5)

    def test_fee_split(self):
        self.assertAlmostEqual(m.fee(10_000), 5)
        self.assertAlmostEqual(m.treasury_fee(10_000), 1)
        self.assertAlmostEqual(m.lp_fee(10_000), 4)

    def test_a_whole_payout_points_at_its_batch(self):
        """Why a withdrawal should be a round amount and not the whole payout: among 300 batches, three days of quarter-hours
        with ETH moving as it does, what a 5 ETH order received fits a handful."""
        rng, batches = random.Random(2), []
        x, y = 1_000 * E, 1_515_000 * E
        for _ in range(300):
            y = int(y * math.exp(rng.gauss(0, m.SIGMA / math.sqrt(365 * 96))))
            batches.append(m.clear(x, y, [(0, 5 * E), (1, rng.randrange(1_000, 9_000) * E)]))
        sizes, prices = [s * E for s in (1, 2, 5, 10, 20, 50)], [b.price for b in batches]
        fits = [m.batches_that_fit(b.nets[0], prices, sizes) for b in batches]
        self.assertTrue(all((i, 5 * E) in f for i, f in enumerate(fits)))  # the right one is always among them
        self.assertLess(sum(map(len, fits)) / len(fits), 10)


class Treasury(unittest.TestCase):
    def test_break_even_on_the_fee(self):
        self.assertEqual([round(m.break_even_net(c)) for c in m.COSTS], [500, 1_000, 5_000, 10_000])

    def test_gas(self):
        self.assertAlmostEqual(m.gas_usd(m.BATCH_GAS, 0.02, 1_515), 0.0948, places=4)
        for c in m.COSTS:
            self.assertAlmostEqual(m.gas_usd(m.BATCH_GAS, m.gwei_at(c, 1_515), 1_515), c)

    def test_break_even_with_the_rebalance_solves_its_equation(self):
        for depth in m.TVLS:
            for e in (0.5, 0.8, 0.9):
                for c in m.COSTS:
                    q = m.break_even_net(c, depth, e)
                    self.assertAlmostEqual(m.treasury_fee(q) + e * m.harvest_after(q, depth), c, places=9)
                    self.assertLess(q, m.break_even_net(c))

    def test_harvest_is_what_the_users_paid_above_the_oracle(self):
        x, y, q = 1_000 * E, 1_500_000 * E, 30_000 * E  # a pool at its oracle's price, and one side only
        got = m.clear(x, y, [(1, q // 2), (1, q - q // 2)])
        cost = q / E - sum(got.payouts) / E * 1_500
        self.assertAlmostEqual(cost, m.harvest_after(30_000, 3_000_000), places=6)
        # and closing the gap it left takes the same out of the pool
        moved = (1 + 30_000 / 1_500_000) ** 2
        self.assertAlmostEqual(m.harvest_gap(1 / moved - 1, 2 * (1_500_000 + 30_000)), cost, places=6)


class Lps(unittest.TestCase):
    def test_volume_for_an_apy(self):
        self.assertAlmostEqual(m.gross_per_day(0.05, 1_000_000, 0.5), 684_931.5, places=1)
        for a in m.APYS:
            for t in m.TVLS:
                for k in m.MATCHES:
                    self.assertAlmostEqual(365 * m.lp_fee(m.gross_per_day(a, t, k) * (1 - k)) / t, a)

    def test_break_even_against_the_rebalances(self):
        for share in (0.0, 0.5, 0.8):
            turnover = m.lp_break_even_turnover(0.62, 2, share)
            self.assertAlmostEqual(m.lp_result(turnover * 1_000_000, 1_000_000, 0.62, 2, share), 0)
        self.assertAlmostEqual(m.lvr_per_year(2, 0.62), 0.0961)

    def test_the_split_and_its_numbers(self):
        """70 % to the LPs, 10 % to the Treasury, 20 % to the searcher: the figures the README and the decision quote."""
        self.assertAlmostEqual(m.HARVEST_TO_LPS, 0.7)
        self.assertAlmostEqual(-m.lp_result(0, 1_000_000, 0.62, 2), 0.02883)
        self.assertEqual(round(m.lp_break_even_turnover(0.62, 2) * 1_000_000), 197_466)
        self.assertAlmostEqual(m.treasury_harvest_per_day(1_000_000, 0.62, 2), 26.33, places=2)
        self.assertEqual(round(m.break_even_net(0.10, 1_000_000)), 500)

    def test_loss_versus_rebalancing_however_often(self):
        """Random walks: the harvests add up to σ²/8 of the depth a year, whether the pool is rebalanced hourly or daily."""
        rng, sigma, years, dt = random.Random(3), 0.62, 60, 1 / 8_760
        totals = {1: 0.0, 24: 0.0}
        market = {k: 1.0 for k in totals}  # since the last rebalance
        for hour in range(1, years * 8_760 + 1):
            step = math.exp(sigma * math.sqrt(dt) * rng.gauss(0, 1) - sigma * sigma * dt / 2)
            for every in totals:
                market[every] *= step
                if hour % every == 0:
                    totals[every] += m.harvest_gap(market[every] - 1, 1.0)
                    market[every] = 1.0
        for total in totals.values():
            self.assertAlmostEqual(total / years / m.lvr_per_year(1.0, sigma), 1, delta=0.03)


class ColdStart(unittest.TestCase):
    def test_closed_forms_match_a_simulation(self):
        rng = random.Random(4)
        for rate, epoch in ((0.5, 1.0), (0.5, 4.0), (2.0, 0.25)):
            waiting, waits, per_cutoff, cutoffs, late = [], [], [], 60_000, 0
            t = rng.expovariate(rate)
            for n in range(1, cutoffs + 1):
                while t <= n * epoch:
                    waiting.append(t)
                    t += rng.expovariate(rate)
                if len(waiting) >= m.MIN_SWAPS:
                    per_cutoff.append(len(waiting))
                    for a in waiting:
                        waits.append(n * epoch - a)
                        late += n * epoch - a > 2 * epoch
                    waiting = []
            s = m.Schedule(rate, epoch)
            self.assertAlmostEqual(sum(waits) / len(waits) / s.wait, 1, delta=0.03)
            self.assertAlmostEqual(sum(per_cutoff) / len(per_cutoff) / s.orders_per_cutoff, 1, delta=0.02)
            self.assertAlmostEqual(len(per_cutoff) / cutoffs, s.settles, delta=0.01)
            self.assertAlmostEqual(late / len(waits), s.unfilled(2), delta=0.01)
            self.assertAlmostEqual(sum(n > m.BATCH_SIZE for n in per_cutoff) / cutoffs, s.crowded, delta=0.01)

    def test_the_policy(self):
        for per_day in (4, 12, 48, 192):
            s = m.Schedule(per_day / 24, m.epoch_for(per_day / 24))
            self.assertAlmostEqual(s.orders_per_cutoff, 3.0, delta=0.1)
            self.assertLess(s.unfilled(2), 0.02)
            self.assertLess(s.crowded, 0.1)
            self.assertAlmostEqual(s.wait * per_day / 24, 1.24, places=2)  # in units of the time between two orders

    def test_deadline(self):
        s = m.Schedule(0.5, 1.0)
        n = round(s.deadline(0.05) / s.epoch)
        self.assertLessEqual(s.unfilled(n), 0.05)
        self.assertGreater(s.unfilled(n - 1), 0.05)
        self.assertEqual(s.unfilled(0), 1)

    def test_every_batch_keeps_the_floor(self):
        self.assertEqual([m.batches_for(n) for n in range(10)], [0, 0, 1, 1, 1, 2, 2, 2, 2, 3])
        for n in range(2, 50):
            k = m.batches_for(n)
            self.assertTrue(m.MIN_SWAPS * k <= n <= m.BATCH_SIZE * k)


class Maker(unittest.TestCase):
    def test_quotes(self):
        r, bid, ask = m.as_quotes(100, 0, 0.1, 2, 0.5, 1.5)
        self.assertEqual(r, 100)
        self.assertAlmostEqual(ask - bid, 0.1 * 4 * 0.5 + 20 * math.log(1 + 0.1 / 1.5))
        self.assertLess(m.as_quotes(100, 5, 0.1, 2, 0.5, 1.5)[0], 100)  # long: keener to sell
        self.assertLessEqual(m.as_quotes(100, -50, 0.1, 2, 0.5, 1.5)[1], 100)  # never across the mid

    def test_quotes_are_the_labs(self):
        sys.path.insert(0, str(ROOT / "hft-engine/python-sim"))
        try:
            from as_sim import model
        except ImportError:
            self.skipTest("the lab needs numpy")
        for q in (-3, 0, 2):
            for ours, theirs in zip(m.as_quotes(1_515, q, 0.0041, 1.1, 1.0, 0.8), model.quotes(1_515, q, 0.0041, 1.1, 1.0, 0.8)):
                self.assertAlmostEqual(ours, float(theirs), places=9)

    def test_a_maker_holds_the_price_at_its_limit(self):
        for q in (10_000, 50_000, 250_000):
            self.assertAlmostEqual(m.slippage(q, m.room(q, 0.002, 2_000_000), 2_000_000), 0.002)
        self.assertEqual(m.room(1_000, 0.002, 2_000_000), 0)  # not worth its price
        self.assertEqual(m.slippage(50_000, 50_000, 2_000_000), 0)  # pegged to the oracle, it can take the whole flow
        self.assertLess(m.slippage(50_000, 50_001, 2_000_000), 0)  # and no more
        c = m.clear(1_000 * E, 1_000_000 * E, [(1, 50_000 * E), (0, 40 * E)])  # the same price from the pool's own arithmetic
        self.assertAlmostEqual(c.price / E / 1_000 - 1, m.slippage(50_000, 40_000, 2_000_000))


class Rounds(unittest.TestCase):
    def test_three_parts_leave_little(self):
        rng, worst = random.Random(5), 0.0
        for _ in range(20_000):
            amount = 10 ** rng.uniform(-2, 6)
            parts, left = m.rounds(amount)
            self.assertAlmostEqual(sum(parts) + left, amount, delta=amount * 1e-9)
            for p in parts:
                self.assertIn(round(p / 10 ** math.floor(math.log10(p) + 1e-9), 6), (1, 2, 5))
            worst = max(worst, left / amount)
        self.assertLess(worst, 0.15)
        self.assertEqual(m.rounds(200), ([200], 0.0))


class Report(unittest.TestCase):
    def test_prints_every_table(self):
        text = m.report(m.ETH_USD, m.GWEI, m.SIGMA, 2)
        self.assertEqual(text.count("\n### "), 7)
        self.assertNotIn("nan", text)


if __name__ == "__main__":
    unittest.main()
