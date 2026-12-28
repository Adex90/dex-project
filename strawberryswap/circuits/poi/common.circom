pragma circom 2.1.9;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "../lib/merkle.circom";

/*
 * PROTOTYPE — what the two proofs of innocence share (docs/POI_DESIGN.md, option B). Not audited, not deployed. The pool
 * takes no part in them: DarkPool knows no set, no publisher and no such proof.
 *
 * RECORDS. The pool's events show, for every note, which nullifiers were spent to make it. The record of the note at
 * position i of the pool's tree is
 *       Poseidon(commitment_i, a, b)     a, b = the two nullifiers of the join-split that made it,
 *                                        or its own order's nullifier and BATCH when settleBatch made it
 * and two trees hold records, each one at its note's own position (the pool tree's shape, its empty leaf elsewhere):
 *       SET       the notes of the deposits that a publisher vouches for; anyone can publish one         -> aspRoot
 *       HISTORY   every note that was not made by a deposit; anyone can rebuild it from the events        -> historyRoot
 *
 * WHY A SET IS NOT A LIST OF COMMITMENTS. The pool allows three things that would launder any note through an approved
 * deposit:
 *   - the same commitment twice, at two positions: so a record counts only where it stands, and its position goes into the
 *     nullifier;
 *   - a deposit that also spends notes of the pool, out of sight (one wei from a clean address can carry 900 WETH from
 *     elsewhere): so the proof shows that the approved deposit spent two empty notes and nothing else;
 *   - for the same reason, a deposit that spends an approved note and adds other money: so deposits are not in HISTORY.
 *
 * Nothing here is range-checked. Every nullifier these templates are compared with was already accepted by the pool, so by
 * the collision resistance of Poseidon its commitment, position and key are the very ones that the pool's circuits proved.
 */

function BATCH() { return 1; }             // never a nullifier: that would take a preimage under Poseidon

// Poseidon(commitment, position, key). The key is the owner's private key or, for an order's note, its destBlinding.
template NoteNullifier() {
    signal input commitment;
    signal input position;
    signal input key;
    signal output out;

    component nf = Poseidon(3);
    nf.inputs[0] <== commitment;
    nf.inputs[1] <== position;
    nf.inputs[2] <== key;
    out <== nf.out;
}

// The nullifier of a note with value 0, from its opening [assetId, privKey, blinding, position]: what a join-split spends
// beside its one real note, and what a deposit spends twice.
template EmptyNoteNullifier() {
    signal input opening[4];
    signal output out;

    component pk = Poseidon(1);
    pk.inputs[0] <== opening[1];
    component cm = Poseidon(4);
    cm.inputs[0] <== opening[0];
    cm.inputs[1] <== 0;
    cm.inputs[2] <== pk.out;
    cm.inputs[3] <== opening[2];
    component nf = NoteNullifier();
    nf.commitment <== cm.out;
    nf.position <== opening[3];
    nf.key <== opening[1];
    out <== nf.out;
}

// The root of the tree that holds the note's record at the position its path spells.
template Recorded(levels) {
    signal input commitment;
    signal input spent[2];
    signal input pathElements[levels];
    signal input pathIndices[levels];
    signal output root;
    signal output position;

    component record = Poseidon(3);
    record.inputs[0] <== commitment;
    record.inputs[1] <== spent[0];
    record.inputs[2] <== spent[1];
    component mp = MerkleInclusion(levels);
    component idx = Bits2Num(levels);
    mp.leaf <== record.out;
    for (var i = 0; i < levels; i++) {
        mp.pathElements[i] <== pathElements[i];
        mp.pathIndices[i] <== pathIndices[i];
        idx.in[i] <== pathIndices[i];
    }
    root <== mp.root;
    position <== idx.out;
}

// A note of a deposit in the set, and the deposit spent nothing but two empty notes.
template ApprovedDeposit(levels) {
    signal input aspRoot;
    signal input commitment;
    signal input padding[2][4];
    signal input pathElements[levels];
    signal input pathIndices[levels];
    signal output position;

    component empty[2];
    component made = Recorded(levels);
    made.commitment <== commitment;
    for (var i = 0; i < 2; i++) {
        empty[i] = EmptyNoteNullifier();
        for (var j = 0; j < 4; j++) { empty[i].opening[j] <== padding[i][j]; }
        made.spent[i] <== empty[i].out;
    }
    for (var i = 0; i < levels; i++) {
        made.pathElements[i] <== pathElements[i];
        made.pathIndices[i] <== pathIndices[i];
    }
    made.root === aspRoot;
    position <== made.position;
}

// What spending a note leaves on the chain: its nullifier beside an empty note's (a join-split with one real input) or, in a
// record, beside BATCH (an order that settleBatch spent).
template Spent() {
    signal input commitment;
    signal input position;
    signal input key;
    signal input padding[4];
    signal input swapped;                  // 1 when the empty note came first
    signal input batch;                    // 1 for settleBatch
    signal output out[2];

    swapped * (swapped - 1) === 0;
    batch * (batch - 1) === 0;
    component nf = NoteNullifier();
    nf.commitment <== commitment;
    nf.position <== position;
    nf.key <== key;
    component empty = EmptyNoteNullifier();
    for (var j = 0; j < 4; j++) { empty.opening[j] <== padding[j]; }
    signal other;
    other <== empty.out + batch * (BATCH() - empty.out);
    signal d;
    d <== swapped * (other - nf.out);
    out[0] <== nf.out + d;
    out[1] <== other - d;
}
