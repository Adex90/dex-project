// Reference implementation of the proofs of innocence (circuits/poi, docs/POI_DESIGN.md): the records that anyone rebuilds
// from the pool's events, the two trees made of them, and the circuits' inputs.
import { keccak256, toBytes } from "viem";
import { DEPTH, FIELD, Tree, ZERO, makeNote, dummyNote, rand } from "./lib.mjs";
import { intentNote } from "./batch.lib.mjs";

export const BATCH = 1n; // poi/common.circom
export const STEPS = 4; // poi/poi_path.circom

/**
 * One record per note, from the pool's events alone and in chain order: { position, commitment, spent: [a, b], deposit }.
 * Events: { name: "Nullified", nullifier }, { name: "NoteInserted", leafIndex, commitment }, { name: "NoteDeposited" } and
 * { name: "BatchSettled", firstLeaf }; others are ignored. A join-split spends two and makes two; a deposit says so
 * afterwards. A batch spends n and makes n, and says so afterwards too: without BatchSettled a batch of two orders would
 * read like a join-split, and tie one user's order to another's payout.
 */
export function recordsFromEvents(events) {
  const records = [];
  let spent = [], made = [];
  const joinSplit = () => {
    if (!spent.length && !made.length) return;
    if (spent.length !== 2 || made.length !== 2) throw new Error(`a join-split that spent ${spent.length} and made ${made.length}`);
    for (const m of made) records.push({ ...m, spent, deposit: false });
    spent = []; made = [];
  };
  for (const e of events) {
    if (e.name === "Nullified") { if (made.length) joinSplit(); spent.push(e.nullifier); }
    else if (e.name === "NoteInserted") made.push({ position: e.leafIndex, commitment: e.commitment });
    else if (e.name === "NoteDeposited") { joinSplit(); for (const r of records.slice(-2)) r.deposit = true; }
    else if (e.name === "BatchSettled") {
      if (!made.length || made[0].position !== e.firstLeaf || made.length !== spent.length) throw new Error("a batch that did not make the notes before it");
      made.forEach((m, i) => records.push({ ...m, spent: [spent[i], BATCH], deposit: false }));
      spent = []; made = [];
    }
  }
  joinSplit();
  return records;
}

export const recordOf = (h, r) => h(r.commitment, ...r.spent);

/** A tree of the records that `keep` chooses, each at its note's own position; the pool's empty leaf elsewhere. */
class RecordTree extends Tree {
  constructor(h, records, keep) {
    super(h);
    records.forEach((r, i) => {
      if (r.position !== i) throw new Error(`the record of note ${r.position} is out of place`);
      this.insert(keep(r) ? recordOf(h, r) : ZERO);
    });
    this.layers = [this.leaves]; // each layer once, from the one below
    for (let l = 0; l < DEPTH; l++) this.layers.push(super.layer.call({ leaves: this.layers[l], zeros: this.zeros.slice(l), h }, 1));
  }
  layer(level) { return this.layers[level]; }
}
/** A publisher's set: `approves(record)` for each note that a deposit made. */
export const poiSet = (h, records, approves) => new RecordTree(h, records, (r) => r.deposit && approves(r));
export const historyTree = (h, records) => new RecordTree(h, records, (r) => !r.deposit);

const emptyNote = (h, assetId) => { const n = dummyNote(h, assetId); return { ...n, key: n.privKey, index: 0, empty: true }; };
const opening = (n) => [n.assetId, n.key, n.blinding, BigInt(n.index)];
export const nullifierOf = (h, n) => h(n.commitment, BigInt(n.index), n.key);

const lab = (s) => BigInt(keccak256(toBytes(s))) % FIELD;
/** The empty note that the wallet spends as input `slot`: paddingNote in frontend/src/zk/notes.ts, written independently. */
export function walletPadding(h, privKey, assetId, seed, slot) {
  const key = h(lab("StrawberrySwap.padding.key"), privKey, seed, BigInt(slot));
  return { ...makeNote(h, { assetId, value: 0n, privKey: key, blinding: h(lab("StrawberrySwap.padding.blinding"), privKey, seed, BigInt(slot)) }), key, index: 0, empty: true };
}

