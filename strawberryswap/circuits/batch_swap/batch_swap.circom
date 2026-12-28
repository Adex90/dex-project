pragma circom 2.1.9;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";
include "../lib/merkle.circom";

/*
 * StrawberrySwap BatchSwap — aggregates N shielded swap intents into ONE net state transition for
 * DarkPool.settleBatch, at a single uniform clearing price derived from the AMM curve.
 *
 * ═══ THE INTENT NOTE (how users stay in custody of their keys) ═══════════════════════════════════
 *  A user first spends one of their own notes with an ordinary JoinSplit (client side, with their key) into an
 *  INTENT NOTE:
 *        commitment = Poseidon(assetIn, value, BATCH_PUBKEY, intentBlinding)
 *        intentBlinding = Poseidon(destPubKey, refundPubKey, destBlinding, minOut, maxSlipBps, deadline)
 *  BATCH_PUBKEY is a constant with no known Poseidon preimage, so NO ONE can spend an intent note with a JoinSplit
 *  (that circuit requires Poseidon(privKey) == pubKey). The ONLY way to spend it is this circuit, which can only
 *  pay `destPubKey` at least `minOut`, and at most `maxSlipBps` below the oracle's price (before the deadline), or
 *  return the funds to `refundPubKey` (after it).
 *  The Automator therefore learns the intent but can never redirect or keep the funds.
 *  Nullifier of an intent note: Poseidon(commitment, leafIndex, destBlinding). destBlinding is bound inside the
 *  commitment (through intentBlinding), so each note has exactly one nullifier; it is known only to the user and to
 *  whoever holds the opening, so an observer cannot link a spent intent to the transaction that created it. (A
 *  PUBLIC nullifier key made every batch slot linkable to its creator: Phase-8 audit H-7.)
 *
 * ═══ PRICE: closed form, no solver ═════════════════════════════════════════════════════════════════
 *  Let X, Y be the effective reserves, A0/A1 the gross amounts of token0/token1 SOLD into the pool, and
 *      q = (Y + A1) / (X + A0).
 *  If every token0-seller is paid s·q token1 and every token1-seller s/q token0, the pool ends at
 *      X' = Y/q,  Y' = q·X   ⇒   X'·Y' = X·Y   EXACTLY (zero fee, K preserved).
 *  With integers: pLo = ⌊WAD·(Y+A1)/(X+A0)⌋ pays token0-sellers; pHi = pLo+1 pays token1-sellers. Both round
 *  AGAINST the user (≤ 1e-18 relative), so K' >= K always holds and DarkPool's on-chain K check never trips on a
 *  well-formed batch. The price is a FUNCTION OF THE PUBLIC DATA (X, Y, nets): the prover has no freedom.
 *
 * ═══ FEE: on the net flow only ═══════════════════════════════════════════════════════════════════
 *  Orders that offset each other inside the batch pay nothing. Let Z be the net amount the pool pays of an asset before
 *  the fee, F = ⌊feeBps·Z/10⁴⌋, and G the gross payouts of that asset. Each swap paid in it gives up ⌈F·o/G⌉ of its
 *  payout o. feeOutK is the sum, F <= feeOutK < F + N. Z is public with or without a fee, so the fee reveals nothing; a
 *  fee on each order's size would let anyone solve for each side's total.
 *
 * ═══ PRIVACY BOUNDARY ═════════════════════════════════════════════════════════════════════════════
 *  Public: root, tNow, X, Y, the oracle price, the NET flow and fee per asset, and per intent one opaque nullifier, one
 *  opaque output commitment and one masked amount. Private: every individual size, owner, destination, bound and
 *  deadline, and the GROSS volumes A0/A1/O0/O1 (only their per-asset net is revealed). Leaks that remain, by
 *  arithmetic: the net imbalance. A batch has no swap or at least minSwaps, so no lone swap shows its size [audit M-6];
 *  whoever runs the Automator can still pair somebody with an order of their own.
 *
 * ═══ WHAT EACH OWNER WAS PAID ═════════════════════════════════════════════════════════════════════
 *  Without the exact amount of a note nobody can spend it, and the share of the fee depends on the other orders, so an
 *  owner cannot work it out. Whoever sends the batch must not be the one who tells them: it could tell them nothing. So
 *  the proof does. masked = amount + Poseidon(destBlinding, commitment), and only who knows the order's destBlinding can
 *  take the mask off. It is another one for every other amount, because the commitment is: an order that is tried again
 *  at another price gives nothing away. A refund looks like a swap.
 *
 * ═══ PUBLIC INPUTS — ORDER = DarkPool.settleBatch ═════════════════════════════════════════════════════
 *  [0] root  [1] tNow  [2] X  [3] Y  [4] netIn0  [5] netIn1  [6] netOut0  [7] netOut1
 *  [8] P  [9] feeBps  [10] feeOut0  [11] feeOut1  [12] minSwaps
 *  [13 .. 13+N)  nullifier[i]   [13+N .. 13+2N)  commitment[i]   [13+2N .. 13+3N)  masked[i]   (0 in padding slots)
 *  netInK = value the POOL receives of asset K, netOutK = value the pool pays, after the fee (at most one is non-zero).
 *  P = token0 priced in token1 by the oracle, 1e18; it is 0 exactly when the batch has no swap. The contract checks that
 *  it is the oracle's, and that feeBps and minSwaps are its own.
 *  tNow is a coarse clock supplied by the prover; the contract requires tNow <= block.timestamp <= tNow + window.
 *
 * ═══ STATEMENT per slot ═══════════════════════════════════════════════════════════════════════════
 *  mode ∈ {padding, swap, refund} (one-hot bits).  Active slots prove:
 *   S1 the intent note exists under `root` (Merkle) and its nullifier is correct;
 *   S2 swap  : tNow <= deadline, payout o = ⌊value·num/den⌋ (division verified with remainder), o' = o - fee >= minOut,
 *              o' at most maxSlipBps below value at P [audit P-9], output = Poseidon(1-dir, o', destPubKey, destBlinding);
 *   S3 refund: tNow > deadline,  output = Poseidon(dir, value, refundPubKey, destBlinding)  (same asset, full value);
 *   S4 padding: nullifier = commitment = masked = 0;
 *   S5 active: masked = the amount in the output + Poseidon(destBlinding, commitment).
 *  Refund slots contribute nothing to the aggregates (custody <-> custody), so they cannot move the price.
 *
 * KNOWN LIMITS: duplicate use of one intent note inside a batch is rejected by the contract's nullifier set, not here
 * (an N² in-circuit comparison would cost more than the whole price logic).
 */

