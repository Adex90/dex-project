// Adversarial tests for the BatchSwap circuit (N = 4). A violated constraint => no witness => no proof.
import * as snarkjs from "snarkjs";
import { init, Tree, stringify, FIELD, rand } from "./lib.mjs";
import { keccak256, toBytes } from "viem";
import { intentNote, buildBatchInput, clear, maskAmount, unmask, withinSlip, WAD, BPS, FEE_BPS } from "./batch.lib.mjs";

const N = Number(process.env.BATCH_N ?? 4);
const WASM = process.env.BATCH_WASM ?? `build/batch_swap_n${N}/main_n${N}_js/main_n${N}.wasm`;
let pass = 0, fail = 0;
const run = (i) => snarkjs.wtns.calculate(stringify(i), WASM, { type: "mem" });
const accepts = async (n, i) => { try { await run(i); pass++; console.log("  ok   accepts ", n); } catch (e) { fail++; console.log("  FAIL accepts ", n, String(e.message).split("\n")[0]); } };
const rejects = async (n, i) => {
  try { await run(i); fail++; console.log("  FAIL rejects ", n, "(ACCEPTED!)"); }
  catch (e) {
    // only a violated CONSTRAINT counts as a rejection; I/O or JS errors must never masquerade as one
    if (!/Assert Failed|Error in template/.test(String(e.message))) { fail++; console.log("  FAIL rejects ", n, "-> not a constraint failure:", String(e.message).split("\n")[0]); return; }
    pass++; const m = String(e.message).match(/template (\w+?)_\d+ line: (\d+)/); console.log("  ok   rejects ", n.padEnd(58), m ? `[${m[1]}:${m[2]}]` : "");
  }
};

const h = await init();
const E = 10n ** 18n;
const X = 3_000_000n * E, Y = 6_000_000n * E;     // effective reserves, spot 2.0
const NOW = 1_800_000_000n, FUTURE = NOW + 3600n, PAST = NOW - 3600n;

// ---- a tree holding intent notes (and one ordinary note) for several users
const tree = new Tree(h);
const mk = (o) => { const n = intentNote(h, { destPubKey: rand(), refundPubKey: rand(), destBlinding: rand(), minOut: 0n, deadline: FUTURE, ...o }); n.index = tree.insert(n.commitment); return n; };
const sell0a = mk({ dir: 0, value: 1_000n * E, minOut: 1_900n * E });     // sells 1000 token0, wants >= 1900 token1
const sell0b = mk({ dir: 0, value: 250n * E });
const sell1a = mk({ dir: 1, value: 800n * E, minOut: 390n * E });         // sells 800 token1, wants >= 390 token0
const sell1b = mk({ dir: 1, value: 40n * E });
const expired = mk({ dir: 0, value: 77n * E, deadline: PAST });           // refundable
const tooTight = mk({ dir: 0, value: 100n * E, minOut: 250n * E });       // wants 250 token1 for 100 token0 (price 2.5): infeasible
const item = (n, mode = "swap") => ({ mode, note: n, index: n.index });
// The floor is 1 here, so that a case about one swap fails for its own reason; the floor has its cases further down.
const B = (items, o = {}) => buildBatchInput(h, tree, items, { X, Y, tNow: NOW, N, minSwaps: 1n, ...o });

console.log("positive");
await accepts("one swap, one direction", B([item(sell0a)]));
await accepts("two opposite swaps (partial netting)", B([item(sell0a), item(sell1a)]));
await accepts("four swaps, mixed directions", B([item(sell0a), item(sell0b), item(sell1a), item(sell1b)]));
await accepts("swap + refund of an expired intent", B([item(sell0a), item(expired, "refund")]));
await accepts("refund only: nets are zero, price untouched", B([item(expired, "refund")]));
await accepts("empty batch (all padding)", B([]));
{ const c = clear(X, Y, [sell0a, sell1a].map((n) => ({ dir: n.dir, value: n.value })));
  console.log(`       example: clearing price ${Number(c.pLo) / 1e18}, user payouts ${c.out.map((x) => Number(x.net / (E / 1000n)) / 1000)}, net in0/out1 = ${c.netIn0}/${c.netOut1}, fee ${c.feeOut1}`); }

