// Adversarial witness tests for the proofs of innocence (circuits/poi). As in joinsplit.test.mjs, a statement that is false
// must fail a constraint, so that no proof of it can exist. The notes and nullifiers are the pool's own: they come from the
// same reference (lib.mjs, batch.lib.mjs) that DarkPool's fixtures are made with.
import { readFileSync } from "node:fs";
import * as snarkjs from "snarkjs";
import { init, Tree, makeNote, dummyNote, buildInput, stringify, rand, FIELD } from "./lib.mjs";
import { MiniPool, recordsFromEvents, poiSet, historyTree, buildPoiInput, nullifierOf, walletPath } from "./poi.lib.mjs";

// scripts/mutate-poi.mjs brings one mutated circuit at a time; the other circuit's tests are left out then.
const { POI_WASM, POI_PATH_WASM } = process.env;

let pass = 0, fail = 0;
const suite = (wasm) => ({
  async accepts(name, input) {
    try { await snarkjs.wtns.calculate(stringify(input), wasm, { type: "mem" }); pass++; console.log(`  ok   accepts  ${name}`); }
    catch (e) { fail++; console.log(`  FAIL accepts  ${name}: ${String(e.message).split("\n")[0]}`); }
  },
  async rejects(name, input) {
    try { await snarkjs.wtns.calculate(stringify(input), wasm, { type: "mem" }); fail++; console.log(`  FAIL rejects  ${name}: witness was accepted!`); }
    catch (e) {
      // only a violated CONSTRAINT counts: I/O or JS errors must never pass for one
      if (!/Assert Failed|Error in template/.test(String(e.message))) { fail++; console.log(`  FAIL rejects  ${name}: not a constraint failure: ${String(e.message).split("\n")[0]}`); return; }
      const at = [...String(e.message).matchAll(/Error in template (\w+?)_\d+ line: (\d+)/g)].map((m) => `${m[1]}:${m[2]}`).join(" < ");
      pass++; console.log(`  ok   rejects  ${name.padEnd(74)} [${at}]`); // which constraint stopped it
    }
  },
});
const check = (name, ok) => { if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };
const throws = (f) => { try { f(); return false; } catch { return true; } };
const mod = (a) => ((a % FIELD) + FIELD) % FIELD;
const over = (a, b) => { let r = mod(a), x = mod(b); for (let e = FIELD - 2n; e > 0n; e >>= 1n) { if (e & 1n) r = r * x % FIELD; x = x * x % FIELD; } return r; }; // a / b
const graft = (to, from, ...keys) => { for (const k of keys) to[k] = from[k]; return to; };

const h = await init();
const E = 10n ** 18n, TAG = 123456789n;
const pool = new MiniPool(h);
// The publisher approves deposits, by their position; it cannot see what else a deposit spent.
const approved = new Set(), approve = (note) => { approved.add(note.index - (note.index % 2)); return note; };
const publishes = (ok) => (r) => ok.has(r.position - (r.position % 2));
const trees = (ok = approved) => { const records = recordsFromEvents(pool.events); return { records, set: poiSet(h, records, publishes(ok)), history: historyTree(h, records) }; };

// Alice, Bob and Carol are approved; Mallory is not.
const alice = approve(pool.deposit(100n * E)), bob = approve(pool.deposit(250n * E)), carol = approve(pool.deposit(7n * E));
const mallory = pool.deposit(900n * E), mallory2 = pool.deposit(300n * E);

console.log("what the pool allows, by its own circuit");
{
  const { accepts } = suite("build/joinsplit/joinsplit_js/joinsplit.wasm"), tree = new Tree(h), old = makeNote(h, { value: 900n * E }), index = tree.insert(old.commitment);
  await accepts("a deposit of 1 wei whose note holds 900 more, from a note of the pool", buildInput(h, tree, { ins: [{ note: old, index }, null], outs: [makeNote(h, { value: 900n * E + 1n }), dummyNote(h)], publicIn: 1n, ext: 1n }));
  await accepts("the same note deposited once more", buildInput(h, tree, { ins: [null, null], outs: [old, dummyNote(h)], publicIn: 900n * E, ext: 1n }));
}

