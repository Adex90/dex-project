// Reference implementation of the intent-note model and the batch clearing maths. The circuit, the Go Automator
// (bots/automator) and the Foundry fixtures are all checked against THIS file (and against each other).
import { keccak256, toBytes } from "viem";
import { FIELD, DEPTH, dummyNote } from "./lib.mjs";

const lab = (s) => BigInt(keccak256(toBytes(s))) % FIELD;
export const BATCH_PUBKEY = lab("StrawberrySwap.batch.pubkey");
export const WAD = 10n ** 18n;
export const BPS = 10_000n;
export const FEE_BPS = 5n; // DarkPool.FEE_BPS: charged on the net flow only
export const MIN_SWAPS = 2n; // DarkPool.MIN_SWAPS: the anonymity floor [audit M-6]
export const NO_ORACLE_BOUND = 10_000n; // maxSlipBps of an order whose minOut is its only bound (a limit order)

/** Intent note: a note owned by the unspendable BATCH_PUBKEY whose blinding commits to the swap terms. */
export function intentNote(h, { dir, value, destPubKey, refundPubKey, destBlinding, minOut, maxSlipBps = NO_ORACLE_BOUND, deadline }) {
  const intentBlinding = h(destPubKey, refundPubKey, destBlinding, minOut, maxSlipBps, deadline);
  return {
    dir, value, destPubKey, refundPubKey, destBlinding, minOut, maxSlipBps, deadline,
    // as an ordinary note (what the user's JoinSplit must create):
    assetId: BigInt(dir), pubKey: BATCH_PUBKEY, blinding: intentBlinding,
    commitment: h(BigInt(dir), value, BATCH_PUBKEY, intentBlinding),
  };
}

// The nullifier key is the intent's secret destBlinding, never a public constant (Phase-8 audit H-7).
export const nullifierOf = (h, commitment, leafIndex, destBlinding) => h(commitment, BigInt(leafIndex), destBlinding);

/**
 * What an output's owner was paid, as the proof publishes it: masked with a hash that only they and whoever holds the opening
 * can compute, another one for every other amount, because the commitment is.
 */
export const maskOf = (h, destBlinding, commitment) => h(destBlinding, commitment);
export const maskAmount = (h, destBlinding, commitment, amount) => (amount + maskOf(h, destBlinding, commitment)) % FIELD;
export const unmask = (h, destBlinding, commitment, masked) => (BigInt(masked) - maskOf(h, destBlinding, commitment) + FIELD) % FIELD;

/**
 * Pure clearing maths. swaps: [{dir, value}] -> price, payouts, fee, nets. Mirrors the circuit and the Go batcher.
 * The fee is F = floor(feeBps * Z / 10^4) of the net amount Z the pool pays, shared by the swaps paid in that asset in
 * proportion to their payouts, each share rounded up.
 */
export function clear(X, Y, swaps, adv = {}, feeBps = FEE_BPS) {
  let A0 = 0n, A1 = 0n;
  for (const s of swaps) (s.dir === 0 ? (A0 += s.value) : (A1 += s.value));
  const D = X + A0, Nn = Y + A1;
  let pLo = (WAD * Nn) / D, pRem = (WAD * Nn) % D;
  // ADVERSARIAL knobs (tests only): a malicious prover who keeps every equation consistent by shifting remainders.
  if (adv.pLoDelta) { pLo -= adv.pLoDelta; pRem += adv.pLoDelta * D; }   // understate the clearing price
  const pHi = pLo + 1n;
  let O0 = 0n, O1 = 0n;
  const out = swaps.map((s, i) => {
    const [num, den] = s.dir === 0 ? [pLo, WAD] : [WAD, pHi];
    let o = (s.value * num) / den, rem = (s.value * num) % den;
    if (adv.skim === i) { o -= 1n; rem += den; }                           // skim 1 wei, remainder 'fixed up'
    s.dir === 0 ? (O1 += o) : (O0 += o);
    return { o, rem };
  });
  const d0 = A0 - O0, d1 = A1 - O1;
  const Z = [d0 < 0n ? -d0 : 0n, d1 < 0n ? -d1 : 0n], G = [O0, O1], F = [0n, 0n], Frem = [0n, 0n], feeOut = [0n, 0n];
  for (const k of [0, 1]) {
    F[k] = (feeBps * Z[k]) / BPS; Frem[k] = (feeBps * Z[k]) % BPS;
    if (adv.feeDelta && F[k] > 0n) { F[k] -= adv.feeDelta; Frem[k] += adv.feeDelta * BPS; } // raise less than the fee
  }
  out.forEach((x, i) => {
    const k = 1 - swaps[i].dir;                                             // the asset this swap receives
    x.fee = G[k] === 0n ? 0n : (F[k] * x.o + G[k] - 1n) / G[k];
    x.feeRem = x.fee * G[k] - F[k] * x.o;
    if (adv.overcharge === i) { x.fee += 1n; x.feeRem += G[k]; }            // take 1 wei more from one user
    x.net = x.o - x.fee;
    feeOut[k] += x.fee;
  });
  return {
    A0, A1, O0, O1, pLo, pRem, pHi, out, F0: F[0], F1: F[1], F0rem: Frem[0], F1rem: Frem[1], feeOut0: feeOut[0], feeOut1: feeOut[1],
    netIn0: d0 > 0n ? d0 : 0n, netOut0: Z[0] - feeOut[0],
    netIn1: d1 > 0n ? d1 : 0n, netOut1: Z[1] - feeOut[1],
  };
}

