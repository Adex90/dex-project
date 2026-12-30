/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ASSET_CLASS_LABELS,
  CSV_HEADER,
  GOLD_EVENT_LABELS,
  GOLD_REASON_BASIS,
  GOLD_REASON_EVENTS,
  GOLD_REASON_LABELS,
  W8BEN_BLOCK_MESSAGES,
  W8BEN_STATUS_LABELS,
  certificationRequest,
  constanciaFigures,
  countryName,
  exportFileName,
  formatRate,
  formatTaxDate,
  goldLines,
  hasGold,
  normalizeSignature,
  parseCsv,
  parseTaxCenter,
  parseW8benState,
  signatureMatches,
  treatmentLabel,
  validThrough,
  verifyExport,
} from "./taxes.ts";
import type { TaxYearSummary } from "../types/taxes.ts";

const H = (c: string) => c.repeat(64);

const FORM = {
  version: 2,
  signed_at: "2026-11-23T22:00:00Z",
  valid_until: "2029-12-31",
  name: "ANA ROJAS NÚÑEZ",
  citizenship: "MX",
  residence: "MX",
  address: "Av. Reforma 222 Int. 4B, Juárez, Cuauhtémoc, Ciudad de México, C.P. 06600, México",
  foreign_tin: "RONA850315AB1",
  birth_date: "1985-03-15",
  treaty_country: "MX",
  beneficial_owner: true,
  not_us_person: true,
  treaty_resident: true,
  signature: "ANA ROJAS NÚÑEZ",
  device: "Chrome on macOS",
  ip: "203.0.113.7",
  hash: H("b"),
  previous_hash: H("a"),
};

const W8BEN = {
  status: "active",
  current: FORM,
  history: [
    {
      version: 2,
      signed_at: "2026-11-23T22:00:00Z",
      valid_until: "2029-12-31",
      device: "Chrome on macOS",
      hash: H("b"),
    },
    { version: 1, signed_at: "2026-11-22T22:00:00Z", valid_until: "2029-12-31", device: null, hash: H("a") },
  ],
  chain_verified: true,
  can_certify: true,
  blocked_reason: null,
  us_dividend_rate: "10.00",
  us_dividend_rate_treaty: "10.00",
  us_dividend_rate_statutory: "30.00",
  us_dividend_basis: "Tratado México–EUA, art. 10(2); IRC §871(a) y §1441",
};

// Weighted-average lots: bought 423.414 mg for $1,000 and received 100 mg ($235 at the mid), then sold 200 mg,
// paid $100 by SPEI with 42.768 mg, paid the custody fee with 0.5 mg, sent 50 mg and withdrew 10 mg.
const GOLD_LINE = (reason: string, event: string, mg: string, amount: string, cost: string, net: string) => ({
  reason,
  event,
  count: 1,
  mg,
  amount,
  cost_basis: cost,
  net_result: net,
});
const ZERO = "0.00000000";
const GOLD = {
  treatment: "annual_return",
  method: "weighted_average",
  acquisitions: 2,
  acquired_mg: "523.414",
  acquisition_cost: "1235.00000000",
  dispositions: 4,
  disposed_mg: "293.268",
  proceeds: "708.67000000",
  cost_basis: "691.96846091",
  gains: "18.09821671",
  losses: "1.39667762",
  net_result: "16.70153909",
  outflows: 1,
  outflow_mg: "10.000",
  outflow_cost: "23.59508916",
  by_reason: [
    GOLD_LINE("purchase", "acquisition", "423.414", "1000.00000000", ZERO, ZERO),
    GOLD_LINE("transfer_in", "acquisition", "100.000", "235.00000000", ZERO, ZERO),
    GOLD_LINE("sale", "disposition", "200.000", "490.00000000", "471.90178329", "18.09821671"),
    GOLD_LINE("spei_payment", "disposition", "42.768", "100.00000000", "100.91147734", "-0.91147734"),
    GOLD_LINE("custody_fee", "disposition", "0.500", "1.17000000", "1.17975446", "-0.00975446"),
    GOLD_LINE("transfer_out", "disposition", "50.000", "117.50000000", "117.97544582", "-0.47544582"),
    GOLD_LINE("physical_withdrawal", "outflow", "10.000", ZERO, "23.59508916", ZERO),
  ],
  holding_mg: "220.146",
  holding_cost: "519.43644993",
  average_cost_per_gram: "2359.51000000",
};
/** A year without gold. */
const NO_GOLD = {
  ...GOLD,
  acquisitions: 0,
  acquired_mg: "0.000",
  acquisition_cost: ZERO,
  dispositions: 0,
  disposed_mg: "0.000",
  proceeds: ZERO,
  cost_basis: ZERO,
  gains: ZERO,
  losses: ZERO,
  net_result: ZERO,
  outflows: 0,
  outflow_mg: "0.000",
  outflow_cost: ZERO,
  by_reason: [],
  holding_mg: "0.000",
  holding_cost: ZERO,
  average_cost_per_gram: ZERO,
};

