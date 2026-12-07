/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  calendarPath,
  countByType,
  daysUntil,
  eventsFor,
  groupByMonth,
  parseCalendar,
  scopeFromQuery,
  whenLabel,
} from "./calendar.ts";

const cetes = {
  id: "0a000000-0000-4000-8000-000000000001",
  date: "2026-12-03",
  type: "MATURITY",
  ticker: "CETES28",
  asset_name: "CETES, 28 days",
  title: "28-day CETES weekly maturity",
  detail: "A weekly series of 28-day CETES matures at its face value.",
  estimated_yield_pct: "7.2500",
  estimated_amount_mxn: null,
  confirmed: true,
  source: "market",
  held: true,
  watched: false,
  contract_folio: null,
};

const plazo = {
  id: "fixed-term-12",
  date: "2026-12-30",
  type: "MATURITY",
  ticker: null,
  asset_name: null,
  title: "Fixed-term #12 matures",
  detail: "28 days at 4.5% a year on 5000.00 MXN.",
  estimated_yield_pct: "4.5000",
  estimated_amount_mxn: "5017.50000000",
  confirmed: true,
  source: "fixed_term",
  held: true,
  watched: false,
  contract_folio: 12,
};

const tesla = {
  ...cetes,
  id: "0a000000-0000-4000-8000-000000000002",
  date: "2027-01-27",
  type: "QUARTERLY_REPORT",
  ticker: "STSLA",
  asset_name: "Synthetic Tesla, 1 share",
  title: "Tesla Q4 2026 earnings",
  estimated_yield_pct: null,
  confirmed: false,
  held: false,
  watched: true,
};

const calendar = {
  scope: "ALL",
  from: "2026-12-02",
  until: "2027-06-03",
  events: [cetes, plazo, tesla],
  as_of: "2026-12-02T18:00:00Z",
};

test("the calendar is read whole: market events name their asset, fixed terms their contract", () => {
  assert.deepEqual(parseCalendar(calendar), calendar);
  for (const bad of [
    { ...calendar, scope: "MINE" },
    { ...calendar, events: [tesla, cetes] }, // out of order
    { ...calendar, events: [{ ...cetes, date: "2026-12-01" }] }, // before the window
    { ...calendar, events: [{ ...cetes, type: "SPLIT" }] },
    { ...calendar, events: [{ ...cetes, ticker: null }] },
    { ...calendar, events: [{ ...cetes, contract_folio: 3 }] },
    { ...calendar, events: [{ ...plazo, ticker: "CETES28" }] },
    { ...calendar, events: [{ ...plazo, contract_folio: null }] },
    { ...calendar, events: [{ ...cetes, estimated_yield_pct: 7.25 }] },
    { ...calendar, events: [{ ...cetes, date: "2026-13-03" }] },
    { ...calendar, events: [{ ...cetes, title: " " }] },
    { ...calendar, from: "2027-07-01" },
  ]) {
    assert.equal(parseCalendar(bad), null, JSON.stringify(bad).slice(0, 120));
  }
});

test("grouped by month and day, in the order they come, with no time zone in the way", () => {
  const months = groupByMonth([cetes, { ...cetes, id: "x", ticker: "SCT28" }, plazo, tesla] as never);
  assert.deepEqual(
    months.map((m) => [m.key, m.title, m.days.map((d) => `${d.label}:${d.events.length}`)]),
    [
      ["2026-12", "December 2026", ["Thu 3:2", "Wed 30:1"]],
      ["2027-01", "January 2027", ["Wed 27:1"]],
    ],
  );
});

test("when, counts, scope and paths", () => {
  assert.equal(daysUntil("2026-12-03", "2026-12-02"), 1);
  assert.equal(whenLabel("2026-12-02", "2026-12-02"), "Today");
  assert.equal(whenLabel("2026-12-03", "2026-12-02"), "Tomorrow");
  assert.equal(whenLabel("2027-01-27", "2026-12-02"), "In 56 days");
  assert.deepEqual(countByType([cetes, plazo, tesla] as never), {
    DIVIDEND: 0,
    QUARTERLY_REPORT: 1,
    MATURITY: 2,
    COUPON: 0,
  });
  assert.equal(scopeFromQuery("MY_PORTFOLIO"), "MY_PORTFOLIO");
  assert.equal(scopeFromQuery("mine"), "ALL");
  assert.equal(scopeFromQuery(null), "ALL");
  const later = { ...tesla, id: "y", date: "2027-04-21", title: "Tesla Q1 2027 earnings" };
  assert.deepEqual(
    eventsFor([cetes, plazo, tesla, later] as never, "STSLA").map((e) => e.title),
    ["Tesla Q4 2026 earnings", "Tesla Q1 2027 earnings"],
  );
  assert.deepEqual(eventsFor([cetes, plazo, tesla, later] as never, "STSLA", 1).length, 1);
  assert.deepEqual(eventsFor([cetes, plazo] as never, "AUG1"), []);
  assert.equal(calendarPath(), "/dashboard/calendar");
  assert.equal(calendarPath("MY_PORTFOLIO"), "/dashboard/calendar?scope=MY_PORTFOLIO");
});