console.log("negative");
{ const g = B([item(sell0a)]); g.outValue[0] = BigInt(g.outValue[0]) + 1n;     await rejects("payout inflated by 1 wei", g); }
{ const g = B([item(sell0a)]); g.outValue[0] = BigInt(g.outValue[0]) - 1n;     await rejects("payout skimmed by 1 wei (underpaying the user)", g); }
{ const g = B([item(tooTight)]);                                               await rejects("minOut not met (user's limit price violated)", g); }
{ const g = B([item(sell0a)]); g.pLo = BigInt(g.pLo) + 1n;                     await rejects("clearing price off by 1 (not the curve price)", g); }
{ const g = B([item(sell0a), item(sell1a)]); g.pRem = BigInt(g.pRem) + 1n;      await rejects("price remainder forged", g); }
// A smarter attacker keeps every equation consistent by shifting the remainder. Only the `rem < den` and
// `pRem < D` bounds stop these; mutation testing showed no earlier case exercised them.
await rejects("payout skimmed by 1 wei WITH a consistent remainder (rem += den)", B([item(sell0a), item(sell1a)], { adv: { skim: 0 } }));
await rejects("token1 payout skimmed with a consistent remainder", B([item(sell0a), item(sell1a)], { adv: { skim: 1 } }));
await rejects("clearing price understated by 1 with a consistent remainder", B([item(sell0a), item(sell1a)], { adv: { pLoDelta: 1n } }));
await rejects("clearing price understated by 10^6 (a larger, profitable skew)", B([item(sell0a), item(sell1a)], { adv: { pLoDelta: 1_000_000n } }));
{ const g = B([item(sell0a)], { tNow: Number(FUTURE) + 1 });                    await rejects("swap executed after its deadline", g); }
{ const g = B([item(sell0a, "refund")]);                                        await rejects("refund requested before the deadline", g); }
{ const g = B([item(sell0a)]); g.commitment[0] = (BigInt(g.commitment[0]) + 1n).toString(); await rejects("output commitment redirected", g); }
{ const g = B([item(sell0a)]); g.nullifier[0] = (BigInt(g.nullifier[0]) + 1n).toString();   await rejects("forged nullifier", g); }
{ // Phase-8 audit H-7: the nullifier key used to be a PUBLIC constant, so anyone could recompute every intent's
  // nullifier from NoteInserted events and link each batch slot to the transaction that created it.
  const publicKey = BigInt(keccak256(toBytes("StrawberrySwap.batch.nullifierKey"))) % FIELD;
  const g = B([item(sell0a)]); g.nullifier[0] = h(sell0a.commitment, BigInt(sell0a.index), publicKey).toString();
  await rejects("H-7: nullifier derivable from public data (old public key)", g); }
{ const g = B([item(sell0a)]); g.netIn0 = BigInt(g.netIn0) + 1n;                await rejects("net flow overstated (public)", g); }
{ const g = B([item(sell0a), item(sell1a)]); g.netIn1 = 1n; g.netOut1 = 1n;     await rejects("both netIn and netOut non-zero for one asset", g); }
{ const g = B([item(sell0a, "refund"), item(expired, "refund")]); g.isSwap[0] = 1n; await rejects("slot flagged swap AND refund", g); }
{ const g = B([item(sell0a)]); g.isSwap[0] = 2n;                                await rejects("non-boolean mode flag", g); }
{ const g = B([item(sell0a)]); g.nullifier[1] = 5n;                             await rejects("padding slot with a non-zero nullifier", g); }
{ const g = B([item(sell0a)]); g.commitment[2] = 5n;                            await rejects("padding slot with a non-zero commitment", g); }
{ // spend an intent that was never inserted
  const ghost = intentNote(h, { dir: 0, value: 5_000n * E, destPubKey: rand(), refundPubKey: rand(), destBlinding: rand(), minOut: 0n, deadline: FUTURE });
  ghost.index = 0; await rejects("intent note that is not in the tree", B([item(ghost)])); }
{ // an ordinary user-owned note is not an intent note (pubKey != BATCH_PUBKEY)
  const user = rand(); const cm = h(0n, 500n * E, h(user), rand()); const idx = tree.insert(cm);
  const fake = intentNote(h, { dir: 0, value: 500n * E, destPubKey: rand(), refundPubKey: rand(), destBlinding: rand(), minOut: 0n, deadline: FUTURE });
  fake.commitment = cm; fake.index = idx; await rejects("ordinary note passed off as an intent note", B([item(fake)])); }
{ const g = B([item(sell0a)]); g.value[0] = BigInt(g.value[0]) + 1n;           await rejects("note value tampered", g); }
{ const g = B([item(sell0a)]); g.destPubKey[0] = rand().toString();            await rejects("destination changed after the user committed", g); }
{ const g = B([item(sell0a)]); g.minOut[0] = 0n;                               await rejects("minOut lowered after the user committed", g); }
{ const g = B([item(expired, "refund")]); g.refundPubKey[0] = rand().toString(); await rejects("refund redirected to another key", g); }
{ // token1 seller paid with the pool-UNFAVOURABLE price (pLo instead of pHi)
  const g = B([item(sell0a), item(sell1a)]); const v = BigInt(g.value[1]); const c = clear(X, Y, [sell0a, sell1a].map((n) => ({ dir: n.dir, value: n.value })));
  const o = (v * WAD) / c.pLo; g.outValue[1] = o; g.rem[1] = (v * WAD) % c.pLo; await rejects("token1 payout rounded in the user's favour (pLo)", g); }
{ const g = B([item(sell0a), item(sell1a)]); g.isSwap[1] = 0n; g.isRefund[1] = 0n; await rejects("aggregator silently drops an intent (nets must change)", g); }
{ const big = mk({ dir: 0, value: 1n << 112n }); await rejects("value >= 2^112 (range)", B([item(big)])); }
{ const g = B([item(sell0a), item(sell1a)]); g.X = BigInt(g.X) + 1n;           await rejects("public X differs from the reserve the price was computed on", g); }
{ const g = B([item(sell0a), item(sell1a)]); g.Y = BigInt(g.Y) + 1n;           await rejects("public Y differs from the reserve the price was computed on", g); }
{ // drop an intent CONSISTENTLY (flags + public nullifier/commitment zeroed) but keep the original nets
  const g = B([item(sell0a), item(sell1a)]); g.isSwap[1] = 0n; g.nullifier[1] = 0n; g.commitment[1] = 0n;
  await rejects("consistently dropped intent but original net flow kept", g); }