// A path made by the wallet's own code: what it publishes, and its user's signature, have to be enough for a proof.
const wallet = walletPath(h, JSON.parse(readFileSync("test/wallet-path.golden.json", "utf8"))), hers = publishes(new Set([2, 4]));
wallet.set = poiSet(h, wallet.records, hers); wallet.history = historyTree(h, wallet.records);
const forgotten = (g) => { g.depositPadding = [[0n, rand(), rand(), 0n], [0n, rand(), rand(), 0n]]; return g; };
console.log("a path made by the wallet");
check("the pool saw every nullifier that its proofs would name", [...wallet.direct.nullifier, ...wallet.payout.nullifier].every((n) => wallet.events.some((e) => e.nullifier === n)));

if (!POI_PATH_WASM) {
  console.log("poi: a deposit, withdrawn");
  const { accepts, rejects } = suite(POI_WASM ?? "build/poi/poi_js/poi.wasm");
  const twin = pool.deposit(alice.value, { note: alice }); // Alice's approved note once more, with other money
  const laundry = approve(pool.deposit(1n, { spending: mallory2 })); // one approved wei, and Mallory's other note with it
  const both = approve(pool.deposit(5n * E, { twice: true })), third = pool.deposit(5n * E, { note: both });
  const w = { alice: pool.withdraw(alice), padded: pool.withdraw(bob, { swapped: true }), mallory: pool.withdraw(mallory), twin: pool.withdraw(twin), laundry: pool.withdraw(laundry), third: pool.withdraw(third),
    two: pool.withdraw(carol, { beside: mallory }), twoSwapped: pool.withdraw(carol, { beside: mallory, swapped: true }) };
  const { set } = trees(), P = (withdrawal, s = set) => buildPoiInput({ set: s, withdrawal, tag: TAG });
  await accepts("an approved deposit", P(w.alice));
  await accepts("the empty input first", P(w.padded));
  await accepts("the same deposit under another publisher's set", P(w.alice, trees(new Set([alice.index, mallory.index])).set));
  await accepts("a set of one (sound, but it hides nothing: the wallet must refuse it)", P(w.alice, trees(new Set([alice.index])).set));
  await accepts("the wallet's own deposit and withdrawal, from the chain and the signature", P(wallet.direct, wallet.set));
  await rejects("the same, had the wallet thrown its empty notes away", forgotten(P(wallet.direct, wallet.set)));

  await rejects("a deposit that is not in the set", P(w.mallory));
  await rejects("an approved deposit's place in the set for another deposit", graft(P(w.mallory), P(w.alice), "pathElements", "pathIndices"));
  await rejects("the same note as an approved one, deposited with other money", P(w.twin));
  await rejects("... pointing at the approved one", graft(P(w.twin), P(w.alice), "pathElements", "pathIndices", "depositPadding"));
  await rejects("an approved deposit that also spent another note of the pool", P(w.laundry));
  { const g = P(w.laundry); g.depositPadding[0] = [0n, rand(), rand(), 0n];
    await rejects("... with some other empty note in its place", g); }
  { const g = P(w.alice); g.key = mallory.key;
    await rejects("somebody else's approved deposit, without its key", g); }
  { const g = P(w.alice); g.key = mallory.key; g.nullifier = [h(alice.commitment, BigInt(alice.index), mallory.key), g.nullifier[1]];
    await accepts("(made-up nullifiers: the pool never published them, and whoever checks a proof must look)", g); }
  await rejects("a withdrawal that also spent an unapproved deposit", P(w.two));
  await rejects("... the unapproved one first", P(w.twoSwapped));
  { const g = P(w.alice); g.aspRoot += 1n;                   await rejects("another set", g); }
  { const g = P(w.alice); g.aspRoot = 0n;                    await rejects("a zero root does not mean 'any'", g); }
  { const g = P(w.alice); g.pathIndices[2] = 1;              await rejects("a flipped path bit", g); }
  { // two approved twins sit side by side: a path index that is not a bit keeps the pair, and would name any position
    const g = graft(P(w.third), P(w.alice)), p = set.path(both.index);
    graft(g, P({ ...w.third, note: both }), "depositPadding"); g.pathElements = p.pathElements;
    g.pathIndices = [BigInt(third.index - both.index), ...p.pathIndices.slice(1)];
    await rejects("a third twin, reached with a path index that is not a bit", g); }
  { const g = P(w.alice); g.swapped = 2n;                    await rejects("a selector that is not a bit", g); }
}

