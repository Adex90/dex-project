"use client";

import { useContext, useMemo, type ReactNode } from "react";
import { AppStateContext, PAIR_FALLBACK } from "@/components/appStateContext";
import { useDarkPool, type AssetId } from "@/hooks/useDarkPool";
import { useFairLaunch } from "@/hooks/useFairLaunch";
import { useFaucets } from "@/hooks/useFaucets";
import { useOptionsMarket } from "@/hooks/useOptionsMarket";
import { usePrivateSwap } from "@/hooks/usePrivateSwap";
import { useShieldedWallet } from "@/hooks/useShieldedWallet";
import { useWallet } from "@/hooks/useWallet";

/**
 * Layout-level composition of the chain hooks. Living in the (app) layout, it stays mounted while the navigation switches
 * tabs, so an unlocked shielded wallet, its synced notes, an in-flight proof and a claim waiting for its receipt survive
 * moving between Trade, Options and Portfolio.
 */
function useAppStateValue() {
  const wallet = useWallet();
  const ready = !!wallet.account && wallet.chainOk;
  const pool = useDarkPool();
  const shielded = useShieldedWallet(wallet.account);
  const swapper = usePrivateSwap(wallet.account, shielded, pool.state);
  const options = useOptionsMarket(wallet.account, pool.state);
  const fairLaunch = useFairLaunch(wallet.account);
  const faucets = useFaucets(wallet.account);
  return { wallet, ready, pool, shielded, swapper, options, fairLaunch, faucets };
}

export type AppState = ReturnType<typeof useAppStateValue>;

export function AppStateProvider({ children }: { children: ReactNode }) {
  const value = useAppStateValue();
  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useApp(): AppState {
  const s = useContext(AppStateContext);
  if (!s) throw new Error("useApp() must be used inside <AppStateProvider>");
  return s;
}

/** Whether the wallet can start something: it is unlocked, it matches the chain, and nothing else is running. */
export function useCanAct(): boolean {
  const { ready, shielded, swapper } = useApp();
  return ready && shielded.phase === "ready" && shielded.inSync !== false && !swapper.busy;
}

const PAIR: readonly AssetId[] = [0, 1];
const PAIR_AND_BERRY: readonly AssetId[] = [0, 1, 2];

/** The assets this pool takes: its pair and, unless it was deployed before that, BERRY. */
export function useAssets(): readonly AssetId[] {
  const { pool } = useApp();
  return pool.state?.token2 ? PAIR_AND_BERRY : PAIR;
}

/** Spendable shielded balance per asset: its unspent, unreserved notes. */
export function useShieldedBalances(): readonly [bigint, bigint, bigint] {
  const { shielded } = useApp();
  return useMemo(() => {
    const acc: [bigint, bigint, bigint] = [0n, 0n, 0n];
    for (const n of shielded.wallet?.notes ?? []) {
      if (!n.spent && !n.reserved && n.assetId <= 2n) acc[Number(n.assetId) as AssetId] += n.value;
    }
    return acc;
  }, [shielded.wallet]);
}

/** Symbol of an asset: the on-chain symbol, else its usual name until that loads. */
export function useSymbols() {
  const { pool } = useApp();
  return (a: bigint | AssetId): string => {
    const key = `symbol${Number(a) as AssetId}` as const;
    return pool.state?.[key] ?? PAIR_FALLBACK[key];
  };
}