const SUMMARY = {
  year: 2026,
  in_progress: true,
  period_start: "2026-01-01T06:00:00Z",
  period_end: "2026-11-24T01:00:00Z",
  market: {
    buys: 2,
    bought: "3500.00000000",
    sells: 2,
    proceeds: "1600.00000000",
    cost_basis: "1550.00000000",
    gains: "200.00000000",
    losses: "150.00000000",
    net_result: "50.00000000",
    commissions: "0",
    by_asset: [
      {
        ticker: "AUG1",
        asset_name: "Tokenized gold, 1 g",
        asset_class: "commodity",
        treatment: "annual_return",
        buys: 1,
        bought: "1500.00000000",
        sells: 1,
        proceeds: "600.00000000",
        cost_basis: "750.00000000",
        net_result: "-150.00000000",
      },
      {
        ticker: "STSLA",
        asset_name: "Synthetic Tesla, 1 share",
        asset_class: "equity",
        treatment: "listed_shares",
        buys: 1,
        bought: "2000.00000000",
        sells: 1,
        proceeds: "1000.00000000",
        cost_basis: "800.00000000",
        net_result: "200.00000000",
      },
    ],
  },
  fixed_term: {
    contracts_paid: 1,
    principal_returned: "5000.00000000",
    interest_paid: "36.94000000",
    interest_net: "33.48794521",
    contracts_open: 1,
    principal_open: "2000.00000000",
  },
  isr: {
    withheld: "3.45205479",
    estimated: {
      interest_withholding: "0",
      listed_shares_net: "200.00000000",
      listed_shares_tax: "20.00",
      total: "20.00",
    },
    rates: {
      interest_withholding_annual: "0.9000",
      interest_basis: "LIF 2026, art. 24; LISR art. 54",
      listed_shares: "10.0000",
      listed_shares_basis: "LISR art. 129",
    },
    not_estimated_reason: null,
    annual_return_result: "-150.00000000",
  },
  gold: GOLD,
  reference: H("c"),
};

const CENTER = {
  profile: {
    name: "ANA ROJAS NÚÑEZ",
    rfc: "RONA850315AB1",
    curp: "RONA850315MDFJXN03",
    person_type: "individual",
    nationality: "MX",
    tax_residence: "MX",
    identity_verified: true,
    address: FORM.address,
    birth_date: "1985-03-15",
  },
  w8ben: W8BEN,
  years: [2026, 2025],
  summary: SUMMARY,
};