/** Whether a payout respects the order's bound against the oracle price P [audit P-9], as the circuit checks it. */
export const withinSlip = ({ dir, value, maxSlipBps }, net, P) =>
  net * (dir === 0 ? WAD : P) * BPS >= value * (dir === 0 ? P : WAD) * (BPS - maxSlipBps);

/**
 * Build the circuit input for N slots. items: [{mode:'swap'|'refund', note: intentNote, index}] — active slots first.
 * P: the oracle price, by default the pool's own; it goes in only when the batch has a swap.
 */
export function buildBatchInput(h, tree, items, { X, Y, tNow, N, P = (Y * WAD) / X, feeBps = FEE_BPS, minSwaps = MIN_SWAPS, adv = {} }) {
  if (items.length > N) throw new Error("too many items");
  const swaps = items.filter((i) => i.mode === "swap").map((i) => ({ dir: i.note.dir, value: i.note.value }));
  const c = clear(X, Y, swaps, adv, feeBps);
  let si = 0;
  const slots = items.map((it) => {
    const n = it.note;
    const idx = BigInt(it.index);
    const path = tree.path(it.index);
    const nf = nullifierOf(h, n.commitment, it.index, n.destBlinding);
    const isSwap = it.mode === "swap";
    const { o, rem, fee, feeRem, net } = isSwap ? c.out[si++] : { o: 0n, rem: 0n, fee: 0n, feeRem: 0n };
    const outAsset = isSwap ? BigInt(1 - n.dir) : BigInt(n.dir);
    const outValue = isSwap ? net : n.value;
    const outPub = isSwap ? n.destPubKey : n.refundPubKey;
    const commitment = h(outAsset, outValue, outPub, n.destBlinding);
    return {
      isSwap: isSwap ? 1n : 0n, isRefund: isSwap ? 0n : 1n, dir: BigInt(n.dir), value: n.value, outValue: o, rem, fee, feeRem,
      destPubKey: n.destPubKey, refundPubKey: n.refundPubKey, destBlinding: n.destBlinding, minOut: n.minOut, maxSlipBps: n.maxSlipBps, deadline: n.deadline,
      pathElements: path.pathElements, pathIndices: path.pathIndices.map(BigInt),
      nullifier: nf, commitment, masked: maskAmount(h, n.destBlinding, commitment, outValue),
    };
  });
  const zeroPath = { pathElements: Array(DEPTH).fill(0n), pathIndices: Array(DEPTH).fill(0n) };
  while (slots.length < N) slots.push({ isSwap: 0n, isRefund: 0n, dir: 0n, value: 0n, outValue: 0n, rem: 0n, fee: 0n, feeRem: 0n, destPubKey: 0n, refundPubKey: 0n, destBlinding: 0n, minOut: 0n, maxSlipBps: 0n, deadline: 0n, ...zeroPath, nullifier: 0n, commitment: 0n, masked: 0n });
  const col = (k) => slots.map((s) => s[k]);
  return {
    root: tree.root, tNow: BigInt(tNow), X, Y, netIn0: c.netIn0, netIn1: c.netIn1, netOut0: c.netOut0, netOut1: c.netOut1,
    P: swaps.length ? P : 0n, feeBps, feeOut0: c.feeOut0, feeOut1: c.feeOut1, minSwaps,
    nullifier: col("nullifier"), commitment: col("commitment"), masked: col("masked"),
    isSwap: col("isSwap"), isRefund: col("isRefund"), dir: col("dir"), value: col("value"), outValue: col("outValue"), rem: col("rem"), fee: col("fee"), feeRem: col("feeRem"),
    destPubKey: col("destPubKey"), refundPubKey: col("refundPubKey"), destBlinding: col("destBlinding"), minOut: col("minOut"), maxSlipBps: col("maxSlipBps"), deadline: col("deadline"),
    pathElements: col("pathElements"), pathIndices: col("pathIndices"),
    pLo: c.pLo, pRem: c.pRem, F0: c.F0, F1: c.F1, F0rem: c.F0rem, F1rem: c.F1rem,
  };
}
