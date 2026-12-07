/**
 * Currency conversion MXN <-> USD (roadmap item 6, migration 0030): the data
 * contract of `GET /api/v1/wealth/fx/quote` and `POST /api/v1/wealth/fx/convert`.
 *
 * Rates are MXN per dollar with 4 decimals (the USD/MXN convention); amounts
 * are exact decimal strings with 8 decimals, always whole cents. Nothing from
 * the network is trusted as typed: `src/lib/fx.ts` validates it.
 */

import type { DecimalString } from "./vault";

export const FX_DIRECTIONS = ["MXN_TO_USD", "USD_TO_MXN"] as const;
/** `MXN_TO_USD`: the client buys dollars with pesos; `USD_TO_MXN`: sells them for pesos. */
export type FxDirection = (typeof FX_DIRECTIONS)[number];

export const FX_SOURCES = ["simulated", "oracle"] as const;
export type FxSource = (typeof FX_SOURCES)[number];

export const FX_CURRENCIES = ["MXN", "USD"] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];

/** The client's quote: the mid rate, what they get selling (bid) and pay buying (ask), and until when. */
export interface FxQuote {
  quote_id: string;
  pair: "USD/MXN";
  mid: DecimalString;
  /** MXN the client receives per dollar sold. */
  bid: DecimalString;
  /** MXN the client pays per dollar bought. */
  ask: DecimalString;
  /** Per side, in basis points: 30 is 0.30 % above and below the mid. */
  spread_bps: number;
  source: FxSource;
  rate_as_of: string;
  issued_at: string;
  expires_at: string;
  valid_for_seconds: number;
}

export interface FxConvertRequest {
  quote_id: string;
  direction: FxDirection;
  /** What the client sells, in its currency, with at most 2 decimals. */
  amount: string;
  /** What the client saw they would receive: the conversion runs only if it is exactly that. */
  expected_credit: string;
  idempotency_key: string;
}

export interface FxAmount {
  currency: FxCurrency;
  amount: DecimalString;
}

export interface FxLedgerLink {
  sequence: number;
  hash: string;
}

/** The instant receipt of a conversion. */
export interface FxReceipt {
  conversion_id: string;
  direction: FxDirection;
  debit: FxAmount;
  credit: FxAmount;
  /** The rate applied: the ask buying dollars, the bid selling them. */
  rate: DecimalString;
  mid: DecimalString;
  spread_bps: number;
  /** What the client paid against the mid, in MXN (exact, rounding included). */
  spread_cost_mxn: DecimalString;
  quote_id: string;
  executed_at: string;
  ledger: { mxn: FxLedgerLink; usd: FxLedgerLink };
  balances: { mxn_available: DecimalString; usd_available: DecimalString };
}

/** What a conversion would do, computed exactly from a quote before confirming. */
export interface FxPreview {
  direction: FxDirection;
  /** What leaves, in its currency (whole cents, 8-decimal string). */
  debit: FxAmount;
  /** What arrives, rounded down to the cent. */
  credit: FxAmount;
  rate: DecimalString;
  spread_cost_mxn: DecimalString;
}
