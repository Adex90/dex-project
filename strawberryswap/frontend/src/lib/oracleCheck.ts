/**
 * A swap against DarkPool's value guard ([audit C-1], invariant I5). settleBatch reverts ValueLeak when the batch's net
 * flows would lower the pool's value at the fresh oracle price P (token1 per token0, 1e18-scaled):
 *
 *     in0·P + in1·1e18  <  out0·P + out1·1e18
 *
 * A swap alone in a batch has `in` = what it sells and `out` = its curve quote of the other asset, so it trips the guard
 * exactly when it pays out more value than it takes in at P: when it is priced better for the trader than the oracle.
 * The Automator then leaves it out of every batch it would break, and an intent still unsettled at its deadline is
 * refunded. Other swaps in the same batch net against it, so this is the estimate for the swap on its own.
 */
const WAD = 10n ** 18n;

export interface OracleCheck {
  /** The estimated execution price, token1 per token0, 1e18-scaled: what the trader gets, or pays, per token0. */
  price: bigint;
  /** Value received over value given, both at the oracle price, minus one, in basis points (truncated toward zero). */
  edgeBps: number;
  /** Exactly how the two values compare: 1 = paid above the oracle, -1 = below it, 0 = level. */
  sign: -1 | 0 | 1;
  /** settleBatch would revert ValueLeak on this swap alone (the strict inequality above, in integers, as on-chain). */
  leaks: boolean;
}

/**
 * `dir` 0 sells token0 for token1, 1 sells token1 for token0. Amounts in base units of the two 18-decimal tokens, the
 * price as latestVerifiedPrice() returns it. Undefined when there is nothing to compare.
 */
export function compareToOracle(dir: 0 | 1, amountIn: bigint, amountOut: bigint, oraclePrice: bigint): OracleCheck | undefined {
  if (amountIn <= 0n || amountOut <= 0n || oraclePrice <= 0n) return undefined;
  // Both sides valued in token1 at the oracle price, scaled by 1e18: the two sides of the on-chain inequality.
  const given = dir === 0 ? amountIn * oraclePrice : amountIn * WAD;
  const received = dir === 0 ? amountOut * WAD : amountOut * oraclePrice;
  const sign = received > given ? 1 : received < given ? -1 : 0;
  return {
    price: dir === 0 ? (amountOut * WAD) / amountIn : (amountIn * WAD) / amountOut,
    edgeBps: Number(((received - given) * 1_000_000n) / given) / 100,
    sign,
    leaks: sign > 0,
  };
}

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
