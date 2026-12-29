// An expired order back to its owner without a relay (src/zk/batch.ts, ZkEngine.proveRefunds): which orders go into the batch,
// what it asks the circuit and the pool, and that it is, slot by slot, what the relay would have built. proving.test.ts makes
// the same batch with the real circuit and key, and e2e/run.mjs sends one to the real pool.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionData, type Hex } from "viem";
import { darkPoolAbi } from "../src/lib/abi";
import { buildRefundWitness, intentNullifier, type BatchContext, type ExpiredOrder } from "../src/zk/batch";
import { ZkEngine } from "../src/zk/engine";
import { BATCH_PUBKEY, bigintToHex32 } from "../src/zk/field";
import { makeIntentNote, readOutput, refundOutputCommitment, SEALED_OUTPUT_LEN, sealSelf, type IntentTerms } from "../src/zk/notes";
import { H } from "../src/zk/poseidon";
import { NoteTree } from "../src/zk/tree";
import { ALICE, FakeChain, maskLikeTheProof, RecordingProver, SIG_A, SIG_B, U, sealLikeAutomator } from "./helpers";

const T = 1_900_000_000n; // when the orders below expire, one second after each other
const at = (now: bigint): BatchContext => ({ x: 3_000_000n * U, y: 6_000_001n * U, feeBps: 5n, minSwaps: 2n, size: 4, now });

/** A wallet with `n` orders on the chain, of 10, 11, … of token0 and token1 in turns; and what its two provers were asked. */
async function withOrders(n: number, depth?: number) {
  const eng = new ZkEngine(new RecordingProver(), depth);
  const batch = new RecordingProver();
  const chain = new FakeChain(depth);
  eng.unlock(SIG_A);
  const push = async (js: { commitments: readonly [Hex, Hex]; encryptedNotes: readonly [Hex, Hex] }) => {
    chain.pushPair(js.commitments, js.encryptedNotes);
    return eng.addLeaves(chain.leaves);
  };
  for (const assetId of [0n, 1n]) await push((await eng.proveDeposit({ assetId, amount: 1000n * U, caller: ALICE })).js);
  const orders: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const b = await eng.proveIntent({ dir: (i % 2) as 0 | 1, amount: BigInt(10 + i) * U, minOut: 790n * U, maxSlipBps: 100n, deadline: T + BigInt(i) });
    eng.markSpent([BigInt(b.js.nullifiers[0])]);
    await push(b.js);
    orders.push(b.intentCommitment);
  }
  return { eng, batch, chain, orders };
}

