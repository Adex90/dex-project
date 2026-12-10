"use client";

import { useCallback, useRef, useState } from "react";
import { encodeAbiParameters, keccak256, parseAbiItem, type Address } from "viem";
import { erc20Abi, optionsMarketAbi } from "@/lib/abi";
import { getWalletClient, publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { errMsg } from "@/lib/format";
import type { PoolState } from "./useDarkPool";
import { usePolling } from "./usePolling";
import type { TxStatus } from "./useStrategyVault";

const SERIES_CREATED_EVENT = parseAbiItem(
  "event SeriesCreated(uint256 indexed id, address underlying, address quote, uint256 u, uint256 q, uint64 expiry, bool isCall)",
);

export interface OptionSeriesParamsInput {
  underlying: Address;
  quote: Address;
  underlyingPerContract: bigint;
  quotePerContract: bigint;
  expiry: bigint;
  isCall: boolean;
}

export interface OnChainOptionSeries {
  id: bigint;
  underlying: Address;
  quote: Address;
  underlyingSymbol: string;
  quoteSymbol: string;
  underlyingPerContract: bigint;
  quotePerContract: bigint;
  expiry: bigint;
  isCall: boolean;
  written: bigint;
  exercised: bigint;
  totalSupply: bigint;
  collateralHeld: bigint;
  proceedsHeld: bigint;
  myWritten: bigint;
  myLong: bigint;
}

export interface OptionsMarketState {
  optionsAddress: Address;
  exerciseWindow: bigint;
  underlyingAddress: Address | undefined;
  quoteAddress: Address | undefined;
  underlyingSymbol: string;
  quoteSymbol: string;
  myUnderlyingBalance: bigint;
  myQuoteBalance: bigint;
  seriesList: OnChainOptionSeries[];
}

export function computeOptionSeriesId(p: OptionSeriesParamsInput): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [
          { type: "address" },
          { type: "address" },
          { type: "uint128" },
          { type: "uint128" },
          { type: "uint64" },
          { type: "bool" },
        ],
        [p.underlying, p.quote, p.underlyingPerContract, p.quotePerContract, p.expiry, p.isCall],
      ),
    ),
  );
}

