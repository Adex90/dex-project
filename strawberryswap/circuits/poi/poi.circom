pragma circom 2.1.9;

include "common.circom";

/*
 * PROTOTYPE — Proof of Innocence for a deposit that is withdrawn (or ordered with) directly. The owner proves, to whoever
 * they choose, that a transaction of theirs spent a deposit from a set, and nothing else. common.circom says what a set is.
 *
 * PUBLIC INPUTS, in order
 *     [0] aspRoot  [1] nullifier0  [2] nullifier1  [3] tag
 *   nullifier0/1 are the two that the transaction published.
 *   tag = keccak256(what the proof is for: chain, pool, recipient, verifier, expiry) mod p. The circuit only fixes it, so a
 *   proof made for one purpose does not verify for another.
 *
 * STATEMENT
 *   P1  the prover knows a note and its key, and one of the two nullifiers is that note's;
 *   P2  the note was made by a deposit in the set under aspRoot, and that deposit spent nothing but empty notes;
 *   P3  the other nullifier is an empty note's.
 *   Hidden: which note, hence which deposit and how much of it; and which of the two inputs was the empty one.
 *
 * For a note that has been through a transfer or a swap since, see poi_path.circom.
 */
template ProofOfInnocence(levels) {
    // ---- public
    signal input aspRoot;
    signal input nullifier[2];
    signal input tag;

    // ---- private
    signal input commitment;               // the deposit's note
    signal input depositPadding[2][4];
    signal input pathElements[levels];
    signal input pathIndices[levels];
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

    component spent = Spent();
    spent.commitment <== commitment;
    spent.position <== deposit.position;
    spent.key <== key;
    for (var j = 0; j < 4; j++) { spent.padding[j] <== padding[j]; }
    spent.swapped <== swapped;
    spent.batch <== 0;
    spent.out[0] === nullifier[0];
    spent.out[1] === nullifier[1];

    signal tagSquare;                      // keeps `tag` in the constraint system
    tagSquare <== tag * tag;
}

component main { public [aspRoot, nullifier, tag] } = ProofOfInnocence(20);