test("orders come back once they have expired, up to a batch at a time, each whole and to its owner", async () => {
  const { eng, batch, chain, orders } = await withOrders(6);
  assert.equal(await eng.proveRefunds(at(T), batch), undefined, "its deadline is the order's last second");
  assert.equal(batch.calls.length, 0);
  const one = await eng.proveRefunds(at(T + 1n), batch);
  assert.deepEqual(one?.orders, [orders[0]], "the first has expired and the others have not");

  const now = T + 100n;
  const openings = eng.pendingOpenings();
  const blinding = (c: bigint) => BigInt(openings.find((o) => o.commitment === c)!.opening.destBlinding);
  for (const wanted of [orders.slice(0, 4), orders.slice(4)]) {
    const r = await eng.proveRefunds(at(now), batch);
    assert.ok(r);
    assert.deepEqual(r.orders, wanted);
    assert.deepEqual([r.batch.nullifiers.length, r.batch.commitments.length, r.batch.encryptedNotes.length], [wanted.length, wanted.length, wanted.length]);
    // Nothing is sold or paid, so the pool asks for no price; and it takes what is proven, in its own order.
    const b = r.batch;
    assert.deepEqual([b.in0, b.in1, b.out0, b.out1, b.P, b.feeOut0, b.feeOut1, b.tNow, b.X, b.Y], [0n, 0n, 0n, 0n, 0n, 0n, 0n, now, 3_000_000n * U, 6_000_001n * U]);
    const zeros = new Array<bigint>(4 - wanted.length).fill(0n);
    const big = (hs: readonly Hex[]) => [...hs.map(BigInt), ...zeros];
    assert.deepEqual(batch.calls.at(-1)?.pub, [BigInt(b.root), b.tNow, b.X, b.Y, 0n, 0n, 0n, 0n, 0n, 5n, 0n, 0n, 2n, ...big(b.nullifiers), ...big(b.commitments), ...big(b.encryptedNotes)]);
    assert.equal(BigInt(b.root), eng.state().root);
    // Each says its amount like any output, though this wallet does not need that to find a refund.
    assert.deepEqual(b.encryptedNotes, wanted.map((c, i) => maskLikeTheProof(blinding(c), BigInt(b.commitments[i] as Hex), BigInt(10 + orders.indexOf(c)) * U)));
    b.commitments.forEach((c, i) => chain.push(BigInt(c), b.encryptedNotes[i] as Hex));
    await eng.addLeaves(chain.leaves);
  }
  assert.equal(await eng.proveRefunds(at(now), batch), undefined, "none is left");

  // The same wallet on another device finds them from the chain alone, and can spend them.
  const other = new ZkEngine(new RecordingProver());
  other.unlock(SIG_A);
  for (const st of [eng.state(), await other.addLeaves(chain.leaves)]) {
    assert.deepEqual(st.intents.map((i) => i.state), new Array(6).fill("refunded"));
    const back = st.notes.filter((n) => n.value < 20n * U).map((n) => [n.assetId, n.value / U]);
    assert.deepEqual(back, [0, 1, 2, 3, 4, 5].map((i) => [BigInt(i % 2), BigInt(10 + i)]));
  }
  const note = other.state().notes.find((n) => n.value === 13n * U);
  assert.equal((await other.proveWithdraw({ commitment: note!.commitment, recipient: ALICE })).amount, 13n * U);
  const stranger = new ZkEngine(new RecordingProver());
  stranger.unlock(SIG_B);
  assert.equal((await stranger.addLeaves(chain.leaves)).notes.length, 0);
});

test("only orders that are still open and of this version: not one that a relay closed first, nor one of batch v1", async () => {
  const { eng, batch, chain, orders } = await withOrders(3);
  const priv = (eng as unknown as { keys: { privKey: bigint } }).keys.privKey;
  const pub = eng.state().pubKey as bigint;
  const opening = eng.pendingOpenings().find((o) => o.commitment === orders[1])!.opening;
  const terms: IntentTerms = { dir: 1, value: 11n * U, destPubKey: pub, refundPubKey: pub, destBlinding: BigInt(opening.destBlinding), minOut: 790n * U, maxSlipBps: 100n, deadline: T + 1n };
  chain.push(refundOutputCommitment(terms), maskLikeTheProof(terms.destBlinding, refundOutputCommitment(terms), terms.value)); // the relay was faster
  chain.push(H(0n, 7n * U, BATCH_PUBKEY, H(pub, pub, 77n, 0n, 5n)), await sealSelf(priv, { kind: "intent", dir: 0, value: 7n * U, destBlinding: 77n, minOut: 0n, maxSlipBps: 0n, deadline: 5n }));
  const st = await eng.addLeaves(chain.leaves);
  assert.deepEqual(st.intents.map((i) => i.state), ["created", "refunded", "created", "created"]);
  const r = await eng.proveRefunds(at(T + 100n), batch);
  assert.deepEqual(r?.orders, [orders[0], orders[2]]);
});

