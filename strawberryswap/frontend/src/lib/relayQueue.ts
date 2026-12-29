import type { AutomatorIntentState } from "./automator";

/**
 * Private orders the relay (Automator) has accepted, remembered in this browser so that "relay: queued" survives a
 * reload. A record holds public data only: the intent commitment (a leaf on-chain), the relay's receipt (to poll its
 * status), the relay state, when it was queued and its deadline. Never a key or the intent's opening. Records are
 * scoped by chain and pool, and are dropped once the order is settled or refunded, once the relay no longer holds it,
 * and once its deadline has passed.
 */
export type OpenRelayState = "queued" | "inflight";

export interface QueuedOrder {
  commitment: string; // 0x-prefixed 32-byte lowercase hex
  receipt: string; // the relay's receipt: 32 lowercase hex digits
  state: OpenRelayState;
  queuedAt: number; // unix ms when the relay accepted the order
  deadline: number; // unix seconds; after it the order can only be refunded
}

/** At most this many records are kept, the oldest dropped first. A relay order lives for minutes, so this is a bound, not a limit. */
export const MAX_QUEUED = 64;

export const queueKey = (chainId: number, pool: string): string => `strawberryswap:relay-queue:v1:${chainId}:${pool.toLowerCase()}`;

export const nowSec = (): number => Math.floor(Date.now() / 1000);

export const isOpenRelayState = (s: AutomatorIntentState): s is OpenRelayState => s === "queued" || s === "inflight";

/**
 * Whether a status reply changes an order. An open one follows the relay, back to the queue too: that is where it goes when
 * its batch did not settle. A closed one stays closed, whatever a late reply says.
 */
export const moves = (from: AutomatorIntentState, to: AutomatorIntentState): boolean => isOpenRelayState(from) && to !== from;

export function isQueuedOrder(v: unknown): v is QueuedOrder {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.commitment === "string" &&
    /^0x[0-9a-f]{64}$/.test(o.commitment) &&
    typeof o.receipt === "string" &&
    /^[0-9a-f]{32}$/.test(o.receipt) &&
    (o.state === "queued" || o.state === "inflight") &&
    typeof o.queuedAt === "number" &&
    Number.isFinite(o.queuedAt) &&
    typeof o.deadline === "number" &&
    Number.isSafeInteger(o.deadline) &&
    o.deadline > 0
  );
}

/** The storage calls used: window.localStorage in the app, a stub in tests. */
export type QueueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** localStorage, or undefined where the browser refuses it (some privacy settings throw on mere access). */
export function browserStore(): QueueStore | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Reads the record, applies `edit` and writes the result back. Malformed entries and orders past their deadline are
 * dropped on the way, so every read also cleans up. Storage that is off or full reads as empty and keeps nothing.
 */
export function editQueue(store: QueueStore | undefined, key: string, now: number, edit: (list: QueuedOrder[]) => QueuedOrder[] = (l) => l): QueuedOrder[] {
  let raw: string | null = null;
  try {
    raw = store?.getItem(key) ?? null;
  } catch {
    /* storage off */
  }
  let list: QueuedOrder[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter(isQueuedOrder);
  } catch {
    /* malformed: start over */
  }
  const live = (l: QueuedOrder[]) => l.filter((o) => o.deadline > now);
  const next = live(edit(live(list))).slice(-MAX_QUEUED);
  const out = next.length > 0 ? JSON.stringify(next) : null;
  if (out !== raw) {
    try {
      if (out === null) store?.removeItem(key);
      else store?.setItem(key, out);
    } catch {
      /* private mode or quota: the record lives for this page only */
    }
  }
  return next;
}

/** Edit: record an order the relay just accepted (replacing any earlier record of it). */
export const upsertOrder =
  (o: QueuedOrder) =>
  (list: QueuedOrder[]): QueuedOrder[] => [...list.filter((x) => x.commitment !== o.commitment), o];

/** Edit: apply status replies (commitment → relay state). An open state is kept; settled, refunded or dropped ends the record. */
export const applyRelayStates =
  (states: ReadonlyMap<string, AutomatorIntentState>) =>
  (list: QueuedOrder[]): QueuedOrder[] =>
    list.flatMap((o) => {
      const s = states.get(o.commitment);
      if (!s || !moves(o.state, s)) return [o];
      return isOpenRelayState(s) ? [{ ...o, state: s }] : [];
    });

/** Edit: drop the orders the chain shows closed (commitment → the wallet's view of the intent). */
export const dropClosedOnChain =
  (onChain: ReadonlyMap<string, string>) =>
  (list: QueuedOrder[]): QueuedOrder[] =>
    list.filter((o) => {
      const s = onChain.get(o.commitment);
      return s !== "settled" && s !== "refunded";
    });

// ------------------------------------------------------------------------------------------ after settlement

/** When to rescan after the relay reports an order closed, and when to retry if its output note is still missing. */
export const SETTLE_RESYNC_MS = 2_500;
export const SETTLE_RETRY_MS = 6_000;

interface WalletLike {
  intents: readonly { commitment: bigint; state: string }[];
}

/**
 * The relay reports an order settled (or refunded) once the output note is in its own view of the tree, and this
 * browser's RPC can lag behind it. So the wallet rescans at +2.5 s, and at +6 s once more if any of these orders still
 * shows as open: the engine marks an order closed in the same step that adds its output note to the wallet, so an open
 * order means the note is not there yet. The retry first waits for the earlier scan, and the wallet's sync() itself never
 * runs two scans at once. A wallet that is not unlocked is skipped: unlocking rescans from the start anyway.
 * Returns a function that cancels whatever has not run yet; `done` is called when nothing is left to run.
 */
export function scheduleSettleSync(
  commitments: readonly bigint[],
  deps: { sync: () => Promise<WalletLike | undefined>; current: () => WalletLike | undefined; active: () => boolean; done?: () => void },
): () => void {
  let cancelled = false;
  let first: Promise<WalletLike | undefined> | undefined;
  const t1 = setTimeout(() => {
    if (!cancelled && deps.active()) first = deps.sync().catch(() => undefined);
  }, SETTLE_RESYNC_MS);
  const t2 = setTimeout(() => {
    void (async () => {
      try {
        const scanned = await first;
        if (cancelled || !deps.active()) return;
        // An order never reopens, so either snapshot showing it closed means its note is in the wallet.
        const closed = (c: bigint) =>
          [scanned, deps.current()].some((w) => {
            const i = w?.intents.find((x) => x.commitment === c);
            return i !== undefined && i.state !== "created";
          });
        if (!commitments.every(closed)) await deps.sync().catch(() => undefined);
      } finally {
        if (!cancelled) deps.done?.();
      }
    })();
  }, SETTLE_RETRY_MS);
  return () => {
    cancelled = true;
    clearTimeout(t1);
    clearTimeout(t2);
  };
}