test("the Tax Center's answer, validated whole", () => {
  const center = parseTaxCenter(CENTER);
  assert.ok(center);
  assert.equal(center.w8ben.current?.valid_until, "2029-12-31");
  assert.equal(center.summary.market.by_asset[1]?.treatment, "listed_shares");
  assert.deepEqual(center.years, [2026, 2025]);
  assert.ok(parseTaxCenter({ ...CENTER, w8ben: { ...W8BEN, status: "pending", current: null, history: [] } }));
  assert.ok(
    parseTaxCenter({
      ...CENTER,
      summary: { ...SUMMARY, isr: { ...SUMMARY.isr, estimated: null, not_estimated_reason: "no_rates", rates: null } },
    }),
    "a year without published rates has no estimate, and says why",
  );
  const market = SUMMARY.market;
  for (const bad of [
    { ...CENTER, years: [2025, 2026] },
    { ...CENTER, years: [] },
    { ...CENTER, w8ben: { ...W8BEN, status: "pending" } },
    { ...CENTER, w8ben: { ...W8BEN, can_certify: true, blocked_reason: "us_person" } },
    { ...CENTER, w8ben: { ...W8BEN, current: { ...FORM, not_us_person: false } } },
    { ...CENTER, w8ben: { ...W8BEN, current: { ...FORM, signature: "OTRA PERSONA" } } },
    { ...CENTER, w8ben: { ...W8BEN, current: { ...FORM, valid_until: "2029-06-30" } } },
    { ...CENTER, w8ben: { ...W8BEN, history: W8BEN.history.slice(1) } },
    { ...CENTER, w8ben: { ...W8BEN, us_dividend_rate: "100.00" } },
    { ...CENTER, profile: { ...CENTER.profile, rfc: "nope" } },
    { ...CENTER, summary: { ...SUMMARY, market: { ...market, net_result: "51.00000000" } } },
    { ...CENTER, summary: { ...SUMMARY, market: { ...market, gains: "201.00000000" } } },
    {
      ...CENTER,
      summary: { ...SUMMARY, isr: { ...SUMMARY.isr, estimated: { ...SUMMARY.isr.estimated, total: "23.46" } } },
    },
    { ...CENTER, summary: { ...SUMMARY, isr: { ...SUMMARY.isr, estimated: null } } },
    { ...CENTER, summary: { ...SUMMARY, isr: { ...SUMMARY.isr, withheld: "-1" } } },
    { ...CENTER, summary: { ...SUMMARY, isr: { ...SUMMARY.isr, withheld: "3.45205480" } } },
    { ...CENTER, summary: { ...SUMMARY, fixed_term: { ...SUMMARY.fixed_term, interest_net: "36.94000001" } } },
    { ...CENTER, summary: { ...SUMMARY, fixed_term: { ...SUMMARY.fixed_term, interest_net: undefined } } },
    {
      ...CENTER,
      summary: { ...SUMMARY, market: { ...market, by_asset: [{ ...market.by_asset[0], asset_class: "crypto" }] } },
    },
    { ...CENTER, summary: { ...SUMMARY, reference: "abc" } },
  ]) {
    assert.equal(parseTaxCenter(bad), null, JSON.stringify(bad).slice(0, 120));
  }
  assert.ok(parseW8benState(W8BEN), "what a certification answers");
});

test("allocated gold: its lines add up to its totals", () => {
  const gold = parseTaxCenter(CENTER)!.summary.gold;
  assert.equal(gold.by_reason.length, 7);
  assert.deepEqual(
    goldLines(gold, "disposition").map((l) => l.reason),
    ["sale", "spei_payment", "custody_fee", "transfer_out"],
  );
  assert.deepEqual(
    goldLines(gold, "acquisition").map((l) => l.reason),
    ["purchase", "transfer_in"],
  );
  assert.ok(hasGold(gold));
  assert.deepEqual(
    Object.entries(GOLD_REASON_EVENTS)
      .filter(([, event]) => event === "disposition")
      .map(([reason]) => reason),
    ["sale", "spei_payment", "custody_fee", "transfer_out"],
    "an enajenación: a sale, a SPEI payment, the custody fee in gold or a transfer sent",
  );
  const none = parseTaxCenter({ ...CENTER, summary: { ...SUMMARY, gold: NO_GOLD } })!.summary.gold;
  assert.ok(!hasGold(none), "a year without gold");
  assert.ok(hasGold({ ...none, holding_mg: "1.000" }), "gold held from an earlier year");

  const lines = GOLD.by_reason;
  const withLine = (i: number, change: Record<string, unknown>) => ({
    ...GOLD,
    by_reason: lines.map((l, j) => (j === i ? { ...l, ...change } : l)),
  });
  for (const [why, gold] of [
    ["no gold at all", undefined],
    ["another treatment", { ...GOLD, treatment: "listed_shares" }],
    ["another method", { ...GOLD, method: "fifo" }],
    ["a count that does not add up", { ...GOLD, acquisitions: 3 }],
    ["grams that do not add up", { ...GOLD, disposed_mg: "293.269" }],
    ["a cost that does not add up", { ...GOLD, acquisition_cost: "1235.01000000" }],
    [
      "proceeds that do not add up",
      { ...GOLD, proceeds: "708.68000000", net_result: "16.71153909", gains: "18.10821671" },
    ],
    ["an outflow cost that does not add up", { ...GOLD, outflow_cost: "23.59508917" }],
    ["a net result that is not proceeds less cost", { ...GOLD, net_result: "16.70153910" }],
    ["gains less losses that is not the net result", { ...GOLD, gains: "18.09821672" }],
    ["a cost without gold", { ...NO_GOLD, holding_cost: "1.00000000" }],
    ["an average cost without gold", { ...NO_GOLD, average_cost_per_gram: "2350.00000000" }],
    ["a reason in the wrong kind", withLine(0, { event: "disposition" })],
    ["an unknown reason", withLine(1, { reason: "gift" })],
    ["a disposition whose result is not its value less its cost", withLine(2, { net_result: "18.09821670" })],
    ["an acquisition that releases cost", withLine(0, { cost_basis: "1.00000000" })],
    ["an outflow with proceeds", withLine(6, { amount: "1.00000000" })],
    ["a line without gold", withLine(4, { mg: "0.000" })],
    ["a line of no lots", withLine(4, { count: 0 })],
    ["reasons out of order", { ...GOLD, by_reason: [lines[1], lines[0], ...lines.slice(2)] }],
    ["a reason twice", { ...GOLD, by_reason: [...lines, lines[6]] }],
    ["negative grams", { ...GOLD, holding_mg: "-1.000" }],
  ] as const) {
    assert.equal(parseTaxCenter({ ...CENTER, summary: { ...SUMMARY, gold } }), null, why);
  }
});

