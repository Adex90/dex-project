"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { chain } from "@/lib/config";
import type { Side, SynthPosition } from "@/lib/synthetic";

/**
 * Simulated synthetic positions: no synthetic-market contract is deployed in this build, so an executed position is a
 * record in this browser (localStorage, per chain and account) and no funds move. Other tabs of the app stay in step
 * through the `storage` event.
 */
const key = (account: string) => `strawberryswap:synthetic-positions:v1:${chain.id}:${account.toLowerCase()}`;

function isPosition(v: unknown): v is SynthPosition {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    typeof p.symbol === "string" &&
    (p.side === "long" || p.side === "short") &&
    typeof p.collateral === "string" &&
    Number.isFinite(Number(p.collateral)) &&
    Number(p.collateral) > 0 &&
    typeof p.entry === "number" &&
    Number.isFinite(p.entry) &&
    p.entry > 0 &&
    typeof p.openedAt === "number"
  );
}

function load(account: string): SynthPosition[] {
  try {
    const raw = window.localStorage.getItem(key(account));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter(isPosition) : [];
  } catch {
    return [];
  }
}

function store(account: string, list: SynthPosition[]): boolean {
  try {
    window.localStorage.setItem(key(account), JSON.stringify(list));
    return true;
  } catch {
    return false; // private mode or storage off: the positions live for this page only
  }
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function useSynthPositions(account: string | undefined) {
  const [positions, setPositions] = useState<SynthPosition[]>([]);
  const [persisted, setPersisted] = useState(true);
  const current = useRef<SynthPosition[]>([]);

  const commit = useCallback(
    (next: SynthPosition[]) => {
      current.current = next;
      setPositions(next);
      if (account) setPersisted(store(account, next));
    },
    [account],
  );

  useEffect(() => {
    current.current = account ? load(account) : [];
    setPositions(current.current);
    if (!account) {
      setPersisted(true);
      return;
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key(account)) return;
      current.current = load(account);
      setPositions(current.current);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [account]);

  const open = useCallback(
    (p: { symbol: string; side: Side; collateral: string; entry: number }): SynthPosition | undefined => {
      if (!account) return undefined;
      const position: SynthPosition = { ...p, id: newId(), openedAt: Math.floor(Date.now() / 1000) };
      commit([position, ...current.current]);
      return position;
    },
    [account, commit],
  );

  const close = useCallback(
    (id: string): SynthPosition | undefined => {
      const position = current.current.find((p) => p.id === id);
      if (position) commit(current.current.filter((p) => p.id !== id));
      return position;
    },
    [commit],
  );

  return { positions, open, close, persisted };
}
