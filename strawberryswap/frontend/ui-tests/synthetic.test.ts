// The synthetic markets' simulated index and capped payoff (src/lib/synthetic.ts). Run: npm run test:unit
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  change24h,
  exposureUnits,
  fmtSigned,
  indexHistory,
  indexPrice,
  payoffBounds,
  positionValue,
  SYNTH_MARKETS,
  synthMarket,
} from "../src/lib/synthetic";

const T0 = 1_796_000_000; // a fixed instant, so the test is reproducible

test("the simulated index is a pure function of the market and the time", () => {
  for (const m of SYNTH_MARKETS) {
    assert.equal(indexPrice(m, T0), indexPrice(m, T0));
    assert.ok(Number.isFinite(indexPrice(m, T0)) && indexPrice(m, T0) > 0);
  }
  assert.notEqual(indexPrice(synthMarket("SPY")!, T0) / 571, indexPrice(synthMarket("QQQ")!, T0) / 493, "markets move independently");
});

test("the index stays within its bounded band around the base, and moves continuously", () => {
  for (const m of SYNTH_MARKETS) {
    const lo = m.base * Math.exp(-m.vol * 3.8);
    const hi = m.base * Math.exp(m.vol * 3.8);
    for (let t = T0 - 60 * 86_400; t <= T0; t += 3_600) {
      const p = indexPrice(m, t);
      assert.ok(p >= lo && p <= hi, `${m.symbol} at ${t}: ${p} outside [${lo}, ${hi}]`);
    }
    for (let t = T0; t < T0 + 600; t += 1) {
      const step = Math.abs(indexPrice(m, t + 1) / indexPrice(m, t) - 1);
      assert.ok(step < 0.001, `${m.symbol} jumped ${step} in one second`);
    }
  }
});

test("history is strictly increasing in time, ends at now and agrees with the live index", () => {
  const m = synthMarket("NVDA")!;
  const h = indexHistory(m, T0);
  assert.ok(h.length > 5_000 && h.length < 8_000, `length ${h.length}`);
  for (let i = 1; i < h.length; i++) assert.ok(h[i]!.time > h[i - 1]!.time);
  assert.equal(h.at(-1)!.time, T0);
  assert.equal(h.at(-1)!.price, indexPrice(m, T0));
  assert.ok(h[0]!.time >= T0 - 30 * 86_400);
  assert.ok(Number.isFinite(change24h(m, T0)));
});

test("a side is worth between 0 and twice its collateral: long caps at 2x entry, short is 0 there", () => {
  const C = 1_000;
  const E = 120;
  assert.equal(positionValue("long", C, E, E), C);
  assert.equal(positionValue("short", C, E, E), C);
  assert.equal(positionValue("long", C, E, 2 * E), 2 * C);
  assert.equal(positionValue("long", C, E, 3 * E), 2 * C, "the long's gain is capped");
  assert.equal(positionValue("long", C, E, 0), 0);
  assert.equal(positionValue("short", C, E, 2 * E), 0);
  assert.equal(positionValue("short", C, E, 3 * E), 0, "the short never goes below 0");
  assert.equal(positionValue("short", C, E, 0), 2 * C);
  assert.ok(Math.abs(positionValue("long", C, E, 132) - 1_100) < 1e-9, "+10 % index, +10 % value (1x)");
  assert.ok(Math.abs(positionValue("short", C, E, 132) - 900) < 1e-9);
  for (let p = 0; p <= 4 * E; p += 7) {
    const sum = positionValue("long", C, E, p) + positionValue("short", C, E, p);
    assert.ok(Math.abs(sum - 2 * C) < 1e-9, "the pair is fully funded at every index");
  }
  assert.deepEqual(payoffBounds(C, E), { minValue: 0, maxValue: 2 * C, indexLow: 0, indexCap: 2 * E });
  assert.ok(Math.abs(exposureUnits(C, E) - C / E) < 1e-12);
  assert.equal(positionValue("long", C, 0, 100), 0, "a zero entry never divides");
});

test("signed figures use a true minus sign", () => {
  assert.equal(fmtSigned(12.345), "+12.35");
  assert.equal(fmtSigned(-1_234.5), "−1,234.50");
  assert.equal(fmtSigned(0), "0.00");
  assert.equal(fmtSigned(0.004), "0.00", "rounds to zero: no sign");
  assert.equal(fmtSigned(-0.004), "0.00");
  assert.equal(fmtSigned(0.005), "+0.01");
});