console.log("v2: the floor [M-6]");
const two = [item(sell0a), item(sell1a)];
await accepts("two swaps with a floor of 2", B(two, { minSwaps: 2n }));
await accepts("refund only, whatever the floor", B([item(expired, "refund")], { minSwaps: 2n }));
await rejects("one swap with a floor of 2", B([item(sell0a)], { minSwaps: 2n }));
await rejects("one swap and one refund with a floor of 2", B([item(sell0a), item(expired, "refund")], { minSwaps: 2n }));
await rejects("two swaps with a floor of 3", B(two, { minSwaps: 3n }));
{ const g = B(two); g.P = 0n;                                                  await rejects("swaps without the oracle's price", g); }
{ const g = B([item(expired, "refund")]); g.P = WAD;                           await rejects("a price in a batch without swaps", g); }

console.log("v2: the bound against the oracle [P-9]");
{ // the exact bound of each side: at it, accepted; with the oracle one step further, rejected
  const slip = 100n;
  const s0 = mk({ dir: 0, value: 1_000n * E, maxSlipBps: slip }), s1 = mk({ dir: 1, value: 800n * E, maxSlipBps: slip });
  const c = clear(X, Y, [s0, s1]);
  const p0 = (c.out[0].net * WAD * BPS) / (s0.value * (BPS - slip));             // highest price token0's seller accepts
  const q = s1.value * WAD * (BPS - slip), d = c.out[1].net * BPS, p1 = (q + d - 1n) / d; // lowest for token1's
  if (!withinSlip(s0, c.out[0].net, p0) || withinSlip(s0, c.out[0].net, p0 + 1n) || !withinSlip(s1, c.out[1].net, p1) || withinSlip(s1, c.out[1].net, p1 - 1n)) throw new Error("bad test bounds");
  await accepts("token0 seller exactly at the bound", B([item(s0), item(s1)], { P: p0 }));
  await rejects("token0 seller 1e-18 past the bound", B([item(s0), item(s1)], { P: p0 + 1n }));
  await accepts("token1 seller exactly at the bound", B([item(s0), item(s1)], { P: p1 }));
  await rejects("token1 seller 1e-18 past the bound", B([item(s0), item(s1)], { P: p1 - 1n })); }
{ const g = B(two); g.maxSlipBps[0] = 9_999n;                                  await rejects("the bound changed after the user committed", g); }
{ const n = mk({ dir: 0, value: 10n * E, maxSlipBps: 10_001n });               await rejects("a swap with a bound over 100 %", B([item(n)])); }
{ const n = mk({ dir: 0, value: 10n * E, maxSlipBps: 10_001n, deadline: PAST }); await accepts("its refund: funds never depend on the bound", B([item(n, "refund")])); }
{ const n = mk({ dir: 0, value: 10n * E, maxSlipBps: 0n, deadline: PAST });    await accepts("refund of an order whose bound no price would meet", B([item(n, "refund")])); }
{ // a wallet's mistake may make an order impossible to fill, never impossible to refund
  const wild = { dir: 1, value: 10n * E, minOut: (1n << 200n) + 7n, maxSlipBps: (1n << 220n) + 3n };
  await accepts("refund of an order with both bounds out of range", B([item(mk({ ...wild, deadline: PAST }), "refund")]));
  await rejects("such an order as a swap", B([item(mk(wild))])); }

