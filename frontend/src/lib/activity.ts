/**
 * The financial activity feed (roadmap item 23, migration 0029;
 * types/activity.ts): validating what the API answers, and the words, the
 * day groups and the deep links of the terminal-style ledger.
 *
 * - Every page is validated whole: each kind belongs to its category and
 *   flows its own way (a deposit comes in, a buy goes out), a trade carries
 *   its asset, quantity, price and order, a fixed-term movement its contract,
 *   a maturity its interest; the ledger order strictly descends; the totals
 *   add up, category by category. A malformed page is rejected, never half
 *   rendered.
 * - Exact amounts: MXN with its two decimals (the ledger's amounts are in
 *   cents), units with up to four, from the decimal strings, never floats.
 * - Neutral words only, as everywhere a client reads: a refund is "Withdrawal
 *   returned", never a cause; nothing about holds ever reaches this feed.
 * - Each movement leads where it is explained: its asset and its trade
 *   confirmation, its transfer in the tracker, or the Invest page of its
 *   contract.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { addUnits, formatAmount, formatMoney, formatRate, isZero, toUnits } from "./decimal.ts";
import { isOneOf, isPositive, isRecord, isText, formatShares, isNonNegative } from "./vault.ts";
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_DIRECTIONS,
  ACTIVITY_KINDS,
  ACTIVITY_ORDER_TYPES,
  type Activity,
  type ActivityCategory,
  type ActivityDirection,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityKind,
  type ActivityOrderType,
  type ActivityTotal,
  type ActivityTotals,
} from "../types/activity.ts";
import { formatGoldPrice, formatGrams } from "./gold.ts";
import { t } from "./i18n/index.ts";
import { LOCALE } from "./i18n/format.ts";

/** The activity ledger: opens from the Vault and from the Account page. */
export const ACTIVITY_PATH = "/dashboard/activity";
/** Movements per page (the backend allows up to 200). */
export const ACTIVITY_PAGE = 50;
/** Where a fixed-term contract lives. */
export const FIXED_TERM_PATH = "/dashboard/invest";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const KIND_CATEGORY: Readonly<Record<ActivityKind, ActivityCategory>> = {
  DEPOSIT: "DEPOSITS",
  TRANSFER_IN: "DEPOSITS",
  WITHDRAWAL: "WITHDRAWALS",
  PAYMENT: "WITHDRAWALS",
  WITHDRAWAL_RETURNED: "WITHDRAWALS",
  TRANSFER_OUT: "WITHDRAWALS",
  BUY: "TRADES",
  SELL: "TRADES",
  FIXED_TERM_INVESTMENT: "YIELD",
  FIXED_TERM_MATURITY: "YIELD",
  FX_TO_USD: "TRADES",
  FX_TO_MXN: "TRADES",
  GOLD_BUY: "TRADES",
  GOLD_SELL: "TRADES",
};

