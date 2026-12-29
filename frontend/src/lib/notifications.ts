/**
 * The Notification Center (roadmap item 30, migration 0028;
 * types/notifications.ts): validating what the API answers, and the words,
 * the icons and the links the bell, the drawer and the page use.
 *
 * - Every payload is validated whole, coherence included (a market
 *   notification carries its asset, a skipped purchase its reason, the
 *   counts add up): a malformed one is rejected, never half rendered.
 * - Neutral words only, as everywhere a client reads: a purchase that could
 *   not happen "was not available at that time", a deposit the account could
 *   not receive "went back to the sender", a clarification is "in review".
 *   Never the singular "alert": the feature is "Price alerts" and a reached
 *   target says "Price target reached" (no tipping off).
 * - Each notification knows where it leads: the asset, the Orders page,
 *   Transfers or Security. Nothing else is linkable.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { TREASURY_PATH } from "./company.ts";
import { formatAmount } from "./decimal.ts";
import { INVESTOR_PROFILE_PATH } from "./investor-profile.ts";
import { isOneOf, isPositive, isRecord, isText } from "./vault.ts";
import type { DecimalString } from "../types/vault.ts";
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_DETAILS,
  NOTIFICATION_GROUPS,
  NOTIFICATION_KINDS,
  SKIP_REASONS,
  type MarkReadResult,
  type Notification,
  type NotificationCategory,
  type NotificationDetail,
  type NotificationGroup,
  type NotificationKind,
  type Notifications,
  type SkipReason,
  type UnreadCounts,
} from "../types/notifications.ts";

/** The full Notification Center, in the Account group of the navigation. */
export const NOTIFICATIONS_PATH = "/dashboard/notifications";
/** Notifications per page (the backend allows up to 100). */
export const NOTIFICATIONS_PAGE = 30;
/** What the bell's badge shows at most; beyond it, "9+". */
export const BADGE_MAX = 9;
/** How many the drawer shows before it points at the full page. */
export const DRAWER_SHOWN = 8;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const KIND_CATEGORY: Readonly<Record<NotificationKind, NotificationGroup>> = {
  PRICE_TARGET_REACHED: "MARKET",
  SAVINGS_PLAN_PURCHASE: "MARKET",
  SAVINGS_PLAN_SKIPPED: "MARKET",
  DEPOSIT_RECEIVED: "TRANSFERS",
  DEPOSIT_RETURNED: "TRANSFERS",
  TRANSFER_SETTLED: "TRANSFERS",
  TRANSFER_RETURNED: "TRANSFERS",
  TRANSFER_REJECTED: "TRANSFERS",
  CLARIFICATION_OPENED: "TRANSFERS",
  CLARIFICATION_IN_REVIEW: "TRANSFERS",
  CLARIFICATION_RESOLVED: "TRANSFERS",
  CLARIFICATION_REJECTED: "TRANSFERS",
  PAYMENT_NEEDS_APPROVAL: "TRANSFERS",
  COMPANY_PAYMENT_APPROVED: "TRANSFERS",
  COMPANY_PAYMENT_REJECTED: "TRANSFERS",
  COMPANY_PAYMENT_EXPIRED: "TRANSFERS",
  COMPANY_PAYMENT_FAILED: "TRANSFERS",
  NEW_DEVICE_SIGN_IN: "SECURITY",
  PASSWORD_CHANGED: "SECURITY",
  PASSWORD_RESET: "SECURITY",
  PASSWORD_RESET_REQUESTED: "SECURITY",
  TWO_STEP_ENABLED: "SECURITY",
  TWO_STEP_DISABLED: "SECURITY",
  PASSKEY_ADDED: "SECURITY",
  PASSKEY_REMOVED: "SECURITY",
  RECOVERY_CODES_CREATED: "SECURITY",
  RECOVERY_CODE_USED: "SECURITY",
  SIGN_IN_PAUSED: "SECURITY",
  SESSIONS_SIGNED_OUT: "SECURITY",
  IDLE_TIMEOUT_UPDATED: "SECURITY",
  BENEFICIARIES_UPDATED: "SECURITY",
  W8BEN_CERTIFIED: "SECURITY",
  INVESTOR_PROFILE_UPDATED: "SECURITY",
  BANK_ACCOUNT_LINK_REQUESTED: "SECURITY",
  BANK_ACCOUNT_LINKED: "SECURITY",
  BANK_ACCOUNT_REMOVED: "SECURITY",
  FACTOR_REMOVAL_REQUESTED: "SECURITY",
  FACTOR_REMOVAL_DECIDED: "SECURITY",
  FACTOR_REMOVAL_CANCELLED: "SECURITY",
  FACTORS_REMOVED: "SECURITY",
};

