"use client";

import { useCallback, useRef, useState } from "react";
import { encodeAbiParameters, keccak256, parseAbiItem, toHex, zeroAddress, type Address, type Hex } from "viem";
import { erc20Abi, syntheticRwaAbi, zkDecoOracleAbi } from "@/lib/abi";
import { getWalletClient, publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { errMsg } from "@/lib/format";
import { SYNTH_MARKETS } from "@/lib/synthetic";
import type { PoolState } from "./useDarkPool";
import { usePolling } from "./usePolling";
import type { TxStatus } from "./useStrategyVault";

const WAD = 10n ** 18n;
const SERIES_CREATED_EVENT = parseAbiItem(
  "event SeriesCreated(bytes32 indexed id, address collateral, uint256 c, uint256 cap, uint64 expiry, bytes32 providerId, bytes32 queryCommitment)",
);

export const RWA_PROVIDER_ID: Hex = keccak256(toHex("strawberryswap.oracle.v1"));

export function rwaQueryCommitment(symbol: string): Hex {
  return keccak256(toHex(`strawberryswap.rwa.${symbol.toUpperCase()}`));
}

const COMMITMENT_TO_SYMBOL = new Map<string, string>(
  SYNTH_MARKETS.map((m) => [rwaQueryCommitment(m.symbol).toLowerCase(), m.symbol]),
);

export interface OnChainSeries {
  id: Hex;
  symbol: string;
  collateral: Address;
  collateralSymbol: string;
  collateralPerContract: bigint;
  cap: bigint;
  expiry: bigint;
  providerId: Hex;
  queryCommitment: Hex;
  settled: boolean;
  settlementPrice: bigint;
  settlementObservedAt: bigint;
  pairsOutstanding: bigint;
  longSupply: bigint;
  shortSupply: bigint;
  myLong: bigint;
  myShort: bigint;
  longPayout: bigint | undefined;
}

export interface SyntheticRwaState {
  rwaAddress: Address;
  oracleAddress: Address;
  oracleNotary: Address;
  settleWindow: bigint;
  fallbackDelay: bigint;
  collateralAddress: Address | undefined;
  collateralSymbol: string;
  myCollateralBalance: bigint;
  myCollateralAllowance: bigint;
  totalLockedCollateral: bigint;
  seriesList: OnChainSeries[];
}

export function computeSeriesId(p: {
  collateral: Address;
  collateralPerContract: bigint;
  cap: bigint;
  expiry: bigint;
  providerId: Hex;
  queryCommitment: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint128" },
        { type: "uint256" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [p.collateral, p.collateralPerContract, p.cap, p.expiry, p.providerId, p.queryCommitment],
    ),
  );
}

export function useSyntheticRwa(account: Address | undefined, pool: PoolState | undefined) {
  const rwaAddr = config.syntheticRwa;
  const knownIdsRef = useRef<Set<Hex>>(new Set());
  const scannedToRef = useRef<bigint | null>(null);
  const [tx, setTx] = useState<TxStatus>({ kind: "idle" });

  const loadRwa = useCallback(async (): Promise<SyntheticRwaState> => {
    if (!rwaAddr) throw new Error("SyntheticRWA not configured");

    const [oracleAddress, settleWindow, fallbackDelay] = await Promise.all([
      publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "oracle" }),
      publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "SETTLE_WINDOW" }),
      publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "FALLBACK_DELAY" }),
    ]);

    const oracleNotary = await publicClient
      .readContract({ address: oracleAddress, abi: zkDecoOracleAbi, functionName: "notaryOf", args: [RWA_PROVIDER_ID] })
      .catch(() => zeroAddress);

    const head = await publicClient.getBlockNumber();
    const startBlock = scannedToRef.current !== null ? scannedToRef.current + 1n : config.deployBlock;
    if (startBlock <= head) {
      const chunk = config.logChunk > 0n ? config.logChunk : 2000n;
      for (let from = startBlock; from <= head; from += chunk) {
        const to = from + chunk - 1n > head ? head : from + chunk - 1n;
        try {
          const logs = await publicClient.getLogs({
            address: rwaAddr,
            event: SERIES_CREATED_EVENT,
            fromBlock: from,
            toBlock: to,
          });
          for (const l of logs) {
            if (l.args.id) knownIdsRef.current.add(l.args.id);
          }
          scannedToRef.current = to;
        } catch {
          break;
        }
      }
    }

    const collateralAddress = pool?.token1;
    const collateralSymbol = pool?.symbol1 ?? "USDB";

    let myCollateralBalance = 0n;
    let myCollateralAllowance = 0n;
    let totalLockedCollateral = 0n;

    if (collateralAddress) {
      totalLockedCollateral = await publicClient
        .readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "totalCollateral", args: [collateralAddress] })
        .catch(() => 0n);

      if (account) {
        [myCollateralBalance, myCollateralAllowance] = await Promise.all([
          publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
          publicClient.readContract({ address: collateralAddress, abi: erc20Abi, functionName: "allowance", args: [account, rwaAddr] }),
        ]);
      }
    }

    const allIds = Array.from(knownIdsRef.current);
    const loaded = await Promise.all(
      allIds.map(async (id): Promise<OnChainSeries | null> => {
        const res = await publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "series", args: [id] });
        const p = res[0];
        const exists = res[1];
        if (!exists) return null;

        const [pairsOutstanding, longSupply, shortSupply, myLong, myShort, longPayout] = await Promise.all([
          publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "pairsOutstanding", args: [id] }),
          publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "longSupply", args: [id] }),
          publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "shortSupply", args: [id] }),
          account
            ? publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "longBalance", args: [id, account] })
            : Promise.resolve(0n),
          account
            ? publicClient.readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "shortBalance", args: [id, account] })
            : Promise.resolve(0n),
          publicClient
            .readContract({ address: rwaAddr, abi: syntheticRwaAbi, functionName: "longPayoutPerContract", args: [id] })
            .catch(() => undefined),
        ]);

        const sym = COMMITMENT_TO_SYMBOL.get(p.queryCommitment.toLowerCase()) ?? "RWA";
        const cSym =
          collateralAddress && p.collateral.toLowerCase() === collateralAddress.toLowerCase()
            ? collateralSymbol
            : await publicClient.readContract({ address: p.collateral, abi: erc20Abi, functionName: "symbol" }).catch(() => "USDB");

        return {
          id,
          symbol: sym,
          collateral: p.collateral,
          collateralSymbol: cSym,
          collateralPerContract: p.collateralPerContract,
          cap: p.cap,
          expiry: p.expiry,
          providerId: p.providerId,
          queryCommitment: p.queryCommitment,
          settled: res[2],
          settlementPrice: res[3],
          settlementObservedAt: res[4],
          pairsOutstanding,
          longSupply,
          shortSupply,
          myLong,
          myShort,
          longPayout,
        };
      }),
    );

    const seriesList = loaded.filter((x): x is OnChainSeries => x !== null).sort((a, b) => Number(b.expiry - a.expiry));

    return {
      rwaAddress: rwaAddr,
      oracleAddress,
      oracleNotary,
      settleWindow,
      fallbackDelay,
      collateralAddress,
      collateralSymbol,
      myCollateralBalance,
      myCollateralAllowance,
      totalLockedCollateral,
      seriesList,
    };
  }, [account, pool?.symbol1, pool?.token1, rwaAddr]);

  const { data: state, error, refresh } = usePolling(loadRwa, config.pollMs, !!rwaAddr);

  const run = useCallback(
    async (label: string, send: (w: NonNullable<ReturnType<typeof getWalletClient>>, a: Address) => Promise<`0x${string}`>) => {
      try {
        const wallet = getWalletClient();
        if (!wallet || !account || !rwaAddr) throw new Error("Connect a wallet first");
        setTx({ kind: "pending", label });
        const hash = await send(wallet, account);
        await publicClient.waitForTransactionReceipt({ hash });
        setTx({ kind: "done", label, hash });
        await refresh();
      } catch (e) {
        setTx({ kind: "error", message: errMsg(e) });
      }
    },
    [account, refresh, rwaAddr],
  );

  const createMarketSeries = useCallback(
    (symbol: string, basePrice: number, termDays: number) =>
      run(`create ${symbol} series`, async (w, a) => {
        if (!state?.collateralAddress) throw new Error("Pool collateral token not loaded");
        const nowSec = BigInt(Math.floor(Date.now() / 1000));
        const expiry = nowSec + BigInt(termDays) * 86_400n;
        const cap = BigInt(Math.max(1, Math.round(basePrice * 2))) * WAD;
        const params = {
          collateral: state.collateralAddress,
          collateralPerContract: WAD,
          cap,
          expiry,
          providerId: RWA_PROVIDER_ID,
          queryCommitment: rwaQueryCommitment(symbol),
        };
        const id = computeSeriesId(params);
        knownIdsRef.current.add(id);
        return w.writeContract({
          account: a,
          address: state.rwaAddress,
          abi: syntheticRwaAbi,
          functionName: "createSeries",
          args: [params],
        });
      }),
    [run, state],
  );

  const mintPair = useCallback(
    (series: OnChainSeries, qty: bigint, longTo?: Address, shortTo?: Address) =>
      run(`mint ${qty.toString()} ${series.symbol} pair`, async (w, a) => {
        if (!state) throw new Error("SyntheticRWA not loaded");
        const required = qty * series.collateralPerContract;
        const currentAllowance = await publicClient.readContract({
          address: series.collateral,
          abi: erc20Abi,
          functionName: "allowance",
          args: [a, state.rwaAddress],
        });
        if (currentAllowance < required) {
          setTx({ kind: "pending", label: `approve ${series.collateralSymbol}` });
          const h = await w.writeContract({
            account: a,
            address: series.collateral,
            abi: erc20Abi,
            functionName: "approve",
            args: [state.rwaAddress, required],
          });
          await publicClient.waitForTransactionReceipt({ hash: h });
          setTx({ kind: "pending", label: `mint ${qty.toString()} ${series.symbol} pair` });
        }
        return w.writeContract({
          account: a,
          address: state.rwaAddress,
          abi: syntheticRwaAbi,
          functionName: "mintPair",
          args: [series.id, qty, longTo ?? a, shortTo ?? a],
        });
      }),
    [run, state],
  );

  const redeemPair = useCallback(
    (series: OnChainSeries, qty: bigint) =>
      run(`redeem ${qty.toString()} ${series.symbol} pair`, async (w, a) => {
        if (!state) throw new Error("SyntheticRWA not loaded");
        return w.writeContract({
          account: a,
          address: state.rwaAddress,
          abi: syntheticRwaAbi,
          functionName: "redeemPair",
          args: [series.id, qty, a],
        });
      }),
    [run, state],
  );

  const transferLeg = useCallback(
    (series: OnChainSeries, isLong: boolean, to: Address, qty: bigint) =>
      run(`transfer ${qty.toString()} ${series.symbol} ${isLong ? "LONG" : "SHORT"}`, async (w, a) => {
        if (!state) throw new Error("SyntheticRWA not loaded");
        return w.writeContract({
          account: a,
          address: state.rwaAddress,
          abi: syntheticRwaAbi,
          functionName: "transferPosition",
          args: [series.id, isLong, to, qty],
        });
      }),
    [run, state],
  );

  const redeemFinal = useCallback(
    (series: OnChainSeries, isLong: boolean, qty: bigint) =>
      run(`settle ${qty.toString()} ${series.symbol} ${isLong ? "LONG" : "SHORT"}`, async (w, a) => {
        if (!state) throw new Error("SyntheticRWA not loaded");
        return w.writeContract({
          account: a,
          address: state.rwaAddress,
          abi: syntheticRwaAbi,
          functionName: isLong ? "redeemLong" : "redeemShort",
          args: [series.id, qty, a],
        });
      }),
    [run, state],
  );

  return { configured: !!rwaAddr, state, error, refresh, tx, createMarketSeries, mintPair, redeemPair, transferLeg, redeemFinal };
}
