/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

import { dayBefore, formatMexicoCity, mexicoCityDay, utcTitle } from "./time.ts";

/** 19:19:04 on December 30 in Mexico City; already the 31st in UTC. */
const AT = "2026-12-31T01:19:04.123456Z";

test("an instant reads in Mexico City, whatever the browser's zone", () => {
  assert.equal(formatMexicoCity(AT), "30 dic 2026, 19:19\u00a0CDMX");
  assert.equal(formatMexicoCity(AT, "exact"), "30 dic 2026, 19:19:04\u00a0CDMX");
  assert.equal(formatMexicoCity(AT, "short"), "30 dic, 19:19\u00a0CDMX");
  assert.equal(formatMexicoCity(AT, "date"), "30 dic 2026");
  assert.equal(formatMexicoCity(AT, "longDate"), "30 de diciembre de 2026");
  assert.equal(formatMexicoCity(AT, "time"), "19:19:04\u00a0CDMX");
  assert.equal(formatMexicoCity(Date.parse(AT), "clock"), "19:19\u00a0CDMX");
  // Where the column or the sentence already says whose time it is.
  assert.equal(formatMexicoCity(AT, "clock", { label: false }), "19:19");
  assert.equal(formatMexicoCity("not a date"), "—");
});

test("the title gives the same instant in UTC", () => {
  assert.equal(utcTitle(AT), "2026-12-31 01:19:04 UTC");
  assert.equal(utcTitle("not a date"), "—");
});

test("days are Mexico City's", () => {
  assert.equal(mexicoCityDay(AT), "2026-12-30");
  assert.equal(mexicoCityDay("2026-12-31T06:00:00Z"), "2026-12-31");
  assert.equal(dayBefore("2027-01-01"), "2026-12-31");
});

test("no screen formats a time in the browser's own zone", () => {
  // Market candles keep the exchange-style local axis (a prototype module, off by default).
  const allowed = new Set(["lib/candles.ts", "lib/time.ts"]);
  const root = new URL("../", import.meta.url);
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || /\.test\.ts$/.test(file) || allowed.has(file)) continue;
    const source = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(source, /toLocale(Date|Time)String/, file);
    for (const [call] of source.matchAll(/new Intl\.DateTimeFormat\([^;]*?\}\)/gs)) {
      assert.match(call, /timeZone: "UTC"/, `${file}: a calendar date says UTC; an instant goes through lib/time.ts`);
    }
  }
});
