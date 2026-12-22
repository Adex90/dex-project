// The settlement-cutoff countdown (src/lib/cutoff.ts), the swap-against-oracle check (src/lib/oracleCheck.ts) and the
// wallet's chain-following rescans (src/lib/chainFollow.ts). Run: npm run test:unit
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { followStep, FOLLOW_TRIES, type FollowMark } from "../src/lib/chainFollow";
import { CUTOFF_SEC, mmss, nextCutoff, toCutoff, utcClock } from "../src/lib/cutoff";
import { duration } from "../src/lib/format";
import { compareToOracle, edgePct, isFresh, signedEdgePct, spotGap } from "../src/lib/oracleCheck";

const WAD = 10n ** 18n;
const utc = (h: number, m: number, s: number): number => Date.UTC(2026, 11, 8, h, m, s) / 1000;

// ------------------------------------------------------------------------------------------ cutoff countdown

test("the next cutoff is the next UTC quarter-hour", () => {
  assert.equal(nextCutoff(utc(14, 29, 30)), utc(14, 30, 0));
  assert.equal(mmss(toCutoff(utc(14, 29, 30))), "00:30");
  assert.equal(utcClock(nextCutoff(utc(14, 29, 30))), "14:30 UTC");
  assert.equal(mmss(toCutoff(utc(14, 30, 1))), "14:59");
  assert.equal(mmss(toCutoff(utc(14, 37, 18))), "07:42");
  // across midnight
  assert.equal(nextCutoff(utc(23, 50, 0)), Date.UTC(2026, 11, 9, 0, 0, 0) / 1000);
  assert.equal(utcClock(nextCutoff(utc(23, 50, 0))), "00:00 UTC");
});

test("a cutoff falling on this second is the next one: the countdown reads 00:00, then 14:59", () => {
  assert.equal(nextCutoff(utc(9, 45, 0)), utc(9, 45, 0));
  assert.equal(mmss(toCutoff(utc(9, 45, 0))), "00:00");
  assert.equal(mmss(toCutoff(utc(9, 45, 1))), "14:59");
});

test("every second of an hour counts down to :00, :15, :30 or :45, within 15 minutes", () => {
  const start = utc(5, 0, 0);
  for (let t = start; t < start + 3600; t++) {
    const next = new Date(nextCutoff(t) * 1000);
    assert.ok([0, 15, 30, 45].includes(next.getUTCMinutes()) && next.getUTCSeconds() === 0, `at ${t}`);
    const left = toCutoff(t);
    assert.ok(left >= 0 && left < CUTOFF_SEC, `at ${t}: ${left}`);
  }
});

test("mm:ss", () => {
  assert.equal(mmss(0), "00:00");
  assert.equal(mmss(59), "00:59");
  assert.equal(mmss(60), "01:00");
  assert.equal(mmss(899), "14:59");
  assert.equal(mmss(3600), "60:00");
  assert.equal(mmss(7.9), "00:07");
  assert.equal(mmss(-5), "00:00");
});

// ------------------------------------------------------------------------------------------ swap vs oracle

/** DarkPool.settleBatch's value check ([audit C-1]): true = revert ValueLeak. */
const valueLeak = (in0: bigint, in1: bigint, out0: bigint, out1: bigint, p: bigint): boolean => in0 * p + in1 * WAD < out0 * p + out1 * WAD;

/** DarkPool.getAmountOut: the exact-in curve quote, rounded down. */
const amountOut = (x: bigint, y: bigint, amountIn: bigint, zeroForOne: boolean): bigint =>
  zeroForOne ? (y * amountIn) / (x + amountIn) : (x * amountIn) / (y + amountIn);

test("a swap leaks exactly when settleBatch would revert ValueLeak on it alone", () => {
  let seed = 7n;
  const rnd = (bits: bigint): bigint => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    return (seed % 2n ** bits) + 1n;
  };
  for (let n = 0; n < 2000; n++) {
    const dir = (n % 2) as 0 | 1;
    const amountIn = rnd(90n);
    const out = rnd(90n);
    const p = rnd(79n); // up to MAX_PRICE = 1e24 < 2^80
    const c = compareToOracle(dir, amountIn, out, p)!;
    const leak = dir === 0 ? valueLeak(amountIn, 0n, 0n, out, p) : valueLeak(0n, amountIn, out, 0n, p);
    assert.equal(c.leaks, leak, `dir ${dir} in ${amountIn} out ${out} P ${p}`);
    assert.equal(c.sign > 0, leak);
  }
});

test("the boundary: level with the oracle settles, one wei more does not", () => {
  const p = 3_000n * WAD;
  // selling 1 token0 for exactly 3,000 token1 at an oracle of 3,000
  const level0 = compareToOracle(0, WAD, 3_000n * WAD, p)!;
  assert.deepEqual([level0.leaks, level0.sign, edgePct(level0)], [false, 0, "0.00%"]);
  const over0 = compareToOracle(0, WAD, 3_000n * WAD + 1n, p)!;
  assert.deepEqual([over0.leaks, over0.sign, edgePct(over0), signedEdgePct(over0)], [true, 1, "<0.01%", "+<0.01%"]);
  // selling 3,000 token1 for exactly 1 token0
  const level1 = compareToOracle(1, 3_000n * WAD, WAD, p)!;
  assert.deepEqual([level1.leaks, level1.sign], [false, 0]);
  const over1 = compareToOracle(1, 3_000n * WAD, WAD + 1n, p)!;
  assert.deepEqual([over1.leaks, over1.sign], [true, 1]);
  assert.equal(compareToOracle(1, 3_000n * WAD, WAD - 1n, p)!.sign, -1);
});

