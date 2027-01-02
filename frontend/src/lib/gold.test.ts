import assert from "node:assert/strict";
import test from "node:test";

import {
  destinationProblem,
  formatGain,
  formatGoldPrice,
  formatGrams,
  formatMg,
  formatPesos,
  goldConvertRequest,
  goldForPayment,
  goldPaymentRequest,
  maxAmount,
  parseGoldAccount,
  parseGoldPaymentPreview,
  parseGoldPaymentReceipt,
  parseGoldQuote,
  parseGoldReceipt,
  previewGoldTrade,
  previewMatches,
  scaled,
  sidesOf,
  speiTextProblem,
  unscaled,
  usdEquivalent,
  goldPriceState,
  withoutTrading,
  sellValue,
} from "./gold.ts";

const QUOTE_ID = "6f1c1f9e-6a0e-4d3b-9a43-2d1b2f0d9b11";
const XAU = { mid: "2350.0000", bid: "2338.2500", ask: "2361.7500" };

function quote(extra: Record<string, unknown> = {}) {
  return {
    quote_id: QUOTE_ID,
    pair: "XAU/MXN",
    ...XAU,
    spread_bps: 50,
    source: "simulated",
    price_as_of: "2026-12-15T16:00:00Z",
    issued_at: "2026-12-15T16:00:00Z",
    expires_at: "2026-12-15T16:00:30Z",
    valid_for_seconds: 30,
    ...extra,
  };
}

const LEG = {
  quote_id: QUOTE_ID,
  side: "sell",
  price_per_gram: "2338.2500",
  mid_per_gram: "2350.0000",
  spread_bps: 50,
  spread_cost_mxn: "5.0268500000",
  mxn: "1000.00",
  mg: "427.671",
};

const DISPOSITION = {
  gold_mg: "427.671",
  proceeds_mxn: "1000.00",
  cost_basis_mxn: "1010.05000000",
  gain_mxn: "-10.05000000",
  average_cost_per_gram: "2361.75",
  method: "weighted_average",
};

test("exact decimals at a scale, and back", () => {
  assert.equal(scaled("423.413", 3), 423413n);
  assert.equal(scaled("1000", 2), 100000n);
  assert.equal(scaled("1.2340", 3), 1234n, "trailing zeros beyond the scale are fine");
  assert.equal(scaled("1.2345", 3), null, "significant digits beyond the scale are not");
  assert.equal(scaled("-1.5", 2), null);
  assert.equal(scaled("-1.5", 2, true), -150n);
  assert.equal(scaled("1e3", 2), null);
  assert.equal(scaled(12, 2), null);
  assert.equal(unscaled(423413n, 3), "423.413");
  assert.equal(unscaled(5n, 3), "0.005");
  assert.equal(unscaled(-150n, 2), "-1.50");
});

test("bid and ask follow from the mid, as the backend derives them", () => {
  assert.deepEqual(sidesOf(23_500_000n, 50), { bid: 23_382_500n, ask: 23_617_500n });
  // Rounded in the house's favor: up for the ask, down for the bid.
  assert.deepEqual(sidesOf(1n, 1), { bid: 0n, ask: 2n });
});

test("a quote is read whole, and refused when its prices do not follow from the mid", () => {
  const q = parseGoldQuote(quote());
  assert.ok(q);
  assert.equal(q.pair, "XAU/MXN");
  assert.equal(q.spread_bps, 50);
  assert.equal(parseGoldQuote(quote({ ask: "2361.7600" })), null, "an ask off the mid's spread");
  assert.equal(parseGoldQuote(quote({ bid: "2350.0000" })), null);
  assert.equal(parseGoldQuote(quote({ pair: "USD/MXN" })), null);
  assert.equal(parseGoldQuote(quote({ source: "manual" })), null);
  assert.equal(parseGoldQuote(quote({ expires_at: "2026-12-15T15:59:00Z" })), null);
  assert.equal(parseGoldQuote(quote({ quote_id: "not-a-uuid" })), null);
});

