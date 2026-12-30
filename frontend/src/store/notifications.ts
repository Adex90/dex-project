"use client";

/**
 * The Notification Center (`GET /api/v1/wealth/notifications`, roadmap item
 * 30): what the bell's badge, the drawer and the full page read.
 *
 * - `load` replaces the list with the first page of a category and keeps the
 *   counts the API answers; `loadMore` appends the next page. A failed
 *   refresh keeps what is on screen.
 * - `markRead(id)` and `markAllRead()` are optimistic: the row stops being
 *   bold at once and the badge drops, and the counts the server answers take
 *   over. A failure puts them back and leaves a `notice`.
 * - `applyUnread` takes the counts the vault's WebSocket pushes
 *   (`notifications.changed`): the badge updates in every tab without asking
 *   again, and the list is marked `stale` so an open drawer reloads.
 *
 * Client-only; `reset()` on sign-out. The fetchers are injected, so
 * `node --test` runs it.
 */

import { create } from "zustand";

import { parseMarkReadResult, parseNotifications } from "../lib/notifications.ts";
import type { Notification, NotificationCategory, UnreadCounts } from "../types/notifications.ts";
import { t } from "../lib/i18n/index.ts";

export type NotificationsFetcher = (
  category: NotificationCategory,
  cursor: string | null,
  signal: AbortSignal,
) => Promise<unknown>;
/** `id` undefined marks every notification the client can see. */
export type ReadMarker = (id?: string) => Promise<unknown>;

export type NotificationsStatus = "idle" | "loading" | "ready" | "error";

export const NO_UNREAD: UnreadCounts = { total: 0, market: 0, transfers: 0, security: 0 };

export interface NotificationsFields {
  notifications: Notification[];
  unread: UnreadCounts;
  status: NotificationsStatus;
  error: Error | null;
  /** The category on screen: `load` and `loadMore` follow it. */
  category: NotificationCategory;
  /** For the next page; null when there is none. */
  cursor: string | null;
  loadingMore: boolean;
  /** Something changed elsewhere (the WebSocket): the list is behind. */
  stale: boolean;
  /** Ids being marked read, for the rows in flight. */
  marking: string[];
  /** The last marking that failed. */
  notice: { error: unknown } | null;
}

export interface NotificationsActions {
  load: (fetchPage: NotificationsFetcher, category?: NotificationCategory) => Promise<void>;
  loadMore: (fetchPage: NotificationsFetcher) => Promise<void>;
  /**
   * Only the counts, for the bell: the list on screen is left alone (a page
   * someone is reading does not collapse), and `stale` says whether it is
   * behind. A failure keeps the badge as it was.
   */
  refreshCounts: (fetchPage: NotificationsFetcher) => Promise<void>;
  markRead: (id: string, mark: ReadMarker) => Promise<void>;
  markAllRead: (mark: ReadMarker) => Promise<void>;
  /** The counts the vault's WebSocket pushed. */
  applyUnread: (unread: UnreadCounts) => void;
  dismissNotice: () => void;
  reset: () => void;
}

export type NotificationsState = NotificationsFields & NotificationsActions;

const INITIAL: NotificationsFields = {
  notifications: [],
  unread: NO_UNREAD,
  status: "idle",
  error: null,
  category: "ALL",
  cursor: null,
  loadingMore: false,
  stale: false,
  marking: [],
  notice: null,
};

let inflight: AbortController | null = null;
/** The first page being read right now, so two callers share one request. */
let pendiente: { category: NotificationCategory; promise: Promise<void> } | null = null;
let epoch = 0;

/** One fewer (or one more, with `step` +1) unread in a category, never below zero. */
function shift(counts: UnreadCounts, category: Notification["category"], step: -1 | 1): UnreadCounts {
  const next = { ...counts, total: Math.max(0, counts.total + step) };
  if (category === "MARKET") next.market = Math.max(0, next.market + step);
  if (category === "TRANSFERS") next.transfers = Math.max(0, next.transfers + step);
  if (category === "SECURITY") next.security = Math.max(0, next.security + step);
  return next;
}

/** Reads the first page of `wanted` and settles the store with it. */
async function leerPrimeraPagina(
  fetchPage: NotificationsFetcher,
  wanted: NotificationCategory,
  set: (partial: Partial<NotificationsFields>) => void,
  get: () => NotificationsState,
): Promise<void> {
  inflight?.abort();
  const controller = new AbortController();
  inflight = controller;
  const started = epoch;
  const cambia = wanted !== get().category;
  set({
    category: wanted,
    status: get().status === "ready" && !cambia ? "ready" : "loading",
    error: null,
    ...(cambia ? { notifications: [], cursor: null } : {}),
  });
  try {
    const body = await fetchPage(wanted, null, controller.signal);
    if (controller.signal.aborted || started !== epoch) return;
    const page = parseNotifications(body);
    if (!page) throw new Error(t("dashboard.load.notifications"));
    set({
      notifications: page.notifications,
      unread: page.unread,
      cursor: page.next_cursor,
      status: "ready",
      error: null,
      stale: false,
    });
  } catch (cause) {
    if (controller.signal.aborted || started !== epoch) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    set({ status: get().status === "ready" ? "ready" : "error", error });
  } finally {
    if (inflight === controller) inflight = null;
  }
}