export function useOptionsMarket(account: Address | undefined, pool: PoolState | undefined) {
  const optAddr = config.optionsMarket;
  const knownIdsRef = useRef<Set<bigint>>(new Set());
  const scannedToRef = useRef<bigint | null>(null);
  const [tx, setTx] = useState<TxStatus>({ kind: "idle" });

  const loadOptions = useCallback(async (): Promise<OptionsMarketState> => {
    if (!optAddr) throw new Error("OptionsMarket not configured");

    const exerciseWindow = await publicClient
      .readContract({
        address: optAddr,
        abi: optionsMarketAbi,
        functionName: "EXERCISE_WINDOW",
      })
      .catch(() => 86_400n);

    const head = await publicClient.getBlockNumber();
    const startBlock = scannedToRef.current !== null ? scannedToRef.current + 1n : config.deployBlock;
    if (startBlock <= head) {
      const chunk = config.logChunk > 0n ? config.logChunk : 2000n;
      for (let from = startBlock; from <= head; from += chunk) {
        const to = from + chunk - 1n > head ? head : from + chunk - 1n;
        try {
          const logs = await publicClient.getLogs({
            address: optAddr,
            event: SERIES_CREATED_EVENT,
            fromBlock: from,
            toBlock: to,
          });
          for (const l of logs) {
            if (l.args.id !== undefined) knownIdsRef.current.add(l.args.id);
          }
          scannedToRef.current = to;
        } catch {
          break;
        }
      }
    }

    const underlyingAddress = pool?.token0;
    const quoteAddress = pool?.token1;
    const underlyingSymbol = pool?.symbol0 ?? "BERRY";
    const quoteSymbol = pool?.symbol1 ?? "USDB";

    let myUnderlyingBalance = 0n;
    let myQuoteBalance = 0n;
    if (account && underlyingAddress && quoteAddress) {
      [myUnderlyingBalance, myQuoteBalance] = await Promise.all([
        publicClient.readContract({ address: underlyingAddress, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
        publicClient.readContract({ address: quoteAddress, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
      ]);
    }

    const symCache = new Map<string, string>();
    if (underlyingAddress) symCache.set(underlyingAddress.toLowerCase(), underlyingSymbol);
    if (quoteAddress) symCache.set(quoteAddress.toLowerCase(), quoteSymbol);

    const resolveSym = async (addr: Address): Promise<string> => {
      const k = addr.toLowerCase();
      const hit = symCache.get(k);
      if (hit) return hit;
      const fetched = await publicClient
        .readContract({ address: addr, abi: erc20Abi, functionName: "symbol" })
        .catch(() => addr.slice(0, 6));
      symCache.set(k, fetched);
      return fetched;
    };

    const allIds = Array.from(knownIdsRef.current);
    const loaded = await Promise.all(
      allIds.map(async (id): Promise<OnChainOptionSeries | null> => {
        const res = await publicClient.readContract({
          address: optAddr,
          abi: optionsMarketAbi,
          functionName: "series",
          args: [id],
        });
        const exists = res[6];
        if (!exists) return null;

        const [written, exercised, totalSupply, collateralHeld, proceedsHeld, myWritten, myLong, uSym, qSym] = await Promise.all([
          publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "written", args: [id] }),
          publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "exercised", args: [id] }),
          publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "totalSupply", args: [id] }),
          publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "collateralHeld", args: [id] }),
          publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "proceedsHeld", args: [id] }),
          account
            ? publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "writtenBy", args: [id, account] })
            : Promise.resolve(0n),
          account
            ? publicClient.readContract({ address: optAddr, abi: optionsMarketAbi, functionName: "balanceOf", args: [id, account] })
            : Promise.resolve(0n),
          resolveSym(res[0]),
          resolveSym(res[1]),
        ]);

        return {
          id,
          underlying: res[0],
          quote: res[1],
          underlyingSymbol: uSym,
          quoteSymbol: qSym,
          underlyingPerContract: res[2],
          quotePerContract: res[3],
          expiry: res[4],
          isCall: res[5],
          written,
          exercised,
          totalSupply,
          collateralHeld,
          proceedsHeld,
          myWritten,
          myLong,
        };
      }),
    );

    const seriesList = loaded
      .filter((x): x is OnChainOptionSeries => x !== null)
      .sort((a, b) => Number(b.expiry - a.expiry));

    return {
      optionsAddress: optAddr,
      exerciseWindow,
      underlyingAddress,
      quoteAddress,
      underlyingSymbol,
      quoteSymbol,
      myUnderlyingBalance,
      myQuoteBalance,
      seriesList,
    };
  }, [account, optAddr, pool?.symbol0, pool?.symbol1, pool?.token0, pool?.token1]);

  const { data: state, error, refresh } = usePolling(loadOptions, config.pollMs, !!optAddr);

  const run = useCallback(
    async (label: string, send: (w: NonNullable<ReturnType<typeof getWalletClient>>, a: Address) => Promise<`0x${string}`>) => {
      try {
        const wallet = getWalletClient();
        if (!wallet || !account || !optAddr) throw new Error("Connect a wallet first");
        setTx({ kind: "pending", label });
        const hash = await send(wallet, account);
        await publicClient.waitForTransactionReceipt({ hash });
        setTx({ kind: "done", label, hash });
        await refresh();
      } catch (e) {
        setTx({ kind: "error", message: errMsg(e) });
      }
    },
    [account, optAddr, refresh],
  );

  const ensureAllowance = async (
    w: NonNullable<ReturnType<typeof getWalletClient>>,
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
        const id = computeOptionSeriesId(params);
        knownIdsRef.current.add(id);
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
        if (!state) throw new Error("OptionsMarket not loaded");
        return w.writeContract({
          account: a,
          address: state.optionsAddress,
          abi: optionsMarketAbi,
          functionName: "closePosition",
          args: [sr.id, qty],
        });
      }),
    [run, state],
  );

  const exerciseOption = useCallback(
    (sr: OnChainOptionSeries, qty: bigint) =>
      run(`exercise ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!state) throw new Error("OptionsMarket not loaded");
        const payToken = sr.isCall ? sr.quote : sr.underlying;
        const paySym = sr.isCall ? sr.quoteSymbol : sr.underlyingSymbol;
        const payAmount = qty * (sr.isCall ? sr.quotePerContract : sr.underlyingPerContract);
        await ensureAllowance(w, a, payToken, state.optionsAddress, payAmount, paySym);
        setTx({ kind: "pending", label: `exercise ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}` });
        return w.writeContract({
          account: a,
          address: state.optionsAddress,
          abi: optionsMarketAbi,
          functionName: "exercise",
          args: [sr.id, qty, a],
        });
      }),
    [run, state],
  );

  const claimWriter = useCallback(
    (sr: OnChainOptionSeries) =>
      run(`claim writer ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!state) throw new Error("OptionsMarket not loaded");
        return w.writeContract({
          account: a,
          address: state.optionsAddress,
          abi: optionsMarketAbi,
          functionName: "claimWriter",
          args: [sr.id, a],
        });
      }),
    [run, state],
  );

  const transferOption = useCallback(
    (sr: OnChainOptionSeries, to: Address, qty: bigint) =>
      run(`transfer ${qty.toString()} ${sr.isCall ? "CALL" : "PUT"}`, async (w, a) => {
        if (!state) throw new Error("OptionsMarket not loaded");
        return w.writeContract({
          account: a,
          address: state.optionsAddress,
          abi: optionsMarketAbi,
          functionName: "safeTransferFrom",
          args: [a, to, sr.id, qty, "0x"],
        });
      }),
    [run, state],
  );

  return {
    configured: !!optAddr,
    state,
    error,
    refresh,
    tx,
    writeOption,
    closeWritten,
    exerciseOption,
    claimWriter,
    transferOption,
  };
}