test("the gold account, with and without a price or a holding", () => {
  const account = parseGoldAccount({
    account_id: QUOTE_ID,
    balance_mg: "423.414",
    value_mxn: "995.02",
    fineness: "999.9",
    price: { ...XAU, spread_bps: 50, source: "simulated", price_as_of: "2026-12-15T16:00:00Z", tradable: true },
    custody_fee: { annual_bps: 40, since: "2026-01-01" },
  });
  assert.ok(account);
  assert.equal(account.custody_fee?.annual_bps, 40);
  assert.equal(account.price?.tradable, true);
  const empty = parseGoldAccount({
    account_id: null,
    balance_mg: "0.000",
    value_mxn: null,
    fineness: "999.9",
    price: null,
    custody_fee: null,
  });
  assert.ok(empty);
  assert.equal(empty.price, null);
  assert.equal(parseGoldAccount({ ...empty, fineness: "999" }), null);
  assert.equal(parseGoldAccount({ ...empty, balance_mg: "1.0001" }), null, "below a microgram");
  assert.equal(parseGoldAccount({ ...empty, custody_fee: { annual_bps: 40.5, since: "2026-01-01" } }), null);
});

test("buying gold rounds the gold down, as the backend does", () => {
  const r = previewGoldTrade("MXN_TO_GOLD", "1000.00", XAU, "5000.00000000");
  assert.ok(r.ok);
  // 1000 / 2361.75 g = 423.414... mg -> 423.414; 1000 − 423.414 × 2.35 = 4.9771.
  assert.deepEqual(r.preview, {
    direction: "MXN_TO_GOLD",
    mxn: "1000.00",
    mg: "423.414",
    price: "2361.7500",
    spread_cost_mxn: "4.97710000",
  });
  const ten = previewGoldTrade("MXN_TO_GOLD", "23617.5", XAU, "30000");
  assert.ok(ten.ok);
  assert.equal(ten.preview.mg, "10000.000");
  assert.equal(ten.preview.spread_cost_mxn, "117.50000000");
});

test("selling gold rounds the pesos down", () => {
  const r = previewGoldTrade("GOLD_TO_MXN", "2500", XAU, "3000.000");
  assert.ok(r.ok);
  assert.deepEqual(r.preview, {
    direction: "GOLD_TO_MXN",
    mxn: "5845.62",
    mg: "2500.000",
    price: "2338.2500",
    spread_cost_mxn: "29.38000000",
  });
});

test("what a trade refuses before asking the server", () => {
  const fail = (dir: "MXN_TO_GOLD" | "GOLD_TO_MXN", amount: string, available: string) => {
    const r = previewGoldTrade(dir, amount, XAU, available);
    assert.equal(r.ok, false, amount);
    return r.ok ? "" : r.error;
  };
  assert.equal(fail("MXN_TO_GOLD", "", "100"), "Escribe un monto.");
  assert.match(fail("MXN_TO_GOLD", "1.234", "100"), /dos decimales/);
  assert.match(fail("GOLD_TO_MXN", "1.2345", "100"), /tres decimales/);
  assert.equal(fail("MXN_TO_GOLD", "0", "100"), "El monto debe ser mayor que cero.");
  assert.equal(fail("MXN_TO_GOLD", "100.01", "100.00000000"), "Eso es más que tus MXN disponibles.");
  assert.equal(fail("GOLD_TO_MXN", "10.001", "10.000"), "Eso es más que tu oro.");
  assert.equal(fail("GOLD_TO_MXN", "0.001", "10.000"), "Es muy poco oro para venderlo por un centavo.");
  // Cash with sub-cent remainders still covers whole cents.
  assert.ok(previewGoldTrade("MXN_TO_GOLD", "100.", XAU, "100.00456789").ok);
});

test("the trade request carries what was typed and the credit that was shown", () => {
  const buy = previewGoldTrade("MXN_TO_GOLD", "1000.", XAU, "5000");
  assert.ok(buy.ok);
  assert.deepEqual(goldConvertRequest(buy.preview, "1000.", QUOTE_ID, "k1"), {
    quote_id: QUOTE_ID,
    direction: "MXN_TO_GOLD",
    amount: "1000",
    expected_credit: "423.414",
    idempotency_key: "k1",
  });
  const sell = previewGoldTrade("GOLD_TO_MXN", "2500", XAU, "3000");
  assert.ok(sell.ok);
  assert.equal(goldConvertRequest(sell.preview, "2500", QUOTE_ID, "k2").expected_credit, "5845.62");
});

test("paying with gold sells the least gold that reaches the amount", () => {
  // ⌈100 000 · 10^8 / 23 382 500⌉ = 427 671 µg, which yield exactly 1 000.00.
  assert.deepEqual(goldForPayment("1000.00", XAU.bid), { mg: "427.671", proceeds: "1000.00", excess: "0.00" });
  // Above 10 000 MXN a gram, a sale can yield a cent more, which stays in the vault.
  const { bid } = sidesOf(150_000_000n, 50);
  const expensive = unscaled(bid, 4);
  for (let c = 1n; c < 500n; c++) {
    const amount = unscaled(c, 2);
    const r = goldForPayment(amount, expensive);
    assert.ok(r);
    const excess = scaled(r.excess, 2) ?? -1n;
    assert.ok(excess >= 0n && excess <= 1n, `${amount}: ${r.excess}`);
    // One microgram less would not reach it.
    const less = ((scaled(r.mg, 3) ?? 0n) - 1n) * bid;
    assert.ok(less / 100_000_000n < c, amount);
  }
  assert.equal(goldForPayment("0", XAU.bid), null);
  assert.equal(goldForPayment("0.001", XAU.bid), null);
});

