"use client";

import { useCallback, useEffect, useState } from "react";
import { zeroAddress, type Address, type Block } from "viem";
import { chainlinkAbi, darkPoolAbi, zkOracleAbi } from "@/lib/abi";
import { BATCH_VERSION } from "@/lib/automator";
import { isAbsent, oncePerAddress, publicClient, symbolOf } from "@/lib/clients";
import { config } from "@/lib/config";
import { isFresh, quoteOff, type BatchRules, type QuoteLimits, type QuoteOff } from "@/lib/oracleCheck";
import { usePolling } from "./usePolling";

/** The zk oracle's last price, and whether DarkPool takes it when it checks a batch's value (lib/oracleCheck). */
export interface OracleReading {
  price: bigint; // token1 per token0, 1e18; 0 until the feed's first push
  updatedAt: number; // unix seconds of the attested observation; 0 until the first push
  age: number; // seconds from the observation to the polled block
  maxAge: number; // DarkPool.MAX_ORACLE_AGE
  fresh: boolean; // DarkPool's _freshPrice() accepts it: batches that move value can settle
  quoteOff: QuoteOff | undefined; // set when it is not, and token1 is why: the feed gives no price until token1 is worth a dollar
}

/** What a note can hold: 0 and 1 are the pool's pair; 2 is BERRY, which is held privately but never traded here. */
export type AssetId = 0 | 1 | 2;

export interface PoolState {
  token0: Address;
  token1: Address;
  symbol0: string;
  symbol1: string;
  token2?: Address; // undefined on a pool deployed before it took BERRY
  symbol2?: string;
  reserve0: bigint;
  reserve1: bigint;
  virtual0: bigint;
  virtual1: bigint;
  spot: bigint; // token1 per token0, 1e18
  k: bigint;
  extractable: bigint | undefined; // undefined when the zk oracle is stale (view reverts)
  rules: BatchRules | undefined; // undefined on a pool of another batch version: this build can withdraw from it, not order
  extractionBps: bigint; // of what a rebalance takes out of the pool, what the searcher pays back ...
  treasuryHarvestBps: bigint; // ... and the part of it that goes to the Treasury; the rest stays with the LPs
  oracle: OracleReading | undefined; // undefined when it could not be read
  time: number | undefined; // the latest block's, unix seconds: what has expired, by the pool's own clock
}

/** The pool's oracle and the bounds it accepts a price within. */
const poolOracle = oncePerAddress(async (pool) => {
  const c = { address: pool, abi: darkPoolAbi } as const;
  const [oracle, maxAge, maxPrice] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "oracle" }),
    publicClient.readContract({ ...c, functionName: "MAX_ORACLE_AGE" }),
    publicClient.readContract({ ...c, functionName: "MAX_PRICE" }),
  ]);
  return { oracle, maxAge: Number(maxAge), maxPrice };
});

/** The constants its batches follow, if they are of this build's version. A pool from before batch v3 does not say its own. */
export const poolRules = oncePerAddress(async (pool): Promise<BatchRules | undefined> => {
  const c = { address: pool, abi: darkPoolAbi } as const;
  try {
    const [version, feeBps, treasuryShareBps, minSwaps] = await Promise.all([
      publicClient.readContract({ ...c, functionName: "BATCH_VERSION" }),
      publicClient.readContract({ ...c, functionName: "FEE_BPS" }),
      publicClient.readContract({ ...c, functionName: "TREASURY_FEE_SHARE_BPS" }),
      publicClient.readContract({ ...c, functionName: "MIN_SWAPS" }),
    ]);
    return version === BigInt(BATCH_VERSION) ? { feeBps, treasuryShareBps, minSwaps: Number(minSwaps) } : undefined;
  } catch (e) {
    if (isAbsent(e)) return undefined;
    throw e;
  }
});

/** The pool's private-only asset. */
const poolBerry = oncePerAddress(async (pool): Promise<Pick<PoolState, "token2" | "symbol2">> => {
  try {
    const token2 = await publicClient.readContract({ address: pool, abi: darkPoolAbi, functionName: "token2" });
    return { token2, symbol2: await symbolOf(token2) };
  } catch (e) {
    if (isAbsent(e)) return {};
    throw e;
  }
});

/** Chainlink's feed of token1 in dollars that the pool's price feed looks at, and its limits. None on a test token, or in a feed from before. */
const quoteCheck = oncePerAddress(async (oracle): Promise<(QuoteLimits & { feed: Address }) | undefined> => {
  const c = { address: oracle, abi: zkOracleAbi } as const;
  try {
    const [feed, bandBps, maxAge] = await Promise.all([
      publicClient.readContract({ ...c, functionName: "quoteFeed" }),
      publicClient.readContract({ ...c, functionName: "quoteBandBps" }),
      publicClient.readContract({ ...c, functionName: "quoteMaxAge" }),
    ]);
    return feed === zeroAddress ? undefined : { feed, bandBps, maxAge };
  } catch (e) {
    if (isAbsent(e)) return undefined;
    throw e;
  }
});