test("a refund is found by what it is, whatever was sealed with it: a relay cannot keep it from its owner", async () => {
  const { eng, chain, orders } = await withOrders(1);
  const pub = eng.state().pubKey as bigint;
  const destBlinding = BigInt(eng.pendingOpenings()[0]!.opening.destBlinding);
  const terms: IntentTerms = { dir: 0, value: 10n * U, destPubKey: pub, refundPubKey: pub, destBlinding, minOut: 790n * U, maxSlipBps: 100n, deadline: T };
  const blobs: Record<string, Hex> = {
    nothing: "0x",
    noise: `0x${"5a".repeat(SEALED_OUTPUT_LEN)}`,
    "another of the wallet's own": chain.leaves[0]!.encryptedNote,
    "sealed for another": await sealLikeAutomator(destBlinding + 1n, 0, terms.value),
    "a false amount": await sealLikeAutomator(destBlinding, 0, 1n),
    "a false asset": await sealLikeAutomator(destBlinding, 1, terms.value),
    "masked for another": maskLikeTheProof(destBlinding + 1n, refundOutputCommitment(terms), terms.value),
    "a false amount, masked": maskLikeTheProof(destBlinding, refundOutputCommitment(terms), 1n),
  };
  for (const [what, blob] of Object.entries(blobs)) {
    const fresh = new ZkEngine(new RecordingProver());
    fresh.unlock(SIG_A);
    const leaf = { index: chain.leaves.length, commitment: refundOutputCommitment(terms), encryptedNote: blob };
    const st = await fresh.addLeaves([...chain.leaves, leaf]);
    assert.deepEqual(st.intents.map((i) => [i.commitment, i.state]), [[orders[0], "refunded"]], what);
    const note = st.notes.find((n) => n.commitment === leaf.commitment);
    assert.deepEqual([note?.assetId, note?.value, note?.index], [0n, 10n * U, leaf.index], what);
    assert.equal((await fresh.proveWithdraw({ commitment: leaf.commitment, recipient: ALICE })).amount, 10n * U, what);
  }
});

for (const how of ["masked", "sealed, in an older pool"]) test(`a lesser note, from somebody who knows the order's terms, does not make it look closed (${how})`, async () => {
  const { eng, batch, chain, orders } = await withOrders(1);
  const pub = eng.state().pubKey as bigint;
  const destBlinding = BigInt(eng.pendingOpenings()[0]!.opening.destBlinding);
  const send = async (assetOut: 0 | 1, value: bigint) => {
    const commitment = H(BigInt(assetOut), value, pub, destBlinding);
    chain.push(commitment, how === "masked" ? maskLikeTheProof(destBlinding, commitment, value) : await sealLikeAutomator(destBlinding, assetOut, value));
    return eng.addLeaves(chain.leaves);
  };
  for (const [assetOut, value] of [[1, 1n], [0, 1n], [1, 790n * U - 1n], [0, 791n * U]] as const) {
    const st = await send(assetOut, value);
    assert.equal(st.intents[0]?.state, "created");
    assert.ok(st.notes.some((n) => n.assetId === BigInt(assetOut) && n.value === value), "and whoever sent it has given it away");
  }
  assert.deepEqual((await eng.proveRefunds(at(T + 1n), batch))?.orders, orders, "so it can still be taken back");
  assert.equal((await send(1, 790n * U)).intents[0]?.state, "settled", "its minimum is what a swap pays at least");
});

test("an order that the pool has closed already stays out of the batch, so that it does not spoil it for the others", async () => {
  const { eng, batch, orders } = await withOrders(3);
  const r = await eng.proveRefunds(at(T + 100n), batch, [orders[1] as bigint]);
  assert.deepEqual(r?.orders, [orders[0], orders[2]]);
  assert.equal(await eng.proveRefunds(at(T + 100n), batch, orders), undefined);
});