/** A company's payment (migration 0038): read, and decided, in Treasury. */
const COMPANY_PAYMENTS: ReadonlySet<NotificationKind> = new Set([
  "PAYMENT_NEEDS_APPROVAL",
  "COMPANY_PAYMENT_APPROVED",
  "COMPANY_PAYMENT_REJECTED",
  "COMPANY_PAYMENT_EXPIRED",
  "COMPANY_PAYMENT_FAILED",
]);

/** Where withdrawals can go (migration 0040): each names the account's last four digits. */
const BANK_ACCOUNTS: ReadonlySet<NotificationKind> = new Set([
  "BANK_ACCOUNT_LINK_REQUESTED",
  "BANK_ACCOUNT_LINKED",
  "BANK_ACCOUNT_REMOVED",
]);

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000;
}

function isTimestamp(value: unknown): value is string {
  return isText(value, 40) && Number.isFinite(Date.parse(value));
}

export function parseUnreadCounts(value: unknown): UnreadCounts | null {
  if (!isRecord(value)) return null;
  const { total, market, transfers, security } = value;
  if (!isCount(total) || !isCount(market) || !isCount(transfers) || !isCount(security)) return null;
  // The total is the three categories: a disagreement means a payload we do not understand.
  if (market + transfers + security !== total) return null;
  return { total, market, transfers, security };
}

export function parseNotification(value: unknown): Notification | null {
  if (!isRecord(value)) return null;
  const { id, category, kind, occurred_at, read } = value;
  if (!isText(id, 60) || id.length === 0) return null;
  if (!isOneOf(NOTIFICATION_GROUPS, category) || !isOneOf(NOTIFICATION_KINDS, kind)) return null;
  // The kind decides the category: the two must agree.
  if (KIND_CATEGORY[kind] !== category) return null;
  if (!isTimestamp(occurred_at) || typeof read !== "boolean") return null;

  // An optional field: absent or null gives undefined; anything invalid
  // rejects the whole notification rather than dropping the field quietly.
  let malformed = false;
  const opt = <T>(raw: unknown, ok: (v: unknown) => v is T): T | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (ok(raw)) return raw;
    malformed = true;
    return undefined;
  };
  const ticker = opt(value.ticker, (v): v is string => isText(v, 20) && /^[A-Z0-9]{1,20}$/.test(v));
  const quantity = opt(value.quantity, isPositive);
  const price = opt(value.price, isPositive);
  const target_price = opt(value.target_price, isPositive);
  const amount = opt(value.amount, isPositive);
  const detail = opt(value.detail, (v): v is NotificationDetail => isOneOf(NOTIFICATION_DETAILS, v));
  const name = opt(value.name, (v): v is string => isText(v, 120));
  const bank = opt(value.bank, (v): v is string => isText(v, 80));
  const account_last4 = opt(value.account_last4, (v): v is string => isText(v, 4) && /^[0-9]{4}$/.test(v));
  const ip = opt(value.ip, (v): v is string => isText(v, 45));
  const count = opt(value.count, isCount);
  const reason = opt(value.reason, (v): v is SkipReason => isOneOf(SKIP_REASONS, v));
  const reference_id = opt(value.reference_id, (v): v is string => isText(v, 60));
  if (malformed) return null;

  // Coherence: what each kind must bring, and what it may not.
  if (category === "MARKET" && ticker === undefined) return null;
  if (kind === "PRICE_TARGET_REACHED" && (price === undefined || target_price === undefined)) return null;
  if (kind === "SAVINGS_PLAN_PURCHASE" && (quantity === undefined || price === undefined)) return null;
  if ((kind === "SAVINGS_PLAN_SKIPPED") !== (reason !== undefined)) return null;
  if (COMPANY_PAYMENTS.has(kind) && (amount === undefined || name === undefined)) return null;
  if (BANK_ACCOUNTS.has(kind) && account_last4 === undefined) return null;
  if (kind === "FACTOR_REMOVAL_DECIDED" && count !== 0 && count !== 1) return null;

  return {
    id,
    category,
    kind,
    occurred_at,
    read,
    ...(ticker === undefined ? {} : { ticker }),
    ...(quantity === undefined ? {} : { quantity }),
    ...(price === undefined ? {} : { price }),
    ...(target_price === undefined ? {} : { target_price }),
    ...(amount === undefined ? {} : { amount }),
    ...(detail === undefined ? {} : { detail }),
    ...(name === undefined ? {} : { name }),
    ...(bank === undefined ? {} : { bank }),
    ...(account_last4 === undefined ? {} : { account_last4 }),
    ...(ip === undefined ? {} : { ip }),
    ...(count === undefined ? {} : { count }),
    ...(reason === undefined ? {} : { reason }),
    ...(reference_id === undefined ? {} : { reference_id }),
  };
}

