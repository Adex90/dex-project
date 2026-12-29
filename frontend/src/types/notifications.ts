/**
 * Wire types of the Notification Center (roadmap item 30, migration 0028;
 * backend/src/notificaciones.rs):
 *
 * - `GET /api/v1/wealth/notifications`: the client's notifications, newest
 *   first, by pages (`?limit=&cursor=`) and filterable by category
 *   (`?category=ALL|MARKET|TRANSFERS|SECURITY`), with how many are still
 *   unread (`Notifications`).
 * - `POST /api/v1/wealth/notifications/read`: marks one (`{"id": "..."}`) or
 *   all (`{}`) as read, and answers with the counts already updated
 *   (`MarkReadResult`).
 * - By the vault's WebSocket, `notifications.changed` brings the counts when
 *   one arrives or another tab marks them read (see types/vault.ts).
 *
 * Nothing here is stored twice: each notification is a projection of the fact
 * already recorded (a price target, a savings plan purchase, a SPEI, a
 * clarification, the security log), and nothing about compliance holds ever
 * reaches this API.
 *
 * Validated whole by lib/notifications.ts before anything renders them.
 */

import type { DecimalString } from "./vault";

/** The filters of the drawer and the full page; `ALL` is the default. */
export const NOTIFICATION_CATEGORIES = ["ALL", "MARKET", "TRANSFERS", "SECURITY"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/** The category a notification belongs to (never `ALL`, which is only a filter). */
export const NOTIFICATION_GROUPS = ["MARKET", "TRANSFERS", "SECURITY"] as const;
export type NotificationGroup = (typeof NOTIFICATION_GROUPS)[number];

/**
 * What happened. Market: a price target reached, a savings plan purchase made
 * or skipped. Transfers: a SPEI settled, returned, rejected or received, and
 * each step of a clarification. Security: a sign-in from a device the account
 * had not used, and the changes to the account itself.
 */
export const NOTIFICATION_KINDS = [
  "PRICE_TARGET_REACHED",
  "SAVINGS_PLAN_PURCHASE",
  "SAVINGS_PLAN_SKIPPED",
  "DEPOSIT_RECEIVED",
  "DEPOSIT_RETURNED",
  "TRANSFER_SETTLED",
  "TRANSFER_RETURNED",
  "TRANSFER_REJECTED",
  "CLARIFICATION_OPENED",
  "CLARIFICATION_IN_REVIEW",
  "CLARIFICATION_RESOLVED",
  "CLARIFICATION_REJECTED",
  "PAYMENT_NEEDS_APPROVAL",
  "COMPANY_PAYMENT_APPROVED",
  "COMPANY_PAYMENT_REJECTED",
  "COMPANY_PAYMENT_EXPIRED",
  "COMPANY_PAYMENT_FAILED",
  "NEW_DEVICE_SIGN_IN",
  "PASSWORD_CHANGED",
  "PASSWORD_RESET",
  "PASSWORD_RESET_REQUESTED",
  "TWO_STEP_ENABLED",
  "TWO_STEP_DISABLED",
  "PASSKEY_ADDED",
  "PASSKEY_REMOVED",
  "RECOVERY_CODES_CREATED",
  "RECOVERY_CODE_USED",
  "SIGN_IN_PAUSED",
  "SESSIONS_SIGNED_OUT",
  "IDLE_TIMEOUT_UPDATED",
  "BENEFICIARIES_UPDATED",
  "W8BEN_CERTIFIED",
  "INVESTOR_PROFILE_UPDATED",
  "BANK_ACCOUNT_LINK_REQUESTED",
  "BANK_ACCOUNT_LINKED",
  "BANK_ACCOUNT_REMOVED",
  "FACTOR_REMOVAL_REQUESTED",
  "FACTOR_REMOVAL_DECIDED",
  "FACTOR_REMOVAL_CANCELLED",
  "FACTORS_REMOVED",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/**
 * The shade of a notification, in the same words the rest of the API uses:
 * which way the price was going, how often the plan buys, or what the SPEI
 * was.
 */
export const NOTIFICATION_DETAILS = [
  "above",
  "below",
  "weekly",
  "biweekly",
  "monthly",
  "deposit",
  "withdrawal",
  "payment",
] as const;
export type NotificationDetail = (typeof NOTIFICATION_DETAILS)[number];

/** Why a scheduled purchase did not happen. `UNAVAILABLE` covers anything else, without saying what. */
export const SKIP_REASONS = [
  "INSUFFICIENT_CASH",
  "MARKET_CLOSED",
  "MARKET_UNAVAILABLE",
  "AMOUNT_TOO_SMALL",
  "VERIFICATION_PENDING",
  "UNAVAILABLE",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/**
 * One notification. Every field but the first five is optional: each kind
 * fills its own, and the backend leaves the rest out.
 */
export interface Notification {
  /** Opaque and stable: what `POST .../read` marks. */
  id: string;
  category: NotificationGroup;
  kind: NotificationKind;
  /** ISO 8601. */
  occurred_at: string;
  read: boolean;
  /** The asset (market). */
  ticker?: string;
  /** What a scheduled purchase bought. */
  quantity?: DecimalString;
  /** The price that reached the target, or the one a purchase paid. */
  price?: DecimalString;
  target_price?: DecimalString;
  /** MXN: charged, sent or received. */
  amount?: DecimalString;
  detail?: NotificationDetail;
  /** The other side of a SPEI, the company of a payment, or the device of a security event. */
  name?: string;
  /** The counterparty's bank: "012 · BBVA México", or just its code. */
  bank?: string;
  account_last4?: string;
  /** Where the security change came from. */
  ip?: string;
  /** A clarification's case number, or an event's detail (sessions signed out, codes left, minutes). */
  count?: number;
  reason?: SkipReason;
  /** What to open: the price target, the plan, the SPEI, the clarification or the payment request. */
  reference_id?: string;
}

/** How many are still unread, in total and by category. */
export interface UnreadCounts {
  total: number;
  market: number;
  transfers: number;
  security: number;
}

/** `GET /api/v1/wealth/notifications`. */
export interface Notifications {
  notifications: Notification[];
  unread: UnreadCounts;
  /** For the next page (`?cursor=`); null on the last one. */
  next_cursor: string | null;
}

/** `POST /api/v1/wealth/notifications/read`: one id, or every one the client could see. */
export interface MarkReadRequest {
  id?: string;
}

/** What that POST answers: how many it marked now, and what is left unread. */
export interface MarkReadResult {
  marked: number;
  unread: UnreadCounts;
}