test("the server's payment preview is read whole and checked against this side's figures", () => {
  const raw = {
    quote_id: QUOTE_ID,
    expires_at: "2026-12-15T16:00:30Z",
    amount: "1000.00",
    gold: LEG,
    excess_mxn: "0.00",
    balance_mg: "500.000",
    balance_after_mg: "72.329",
    disposition: DISPOSITION,
  };
  const preview = parseGoldPaymentPreview(raw);
  assert.ok(preview);
  assert.ok(previewMatches(preview, "1000.00"));
  assert.ok(!previewMatches({ ...preview, gold: { ...preview.gold, mg: "427.672" } }, "1000.00"));
  assert.ok(!previewMatches(preview, "999.99"));
  assert.equal(parseGoldPaymentPreview({ ...raw, gold: { ...LEG, side: "buy" } }), null, "a payment sells");
  assert.equal(parseGoldPaymentPreview({ ...raw, disposition: { ...DISPOSITION, method: "fifo" } }), null);
  assert.equal(parseGoldPaymentPreview({ ...raw, amount: "0.00" }), null);
});

test("the payment request names one destination", () => {
  const preview = parseGoldPaymentPreview({
    quote_id: QUOTE_ID,
    expires_at: "2026-12-15T16:00:30Z",
    amount: "1000.00",
    gold: LEG,
    excess_mxn: "0.00",
    balance_mg: "500.000",
    balance_after_mg: "72.329",
    disposition: DISPOSITION,
  });
  assert.ok(preview);
  assert.deepEqual(goldPaymentRequest(preview, { kind: "linked", linkedAccountId: QUOTE_ID }, "  ", "k"), {
    quote_id: QUOTE_ID,
    amount: "1000.00",
    expected_gold_mg: "427.671",
    idempotency_key: "k",
    linked_account_id: QUOTE_ID,
  });
  const third = goldPaymentRequest(
    preview,
    { kind: "beneficiary", clabe: " 012180015000000007 ", name: " Ana   López ", rfcCurp: "" },
    " Renta  diciembre ",
    "k2",
  );
  assert.deepEqual(third.beneficiary, { clabe: "012180015000000007", name: "Ana López" });
  assert.equal(third.concept, "Renta diciembre");
  assert.equal(third.linked_account_id, undefined);
});

test("a third party's details are checked as SPEI carries them", () => {
  const ok = { kind: "beneficiary" as const, clabe: "012180015000000007", name: "Ana López", rfcCurp: "" };
  assert.equal(destinationProblem(ok), null);
  assert.equal(destinationProblem({ ...ok, clabe: "0121800150" })?.field, "clabe");
  assert.equal(destinationProblem({ ...ok, name: "A" })?.field, "name");
  assert.equal(destinationProblem({ ...ok, name: "x".repeat(41) })?.message, "Máximo 40 caracteres.");
  assert.equal(destinationProblem({ ...ok, name: "Ana <script>" })?.field, "name");
  assert.equal(destinationProblem({ ...ok, rfcCurp: "LOPA800101AB1" }), null);
  assert.equal(destinationProblem({ ...ok, rfcCurp: "SAT970701NN3" }), null);
  assert.equal(destinationProblem({ ...ok, rfcCurp: "LOPA800101MDFPRN09" }), null);
  assert.equal(destinationProblem({ ...ok, rfcCurp: "12345" })?.field, "rfcCurp");
  assert.equal(destinationProblem({ kind: "linked", linkedAccountId: QUOTE_ID }), null);
  assert.equal(speiTextProblem("Pago factura 12/2026", 40), null);
  assert.equal(speiTextProblem("Pago #12", 40), "Usa solo letras, dígitos, espacios y . , / -");
});