export function parseNotifications(value: unknown): Notifications | null {
  if (!isRecord(value) || !Array.isArray(value.notifications)) return null;
  const unread = parseUnreadCounts(value.unread);
  if (unread === null) return null;
  const cursor = value.next_cursor;
  if (!(cursor === null || isText(cursor, 120))) return null;
  const notifications: Notification[] = [];
  const vistos = new Set<string>();
  for (const raw of value.notifications) {
    const n = parseNotification(raw);
    // An id twice would make "mark as read" ambiguous.
    if (n === null || vistos.has(n.id)) return null;
    vistos.add(n.id);
    notifications.push(n);
  }
  return { notifications, unread, next_cursor: cursor === null ? null : cursor };
}

export function parseMarkReadResult(value: unknown): MarkReadResult | null {
  if (!isRecord(value) || !isCount(value.marked)) return null;
  const unread = parseUnreadCounts(value.unread);
  return unread === null ? null : { marked: value.marked, unread };
}

/** The counts of a `notifications.changed` frame of the vault's WebSocket. */
export function parseUnreadFrame(raw: unknown): UnreadCounts | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(value) || value.type !== "notifications.changed") return null;
  return parseUnreadCounts(value.unread);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** The filter chips, in order. */
export const CATEGORY_LABELS: Readonly<Record<NotificationCategory, string>> = {
  ALL: "All",
  MARKET: "Market",
  TRANSFERS: "Transfers",
  SECURITY: "Security",
};

export const CATEGORIES: readonly NotificationCategory[] = NOTIFICATION_CATEGORIES;

/** How many are unread in a category, for the chips. */
export function unreadIn(counts: UnreadCounts, category: NotificationCategory): number {
  switch (category) {
    case "ALL":
      return counts.total;
    case "MARKET":
      return counts.market;
    case "TRANSFERS":
      return counts.transfers;
    case "SECURITY":
      return counts.security;
  }
}

/** The bell's badge: the number, or "9+" beyond what fits. */
export function badgeText(total: number): string {
  if (total <= 0) return "";
  return total > BADGE_MAX ? `${BADGE_MAX}+` : String(total);
}

/** What the bell tells a screen reader. */
export function bellLabel(total: number): string {
  if (total <= 0) return "Notifications";
  return total === 1 ? "Notifications: 1 unread" : `Notifications: ${total} unread`;
}