/** Pays the owner of slot i another amount, and tells them so: whoever attacks keeps the output and its mask consistent. */
const pay = (g, i, n, amount) => { g.commitment[i] = h(BigInt(1 - n.dir), amount, n.destPubKey, n.destBlinding); g.masked[i] = maskAmount(h, n.destBlinding, g.commitment[i], amount); };

console.log("v2: the fee");
{ const c = clear(X, Y, [sell0a]);
  const at = (minOut) => { const n = mk({ dir: 0, value: 1_000n * E, minOut }); return B([item(n)]); };
  await accepts("minOut equal to what is paid after the fee", at(c.out[0].net));
  await rejects("minOut equal to the payout before the fee", at(c.out[0].o)); }
await accepts("both sellers of one side share the fee", B([item(sell0a), item(sell0b), item(sell1b)]));
await accepts("net flow the other way: the fee is in token0", B([item(sell1a), item(sell1b)]));
// Every way to misstate the fee and the net flows, on both sides: k is the asset the pool pays net, and the fee's.
for (const [k, pair] of [[1, [sell0a, sell0b]], [0, [sell1a, sell1b]]]) {
  const items = pair.map((n) => item(n)), on = `(fee in token${k})`, out = `netOut${k}`, fee = `feeOut${k}`;
  await rejects(`1 wei more taken from one user, remainder fixed up ${on}`, B(items, { adv: { overcharge: 0 } }));
  { // a pair whose fee's remainder leaves room, in its 14 bits, for the two cases that fix it up
    let few;
    for (let v = 1n; !few; v++) { const c = clear(X, Y, [{ dir: 1 - k, value: 1_000n * E + v }, { dir: 1 - k, value: 250n * E }]); if (c[`F${k}rem`] < 6_000n) few = [mk({ dir: 1 - k, value: 1_000n * E + v }), mk({ dir: 1 - k, value: 250n * E })].map((n) => item(n)); }
    await accepts(`that pair as it is ${on}`, B(few));
    await rejects(`a fee short by 1 wei, remainder fixed up ${on}`, B(few, { adv: { feeDelta: 1n } }));
    const g = B(few); g[`netIn${k}`] += 1n; g[out] += 1n; g[`F${k}rem`] += FEE_BPS;
    await rejects(`net flow both ways, everything else consistent ${on}`, g); }
  { const g = B(items); g[`netIn${1 - k}`] += 1n;                              await rejects(`net inflow overstated ${on}`, g); }
  { const g = B(items); g.feeBps = 0n;                                         await rejects(`a rate other than the contract's ${on}`, g); }
  { const g = B(items, { feeBps: 0n }); g.feeBps = FEE_BPS;                    await rejects(`no fee at all, as in v1 ${on}`, g); }
  { const g = B(items); g[fee] += 1n;                                          await rejects(`the published fee overstated ${on}`, g); }
  { const g = B(items); g[fee] -= 1n; g[out] += 1n;                            await rejects(`the fee understated, the difference paid out ${on}`, g); }
  { // 1 wei of fee moved from one user to the other: the total is right, the shares are not
    const g = B(items);
    g.fee[0] += 1n; g.fee[1] -= 1n;
    pair.forEach((n, i) => pay(g, i, n, g.outValue[i] - g.fee[i]));
    await rejects(`1 wei of fee moved from one user to another ${on}`, g); }
}
{ const g = B([item(sell0a), item(expired, "refund")]); g.fee[1] = 1n;         await rejects("a fee on a refund", g); }
{ const g = B([item(sell0a)]); g.fee[3] = 1n; g.outValue[3] = 1n;              await rejects("a fee on an empty slot", g); }