test("orders in a completed tree go in a batch of their own, against that tree's last root", async () => {
  const { eng, batch, chain, orders } = await withOrders(3, 3); // eight leaves in a tree: the third order is in the second
  assert.equal(eng.state().treeId, 1);
  const first = await eng.proveRefunds(at(T + 100n), batch);
  assert.deepEqual(first?.orders, orders.slice(0, 2));
  assert.notEqual(BigInt(first!.batch.root), eng.state().root);
  const old = new NoteTree(3);
  chain.leaves.slice(0, 8).forEach((l) => old.insert(l.commitment));
  assert.equal(BigInt(first!.batch.root), old.root);
  first!.batch.commitments.forEach((c, i) => chain.push(BigInt(c), first!.batch.encryptedNotes[i] as Hex));
  await eng.addLeaves(chain.leaves);
  const second = await eng.proveRefunds(at(T + 100n), batch);
  assert.deepEqual(second?.orders, orders.slice(2));
  assert.equal(BigInt(second!.batch.root), eng.state().root);
});

// ---------------------------------------------------------------------------------------------- against the relay's own
interface Golden {
  tree: { leaves: string[]; root: string };
  intents: { label: string; index: number; json: Record<"value" | "destPubKey" | "refundPubKey" | "destBlinding" | "minOut" | "maxSlipBps" | "deadline", string | number> & { dir: 0 | 1 }; commitment: string; nullifier: string }[];
  witness: Record<string, string | string[] | string[][]>;
}
const g: Golden = JSON.parse(readFileSync(new URL("../../bots/automator/testdata/golden.json", import.meta.url), "utf8"));

/** The order that the relay refunds in its reference batch, and the slot it has there. */
function relayed() {
  const slot = (g.witness.isRefund as string[]).indexOf("1");
  const it = g.intents.find((i) => i.nullifier === (g.witness.nullifier as string[])[slot])!;
  const j = it.json;
  const terms: IntentTerms = { dir: j.dir, value: BigInt(j.value), destPubKey: BigInt(j.destPubKey), refundPubKey: BigInt(j.refundPubKey), destBlinding: BigInt(j.destBlinding), minOut: BigInt(j.minOut), maxSlipBps: BigInt(j.maxSlipBps), deadline: BigInt(j.deadline) };
  const order: ExpiredOrder = { terms, commitment: makeIntentNote(terms).commitment, index: it.index };
  const tree = new NoteTree();
  for (const l of g.tree.leaves) tree.insert(BigInt(l));
  const c: BatchContext = { x: BigInt(g.witness.X as string), y: BigInt(g.witness.Y as string), feeBps: BigInt(g.witness.feeBps as string), minSwaps: BigInt(g.witness.minSwaps as string), size: 4, now: BigInt(g.witness.tNow as string) };
  return { slot, order, tree, c };
}

test("a refund's slot is the one the relay builds for the same order, and the empty ones are zero", () => {
  const { slot, order, tree, c } = relayed();
  const w = buildRefundWitness(tree, [order], c);
  assert.deepEqual(Object.keys(w.input).sort(), Object.keys(g.witness).sort(), "every input of the circuit, and no other");
  for (const [name, theirs] of Object.entries(g.witness)) {
    const ours = w.input[name] as string | string[] | string[][];
    if (!Array.isArray(theirs)) continue;
    assert.equal(ours.length, 4, name);
    assert.deepEqual(ours[0], theirs[slot], name);
    for (const empty of ours.slice(1)) assert.ok([empty].flat().every((v) => v === "0"), name);
  }
  for (const name of ["root", "tNow", "X", "Y", "feeBps", "minSwaps"]) assert.equal(w.input[name], g.witness[name], name);
  for (const name of ["netIn0", "netIn1", "netOut0", "netOut1", "P", "feeOut0", "feeOut1", "F0", "F1", "F0rem", "F1rem"]) assert.equal(w.input[name], "0", name);
  // pLo·X + pRem = WAD·Y, with pRem < X, also when it does not come out even
  for (const x of [c.x, c.x + 7n]) {
    const { input } = buildRefundWitness(tree, [order], { ...c, x });
    const [pLo, pRem] = [BigInt(input.pLo as string), BigInt(input.pRem as string)];
    assert.ok(pLo * x + pRem === U * c.y && pRem < x && (pRem > 0n) === (x !== c.x));
  }
  assert.equal(intentNullifier(order), BigInt((g.witness.nullifier as string[])[slot]!));
});

