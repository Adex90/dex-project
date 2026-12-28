// Wallet logic: key derivation, recovery from chain events, intent creation, output detection, spend bookkeeping.
// A recording prover is used here (fast); zk-tests/proving.test.ts runs the same flows with REAL proofs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ZkEngine } from "../src/zk/engine";
import { BATCH_PUBKEY, bigintToHex32 } from "../src/zk/field";
import { extHashNoAddress, extHashWithAddress, makeIntentNote, refundOutputCommitment, sealSelf, swapOutputCommitment } from "../src/zk/notes";
import { H } from "../src/zk/poseidon";
import { ALICE, FakeChain, RecordingProver, SIG_A, SIG_B, U, sealLikeAutomator, maskLikeTheProof } from "./helpers";

async function funded(amount = 1000n * U, asset = 0n) {
  const prover = new RecordingProver();
  const eng = new ZkEngine(prover);
  eng.unlock(SIG_A);
  const chain = new FakeChain();
  const dep = await eng.proveDeposit({ assetId: asset, amount, caller: ALICE });
  chain.pushPair(dep.js.commitments, dep.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);
  return { eng, prover, chain, dep };
}

test("the proof's public signals are exactly what the contract will recompute", async () => {
  const { prover, dep } = await funded();
  const pub = (prover.calls[0] as { pub: bigint[] }).pub;
  // root, n0, n1, c0, c1, publicIn, publicOut, extDataHash, assetId
  assert.equal(pub.length, 9);
  assert.equal(pub[5], 1000n * U);
  assert.equal(pub[6], 0n);
  assert.equal(pub[7], extHashWithAddress(ALICE, dep.js.encryptedNotes[0], dep.js.encryptedNotes[1]), "deposit is bound to the caller + ciphertexts");
  assert.equal(pub[8], 0n);
  assert.equal(bigintToHex32(pub[3] as bigint), dep.js.commitments[0]);
});

test("a fresh session recovers its notes from chain events + the same signature alone", async () => {
  const { chain } = await funded(750n * U, 1n);
  const again = new ZkEngine(new RecordingProver());
  again.unlock(SIG_A);
  const st = await again.addLeaves(chain.leaves);
  assert.equal(st.notes.length, 1);
  assert.equal(st.notes[0]?.value, 750n * U);
  assert.equal(st.notes[0]?.assetId, 1n);

  const stranger = new ZkEngine(new RecordingProver());
  stranger.unlock(SIG_B);
  assert.equal((await stranger.addLeaves(chain.leaves)).notes.length, 0, "another key must see nothing");
});

test("index gaps are refused (a missed event would corrupt every Merkle path)", async () => {
  const eng = new ZkEngine(new RecordingProver());
  eng.unlock(SIG_A);
  await assert.rejects(eng.addLeaves([{ index: 3, commitment: 1n, encryptedNote: "0x00" }]), /leaf gap/);
});

test("intent: opening has no key material, binds the terms, and is recoverable from the chain", async () => {
  const { eng, prover, chain } = await funded();
  const b = await eng.proveIntent({ dir: 0, amount: 400n * U, minOut: 790n * U, maxSlipBps: 100n, deadline: 1_900_000_000n });
  const pub = (prover.calls[1] as { pub: bigint[] }).pub;
  assert.equal(pub[7], extHashNoAddress(b.js.encryptedNotes[0], b.js.encryptedNotes[1]), "transferNote binds only the ciphertexts");
  assert.equal(pub[5], 0n);
  assert.equal(pub[6], 0n);

  const json = JSON.stringify(b.opening);
  assert.deepEqual(Object.keys(b.opening).sort(), ["deadline", "destBlinding", "destPubKey", "dir", "maxSlipBps", "minOut", "refundPubKey", "value"]);
  assert.equal(b.opening.value, (400n * U).toString());
  assert.equal(b.opening.minOut, (790n * U).toString());
  const priv = (eng as unknown as { keys: { privKey: bigint } }).keys.privKey.toString();
  assert.ok(!json.includes(priv), "the private key must never appear in what is sent to the Automator");

  chain.pushPair(b.js.commitments, b.js.encryptedNotes);
  const fresh = new ZkEngine(new RecordingProver());
  fresh.unlock(SIG_A);
  const st = await fresh.addLeaves(chain.leaves);
  assert.equal(st.intents.length, 1);
  assert.equal(st.intents[0]?.state, "created");
  assert.equal(st.intents[0]?.commitment, b.intentCommitment);
  assert.deepEqual(fresh.pendingOpenings()[0]?.opening, b.opening, "a lost session can resubmit the same intent, term by term");
  const change = st.notes.find((n) => n.value === 600n * U);
  assert.ok(change, "the 600 change note is recovered too");
  assert.ok(!st.notes.some((n) => n.commitment === b.intentCommitment), "an intent note is NOT spendable by the wallet (owned by the batch key)");
});

