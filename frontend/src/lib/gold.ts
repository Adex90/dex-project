/**
 * Allocated gold (migration 0036): parsing what the API sends, and the exact
 * arithmetic of buying, selling and paying with gold.
 *
 * The arithmetic is the backend's (backend/src/oro/calculo.rs) and the
 * database's, in BigInt integers, never floating point:
 *
 * - prices are pesos per gram at 4 decimals: ask = ceil(mid x (1 + d)) and
 *   bid = floor(mid x (1 - d)), d in basis points per side;
 * - gold is in milligrams to the microgram (3 decimals), pesos to the cent;
 *   what the client receives is rounded down: pesos -> gold,
 *   µg = floor(cents x 10^8 / ask); gold -> pesos, cents = floor(µg x bid / 10^8);
 * - paying M pesos with gold sells the least that reaches them:
 *   µg = ceil(M x 10^8 / bid), so the sale yields M or at most a cent more,
 *   which stays in the vault;
 * - the spread cost is what the client pays against the mid, in pesos.
 *
 * The drawers show these figures before confirming and send the one they
 * showed: the backend acts only if its own figure is exactly the same.
 */

import { divRoundHalfEven, formatAmount, formatMoney, fromUnits, toUnits } from "./decimal.ts";
import { isOneOf, isRecord } from "./vault.ts";
import {
  GOLD_DIRECTIONS,
  GOLD_SOURCES,
  type CustodyFee,
  type GoldAccount,
  type GoldConvertRequest,
  type GoldDirection,
  type GoldDisposition,
  type GoldLeg,
  type GoldPaymentDestination,
  type GoldPaymentPreview,
  type GoldPaymentReceipt,
  type GoldPaymentRequest,
  type GoldPaymentTransfer,
  type GoldPrice,
  type GoldQuote,
  type GoldReceipt,
  type GoldTradePreview,
} from "../types/gold.ts";
import { t } from "./i18n/index.ts";

/** The most one operation moves: 999 999 999.99 MXN, or 999 999 999.999 mg. */
const MAX_CENTS = 99_999_999_999n;
const MAX_UG = 999_999_999_999n;
/**
 * What a screen may say about the gold price (GET /ifpe/oro/cuenta):
 * - "live": on offer now; it can be shown and traded on.
 * - "last-known": the oracle's last price, too old or halted. It may be shown
 *   with its time, as what the gold was worth then; nothing trades on it.
 * - "none": no price to show. A simulated price that is not on offer is not a
 *   price (a new database holds one until the oracle writes the first).
 * - "loading": not read yet.
 */
export type GoldPriceState = "live" | "last-known" | "none" | "loading";

export function goldPriceState(price: GoldPrice | null): Exclude<GoldPriceState, "loading"> {
  if (price === null) return "none";
  if (price.tradable) return "live";
  return price.source === "oracle" ? "last-known" : "none";
}

/** The account as last read, with trading off: its terms could not be read again. */
export function withoutTrading(account: GoldAccount | null): GoldAccount | null {
  return account?.price ? { ...account, price: { ...account.price, tradable: false } } : account;
}

/** 10^-8 units per cent, per microgram of a milligram figure, and per 10^-4 of a price. */
const UNITS_PER_CENT = 1_000_000n;
const UNITS_PER_PRICE_STEP = 10_000n;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL_RE = /^(-)?(\d{1,15})(?:\.(\d{1,12}))?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLABE_RE = /^\d{18}$/;

/**
 * An exact decimal string as an integer at `scale` decimals: "423.413" at 3
 * is 423413n. Null when it is malformed, negative (unless `signed`), or has
 * significant digits beyond the scale ("1.2345" at 3; "1.2340" is fine).
 */
