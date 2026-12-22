import { createContext } from "react";
import type { AppState } from "@/components/AppState";

/** Holds what AppStateProvider computes; components read it with useApp(). */
export const AppStateContext = createContext<AppState | null>(null);

/** The pool's pair as shown before its on-chain symbols load: the token names, never generic asset indices. */
export const PAIR_FALLBACK = { symbol0: "BERRY", symbol1: "USDB" } as const;
