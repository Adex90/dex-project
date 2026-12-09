/**
 * Currency conversion MXN <-> USD (roadmap item 6, migration 0030): parsing
 * the quote and the receipt, and the exact arithmetic of a conversion.
 *
 * The arithmetic is the backend's (backend/src/divisas/calculo.rs) and the
 * database's (migration 0030), in BigInt integers, never floating point:
 *
 * - rates have 4 decimals: ask = ceil(mid x (1 + d)), bid = floor(mid x (1 - d)),
 *   d in basis points;
 * - the client gives what they sell (whole cents) and receives what they buy
 *   rounded down to the cent: pesos -> dollars, usd = floor(mxn / ask);
 *   dollars -> pesos, mxn = floor(usd x bid);
 * - the spread cost is what they pay against the mid, in pesos, exact.
 *
 * The drawer shows this preview before confirming and sends the credit it
 * showed: the backend converts only if its own figure is exactly the same.
 */

import { fromUnits, toUnits } from "./decimal.ts";
import {
  FX_CURRENCIES,
  FX_DIRECTIONS,
  FX_SOURCES,
  type FxAmount,
  type FxDirection,
  type FxPreview,
  type FxQuote,
  type FxReceipt,
} from "../types/fx.ts";

/** Units of 10^-8 per cent, and per 10^-4 of a rate. */
const PER_CENT = 1_000_000n;
const PER_RATE_STEP = 10_000n;
/** The largest a conversion sells: 999 999 999.99, like an order. */
const MAX_CENTS = 99_999_999_999n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DECIMAL_RE = /^\d{1,12}(\.\d{1,8})?$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

function isDate(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
}

function isDecimal(v: unknown): v is string {
  return typeof v === "string" && DECIMAL_RE.test(v);
}

/** A rate in steps of 10^-4 (positive), or null. */
function rateSteps(v: unknown): bigint | null {
  if (!isDecimal(v)) return null;
  const units = toUnits(v);
  if (units <= 0n || units % PER_RATE_STEP !== 0n) return null;
  return units / PER_RATE_STEP;
}

/** Whole cents (non-negative), or null. */
function cents(v: unknown): bigint | null {
  if (!isDecimal(v)) return null;
  const units = toUnits(v);
  return units % PER_CENT === 0n ? units / PER_CENT : null;
}

function isSpread(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 500;
}

/** A quote, validated whole; null if anything is off (including bid < mid < ask). */
export function parseFxQuote(value: unknown): FxQuote | null {
  if (!isRecord(value)) return null;
  const v = value;
  const mid = rateSteps(v.mid);
  const bid = rateSteps(v.bid);
  const ask = rateSteps(v.ask);
  if (
    typeof v.quote_id !== "string" ||
    !UUID_RE.test(v.quote_id) ||
    v.pair !== "USD/MXN" ||
    mid === null ||
    bid === null ||
    ask === null ||
    !(bid < mid && mid < ask) ||
    !isSpread(v.spread_bps) ||
    !isOneOf(FX_SOURCES, v.source) ||
    !isDate(v.rate_as_of) ||
    !isDate(v.issued_at) ||
    !isDate(v.expires_at) ||
    Date.parse(v.expires_at) <= Date.parse(v.issued_at) ||
    typeof v.valid_for_seconds !== "number" ||
    !Number.isInteger(v.valid_for_seconds) ||
    v.valid_for_seconds <= 0
  ) {
    return null;
  }
  return {
    quote_id: v.quote_id,
    pair: "USD/MXN",
    mid: v.mid as string,
    bid: v.bid as string,
    ask: v.ask as string,
    spread_bps: v.spread_bps,
    source: v.source,
    rate_as_of: v.rate_as_of,
    issued_at: v.issued_at,
    expires_at: v.expires_at,
    valid_for_seconds: v.valid_for_seconds,
  };
}

function parseAmount(v: unknown): FxAmount | null {
  if (!isRecord(v) || !isOneOf(FX_CURRENCIES, v.currency)) return null;
  const c = cents(v.amount);
  return c !== null && c > 0n ? { currency: v.currency, amount: v.amount as string } : null;
}

function parseLink(v: unknown): { sequence: number; hash: string } | null {
  if (!isRecord(v)) return null;
  const { sequence, hash } = v;
  return typeof sequence === "number" &&
    Number.isInteger(sequence) &&
    sequence > 0 &&
    typeof hash === "string" &&
    HEX64_RE.test(hash)
    ? { sequence, hash }
    : null;
}

