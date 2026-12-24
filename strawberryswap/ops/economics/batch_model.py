#!/usr/bin/env python3
"""Unit economics of StrawberrySwap's batches: who earns what, what it takes to break even, and how to start from zero.

    python3 ops/economics/batch_model.py                                     # every table
    python3 ops/economics/batch_model.py --eth 1515 --gwei 0.02 --sigma 0.62 --leverage 2
    python3 -m unittest discover -s ops/economics/tests -t ops/economics     # its tests

Standard library only. The clearing is the pool's own arithmetic (integers, rounded as circuits/batch_swap rounds); the tests
check it against bots/automator/testdata/golden.json, and the constants below against DarkPool.sol. Whatever is marked LIVE
is a market number of December 2026: verify it live before mainnet. README.md, beside this file, says what the tables mean.

Vocabulary. `net` is what a batch trades with the pool and `gross` everything its orders bring, in USD. `matched` is the
share of gross that the orders exchange with each other, 2·min(A, B)/(A + B) for A sold one way and B the other, so
net = gross·(1 − matched). `depth` is the value of the pool's EFFECTIVE reserves (real plus virtual), `tvl` that of the real
ones, and `leverage` = depth/tvl: 2 on the testnet, whose virtual reserves equal the real ones.
"""

from __future__ import annotations

import argparse
import math
from dataclasses import dataclass

# ------------------------------------------------------------------------------------------- the pool's constants
WAD = 10**18
BPS = 10_000
FEE_BPS = 5  # on the net flow only
TREASURY_FEE_SHARE_BPS = 2_000  # the rest stays with the LPs
MIN_SWAPS = 2
EXTRACTION_BPS = 8_000  # what the searcher pays back of what a flashRebalance harvests; the rest is its reward
TREASURY_HARVEST_BPS = 1_000  # the Treasury's part of the harvest, out of that; the rest of it stays with the LPs
BATCH_SIZE = 4

# ------------------------------------------------------------------------------------------- measured on this code
BATCH_GAS = 3_130_000  # settleBatch with four orders (2,033,149 with two)
ORDER_GAS = 1_625_492  # one transferNote: an order, paid by whoever places it (docs/AUDIT_PHASE8.md)
REPAID = 0.96  # of the receipt, what the Treasury pays back: 95 to 97 % (docs/BATCH_V2.md)

# ------------------------------------------------------------------------------------------- LIVE: verify before mainnet
ETH_USD = 1_515.0  # 2026-12-23
GWEI = 0.02  # Arbitrum One's floor since January 2026; since August it can be set anywhere from 0.01 to 0.10
SIGMA = 0.62  # ETH's realised volatility over the last year (0.77 over the last 30 days)

COSTS = (0.05, 0.10, 0.50, 1.00)  # USD per batch
MATCHES = (0.0, 0.5, 0.7)
APYS = (0.01, 0.05, 0.10)
TVLS = (250_000.0, 1_000_000.0, 10_000_000.0)


# =========================================================================================== one batch, to the wei
@dataclass(frozen=True)
class Cleared:
    price: int  # token1 per token0, 1e18: ⌊(Y + A1)/(X + A0)⌋
    payouts: list[int]  # before the fee
    fees: list[int]
    nets: list[int]  # what each order receives
    fee_out: tuple[int, int]
    net_in: tuple[int, int]
    net_out: tuple[int, int]


