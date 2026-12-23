pragma circom 2.1.9;

include "circomlib/circuits/comparators.circom";
include "common.circom";

/*
 * FEASIBILITY PROTOTYPE — Proof of Innocence for a note that has moved inside the pool since its deposit:
 *
 *     deposit ──transferNote──► order ──settleBatch──► payout (or refund) ──withdrawNote──► public
 *
 * Nothing public ties the withdrawal to the deposit, and the user must not have to say so. Each step is in HISTORY, though
 * (common.circom), so the user can prove that such a path exists without showing it.
 *
 * PUBLIC INPUTS, in order
 *     [0] aspRoot  [1] historyRoot  [2] nullifier0  [3] nullifier1  [4] tag           (the last three as in poi.circom)
 *
 * STATEMENT: there is a deposit in the set under aspRoot that spent nothing but empty notes, and at most STEPS steps under
 * historyRoot that lead from its note to the note behind one of the two nullifiers. In every transfer on the way, and in the
 * transaction itself, the other input was empty; each settleBatch step is the order's own slot.
 * Hidden: which deposit, which steps, how many of them (idle steps look like any other), and all amounts.
 *
 * LIMITS: STEPS (an order and its settlement are two; ordering from the change of an earlier order adds one); one real input
 * per transfer, as the wallet makes them; a note received from somebody else, whose earlier keys the prover does not have;
 * and a path that leaves one pool tree for the next (2^20 notes).
 */
template Step(levels) {
    signal input historyRoot;
    signal input active;                   // 0: an idle step, the note stays as it is
    signal input commitment;               // the note so far
    signal input position;
    signal input key;
    signal input padding[4];
    signal input swapped;
    signal input batch;
    signal input made;                     // the note that this step made of it
    signal input pathElements[levels];
    signal input pathIndices[levels];
    signal output nextCommitment;
    signal output nextPosition;

    active * (active - 1) === 0;
    component spent = Spent();
    spent.commitment <== commitment;
    spent.position <== position;
    spent.key <== key;
    for (var j = 0; j < 4; j++) { spent.padding[j] <== padding[j]; }
    spent.swapped <== swapped;
    spent.batch <== batch;
    component at = Recorded(levels);
    at.commitment <== made;
    at.spent[0] <== spent.out[0];
    at.spent[1] <== spent.out[1];
    for (var i = 0; i < levels; i++) {
        at.pathElements[i] <== pathElements[i];
        at.pathIndices[i] <== pathIndices[i];
    }
    component member = ForceEqualIfEnabled();
    member.enabled <== active;
    member.in[0] <== historyRoot;
    member.in[1] <== at.root;
    nextCommitment <== commitment + active * (made - commitment);
    nextPosition <== position + active * (at.position - position);
}

template InnocentPath(levels, STEPS) {
    // ---- public
    signal input aspRoot;
    signal input historyRoot;
    signal input nullifier[2];
    signal input tag;

    // ---- private
    signal input commitment;               // the deposit's note
    signal input depositPadding[2][4];
    signal input pathElements[levels];
    signal input pathIndices[levels];
    signal input stepActive[STEPS];
    signal input stepKey[STEPS];
    signal input stepPadding[STEPS][4];
    signal input stepSwapped[STEPS];
    signal input stepBatch[STEPS];
    signal input stepMade[STEPS];
    signal input stepPathElements[STEPS][levels];
    signal input stepPathIndices[STEPS][levels];
    signal input key;
    signal input padding[4];
    signal input swapped;

    component deposit = ApprovedDeposit(levels);
    deposit.aspRoot <== aspRoot;
    deposit.commitment <== commitment;
    for (var i = 0; i < 2; i++) { for (var j = 0; j < 4; j++) { deposit.padding[i][j] <== depositPadding[i][j]; } }
    for (var i = 0; i < levels; i++) {
        deposit.pathElements[i] <== pathElements[i];
        deposit.pathIndices[i] <== pathIndices[i];
    }

    component step[STEPS];
    for (var k = 0; k < STEPS; k++) {
        step[k] = Step(levels);
        step[k].historyRoot <== historyRoot;
        step[k].active <== stepActive[k];
        step[k].commitment <== k == 0 ? commitment : step[k - 1].nextCommitment;
        step[k].position <== k == 0 ? deposit.position : step[k - 1].nextPosition;
        step[k].key <== stepKey[k];
        for (var j = 0; j < 4; j++) { step[k].padding[j] <== stepPadding[k][j]; }
        step[k].swapped <== stepSwapped[k];
        step[k].batch <== stepBatch[k];
        step[k].made <== stepMade[k];
        for (var i = 0; i < levels; i++) {
            step[k].pathElements[i] <== stepPathElements[k][i];
            step[k].pathIndices[i] <== stepPathIndices[k][i];
        }
    }

    component spent = Spent();
    spent.commitment <== step[STEPS - 1].nextCommitment;
    spent.position <== step[STEPS - 1].nextPosition;
    spent.key <== key;
    for (var j = 0; j < 4; j++) { spent.padding[j] <== padding[j]; }
    spent.swapped <== swapped;
    spent.batch <== 0;
    spent.out[0] === nullifier[0];
    spent.out[1] === nullifier[1];

    signal tagSquare;
    tagSquare <== tag * tag;
}

component main { public [aspRoot, historyRoot, nullifier, tag] } = InnocentPath(20, 4);
