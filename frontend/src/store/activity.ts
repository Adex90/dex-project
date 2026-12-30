"use client";

/**
 * The activity ledger (`GET /api/v1/wealth/activity`, roadmap item 23): what
 * /dashboard/activity reads.
 *
 * - `load` replaces the list with the first page of a filter, and the totals
 *   with the ones of that snapshot; a filter change empties the list first.
 *   A failed refresh keeps what is on screen.
 * - `loadMore` appends the next page (a movement that arrives twice never
 *   repeats) and takes its totals: they describe the same ledger.
 * - `vaultMoved` is called when the vault's WebSocket reports a change: with
 *   only the first page on screen it reloads it at once; deeper in the list it
 *   only marks it `stale`, so whoever is reading older movements is not
 *   thrown back to the top, and the page offers to refresh. A page still on
 *   its way is never aborted for a move: it is read again once it lands.
 *
 * Client-only; `reset()` on sign-out. The fetcher is injected, so
 * `node --test` runs it.
 */

import { create } from "zustand";

import { parseActivity } from "../lib/activity.ts";
import type { ActivityEntry, ActivityFilter, ActivityTotals } from "../types/activity.ts";
import { t } from "../lib/i18n/index.ts";

export type ActivityFetcher = (filter: ActivityFilter, cursor: string | null, signal: AbortSignal) => Promise<unknown>;

export type ActivityStatus = "idle" | "loading" | "ready" | "error";

export interface ActivityFields {
  entries: ActivityEntry[];
  totals: ActivityTotals | null;
  filter: ActivityFilter;
  /** For the next page; null when there is none. */
  cursor: string | null;
  /** How many pages are on screen. */
  pages: number;
  status: ActivityStatus;
  error: Error | null;
  loadingMore: boolean;
  /** The vault moved while older pages were on screen: the top of the list is behind. */
  stale: boolean;
  /** The snapshot the list comes from. */
  asOf: string | null;
}

export interface ActivityActions {
  load: (fetchPage: ActivityFetcher, filter?: ActivityFilter) => Promise<void>;
  loadMore: (fetchPage: ActivityFetcher) => Promise<void>;
  vaultMoved: (fetchPage: ActivityFetcher) => Promise<void>;
  reset: () => void;
}

export type ActivityState = ActivityFields & ActivityActions;

const INITIAL: ActivityFields = {
  entries: [],
  totals: null,
  filter: "ALL",
  cursor: null,
  pages: 0,
  status: "idle",
  error: null,
  loadingMore: false,
  stale: false,
  asOf: null,
};

let inflight: AbortController | null = null;
let epoch = 0;
/** The vault moved while the first page was on its way: read it again once it lands. */
let queued = false;

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export const useActivityStore = create<ActivityState>()((set, get) => ({
  ...INITIAL,

  load: async (fetchPage, filter) => {
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    const started = epoch;
    // This request covers every move so far.
    queued = false;
    const wanted = filter ?? get().filter;
    const changes = wanted !== get().filter;
    set({
      filter: wanted,
      status: get().status === "ready" && !changes ? "ready" : "loading",
      error: null,
      ...(changes ? { entries: [], cursor: null, pages: 0 } : {}),
    });
    try {
      const body = await fetchPage(wanted, null, controller.signal);
      if (controller.signal.aborted || started !== epoch) return;
      const page = parseActivity(body);
      if (!page) throw new Error(t("dashboard.load.activity"));
      set({
        entries: page.entries,
        totals: page.totals,
        cursor: page.next_cursor,
        pages: 1,
        status: "ready",
        error: null,
        stale: false,
        asOf: page.as_of,
      });
    } catch (cause) {
      if (controller.signal.aborted || started !== epoch) return;
      set({ status: get().status === "ready" ? "ready" : "error", error: asError(cause) });
    } finally {
      if (inflight === controller) {
        inflight = null;
        if (queued && started === epoch && !controller.signal.aborted) {
          queued = false;
          void get().load(fetchPage);
        }
      }
    }
  },

  loadMore: async (fetchPage) => {
    const { cursor, filter, loadingMore } = get();
    if (cursor === null || loadingMore) return;
    const started = epoch;
    set({ loadingMore: true });
    try {
      const body = await fetchPage(filter, cursor, new AbortController().signal);
      if (started !== epoch || get().filter !== filter) return;
      const page = parseActivity(body);
      if (!page) throw new Error(t("dashboard.load.next_page"));
      set((state) => {
        // A page that arrives twice (a retry) never duplicates a movement.
        const seen = new Set(state.entries.map((e) => e.id));
        return {
          entries: [...state.entries, ...page.entries.filter((e) => !seen.has(e.id))],
          totals: page.totals,
          cursor: page.next_cursor,
          pages: state.pages + 1,
          loadingMore: false,
          asOf: page.as_of,
        };
      });
    } catch (cause) {
      if (started !== epoch) return;
      set({ loadingMore: false, error: asError(cause) });
    } finally {
      if (started === epoch && get().loadingMore) set({ loadingMore: false });
    }
  },

  vaultMoved: async (fetchPage) => {
    const { status, pages } = get();
    if (status === "idle") return;
    // Older pages on screen: say so instead of jumping back to the top.
    if (pages > 1) {
      set({ stale: true });
      return;
    }
    // A page on its way is never aborted: it is read again once it lands.
    if (inflight !== null) {
      queued = true;
      return;
    }
    await get().load(fetchPage);
  },

  reset: () => {
    inflight?.abort();
    inflight = null;
    queued = false;
    epoch += 1;
    set({ ...INITIAL });
  },
}));