/** A receipt, validated whole: the currencies follow the direction. */
export function parseFxReceipt(value: unknown): FxReceipt | null {
  if (!isRecord(value)) return null;
  const v = value;
  const debit = parseAmount(v.debit);
  const credit = parseAmount(v.credit);
  const mxn = isRecord(v.ledger) ? parseLink(v.ledger.mxn) : null;
  const usd = isRecord(v.ledger) ? parseLink(v.ledger.usd) : null;
  const balances = isRecord(v.balances) ? v.balances : null;
  if (
    typeof v.conversion_id !== "string" ||
    !UUID_RE.test(v.conversion_id) ||
    !isOneOf(FX_DIRECTIONS, v.direction) ||
    debit === null ||
    credit === null ||
    debit.currency !== (v.direction === "MXN_TO_USD" ? "MXN" : "USD") ||
    credit.currency === debit.currency ||
    rateSteps(v.rate) === null ||
    rateSteps(v.mid) === null ||
    !isSpread(v.spread_bps) ||
    !isDecimal(v.spread_cost_mxn) ||
    typeof v.quote_id !== "string" ||
    !UUID_RE.test(v.quote_id) ||
    !isDate(v.executed_at) ||
    mxn === null ||
    usd === null ||
    balances === null ||
    !isDecimal(balances.mxn_available) ||
    !isDecimal(balances.usd_available)
  ) {
    return null;
  }
  return {
    conversion_id: v.conversion_id,
    direction: v.direction,
    debit,
    credit,
    rate: v.rate as string,
    mid: v.mid as string,
    spread_bps: v.spread_bps,
    spread_cost_mxn: v.spread_cost_mxn,
    quote_id: v.quote_id,
    executed_at: v.executed_at,
    ledger: { mxn, usd },
    balances: { mxn_available: balances.mxn_available, usd_available: balances.usd_available },
  };
}

/** The currency a direction sells, and the one it buys. */
export function sells(direction: FxDirection): "MXN" | "USD" {
  return direction === "MXN_TO_USD" ? "MXN" : "USD";
}

export function buys(direction: FxDirection): "MXN" | "USD" {
  return direction === "MXN_TO_USD" ? "USD" : "MXN";
}

export type FxPreviewResult = { ok: true; preview: FxPreview } | { ok: false; error: string };

/**
 * What selling `amount` (pesos or dollars, as typed) at this quote gives,
 * exactly, or why it cannot be done. `available` is what the client has of
 * the currency they sell.
 */
export function previewConversion(
  direction: FxDirection,
  amount: string,
  quote: Pick<FxQuote, "mid" | "bid" | "ask">,
  available: string,
): FxPreviewResult {
  const typed = amount.trim();
  if (typed === "") return { ok: false, error: "Enter an amount." };
  if (!/^\d{1,12}(\.\d{0,2})?$/.test(typed)) return { ok: false, error: "Use digits and at most two decimals." };
  const sold = cents(typed.endsWith(".") ? typed.slice(0, -1) : typed);
  const mid = rateSteps(quote.mid);
  const bid = rateSteps(quote.bid);
  const ask = rateSteps(quote.ask);
  if (sold === null || mid === null || bid === null || ask === null) return { ok: false, error: "Enter an amount." };
  if (sold <= 0n) return { ok: false, error: "The amount must be greater than zero." };
  if (sold > MAX_CENTS) return { ok: false, error: "That is more than a conversion allows." };
  if (sold * PER_CENT > toUnits(available)) {
    return { ok: false, error: `That is more than your available ${sells(direction)}.` };
  }
  let mxn: bigint;
  let usd: bigint;
  let cost: bigint;
  let rate: bigint;
  if (direction === "MXN_TO_USD") {
    mxn = sold;
    usd = (sold * 10_000n) / ask;
    cost = sold * 10_000n - usd * mid;
    rate = ask;
  } else {
    usd = sold;
    mxn = (sold * bid) / 10_000n;
    cost = sold * mid - mxn * 10_000n;
    rate = bid;
  }
  const received = direction === "MXN_TO_USD" ? usd : mxn;
  if (received <= 0n) return { ok: false, error: `Too little to buy a cent of ${buys(direction)}.` };
  const asAmount = (c: bigint) => fromUnits(c * PER_CENT);
  const mxnAmount = { currency: "MXN" as const, amount: asAmount(mxn) };
  const usdAmount = { currency: "USD" as const, amount: asAmount(usd) };
  return {
    ok: true,
    preview: {
      direction,
      debit: direction === "MXN_TO_USD" ? mxnAmount : usdAmount,
      credit: direction === "MXN_TO_USD" ? usdAmount : mxnAmount,
      // 10^-4 steps to an 8-decimal string; the cost is in 10^-6 MXN.
      rate: fromUnits(rate * PER_RATE_STEP),
      spread_cost_mxn: fromUnits(cost * 100n),
    },
  };
}

/** "18.5054": a rate at its 4 decimals. */
export function formatFxRate(rate: string): string {
  const steps = rateSteps(rate);
  if (steps === null) return rate;
  const s = steps.toString().padStart(5, "0");
  return `${s.slice(0, -4)}.${s.slice(-4)}`;
}

/** "0.30%": a spread per side in basis points, as a percentage. */
export function formatSpread(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/** Whole seconds a quote has left at `now` (never negative). */
export function secondsLeft(quote: Pick<FxQuote, "expires_at">, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(quote.expires_at) - now) / 1000));
}

/** The amount as the request sends it: what was typed, without a trailing point. */
export function requestAmount(amount: string): string {
  const t = amount.trim();
  return t.endsWith(".") ? t.slice(0, -1) : t;
}

/** The credit as the request sends it: whole cents with 2 decimals ("54.03"). */
export function requestCredit(credit: FxAmount): string {
  const c = toUnits(credit.amount) / PER_CENT;
  const s = c.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}