const SKIP_WORDS: Readonly<Record<SkipReason, string>> = {
  INSUFFICIENT_CASH: "there was not enough available cash",
  MARKET_CLOSED: "the market was closed",
  MARKET_UNAVAILABLE: "the market was not open",
  AMOUNT_TOO_SMALL: "the amount was below one unit at that price",
  VERIFICATION_PENDING: "your identity verification was pending",
  UNAVAILABLE: "the purchase was not available at that time",
};

const EVERY: Readonly<Record<string, string>> = { weekly: "Weekly", biweekly: "Every two weeks", monthly: "Monthly" };

function money(amount: DecimalString | undefined): string {
  return amount === undefined ? "" : `$${formatAmount(amount, 2)}`;
}

function quantityWords(n: Notification): string {
  if (n.quantity === undefined || n.ticker === undefined) return "";
  return `${formatAmount(n.quantity, 4)} ${n.ticker}`;
}

/** The counterparty of a SPEI, as a phrase: "to Ana Prueba · 012 · BBVA México ···7899". */
function counterparty(n: Notification, preposition: string): string {
  // The last four digits hang off the bank, not as another dotted part.
  const bank =
    n.bank === undefined ? undefined : n.account_last4 === undefined ? n.bank : `${n.bank} ···${n.account_last4}`;
  const parts = [n.name, bank ?? (n.account_last4 === undefined ? undefined : `···${n.account_last4}`)].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  return parts.length === 0 ? "" : ` ${preposition} ${parts.join(" · ")}`;
}

/** The headline of a notification: short, in plain words, never a word that could tip anyone off. */
export function notificationTitle(n: Notification): string {
  switch (n.kind) {
    case "PRICE_TARGET_REACHED":
      return `${n.ticker} reached your price target`;
    case "SAVINGS_PLAN_PURCHASE":
      return `Scheduled purchase of ${n.ticker}`;
    case "SAVINGS_PLAN_SKIPPED":
      return `Scheduled purchase of ${n.ticker} did not happen`;
    case "DEPOSIT_RECEIVED":
      return "Deposit received";
    case "DEPOSIT_RETURNED":
      return "A deposit went back to the sender";
    case "TRANSFER_SETTLED":
      return n.detail === "withdrawal" ? "Withdrawal completed" : "Transfer completed";
    case "TRANSFER_RETURNED":
      return n.detail === "withdrawal" ? "Withdrawal came back" : "Transfer came back";
    case "TRANSFER_REJECTED":
      return n.detail === "withdrawal" ? "Withdrawal did not go through" : "Transfer did not go through";
    case "CLARIFICATION_OPENED":
      return `Clarification #${n.count ?? 0} opened`;
    case "CLARIFICATION_IN_REVIEW":
      return `Clarification #${n.count ?? 0} is in review`;
    case "CLARIFICATION_RESOLVED":
      return `Clarification #${n.count ?? 0} resolved`;
    case "CLARIFICATION_REJECTED":
      return `Clarification #${n.count ?? 0} closed`;
    // A fact, not a task: it may already be decided when this is read.
    case "PAYMENT_NEEDS_APPROVAL":
      return "A payment was submitted for your approval";
    case "COMPANY_PAYMENT_APPROVED":
      return "Your payment was approved and sent";
    case "COMPANY_PAYMENT_REJECTED":
      return "Your payment was rejected";
    case "COMPANY_PAYMENT_EXPIRED":
      return "Your payment expired without approval";
    case "COMPANY_PAYMENT_FAILED":
      return "Your payment could not be made";
    case "NEW_DEVICE_SIGN_IN":
      return "New sign-in to your account";
    case "PASSWORD_CHANGED":
      return "Your password was changed";
    case "PASSWORD_RESET":
      return "Your password was reset";
    case "PASSWORD_RESET_REQUESTED":
      return "A password reset was requested";
    case "TWO_STEP_ENABLED":
      return "Two-step verification is on";
    case "TWO_STEP_DISABLED":
      return "Two-step verification is off";
    case "PASSKEY_ADDED":
      return "A passkey was added";
    case "PASSKEY_REMOVED":
      return "A passkey was removed";
    case "RECOVERY_CODES_CREATED":
      return "New recovery codes";
    case "RECOVERY_CODE_USED":
      return "A recovery code was used";
    case "SIGN_IN_PAUSED":
      return "Sign-in paused for 15 minutes";
    case "SESSIONS_SIGNED_OUT":
      return "Other sessions were signed out";
    case "IDLE_TIMEOUT_UPDATED":
      return "Idle sign-out updated";
    case "BENEFICIARIES_UPDATED":
      return "Beneficiaries updated";
    case "W8BEN_CERTIFIED":
      return "W-8BEN certified";
    case "INVESTOR_PROFILE_UPDATED":
      return "Investor profile updated";
    case "BANK_ACCOUNT_LINK_REQUESTED":
      return "A bank account is being linked";
    case "BANK_ACCOUNT_LINKED":
      return "A bank account was linked";
    case "BANK_ACCOUNT_REMOVED":
      return "A bank account was removed";
    case "FACTOR_REMOVAL_REQUESTED":
      return "Support was asked to remove your sign-in verification";
    case "FACTOR_REMOVAL_DECIDED":
      return n.count === 1
        ? "Your sign-in verification will be removed in 24 hours"
        : "Your sign-in verification stays as it is";
    case "FACTOR_REMOVAL_CANCELLED":
      return "The removal of your sign-in verification was cancelled";
    case "FACTORS_REMOVED":
      return "Your sign-in verification was removed";
  }
}