console.log("v3: what each owner was paid");
{ // the owner's side: with the order's own secret and what is public, each reads the exact amount of their note
  const items = [item(sell0a), item(sell1a), item(sell0b), item(expired, "refund")], g = B(items);
  await accepts("three swaps and a refund, each with its amount", g);
  const c = clear(X, Y, [sell0a, sell1a, sell0b]), paid = [...c.out.map((o) => o.net), expired.value];
  const read = items.map(({ note }, i) => unmask(h, note.destBlinding, g.commitment[i], g.masked[i]));
  const right = read.every((v, i) => v === paid[i]) && c.out[0].fee > 0n && c.out[1].fee === 0n; // one that pays part of the fee, and one that does not
  if (right) { pass++; console.log("  ok   every owner reads their amount, to the wei"); } else { fail++; console.log("  FAIL every owner reads their amount", read, paid); } }
const slots = [[0, "swap"], [1, "refund"]], mixed = () => B([item(sell0a), item(expired, "refund")]);
for (const [i, what] of slots) {
  const n = [sell0a, expired][i];
  for (const [how, change] of [
    ["nothing at all", () => 0n], ["1 wei more", (m) => m + 1n], ["1 wei less", (m) => m - 1n], ["noise", () => rand()],
    ["the amount in the clear", (m, c) => unmask(h, n.destBlinding, c, m)],
    ["masked with another order's secret", (m, c) => maskAmount(h, sell1a.destBlinding, c, unmask(h, n.destBlinding, c, m))],
    ["masked without the output", (m, c) => maskAmount(h, n.destBlinding, 0n, unmask(h, n.destBlinding, c, m))],
  ]) { const g = mixed(); g.masked[i] = change(g.masked[i], g.commitment[i]);  await rejects(`the owner of a ${what} told: ${how}`, g); }
}
{ const g = mixed(), n = sell0a, c = clear(X, Y, [sell0a]);
  g.masked[0] = maskAmount(h, n.destBlinding, g.commitment[0], c.out[0].o);    await rejects("the owner of a swap told the payout before the fee", g); }
{ const g = B([item(sell0a), item(sell1a)]); [g.masked[0], g.masked[1]] = [g.masked[1], g.masked[0]]; await rejects("two owners told each other's amount", g); }
{ const g = B([item(sell0a)]); g.masked[2] = 5n;                               await rejects("something said in an empty slot", g); }

