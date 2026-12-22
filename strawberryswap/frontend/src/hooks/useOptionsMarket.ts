"use client";

import { useCallback, useMemo, useRef } from "react";
import { parseAbiItem, type Address } from "viem";
import { erc20Abi, optionsMarketAbi } from "@/lib/abi";
import { oncePerAddress, publicClient, symbolOf } from "@/lib/clients";
import { config } from "@/lib/config";
import { shortAddr } from "@/lib/format";
import { scanLogs } from "@/lib/logs";
import type { PoolState } from "./useDarkPool";
import { usePolling } from "./usePolling";
import { useTx, type WalletClient } from "./useTx";

const SERIES_CREATED = parseAbiItem(
  "event SeriesCreated(uint256 indexed id, address underlying, address quote, uint256 u, uint256 q, uint64 expiry, bool isCall)",
);
/** Blocks read again on every poll: the node that answers can be a little behind the one that gave the head. */
const OVERLAP = 100n;

export interface OptionSeriesParamsInput {
  underlying: Address;
  quote: Address;
  underlyingPerContract: bigint;
  quotePerContract: bigint;
  expiry: bigint;
  isCall: boolean;
}

export interface OnChainOptionSeries extends OptionSeriesParamsInput {
  id: bigint;
  underlyingSymbol: string;
  quoteSymbol: string;
  collateralHeld: bigint;
  proceedsHeld: bigint;
  myWritten: bigint;
  myLong: bigint;
}

/** What the form needs: the pair options are written on, which is the pool's. */
export interface OptionsFormState {
  optionsAddress: Address;
  underlyingAddress: Address;
  quoteAddress: Address;
  underlyingSymbol: string;
  quoteSymbol: string;
  /** The account's balances; undefined until they are read. */
  myUnderlyingBalance: bigint | undefined;
  myQuoteBalance: bigint | undefined;
}

export interface OptionsSeriesState {
  exerciseWindow: bigint;
  list: OnChainOptionSeries[];
}

const exerciseWindowOf = oncePerAddress((address) => publicClient.readContract({ address, abi: optionsMarketAbi, functionName: "EXERCISE_WINDOW" }));