test("refuses what the circuit would: an order in time, no order, or more than fit", () => {
  const { order, tree, c } = relayed();
  const with_ = (deadline: bigint): ExpiredOrder => ({ ...order, terms: { ...order.terms, deadline } });
  assert.throws(() => buildRefundWitness(tree, [order, with_(c.now)], c), /only after its deadline/);
  assert.doesNotThrow(() => buildRefundWitness(tree, [with_(c.now - 1n)], c));
  assert.throws(() => buildRefundWitness(tree, [], c), /1 to 4 orders/);
  assert.throws(() => buildRefundWitness(tree, new Array<ExpiredOrder>(5).fill(order), c), /1 to 4 orders/);
  assert.throws(() => buildRefundWitness(tree, [order], { ...c, x: 0n }), /no reserves/);
});

test("an amount is there for the owner alone, and only as the proof writes it", async () => {
  const terms = relayed().order.terms, commitment = refundOutputCommitment(terms);
  const right = maskLikeTheProof(terms.destBlinding, commitment, terms.value);
  assert.deepEqual((await readOutput(terms.destBlinding, commitment, right)).map((o) => o.value), [terms.value, terms.value]);
  const other = 1n << 112n; // no note holds that much
  for (const blob of [maskLikeTheProof(terms.destBlinding + 1n, commitment, terms.value), maskLikeTheProof(terms.destBlinding, commitment, other), `${right}00`, right.slice(0, -2), "0x"])
    assert.deepEqual(await readOutput(terms.destBlinding, commitment, blob as Hex), []);
});

test("settleBatch takes the batch as the relay encodes it", async () => {
  const golden = readFileSync(new URL("../../bots/automator/testdata/settleBatch.calldata.hex", import.meta.url), "utf8").trim() as Hex;
  const { functionName, args } = decodeFunctionData({ abi: darkPoolAbi, data: golden });
  assert.equal(functionName, "settleBatch");
  assert.equal(encodeFunctionData({ abi: darkPoolAbi, functionName: "settleBatch", args: args as never }), golden);
  // What that reference holds (bots/automator/internal/chain/abi_test.go), each under its own name.
  const all = (byte: string, n = 32) => `0x${byte.repeat(n)}`;
  assert.deepEqual(args![0], {
    proof: all("ab", 256), root: all("11"), tNow: 1_800_000_000n, nullifiers: [all("22"), all("33")], commitments: [all("44"), all("55")], encryptedNotes: ["0xdeadbeef", all("cd", 61)],
    in0: 7n, in1: 0n, out0: 0n, out1: 9n, X: 3_000_000n * U, Y: 6_000_000n * U, P: 2n * U, feeOut0: 0n, feeOut1: 3n,
  });

  const { eng, batch } = await withOrders(1);
  const r = await eng.proveRefunds(at(T + 1n), batch);
  const sent = decodeFunctionData({ abi: darkPoolAbi, data: encodeFunctionData({ abi: darkPoolAbi, functionName: "settleBatch", args: [r!.batch] }) }).args![0] as { root: Hex; tNow: bigint; X: bigint };
  assert.deepEqual([sent.root, sent.tNow, sent.X], [bigintToHex32(eng.state().root), T + 1n, 3_000_000n * U]);
});

test("a locked wallet refunds nothing, and the next one to open there does not take the last one's refund for its own", async () => {
  const { eng, batch, chain } = await withOrders(1);
  const r = await eng.proveRefunds(at(T + 100n), batch);
  eng.lock();
  await assert.rejects(eng.proveRefunds(at(T + 100n), batch), /locked/);
  assert.equal(batch.calls.length, 1);
  chain.push(BigInt(r!.batch.commitments[0] as Hex), r!.batch.encryptedNotes[0] as Hex);
  eng.unlock(SIG_B);
  const st = await eng.addLeaves(chain.leaves);
  assert.deepEqual([st.notes.length, st.intents.length], [0, 0]);
});