test("an older pool: what a batch v1 order was paid can still be withdrawn, and the order goes to no relay", async () => {
  const { eng, chain } = await funded();
  const priv = (eng as unknown as { keys: { privKey: bigint } }).keys.privKey;
  const pub = eng.state().pubKey as bigint;
  const terms = { dir: 0 as const, value: 400n * U, destPubKey: pub, refundPubKey: pub, destBlinding: 77n, minOut: 790n * U, maxSlipBps: 0n, deadline: 1_900_000_000n };
  const v1 = H(0n, terms.value, BATCH_PUBKEY, H(pub, pub, 77n, terms.minOut, terms.deadline)); // as that wallet made it
  assert.notEqual(v1, makeIntentNote(terms).commitment);
  chain.push(v1, await sealSelf(priv, { kind: "intent", dir: 0, value: terms.value, destBlinding: 77n, minOut: terms.minOut, maxSlipBps: 0n, deadline: terms.deadline }));
  let st = await eng.addLeaves(chain.leaves);
  assert.deepEqual([st.intents.length, st.intents[0]?.state, st.intents[0]?.commitment], [1, "created", v1]);
  assert.deepEqual(eng.pendingOpenings(), [], "a later relay could not settle it");
  chain.push(swapOutputCommitment(terms, 799n * U), await sealLikeAutomator(77n, 1, 799n * U));
  st = await eng.addLeaves(chain.leaves);
  assert.equal(st.intents[0]?.state, "settled");
  const paid = st.notes.find((n) => n.assetId === 1n);
  assert.equal(paid?.value, 799n * U);
  assert.equal((await eng.proveWithdraw({ commitment: paid!.commitment, recipient: ALICE })).amount, 799n * U);
});

test("an intent's ciphertext is as long as a note's, whatever its bounds", async () => {
  const { eng } = await funded();
  const b = await eng.proveIntent({ dir: 0, amount: 400n * U, minOut: 790n * U, maxSlipBps: 10_000n, deadline: 2n ** 64n - 1n });
  assert.equal(b.js.encryptedNotes[0].length, b.js.encryptedNotes[1].length);
  assert.deepEqual([b.opening.maxSlipBps, BigInt(b.opening.deadline)], [10_000, BigInt(Number(2n ** 64n - 1n))]);
  for (const maxSlipBps of [-1n, 10_001n]) await assert.rejects(eng.proveIntent({ dir: 0, amount: U, minOut: 0n, maxSlipBps, deadline: 2n }), /bound against the oracle/);
});

test("insufficient funds and double use of one note are refused", async () => {
  const { eng } = await funded(100n * U);
  await assert.rejects(eng.proveIntent({ dir: 0, amount: 101n * U, minOut: 0n, maxSlipBps: 100n, deadline: 2n }), /no single shielded note/);
  await assert.rejects(eng.proveIntent({ dir: 1, amount: 1n * U, minOut: 0n, maxSlipBps: 100n, deadline: 2n }), /no single shielded note/, "wrong asset");
  await eng.proveIntent({ dir: 0, amount: 60n * U, minOut: 0n, maxSlipBps: 100n, deadline: 2n });
  await assert.rejects(eng.proveIntent({ dir: 0, amount: 10n * U, minOut: 0n, maxSlipBps: 100n, deadline: 2n }), /no single shielded note/, "the note is reserved until the first tx resolves");
});

for (const how of ["masked by the proof", "sealed by the relay, in an older pool"]) test(`what an order was paid is found, ${how}, but only if it matches the on-chain leaf`, async () => {
  const say = async (blinding: bigint, commitment: bigint, value: bigint) => (how.startsWith("masked") ? maskLikeTheProof(blinding, commitment, value) : sealLikeAutomator(blinding, 1, value));
  const { eng, chain } = await funded();
  const b = await eng.proveIntent({ dir: 0, amount: 400n * U, minOut: 790n * U, maxSlipBps: 100n, deadline: 1_900_000_000n });
  chain.pushPair(b.js.commitments, b.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);
  const terms = { dir: 0 as const, value: 400n * U, destPubKey: eng.state().pubKey as bigint, refundPubKey: eng.state().pubKey as bigint, destBlinding: BigInt(b.opening.destBlinding), minOut: 790n * U, maxSlipBps: 100n, deadline: 1_900_000_000n };
  assert.equal(makeIntentNote(terms).commitment, b.intentCommitment);

  // a forged blob: opens under the right key but its value does not hash to the leaf => ignored
  const paid = swapOutputCommitment(terms, 799n * U);
  chain.push(paid, await say(terms.destBlinding, paid, 12345n));
  let st = await eng.addLeaves(chain.leaves);
  assert.equal(st.intents[0]?.state, "created");
  assert.ok(!st.notes.some((n) => n.assetId === 1n));

  // the genuine output
  chain.push(paid, await say(terms.destBlinding, paid, 799n * U));
  st = await eng.addLeaves(chain.leaves);
  assert.equal(st.intents[0]?.state, "settled");
  assert.equal(st.notes.find((n) => n.assetId === 1n)?.value, 799n * U);
});

