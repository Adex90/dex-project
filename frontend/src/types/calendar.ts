/**
 * The corporate events calendar (roadmap item 12, migration 0031): the data
 * contract of `GET /api/v1/market/corporate-events`. Nothing from the network
 * is trusted as typed: `src/lib/calendar.ts` validates it.
 */

import type { DecimalString } from "./vault";

export const CALENDAR_SCOPES = ["ALL", "MY_PORTFOLIO"] as const;
/** `ALL`: the whole market and your fixed terms; `MY_PORTFOLIO`: what you hold or watch, and your fixed terms. */
export type CalendarScope = (typeof CALENDAR_SCOPES)[number];

export const EVENT_TYPES = ["DIVIDEND", "QUARTERLY_REPORT", "MATURITY", "COUPON"] as const;
export type CorporateEventType = (typeof EVENT_TYPES)[number];

export const EVENT_SOURCES = ["market", "fixed_term"] as const;
/** `market`: the catalog; `fixed_term`: one of your own fixed-term investments. */
export type CorporateEventSource = (typeof EVENT_SOURCES)[number];

export interface CorporateEvent {
  /** The catalog's id, or `fixed-term-<folio>`. */
  id: string;
  /** "2026-12-03": a calendar day, no time. */
  date: string;
  type: CorporateEventType;
  ticker: string | null;
  asset_name: string | null;
  title: string;
  detail: string;
  /** Estimated annual yield, in percent ("7.2500"). */
  estimated_yield_pct: DecimalString | null;
  /** An estimated amount in MXN: per title, or what a fixed term returns. */
  estimated_amount_mxn: DecimalString | null;
  /** The issuer (or the contract) set the date; otherwise it is estimated. */
  confirmed: boolean;
  source: CorporateEventSource;
  held: boolean;
  watched: boolean;
  contract_folio: number | null;
}

export interface CorporateCalendar {
  scope: CalendarScope;
  from: string;
  until: string;
  events: CorporateEvent[];
  as_of: string;
}
