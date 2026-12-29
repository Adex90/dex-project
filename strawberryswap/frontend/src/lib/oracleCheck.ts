/**
 * A swap against DarkPool's value guard ([audit C-1], invariant I5). settleBatch reverts ValueLeak when the batch's net
 * flows would lower the pool's value at the fresh oracle price P (token1 per token0, 1e18-scaled):
 *
 *     in0·P + in1·1e18  <  out0·P + out1·1e18
 *
 * (`out` with the Treasury's part of the fee, which leaves the pool too.) A swap that nothing offsets has `in` = what it
 * sells and `out` = its curve quote of the other asset, so it trips the guard when it takes out more value than it brings
 * in at P: when it is priced better for the trader than the oracle, or nearly so.
 * The Automator then leaves it out of every batch it would break, and an intent still unsettled at its deadline is
 * refunded. Other swaps in the same batch net against it, so this is the estimate for the swap on its own.
 */
const WAD = 10n ** 18n;
const BPS = 10_000n;

/** DarkPool's constants for a batch. For a pool of another batch version there are none: it takes orders this build cannot make. */
export interface BatchRules {
  /** Fee on what a batch takes out of the pool net. Orders that offset each other pay nothing. */
  feeBps: bigint;
  /** The Treasury's part of that fee; the rest stays in the reserves. */
  treasuryShareBps: bigint;
  /** Fewest orders in a batch. */
  minSwaps: number;
}

export interface OracleCheck {
  /** The estimated execution price, token1 per token0, 1e18-scaled: what the trader gets, or pays, per token0. */
  price: bigint;
  /** Value received over value given, both at the oracle price, minus one, in basis points (truncated toward zero). */
  edgeBps: number;
  /** Exactly how the two values compare: 1 = paid above the oracle, -1 = below it, 0 = level. */
  sign: -1 | 0 | 1;
  /** settleBatch would revert ValueLeak if nothing offset this swap (the strict inequality above, in integers, as on-chain). */
  leaks: boolean;
}

/**
 * `dir` 0 sells token0 for token1, 1 sells token1 for token0. Amounts in base units of the two 18-decimal tokens, the
 * price as latestVerifiedPrice() returns it. `amountOut` is what the trader is paid, after the fee; `rules` adds what goes
 * to the Treasury. Undefined when there is nothing to compare.
 */
export function compareToOracle(dir: 0 | 1, amountIn: bigint, amountOut: bigint, oraclePrice: bigint, rules?: BatchRules): OracleCheck | undefined {
  if (amountIn <= 0n || amountOut <= 0n || oraclePrice <= 0n) return undefined;
  // Both sides valued in token1 at the oracle price, scaled by 1e18: the two sides of the on-chain inequality.
  const given = dir === 0 ? amountIn * oraclePrice : amountIn * WAD;
  const received = dir === 0 ? amountOut * WAD : amountOut * oraclePrice;
  const sign = received > given ? 1 : received < given ? -1 : 0;
  const leaves = amountOut + (rules ? treasuryCut(amountOut, rules) : 0n);
  return {
    price: dir === 0 ? (amountOut * WAD) / amountIn : (amountIn * WAD) / amountOut,
    edgeBps: Number(((received - given) * 1_000_000n) / given) / 100,
    sign,
    leaks: (dir === 0 ? leaves * WAD : leaves * oraclePrice) > given,
  };
}

/** The Treasury's part of the fee on a swap that is paid `net` after it. */
const treasuryCut = (net: bigint, r: BatchRules): bigint => (((net * r.feeBps) / (BPS - r.feeBps)) * r.treasuryShareBps) / BPS;

/** maxSlipBps of an order whose minOut is its only bound (a limit order). */
export const NO_ORACLE_BOUND = BPS;

/**
 * A market order's bound against the oracle ([audit P-9]): how far below the oracle's price it may be paid when it settles,
 * in bps. It is what the order costs by itself, its price impact on the curve and the fee (from the pool's `quote` and
 * `spot`, rounded up), and the user's slippage. The pool's distance from the oracle is left out on purpose: a pool pushed
 * away from it makes the order wait instead of widening its bound ([audit M-4]). And where minOut is fixed when the order
 * is made, this follows the market, so nobody can keep what a move in the order's favour is worth.
 */