console.log("v3: the checks that were written twice, at their edges");
{ // the deadline: its last second is still the swap's, and the next one the refund's
  const at = (deadline) => mk({ dir: 0, value: 10n * E, deadline });
  await accepts("swap in the deadline's own second", B([item(at(NOW))]));
  await rejects("refund in the deadline's own second", B([item(at(NOW), "refund")]));
  await accepts("refund a second after the deadline", B([item(at(NOW - 1n), "refund")]));
  await rejects("swap a second after the deadline", B([item(at(NOW - 1n))]));
  await accepts("swap with the latest deadline a wallet can write", B([item(at((1n << 64n) - 1n))]));
  await rejects("its refund", B([item(at((1n << 64n) - 1n), "refund")]));
  await rejects("swap with a deadline that is no time at all", B([item(at(FIELD - 1n))])); }
{ // the minimum: equal to what is paid it is met, and 1 wei more it is not, however large
  const c = clear(X, Y, [sell0a]), at = (minOut, mode) => B([item(mk({ dir: 0, value: 1_000n * E, minOut, ...(mode ? { deadline: PAST } : {}) }), mode)]);
  await accepts("exactly the minimum", at(c.out[0].net));
  for (const [how, m] of [["1 wei under the minimum", c.out[0].net + 1n], ["a minimum of 2^112", 1n << 112n], ["the largest minimum there is", FIELD / 2n]]) await rejects(how, at(m));
  await accepts("and its refund", at(FIELD / 2n, "refund")); }
{ // the fee: a negative one would pay somebody more than the price, at another's cost. Everything that depends on it is made
  // consistent: both remainders, both outputs with their masks, and the sum, which is what it was.
  const mod = (x) => ((x % FIELD) + FIELD) % FIELD;
  for (const [what, who, k] of [["where there is a fee", [sell0a, sell0b], 1], ["where there is none", [sell1a, sell1b, sell0a], 0]]) {
    const g = B(who.map((n) => item(n))), c = clear(X, Y, who), G = [c.O0, c.O1][k], F = [c.F0, c.F1][k];
    [-1n, g.fee[0] + g.fee[1] + 1n].forEach((fee, i) => { g.fee[i] = mod(fee); g.feeRem[i] = mod(fee * G - F * g.outValue[i]); pay(g, i, who[i], g.outValue[i] - fee); });
    await rejects(`a fee of -1 wei that another order makes up for, ${what}`, g); }
  // no fee at all: what each one owes goes into a remainder below zero. With small orders, only the remainder's range stops it.
  const small = (dir) => [mk({ dir, value: E / 1000n }), mk({ dir, value: E / 2000n })];
  for (const [k, size, who] of [[1, "large", [sell0a, sell0b]], [0, "large", [sell1a, sell1b]], [1, "small", small(0)], [0, "small", small(1)]]) {
    const g = B(who.map((n) => item(n))), F = g[`F${k}`];
    if (F === 0n) throw new Error("bad test: nothing is owed");
    who.forEach((n, i) => { g.fee[i] = 0n; g.feeRem[i] = mod(-F * g.outValue[i]); pay(g, i, n, g.outValue[i]); });
    g[`netOut${k}`] += g[`feeOut${k}`]; g[`feeOut${k}`] = 0n;
    await rejects(`no fee, with remainders below zero (${size} orders, in token${k})`, g); }
  // and one larger than the payout would leave a note of less than nothing
  const g = B([item(sell0a), item(sell0b)]); g.fee[0] = g.outValue[0] + 1n; pay(g, 0, sell0a, FIELD - 1n); await rejects("a fee larger than the payout", g); }

// ---- property test (pure BigInt, no circuit): K never decreases at the clearing price, for ANY batch
let kChecked = 0;
for (let t = 0; t < 20000; t++) {
  const r = () => BigInt(Math.floor(Math.random() * 2 ** 52)) * BigInt(Math.floor(Math.random() * 2 ** 40) + 1);
  const x = r() + 1_000_000n, y = r() + 1_000_000n;
  const swaps = Array.from({ length: 1 + Math.floor(Math.random() * 16) }, () => ({ dir: Math.random() < 0.5 ? 0 : 1, value: (r() % (x / 4n + 1n)) + 1n }));
  const c = clear(x, y, swaps);
  const cut0 = c.feeOut0 / 5n, cut1 = c.feeOut1 / 5n;                 // the Treasury's 20 % leaves the pool
  const x2 = x + c.netIn0 - c.netOut0 - cut0, y2 = y + c.netIn1 - c.netOut1 - cut1;
  const Z0 = c.netOut0 + c.feeOut0, Z1 = c.netOut1 + c.feeOut1, n = BigInt(swaps.length);
  const bad = x2 * y2 < x * y ? "K decreased"
    : c.netOut0 < 0n || c.netOut1 < 0n || c.out.some((o) => o.net < 0n) ? "a fee larger than what it is taken from"
    : [[Z0, c.feeOut0], [Z1, c.feeOut1]].some(([Z, f]) => f < (FEE_BPS * Z) / BPS || f >= (FEE_BPS * Z) / BPS + n + 1n) ? "fee out of [F, F + N)"
    : c.feeOut0 > 0n && c.feeOut1 > 0n ? "a fee in both assets"
    : swaps.some((s, i) => s.dir === 1 ? Z0 === 0n && c.out[i].fee > 0n : Z1 === 0n && c.out[i].fee > 0n) ? "a fee without net flow" : "";
  if (bad) { fail++; console.log("  FAIL", bad, { x, y, swaps }); break; }
  kChecked++;
}
pass++; console.log(`  ok   K' >= K after the Treasury's share, and the fee's bounds, for ${kChecked} random batches (pure BigInt property test)`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