/** The line under the headline: the numbers and the where, or "" when the headline says it all. */
export function notificationDetail(n: Notification): string {
  switch (n.kind) {
    case "PRICE_TARGET_REACHED": {
      const way = n.detail === "below" ? "at or below" : "at or above";
      return `${money(n.price)} · ${way} your ${money(n.target_price)} target`;
    }
    case "SAVINGS_PLAN_PURCHASE": {
      const every = n.detail === undefined ? "" : ` · ${EVERY[n.detail] ?? ""}`;
      return `${quantityWords(n)} for ${money(n.amount)} at ${money(n.price)}${every}`;
    }
    case "SAVINGS_PLAN_SKIPPED":
      return `${money(n.amount)} · ${SKIP_WORDS[n.reason ?? "UNAVAILABLE"]}`;
    case "DEPOSIT_RECEIVED":
      return `${money(n.amount)}${counterparty(n, "from")}`;
    case "DEPOSIT_RETURNED":
      return `${money(n.amount)}${counterparty(n, "from")} · your account could not receive it`;
    case "TRANSFER_SETTLED":
      return `${money(n.amount)}${counterparty(n, "to")}`;
    case "TRANSFER_RETURNED":
    case "TRANSFER_REJECTED":
      return `${money(n.amount)}${counterparty(n, "to")} · the money is back in your vault`;
    case "CLARIFICATION_OPENED":
    case "CLARIFICATION_IN_REVIEW":
      return "We will let you know as soon as there is news.";
    case "CLARIFICATION_RESOLVED":
    case "CLARIFICATION_REJECTED":
      return "Open it to read the answer.";
    case "PAYMENT_NEEDS_APPROVAL":
    case "COMPANY_PAYMENT_APPROVED":
      return `${money(n.amount)} · ${n.name ?? ""}`;
    case "COMPANY_PAYMENT_REJECTED":
    case "COMPANY_PAYMENT_EXPIRED":
    case "COMPANY_PAYMENT_FAILED":
      return `${money(n.amount)} · ${n.name ?? ""} · nothing was paid`;
    case "NEW_DEVICE_SIGN_IN":
    case "PASSWORD_CHANGED":
    case "PASSWORD_RESET":
    case "PASSWORD_RESET_REQUESTED":
    case "TWO_STEP_ENABLED":
    case "TWO_STEP_DISABLED":
    case "PASSKEY_ADDED":
    case "PASSKEY_REMOVED":
    case "RECOVERY_CODE_USED":
    case "SIGN_IN_PAUSED": {
      const where = [n.name, n.ip].filter((p): p is string => typeof p === "string" && p.length > 0).join(" · ");
      if (n.kind === "RECOVERY_CODE_USED" && n.count !== undefined) {
        return [`${n.count} ${n.count === 1 ? "code" : "codes"} left`, where].filter(Boolean).join(" · ");
      }
      return where;
    }
    case "RECOVERY_CODES_CREATED":
      return n.count === undefined ? "" : `${n.count} codes · the previous ones no longer work`;
    case "SESSIONS_SIGNED_OUT":
      return n.count === undefined ? "" : `${n.count} ${n.count === 1 ? "session" : "sessions"}`;
    case "IDLE_TIMEOUT_UPDATED":
      return n.count === undefined ? "" : `After ${n.count} minutes without activity`;
    case "BANK_ACCOUNT_LINK_REQUESTED":
    case "BANK_ACCOUNT_LINKED":
    case "BANK_ACCOUNT_REMOVED":
      return [`Ending in ${n.account_last4 ?? ""}`, n.name, n.ip].filter(Boolean).join(" · ");
    case "FACTOR_REMOVAL_REQUESTED":
      return "Not you? Cancel it in Security.";
    case "FACTOR_REMOVAL_DECIDED":
      return n.count === 1 ? "Not you? Cancel it in Security before then." : "Nothing changed.";
    case "FACTOR_REMOVAL_CANCELLED":
      return "Nothing changed.";
    case "FACTORS_REMOVED":
      return "Set up a passkey or two-step verification again in Security.";
    case "BENEFICIARIES_UPDATED":
    case "W8BEN_CERTIFIED":
    case "INVESTOR_PROFILE_UPDATED":
      return n.count === undefined ? "" : `Version ${n.count}`;
  }
}