const KIND_DIRECTION: Readonly<Record<ActivityKind, ActivityDirection>> = {
  DEPOSIT: "in",
  TRANSFER_IN: "in",
  WITHDRAWAL: "out",
  PAYMENT: "out",
  WITHDRAWAL_RETURNED: "in",
  TRANSFER_OUT: "out",
  BUY: "out",
  SELL: "in",
  FIXED_TERM_INVESTMENT: "out",
  FIXED_TERM_MATURITY: "in",
  FX_TO_USD: "out",
  FX_TO_MXN: "in",
  GOLD_BUY: "out",
  GOLD_SELL: "in",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TICKER_RE = /^[A-Z0-9]{1,20}$/;
const BANK_RE = /^[0-9]{3}$/;
const LAST4_RE = /^[0-9]{4}$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const CURSOR_RE = /^[1-9][0-9]{0,18}$/;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is string {
  return isText(value, 40) && Number.isFinite(Date.parse(value));
}

export function parseActivityEntry(value: unknown): ActivityEntry | null {
  if (!isRecord(value)) return null;
  const { id, sequence, occurred_at, category, kind, direction, amount } = value;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1) return null;
  if (!isTimestamp(occurred_at)) return null;
  if (!isOneOf(ACTIVITY_CATEGORIES, category) || !isOneOf(ACTIVITY_KINDS, kind)) return null;
  if (!isOneOf(ACTIVITY_DIRECTIONS, direction) || !isPositive(amount)) return null;
  // The kind decides the category and the way the money flows.
  if (KIND_CATEGORY[kind] !== category || KIND_DIRECTION[kind] !== direction) return null;

  // An optional field: absent or null gives undefined; anything invalid
  // rejects the whole movement rather than dropping the field quietly.
  let malformed = false;
  const opt = <T>(raw: unknown, ok: (v: unknown) => v is T): T | undefined => {
    if (raw === undefined || raw === null) return undefined;
    if (ok(raw)) return raw;
    malformed = true;
    return undefined;
  };
  const uuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);
  const ticker = opt(value.ticker, (v): v is string => typeof v === "string" && TICKER_RE.test(v));
  const asset_name = opt(value.asset_name, (v): v is string => isText(v, 120));
  const quantity = opt(value.quantity, isPositive);
  const price = opt(value.price, isPositive);
  const order_type = opt(value.order_type, (v): v is ActivityOrderType => isOneOf(ACTIVITY_ORDER_TYPES, v));
  const order_id = opt(value.order_id, uuid);
  const counterparty = opt(value.counterparty, (v): v is string => isText(v, 120));
  const bank = opt(value.bank, (v): v is string => typeof v === "string" && BANK_RE.test(v));
  const bank_name = opt(value.bank_name, (v): v is string => isText(v, 60));
  const account_last4 = opt(value.account_last4, (v): v is string => typeof v === "string" && LAST4_RE.test(v));
  const transfer_id = opt(value.transfer_id, uuid);
  const contract_folio = opt(value.contract_folio, (v): v is number => isCount(v) && v > 0);
  const term_days = opt(value.term_days, (v): v is number => isCount(v) && v > 0 && v <= 3660);
  const annual_rate = opt(value.annual_rate, isNonNegative);
  const maturity_date = opt(value.maturity_date, (v): v is string => typeof v === "string" && DATE_RE.test(v));
  const principal = opt(value.principal, isPositive);
  const interest = opt(value.interest, isNonNegative);
  const isr_withheld = opt(value.isr_withheld, isNonNegative);
  const fx_currency = opt(value.fx_currency, (v): v is "USD" => v === "USD");
  const fx_amount = opt(value.fx_amount, isPositive);
  const fx_rate = opt(value.fx_rate, isPositive);
  const conversion_id = opt(value.conversion_id, uuid);
  const gold_mg = opt(value.gold_mg, isPositive);
  const gold_price_per_gram = opt(value.gold_price_per_gram, isPositive);
  if (malformed) return null;

  // Coherence: what each kind must bring, and what it may not.
  const trade = category === "TRADES";
  const order = kind === "BUY" || kind === "SELL";
  const tradeFields = [ticker, quantity, price, order_type, order_id];
  if (order ? tradeFields.some((f) => f === undefined) : tradeFields.some((f) => f !== undefined)) return null;
  // A conversion brings its dollars and its rate, or its gold and its price, and itself; nothing else does.
  const fx = kind === "FX_TO_USD" || kind === "FX_TO_MXN";
  const fxFields = [fx_currency, fx_amount, fx_rate];
  if (fx ? fxFields.some((f) => f === undefined) : fxFields.some((f) => f !== undefined)) return null;
  const gold = kind === "GOLD_BUY" || kind === "GOLD_SELL";
  const goldFields = [gold_mg, gold_price_per_gram];
  if (gold ? goldFields.some((f) => f === undefined) : goldFields.some((f) => f !== undefined)) return null;
  if ((fx || gold) !== (conversion_id !== undefined)) return null;
  const term = category === "YIELD";
  const termFields = [contract_folio, term_days, principal];
  if (term ? termFields.some((f) => f === undefined) : termFields.some((f) => f !== undefined)) return null;
  if ((kind === "FIXED_TERM_MATURITY") !== (interest !== undefined)) return null;
  // The ISR withheld belongs to a maturity, and comes out of its interest.
  if (isr_withheld !== undefined && (interest === undefined || toUnits(isr_withheld) > toUnits(interest))) return null;
  // A SPEI's details belong to deposits and withdrawals; a bank's name, to its code.
  const spei = [counterparty, bank, account_last4, transfer_id];
  if ((trade || term) && spei.some((f) => f !== undefined)) return null;
  if (bank_name !== undefined && bank === undefined) return null;
  if ((kind === "TRANSFER_IN" || kind === "TRANSFER_OUT") && spei.some((f) => f !== undefined)) return null;

  return {
    id,
    sequence,
    occurred_at,
    category,
    kind,
    direction,
    amount,
    ...(ticker === undefined ? {} : { ticker }),
    ...(asset_name === undefined ? {} : { asset_name }),
    ...(quantity === undefined ? {} : { quantity }),
    ...(price === undefined ? {} : { price }),
    ...(order_type === undefined ? {} : { order_type }),
    ...(order_id === undefined ? {} : { order_id }),
    ...(fx_currency === undefined ? {} : { fx_currency }),
    ...(fx_amount === undefined ? {} : { fx_amount }),
    ...(fx_rate === undefined ? {} : { fx_rate }),
    ...(conversion_id === undefined ? {} : { conversion_id }),
    ...(gold_mg === undefined ? {} : { gold_mg }),
    ...(gold_price_per_gram === undefined ? {} : { gold_price_per_gram }),
    ...(counterparty === undefined ? {} : { counterparty }),
    ...(bank === undefined ? {} : { bank }),
    ...(bank_name === undefined ? {} : { bank_name }),
    ...(account_last4 === undefined ? {} : { account_last4 }),
    ...(transfer_id === undefined ? {} : { transfer_id }),
    ...(contract_folio === undefined ? {} : { contract_folio }),
    ...(term_days === undefined ? {} : { term_days }),
    ...(annual_rate === undefined ? {} : { annual_rate }),
    ...(maturity_date === undefined ? {} : { maturity_date }),
    ...(principal === undefined ? {} : { principal }),
    ...(interest === undefined ? {} : { interest }),
    ...(isr_withheld === undefined ? {} : { isr_withheld }),
  };
}