def clear(x: int, y: int, orders: list[tuple[int, int]]) -> Cleared:
    """Prices a batch. `orders` are (dir, value): dir 0 sells token0, dir 1 sells token1. x and y are the effective reserves."""
    sold = [sum(v for d, v in orders if d == k) for k in (0, 1)]
    lo = WAD * (y + sold[1]) // (x + sold[0])
    payouts = [v * lo // WAD if d == 0 else v * WAD // (lo + 1) for d, v in orders]
    paid = [sum(o for (d, _), o in zip(orders, payouts) if d == 1 - k) for k in (0, 1)]  # by asset
    short = [max(paid[k] - sold[k], 0) for k in (0, 1)]  # what the pool itself pays of each asset
    fee = [FEE_BPS * z // BPS for z in short]
    # each order paid in an asset gives up its share of that asset's fee, rounded up
    fees = [-(-fee[1 - d] * o // paid[1 - d]) if paid[1 - d] else 0 for (d, _), o in zip(orders, payouts)]
    out = [sum(f for (d, _), f in zip(orders, fees) if d == 1 - k) for k in (0, 1)]
    return Cleared(
        price=lo, payouts=payouts, fees=fees, nets=[o - f for o, f in zip(payouts, fees)], fee_out=(out[0], out[1]),
        net_in=(max(sold[0] - paid[0], 0), max(sold[1] - paid[1], 0)), net_out=(short[0] - out[0], short[1] - out[1]),
    )


def treasury_cut(fee_out: tuple[int, int]) -> tuple[int, int]:
    return fee_out[0] * TREASURY_FEE_SHARE_BPS // BPS, fee_out[1] * TREASURY_FEE_SHARE_BPS // BPS


# =========================================================================================== fee and gas
def matched_share(a: float, b: float) -> float:
    return 2 * min(a, b) / (a + b)


def fee(net: float) -> float:
    return net * FEE_BPS / BPS


def treasury_fee(net: float) -> float:
    return fee(net) * TREASURY_FEE_SHARE_BPS / BPS


def lp_fee(net: float) -> float:
    return fee(net) - treasury_fee(net)


def gas_usd(gas: int, gwei: float, eth_usd: float) -> float:
    return gas * gwei * 1e-9 * eth_usd


def gwei_at(cost: float, eth_usd: float, gas: int = BATCH_GAS) -> float:
    """The gas price at which `gas` costs `cost`."""
    return cost / (gas * 1e-9 * eth_usd)


# =========================================================================================== what moves with the price
def harvest_after(net: float, depth: float) -> float:
    """What the users of a batch pay above the oracle price because their net flow moves the curve, and what bringing the
    pool back to that price then takes out of it: q²/(Y + q), Y = half the depth."""
    return net * net / (depth / 2 + net)


def harvest_gap(gap: float, depth: float) -> float:
    """What a rebalance takes out of the pool when the market has moved by `gap` and the pool has not."""
    return depth / 2 * (math.sqrt(1 + gap) - 1) ** 2


def lvr_per_year(depth: float, sigma: float) -> float:
    """The expected sum of those harvests over a year, however often the gaps are closed: σ²/8 of the depth (the "loss versus
    rebalancing" of a constant-product pool). A volatile year costs more, a quiet one less."""
    return depth * sigma * sigma / 8


def treasury_harvest_per_day(tvl: float, sigma: float, leverage: float) -> float:
    """What the Treasury gets a day, on average, if every gap is rebalanced."""
    return TREASURY_HARVEST_BPS / BPS * lvr_per_year(leverage * tvl, sigma) / 365


def break_even_net(cost: float, depth: float | None = None, extraction: float = TREASURY_HARVEST_BPS / BPS) -> float:
    """The net flow whose income pays for a batch: the Treasury's fee and, given a depth, its part of the rebalance that
    follows the batch."""
    rate = treasury_fee(1.0)
    if depth is None or extraction == 0:
        return cost / rate
    y = depth / 2  # rate·q + extraction·q²/(y + q) = cost, times (y + q)
    a, b, c = rate + extraction, rate * y - cost, -cost * y
    return (-b + math.sqrt(b * b - 4 * a * c)) / (2 * a)


# =========================================================================================== LPs
def gross_per_day(apy: float, tvl: float, matched: float) -> float:
    """The volume that pays the LPs `apy` in fees alone."""
    return apy * tvl / 365 / lp_fee(1.0) / (1 - matched)


HARVEST_TO_LPS = (EXTRACTION_BPS - TREASURY_HARVEST_BPS) / BPS  # 70 %


def lp_result(net_per_day: float, tvl: float, sigma: float, leverage: float, harvest_to_lps: float = HARVEST_TO_LPS) -> float:
    """The LPs' yearly result against holding a portfolio rebalanced at market prices: fees less what the rebalances take
    and do not give back."""
    return 365 * lp_fee(net_per_day) / tvl - (1 - harvest_to_lps) * lvr_per_year(leverage, sigma)


def lp_break_even_turnover(sigma: float, leverage: float, harvest_to_lps: float = HARVEST_TO_LPS) -> float:
    """The net flow per day, as a share of the TVL, at which that result is zero."""
    return (1 - harvest_to_lps) * lvr_per_year(leverage, sigma) / 365 / lp_fee(1.0)


# =========================================================================================== cold start: a floor of two
@dataclass(frozen=True)
class Schedule:
    """Orders arrive at random, `rate` per hour, and every `epoch` hours a cutoff settles whatever waits, if it is two or
    more. Between cutoffs either nobody waits or one order does, so everything has a closed form.

    That is not quite today's relay, which settles ONE batch per epoch (Service.Tick): `crowded` says how often that would
    leave somebody for the next cutoff."""

    rate: float
    epoch: float

    @property
    def _none(self) -> float:  # nobody arrives between two cutoffs
        return math.exp(-self.rate * self.epoch)

    @property
    def _one(self) -> float:
        return self.rate * self.epoch * self._none

    @property
    def one_waiting(self) -> float:
        """The chance that an order is left over after a cutoff."""
        return self._one / (1 - self._none + self._one)

    def unfilled(self, cutoffs: int) -> float:
        """The chance that an order is still alone after its first `cutoffs` cutoffs: then it ends in a refund."""
        return (1 - self.one_waiting) * self._none**cutoffs if cutoffs > 0 else 1.0

    @property
    def wait(self) -> float:
        """Hours from order to settlement, on average, with no deadline."""
        return self.epoch / 2 + self.epoch * self.unfilled(1) / (1 - self._none)

    @property
    def settles(self) -> float:
        """The share of cutoffs that settle something."""
        return 1 - (1 - self.one_waiting) * (self._none + self._one) - self.one_waiting * self._none

    @property
    def orders_per_cutoff(self) -> float:
        """Orders in a cutoff that settles something: the crowd each of them hides in."""
        return self.rate * self.epoch / self.settles

    @property
    def crowded(self) -> float:
        """The share of cutoffs with more orders than one batch takes."""
        mean = self.rate * self.epoch
        up_to = lambda n: sum(self._none * mean**k / math.factorial(k) for k in range(n + 1))  # noqa: E731
        return 1 - (1 - self.one_waiting) * up_to(BATCH_SIZE) - self.one_waiting * up_to(BATCH_SIZE - 1)

    def deadline(self, miss: float = 0.05) -> float:
        """The shortest validity, in hours, that leaves at most `miss` of the orders unfilled."""
        n = 1
        while self.unfilled(n) > miss:
            n += 1
        return n * self.epoch


def epoch_for(rate: float) -> float:
    """The policy: a cutoff for every two orders that arrive on average. Those that settle something then have about three
    orders, one batch is nearly always enough, and hardly anybody is refunded."""
    return 2 / rate


def batches_for(orders: int, size: int = BATCH_SIZE) -> int:
    """How many batches settle `orders` orders with at least MIN_SWAPS in each: 5 is 3 + 2."""
    return 0 if orders < MIN_SWAPS else math.ceil(orders / size)


# =========================================================================================== a market maker like any other user
def as_quotes(mid: float, inventory: float, gamma: float, sigma: float, tau: float, k: float) -> tuple[float, float, float]:
    """Avellaneda-Stoikov: reservation price, bid and ask, as in hft-engine/python-sim/as_sim/model.py. In a batch they become
    the minOut of two ordinary private orders."""
    r = mid - inventory * gamma * sigma * sigma * tau
    half = (gamma * sigma * sigma * tau + 2 / gamma * math.log1p(gamma / k)) / 2
    return r, min(r - half, mid), max(r + half, mid)


def slippage(net_buy: float, sold: float, depth: float) -> float:
    """How far the uniform price ends above the pool's when users bring `net_buy` and a market maker sells `sold`."""
    y = depth / 2
    return (1 + net_buy / y) / (1 + sold / y) - 1


def room(net_buy: float, limit: float, depth: float) -> float:
    """The most a market maker can sell into that flow before the uniform price falls below its limit (a share above mid)."""
    y = depth / 2
    return max(y * ((1 + net_buy / y) / (1 + limit) - 1), 0.0)


def maker_cost_per_day(rounds_per_day: float, gwei: float, eth_usd: float, orders: int = 2) -> float:
    """What placing `orders` orders costs a market maker, `rounds_per_day` times a day. It is paid blind: nobody can see
    whether there is anything to trade with."""
    return rounds_per_day * orders * gas_usd(ORDER_GAS, gwei, eth_usd)


# =========================================================================================== round amounts
def rounds(amount: float, parts: int = 3) -> tuple[list[float], float]:
    """Splits an amount into at most `parts` round ones (1, 2 or 5 times a power of ten), largest first, and what is left."""
    out: list[float] = []
    for _ in range(parts):
        if amount <= 0:
            break
        power = 10.0 ** math.floor(math.log10(amount) + 1e-12)
        piece = next(m * power for m in (5, 2, 1) if m * power <= amount * (1 + 1e-12))
        out.append(piece)
        amount = max(amount - piece, 0.0)
        if amount < piece * 1e-9:
            amount = 0.0
    return out, amount


def batches_that_fit(received: int, prices: list[int], sizes: list[int]) -> list[tuple[int, int]]:
    """Whoever withdraws a whole payout shows its exact amount. These are the (batch, order size) pairs that explain it, if
    orders come in `sizes`: the price of every batch is public, and the fee blurs a payout by at most FEE_BPS."""
    return [(i, s) for i, p in enumerate(prices) for s in sizes if s * p * (BPS - FEE_BPS) // (WAD * BPS) <= received <= s * p // WAD]


# =========================================================================================== the tables
def usd(v: float) -> str:
    return f"${v:,.0f}" if v >= 100 else f"${v:,.2f}"


def table(title: str, head: list[str], rows: list[list[str]], note: str = "") -> str:
    lines = [f"\n### {title}\n", "| " + " | ".join(head) + " |", "|---|" + "---:|" * (len(head) - 1)]
    lines += ["| " + " | ".join(r) + " |" for r in rows]
    return "\n".join(lines + (["", note] if note else []))


def report(eth: float, gwei: float, sigma: float, leverage: float) -> str:
    out = [f"Inputs, LIVE (verify before mainnet): ETH ${eth:,.0f}, {gwei} gwei, volatility {sigma:.0%} a year, leverage {leverage:g}."]
    out.append(table(
        "What a batch costs, and the net flow that pays for it from the fee alone",
        ["Cost of a batch", "Gas price it means", "Net flow to break even", "Gross at 50 % matched", "Gross at 70 % matched"],
        [[f"${c:.2f}", f"{gwei_at(c, eth):.3f} gwei", usd(break_even_net(c)), usd(break_even_net(c) / 0.5), usd(break_even_net(c) / 0.3)] for c in COSTS],
        f"At {gwei} gwei a full batch costs ${gas_usd(BATCH_GAS, gwei, eth):.3f} and an order ${gas_usd(ORDER_GAS, gwei, eth):.3f}, before L1 data. "
        f"The Treasury earns {treasury_fee(1.0) * BPS:g} bp of the net flow and pays back {REPAID:.0%} of the gas; the table assumes all of it.",
    ))
    out.append(table(
        "The same with the rebalance that follows the batch",
        ["Treasury's part of the harvest", "Depth"] + [f"${c:.2f}" for c in COSTS],
        [["0% (the fee alone)", "any"] + [usd(break_even_net(c)) for c in COSTS]]
        + [[f"{e:.0%}" + (" (as built)" if e == TREASURY_HARVEST_BPS / BPS else ""), usd(d)] + [usd(break_even_net(c, d, e)) for c in COSTS] for e in (0.1, 0.2, 0.8) for d in TVLS],
        "The harvest is what the batch's own users paid in price impact, so this income is a cost to them.",
    ))
    out.append(table(
        "Volume per day that pays the LPs in fees alone",
        ["APY", "TVL", "Net flow", "Net flow / TVL"] + [f"Gross, {m:.0%} matched" for m in MATCHES],
        [[f"{a:.0%}", usd(t), usd(gross_per_day(a, t, 0)), f"{gross_per_day(a, t, 0) / t:.1%}"] + [usd(gross_per_day(a, t, m)) for m in MATCHES] for a in APYS for t in TVLS],
    ))
    out.append(table(
        "What the rebalances take from the LPs, and the net flow per day that makes up for it",
        ["Harvest that returns to the LPs", "Taken, % of TVL a year", "Net flow a day / TVL"] + [f"On {usd(t)}" for t in TVLS],
        [[f"{s:.0%}" + (" (as built)" if s == HARVEST_TO_LPS else ""), f"{(1 - s) * lvr_per_year(leverage, sigma):.1%}", f"{lp_break_even_turnover(sigma, leverage, s):.0%}"]
         + [usd(lp_break_even_turnover(sigma, leverage, s) * t) for t in TVLS] for s in (0.0, 0.5, HARVEST_TO_LPS, 0.8)],
        f"The Treasury's {TREASURY_HARVEST_BPS / BPS:.0%} of the harvest is worth up to {usd(treasury_harvest_per_day(TVLS[1], sigma, leverage))} a day on {usd(TVLS[1])} of TVL: "
        f"{treasury_harvest_per_day(TVLS[1], sigma, leverage) / gas_usd(BATCH_GAS, gwei, eth):,.0f} batches' gas. "
        f"A batch every 15 minutes, {usd(96 * gas_usd(BATCH_GAS, gwei, eth))} a day, is paid for from {usd(96 * gas_usd(BATCH_GAS, gwei, eth) / treasury_harvest_per_day(1.0, sigma, leverage))} of TVL on.",
    ))
    rows = []
    for per_day in (4, 12, 48, 192):
        for epoch in dict.fromkeys((0.25, epoch_for(per_day / 24))):
            s = Schedule(per_day / 24, epoch)
            rows.append([str(per_day), f"{epoch:g} h", f"{s.wait:.1f} h", f"{s.orders_per_cutoff:.1f}", f"{s.unfilled(2):.0%}", f"{s.deadline():g} h", f"{s.crowded:.0%}"])
    out.append(table(
        "A floor of two orders: every 15 minutes, or a cutoff for every two orders",
        ["Orders a day", "Cutoff every", "Average wait", "Orders per cutoff", "Refunded if valid for 2 cutoffs", "Validity for 5 % refunds", "Cutoffs with more than one batch"], rows,
        "Two cutoffs is the shortest validity that the wallet accepts. Orders are assumed to arrive at random; an announced cutoff draws them together.",
    ))
    depth = TVLS[1] * leverage
    out.append(table(
        f"Price impact on a depth of {usd(depth)}, alone and with a market maker who sells down to 20 bps above mid",
        ["Net buy", "Alone", "The maker can sell", "With the maker"],
        [[usd(q), f"{slippage(q, 0, depth) * BPS:,.0f} bps", usd(room(q, 0.002, depth)), f"{slippage(q, room(q, 0.002, depth), depth) * BPS:,.0f} bps"] for q in (1_000, 10_000, 50_000, 250_000)],
        f"Two orders cost the maker {usd(maker_cost_per_day(96, gwei, eth))} a day if placed again every 15 minutes and {usd(maker_cost_per_day(3, gwei, eth))} three times a day, before refunds of what did not fill.",
    ))
    out.append(table(
        "Round amounts", ["Amount", "In up to three round parts", "Left over"],
        [[f"{a:,}", " + ".join(f"{p:,.10g}" for p in rounds(a)[0]), f"{rounds(a)[1] / a:.1%}"] for a in (37.0, 123.4, 3_412.17, 98_765.0)],
    ))
    return "\n".join(out)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--eth", type=float, default=ETH_USD, help="ETH in USD")
    p.add_argument("--gwei", type=float, default=GWEI, help="L2 gas price")
    p.add_argument("--sigma", type=float, default=SIGMA, help="ETH's yearly volatility, 0.62 = 62 %%")
    p.add_argument("--leverage", type=float, default=2.0, help="effective reserves / real ones")
    a = p.parse_args()
    if min(a.eth, a.gwei, a.sigma) <= 0 or a.leverage < 1:
        p.error("prices and volatility must be positive, and leverage at least 1")
    print(report(a.eth, a.gwei, a.sigma, a.leverage))