test("rates, countries and treatments in words", () => {
  assert.equal(formatRate("0.9000"), "0.90%");
  assert.equal(formatRate("0.5000"), "0.50%");
  assert.equal(formatRate("10.0000"), "10%");
  assert.equal(formatRate("30.00"), "30%");
  assert.equal(formatRate("0.125"), "0.125%");
  assert.equal(countryName("MX"), "México");
  assert.equal(countryName("US"), "Estados Unidos");
  assert.equal(
    treatmentLabel("listed_shares", parseTaxCenter(CENTER)!.summary.isr.rates),
    "Acciones listadas · 10% (art. 129 LISR)",
  );
  assert.equal(treatmentLabel("annual_return", null), "Se suma a tu declaración anual");
  assert.equal(validThrough("2029-12-31"), "Vigente hasta 31 dic 2029");
  assert.equal(formatTaxDate("2029-12-31"), "31 dic 2029");
  assert.equal(exportFileName(2026), "synthetic-capital-taxes-2026.csv");
});

test("the signature is compared as the server compares it", () => {
  assert.equal(normalizeSignature("  ana   rojas\tnúñez "), "ANA ROJAS NÚÑEZ");
  // Decomposed accents (NFD) are composed first.
  assert.ok(signatureMatches("Ana Rojas Núñez", "ANA ROJAS NÚÑEZ"));
  assert.ok(!signatureMatches("Ana Rojas", "ANA ROJAS NÚÑEZ"));
  assert.ok(!signatureMatches("", ""));
  assert.deepEqual(
    certificationRequest(" Ana Rojas Núñez ", { beneficialOwner: true, notUsPerson: true, treatyResident: true }),
    { beneficial_owner: true, not_us_person: true, treaty_resident: true, signature: "Ana Rojas Núñez" },
  );
});

test("RFC 4180: quoted fields, doubled quotes and CRLF", () => {
  assert.deepEqual(parseCsv('a,b,c\r\n1,"x, y","say ""hi"""\r\n'), [
    ["a", "b", "c"],
    ["1", "x, y", 'say "hi"'],
  ]);
  assert.deepEqual(
    parseCsv('a,"line\r\nbreak"\r\n'),
    [["a", "line\r\nbreak"]],
    "CRLF inside quotes stays in the field",
  );
  assert.deepEqual(parseCsv("a,,c\r\n"), [["a", "", "c"]]);
  for (const bad of ["a,b\r\nc,d", "a,b\nc,d\r\n", 'a,b"c\r\n', '"ab"c,d\r\n', '"open\r\n', "a\rb\r\n"]) {
    assert.equal(parseCsv(bad), null, JSON.stringify(bad));
  }
});

const ROW = (cells: Record<string, string>) => CSV_HEADER.map((c) => cells[c] ?? "");
const quote = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const csv = (rows: string[][]) => rows.map((r) => r.map(quote).join(",")).join("\r\n") + "\r\n";
const BASE = { ledger_hash: H("d"), date: "2026-11-23T16:24:05-06:00" };
// Allocated gold, as the server writes it: a purchase and a sale (a SPEI payment too) on their movement in pesos;
// the rest without pesos, the custody fee paid in gold with its value as the commission.
const GOLD_ROW = (type: string, cells: Record<string, string>) =>
  ROW({
    ...BASE,
    type,
    ticker: "XAU",
    asset_name: "Allocated gold, 999.9 (trust)",
    asset_class: "commodity",
    amount: "0.00",
    commission: "0.00",
    ...cells,
  });