if (!POI_WASM) {
  console.log("records: from the pool's events alone");
  // Alice orders 60 of her 100, Mallory orders too, and one batch settles both. Bob's order is refunded. Then Alice orders
  // the rest of her note, and swaps what that gave her back.
  const a = pool.order(alice, { value: 60n * E }), m = pool.order(mallory, { value: 500n * E });
  const before = pool.next; pool.settle([a, m]);
  const b = pool.order(bob, { refund: true, swapped: true, last: true }), a2 = pool.order(a.change);
  pool.settle([b, a2]);
  const back = pool.order(a.payout); pool.settle([back]);
  {
    const { records } = trees();
    check("one record per note, in order", records.length === pool.next && records.every((r, i) => r.position === i));
    check("deposits are marked, and nothing else is", records.filter((r) => r.deposit).length === 2 * pool.events.filter((e) => e.name === "NoteDeposited").length
      && [alice, bob, carol, mallory].every((n) => records[n.index].deposit) && [a.note, a.payout, b.payout].every((n) => !records[n.index].deposit));
    check("each payout goes with its own order", [a, m].every((o, i) => { const r = records[before + i]; return r.commitment === o.payout.commitment && r.spent[0] === nullifierOf(h, o.note) && r.spent[1] === 1n; }));
    const blind = recordsFromEvents(pool.events.filter((e) => e.name !== "BatchSettled").slice(0, pool.events.findIndex((e) => e.name === "BatchSettled")));
    check("without BatchSettled a batch of two reads like one join-split: the event is needed", blind.at(-1).spent[1] === nullifierOf(h, m.note));
    check("events that do not add up are refused", throws(() => recordsFromEvents([...pool.events, { name: "Nullified", nullifier: 9n }]))
      && throws(() => recordsFromEvents([{ name: "Nullified", nullifier: 1n }, { name: "NoteInserted", leafIndex: 4, commitment: 2n }, { name: "BatchSettled", firstLeaf: 5 }])));
  }

  console.log("poi_path: deposit → order → batch → withdrawal");
  const { accepts, rejects } = suite(POI_PATH_WASM ?? "build/poi_path/poi_path_js/poi_path.wasm");
  // more of what Mallory can do
  const mixed = pool.order(carol, { beside: mallory2 }); // an approved deposit and an unapproved one in the same order
  const d = approve(pool.deposit(9n * E)), good = pool.order(d), bad = pool.order(pool.deposit(9n * E), { like: good }); // twins
  pool.settle([mixed, good, bad]);
  const wei = approve(pool.deposit(1n)), topUp = pool.deposit(800n * E, { spending: wei }); // other money on top of an approved wei
  const e = approve(pool.deposit(4n * E)), e2 = pool.again(e), e3 = pool.deposit(4n * E, { note: e }); // the same note three times, the last one with other money
  const dave = approve(pool.deposit(3n * E));
  const w = { direct: pool.withdraw(dave), a: pool.withdraw(a.payout), m: pool.withdraw(m.payout), b: pool.withdraw(b.payout, { swapped: true }), a2: pool.withdraw(a2.payout), back: pool.withdraw(back.payout),
    mixed: pool.withdraw(mixed.payout), good: pool.withdraw(good.payout), bad: pool.withdraw(bad.payout), topUp: pool.withdraw(topUp), e2: pool.withdraw(e2), e3: pool.withdraw(e3) };
  const two = pool.withdraw(pool.deposit(1n), { beside: mallory2 }); // only its events matter here
  const t = trees(), W = (withdrawal, x = {}) => buildPoiInput({ ...t, withdrawal, tag: TAG, ...x });
  await accepts("a deposit withdrawn directly: every step idle", W(w.direct));
  await accepts("the payout of an order", W(w.a));
  await accepts("... with the idle steps first", W(w.a, { idle: 2 }));
  await accepts("a refund, with everything in the other places", W(w.b));
  await accepts("the payout of an order made with another order's change", W(w.a2));
  await accepts("a swap and a swap back: four steps", W(w.back));
  await accepts("(the note that spends itself again)", W(w.e2));
  await accepts("(an approved order that has a twin)", W(w.good));
  const own = (withdrawal) => buildPoiInput({ set: wallet.set, history: wallet.history, withdrawal, tag: TAG });
  await accepts("the wallet's own deposit, order and withdrawal, from the chain and the signature", own(wallet.payout));
  await accepts("its direct withdrawal, with every step idle", own(wallet.direct));
  await rejects("the same path, had the wallet thrown its empty notes away", forgotten(own(wallet.payout)));

  await rejects("the payout of an unapproved deposit's order", W(w.m));
  await rejects("... from an approved deposit's place", graft(W(w.m), W(w.a), "commitment", "depositPadding", "pathElements", "pathIndices"));
  { const g = W(w.a), x = W(w.m); graft(g, x, "nullifier", "key", "padding", "swapped"); for (const k of ["stepMade", "stepPathElements", "stepPathIndices"]) g[k][1] = x[k][1];
    await rejects("an approved order that claims another slot of its batch", g); }
  await rejects("an order that also spent an unapproved deposit", W(w.mixed));
  { const g = W(w.a); g.nullifier = [g.nullifier[0], two.nullifier[1]];
    await rejects("a withdrawal whose second input is not empty", g); }
  { const g = W(w.a); g.nullifier = [two.nullifier[1], g.nullifier[0]]; g.swapped = 1n;
    await rejects("... or its first one", g); }
  await rejects("an unapproved deposit that spent an approved wei: a deposit is not a step", W({ ...w.topUp, note: { ...topUp, made: { ...topUp.made, by: "transfer" } } }));
  { const without = (n) => historyTree(h, t.records.map((r) => (r.commitment === n.commitment ? { ...r, commitment: 5n } : r)));
    await rejects("a transfer that is not in the history", W(w.a, { history: without(a.note) }));
    await rejects("a payout that is not in the history", W(w.a, { history: without(a.payout) })); }
  check("the pool really made the same notes twice", good.note.commitment === bad.note.commitment && good.payout.commitment === bad.payout.commitment && good.payout.index !== bad.payout.index);
  { const g = W(w.good), x = W(w.bad); graft(g, x, "nullifier", "key", "padding", "swapped"); for (const k of ["stepPathElements", "stepPathIndices"]) g[k][1] = x[k][1];
    await rejects("an approved order's twin, paid for with other money", g); }
  await rejects("the payout of such a twin", graft(W(w.good), W(w.bad), "nullifier", "key", "padding", "swapped"));
  { // `batch` picks what was spent beside the note: the empty note or BATCH. In between lies any value, such as a real nullifier
    const g = W(w.mixed), empty = nullifierOf(h, dave.made.padding), dirty = nullifierOf(h, mallory2);
    g.stepPadding[0] = [dave.made.padding.assetId, dave.made.padding.key, dave.made.padding.blinding, 0n]; g.stepBatch[0] = over(dirty - empty, 1n - empty);
    await rejects("an unapproved second input hidden by a selector that is not a bit", g); }
  { // `active` picks the note before or after the step. Both are the same note here, so in between lies any position
    const g = W(w.e2); graft(g, W({ ...w.e3, note: { ...e3, made: e2.made } }), "nullifier", "key", "padding", "swapped"); graft(g, W(w.e2), "stepPathElements", "stepPathIndices");
    g.stepActive[0] = over(BigInt(e3.index - e.index), BigInt(e2.index - e.index));
    await rejects("a twin reached with a step that is neither idle nor taken", g); }
  { const g = W(w.a); g.stepPathIndices[1][0] = 2;             await rejects("a path index that is not a bit", g); }
  { const g = W(w.a); g.historyRoot += 1n;                     await rejects("another history", g); }
  { const g = W(w.a); g.aspRoot += 1n;                         await rejects("another set", g); }
  { const g = W(w.a); g.stepKey[1] = rand();                   await rejects("an order without its secret", g); }
  { const g = W(w.a); g.stepActive[1] = 0n;                    await rejects("the settlement left out", g); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