// ---- constants (keccak256(label) mod BN254 field — nothing-up-my-sleeve; see circuits/test/batch.lib.mjs)
function BATCH_PUBKEY() { return 133414396539581031856283141735652113376156359968225558936463889054923919661; }
function WAD()          { return 1000000000000000000; }

template BatchSlot(levels) {
    // ---- shared context
    signal input root;
    signal input tNow;
    signal input pLo;
    signal input pHi;
    signal input P;
    // ---- public per-slot values
    signal input nullifier;
    signal input commitment;
    signal input masked;
    // ---- private witness
    signal input isSwap;
    signal input isRefund;
    signal input dir;             // asset sold into the pool: 0 = token0, 1 = token1
    signal input value;
    signal input outValue;        // payout o before the fee (swap mode)
    signal input rem;             // division remainder
    signal input fee;             // this swap's share of the fee, tied to the others' in BatchSwap
    signal input destPubKey;
    signal input refundPubKey;
    signal input destBlinding;
    signal input minOut;
    signal input maxSlipBps;
    signal input deadline;
    signal input pathElements[levels];
    signal input pathIndices[levels];
    // ---- gross contributions to the aggregates (private; swap slots only)
    signal output a0;             // token0 sold
    signal output a1;             // token1 sold
    signal output o0;             // token0 paid out, before the fee
    signal output o1;             // token1 paid out, before the fee
    signal output g0;             // fee withheld in token0
    signal output g1;             // fee withheld in token1

    // mode bits
    isSwap * (isSwap - 1) === 0;
    isRefund * (isRefund - 1) === 0;
    dir * (dir - 1) === 0;
    isSwap * isRefund === 0;
    signal active;
    active <== isSwap + isRefund;

    // ranges (keep every product far below the field order)
    component rV = Num2Bits(112);  rV.in <== value;
    component rO = Num2Bits(112);  rO.in <== outValue;
    component rR = Num2Bits(128);  rR.in <== rem;
    signal net;
    net <== outValue - fee;                               // what a swap is paid
    component rN = Num2Bits(112);  rN.in <== net;         // so fee <= outValue; and fee >= 0: see its share in BatchSwap
    component vz = IsZero();       vz.in <== value;
    active * vz.out === 0;        // an active slot moves a non-zero amount

    // S1: the intent note
    component ib = Poseidon(6);
    ib.inputs[0] <== destPubKey;
    ib.inputs[1] <== refundPubKey;
    ib.inputs[2] <== destBlinding;
    ib.inputs[3] <== minOut;
    ib.inputs[4] <== maxSlipBps;
    ib.inputs[5] <== deadline;
    component cmIn = Poseidon(4);
    cmIn.inputs[0] <== dir;
    cmIn.inputs[1] <== value;
    cmIn.inputs[2] <== BATCH_PUBKEY();
    cmIn.inputs[3] <== ib.out;
    component mp = MerkleInclusion(levels);
    mp.leaf <== cmIn.out;
    for (var i = 0; i < levels; i++) { mp.pathElements[i] <== pathElements[i]; mp.pathIndices[i] <== pathIndices[i]; }
    component member = ForceEqualIfEnabled();
    member.enabled <== active;
    member.in[0] <== root;
    member.in[1] <== mp.root;
    component idx = Bits2Num(levels);
    for (var i = 0; i < levels; i++) { idx.in[i] <== pathIndices[i]; }
    component nf = Poseidon(3);
    nf.inputs[0] <== cmIn.out;
    nf.inputs[1] <== idx.out;
    nf.inputs[2] <== destBlinding;                       // secret nullifier key [audit H-7]
    nullifier === active * nf.out;                       // S4: padding => 0

    // S2: a swap only up to the deadline (deadline - tNow >= 0); S3: a refund only after it (tNow - deadline - 1 >= 0)
    signal left;
    left <== (isSwap - isRefund) * (deadline - tNow);
    component rD = Num2Bits(64);   rD.in <== left - isRefund;

    // S2: o = floor(value * num / den) with (num, den) = dir ? (WAD, pHi) : (pLo, WAD)
    signal num;
    signal den;
    num <== pLo + dir * (WAD() - pLo);
    den <== WAD() + dir * (pHi - WAD());
    signal lhs;
    signal rhs;
    lhs <== value * num;
    rhs <== outValue * den;
    isSwap * (lhs - rhs - rem) === 0;                     // value*num = o*den + rem
    component remLt = LessThan(128);
    remLt.in[0] <== rem;
    remLt.in[1] <== den;
    isSwap * (1 - remLt.out) === 0;                       // 0 <= rem < den  ⇒  o is exactly the floor

    // The user's bounds count for swaps only: a refund depends on the deadline alone, whatever else the note says.
    signal above;
    above <== isSwap * (net - minOut);
    component rM = Num2Bits(112);  rM.in <== above;       // the user's absolute bound: net - minOut >= 0

    // S2: the user's bound against the oracle [audit P-9]
    //   token0 seller: net·WAD·10⁴ >= value·P·(10⁴ - slip)      token1 seller: net·P·10⁴ >= value·WAD·(10⁴ - slip)
    signal slip;
    slip <== isSwap * maxSlipBps;
    component rS = Num2Bits(14);   rS.in <== slip;
    component slipOk = LessEqThan(14);
    slipOk.in[0] <== slip;
    slipOk.in[1] <== 10000;
    slipOk.out === 1;
    signal payPrice;
    payPrice <== WAD() + dir * (P - WAD());               // dir 0: WAD, dir 1: P
    signal paid;
    signal owed;
    signal due;
    paid <== net * payPrice;
    owed <== value * (P + WAD() - payPrice);              // dir 0: P, dir 1: WAD
    due <== owed * (10000 - slip);
    component oracleOk = LessEqThan(208);                 // both sides < 2^112 · 2^80 · 2^14
    oracleOk.in[0] <== due;
    oracleOk.in[1] <== paid * 10000;
    isSwap * (1 - oracleOk.out) === 0;

    // output note
    signal outAsset;
    outAsset <== dir + isSwap * (1 - 2 * dir);            // swap: 1-dir, refund: dir
    signal sv;
    signal rv;
    sv <== isSwap * net;
    rv <== isRefund * value;
    signal pd;
    signal pr;
    pd <== isSwap * destPubKey;
    pr <== isRefund * refundPubKey;
    component cmOut = Poseidon(4);
    cmOut.inputs[0] <== outAsset;
    cmOut.inputs[1] <== sv + rv;
    cmOut.inputs[2] <== pd + pr;
    cmOut.inputs[3] <== destBlinding;
    commitment === active * cmOut.out;

    // S5: its amount, for its owner
    component mask = Poseidon(2);
    mask.inputs[0] <== destBlinding;
    mask.inputs[1] <== cmOut.out;
    masked === active * (sv + rv + mask.out);

    // aggregates
    signal f0;
    signal f1;
    f0 <== isSwap * (1 - dir);
    f1 <== isSwap * dir;
    a0 <== f0 * value;
    a1 <== f1 * value;
    o1 <== f0 * outValue;
    o0 <== f1 * outValue;
    g1 <== f0 * fee;
    g0 <== f1 * fee;
    (1 - isSwap) * fee === 0;
}

