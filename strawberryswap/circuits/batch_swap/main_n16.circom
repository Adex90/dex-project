pragma circom 2.1.9;
include "batch_swap.circom";
// public inputs: 13 + 3*16 = 61
component main { public [root, tNow, X, Y, netIn0, netIn1, netOut0, netOut1, P, feeBps, feeOut0, feeOut1, minSwaps, nullifier, commitment, masked] } = BatchSwap(20, 16);