const GOLD_ROWS = [
  GOLD_ROW("gold_buy", { reference: "XAU-00000001", quantity: "0.423414", price: "2361.75", amount: "-1000.00" }),
  GOLD_ROW("gold_transfer_in", { reference: "XAU-00000002", quantity: "0.10", price: "2350.00" }),
  GOLD_ROW("gold_sell", {
    reference: "XAU-00000003",
    quantity: "0.20",
    price: "2450.00",
    amount: "490.00",
    cost_basis: "471.90178329",
    realized_result: "18.09821671",
  }),
  GOLD_ROW("gold_sell", {
    reference: "XAU-00000004",
    quantity: "0.042768",
    price: "2338.25",
    amount: "100.00",
    cost_basis: "100.91147734",
    realized_result: "-0.91147734",
  }),
  GOLD_ROW("gold_custody_fee", {
    reference: "XAU-00000005",
    quantity: "0.0005",
    price: "2350.00",
    commission: "1.17",
    cost_basis: "1.17975446",
    realized_result: "-0.00975446",
  }),
  GOLD_ROW("gold_transfer_out", {
    reference: "XAU-00000006",
    quantity: "0.05",
    price: "2350.00",
    cost_basis: "117.97544582",
    realized_result: "-0.47544582",
  }),
  GOLD_ROW("gold_withdrawal", { reference: "XAU-00000007", quantity: "0.01", cost_basis: "23.59508916" }),
];
const EXPORT_ROWS = [
  [...CSV_HEADER],
  ROW({ ...BASE, type: "deposit", amount: "30000.00", balance: "30000.00", ledger_sequence: "1" }),
  ROW({
    ...BASE,
    type: "market_buy",
    reference: "CO-00000001",
    ticker: "STSLA",
    asset_name: "Synthetic Tesla, 1 share",
    amount: "-2000.00",
    commission: "0.00",
  }),
  ROW({
    ...BASE,
    type: "market_buy",
    reference: "CO-00000002",
    ticker: "AUG1",
    amount: "-1500.00",
    commission: "0.00",
  }),
  ROW({
    ...BASE,
    type: "market_sell",
    ticker: "STSLA",
    asset_name: "Synthetic Tesla, 1 share",
    amount: "1000.00",
    cost_basis: "800.00",
    realized_result: "200.00",
  }),
  ROW({
    ...BASE,
    type: "market_sell",
    ticker: "AUG1",
    amount: "600.00",
    cost_basis: "750.00",
    realized_result: "-150.00",
  }),
  ROW({ ...BASE, type: "to_fixed_term", reference: "MUTUO-1", amount: "-5000.00" }),
  ROW({
    ...BASE,
    type: "from_fixed_term",
    reference: "MUTUO-1",
    amount: "5033.48794521",
    interest: "36.94",
    isr_withheld: "3.45205479",
  }),
  ROW({ ...BASE, type: "to_fixed_term", reference: "MUTUO-2", amount: "-2000.00" }),
  ...GOLD_ROWS,
];