template BatchSwap(levels, N) {
    // ---- public (order = on-chain order)
    signal input root;
    signal input tNow;
    signal input X;
    signal input Y;
    signal input netIn0;
    signal input netIn1;
    signal input netOut0;
    signal input netOut1;
    signal input P;
    signal input feeBps;
    signal input feeOut0;
    signal input feeOut1;
    signal input minSwaps;
    signal input nullifier[N];
    signal input commitment[N];
    signal input masked[N];

    // ---- private
    signal input isSwap[N];
    signal input isRefund[N];
    signal input dir[N];
    signal input value[N];
    signal input outValue[N];
    signal input rem[N];
    signal input destPubKey[N];
    signal input refundPubKey[N];
    signal input destBlinding[N];
    signal input fee[N];
    signal input feeRem[N];
    signal input minOut[N];
    signal input maxSlipBps[N];
    signal input deadline[N];
    signal input pathElements[N][levels];
    signal input pathIndices[N][levels];
    signal input pLo;
    signal input pRem;
    signal input F0;                                // the fee to raise per asset, before rounding each share up
    signal input F1;
    signal input F0rem;
    signal input F1rem;

    // ---- public-value ranges
    component rT = Num2Bits(64);  rT.in <== tNow;
    component rX = Num2Bits(112); rX.in <== X;
    component rY = Num2Bits(112); rY.in <== Y;
    component r1 = Num2Bits(112); r1.in <== netIn0;
    component r2 = Num2Bits(112); r2.in <== netIn1;
    component r3 = Num2Bits(112); r3.in <== netOut0;
    component r4 = Num2Bits(112); r4.in <== netOut1;
    component r5 = Num2Bits(112); r5.in <== feeOut0;
    component r6 = Num2Bits(112); r6.in <== feeOut1;
    component r7 = Num2Bits(80);  r7.in <== P;
    component r8 = Num2Bits(14);  r8.in <== feeBps;
    component r9 = Num2Bits(8);   r9.in <== minSwaps;
    signal Z0;                                      // what the pool pays net, before the fee
    signal Z1;
    Z0 <== netOut0 + feeOut0;
    Z1 <== netOut1 + feeOut1;
    netIn0 * Z0 === 0;                              // net flow has one direction per asset
    netIn1 * Z1 === 0;

    // ---- slots + private gross sums
    component slot[N];
    signal sA0[N + 1]; signal sA1[N + 1]; signal sO0[N + 1]; signal sO1[N + 1];
    signal sG0[N + 1]; signal sG1[N + 1]; signal swaps[N + 1];
    sA0[0] <== 0; sA1[0] <== 0; sO0[0] <== 0; sO1[0] <== 0;
    sG0[0] <== 0; sG1[0] <== 0; swaps[0] <== 0;
    signal pHi;
    pHi <== pLo + 1;
    for (var i = 0; i < N; i++) {
        slot[i] = BatchSlot(levels);
        slot[i].root <== root;
        slot[i].tNow <== tNow;
        slot[i].pLo <== pLo;
        slot[i].pHi <== pHi;
        slot[i].P <== P;
        slot[i].nullifier <== nullifier[i];
        slot[i].commitment <== commitment[i];
        slot[i].masked <== masked[i];
        slot[i].isSwap <== isSwap[i];
        slot[i].isRefund <== isRefund[i];
        slot[i].dir <== dir[i];
        slot[i].value <== value[i];
        slot[i].outValue <== outValue[i];
        slot[i].rem <== rem[i];
        slot[i].fee <== fee[i];
        slot[i].destPubKey <== destPubKey[i];
        slot[i].refundPubKey <== refundPubKey[i];
        slot[i].destBlinding <== destBlinding[i];
        slot[i].minOut <== minOut[i];
        slot[i].maxSlipBps <== maxSlipBps[i];
        slot[i].deadline <== deadline[i];
        for (var j = 0; j < levels; j++) {
            slot[i].pathElements[j] <== pathElements[i][j];
            slot[i].pathIndices[j] <== pathIndices[i][j];
        }
        sA0[i + 1] <== sA0[i] + slot[i].a0;
        sA1[i + 1] <== sA1[i] + slot[i].a1;
        sO0[i + 1] <== sO0[i] + slot[i].o0;
        sO1[i + 1] <== sO1[i] + slot[i].o1;
        sG0[i + 1] <== sG0[i] + slot[i].g0;
        sG1[i + 1] <== sG1[i] + slot[i].g1;
        swaps[i + 1] <== swaps[i] + isSwap[i];
    }

    // ---- the floor: no swap, or at least minSwaps [audit M-6]; and P is there exactly when there is a swap
    component none = IsZero();     none.in <== swaps[N];
    component noPrice = IsZero();  noPrice.in <== P;
    noPrice.out === none.out;
    component enough = LessEqThan(8);
    enough.in[0] <== minSwaps;
    enough.in[1] <== swaps[N];
    (1 - none.out) * (1 - enough.out) === 0;

    // ---- net flow = gross in - gross out (only the NET is public)
    netIn0 - Z0 === sA0[N] - sO0[N];
    netIn1 - Z1 === sA1[N] - sO1[N];

    // ---- the fee: F = floor(feeBps * Z / 10^4) per asset, each swap's share = ceil(F * o / G)
    feeBps * Z0 === F0 * 10000 + F0rem;
    feeBps * Z1 === F1 * 10000 + F1rem;
    component rF0 = Num2Bits(112); rF0.in <== F0;
    component rF1 = Num2Bits(112); rF1.in <== F1;
    component q0 = Num2Bits(14);   q0.in <== F0rem;
    component q1 = Num2Bits(14);   q1.in <== F1rem;
    component l0 = LessThan(14);   l0.in[0] <== F0rem;  l0.in[1] <== 10000;  l0.out === 1;
    component l1 = LessThan(14);   l1.in[0] <== F1rem;  l1.in[1] <== 10000;  l1.out === 1;
    component rO0 = Num2Bits(120); rO0.in <== sO0[N];
    component rO1 = Num2Bits(120); rO1.in <== sO1[N];
    signal G[N]; signal Fs[N]; signal share[N]; signal part[N];
    component rFr[N]; component shareOk[N];
    for (var i = 0; i < N; i++) {
        G[i] <== sO1[N] + dir[i] * (sO0[N] - sO1[N]);       // everything paid in the asset this swap receives
        Fs[i] <== F1 + dir[i] * (F0 - F1);
        share[i] <== fee[i] * G[i];
        part[i] <== Fs[i] * outValue[i];
        isSwap[i] * (share[i] - part[i] - feeRem[i]) === 0; // fee*G = F*o + feeRem
        rFr[i] = Num2Bits(120);  rFr[i].in <== feeRem[i];
        shareOk[i] = LessThan(120);
        shareOk[i].in[0] <== feeRem[i];
        shareOk[i].in[1] <== G[i];
        isSwap[i] * (1 - shareOk[i].out) === 0;             // 0 <= feeRem < G  ⇒  fee is exactly the ceiling, so >= 0
    }
    feeOut0 === sG0[N];
    feeOut1 === sG1[N];

    // ---- clearing price: pLo = floor(WAD * (Y + A1) / (X + A0)), remainder verified
    signal D;
    signal Nn;
    D <== X + sA0[N];
    Nn <== Y + sA1[N];
    component dz = IsZero();       dz.in <== D;   dz.out === 0;
    component rPl = Num2Bits(128); rPl.in <== pLo;
    component rPr = Num2Bits(120); rPr.in <== pRem;
    component rDd = Num2Bits(120); rDd.in <== D;               // D < 2^120 (X,A0 < 2^112 each, N <= 2^8)
    signal prod;
    prod <== pLo * D;
    prod + pRem === WAD() * Nn;                                 // WAD*Nn = pLo*D + pRem
    component pRemLt = LessThan(120);
    pRemLt.in[0] <== pRem;
    pRemLt.in[1] <== D;
    pRemLt.out === 1;                                           // 0 <= pRem < D  ⇒  pLo is exactly the floor
}