export function scaled(value: unknown, scale: number, signed = false): bigint | null {
  if (typeof value !== "string") return null;
  const match = DECIMAL_RE.exec(value);
  if (!match) return null;
  const [, minus, int = "0", frac = ""] = match;
  if (minus && !signed) return null;
  if (frac.length > scale && !/^0*$/.test(frac.slice(scale))) return null;
  const units = BigInt(int) * 10n ** BigInt(scale) + BigInt(frac.slice(0, scale).padEnd(scale, "0") || "0");
  return minus ? -units : units;
}

/** An integer at `scale` decimals back to its decimal string: (423413n, 3) is "423.413". */
export function unscaled(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${text}` : text;
}

function isDate(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
}

function isSpread(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 500;
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** A price in steps of 10^-4 MXN per gram (positive), or null. */
function priceSteps(v: unknown): bigint | null {
  const steps = scaled(v, 4);
  return steps !== null && steps > 0n ? steps : null;
}

/** The bid and ask of a mid (in 10^-4 steps) with its spread per side, as the backend derives them. */
export function sidesOf(mid: bigint, spreadBps: number): { bid: bigint; ask: bigint } {
  const d = BigInt(spreadBps);
  return { ask: (mid * (10_000n + d) + 9_999n) / 10_000n, bid: (mid * (10_000n - d)) / 10_000n };
}

/** Mid, bid and ask that are each other's: bid < mid < ask, both sides derived from the mid. */
function consistentPrices(v: Record<string, unknown>): { mid: bigint; bid: bigint; ask: bigint } | null {
  const mid = priceSteps(v.mid);
  const bid = priceSteps(v.bid);
  const ask = priceSteps(v.ask);
  if (mid === null || bid === null || ask === null || !isSpread(v.spread_bps)) return null;
  const sides = sidesOf(mid, v.spread_bps);
  return bid < mid && mid < ask && sides.bid === bid && sides.ask === ask ? { mid, bid, ask } : null;
}

/** A quote, validated whole; null if anything is off (including prices that do not follow from the mid). */
export function parseGoldQuote(value: unknown): GoldQuote | null {
  if (!isRecord(value)) return null;
  const v = value;
  if (
    !isUuid(v.quote_id) ||
    v.pair !== "XAU/MXN" ||
    consistentPrices(v) === null ||
    !isOneOf(GOLD_SOURCES, v.source) ||
    !isDate(v.price_as_of) ||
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
    pair: "XAU/MXN",
    mid: v.mid as string,
    bid: v.bid as string,
    ask: v.ask as string,
    spread_bps: v.spread_bps as number,
    source: v.source,
    price_as_of: v.price_as_of,
    issued_at: v.issued_at,
    expires_at: v.expires_at,
    valid_for_seconds: v.valid_for_seconds,
  };
}

function parseGoldPrice(v: unknown): GoldPrice | null | undefined {
  if (v === null) return null;
  if (!isRecord(v) || consistentPrices(v) === null) return undefined;
  if (!isOneOf(GOLD_SOURCES, v.source) || !isDate(v.price_as_of) || typeof v.tradable !== "boolean") return undefined;
  return {
    mid: v.mid as string,
    bid: v.bid as string,
    ask: v.ask as string,
    spread_bps: v.spread_bps as number,
    source: v.source,
    price_as_of: v.price_as_of,
    tradable: v.tradable,
  };
}

function parseCustodyFee(v: unknown): CustodyFee | null | undefined {
  if (v === null) return null;
  if (!isRecord(v)) return undefined;
  const { annual_bps, since } = v;
  const ok =
    typeof annual_bps === "number" &&
    Number.isInteger(annual_bps) &&
    annual_bps >= 0 &&
    annual_bps <= 10_000 &&
    typeof since === "string" &&
    DATE_RE.test(since);
  return ok ? { annual_bps, since } : undefined;
}

/** The gold account, validated whole; null if anything is off. */
export function parseGoldAccount(value: unknown): GoldAccount | null {
  if (!isRecord(value)) return null;
  const v = value;
  const price = parseGoldPrice(v.price);
  const fee = parseCustodyFee(v.custody_fee);
  const balance = scaled(v.balance_mg, 3);
  const valueCents = v.value_mxn === null ? 0n : scaled(v.value_mxn, 2);
  if (
    !(v.account_id === null || isUuid(v.account_id)) ||
    balance === null ||
    balance > MAX_UG ||
    valueCents === null ||
    v.fineness !== "999.9" ||
    price === undefined ||
    fee === undefined
  ) {
    return null;
  }
  return {
    account_id: v.account_id,
    balance_mg: v.balance_mg as string,
    value_mxn: v.value_mxn as string | null,
    fineness: "999.9",
    price,
    custody_fee: fee,
    ...parseMonthFee(v.month_fee),
  };
}

/** This month's estimated fee; left out when the server does not send it. */
function parseMonthFee(value: unknown): Pick<GoldAccount, "month_fee"> {
  if (value === null) return { month_fee: null };
  if (!isRecord(value) || typeof value.period !== "string" || !/^\d{4}-\d{2}$/.test(value.period) || scaled(value.fee_mg, 3) === null) return {};
  return { month_fee: { period: value.period, fee_mg: value.fee_mg as string } };
}

/** What `direction` gives (pesos or gold) and what it receives. */
export function goldSells(direction: GoldDirection): "MXN" | "gold" {
  return direction === "MXN_TO_GOLD" ? "MXN" : "gold";
}

export type GoldPreviewResult = { ok: true; preview: GoldTradePreview } | { ok: false; error: string };

/** A typed amount without its trailing point ("100." is "100"). */
export function typedAmount(amount: string): string {
  const t = amount.trim();
  return t.endsWith(".") ? t.slice(0, -1) : t;
}

/**
 * Whether the client has `given` of what they give: cents against the vault's
 * available pesos (10^-8 units), or micrograms against their gold.
 */
function covers(available: string, given: bigint, pesos: boolean): boolean {
  if (!pesos) {
    const has = scaled(available, 3);
    return has !== null && given <= has;
  }
  try {
    return toUnits(available) >= given * UNITS_PER_CENT;
  } catch {
    return false;
  }
}

/** The spread cost in 10^-10 MXN to an 8-decimal string (half to even). */
function costString(cost: bigint): string {
  return fromUnits(divRoundHalfEven(cost, 100n));
}

/**
 * What trading `amount` (pesos when buying, milligrams when selling, as
 * typed) at this quote gives, exactly, or why it cannot be done.
 * `available` is what the client has of what they give: pesos, or milligrams.
 */
export function previewGoldTrade(
  direction: GoldDirection,
  amount: string,
  quote: Pick<GoldQuote, "mid" | "bid" | "ask">,
  available: string,
): GoldPreviewResult {
  const typed = amount.trim();
  if (typed === "") return { ok: false, error: t("gold.enter_an_amount") };
  const buying = direction === "MXN_TO_GOLD";
  const pattern = buying ? /^\d{1,12}(\.\d{0,2})?$/ : /^\d{1,12}(\.\d{0,3})?$/;
  if (!pattern.test(typed)) {
    return {
      ok: false,
      error: buying ? t("gold.use_digits_and_at_most_two") : t("gold.use_digits_and_at_most_three"),
    };
  }
  const given = scaled(typedAmount(typed), buying ? 2 : 3);
  const mid = priceSteps(quote.mid);
  const bid = priceSteps(quote.bid);
  const ask = priceSteps(quote.ask);
  if (given === null || mid === null || bid === null || ask === null) return { ok: false, error: t("gold.enter_an_amount") };
  if (given <= 0n) return { ok: false, error: t("gold.the_amount_must_be_greater_than") };
  if (given > (buying ? MAX_CENTS : MAX_UG)) return { ok: false, error: t("gold.that_is_more_than_one_trade") };
  if (!covers(available, given, buying)) {
    return { ok: false, error: buying ? t("gold.that_is_more_than_your_available") : t("gold.that_is_more_than_your_gold") };
  }
  if (buying) {
    const ug = (given * 100_000_000n) / ask;
    if (ug <= 0n) return { ok: false, error: t("gold.too_little_to_buy_a_microgram") };
    return {
      ok: true,
      preview: {
        direction,
        mxn: unscaled(given, 2),
        mg: unscaled(ug, 3),
        price: unscaled(ask, 4),
        spread_cost_mxn: costString(given * 100_000_000n - ug * mid),
      },
    };
  }
  const cents = (given * bid) / 100_000_000n;
  if (cents <= 0n) return { ok: false, error: t("gold.too_little_gold_to_sell_for") };
  return {
    ok: true,
    preview: {
      direction,
      mxn: unscaled(cents, 2),
      mg: unscaled(given, 3),
      price: unscaled(bid, 4),
      spread_cost_mxn: costString(given * mid - cents * 100_000_000n),
    },
  };
}

/**
 * What selling all of `mg` at the bid would pay now, to the cent and rounded
 * down as the trade rounds it. Null if either figure cannot be read.
 */
export function sellValue(mg: string, bid: string): string | null {
  const ug = scaled(mg, 3);
  const steps = priceSteps(bid);
  return ug === null || steps === null ? null : unscaled((ug * steps) / 100_000_000n, 2);
}

/** The trade as the request sends it: what was typed, and the credit that was shown. */
export function goldConvertRequest(
  preview: GoldTradePreview,
  amount: string,
  quoteId: string,
  idempotencyKey: string,
): GoldConvertRequest {
  return {
    quote_id: quoteId,
    direction: preview.direction,
    amount: typedAmount(amount),
    expected_credit: preview.direction === "MXN_TO_GOLD" ? preview.mg : preview.mxn,
    idempotency_key: idempotencyKey,
  };
}

/**
 * The least gold that pays `amount` pesos at the bid: what the server's
 * preview must say it sells. `excess` is what the sale yields beyond the
 * amount (0 or a cent, which stays in the vault). Null for an amount that
 * is not whole cents within range.
 */
export function goldForPayment(amount: string, bid: string): { mg: string; proceeds: string; excess: string } | null {
  const cents = scaled(typedAmount(amount), 2);
  const price = priceSteps(bid);
  if (cents === null || price === null || cents <= 0n || cents > MAX_CENTS) return null;
  const ug = (cents * 100_000_000n + price - 1n) / price;
  const proceeds = (ug * price) / 100_000_000n;
  return { mg: unscaled(ug, 3), proceeds: unscaled(proceeds, 2), excess: unscaled(proceeds - cents, 2) };
}

function parseLeg(v: unknown, side: "buy" | "sell"): GoldLeg | null {
  if (!isRecord(v)) return null;
  const ok =
    isUuid(v.quote_id) &&
    v.side === side &&
    priceSteps(v.price_per_gram) !== null &&
    priceSteps(v.mid_per_gram) !== null &&
    isSpread(v.spread_bps) &&
    scaled(v.spread_cost_mxn, 10) !== null &&
    (scaled(v.mxn, 2) ?? 0n) > 0n &&
    (scaled(v.mg, 3) ?? 0n) > 0n;
  if (!ok) return null;
  return {
    quote_id: v.quote_id as string,
    side,
    price_per_gram: v.price_per_gram as string,
    mid_per_gram: v.mid_per_gram as string,
    spread_bps: v.spread_bps as number,
    spread_cost_mxn: v.spread_cost_mxn as string,
    mxn: v.mxn as string,
    mg: v.mg as string,
  };
}

function parseBalances(v: unknown): { mxn_available: string; gold_mg: string } | null {
  if (!isRecord(v) || scaled(v.mxn_available, 8) === null || scaled(v.gold_mg, 3) === null) return null;
  return { mxn_available: v.mxn_available as string, gold_mg: v.gold_mg as string };
}

/** The receipt of a trade, validated whole: the leg's side follows the direction. */
export function parseGoldReceipt(value: unknown): GoldReceipt | null {
  if (!isRecord(value) || !isOneOf(GOLD_DIRECTIONS, value.direction)) return null;
  const v = value;
  const direction = value.direction;
  const gold = parseLeg(v.gold, direction === "MXN_TO_GOLD" ? "buy" : "sell");
  const balances = parseBalances(v.balances);
  if (!isUuid(v.conversion_id) || gold === null || !isDate(v.executed_at) || balances === null) return null;
  return { conversion_id: v.conversion_id, direction, gold, executed_at: v.executed_at, balances };
}

function parseDisposition(v: unknown): GoldDisposition | null {
  if (!isRecord(v)) return null;
  const ok =
    (scaled(v.gold_mg, 3) ?? 0n) > 0n &&
    scaled(v.proceeds_mxn, 2) !== null &&
    scaled(v.cost_basis_mxn, 8) !== null &&
    scaled(v.gain_mxn, 8, true) !== null &&
    scaled(v.average_cost_per_gram, 8) !== null &&
    v.method === "weighted_average";
  if (!ok) return null;
  return {
    gold_mg: v.gold_mg as string,
    proceeds_mxn: v.proceeds_mxn as string,
    cost_basis_mxn: v.cost_basis_mxn as string,
    gain_mxn: v.gain_mxn as string,
    average_cost_per_gram: v.average_cost_per_gram as string,
    method: "weighted_average",
  };
}

/** The server's preview of a payment with gold, validated whole. */
export function parseGoldPaymentPreview(value: unknown): GoldPaymentPreview | null {
  if (!isRecord(value)) return null;
  const v = value;
  const gold = parseLeg(v.gold, "sell");
  const disposition = parseDisposition(v.disposition);
  if (
    !isUuid(v.quote_id) ||
    !isDate(v.expires_at) ||
    (scaled(v.amount, 2) ?? 0n) <= 0n ||
    gold === null ||
    scaled(v.excess_mxn, 2) === null ||
    scaled(v.balance_mg, 3) === null ||
    scaled(v.balance_after_mg, 3) === null ||
    disposition === null
  ) {
    return null;
  }
  return {
    quote_id: v.quote_id,
    expires_at: v.expires_at,
    amount: v.amount as string,
    gold,
    excess_mxn: v.excess_mxn as string,
    balance_mg: v.balance_mg as string,
    balance_after_mg: v.balance_after_mg as string,
    disposition,
  };
}

function parseTransfer(v: unknown): GoldPaymentTransfer | null {
  if (!isRecord(v)) return null;
  const ok =
    isUuid(v.id) &&
    isOneOf(["processing", "settled", "returned"] as const, v.status) &&
    typeof v.tracking_key === "string" &&
    v.tracking_key.length > 0 &&
    v.tracking_key.length <= 64 &&
    (scaled(v.amount, 2) ?? 0n) > 0n &&
    typeof v.beneficiary_name === "string" &&
    typeof v.beneficiary_clabe === "string" &&
    typeof v.bank === "string" &&
    typeof v.concept === "string" &&
    (v.linked_account_id === null || isUuid(v.linked_account_id)) &&
    isDate(v.requested_at);
  if (!ok) return null;
  return {
    id: v.id as string,
    status: v.status as GoldPaymentTransfer["status"],
    tracking_key: v.tracking_key as string,
    amount: v.amount as string,
    beneficiary_name: v.beneficiary_name as string,
    beneficiary_clabe: v.beneficiary_clabe as string,
    bank: v.bank as string,
    concept: v.concept as string,
    linked_account_id: v.linked_account_id as string | null,
    requested_at: v.requested_at as string,
  };
}

/** The receipt of a payment with gold, validated whole. */
export function parseGoldPaymentReceipt(value: unknown): GoldPaymentReceipt | null {
  if (!isRecord(value)) return null;
  const v = value;
  const gold = parseLeg(v.gold, "sell");
  const disposition = parseDisposition(v.disposition);
  const transfer = parseTransfer(v.transfer);
  const balances = parseBalances(v.balances);
  if (
    !isUuid(v.payment_id) ||
    (scaled(v.amount, 2) ?? 0n) <= 0n ||
    scaled(v.excess_mxn, 2) === null ||
    gold === null ||
    disposition === null ||
    transfer === null ||
    !isDate(v.executed_at) ||
    balances === null
  ) {
    return null;
  }
  return {
    payment_id: v.payment_id,
    amount: v.amount as string,
    excess_mxn: v.excess_mxn as string,
    gold,
    disposition,
    transfer,
    executed_at: v.executed_at,
    balances,
  };
}

/** Whether the server's preview sells exactly what this side computes for the amount at its bid. */
export function previewMatches(preview: GoldPaymentPreview, amount: string): boolean {
  const mine = goldForPayment(amount, preview.gold.price_per_gram);
  return (
    mine !== null &&
    scaled(mine.mg, 3) === scaled(preview.gold.mg, 3) &&
    scaled(mine.proceeds, 2) === scaled(preview.gold.mxn, 2) &&
    scaled(mine.excess, 2) === scaled(preview.excess_mxn, 2)
  );
}

/** What SPEI carries in a name or a concept: letters (accents become plain), digits, space and . , / - */
const SPEI_TEXT_RE = /^[A-Za-z0-9ÁÀÄÂÉÈËÊÍÌÏÎÓÒÖÔÚÙÜÛáàäâéèëêíìïîóòöôúùüûÑñ .,/-]*$/;

/** Why SPEI would not carry `text` (at most `max` characters), or null. */
export function speiTextProblem(text: string, max: number): string | null {
  const clean = text.trim().replace(/\s+/g, " ");
  if ([...clean].length > max) return t("gold.at_most_characters", { max });
  return SPEI_TEXT_RE.test(clean) ? null : t("gold.use_letters_digits_spaces_and_only");
}

export type DestinationProblem = { field: "clabe" | "name" | "rfcCurp"; message: string } | null;

/** A third party's details as the backend accepts them (it checks the CLABE's digit and the holder too). */
export function destinationProblem(d: GoldPaymentDestination): DestinationProblem {
  if (d.kind === "linked") return null;
  if (!CLABE_RE.test(d.clabe.trim())) return { field: "clabe", message: t("gold.a_clabe_is_18_digits") };
  const name = d.name.trim().replace(/\s+/g, " ");
  if (name.length < 2) return { field: "name", message: t("gold.enter_the_account_holder_s_name") };
  const nameProblem = speiTextProblem(name, 40);
  if (nameProblem) return { field: "name", message: nameProblem };
  const id = d.rfcCurp.trim().toUpperCase();
  if (id !== "" && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$|^[A-Z]{4}\d{6}[HMX][A-Z]{5}[A-Z0-9]\d$/.test(id)) {
    return { field: "rfcCurp", message: t("gold.check_the_rfc_or_curp_or") };
  }
  return null;
}

/** The payment as the request sends it. */
export function goldPaymentRequest(
  preview: GoldPaymentPreview,
  destination: GoldPaymentDestination,
  concept: string,
  idempotencyKey: string,
): GoldPaymentRequest {
  const body: GoldPaymentRequest = {
    quote_id: preview.quote_id,
    amount: preview.amount,
    expected_gold_mg: preview.gold.mg,
    idempotency_key: idempotencyKey,
  };
  if (destination.kind === "linked") {
    body.linked_account_id = destination.linkedAccountId;
  } else {
    const rfcCurp = destination.rfcCurp.trim().toUpperCase();
    body.beneficiary = {
      clabe: destination.clabe.trim(),
      name: destination.name.trim().replace(/\s+/g, " "),
      ...(rfcCurp ? { rfc_curp: rfcCurp } : {}),
    };
  }
  const c = concept.trim().replace(/\s+/g, " ");
  if (c) body.concept = c;
  return body;
}

// -----------------------------------------------------------------------------
// Formatting
// -----------------------------------------------------------------------------

/** Milligrams (3 decimals) as 10^-8 units of a gram, or null. */
function gramUnits(mg: string): bigint | null {
  const ug = scaled(mg, 3);
  return ug === null ? null : ug * 100n;
}

/**
 * "0.423413 g", "4,999.500 g": grams, exact to the microgram, with at least
 * three decimals and no trailing zeros beyond them.
 */
export function formatGrams(mg: string): string {
  const units = gramUnits(mg);
  if (units === null) return `${mg} mg`;
  let text = formatAmount(units, 6);
  text = text.replace(/(\.\d{3}\d*?)0+$/, "$1");
  return `${text} g`;
}

/** "423.413 mg": milligrams at their 3 decimals. */
export function formatMg(mg: string): string {
  const ug = scaled(mg, 3);
  return ug === null ? `${mg} mg` : `${formatAmount(ug * 100_000n, 3)} mg`;
}

/** "$2,350.0000": a price per gram at its 4 decimals. */
export function formatGoldPrice(price: string): string {
  const steps = priceSteps(price);
  return steps === null ? price : formatMoney(steps * UNITS_PER_PRICE_STEP, 4);
}

/** Pesos from any exact figure (up to 10 decimals, signed), to the cent half to even: "$5.03". */
export function formatPesos(value: string): string {
  const units = scaled(value, 10, true);
  return units === null ? value : formatMoney(divRoundHalfEven(units, 100n));
}

/** All the client can give, as typed: the whole cents of their pesos (rounded down), or all their gold. */
export function maxAmount(direction: GoldDirection, available: string): string {
  if (direction === "GOLD_TO_MXN") {
    const ug = scaled(available, 3);
    return ug === null || ug <= 0n ? "" : unscaled(ug, 3);
  }
  try {
    const cents = toUnits(available) / UNITS_PER_CENT;
    return cents > 0n ? unscaled(cents, 2) : "";
  } catch {
    return "";
  }
}

/** "0.40% a year". */
export function custodyFeeLabel(fee: Pick<CustodyFee, "annual_bps">): string {
  return t("gold.fee_a_year", { rate: (fee.annual_bps / 100).toFixed(2) });
}

/**
 * Pesos in dollars at the USD/MXN mid rate, rounded down to the cent: the
 * "≈ US$" of the gold's value. Null without a rate.
 */
export function usdEquivalent(mxn: string, rate: string | null): string | null {
  if (rate === null) return null;
  const units = scaled(mxn, 8);
  const r = scaled(rate, 4);
  if (units === null || r === null || r <= 0n) return null;
  // usd cents = floor(units(10^-8) x 10^4 / rate(10^-4 steps) / 10^6)
  const cents = (units * 10_000n) / r / UNITS_PER_CENT;
  return unscaled(cents, 2);
}

/** The gain or loss of a disposition as shown: "+$12.34" or "−$5.67", to the cent. */
export function formatGain(gain: string): string {
  const units = scaled(gain, 8, true);
  if (units === null) return gain;
  if (units === 0n) return formatMoney(0n);
  return units > 0n ? `+${formatMoney(units)}` : `−${formatMoney(-units)}`;
}

/** Whole seconds a quote has left at `now` (never negative). */
export function quoteSecondsLeft(expiresAt: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
}

/** Errors of a gold operation that a fresh quote fixes (the price moved or the quote was spent). */
export const GOLD_NEEDS_NEW_QUOTE: ReadonlySet<string> = new Set([
  "ORO_COTIZACION_VENCIDA",
  "ORO_COTIZACION_USADA",
  "ORO_IMPORTE_DISTINTO",
]);