test("on the curve: a pool level with the oracle settles; one priced 1% in the trader's favour does not", () => {
  const x = 1_000_000n * WAD;
  const y = 2_000_000n * WAD; // spot 2 token1 per token0
  const a = 10n * WAD;
  const sell0 = amountOut(x, y, a, true);
  const buy0 = amountOut(x, y, 20n * WAD, false);

  // oracle == spot: the curve's price impact is the trader's cost, so neither direction leaks
  const atSpot = compareToOracle(0, a, sell0, 2n * WAD)!;
  assert.equal(atSpot.leaks, false);
  assert.ok(atSpot.edgeBps < 0 && atSpot.edgeBps > -1, `${atSpot.edgeBps}`); // −0.001%: impact of 10 in 1M
  assert.equal(signedEdgePct(atSpot), "−<0.01%");
  assert.equal(compareToOracle(1, 20n * WAD, buy0, 2n * WAD)!.leaks, false);

  // the oracle 1% below spot: selling token0 here pays above the oracle (leak); buying token0 does not
  const low = (2n * WAD * 99n) / 100n;
  const c = compareToOracle(0, a, sell0, low)!;
  assert.equal(c.leaks, true);
  assert.equal(edgePct(c), "1.01%");
  assert.equal(c.price, (sell0 * WAD) / a);
  assert.equal(compareToOracle(1, 20n * WAD, buy0, low)!.leaks, false);

  // the oracle 1% above spot: now buying token0 is the leak
  const high = (2n * WAD * 101n) / 100n;
  assert.equal(compareToOracle(1, 20n * WAD, buy0, high)!.leaks, true);
  assert.equal(compareToOracle(0, a, sell0, high)!.leaks, false);
  assert.equal(signedEdgePct(compareToOracle(0, a, sell0, high)!), "−0.99%");
});

test("nothing to compare: no amount, no quote or no price", () => {
  assert.equal(compareToOracle(0, 0n, WAD, WAD), undefined);
  assert.equal(compareToOracle(0, WAD, 0n, WAD), undefined);
  assert.equal(compareToOracle(1, WAD, WAD, 0n), undefined);
});

test("the pool's gap to the oracle: signed, in value, nothing without both prices", () => {
  const gap = (spot: bigint, oracle: bigint) => {
    const g = spotGap(spot, oracle);
    return g && signedEdgePct(g);
  };
  assert.equal(gap((202n * WAD) / 100n, 2n * WAD), "+1.00%");
  assert.equal(gap((199n * WAD) / 100n, 2n * WAD), "−0.50%");
  assert.equal(gap(2n * WAD, 2n * WAD), "0.00%");
  assert.equal(gap(2n * WAD + 1n, 2n * WAD), "+<0.01%", "a gap below the last digit still shows its side");
  assert.equal(gap(2n * WAD, 0n), undefined, "no price published yet");
  assert.equal(gap(0n, 2n * WAD), undefined);
});

test("freshness mirrors DarkPool._freshPrice", () => {
  const now = 1_800_000_000;
  const max = 10n ** 24n;
  assert.equal(isFresh(WAD, now - 60, now, 60, max), true); // exactly MAX_ORACLE_AGE old
  assert.equal(isFresh(WAD, now - 61, now, 60, max), false);
  assert.equal(isFresh(0n, now, now, 60, max), false); // never published: (0, 0)
  assert.equal(isFresh(0n, 0, now, 60, max), false);
  assert.equal(isFresh(max, now, now, 60, max), true);
  assert.equal(isFresh(max + 1n, now, now, 60, max), false);
  assert.equal(isFresh(WAD, now + 2, now, 60, max), true); // reads straddling a block: age 0, not "from the future"
});

test("ages read in one rounded unit", () => {
  assert.equal(duration(45), "45 s");
  assert.equal(duration(240), "4 min");
  assert.equal(duration(3 * 3600), "3 h");
  assert.equal(duration(5 * 86_400), "5 d");
});

// ------------------------------------------------------------------------------------------ following the chain

test("in step with the chain: no rescan", () => {
  assert.deepEqual(followStep(5n, 5n, undefined), { rescan: false, mark: undefined });
  assert.deepEqual(followStep(5n, 5n, { root: 9n, tries: 2 }), { rescan: false, mark: undefined });
});

test("the root moved: rescan; still behind, retry a bounded number of times; a new root starts over", () => {
  let mark: FollowMark | undefined;
  let rescans = 0;
  for (let i = 0; i < 10; i++) {
    const s = followStep(7n, 5n, mark); // the chain is at 7, every rescan ends at 5 (a missed event)
    mark = s.mark;
    if (s.rescan) rescans++;
  }
  assert.equal(rescans, FOLLOW_TRIES);
  assert.deepEqual(mark, { root: 7n, tries: FOLLOW_TRIES });
  // the next batch lands: the count starts over
  assert.deepEqual(followStep(8n, 5n, mark), { rescan: true, mark: { root: 8n, tries: 1 } });
});

test("a lagging RPC: the retry on the next check brings the batch in", () => {
  // a batch lands (root 2); the first rescan reads a head before it and ends at root 1, the retry catches up
  const local = [1n, 1n, 2n];
  let mark: FollowMark | undefined;
  const scans: bigint[] = [];
  for (const l of local) {
    const s = followStep(2n, l, mark);
    mark = s.mark;
    if (s.rescan) scans.push(l);
  }
  assert.deepEqual(scans, [1n, 1n]);
  assert.equal(mark, undefined); // caught up: nothing to remember
});
