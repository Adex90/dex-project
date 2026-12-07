/**
 * The corporate events calendar (roadmap item 12): validating the API's
 * answer, the labels of each event type and the grouping by month and day
 * for app/dashboard/calendar/page.tsx.
 *
 * Dates are calendar days ("2026-12-03"), handled as strings: no time zone
 * can move an event to another day. Pure functions with relative `.ts`
 * imports, so `node --test` runs them.
 */

import {
  CALENDAR_SCOPES,
  EVENT_SOURCES,
  EVENT_TYPES,
  type CalendarScope,
  type CorporateCalendar,
  type CorporateEvent,
  type CorporateEventType,
} from "../types/calendar.ts";

export const CALENDAR_PATH = "/dashboard/calendar";

/** The calendar's address: the whole market, or the client's portfolio and watchlist. */
export function calendarPath(scope: CalendarScope = "ALL"): string {
  return scope === "ALL" ? CALENDAR_PATH : `${CALENDAR_PATH}?scope=${scope}`;
}

export const TYPE_LABELS: Readonly<Record<CorporateEventType, string>> = {
  DIVIDEND: "Dividend",
  QUARTERLY_REPORT: "Quarterly report",
  MATURITY: "Maturity",
  COUPON: "Coupon",
};

export const SCOPE_LABELS: Readonly<Record<CalendarScope, string>> = {
  ALL: "All market",
  MY_PORTFOLIO: "My portfolio & watchlist",
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_RE = /^-?\d{1,12}(\.\d{1,8})?$/;
const TICKER_RE = /^[A-Z][A-Z0-9]{0,11}$/;
const MAX_EVENTS = 500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

function isDay(v: unknown): v is string {
  return typeof v === "string" && DAY_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

function isText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max;
}

function decimalOrNull(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" && DECIMAL_RE.test(v) ? v : undefined;
}

function parseEvent(v: unknown): CorporateEvent | null {
  if (!isRecord(v)) return null;
  const yieldPct = decimalOrNull(v.estimated_yield_pct);
  const amount = decimalOrNull(v.estimated_amount_mxn);
  const market = v.source === "market";
  if (
    !isText(v.id, 80) ||
    !isDay(v.date) ||
    !isOneOf(EVENT_TYPES, v.type) ||
    !isOneOf(EVENT_SOURCES, v.source) ||
    !isText(v.title, 120) ||
    !isText(v.detail, 600) ||
    yieldPct === undefined ||
    amount === undefined ||
    typeof v.confirmed !== "boolean" ||
    typeof v.held !== "boolean" ||
    typeof v.watched !== "boolean" ||
    // A market event names its asset; a fixed term names its contract.
    (market
      ? !(
          typeof v.ticker === "string" &&
          TICKER_RE.test(v.ticker) &&
          isText(v.asset_name, 120) &&
          v.contract_folio === null
        )
      : !(
          v.ticker === null &&
          v.asset_name === null &&
          typeof v.contract_folio === "number" &&
          Number.isInteger(v.contract_folio)
        ))
  ) {
    return null;
  }
  return {
    id: v.id,
    date: v.date,
    type: v.type,
    ticker: market ? (v.ticker as string) : null,
    asset_name: market ? (v.asset_name as string) : null,
    title: v.title,
    detail: v.detail,
    estimated_yield_pct: yieldPct,
    estimated_amount_mxn: amount,
    confirmed: v.confirmed,
    source: v.source,
    held: v.held,
    watched: v.watched,
    contract_folio: market ? null : (v.contract_folio as number),
  };
}

/** The calendar, validated whole: null if any event is off, or out of order. */
export function parseCalendar(value: unknown): CorporateCalendar | null {
  if (!isRecord(value)) return null;
  const { scope, from, until, events, as_of } = value;
  if (
    !isOneOf(CALENDAR_SCOPES, scope) ||
    !isDay(from) ||
    !isDay(until) ||
    from > until ||
    !Array.isArray(events) ||
    events.length > MAX_EVENTS ||
    typeof as_of !== "string" ||
    Number.isNaN(Date.parse(as_of))
  ) {
    return null;
  }
  const parsed: CorporateEvent[] = [];
  for (const e of events) {
    const event = parseEvent(e);
    // Every event inside the window, in order of date.
    if (
      !event ||
      event.date < from ||
      event.date > until ||
      (parsed.length > 0 && event.date < parsed[parsed.length - 1]!.date)
    ) {
      return null;
    }
    parsed.push(event);
  }
  return { scope, from, until, events: parsed, as_of };
}

export interface CalendarDay {
  date: string;
  /** "Thu 3". */
  label: string;
  events: CorporateEvent[];
}

export interface CalendarMonth {
  /** "2026-12". */
  key: string;
  /** "December 2026". */
  title: string;
  days: CalendarDay[];
}

const MONTH = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

/** Events grouped by month and day, in the order they come (already chronological). */
export function groupByMonth(events: readonly CorporateEvent[]): CalendarMonth[] {
  const months: CalendarMonth[] = [];
  for (const event of events) {
    const key = event.date.slice(0, 7);
    let month = months[months.length - 1];
    if (!month || month.key !== key) {
      month = { key, title: MONTH.format(new Date(`${key}-01T00:00:00Z`)), days: [] };
      months.push(month);
    }
    let day = month.days[month.days.length - 1];
    if (!day || day.date !== event.date) {
      const at = new Date(`${event.date}T00:00:00Z`);
      day = { date: event.date, label: `${WEEKDAY.format(at)} ${at.getUTCDate()}`, events: [] };
      month.days.push(day);
    }
    day.events.push(event);
  }
  return months;
}

/** Whole days from `today` to the event: 0 today, 1 tomorrow. */
export function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** "Today", "Tomorrow", "In 5 days". */
export function whenLabel(date: string, today: string): string {
  const n = daysUntil(date, today);
  if (n <= 0) return "Today";
  if (n === 1) return "Tomorrow";
  return `In ${n} days`;
}

/** One asset's next events, at most `limit` (the calendar is already chronological). */
export function eventsFor(events: readonly CorporateEvent[], ticker: string, limit = 3): CorporateEvent[] {
  return events.filter((event) => event.ticker === ticker).slice(0, limit);
}

/** Counts by type, for the legend. */
export function countByType(events: readonly CorporateEvent[]): Record<CorporateEventType, number> {
  const counts: Record<CorporateEventType, number> = { DIVIDEND: 0, QUARTERLY_REPORT: 0, MATURITY: 0, COUPON: 0 };
  for (const e of events) counts[e.type] += 1;
  return counts;
}

/** A scope from the address's `?scope=`, ALL by default. */
export function scopeFromQuery(value: string | null): CalendarScope {
  return value === "MY_PORTFOLIO" ? "MY_PORTFOLIO" : "ALL";
}
