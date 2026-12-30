"use client";

/**
 * The linked bank accounts and their verifications (migrations 0016 and
 * 0034, roadmap item 16): what the Account page's section and the Withdrawal
 * Drawer both read.
 *
 * - `load` replaces everything with the API's answer. A failed refresh keeps
 *   what is on screen; the error shows only when there is nothing yet.
 * - Only the latest answer lands: a load that was overtaken by another load,
 *   by a link or by an unlink is dropped, so a slow answer from before a
 *   change never puts the old state back.
 * - `applyVerification` takes the verification a link request answered (it
 *   shows at once, before the next load); `applyRetired` drops an unlinked
 *   account.
 * - The page reloads when the vault's version rises (every step of a
 *   verification moves it: migration 0034) and, while one is in flight, every
 *   few seconds as well (`POLL_MS`).
 *
 * Client-only; `reset()` on sign-out. The fetcher is injected, so `node --test`
 * runs it.
 */

import { create } from "zustand";

import { parseLinkedAccounts } from "../lib/linked-accounts.ts";
import type { ClabeVerification, LinkedAccounts, RetiredAccount } from "../types/wealth.ts";
import { t } from "../lib/i18n/index.ts";

/** Fetches `GET /api/v1/wealth/linked-accounts`, unparsed. */
export type LinkedAccountsFetcher = (signal: AbortSignal) => Promise<unknown>;

export type LinkedAccountsStatus = "idle" | "loading" | "ready" | "error";

/** While a verification is in flight, the page asks again this often. */
export const POLL_MS = 4_000;

export const UNREADABLE_LINKED_ACCOUNTS = t("account.linked.load_failed");

export interface LinkedAccountsFields {
  data: LinkedAccounts | null;
  status: LinkedAccountsStatus;
  /** The last load's failure, when there is nothing to show. */
  error: unknown;
  /** Bumped by every load and every change: only the latest load's answer lands. */
  revision: number;
}

export interface LinkedAccountsActions {
  load: (fetch: LinkedAccountsFetcher, signal?: AbortSignal) => Promise<void>;
  applyVerification: (verification: ClabeVerification) => void;
  applyRetired: (retired: RetiredAccount) => void;
  reset: () => void;
}

export type LinkedAccountsState = LinkedAccountsFields & LinkedAccountsActions;

const INITIAL: LinkedAccountsFields = { data: null, status: "idle", error: null, revision: 0 };

export const useLinkedAccountsStore = create<LinkedAccountsState>()((set, get) => ({
  ...INITIAL,

  load: async (fetch, signal) => {
    const revision = get().revision + 1;
    set((s) => ({ revision, status: s.data === null ? "loading" : s.status }));
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const parsed = parseLinkedAccounts(await fetch(controller.signal));
      if (get().revision !== revision || controller.signal.aborted) return;
      if (!parsed) throw new Error(UNREADABLE_LINKED_ACCOUNTS);
      set({ data: parsed, status: "ready", error: null });
    } catch (error) {
      if (get().revision !== revision || controller.signal.aborted) return;
      // What is on screen stays; the error shows only without it.
      set((s) => (s.data === null ? { status: "error", error } : { status: "ready" }));
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  },

  applyVerification: (verification) => {
    set((s) => {
      if (!s.data) return { revision: s.revision + 1 };
      const known = s.data.verifications.find((v) => v.id === verification.id);
      // The list's own copy keeps the account it linked (a link answer does not carry it).
      const merged = {
        ...verification,
        linked_account_id: verification.linked_account_id ?? known?.linked_account_id ?? null,
      };
      const verifications = known
        ? s.data.verifications.map((v) => (v.id === merged.id ? merged : v))
        : [merged, ...s.data.verifications];
      return { revision: s.revision + 1, data: { ...s.data, verifications } };
    });
  },

  applyRetired: ({ account }) => {
    set((s) => {
      if (!s.data) return { revision: s.revision + 1 };
      return {
        revision: s.revision + 1,
        data: { ...s.data, accounts: s.data.accounts.filter((a) => a.id !== account.id) },
      };
    });
  },

  reset: () => set(INITIAL),
}));