test("an order whose owner would take anything, and was paid nothing, is closed and leaves no empty note", async () => {
  const { eng, chain } = await funded();
  const b = await eng.proveIntent({ dir: 0, amount: 1n, minOut: 0n, maxSlipBps: 10_000n, deadline: 1_900_000_000n });
  chain.pushPair(b.js.commitments, b.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);
  const pub = eng.state().pubKey as bigint, blinding = BigInt(b.opening.destBlinding), nothing = H(1n, 0n, pub, blinding);
  chain.push(nothing, maskLikeTheProof(blinding, nothing, 0n));
  const st = await eng.addLeaves(chain.leaves);
  assert.equal(st.intents[0]?.state, "settled");
  assert.ok(st.notes.every((n) => n.value > 0n));
});

test("a refund is recognised as a refund", async () => {
  const { eng, chain } = await funded();
  const b = await eng.proveIntent({ dir: 0, amount: 250n * U, minOut: 0n, maxSlipBps: 100n, deadline: 5n });
  chain.pushPair(b.js.commitments, b.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);
  const pub = eng.state().pubKey as bigint;
  const terms = { dir: 0 as const, value: 250n * U, destPubKey: pub, refundPubKey: pub, destBlinding: BigInt(b.opening.destBlinding), minOut: 0n, maxSlipBps: 100n, deadline: 5n };
  chain.push(refundOutputCommitment(terms), maskLikeTheProof(terms.destBlinding, refundOutputCommitment(terms), 250n * U));
  const st = await eng.addLeaves(chain.leaves);
  assert.equal(st.intents[0]?.state, "refunded");
  assert.equal(st.notes.filter((n) => n.assetId === 0n && n.value === 250n * U).length, 1);
});

test("withdraw binds the recipient and reserves the note; spent notes cannot be withdrawn", async () => {
  const { eng, prover } = await funded(321n * U);
  const note = eng.state().notes[0];
  assert.ok(note);
  const w = await eng.proveWithdraw({ commitment: note.commitment, recipient: ALICE });
  const pub = (prover.calls[1] as { pub: bigint[] }).pub;
  assert.equal(pub[6], 321n * U, "publicOut == the note's value");
  assert.equal(pub[7], extHashWithAddress(ALICE, w.js.encryptedNotes[0], w.js.encryptedNotes[1]));
  await assert.rejects(eng.proveWithdraw({ commitment: note.commitment, recipient: ALICE }), /not spendable/);
  eng.markSpent([note.nullifier]);
  assert.equal(eng.state().notes[0]?.spent, true);
});

test("a BERRY note (asset 2) pays for no swap and is withdrawn as BERRY", async () => {
  const { eng, prover } = await funded(100n * U, 2n);
  const note = eng.state().notes[0];
  assert.deepEqual([note?.assetId, note?.value], [2n, 100n * U]);
  for (const dir of [0, 1] as const) await assert.rejects(eng.proveIntent({ dir, amount: 1n, minOut: 0n, maxSlipBps: 100n, deadline: 1_900_000_000n }), /no single shielded note/);
  const w = await eng.proveWithdraw({ commitment: note!.commitment, recipient: ALICE });
  assert.deepEqual([w.assetId, w.amount], [2n, 100n * U]);
  assert.deepEqual(prover.calls.map((c) => (c as { pub: bigint[] }).pub[8]), [2n, 2n], "both proofs are for asset 2");
});

test("lock() forgets everything", async () => {
  const { eng } = await funded();
  eng.lock();
  const st = eng.state();
  assert.deepEqual([st.unlocked, st.notes.length, st.intents.length, st.treeSize], [false, 0, 0, 0]);
  await assert.rejects(eng.proveDeposit({ assetId: 0n, amount: 1n, caller: ALICE }), /locked/);
});

test("tree rollover: notes in a completed tree stay spendable against its final root", async () => {
  const prover = new RecordingProver();
  const eng = new ZkEngine(prover, 2); // 4 leaves per tree
  eng.unlock(SIG_A);
  const chain = new FakeChain(2);
  const dep = await eng.proveDeposit({ assetId: 0n, amount: 5n * U, caller: ALICE });
  chain.pushPair(dep.js.commitments, dep.js.encryptedNotes); // leaves 0, 1 of tree 0
  chain.push(77n, "0x00");
  chain.push(78n, "0x00"); // tree 0 is full
  let st = await eng.addLeaves(chain.leaves);
  const oldRoot = st.root;
  chain.push(79n, "0x00"); // rolls over: leaf 0 of tree 1
  st = await eng.addLeaves(chain.leaves);
  assert.equal(st.treeId, 1);
  assert.equal(st.treeSize, 1);
  assert.notEqual(st.root, oldRoot);
  const note = st.notes[0];
  assert.ok(note && note.value === 5n * U);
  await eng.proveWithdraw({ commitment: note.commitment, recipient: ALICE });
  const pub = (prover.calls.at(-1) as { pub: bigint[] }).pub;
  assert.equal(pub[0], oldRoot, "a note of the completed tree is proven against that tree's final root");
});