/** The market's two halves load apart, so that the form never waits for the list, which has to be read from the chain's events. */
export function useOptionsMarket(account: Address | undefined, pool: PoolState | undefined) {
  const market = config.optionsMarket;

  const { data: balances, error, refresh: refreshBalances } = usePolling(
    async () => {
      if (!account || !pool) return undefined;
      const token = { abi: erc20Abi, functionName: "balanceOf", args: [account] } as const;
      return Promise.all([publicClient.readContract({ ...token, address: pool.token0 }), publicClient.readContract({ ...token, address: pool.token1 })]);
    },
    config.pollMs,
    !!market && !!account && !!pool,
    account,
  );
  const state = useMemo<OptionsFormState | undefined>(
    () =>
      market && pool
        ? {
            optionsAddress: market,
            underlyingAddress: pool.token0,
            quoteAddress: pool.token1,
            underlyingSymbol: pool.symbol0,
            quoteSymbol: pool.symbol1,
            myUnderlyingBalance: balances?.[0],
            myQuoteBalance: balances?.[1],
          }
        : undefined,
    [market, pool, balances],
  );

  // Every series ever created, by id: its event says all that never changes about it.
  const known = useRef(new Map<bigint, OptionSeriesParamsInput>());
  const scannedTo = useRef(config.deployBlock);
  const loadSeries = async (address: Address): Promise<OptionsSeriesState> => {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    const from = scannedTo.current - OVERLAP;
    await scanLogs(address, SERIES_CREATED, from > config.deployBlock ? from : config.deployBlock, head, (logs, end) => {
      for (const { args: a } of logs) {
        if (a.id === undefined || !a.underlying || !a.quote || a.u === undefined || a.q === undefined || a.expiry === undefined || a.isCall === undefined) continue;
        known.current.set(a.id, { underlying: a.underlying, quote: a.quote, underlyingPerContract: a.u, quotePerContract: a.q, expiry: a.expiry, isCall: a.isCall });
      }
      scannedTo.current = end;
    });

    const c = { address, abi: optionsMarketAbi } as const;
    const symbol = (token: Address) => symbolOf(token).catch(() => shortAddr(token));
    const [exerciseWindow, ...list] = await Promise.all([
      exerciseWindowOf(address).catch(() => 86_400n),
      ...[...known.current].map(async ([id, terms]): Promise<OnChainOptionSeries> => {
        const [underlyingSymbol, quoteSymbol, collateralHeld, proceedsHeld, myWritten, myLong] = await Promise.all([
          symbol(terms.underlying),
          symbol(terms.quote),
          publicClient.readContract({ ...c, functionName: "collateralHeld", args: [id] }),
          publicClient.readContract({ ...c, functionName: "proceedsHeld", args: [id] }),
          account ? publicClient.readContract({ ...c, functionName: "writtenBy", args: [id, account] }) : 0n,
          account ? publicClient.readContract({ ...c, functionName: "balanceOf", args: [id, account] }) : 0n,
        ]);
        return { ...terms, id, underlyingSymbol, quoteSymbol, collateralHeld, proceedsHeld, myWritten, myLong };
      }),
    ]);
    return { exerciseWindow, list: list.sort((a, b) => Number(b.expiry - a.expiry)) };
  };
  const { data: series, error: seriesError, refresh: refreshSeries } = usePolling(() => loadSeries(market!), config.pollMs, !!market, account);

  const refresh = useCallback(async () => void (await Promise.all([refreshBalances(), refreshSeries()])), [refreshBalances, refreshSeries]);
  const { tx, setTx, run } = useTx(account, refresh);

  const ensureAllowance = async (
    w: WalletClient,
    owner: Address,
    token: Address,
    spender: Address,
    required: bigint,
    symbol: string,
  ) => {
    const cur = await publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, spender],
    });
    if (cur < required) {
      setTx({ kind: "pending", label: `approve ${symbol}` });
      const h = await w.writeContract({
        account: owner,
        address: token,
        abi: erc20Abi,
        functionName: "approve",
        args: [spender, required],
      });
      await publicClient.waitForTransactionReceipt({ hash: h });
    }
  };

  const writeOption = useCallback(
    (params: OptionSeriesParamsInput, qty: bigint, recipient?: Address) =>
      run(`write ${qty.toString()} ${params.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!state) throw new Error("OptionsMarket not loaded");
        const colToken = params.isCall ? params.underlying : params.quote;
        const colSym = params.isCall ? state.underlyingSymbol : state.quoteSymbol;
        const required = qty * (params.isCall ? params.underlyingPerContract : params.quotePerContract);
        await ensureAllowance(w, a, colToken, state.optionsAddress, required, colSym);
        setTx({ kind: "pending", label: `write ${qty.toString()} ${params.isCall ? "CALL" : "PUT"}` });
        return w.writeContract({
          account: a,
          address: state.optionsAddress,
          abi: optionsMarketAbi,
          functionName: "mintOptionToken",
          args: [params, qty, recipient ?? a],
        });
      }),
    [run, state],
  );

  const closeWritten = useCallback(
    (sr: OnChainOptionSeries, qty: bigint) =>
      run(`close ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!market) throw new Error("OptionsMarket not configured");
        return w.writeContract({
          account: a,
          address: market,
          abi: optionsMarketAbi,
          functionName: "closePosition",
          args: [sr.id, qty],
        });
      }),
    [run, market],
  );

  const exerciseOption = useCallback(
    (sr: OnChainOptionSeries, qty: bigint) =>
      run(`exercise ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!market) throw new Error("OptionsMarket not configured");
        const payToken = sr.isCall ? sr.quote : sr.underlying;
        const paySym = sr.isCall ? sr.quoteSymbol : sr.underlyingSymbol;
        const payAmount = qty * (sr.isCall ? sr.quotePerContract : sr.underlyingPerContract);
        await ensureAllowance(w, a, payToken, market, payAmount, paySym);
        setTx({ kind: "pending", label: `exercise ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}` });
        return w.writeContract({
          account: a,
          address: market,
          abi: optionsMarketAbi,
          functionName: "exercise",
          args: [sr.id, qty, a],
        });
      }),
    [run, market],
  );

  const claimWriter = useCallback(
    (sr: OnChainOptionSeries) =>
      run(`claim writer ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!market) throw new Error("OptionsMarket not configured");
        return w.writeContract({
          account: a,
          address: market,
          abi: optionsMarketAbi,
          functionName: "claimWriter",
          args: [sr.id, a],
        });
      }),
    [run, market],
  );

  const transferOption = useCallback(
    (sr: OnChainOptionSeries, to: Address, qty: bigint) =>
      run(`transfer ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!market) throw new Error("OptionsMarket not configured");
        return w.writeContract({
          account: a,
          address: market,
          abi: optionsMarketAbi,
          functionName: "safeTransferFrom",
          args: [a, to, sr.id, qty, "0x"],
        });
      }),
    [run, market],
  );

  return {
    configured: !!market,
    state,
    error,
    series,
    seriesError,
    tx,
    writeOption,
    closeWritten,
    exerciseOption,
    claimWriter,
    transferOption,
  };
}