test("receipts are read whole", () => {
  const receipt = parseGoldReceipt({
    conversion_id: QUOTE_ID,
    direction: "MXN_TO_GOLD",
    debit: { currency: "MXN", amount: "1000.00" },
    credit: { currency: "XAU_MG", amount: "423.414" },
    gold: { ...LEG, side: "buy", price_per_gram: "2361.7500", mxn: "1000.00", mg: "423.414" },
    fx: null,
    executed_at: "2026-12-15T16:00:10Z",
    ledger: {},
    balances: { mxn_available: "4000.00000000", gold_mg: "423.414" },
  });
  assert.ok(receipt);
  assert.equal(receipt.gold.side, "buy");
  assert.equal(
    parseGoldReceipt({ conversion_id: QUOTE_ID, direction: "GOLD_TO_MXN", gold: { ...LEG, side: "buy" } }),
    null,
    "selling gold is a sell leg",
  );
  const paid = parseGoldPaymentReceipt({
    payment_id: QUOTE_ID,
    amount: "1000.00",
    excess_mxn: "0.00",
    gold: LEG,
    disposition: DISPOSITION,
    transfer: {
      id: QUOTE_ID,
      status: "processing",
      tracking_key: "SCAP2026121500000001",
      amount: "1000.00",
      beneficiary_name: "ANA LOPEZ",
      beneficiary_clabe: "012180015000000007",
      bank: "BBVA México",
      concept: "PAGO CON ORO",
      numeric_reference: 1234567,
      linked_account_id: null,
      requested_at: "2026-12-15T16:00:10Z",
    },
    executed_at: "2026-12-15T16:00:10Z",
    ledger: {},
    balances: { mxn_available: "0.00000000", gold_mg: "72.329" },
  });
  assert.ok(paid);
  assert.equal(paid.transfer.status, "processing");
  assert.equal(paid.disposition.gain_mxn, "-10.05000000");
});

test("Max fills what the client can give, rounded down", () => {
  assert.equal(maxAmount("MXN_TO_GOLD", "100.00999999"), "100.00");
  assert.equal(maxAmount("MXN_TO_GOLD", "0.00500000"), "");
  assert.equal(maxAmount("GOLD_TO_MXN", "423.414"), "423.414");
  assert.equal(maxAmount("GOLD_TO_MXN", "0"), "");
  assert.equal(formatPesos("4.9771000000"), "$4.98");
  assert.equal(formatPesos("-10.05"), "-$10.05");
});

test("gold, prices and gains as people read them", () => {
  assert.equal(formatGrams("423.413"), "0.423413 g");
  assert.equal(formatGrams("4999500.000"), "4,999.500 g");
  assert.equal(formatGrams("1000"), "1.000 g");
  assert.equal(formatGrams("0.001"), "0.000001 g");
  assert.equal(formatMg("4999500"), "4,999,500.000 mg");
  assert.equal(formatGoldPrice("2361.7500"), "$2,361.7500");
  assert.equal(formatGain("12.346"), "+$12.35");
  assert.equal(formatGain("12.345"), "+$12.34", "half to even, like every amount");
  assert.equal(formatGain("-10.05000000"), "−$10.05");
  assert.equal(formatGain("0"), "$0.00");
  // 995.02 MXN at 18.5054 MXN per dollar is 53.76... dollars, rounded down.
  assert.equal(usdEquivalent("995.02", "18.5054"), "53.76");
  assert.equal(usdEquivalent("995.02", null), null);
});

test("goldPriceState: only a price on offer is live, and a simulated one off offer is no price", () => {
  const price = { mid: "2350.0000", bid: "2338.2500", ask: "2361.7500", spread_bps: 50, price_as_of: "2026-12-16T17:00:00Z" };
  assert.equal(goldPriceState({ ...price, source: "simulated", tradable: true }), "live", "the demo");
  assert.equal(goldPriceState({ ...price, source: "oracle", tradable: true }), "live");
  assert.equal(goldPriceState({ ...price, source: "oracle", tradable: false }), "last-known");
  assert.equal(goldPriceState({ ...price, source: "simulated", tradable: false }), "none");
  assert.equal(goldPriceState(null), "none");
});

test("withoutTrading: a failed read keeps the terms and turns trading off", () => {
  assert.equal(withoutTrading(null), null);
  const account = {
    price: { source: "oracle", tradable: true },
  } as unknown as Parameters<typeof withoutTrading>[0];
  assert.equal(withoutTrading(account)?.price?.tradable, false);
});

test("selling everything pays the bid, rounded down to the cent", () => {
  assert.equal(sellValue("116439.081", "2338.2500"), "272263.68");
  assert.equal(sellValue("116439.08100000", "2338.2500"), "272263.68");
  assert.equal(sellValue("0.000", "2338.2500"), "0.00");
  assert.equal(sellValue("x", "2338.2500"), null);
});
