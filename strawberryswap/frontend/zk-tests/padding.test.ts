// The empty notes that the wallet spends beside its real ones. A proof of innocence (docs/POI_DESIGN.md) has to show that
// they were empty, so the wallet must be able to make every one of them again from the chain and the user's signature alone.
// The path below is also recorded in circuits/test/wallet-path.golden.json, where the circuits' tests prove it. That one is of a
// pool from before batch v3, so between the two every way to read what an order was paid is covered:
//   UPDATE_GOLDEN=1 npx tsx --test zk-tests/padding.test.ts     records a new one (only if the derivation is meant to change,
//   which breaks proofs of innocence for every transaction made before)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { Hex } from "viem";
import { ZkEngine, type JoinSplitCall, type IntentBundle } from "../src/zk/engine";
import { FIELD } from "../src/zk/field";
import { deriveKeys, makeNote, nullifierOf, openSelf, paddingNote, readOutput, swapOutputCommitment, type Note } from "../src/zk/notes";
import { H } from "../src/zk/poseidon";
import { ALICE, FakeChain, maskLikeTheProof, RecordingProver, SIG_A, SIG_B, U } from "./helpers";

/** The pool's events, in chain order, as JSON keeps them: numbers of the field as decimal strings. */
type PoolEvent =
  | { name: "Nullified"; nullifier: string }
  | { name: "NoteInserted"; leafIndex: number; commitment: string; encryptedNote: Hex }
  | { name: "NoteDeposited" | "NoteWithdrawn" }
  | { name: "BatchSettled"; firstLeaf: number };

/** Alice deposits, orders with part of it, and withdraws what the order brought. She also withdraws another deposit directly.
 *  Bob's order shares her batch. Both use the wallet's engine; only the relay is played here. */
async function record(): Promise<PoolEvent[]> {
  const events: PoolEvent[] = [], chain = new FakeChain();
  const [alice, bob] = [SIG_A, SIG_B].map((s) => { const e = new ZkEngine(new RecordingProver()); e.unlock(s); return e; }) as [ZkEngine, ZkEngine];
  const insert = (commitment: bigint, encryptedNote: Hex) => {
    const { index } = chain.push(commitment, encryptedNote);
    events.push({ name: "NoteInserted", leafIndex: index, commitment: commitment.toString(), encryptedNote });
    return index;
  };
  const joinSplit = (js: JoinSplitCall) => {
    for (const n of js.nullifiers) events.push({ name: "Nullified", nullifier: BigInt(n).toString() });
    return js.commitments.map((c, i) => insert(BigInt(c), js.encryptedNotes[i] as Hex));
  };
  const sync = () => Promise.all([alice, bob].map((e) => e.addLeaves(chain.leaves)));
  const deposit = async (who: ZkEngine, assetId: bigint, amount: bigint) => { joinSplit((await who.proveDeposit({ assetId, amount, caller: ALICE })).js); events.push({ name: "NoteDeposited" }); };
  const withdraw = async (value: bigint) => {
    const note = alice.state().notes.find((n) => n.value === value && !n.spent);
    joinSplit((await alice.proveWithdraw({ commitment: note!.commitment, recipient: ALICE })).js);
    events.push({ name: "NoteWithdrawn" });
  };

  await deposit(bob, 1n, 2_000n * U);
  await deposit(alice, 0n, 100n * U);
  await deposit(alice, 0n, 5n * U);
  await sync();
  const orders: { b: IntentBundle; dir: 0 | 1; index: number; payout: bigint }[] = [];
  for (const [who, dir, amount, payout] of [[alice, 0, 60n * U, 119n * U], [bob, 1, 100n * U, 49n * U]] as const) {
    const b = await who.proveIntent({ dir, amount, minOut: 0n, maxSlipBps: 100n, deadline: 1_900_000_000n });
    orders.push({ b, dir, index: joinSplit(b.js)[0] as number, payout });
  }
  for (const o of orders) events.push({ name: "Nullified", nullifier: H(o.b.intentCommitment, BigInt(o.index), BigInt(o.b.opening.destBlinding)).toString() });
  const firstLeaf = chain.leaves.length;
  for (const { b, dir, payout } of orders) {
    const terms = { dir, value: 0n, destPubKey: BigInt(b.opening.destPubKey), refundPubKey: 0n, destBlinding: BigInt(b.opening.destBlinding), minOut: 0n, maxSlipBps: 0n, deadline: 0n };
    insert(swapOutputCommitment(terms, payout), maskLikeTheProof(terms.destBlinding, swapOutputCommitment(terms, payout), payout));
  }
  events.push({ name: "BatchSettled", firstLeaf });
  await sync();
  await withdraw(119n * U);
  await withdraw(5n * U);
  return events;
}

