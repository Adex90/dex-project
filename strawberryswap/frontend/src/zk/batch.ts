import type { Hex } from "viem";
import { H } from "./poseidon";
import { maskAmount, refundOutputCommitment, type IntentTerms } from "./notes";
import type { NoteTree } from "./tree";

/** What the pool ties a batch proof to: its state, its rules, and the chain's clock. */
export interface BatchContext {
  /** DarkPool.effectiveReserves(): the pool takes a proof made with them for a while after they changed. */
  x: bigint;
  y: bigint;
  feeBps: bigint;
  minSwaps: bigint;
  /** DarkPool.batchSize(): the slots of its circuit. */
  size: number;
  /** The latest block's time. The pool takes the proof for BATCH_CLOCK_WINDOW (300 s) from then on. */
  now: bigint;
}

/** An expired order: its terms, its note's commitment, and the note's place in the tree. */
export interface ExpiredOrder {
  terms: IntentTerms;
  commitment: bigint;
  index: number;
}

/** The exact tuple `DarkPool.settleBatch` takes as `Batch`. */
export interface BatchCall {
  proof: Hex;
  root: Hex;
  tNow: bigint;
  nullifiers: readonly Hex[];
  commitments: readonly Hex[];
  encryptedNotes: readonly Hex[];
  in0: bigint;
  in1: bigint;
  out0: bigint;
  out1: bigint;
  X: bigint;
  Y: bigint;
  P: bigint;
  feeOut0: bigint;
  feeOut1: bigint;
}

export interface BatchWitness {
  /** snarkjs input.json (decimal strings). Contains private data: never leaves the worker. */
  input: Record<string, unknown>;
  /** The public signals in the order of DarkPool.settleBatch, the empty slots included. */
  publicSignals: bigint[];
  nullifiers: bigint[];
  commitments: bigint[];
  /** The amount of each output, masked for its owner. */
  masked: bigint[];
}

const WAD = 10n ** 18n;
const s = (v: bigint): string => v.toString();

/** The key is the order's own destBlinding, so nobody can tell from the chain which order was spent. */
export const intentNullifier = (o: ExpiredOrder): bigint => H(o.commitment, BigInt(o.index), o.terms.destBlinding);

/**
 * The witness of circuits/batch_swap for a batch with refunds and nothing else, as the relay builds it for expired orders
 * (bots/automator/internal/batcher, `Witness`). Nothing is bought or sold, so every flow, the fee and the oracle's price are
 * zero, and anybody may send it: the pool asks for no price, no second order and no relay. Each order goes back whole, to the
 * key it was made with.
 */
export function buildRefundWitness(tree: NoteTree, orders: readonly ExpiredOrder[], c: BatchContext): BatchWitness {
  if (orders.length === 0 || orders.length > c.size) throw new Error(`a batch takes 1 to ${c.size} orders`);
  if (orders.some((o) => o.terms.deadline >= c.now)) throw new Error("an order can be refunded only after its deadline");
  if (c.x <= 0n) throw new Error("the pool has no reserves");
  const empty = Array.from({ length: c.size - orders.length }, () => 0n);
  const zeroPath = { elements: new Array<bigint>(tree.depth).fill(0n), bits: new Array<number>(tree.depth).fill(0) };
  const paths = [...orders.map((o) => tree.path(o.index)), ...empty.map(() => zeroPath)];
  const slots = (of: (o: ExpiredOrder) => bigint): string[] => [...orders.map(of), ...empty].map(s);
  const none = new Array<string>(c.size).fill("0"); // what only a swap has
  const nullifiers = orders.map(intentNullifier);
  const commitments = orders.map((o) => refundOutputCommitment(o.terms));
  const masked = orders.map((o, i) => maskAmount(o.terms.destBlinding, commitments[i] as bigint, o.terms.value));
  const root = tree.root;
  const input = {
    root: s(root), tNow: s(c.now), X: s(c.x), Y: s(c.y), netIn0: "0", netIn1: "0", netOut0: "0", netOut1: "0",
    P: "0", feeBps: s(c.feeBps), feeOut0: "0", feeOut1: "0", minSwaps: s(c.minSwaps),
    nullifier: [...nullifiers, ...empty].map(s), commitment: [...commitments, ...empty].map(s), masked: [...masked, ...empty].map(s),
    isSwap: none, isRefund: slots(() => 1n), dir: slots((o) => BigInt(o.terms.dir)), value: slots((o) => o.terms.value),
    outValue: none, rem: none, fee: none, feeRem: none,
    destPubKey: slots((o) => o.terms.destPubKey), refundPubKey: slots((o) => o.terms.refundPubKey), destBlinding: slots((o) => o.terms.destBlinding),
    minOut: slots((o) => o.terms.minOut), maxSlipBps: slots((o) => o.terms.maxSlipBps), deadline: slots((o) => o.terms.deadline),
    pathElements: paths.map((p) => p.elements.map(s)), pathIndices: paths.map((p) => p.bits.map(String)),
    // The pool's own price, which the circuit works out in any case.
    pLo: s((WAD * c.y) / c.x), pRem: s((WAD * c.y) % c.x), F0: "0", F1: "0", F0rem: "0", F1rem: "0",
  };
  return {
    input, nullifiers, commitments, masked,
    publicSignals: [root, c.now, c.x, c.y, 0n, 0n, 0n, 0n, 0n, c.feeBps, 0n, 0n, c.minSwaps, ...nullifiers, ...empty, ...commitments, ...empty, ...masked, ...empty],
  };
}