export const useNotificationsStore = create<NotificationsState>()((set, get) => ({
  ...INITIAL,

  load: async (fetchPage, category) => {
    // The bell and an open list both ask on arrival: one request serves both,
    // instead of the second aborting the first.
    const pedida = category ?? get().category;
    if (pendiente !== null && pendiente.category === pedida) {
      await pendiente.promise;
      return;
    }
    const corrida = (async () => {
      await leerPrimeraPagina(fetchPage, pedida, set, get);
    })();
    pendiente = { category: pedida, promise: corrida };
    try {
      await corrida;
    } finally {
      if (pendiente?.promise === corrida) pendiente = null;
    }
  },

  loadMore: async (fetchPage) => {
    const { cursor, category, loadingMore } = get();
    if (cursor === null || loadingMore) return;
    const started = epoch;
    set({ loadingMore: true });
    const controller = new AbortController();
    try {
      const body = await fetchPage(category, cursor, controller.signal);
      if (started !== epoch) return;
      const page = parseNotifications(body);
      if (!page) throw new Error(t("dashboard.load.next_page"));
      set((state) => {
        // A page that arrives twice (a retry) never duplicates a row.
        const vistos = new Set(state.notifications.map((n) => n.id));
        const nuevas = page.notifications.filter((n) => !vistos.has(n.id));
        return {
          notifications: [...state.notifications, ...nuevas],
          unread: page.unread,
          cursor: page.next_cursor,
          loadingMore: false,
        };
      });
    } catch (cause) {
      if (started !== epoch) return;
      set({ loadingMore: false, error: cause instanceof Error ? cause : new Error(String(cause)) });
    }
  },

  refreshCounts: async (fetchPage) => {
    const started = epoch;
    try {
      const body = await fetchPage(get().category, null, new AbortController().signal);
      if (started !== epoch) return;
      const page = parseNotifications(body);
      if (!page) return;
      get().applyUnread(page.unread);
    } catch {
      // The badge keeps what it had; the next move or frame tries again.
    }
  },

  markRead: async (id, mark) => {
    const { notifications, marking } = get();
    const n = notifications.find((x) => x.id === id);
    // Already read on screen, or on its way: nothing to do. A notification
    // that is not on screen is still marked (the dashboard's price-target
    // notice marks its own, whatever page the bell happens to hold): there is
    // simply nothing to undo optimistically, and the server's counts decide.
    if (n?.read === true || marking.includes(id)) return;
    set((state) => ({
      notifications:
        n === undefined
          ? state.notifications
          : state.notifications.map((x) => (x.id === id ? { ...x, read: true } : x)),
      unread: n === undefined ? state.unread : shift(state.unread, n.category, -1),
      marking: [...state.marking, id],
      notice: null,
    }));
    try {
      const body = await mark(id);
      const result = parseMarkReadResult(body);
      set((state) => ({
        ...(result === null ? {} : { unread: result.unread }),
        marking: state.marking.filter((x) => x !== id),
      }));
    } catch (error) {
      // It is still unread: put the row and its count back, and say so.
      set((state) => ({
        notifications:
          n === undefined
            ? state.notifications
            : state.notifications.map((x) => (x.id === id ? { ...x, read: false } : x)),
        unread: n === undefined ? state.unread : shift(state.unread, n.category, 1),
        marking: state.marking.filter((x) => x !== id),
        notice: { error },
        stale: true,
      }));
    }
  },

  markAllRead: async (mark) => {
    const antes = get().notifications;
    if (antes.every((n) => n.read) && get().unread.total === 0) return;
    set((state) => ({
      notifications: state.notifications.map((n) => ({ ...n, read: true })),
      unread: NO_UNREAD,
      notice: null,
    }));
    try {
      const body = await mark();
      const result = parseMarkReadResult(body);
      // The server may have had more than this page: its counts win.
      if (result !== null) set({ unread: result.unread });
    } catch (error) {
      set({ notifications: antes, notice: { error }, stale: true });
    }
  },

  applyUnread: (unread) => {
    const { unread: actual } = get();
    if (
      actual.total === unread.total &&
      actual.market === unread.market &&
      actual.transfers === unread.transfers &&
      actual.security === unread.security
    ) {
      return;
    }
    // More than before: something arrived, so the list on screen is behind.
    set({ unread, stale: get().stale || unread.total > actual.total });
  },

  dismissNotice: () => set({ notice: null }),

  reset: () => {
    inflight?.abort();
    inflight = null;
    epoch += 1;
    set({ ...INITIAL });
  },
}));
