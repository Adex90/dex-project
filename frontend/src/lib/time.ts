/**
 * One clock for every screen: Mexico City.
 *
 * The API and the database speak ISO 8601 in UTC, and so do the `dateTime`
 * attributes. What a person reads is always Mexico City time, whatever zone
 * their browser is in: the ledgers' days, the statements' months and the
 * desk's deadlines are cut there, so the same movement must never read "Dec
 * 30" on one screen and "Dec 31" on another.
 *
 * - An instant goes through `formatMexicoCity`, or through a formatter made
 *   with `mexicoCityFormat` when a screen needs its own parts.
 * - A calendar date ("2026-11-24": a birth date, a maturity) has no time zone
 *   and is formatted in UTC by its own helper; it never passes through here.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { LOCALE } from "./i18n/format.ts";

export const MEXICO_CITY = "America/Mexico_City";

/** What marks a time as Mexico City's, beside it. */
export const MEXICO_CITY_LABEL = "CDMX";

/** A formatter of instants in Mexico City. `locale` only for the modules still in English. */
export function mexicoCityFormat(
  options: Omit<Intl.DateTimeFormatOptions, "timeZone">,
  locale: string = LOCALE,
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { ...options, timeZone: MEXICO_CITY });
}

const FORMATS = {
  datetime: mexicoCityFormat({
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }),
  /** With the seconds: ledgers, seals and signatures. */
  exact: mexicoCityFormat({
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }),
  /** Without the year, for what is recent. */
  short: mexicoCityFormat({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  date: mexicoCityFormat({ year: "numeric", month: "short", day: "2-digit" }),
  /** A day group's heading. */
  longDate: mexicoCityFormat({ year: "numeric", month: "long", day: "numeric" }),
  time: mexicoCityFormat({ hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }),
  clock: mexicoCityFormat({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
} as const;

export type MexicoCityStyle = keyof typeof FORMATS;

/** The styles that show a clock time, which says it is Mexico City's. */
const TIMED: ReadonlySet<MexicoCityStyle> = new Set(["datetime", "exact", "short", "time", "clock"]);

/**
 * An instant in Mexico City, on a 24-hour clock: "21 oct 2026, 09:04 CDMX"
 * (`datetime`), "21 oct 2026" (`date`), "09:04:31 CDMX" (`time`). A dash for
 * what is not a time. `label: false` where the sentence or column already says
 * whose time it is.
 */
export function formatMexicoCity(
  at: string | Date | number,
  style: MexicoCityStyle = "datetime",
  { label = true }: { label?: boolean } = {},
): string {
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) return "—";
  const text = FORMATS[style].format(date);
  // A no-break space: the label never wraps away from its time.
  return label && TIMED.has(style) ? `${text}\u00a0${MEXICO_CITY_LABEL}` : text;
}

/** The same instant in UTC, for the `title` of an audit view: "2026-10-21 15:04:31 UTC". */
export function utcTitle(at: string | Date | number): string {
  const date = at instanceof Date ? at : new Date(at);
  return Number.isNaN(date.getTime()) ? "—" : `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

const DAY_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: MEXICO_CITY,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The calendar day of an instant in Mexico City: "2026-11-30". */
export function mexicoCityDay(at: string | Date | number): string {
  const parts: Record<string, string> = {};
  for (const part of DAY_PARTS.formatToParts(at instanceof Date ? at : new Date(at))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The day before a calendar day: "2026-12-01" gives "2026-11-30". */
export function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}