function parseTotal(value: unknown): ActivityTotal | null {
  if (!isRecord(value)) return null;
  const { count, inflow, outflow } = value;
  if (!isCount(count) || !isNonNegative(inflow) || !isNonNegative(outflow)) return null;
  return { count, inflow, outflow };
}

export function parseActivityTotals(value: unknown): ActivityTotals | null {
  if (!isRecord(value)) return null;
  const all = parseTotal(value.all);
  const deposits = parseTotal(value.deposits);
  const withdrawals = parseTotal(value.withdrawals);
  const trades = parseTotal(value.trades);
  const yieldTotal = parseTotal(value.yield);
  if (!all || !deposits || !withdrawals || !trades || !yieldTotal) return null;
  // "All" is the four categories: a disagreement means a payload we do not understand.
  const parts = [deposits, withdrawals, trades, yieldTotal];
  if (parts.reduce((n, t) => n + t.count, 0) !== all.count) return null;
  if (toUnits(addUnits(...parts.map((t) => t.inflow))) !== toUnits(all.inflow)) return null;
  if (toUnits(addUnits(...parts.map((t) => t.outflow))) !== toUnits(all.outflow)) return null;
  return { all, deposits, withdrawals, trades, yield: yieldTotal };
}

export function parseActivity(value: unknown): Activity | null {
  if (!isRecord(value) || !Array.isArray(value.entries)) return null;
  const totals = parseActivityTotals(value.totals);
  if (totals === null || !isTimestamp(value.as_of)) return null;
  const cursor = value.next_cursor;
  if (!(cursor === null || (typeof cursor === "string" && CURSOR_RE.test(cursor)))) return null;
  const entries: ActivityEntry[] = [];
  for (const raw of value.entries) {
    const e = parseActivityEntry(raw);
    // Newest first, in the ledger's order: each sequence below the one before.
    if (e === null) return null;
    const previous = entries.at(-1);
    if (previous !== undefined && e.sequence >= previous.sequence) return null;
    entries.push(e);
  }
  // The cursor is the last movement of the page.
  const last = entries.at(-1);
  if (cursor !== null && (last === undefined || cursor !== String(last.sequence))) return null;
  return { entries, totals, next_cursor: cursor, as_of: value.as_of };
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export const FILTER_LABELS: Readonly<Record<ActivityFilter, string>> = {
  ALL: t("inbox.all_activity"),
  DEPOSITS: t("inbox.deposits"),
  WITHDRAWALS: t("inbox.withdrawals"),
  TRADES: t("inbox.trades"),
  YIELD: t("inbox.yield"),
};

/** How many movements a filter holds, for its pill. */
export function countFor(totals: ActivityTotals, filter: ActivityFilter): number {
  switch (filter) {
    case "ALL":
      return totals.all.count;
    case "DEPOSITS":
      return totals.deposits.count;
    case "WITHDRAWALS":
      return totals.withdrawals.count;
    case "TRADES":
      return totals.trades.count;
    case "YIELD":
      return totals.yield.count;
  }
}

/** The totals a filter shows: in, out and the net, as decimal strings. */
export function totalFor(totals: ActivityTotals, filter: ActivityFilter): ActivityTotal & { net: string } {
  const t: ActivityTotal =
    filter === "ALL"
      ? totals.all
      : filter === "DEPOSITS"
        ? totals.deposits
        : filter === "WITHDRAWALS"
          ? totals.withdrawals
          : filter === "TRADES"
            ? totals.trades
            : totals.yield;
  return { ...t, net: addUnits(t.inflow, `-${t.outflow}`) };
}

export const ORDER_TYPE_WORDS: Readonly<Record<ActivityOrderType, string>> = {
  market: t("inbox.market_order"),
  limit: t("inbox.limit_order"),
  stop: t("inbox.stop_order"),
  savings_plan: t("inbox.savings_plan"),
};

/** "BBVA México ···7899", "012 ···7899" or just one of them. */
function bankWords(e: ActivityEntry): string | undefined {
  const bank = e.bank_name ?? e.bank;
  if (bank === undefined) return e.account_last4 === undefined ? undefined : `···${e.account_last4}`;
  return e.account_last4 === undefined ? bank : `${bank} ···${e.account_last4}`;
}

/** The headline of a movement. */
export function entryTitle(e: ActivityEntry): string {
  switch (e.kind) {
    case "DEPOSIT":
      return t("inbox.deposit");
    case "TRANSFER_IN":
      return t("inbox.transfer_received");
    case "WITHDRAWAL":
      return t("inbox.withdrawal");
    case "PAYMENT":
      return t("inbox.payment");
    case "WITHDRAWAL_RETURNED":
      return t("inbox.withdrawal_returned");
    case "TRANSFER_OUT":
      return t("inbox.transfer_sent");
    case "BUY":
      return t("inbox.buy", { value: e.ticker ?? "" }).trim();
    case "SELL":
      return t("inbox.sell", { value: e.ticker ?? "" }).trim();
    case "FIXED_TERM_INVESTMENT":
      return t("inbox.fixed_term_number", { folio: e.contract_folio ?? "" });
    case "FIXED_TERM_MATURITY":
      return t("inbox.fixed_term_matured", { value: e.contract_folio ?? "" });
    case "FX_TO_USD":
      return t("inbox.converted_to_usd");
    case "FX_TO_MXN":
      return t("inbox.converted_from_usd");
    case "GOLD_BUY":
      return t("inbox.gold_bought");
    case "GOLD_SELL":
      return t("inbox.gold_sold");
  }
}

/** The line under the headline: who, what and at what price, in exact figures. */
export function entryDetail(e: ActivityEntry): string {
  switch (e.kind) {
    case "DEPOSIT":
    case "WITHDRAWAL_RETURNED": {
      const from = [e.counterparty, bankWords(e)].filter(Boolean).join(" · ");
      const prefix = e.kind === "DEPOSIT" ? t("inbox.from") : t("inbox.back_from_the_transfer_to");
      return from.length === 0 ? (e.kind === "DEPOSIT" ? t("inbox.by_spei") : "") : `${prefix} ${from}`;
    }
    case "WITHDRAWAL":
    case "PAYMENT": {
      const to = [e.counterparty, bankWords(e)].filter(Boolean).join(" · ");
      return to.length === 0 ? t("inbox.by_spei") : t("inbox.to", { to });
    }
    case "TRANSFER_IN":
      return t("inbox.from_another_synthetic_capital_account");
    case "TRANSFER_OUT":
      return t("inbox.to_another_synthetic_capital_account");
    case "BUY":
    case "SELL": {
      const units = e.quantity === undefined ? "" : formatShares(e.quantity, 4);
      const at = e.price === undefined ? "" : t("inbox.at", { price: formatMoney(e.price, 2) });
      const how = e.order_type === undefined ? "" : ` · ${ORDER_TYPE_WORDS[e.order_type]}`;
      return `${units} ${e.ticker ?? ""}${at}${how}`.trim();
    }
    case "FIXED_TERM_INVESTMENT": {
      const rate = e.annual_rate === undefined ? "" : t("inbox.at_2", { annual_rate: formatRate(e.annual_rate) });
      const until = e.maturity_date === undefined ? "" : t("inbox.matures", { maturity_date: e.maturity_date });
      return t("inbox.days", { value: e.term_days ?? "", rate, until });
    }
    case "FIXED_TERM_MATURITY": {
      const principal = e.principal === undefined ? "" : formatMoney(e.principal, 2);
      const interest = e.interest === undefined ? "" : t("inbox.interest", { interest: formatMoney(e.interest, 2) });
      const isr =
        e.isr_withheld === undefined || isZero(e.isr_withheld)
          ? ""
          : t("inbox.isr_withheld", { isr_withheld: formatMoney(e.isr_withheld, 2) });
      return `${principal}${interest}${isr}`;
    }
    case "FX_TO_USD":
    case "FX_TO_MXN": {
      const dollars = e.fx_amount === undefined ? "" : `${formatMoney(e.fx_amount, 2)} USD`;
      const verb = e.kind === "FX_TO_USD" ? t("inbox.bought") : t("inbox.sold");
      const at = e.fx_rate === undefined ? "" : t("inbox.at_mxn_per_usd", { fx_rate: formatAmount(e.fx_rate, 4) });
      return `${verb} ${dollars}${at}`;
    }
    case "GOLD_BUY":
    case "GOLD_SELL": {
      const grams = e.gold_mg === undefined ? "" : formatGrams(e.gold_mg);
      return e.gold_price_per_gram === undefined
        ? grams
        : t("inbox.gold_at_price", { grams, price: formatGoldPrice(e.gold_price_per_gram) });
    }
  }
}

/** "+$20,000.00" or "−$1,600.00": the sign says which way it went. */
export function signedAmount(e: Pick<ActivityEntry, "amount" | "direction">): string {
  return `${e.direction === "in" ? "+" : "−"}$${formatAmount(e.amount, 2)}`;
}

/** A net figure with its sign: "+$1,200.00", "−$300.00" or "$0.00". */
export function signedNet(net: string): string {
  const units = toUnits(net);
  if (units === 0n) return "$0.00";
  return units > 0n ? `+$${formatAmount(net, 2)}` : `−$${formatAmount(net.replace(/^-/, ""), 2)}`;
}

/** "14:05": the time of a movement in its day group. */
export function entryTime(iso: string): string {
  return new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    new Date(iso),
  );
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export interface EntryLink {
  href: string;
  label: string;
}

/**
 * Where a movement is explained: a trade's asset and its confirmation, a
 * SPEI's transfer in the tracker, a contract's Invest page. Transfers between
 * clients lead nowhere: the other side is not named. Nor does gold: its line
 * says it all.
 */
export function entryLinks(e: ActivityEntry): EntryLink[] {
  switch (e.category) {
    case "TRADES": {
      const links: EntryLink[] = [];
      if (e.order_id !== undefined) {
        links.push({ href: `/dashboard/documents?id=co_${encodeURIComponent(e.order_id)}`, label: t("inbox.confirmation") });
      }
      if (e.ticker !== undefined) {
        links.push({ href: `/dashboard/asset/${encodeURIComponent(e.ticker)}`, label: t("inbox.view", { ticker: e.ticker }) });
      }
      return links;
    }
    case "DEPOSITS":
    case "WITHDRAWALS":
      return e.transfer_id === undefined
        ? []
        : [{ href: `/dashboard/transfers?transfer=${encodeURIComponent(e.transfer_id)}`, label: t("inbox.view_transfer") }];
    case "YIELD":
      return [{ href: FIXED_TERM_PATH, label: t("inbox.view_fixed_term") }];
  }
}

// ---------------------------------------------------------------------------
// Day groups
// ---------------------------------------------------------------------------

export interface DayGroup {
  /** "Today", "Yesterday" or "November 30, 2026". */
  title: string;
  /** The calendar day, local time: "2026-11-30". */
  day: string;
  entries: ActivityEntry[];
  /** In minus out for the day, as a decimal string. */
  net: string;
}

function localDay(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Newest first, as the API answers, with a heading and the day's net per calendar day. */
export function groupByDay(entries: readonly ActivityEntry[], now = Date.now()): DayGroup[] {
  const today = localDay(new Date(now).toISOString());
  const yesterday = localDay(new Date(now - 86_400_000).toISOString());
  const groups: DayGroup[] = [];
  for (const e of entries) {
    const day = localDay(e.occurred_at);
    let group = groups.find((g) => g.day === day);
    if (group === undefined) {
      const title =
        day === today
          ? t("inbox.today")
          : day === yesterday
            ? t("inbox.yesterday")
            : new Intl.DateTimeFormat(LOCALE, { month: "long", day: "numeric", year: "numeric" }).format(
                new Date(e.occurred_at),
              );
      group = { title, day, entries: [], net: "0" };
      groups.push(group);
    }
    group.entries.push(e);
    group.net = addUnits(group.net, e.direction === "in" ? e.amount : `-${e.amount}`);
  }
  return groups;
}
