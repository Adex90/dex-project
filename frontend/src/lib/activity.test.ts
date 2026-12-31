/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  countFor,
  entryDetail,
  entryLinks,
  entryTitle,
  groupByDay,
  parseActivity,
  parseActivityEntry,
  signedAmount,
  signedNet,
  totalFor,
} from "./activity.ts";
import { ACTIVITY_KINDS, type ActivityEntry } from "../types/activity.ts";

const id = (n: number) => `7d000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

function deposit(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-11-30T18:04:05.123456Z",
    category: "DEPOSITS",
    kind: "DEPOSIT",
    direction: "in",
    amount: "20000.00000000",
    counterparty: "ORDENANTE DE PRUEBA",
    bank: "012",
    bank_name: "BBVA México",
    account_last4: "7899",
    transfer_id: "d1000000-0000-0000-0000-000000000001",
    ...overrides,
  };
}

function buy(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-11-30T19:00:00Z",
    category: "TRADES",
    kind: "BUY",
    direction: "out",
    amount: "999.92000000",
    ticker: "AUG1",
    asset_name: "Tokenized gold, 1 g",
    quantity: "0.64930000",
    price: "1540.00000000",
    order_type: "limit",
    order_id: "0d000000-0000-0000-0000-000000000002",
    ...overrides,
  };
}

function maturity(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-12-01T09:30:00Z",
    category: "YIELD",
    kind: "FIXED_TERM_MATURITY",
    direction: "in",
    amount: "5031.11000000",
    contract_folio: 7,
    term_days: 28,
    annual_rate: "0.080000",
    maturity_date: "2026-12-01",
    principal: "5000.00000000",
    interest: "31.11000000",
    ...overrides,
  };
}

const zero = { count: 0, inflow: "0", outflow: "0" };

function page(entries: Record<string, unknown>[], next: string | null = null) {
  return {
    entries,
    next_cursor: next,
    as_of: "2026-12-01T10:00:00Z",
    totals: {
      all: { count: 3, inflow: "25031.11000000", outflow: "999.92000000" },
      deposits: { count: 1, inflow: "20000.00000000", outflow: "0" },
      withdrawals: zero,
      trades: { count: 1, inflow: "0", outflow: "999.92000000" },
      yield: { count: 1, inflow: "5031.11000000", outflow: "0" },
    },
  };
}

test("a valid page is accepted whole, newest first", () => {
  const a = parseActivity(page([maturity(9), buy(5), deposit(2)], "2"));
  assert.ok(a);
  assert.deepEqual(
    a.entries.map((e) => e.kind),
    ["FIXED_TERM_MATURITY", "BUY", "DEPOSIT"],
  );
  assert.equal(a.next_cursor, "2");
  assert.equal(a.totals.all.count, 3);
  assert.equal(a.entries[2]?.bank_name, "BBVA México");
});

test("each kind belongs to its category and flows its own way", () => {
  assert.equal(parseActivityEntry(deposit(1, { category: "TRADES" })), null);
  assert.equal(parseActivityEntry(deposit(1, { direction: "out" })), null);
  assert.equal(parseActivityEntry(buy(1, { direction: "in" })), null);
  assert.equal(parseActivityEntry(buy(1, { kind: "HOLD" })), null, "no kind is invented");
  assert.equal(parseActivityEntry(deposit(1, { amount: "0" })), null);
  assert.equal(parseActivityEntry(deposit(1, { amount: "-5.00" })), null);
  assert.equal(parseActivityEntry(deposit(1, { id: "not-a-uuid" })), null);
});

test("what each kind must carry, and what it may not", () => {
  // A trade without its order, or with a SPEI's details.
  assert.equal(parseActivityEntry(buy(1, { order_id: undefined })), null);
  assert.equal(parseActivityEntry(buy(1, { order_type: "iceberg" })), null);
  assert.equal(parseActivityEntry(buy(1, { counterparty: "Someone" })), null);
  // A deposit with an order's fields.
  assert.equal(parseActivityEntry(deposit(1, { ticker: "AUG1" })), null);
  // A maturity without its interest; an investment with one.
  assert.equal(parseActivityEntry(maturity(1, { interest: undefined })), null);
  assert.equal(
    parseActivityEntry(maturity(1, { kind: "FIXED_TERM_INVESTMENT", direction: "out", interest: "1.00" })),
    null,
  );
  assert.ok(parseActivityEntry(maturity(1, { kind: "FIXED_TERM_INVESTMENT", direction: "out", interest: null })));
  // The ISR withheld: only on a maturity, and never more than its interest.
  assert.ok(parseActivityEntry(maturity(1, { amount: "5028.30520548", isr_withheld: "2.80479452" })));
  assert.equal(parseActivityEntry(maturity(1, { isr_withheld: "31.11000001" })), null);
  assert.equal(parseActivityEntry(maturity(1, { isr_withheld: "-1" })), null);
  assert.equal(
    parseActivityEntry(
      maturity(1, { kind: "FIXED_TERM_INVESTMENT", direction: "out", interest: null, isr_withheld: "1.00" }),
    ),
    null,
  );
  assert.equal(parseActivityEntry(deposit(1, { isr_withheld: "1.00" })), null);
  // A transfer between clients names no one.
  const transfer = { ...deposit(1), kind: "TRANSFER_IN" };
  assert.equal(parseActivityEntry(transfer), null);
  assert.ok(
    parseActivityEntry({
      ...transfer,
      counterparty: undefined,
      bank: undefined,
      bank_name: undefined,
      account_last4: undefined,
      transfer_id: undefined,
    }),
  );
  // A bank's name needs its code; the last four are four digits.
  assert.equal(parseActivityEntry(deposit(1, { bank: undefined })), null);
  assert.equal(parseActivityEntry(deposit(1, { account_last4: "789" })), null);
});

/** A conversion of pesos to dollars (0030): 1 000 MXN out, 54.03 USD at 18.5054. */
function conversion(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-12-02T18:04:05Z",
    category: "TRADES",
    kind: "FX_TO_USD",
    direction: "out",
    amount: "1000.00000000",
    fx_currency: "USD",
    fx_amount: "54.03000000",
    fx_rate: "18.5054",
    conversion_id: "c1000000-0000-4000-8000-000000000001",
    ...overrides,
  };
}

test("a conversion brings its dollars, its rate and itself, and nothing of an order", () => {
  const e = parseActivityEntry(conversion(9));
  assert.ok(e);
  assert.equal(entryTitle(e), "Convertido a USD");
  assert.equal(entryDetail(e), "Comprado $54.03 USD a 18.5054 MXN por USD");
  assert.equal(signedAmount(e), "−$1,000.00");
  assert.deepEqual(entryLinks(e), []);
  const back = parseActivityEntry(
    conversion(10, { kind: "FX_TO_MXN", direction: "in", amount: "367.89", fx_amount: "20" }),
  );
  assert.ok(back);
  assert.equal(entryTitle(back), "Convertido desde USD");
  assert.equal(entryDetail(back), "Vendido $20.00 USD a 18.5054 MXN por USD");
  for (const bad of [
    { conversion_id: undefined },
    { fx_amount: undefined },
    { fx_currency: "EUR" },
    { fx_rate: "0" },
    { direction: "in" },
    { category: "DEPOSITS" },
    { ticker: "USD", quantity: "54.03", price: "18.5", order_type: "market", order_id: id(1) },
  ]) {
    assert.equal(parseActivityEntry(conversion(9, bad)), null, JSON.stringify(bad));
  }
  // Nothing else carries a conversion's fields.
  assert.equal(parseActivityEntry(buy(1, { fx_amount: "1.00" })), null);
  assert.equal(parseActivityEntry(deposit(1, { conversion_id: "c1000000-0000-4000-8000-000000000001" })), null);
});

test("the ledger order, the cursor and the totals must agree", () => {
  assert.equal(parseActivity(page([buy(5), maturity(9), deposit(2)])), null, "out of order");
  assert.equal(parseActivity(page([buy(5), deposit(5)])), null, "the same sequence twice");
  assert.equal(parseActivity(page([buy(5), deposit(2)], "5")), null, "the cursor is the last movement");
  assert.equal(parseActivity(page([buy(5), deposit(2)], "abc")), null);
  const off = page([deposit(2)]);
  off.totals.all = { count: 3, inflow: "25031.10000000", outflow: "999.92000000" };
  assert.equal(parseActivity(off), null, "all is the sum of the categories");
  const count = page([deposit(2)]);
  count.totals.all = { ...count.totals.all, count: 4 };
  assert.equal(parseActivity(count), null);
});

test("the words: titles, details and signed amounts, exact", () => {
  const d = parseActivityEntry(deposit(1))!;
  assert.equal(entryTitle(d), "Depósito");
  assert.equal(entryDetail(d), "De ORDENANTE DE PRUEBA · BBVA México ···7899");
  assert.equal(signedAmount(d), "+$20,000.00");
  const b = parseActivityEntry(buy(2))!;
  assert.equal(entryTitle(b), "Compra de AUG1");
  assert.equal(entryDetail(b), "0.6493 AUG1 a $1,540.00 · Orden límite");
  assert.equal(signedAmount(b), "−$999.92");
  const m = parseActivityEntry(maturity(3))!;
  assert.equal(entryTitle(m), "Plazo fijo #7 vencido");
  assert.equal(entryDetail(m), "$5,000.00 + $31.11 de interés");
  const withheld = parseActivityEntry(maturity(3, { amount: "5028.30520548", isr_withheld: "2.80479452" }))!;
  assert.equal(withheld.isr_withheld, "2.80479452");
  assert.equal(entryDetail(withheld), "$5,000.00 + $31.11 de interés − $2.80 ISR retenido");
  assert.equal(signedAmount(withheld), "+$5,028.31");
  assert.equal(entryDetail(parseActivityEntry(maturity(3, { isr_withheld: "0" }))!), "$5,000.00 + $31.11 de interés");
  const i = parseActivityEntry(maturity(4, { kind: "FIXED_TERM_INVESTMENT", direction: "out", interest: null }))!;
  assert.equal(entryDetail(i), "28 días al 8.00% · vence el 2026-12-01");
  const returned = parseActivityEntry(
    deposit(5, { category: "WITHDRAWALS", kind: "WITHDRAWAL_RETURNED", counterparty: "Proveedor Externo" }),
  )!;
  assert.equal(entryTitle(returned), "Retiro devuelto");
  assert.equal(entryDetail(returned), "Devuelta de la transferencia a Proveedor Externo · BBVA México ···7899");
  // No word that could tip anyone off, in any title or detail.
  const words = [d, b, m, i, returned].map((e) => `${entryTitle(e)} ${entryDetail(e)}`.toLowerCase()).join(" ");
  for (const w of ["hold", "frozen", "alert", "aml", "risk", "suspicious", "restrict"]) {
    assert.ok(!words.includes(w), w);
  }
});

test("each movement leads where it is explained", () => {
  assert.deepEqual(entryLinks(parseActivityEntry(buy(1))!), [
    { href: "/dashboard/documents?id=co_0d000000-0000-0000-0000-000000000002", label: "Confirmación" },
    { href: "/dashboard/asset/AUG1", label: "Ver AUG1" },
  ]);
  assert.deepEqual(entryLinks(parseActivityEntry(deposit(1))!), [
    { href: "/dashboard/transfers?transfer=d1000000-0000-0000-0000-000000000001", label: "Ver transferencia" },
  ]);
  assert.deepEqual(entryLinks(parseActivityEntry(maturity(1))!), [
    { href: "/dashboard/invest", label: "Ver plazo fijo" },
  ]);
  const transfer = parseActivityEntry({
    ...deposit(1),
    kind: "TRANSFER_IN",
    counterparty: null,
    bank: null,
    bank_name: null,
    account_last4: null,
    transfer_id: null,
  })!;
  assert.deepEqual(entryLinks(transfer), []);
});

test("the totals of a filter, with the net and its sign", () => {
  const a = parseActivity(page([maturity(9), buy(5), deposit(2)]))!;
  assert.equal(countFor(a.totals, "ALL"), 3);
  assert.equal(countFor(a.totals, "WITHDRAWALS"), 0);
  const all = totalFor(a.totals, "ALL");
  assert.equal(signedNet(all.net), "+$24,031.19");
  assert.equal(signedNet(totalFor(a.totals, "TRADES").net), "−$999.92");
  assert.equal(signedNet(totalFor(a.totals, "WITHDRAWALS").net), "$0.00");
});

test("day groups: newest first, each with its net, by the calendar day in Mexico City", () => {
  // Mexico City is UTC-6 all year: 11:30 p.m. there is already the next day in UTC.
  const at = (day: number, hour: number) => new Date(Date.UTC(2026, 10, day, hour + 6, 30)).toISOString();
  const now = Date.UTC(2026, 11, 1, 18, 0);
  const entries = [
    parseActivityEntry(maturity(9, { occurred_at: "2026-12-01T15:30:00.000Z" }))!,
    parseActivityEntry(buy(5, { occurred_at: at(30, 23) }))!,
    parseActivityEntry(deposit(2, { occurred_at: at(30, 0) }))!,
    parseActivityEntry(deposit(1, { occurred_at: at(20, 15), amount: "100.00" }))!,
  ] satisfies ActivityEntry[];
  const groups = groupByDay(entries, now);
  assert.deepEqual(
    groups.map((g) => [g.title, g.entries.length, g.net]),
    [
      ["Hoy", 1, "5031.11000000"],
      ["Ayer", 2, "19000.08000000"],
      ["20 de noviembre de 2026", 1, "100.00000000"],
    ],
  );
  assert.equal(groups[1]?.day, "2026-11-30");
});

function gold(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-12-30T18:46:20.676343Z",
    category: "TRADES",
    kind: "GOLD_BUY",
    direction: "out",
    amount: "250000.00000000",
    gold_mg: "105853.71000000",
    gold_price_per_gram: "2361.7500",
    conversion_id: "64c1a51c-3a98-4142-9f0c-fbeb4bf7cc5f",
    ...overrides,
  };
}

test("a gold trade is a movement like any other: its grams and its price per gram", () => {
  const bought = parseActivityEntry(gold(2))!;
  assert.equal(bought.gold_mg, "105853.71000000");
  assert.equal(entryTitle(bought), "Compra de oro");
  assert.equal(entryDetail(bought), "105.85371 g a $2,361.7500 por gramo");
  assert.equal(signedAmount(bought), "−$250,000.00");
  assert.deepEqual(entryLinks(bought), []);
  const sold = parseActivityEntry(gold(3, { kind: "GOLD_SELL", direction: "in" }))!;
  assert.equal(entryTitle(sold), "Venta de oro");
  assert.equal(signedAmount(sold), "+$250,000.00");
});

test("gold needs its weight, its price and its conversion, and nothing else brings them", () => {
  for (const wrong of [
    { gold_mg: undefined },
    { gold_price_per_gram: undefined },
    { conversion_id: undefined },
    { direction: "in" },
    { fx_currency: "USD", fx_amount: "1.00", fx_rate: "18.0000" },
    { ticker: "AUG1" },
  ]) {
    assert.equal(parseActivityEntry(gold(2, wrong)), null, JSON.stringify(wrong));
  }
  assert.equal(parseActivityEntry(deposit(1, { gold_mg: "1.00000000" })), null);
  assert.equal(parseActivityEntry(deposit(1, { conversion_id: "64c1a51c-3a98-4142-9f0c-fbeb4bf7cc5f" })), null);
});

test("every kind the backend sends is known here", () => {
  const rust = readFileSync(new URL("../../../backend/src/patrimonio/actividad.rs", import.meta.url), "utf8");
  const clase = /pub enum Clase \{([\s\S]*?)\n\}/.exec(rust)![1]!;
  const sent = [...clase.matchAll(/rename = "([A-Z_]+)"/g)].map((m) => m[1]!);
  assert.deepEqual(sent.sort(), [...ACTIVITY_KINDS].sort());
});
