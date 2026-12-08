"use client";

import { useCallback, useEffect, useState } from "react";
import type { Address } from "viem";
import { darkPoolAbi, erc20Abi, zkOracleAbi } from "@/lib/abi";
import { publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { isFresh } from "@/lib/oracleCheck";
import { usePolling } from "./usePolling";

/** The zk oracle's latestVerifiedPrice(), as DarkPool will judge it when it checks a batch's value (lib/oracleCheck). */
export interface OracleReading {
  price: bigint; // token1 per token0, 1e18; 0 until the feed's first push
  updatedAt: number; // unix seconds of the attested observation; 0 until the first push
  age: number; // seconds from the observation to the polled block
  maxAge: number; // DarkPool.MAX_ORACLE_AGE
  fresh: boolean; // DarkPool's _freshPrice() accepts it: batches that move value can settle
}

export interface PoolState {
  token0: Address;
  token1: Address;
  symbol0: string;
  symbol1: string;
  reserve0: bigint;
  reserve1: bigint;
  virtual0: bigint;
  virtual1: bigint;
  spot: bigint; // token1 per token0, 1e18
  k: bigint;
  extractable: bigint | undefined; // undefined when the zk oracle is stale (view reverts)
  feeBps: bigint;
  extractionBps: bigint;
  oracle: OracleReading | undefined; // undefined when it could not be read
}

/** A deployed pool's oracle and its acceptance bounds never change: read once per pool (again after a failed read). */
const oracleMeta = new Map<Address, Promise<{ oracle: Address; maxAge: number; maxPrice: bigint }>>();

function poolOracle(pool: Address) {
  let m = oracleMeta.get(pool);
  if (!m) {
    const c = { address: pool, abi: darkPoolAbi } as const;
    m = Promise.all([
      publicClient.readContract({ ...c, functionName: "oracle" }),
      publicClient.readContract({ ...c, functionName: "MAX_ORACLE_AGE" }),
      publicClient.readContract({ ...c, functionName: "MAX_PRICE" }),
    ]).then(([oracle, maxAge, maxPrice]) => ({ oracle, maxAge: Number(maxAge), maxPrice }));
    oracleMeta.set(pool, m);
    m.catch(() => oracleMeta.delete(pool));
  }
  return m;
}

/** latestVerifiedPrice(), aged against the chain's own clock (the latest block), not this device's. */
async function loadOracle(pool: Address): Promise<OracleReading> {
  const { oracle, maxAge, maxPrice } = await poolOracle(pool);
  const [[price, stamp], block] = await Promise.all([
    publicClient.readContract({ address: oracle, abi: zkOracleAbi, functionName: "latestVerifiedPrice" }),
    publicClient.getBlock({ blockTag: "latest" }),
  ]);
  const now = Number(block.timestamp);
  const updatedAt = Number(stamp);
  return { price, updatedAt, age: Math.max(0, now - updatedAt), maxAge, fresh: isFresh(price, updatedAt, now, maxAge, maxPrice) };
}

async function loadPool(pool: Address): Promise<PoolState> {
  const c = { address: pool, abi: darkPoolAbi } as const;
  const [token0, token1, reserve0, reserve1, virtual0, virtual1, spot, k, feeBps, extractionBps] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "token0" }),
    publicClient.readContract({ ...c, functionName: "token1" }),
    publicClient.readContract({ ...c, functionName: "reserve0" }),
    publicClient.readContract({ ...c, functionName: "reserve1" }),
    publicClient.readContract({ ...c, functionName: "virtual0" }),
    publicClient.readContract({ ...c, functionName: "virtual1" }),
    publicClient.readContract({ ...c, functionName: "spotPrice" }),
    publicClient.readContract({ ...c, functionName: "invariantK" }),
    publicClient.readContract({ ...c, functionName: "RETAIL_FEE_BPS" }),
    publicClient.readContract({ ...c, functionName: "EXTRACTION_BPS" }),
  ]);
  const [symbol0, symbol1] = await Promise.all([
    publicClient.readContract({ address: token0, abi: erc20Abi, functionName: "symbol" }),
    publicClient.readContract({ address: token1, abi: erc20Abi, functionName: "symbol" }),
  ]);
  // extractableValue() reverts while the zk oracle is stale: treat as "unknown", not as an error. Likewise an oracle that
  // cannot be read leaves the market state usable.
  const [extractable, oracle] = await Promise.all([
    publicClient.readContract({ ...c, functionName: "extractableValue" }).catch(() => undefined),
    loadOracle(pool).catch(() => undefined),
  ]);
  return { token0, token1, symbol0, symbol1, reserve0, reserve1, virtual0, virtual1, spot, k, extractable, feeBps, extractionBps, oracle };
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