/**
 * The path that the wallet recorded in wallet-path.golden.json (frontend/zk-tests/padding.test.ts): its records, and its two
 * withdrawals as MiniPool returns them. Everything secret comes from the signature, but for the order's destBlinding, which
 * the wallet reads in its own memo on the chain.
 */
export function walletPath(h, g) {
  const key = BigInt(keccak256(g.signature)) % FIELD; // deriveKeys in frontend/src/zk/notes.ts
  const events = g.events.map((e) => ({ ...e, nullifier: e.nullifier && BigInt(e.nullifier), commitment: e.commitment && BigInt(e.commitment) }));
  const records = recordsFromEvents(events), at = (index, noteKey, made) => ({ commitment: records[index].commitment, index, key: noteKey, made });
  const deposit = (index) => at(index, key, { by: "deposit", from: walletPadding(h, key, 0n, records[index].commitment, 0), padding: walletPadding(h, key, 0n, records[index].commitment, 1) });
  const beside = (note, assetId) => walletPadding(h, key, assetId, nullifierOf(h, note), 1);
  const withdraw = (note, assetId) => { const padding = beside(note, assetId); return { note, padding, swapped: false, nullifier: [nullifierOf(h, note), nullifierOf(h, padding)] }; };
  const paid = deposit(g.deposits[0]), order = at(g.order.index, BigInt(g.order.destBlinding), { by: "transfer", from: paid, padding: beside(paid, 0n), swapped: false });
  return { events, records, payout: withdraw(at(g.payout, key, { by: "batch", from: order, padding: emptyNote(h), swapped: false }), 1n), direct: withdraw(deposit(g.deposits[1]), 0n) };
}

/**
 * The pool in miniature: `events` is what its chain shows everybody, and the notes it returns are what their owner knows:
 * { commitment, index, key, ... } and `made`, how the note came to be ({ by, spent, from, padding, swapped }).
 */
export class MiniPool {
  constructor(h) { this.h = h; this.events = []; this.next = 0; }

  #user(assetId, value) { const n = makeNote(this.h, { assetId, value }); return { ...n, key: n.privKey }; }

