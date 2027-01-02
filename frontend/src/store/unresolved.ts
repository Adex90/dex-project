/*
 * The requests whose outcome is unknown (lib/unresolved.ts), kept outside the
 * drawers so that closing one and opening it again does not make a new request.
 * In memory only: a reload starts from the balances the server then reports.
 */

import { create } from "zustand";

import { mayHaveRun, settles } from "../lib/unresolved.ts";

export interface Held<T = unknown> {
  /** Exactly what was sent, idempotency key included. */
  request: T;
  /** What it was, in a line, for the person to recognise it. */
  summary: string;
}

interface UnresolvedState {
  /** By who sent it and what it is: `client|company|flow`. */
  held: Readonly<Record<string, Held>>;
  /**
   * Called when a request fails: keeps it if it may have run (or, sent again, is
   * still unsettled) and answers true; otherwise lets it go and answers false.
   */
  failed: (key: string, error: unknown, attempt: Held) => boolean;
  release: (key: string) => void;
}

const without = (held: Readonly<Record<string, Held>>, key: string) =>
  Object.fromEntries(Object.entries(held).filter(([other]) => other !== key));

export const useUnresolvedStore = create<UnresolvedState>((set, get) => ({
  held: {},
  failed: (key, error, attempt) => {
    const resending = Object.hasOwn(get().held, key);
    const keep = resending ? !settles(error) : mayHaveRun(error);
    set((s) => ({ held: keep ? { ...s.held, [key]: attempt } : without(s.held, key) }));
    return keep;
  },
  release: (key) => set((s) => ({ held: without(s.held, key) })),
}));
