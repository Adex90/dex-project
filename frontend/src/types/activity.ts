/**
 * Wire types of the financial activity feed (roadmap item 23, migration
 * 0029; backend/src/patrimonio/actividad.rs):
 *
 * - `GET /api/v1/wealth/activity`: every money movement of the client's
 *   vault, newest first, a page at a time (`?limit=&cursor=`), filterable by
 *   category (`?category=ALL|DEPOSITS|WITHDRAWALS|TRADES|YIELD`), with the
 *   totals of all the activity by category, taken from the same snapshot as
 *   the page (`Activity`).
 *
 * The feed is the vault's ledger itself: each movement carries what gives it
 * meaning (the SPEI, the order or the fixed-term contract) and nothing about
 * holds, order commitments, free-text concepts or return causes.
 *
 * Validated whole by lib/activity.ts before anything renders it.
 */

import type { DecimalString } from "./vault";

/** The filter pills; `ALL` is the default. */
export const ACTIVITY_FILTERS = ["ALL", "DEPOSITS", "WITHDRAWALS", "TRADES", "YIELD"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];

/** The category of a movement (never `ALL`, which is only a filter). */
export const ACTIVITY_CATEGORIES = ["DEPOSITS", "WITHDRAWALS", "TRADES", "YIELD"] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

/**
 * What the movement was. Deposits: a SPEI received, a transfer from another
 * client. Withdrawals: a withdrawal to the client's own account, a payment to
 * someone else, the refund of one that came back, a transfer to another
 * client. Trades: buys and sells, of assets, dollars and gold. Yield: fixed-term investments and their
 * maturities.
 */
export const ACTIVITY_KINDS = [
  "DEPOSIT",
  "TRANSFER_IN",
  "WITHDRAWAL",
  "PAYMENT",
  "WITHDRAWAL_RETURNED",
  "TRANSFER_OUT",
  "BUY",
  "SELL",
  "FIXED_TERM_INVESTMENT",
  "FIXED_TERM_MATURITY",
  // Currency conversions (migration 0030), in Trades: the pesos that left or came in.
  "FX_TO_USD",
  "FX_TO_MXN",
  // Allocated gold (migration 0036), in Trades: the pesos that left or came in.
  "GOLD_BUY",
  "GOLD_SELL",
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const ACTIVITY_DIRECTIONS = ["in", "out"] as const;
export type ActivityDirection = (typeof ACTIVITY_DIRECTIONS)[number];

/** How an order was placed, in the words of the order history. */
export const ACTIVITY_ORDER_TYPES = ["market", "limit", "stop", "savings_plan"] as const;
export type ActivityOrderType = (typeof ACTIVITY_ORDER_TYPES)[number];

/** One movement. Every field after `amount` belongs to some kinds only. */
export interface ActivityEntry {
  /** The vault ledger's movement. */
  id: string;
  /** The ledger's order, and the cursor. */
  sequence: number;
  /** ISO 8601. */
  occurred_at: string;
  category: ActivityCategory;
  kind: ActivityKind;
  direction: ActivityDirection;
  /** MXN, exact. */
  amount: DecimalString;
  // Trades
  ticker?: string;
  asset_name?: string;
  quantity?: DecimalString;
  price?: DecimalString;
  order_type?: ActivityOrderType;
  /** Its trade confirmation is the document `co_<order_id>`. */
  order_id?: string;
  // SPEI
  counterparty?: string;
  /** The 3-digit code of the bank. */
  bank?: string;
  bank_name?: string;
  account_last4?: string;
  /** The SPEI in the transfers tracker. */
  transfer_id?: string;
  // Fixed term
  contract_folio?: number;
  term_days?: number;
  annual_rate?: DecimalString;
  /** YYYY-MM-DD. */
  maturity_date?: string;
  principal?: DecimalString;
  interest?: DecimalString;
  /**
   * A maturity: the ISR withheld from its interest when it was paid (LISR
   * art. 54, exact to 10^-8). The movement is principal + interest − this.
   * Absent on contracts paid before it was withheld.
   */
  isr_withheld?: DecimalString;
  // Currency conversion
  /** The other currency: "USD". */
  fx_currency?: "USD";
  /** The dollars bought or sold, exact. */
  fx_amount?: DecimalString;
  /** The rate applied, MXN per dollar (4 decimals). */
  fx_rate?: DecimalString;
  /** A conversion of dollars or of gold. */
  conversion_id?: string;
  // Allocated gold
  /** Milligrams of fine gold bought or sold, exact. */
  gold_mg?: DecimalString;
  /** The price applied, MXN per gram (4 decimals). */
  gold_price_per_gram?: DecimalString;
}

/** How many movements, and how much came in and went out, in MXN. */
export interface ActivityTotal {
  count: number;
  inflow: DecimalString;
  outflow: DecimalString;
}

export interface ActivityTotals {
  all: ActivityTotal;
  deposits: ActivityTotal;
  withdrawals: ActivityTotal;
  trades: ActivityTotal;
  yield: ActivityTotal;
}

export interface Activity {
  entries: ActivityEntry[];
  /** For the next page; null when there is none. */
  next_cursor: string | null;
  /** All the activity, by category, from the same snapshot as the page. */
  totals: ActivityTotals;
  /** The snapshot's instant. */
  as_of: string;
}