test("the export is reconciled with the summary before it is saved", () => {
  const summary = parseTaxCenter(CENTER)!.summary;
  const text = csv(EXPORT_ROWS);
  assert.ok(text.includes('"Synthetic Tesla, 1 share"'));
  assert.deepEqual(verifyExport(text, summary), { ok: true, rows: 15, goldRows: 7 });

  const changed = (i: number, cells: Record<string, string>) =>
    csv(EXPORT_ROWS.map((r, j) => (j === i ? CSV_HEADER.map((c, k) => cells[c] ?? r[k]!) : r)));
  const problem = (text: string) => {
    const r = verifyExport(text, summary);
    return r.ok ? null : r.problem;
  };
  assert.match(problem(changed(4, { realized_result: "201.00" })) ?? "", /resultado realizado/);
  assert.match(problem(changed(7, { interest: "36.95" })) ?? "", /intereses/);
  assert.match(problem(changed(7, { isr_withheld: "3.45205478" })) ?? "", /ISR retenido/);
  assert.match(problem(changed(7, { isr_withheld: "" })) ?? "", /ISR retenido/);
  assert.match(problem(changed(7, { isr_withheld: "3,45" })) ?? "", /no es un número/);
  assert.match(problem(changed(2, { amount: "-2000.01" })) ?? "", /compras o ventas/);
  assert.match(problem(changed(5, { type: "deposit" })) ?? "", /operaciones/);
  assert.match(problem(changed(1, { date: "2025-12-31T23:00:00-06:00" })) ?? "", /fuera de 2026/);
  assert.match(problem(changed(1, { amount: "1,000" })) ?? "", /no es un número/);
  assert.match(problem(csv([["date", "kind"], ...EXPORT_ROWS.slice(1)])) ?? "", /columnas/);
  assert.match(problem(text.slice(0, -2)) ?? "", /no es un CSV válido/);

  // Allocated gold: rows 9 to 15.
  const withoutGold = csv(EXPORT_ROWS.slice(0, 9));
  assert.match(problem(withoutGold) ?? "", /movimientos de oro/);
  const noGold = parseTaxCenter({ ...CENTER, summary: { ...SUMMARY, gold: NO_GOLD } })!.summary;
  assert.deepEqual(verifyExport(withoutGold, noGold), { ok: true, rows: 8, goldRows: 0 });
  assert.match(problem(changed(15, { type: "gold_deposit" })) ?? "", /movimientos de oro/);
  assert.match(problem(changed(9, { quantity: "0.423415" })) ?? "", /cantidades de oro/);
  assert.match(problem(changed(13, { quantity: "0.0006" })) ?? "", /cantidades de oro/);
  assert.match(problem(changed(9, { quantity: "" })) ?? "", /sin su cantidad/);
  assert.match(problem(changed(9, { quantity: "0,42" })) ?? "", /no es un número/);
  assert.match(problem(changed(9, { amount: "-1000.01" })) ?? "", /compras o ventas de oro/);
  assert.match(problem(changed(12, { amount: "100.01" })) ?? "", /compras o ventas de oro/);
  assert.match(problem(changed(13, { commission: "1.18" })) ?? "", /compras o ventas de oro/);
  assert.match(problem(changed(14, { cost_basis: "117.97544583" })) ?? "", /costo o resultado de oro/);
  assert.match(problem(changed(11, { realized_result: "18.09821672" })) ?? "", /costo o resultado de oro/);
  assert.match(problem(changed(15, { cost_basis: "23.59508917" })) ?? "", /costo o resultado de oro/);
  assert.match(problem(changed(15, { realized_result: "1.00" })) ?? "", /costo o resultado de oro/);
  assert.match(problem(changed(10, { cost_basis: "1.00" })) ?? "", /costo o resultado de oro/);
  assert.match(problem(changed(11, { type: "gold_gift" })) ?? "", /tipo desconocido/);
  // A gold sale is not a market trade: its result is not the market's.
  assert.match(problem(changed(11, { type: "market_sell" })) ?? "", /operaciones/);
});

test("the Constancia de Retenciones preview reads the summary", () => {
  const summary: TaxYearSummary = parseTaxCenter(CENTER)!.summary;
  assert.deepEqual(constanciaFigures(summary), {
    nominalInterest: "36.94000000",
    withheld: "3.45205479",
    netInterest: "33.48794521",
    listedGain: "200.00000000",
    listedLoss: "0",
    otherResult: "-150.00000000",
    estimatedTotal: "20.00",
  });
  const loss = {
    ...summary,
    market: { ...summary.market, by_asset: summary.market.by_asset.map((a) => ({ ...a, net_result: "-80.00000000" })) },
  };
  assert.equal(constanciaFigures(loss).listedLoss, "80.00000000");
});

test("no tax wording would tip off a client under review", () => {
  const TIP_OFF =
    /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/i;
  for (const words of [
    ...Object.values(W8BEN_STATUS_LABELS),
    ...Object.values(W8BEN_BLOCK_MESSAGES),
    ...Object.values(ASSET_CLASS_LABELS),
    treatmentLabel("annual_return", null),
    treatmentLabel("listed_shares", null),
    ...Object.values(GOLD_REASON_LABELS),
    ...Object.values(GOLD_REASON_BASIS),
    ...Object.values(GOLD_EVENT_LABELS),
  ]) {
    assert.doesNotMatch(words, TIP_OFF, words);
  }
});