/** Everything a proof of innocence will need about Alice's transactions, from the events and her signature: throws if an
 *  empty note cannot be made again, or is not the one that the pool saw. */
async function recover(events: PoolEvent[], signature: Hex) {
  const { privKey, pubKey } = deriveKeys(signature), nullified = new Set(events.flatMap((e) => (e.name === "Nullified" ? [e.nullifier] : [])));
  const inserted = events.flatMap((e) => (e.name === "NoteInserted" ? [e] : [])), empties = new Set<string>();
  const empty = (assetId: bigint, seed: bigint, slot: number) => {
    const p = paddingNote(privKey, assetId, seed, slot), nullifier = nullifierOf(p.note, 0, p.privKey).toString();
    assert.equal(p.note.value, 0n);
    assert.ok(nullified.has(nullifier), `the empty note in slot ${slot} is one that the pool saw`);
    assert.ok(!empties.has(nullifier), "no empty note is used twice");
    empties.add(nullifier);
  };
  const spentWithEmpty = (note: Note, index: number) => { // by an order or a withdrawal, whose first input is the real one
    const nullifier = nullifierOf(note, index, privKey);
    if (nullified.has(nullifier.toString())) empty(note.assetId, nullifier, 1);
  };
  const deposits: number[] = [], out: { order?: { index: number; destBlinding: string }; payout?: number } = {};
  for (const e of inserted) {
    const mine = await openSelf(privKey, e.encryptedNote);
    if (mine?.kind === "note") { // a deposit's note, or the change of an order
      const note = makeNote(mine.assetId, mine.value, pubKey, mine.blinding);
      assert.equal(note.commitment.toString(), e.commitment);
      if (events[events.indexOf(e) + 2]?.name === "NoteDeposited") {
        deposits.push(e.leafIndex);
        empty(mine.assetId, note.commitment, 0);
        empty(mine.assetId, note.commitment, 1);
      }
      spentWithEmpty(note, e.leafIndex);
    } else if (mine?.kind === "intent") out.order = { index: e.leafIndex, destBlinding: mine.destBlinding.toString() };
  }
  const blinding = BigInt(out.order?.destBlinding ?? 0);
  for (const e of inserted) {
    const may = await readOutput(blinding, BigInt(e.commitment), e.encryptedNote);
    const paid = may.map((o) => makeNote(BigInt(o.assetOut), o.value, pubKey, blinding)).find((n) => n.commitment.toString() === e.commitment);
    if (!paid) continue;
    out.payout = e.leafIndex;
    spentWithEmpty(paid, e.leafIndex);
  }
  return { deposits, ...out, empties };
}

const golden = new URL("../../circuits/test/wallet-path.golden.json", import.meta.url);

test("every empty note can be made again from the chain and the signature alone", async () => {
  const events = await record(), found = await recover(events, SIG_A);
  assert.deepEqual([found.deposits, found.order?.index, found.payout], [[2, 4], 6, 10]);
  assert.equal(found.empties.size, 7, "two per deposit; one for the order and for each withdrawal");
  if (process.env.UPDATE_GOLDEN) writeFileSync(golden, JSON.stringify({ about: "Made by the wallet's own code: frontend/zk-tests/padding.test.ts. The signature is a test wallet's.", signature: SIG_A, deposits: found.deposits, order: found.order, payout: found.payout, events }, null, 1) + "\n");
  const bob = await recover(events, SIG_B);
  assert.deepEqual([bob.deposits, bob.empties.size], [[0], 3], "Bob finds his own deposit and order, and nothing of Alice's");
});

test("the derivation has not changed since the path was recorded", async () => {
  const g = JSON.parse(readFileSync(golden, "utf8")) as { signature: Hex; events: PoolEvent[]; deposits: number[]; order: { index: number; destBlinding: string }; payout: number };
  const found = await recover(g.events, g.signature);
  assert.deepEqual([found.deposits, found.order, found.payout, found.empties.size], [g.deposits, g.order, g.payout, 7]);
});

test("both secrets of an empty note depend on the wallet's key, the seed and the slot", () => {
  const base = paddingNote(5n, 1n, 77n, 0), others = [paddingNote(6n, 1n, 77n, 0), paddingNote(5n, 1n, 78n, 0), paddingNote(5n, 1n, 77n, 1)];
  assert.deepEqual(base, paddingNote(5n, 1n, 77n, 0));
  const secrets = [base, ...others].flatMap((p) => [p.privKey, p.note.blinding]);
  assert.equal(new Set(secrets).size, 8, "all different: without the key, nobody can work out either of them");
  assert.ok(secrets.every((x) => x > 0n && x < FIELD) && base.note.pubKey === H(base.privKey) && base.note.assetId === 1n && base.note.value === 0n);
});