  /** `inputs`: a real note and what is spent beside it (an empty note, unless the test cheats). */
  #joinSplit(by, [from, padding], outputs, swapped = false) {
    const spent = (swapped ? [padding, from] : [from, padding]).map((n) => nullifierOf(this.h, n));
    for (const nullifier of spent) this.events.push({ name: "Nullified", nullifier });
    return outputs.map((o) => this.#insert(o, { by, spent, from, padding, swapped }));
  }
  #insert(note, made) {
    this.events.push({ name: "NoteInserted", leafIndex: this.next, commitment: note.commitment });
    return { ...note, index: this.next++, made };
  }

  /** depositNote. `note` deposits that very note once more, `twice` makes it in both outputs, `spending` is a note of the
   *  pool that goes into the deposit too (its value adds to the output's). */
  deposit(value, { assetId = 0n, note, twice = false, spending } = {}) {
    const first = note ?? this.#user(assetId, value + (spending?.value ?? 0n));
    const [made] = this.#joinSplit("deposit", [spending ?? emptyNote(this.h, assetId), emptyNote(this.h, assetId)], [first, twice ? first : this.#user(assetId, 0n)]);
    this.events.push({ name: "NoteDeposited" });
    return made;
  }
  /** transferNote into an order. `beside`: a real note instead of the empty input. `like`: the same secrets as another
   *  order, which makes the same note. `last`: the order is the second output. */
  order(from, { value = from.value, refund = false, swapped = false, last = false, beside, like } = {}) {
    const h = this.h, dir = Number(from.assetId), user = like?.user ?? rand(), pub = h(user), destBlinding = like?.note.key ?? rand();
    const intent = { ...intentNote(h, { dir, value, destPubKey: pub, refundPubKey: pub, destBlinding, minOut: 0n, deadline: 2_000_000_000n }), assetId: from.assetId, key: destBlinding };
    const outputs = [intent, this.#user(from.assetId, from.value - value)];
    const made = this.#joinSplit("transfer", [from, beside ?? emptyNote(h, from.assetId)], last ? outputs.reverse() : outputs, swapped);
    return { note: made[last ? 1 : 0], change: made[last ? 0 : 1], value, refund, user, pub };
  }
  /** transferNote to oneself, making the very same note again. */
  again(note) { return this.#joinSplit("transfer", [note, emptyNote(this.h, note.assetId)], [note, this.#user(note.assetId, 0n)])[0]; }
  /** settleBatch: every order gets a note under its own destBlinding (batch_swap.circom), as a swap or as a refund. */
  settle(orders) {
    const h = this.h, spent = orders.map((o) => nullifierOf(h, o.note)), firstLeaf = this.next;
    for (const nullifier of spent) this.events.push({ name: "Nullified", nullifier });
    orders.forEach((o, i) => {
      const n = { assetId: o.refund ? o.note.assetId : 1n - o.note.assetId, value: o.refund ? o.value : 2n * o.value, key: o.user, blinding: o.note.key };
      o.payout = this.#insert({ ...n, commitment: h(n.assetId, n.value, o.pub, n.blinding) }, { by: "batch", spent: [spent[i], BATCH], from: o.note, padding: emptyNote(h), swapped: false });
    });
    this.events.push({ name: "Transfer" }, { name: "BatchSettled", firstLeaf }, { name: "BatchFee" }, { name: "Sync" });
  }
  /** withdrawNote of the whole note. */
  withdraw(note, { beside, swapped = false } = {}) {
    const padding = beside ?? emptyNote(this.h, note.assetId);
    const [out] = this.#joinSplit("withdrawal", [note, padding], [this.#user(note.assetId, 0n), this.#user(note.assetId, 0n)], swapped);
    this.events.push({ name: "NoteWithdrawn" });
    return { note, padding, swapped, nullifier: out.made.spent };
  }
}

/** The steps from a note's deposit to the note, oldest first: each one the note it made. */
export function stepsOf(note) {
  const steps = [];
  for (; note.made.by !== "deposit"; note = note.made.from) steps.unshift(note);
  return { deposit: note, steps };
}

/**
 * poi.circom's input (no `history`) or poi_path.circom's, for a withdrawal of MiniPool and a tag that says what for.
 * `idle` puts idle steps first, so that a path can sit anywhere among the circuit's steps.
 */
export function buildPoiInput({ set, history, withdrawal, tag, idle = 0 }) {
  const { deposit, steps } = stepsOf(withdrawal.note), at = set.path(deposit.index);
  const input = {
    aspRoot: set.root, nullifier: withdrawal.nullifier, tag,
    commitment: deposit.commitment, depositPadding: [deposit.made.from, deposit.made.padding].map(opening),
    pathElements: at.pathElements, pathIndices: at.pathIndices,
    key: withdrawal.note.key, padding: opening(withdrawal.padding), swapped: withdrawal.swapped ? 1n : 0n,
  };
  if (!history) { if (steps.length) throw new Error("poi.circom takes a deposit's own note"); return input; }
  if (idle + steps.length > STEPS) throw new Error(`a path of ${steps.length} steps`);
  const NONE = { made: 0n, key: 0n, padding: [0n, 0n, 0n, 0n], pathElements: Array(DEPTH).fill(0n), pathIndices: Array(DEPTH).fill(0) };
  const all = [...Array(idle).fill(null), ...steps, ...Array(STEPS - idle - steps.length).fill(null)];
  const step = (f, none) => all.map((s) => (s ? f(s) : none)), paths = step((s) => history.path(s.index), NONE);
  return {
    ...input, historyRoot: history.root,
    stepActive: step(() => 1n, 0n), stepBatch: step((s) => (s.made.by === "batch" ? 1n : 0n), 0n), stepSwapped: step((s) => (s.made.swapped ? 1n : 0n), 0n),
    stepMade: step((s) => s.commitment, 0n), stepKey: step((s) => s.made.from.key, 0n), stepPadding: step((s) => opening(s.made.padding), NONE.padding),
    stepPathElements: paths.map((p) => p.pathElements), stepPathIndices: paths.map((p) => p.pathIndices),
  };
}