export function oracleBound(dir: 0 | 1, amountIn: bigint, quote: bigint, spot: bigint, slippageBps: bigint): bigint {
  const given = dir === 0 ? amountIn * spot : amountIn * WAD;
  const received = dir === 0 ? quote * WAD : quote * spot;
  if (given <= 0n) return NO_ORACLE_BOUND;
  const cost = received >= given ? 0n : ((given - received) * BPS + given - 1n) / given;
  const bound = cost + slippageBps;
  return bound < NO_ORACLE_BOUND ? bound : NO_ORACLE_BOUND;
}

/** Whether a payout of `net` respects that bound at the oracle price, as circuits/batch_swap checks it. */
export const withinBound = (dir: 0 | 1, amountIn: bigint, net: bigint, oraclePrice: bigint, bound: bigint): boolean =>
  net * (dir === 0 ? WAD : oraclePrice) * BPS >= amountIn * (dir === 0 ? oraclePrice : WAD) * (BPS - bound);

/** The size of an edge as a percentage: "0.48%", or "<0.01%" for a nonzero edge under a hundredth of a percent. */
export function edgePct(c: Pick<OracleCheck, "edgeBps" | "sign">): string {
  if (c.sign === 0) return "0.00%";
  const pct = Math.abs(c.edgeBps) / 100;
  return pct < 0.01 ? "<0.01%" : `${pct.toFixed(2)}%`;
}

/** The same, signed: "+0.12%" when the swap pays above the oracle, "−0.48%" below it. */
export const signedEdgePct = (c: Pick<OracleCheck, "edgeBps" | "sign">): string => `${c.sign > 0 ? "+" : c.sign < 0 ? "−" : ""}${edgePct(c)}`;

/** How far the pool's spot price stands from the oracle's (both token1 per token0): positive when the pool's is higher. */
export function spotGap(spot: bigint, oraclePrice: bigint): Pick<OracleCheck, "edgeBps" | "sign"> | undefined {
  if (spot <= 0n || oraclePrice <= 0n) return undefined;
  return {
    edgeBps: Number(((spot - oraclePrice) * 1_000_000n) / oraclePrice) / 100,
    sign: spot > oraclePrice ? 1 : spot < oraclePrice ? -1 : 0,
  };
}

/**
 * Whether DarkPool's _freshPrice() accepts a price at chain time `now`: positive, at most `maxPrice`, and at most
 * `maxAge` seconds old. Reads of the price and of the block can straddle a block, so an observation stamped after `now`
 * counts as age 0 rather than as a future price (the feed never stores one: it requires observedAt <= block.timestamp).
 */
export function isFresh(price: bigint, updatedAt: number, now: number, maxAge: number, maxPrice: bigint): boolean {
  return price > 0n && price <= maxPrice && Math.max(0, now - updatedAt) <= maxAge;
}

/** A dollar, as Chainlink writes it. */
const USD = 10n ** 8n;

/** What the pool's price feed asks of the quote asset (ZkPriceFeed): how far from a dollar it may be, and how old Chainlink's price of it. */
export interface QuoteLimits {
  bandBps: bigint;
  maxAge: bigint;
}

/** Why there is no price: what the quote asset is worth in dollars (8 decimals), or that Chainlink has no recent price of it. */
export type QuoteOff = bigint | "unknown";

/**
 * ZkPriceFeed's quoteOk(), with its reason: undefined while the quote asset is worth a dollar, by Chainlink's answer `usd`
 * of the time `at`. As in isFresh, an answer stamped after `now` was only read from a later block.
 */
export function quoteOff(usd: bigint, at: bigint, now: bigint, limits: QuoteLimits): QuoteOff | undefined {
  if (now - at > limits.maxAge) return "unknown";
  return (usd > USD ? usd - USD : USD - usd) * 10_000n > USD * limits.bandBps ? usd : undefined;
}