/**
 * Where the notification leads, and what the link says. Null when it leads
 * nowhere (a security change the Security page already lists is linked by
 * the group, not the row).
 */
export function notificationLink(n: Notification): { href: string; label: string } | null {
  switch (n.category) {
    case "MARKET":
      if (n.kind === "PRICE_TARGET_REACHED" && n.ticker !== undefined) {
        return { href: `/dashboard/asset/${encodeURIComponent(n.ticker)}`, label: `View ${n.ticker}` };
      }
      return { href: "/dashboard/orders", label: "View orders" };
    case "TRANSFERS":
      if (COMPANY_PAYMENTS.has(n.kind)) return { href: TREASURY_PATH, label: "Open Treasury" };
      return {
        href:
          n.reference_id === undefined
            ? "/dashboard/transfers"
            : `/dashboard/transfers?transfer=${encodeURIComponent(n.reference_id)}`,
        label: "View transfer",
      };
    case "SECURITY":
      if (n.kind === "INVESTOR_PROFILE_UPDATED") return { href: INVESTOR_PROFILE_PATH, label: "View profile" };
      return { href: "/dashboard/security", label: "Review security" };
  }
}

/** "Nov 30, 14:05" or "3 min ago" for what just happened: the drawer's timestamp. */
export function notificationWhen(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** The unread ones first? No: newest first, as the API answers. This only groups for the page's headings. */
export function groupByDay(notifications: readonly Notification[], now = Date.now()): [string, Notification[]][] {
  const hoy = new Date(now).toDateString();
  const ayer = new Date(now - 86_400_000).toDateString();
  const grupos = new Map<string, Notification[]>();
  for (const n of notifications) {
    const dia = new Date(n.occurred_at).toDateString();
    const titulo =
      dia === hoy
        ? "Today"
        : dia === ayer
          ? "Yesterday"
          : new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric" }).format(
              new Date(n.occurred_at),
            );
    const grupo = grupos.get(titulo);
    if (grupo === undefined) grupos.set(titulo, [n]);
    else grupo.push(n);
  }
  return [...grupos.entries()];
}

/**
 * The notification of a price target that was reached, so dismissing the
 * top-of-page notice marks it read too: the center and the notice are the
 * same thing seen twice.
 */
export function priceTargetNotificationId(alertId: string): string {
  return `pt-${alertId}`;
}