/** Whether token1 is why there is no price, as the pool's price feed sees it. */
async function loadQuoteOff(oracle: Address, now: bigint): Promise<QuoteOff | undefined> {
  const check = await quoteCheck(oracle);
  if (!check) return undefined;
  try {
    const [, usd, , at] = await publicClient.readContract({ address: check.feed, abi: chainlinkAbi, functionName: "latestRoundData" });
    return quoteOff(usd, at, now, check);
  } catch (e) {
    if (isAbsent(e)) return "unknown"; // Chainlink's feed answers with an error: a retired one does
    throw e;
  }
}

/** latestVerifiedPrice(), aged against the chain's own clock (the latest block), not this device's. */
async function loadOracle(pool: Address, latest: Promise<Block>): Promise<OracleReading> {
  const { oracle, maxAge, maxPrice } = await poolOracle(pool);
  const c = { address: oracle, abi: zkOracleAbi } as const;
  const [given, block] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "latestVerifiedPrice" }),
    latest,
  ]);
  const now = Number(block.timestamp);
  const fresh = isFresh(given[0], Number(given[1]), now, maxAge, maxPrice);
  // A feed that gives no price, (0, 0), may still have the last one that it got, and a reason. Neither is worth an error.
  const [[price, stamp], off] = await Promise.all([
    given[1] > 0n ? given : publicClient.readContract({ ...c, functionName: "lastObservation" }).catch(() => given),
    fresh ? undefined : loadQuoteOff(oracle, block.timestamp).catch(() => undefined),
  ]);
  const updatedAt = Number(stamp);
  return { price, updatedAt, age: Math.max(0, now - updatedAt), maxAge, fresh, quoteOff: off };
}

async function loadPool(pool: Address): Promise<PoolState> {
  const c = { address: pool, abi: darkPoolAbi } as const;
  // The market state stands without these, so a failure is "unknown", not an error: extractableValue() reverts while the
  // zk oracle is stale, the oracle may be unreadable, and so may whether the pool takes BERRY.
  const latest = publicClient.getBlock({ blockTag: "latest" });
  const optional = Promise.all([
    publicClient.readContract({ ...c, functionName: "extractableValue" }).catch(() => undefined),
    loadOracle(pool, latest).catch(() => undefined),
    poolBerry(pool).catch(() => undefined),
    latest.then((b) => Number(b.timestamp)).catch(() => undefined),
  ]);
  const [token0, token1, reserve0, reserve1, virtual0, virtual1, spot, k, rules, extractionBps, treasuryHarvestBps] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "token0" }),
    publicClient.readContract({ ...c, functionName: "token1" }),
    publicClient.readContract({ ...c, functionName: "reserve0" }),
    publicClient.readContract({ ...c, functionName: "reserve1" }),
    publicClient.readContract({ ...c, functionName: "virtual0" }),
    publicClient.readContract({ ...c, functionName: "virtual1" }),
    publicClient.readContract({ ...c, functionName: "spotPrice" }),
    publicClient.readContract({ ...c, functionName: "invariantK" }),
    poolRules(pool),
    publicClient.readContract({ ...c, functionName: "EXTRACTION_BPS" }),
    publicClient.readContract({ ...c, functionName: "TREASURY_HARVEST_BPS" }),
  ]);
  const [symbol0, symbol1] = await Promise.all([symbolOf(token0), symbolOf(token1)]);
  const [extractable, oracle, berry, time] = await optional;
  return { token0, token1, symbol0, symbol1, ...berry, reserve0, reserve1, virtual0, virtual1, spot, k, extractable, rules, extractionBps, treasuryHarvestBps, oracle, time };
}

/**
 * DarkPool market state (with the oracle price its batches are checked against) + indicative quote. Swaps are never
 * sent to the pool directly: they are shielded intents created and submitted by usePrivateSwap and settled in batches
 * (DarkPool.settleBatch), which is what keeps individual size and counterparty off-chain and out of the mempool.
 */
export function useDarkPool() {
  const pool = config.darkPool;
  const { data: state, error, refresh } = usePolling(() => loadPool(pool!), config.pollMs, !!pool);
  const [quote, setQuote] = useState<bigint>();

  const requestQuote = useCallback(
    async (amountIn: bigint | undefined, zeroForOne: boolean) => {
      if (!pool || !amountIn) return setQuote(undefined);
      try {
        setQuote(await publicClient.readContract({ address: pool, abi: darkPoolAbi, functionName: "getAmountOut", args: [amountIn, zeroForOne] }));
      } catch {
        setQuote(undefined);
      }
    },
    [pool],
  );

  // Clear a stale quote when the pool disappears (config change)
  useEffect(() => {
    if (!pool) setQuote(undefined);
  }, [pool]);

  return { configured: !!pool, state, error, refresh, quote, requestQuote };
}
