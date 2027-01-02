/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buys,
  formatFxRate,
  formatSpread,
  parseFxQuote,
  parseFxReceipt,
  previewConversion,
  requestAmount,
  requestCredit,
  secondsLeft,
  sells,
} from "./fx.ts";

const quote = {
  quote_id: "9a000000-0000-4000-8000-000000000001",
  pair: "USD/MXN",
  mid: "18.4500",
  bid: "18.3946",
  ask: "18.5054",
  spread_bps: 30,
  source: "simulated",
  rate_as_of: "2026-12-02T15:00:00Z",
  issued_at: "2026-12-02T15:00:10Z",
  expires_at: "2026-12-02T15:00:40Z",
  valid_for_seconds: 30,
};

const receipt = {
  conversion_id: "c1000000-0000-4000-8000-000000000001",
  direction: "MXN_TO_USD",
  debit: { currency: "MXN", amount: "1000.00000000" },
  credit: { currency: "USD", amount: "54.03000000" },
  rate: "18.5054",
  mid: "18.4500",
  spread_bps: 30,
  spread_cost_mxn: "3.14650000",
  quote_id: quote.quote_id,
  executed_at: "2026-12-02T15:00:20Z",
  ledger: { mxn: { sequence: 12, hash: "a".repeat(64) }, usd: { sequence: 1, hash: "b".repeat(64) } },
  balances: { mxn_available: "19000.00000000", usd_available: "54.03000000" },
};

test("a quote is read whole, and refused if anything is off", () => {
  assert.deepEqual(parseFxQuote(quote), quote);
  for (const bad of [
    { ...quote, quote_id: "nope" },
    { ...quote, pair: "EUR/MXN" },
    { ...quote, bid: "18.4500" }, // bid must be below the mid
    { ...quote, ask: "18.45001" }, // more than 4 decimals
    { ...quote, ask: 18.5054 }, // a number, not a decimal string
    { ...quote, spread_bps: 0 },
    { ...quote, spread_bps: 30.5 },
    { ...quote, source: "live" },
    { ...quote, expires_at: quote.issued_at },
    { ...quote, valid_for_seconds: -1 },
  ]) {
    assert.equal(parseFxQuote(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseFxQuote(null), null);
});

test("a receipt is read whole: its currencies follow its direction", () => {
  assert.deepEqual(parseFxReceipt(receipt), receipt);
  for (const bad of [
    { ...receipt, direction: "USD_TO_MXN" }, // debits MXN: not a sale of dollars
    { ...receipt, credit: { currency: "MXN", amount: "54.03000000" } },
    { ...receipt, credit: { currency: "USD", amount: "54.03500000" } }, // not whole cents
    { ...receipt, debit: { currency: "MXN", amount: "0.00000000" } },
    { ...receipt, ledger: { ...receipt.ledger, usd: { sequence: 0, hash: "b".repeat(64) } } },
    { ...receipt, ledger: { ...receipt.ledger, mxn: { sequence: 1, hash: "xyz" } } },
    { ...receipt, balances: { mxn_available: "19000" } },
  ]) {
    assert.equal(parseFxReceipt(bad), null, JSON.stringify(bad));
  }
});

test("pesos to dollars: rounded down to the cent, with the exact spread cost (as the backend)", () => {
  const p = previewConversion("MXN_TO_USD", "1000", quote, "20000");
  assert.ok(p.ok);
  // 100 000 / 18.5054 = 5 403.83 -> 54.03 USD; 1 000 − 54.03 × 18.45 = 3.1465.
  assert.deepEqual(p.preview, {
    direction: "MXN_TO_USD",
    debit: { currency: "MXN", amount: "1000.00000000" },
    credit: { currency: "USD", amount: "54.03000000" },
    rate: "18.50540000",
    spread_cost_mxn: "3.14650000",
  });
  const cien = previewConversion("MXN_TO_USD", "100.00", quote, "20000");
  assert.ok(cien.ok && cien.preview.credit.amount === "5.40000000" && cien.preview.spread_cost_mxn === "0.37000000");
  const dos = previewConversion("MXN_TO_USD", "2000", quote, "20000");
  assert.ok(dos.ok && dos.preview.credit.amount === "108.07000000");
});

test("dollars to pesos: rounded down to the cent at the bid", () => {
  const p = previewConversion("USD_TO_MXN", "20", quote, "54.03");
  assert.ok(p.ok);
  // 20 × 18.3946 = 367.892 -> 367.89; 20 × 18.45 − 367.89 = 1.11.
  assert.deepEqual(p.preview, {
    direction: "USD_TO_MXN",
    debit: { currency: "USD", amount: "20.00000000" },
    credit: { currency: "MXN", amount: "367.89000000" },
    rate: "18.39460000",
    spread_cost_mxn: "1.11000000",
  });
});

test("what cannot be converted, and why", () => {
  const no = (direction: "MXN_TO_USD" | "USD_TO_MXN", amount: string, available = "1000") => {
    const p = previewConversion(direction, amount, quote, available);
    assert.ok(!p.ok, amount);
    return p.error;
  };
  assert.match(no("MXN_TO_USD", ""), /Ingresa un monto/);
  assert.match(no("MXN_TO_USD", "10.005"), /dos decimales/);
  assert.match(no("MXN_TO_USD", "1e3"), /dos decimales/);
  assert.match(no("MXN_TO_USD", "0"), /mayor que cero/);
  assert.match(no("MXN_TO_USD", "1000.01"), /disponible en MXN/);
  assert.match(no("USD_TO_MXN", "1", "0.99"), /disponible en USD/);
  assert.match(no("MXN_TO_USD", "0.18"), /un centavo de USD/);
  assert.match(no("MXN_TO_USD", "1000000000000"), /dos decimales/);
  // A trailing decimal point is still being typed: 100. is 100.
  const typing = previewConversion("MXN_TO_USD", "100.", quote, "1000");
  assert.ok(typing.ok && typing.preview.credit.amount === "5.40000000");
  assert.equal(requestAmount(" 100. "), "100");
});

test("rates, spreads, the time left and the request's credit", () => {
  assert.equal(formatFxRate("18.50540000"), "18.5054");
  assert.equal(formatFxRate("20.1"), "20.1000");
  assert.equal(formatSpread(30), "0.30%");
  assert.equal(formatSpread(125), "1.25%");
  assert.equal(secondsLeft(quote, Date.parse("2026-12-02T15:00:30.200Z")), 10);
  assert.equal(secondsLeft(quote, Date.parse("2026-12-02T15:01:00Z")), 0);
  assert.equal(requestCredit({ currency: "USD", amount: "54.03000000" }), "54.03");
  assert.equal(requestCredit({ currency: "USD", amount: "0.05000000" }), "0.05");
  assert.equal(requestCredit({ currency: "MXN", amount: "367.89000000" }), "367.89");
  assert.deepEqual(
    [sells("MXN_TO_USD"), buys("MXN_TO_USD"), sells("USD_TO_MXN"), buys("USD_TO_MXN")],
    ["MXN", "USD", "USD", "MXN"],
  );
});
