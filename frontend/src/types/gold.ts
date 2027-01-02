import type { DecimalString } from "./vault.ts";

/*
 * Allocated gold (migration 0036): fine gold (999.9) in milligrams, to the
 * microgram, held in segregated bars by an irrevocable custody trust
 * (fideicomiso de administración y custodia), off the balance sheet. Prices
 * are pesos per gram of fine gold, at 4 decimals. Every amount is an exact
 * decimal string, as the API sends it.
 */

/** Where the price came from: the simulated feed until the oracle is connected. */
export const GOLD_SOURCES = ["simulated", "oracle"] as const;
export type GoldSource = (typeof GOLD_SOURCES)[number];

/** What the trade drawer offers: buying gold with pesos, or selling it for pesos. */
export const GOLD_DIRECTIONS = ["MXN_TO_GOLD", "GOLD_TO_MXN"] as const;
export type GoldDirection = (typeof GOLD_DIRECTIONS)[number];

/** `GET /api/v1/ifpe/oro/cotizacion`: a price held for the client, for a short while. */
export interface GoldQuote {
  quote_id: string;
  pair: "XAU/MXN";
  mid: DecimalString;
  /** What the client receives per gram they sell. */
  bid: DecimalString;
  /** What the client pays per gram they buy. */
  ask: DecimalString;
  /** Per side, in basis points (50 = 0.50%). */
  spread_bps: number;
  source: GoldSource;
  price_as_of: string;
  issued_at: string;
  expires_at: string;
  valid_for_seconds: number;
}

/** The reference price, not quoted. `tradable`: gold can be bought, sold and sent today. */
export interface GoldPrice {
  mid: DecimalString;
  bid: DecimalString;
  ask: DecimalString;
  spread_bps: number;
  source: GoldSource;
  price_as_of: string;
  tradable: boolean;
}

/** The custody fee in force (storage and insurance), accrued monthly on the gold held. */
export interface CustodyFee {
  /** Annual basis points on the gold in custody (40 = 0.40% a year). */
  annual_bps: number;
  /** "2026-01-01". */
  since: string;
}

/** `GET /api/v1/ifpe/oro/cuenta`: the client's gold, its value and the terms of its custody. */
export interface GoldAccount {
  /** null until the client first holds gold. */
  account_id: string | null;
  /** Fine gold, in milligrams to the microgram ("423.413"). */
  balance_mg: DecimalString;
  /** That gold at the mid price, rounded down to the cent; null without a price. */
  value_mxn: DecimalString | null;
  fineness: "999.9";
  price: GoldPrice | null;
  custody_fee: CustodyFee | null;
  /** This month's fee if the balance does not change; null without gold, absent from an older server. */
  month_fee?: { period: string; fee_mg: DecimalString } | null;
}

/** What a trade does at a quote, computed exactly before it is confirmed. */
export interface GoldTradePreview {
  direction: GoldDirection;
  /** Pesos paid (buying) or received (selling), to the cent. */
  mxn: DecimalString;
  /** Milligrams received (buying) or sold (selling), to the microgram. */
  mg: DecimalString;
  /** The price applied: the ask when buying, the bid when selling. */
  price: DecimalString;
  /** What the spread costs against the mid, in pesos (exact, 8 decimals). */
  spread_cost_mxn: DecimalString;
}

/** The gold leg of a trade or a payment, as the server executed it. */
export interface GoldLeg {
  quote_id: string;
  side: "buy" | "sell";
  price_per_gram: DecimalString;
  mid_per_gram: DecimalString;
  spread_bps: number;
  spread_cost_mxn: DecimalString;
  mxn: DecimalString;
  mg: DecimalString;
}

/** `POST /api/v1/ifpe/oro/convertir`. */
export interface GoldConvertRequest {
  quote_id: string;
  direction: GoldDirection;
  /** What the client gives: pesos (2 decimals) or milligrams (3 decimals). */
  amount: string;
  /** What the client saw they would receive: milligrams or pesos. */
  expected_credit: string;
  idempotency_key: string;
}

/** The receipt of a trade. */
export interface GoldReceipt {
  conversion_id: string;
  direction: GoldDirection;
  gold: GoldLeg;
  executed_at: string;
  balances: { mxn_available: DecimalString; gold_mg: DecimalString };
}

/**
 * The disposition (enajenación) a gold sale records in the client's tax lots:
 * the cost it releases at the weighted average and the nominal gain or loss.
 */
export interface GoldDisposition {
  gold_mg: DecimalString;
  /** What the sale yields at the bid, in pesos. */
  proceeds_mxn: DecimalString;
  /** The weighted-average cost it releases (exact to 10^-8). */
  cost_basis_mxn: DecimalString;
  /** proceeds − cost basis: negative is a loss. Nominal, before any inflation adjustment. */
  gain_mxn: DecimalString;
  /** The average cost of the gold before the sale, in pesos per gram. */
  average_cost_per_gram: DecimalString;
  method: "weighted_average";
}

/** `GET /api/v1/wealth/gold/pay-spei/preview`: what paying would do at this quote. */
export interface GoldPaymentPreview {
  quote_id: string;
  expires_at: string;
  /** The pesos the payment sends by SPEI. */
  amount: DecimalString;
  /** The sale: the gold sold, its price and its spread. */
  gold: GoldLeg;
  /** What the sale yields beyond the amount (at most a cent): it stays in the vault. */
  excess_mxn: DecimalString;
  balance_mg: DecimalString;
  balance_after_mg: DecimalString;
  disposition: GoldDisposition;
}

/** Where the payment goes: one of the client's linked accounts, or someone else. */
export type GoldPaymentDestination =
  | { kind: "linked"; linkedAccountId: string }
  | { kind: "beneficiary"; clabe: string; name: string; rfcCurp: string };

/** `POST /api/v1/wealth/gold/pay-spei` (asks to confirm it's you first). */
export interface GoldPaymentRequest {
  quote_id: string;
  amount: string;
  expected_gold_mg: string;
  linked_account_id?: string;
  beneficiary?: { clabe: string; name: string; rfc_curp?: string };
  concept?: string;
  idempotency_key: string;
}

/** The SPEI transfer a payment dispatched. */
export interface GoldPaymentTransfer {
  id: string;
  status: "processing" | "settled" | "returned";
  tracking_key: string;
  amount: DecimalString;
  beneficiary_name: string;
  beneficiary_clabe: string;
  bank: string;
  concept: string;
  linked_account_id: string | null;
  requested_at: string;
}

/** The receipt of a payment: the sale, the disposition it recorded, the transfer and what is left. */
export interface GoldPaymentReceipt {
  payment_id: string;
  amount: DecimalString;
  excess_mxn: DecimalString;
  gold: GoldLeg;
  disposition: GoldDisposition;
  transfer: GoldPaymentTransfer;
  executed_at: string;
  balances: { mxn_available: DecimalString; gold_mg: DecimalString };
}
