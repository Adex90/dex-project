// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {NoteTree} from "../src/privacy/NoteTree.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {MockVerifier, MockHasher} from "./mocks/Mocks.sol";

/// @dev The engine and nothing else: a join-split without public amounts.
contract Tree is NoteTree {
    constructor(IZKVerifier verifier_, IPoseidonHasher hasher_) NoteTree(verifier_, hasher_) {}

    function joinSplit(JoinSplit calldata js) external {
        _applyJoinSplit(js, 0, 0, 0, 0);
    }
}

/// @notice NoteTree's own checks, with a mock verifier that can be told to accept or reject: a rejected proof changes
///         nothing, nullifiers spend once, roots must be known (the last ROOT_HISTORY of them), and every public input
///         must be a field element. DarkPool and OptionsMarket inherit this engine; JoinSplitIntegration.t.sol runs
///         DarkPool on real proofs.
contract NoteTreeTest is Test {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    Tree tree;
    MockVerifier verifier;
    uint256 nonce;

    function setUp() public {
        verifier = new MockVerifier(true);
        tree = new Tree(verifier, new MockHasher());
    }

    function _fresh() internal returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode("fresh", ++nonce))) % FIELD);
    }

    function _js() internal returns (NoteTree.JoinSplit memory js) {
        js.proof = hex"01";
        js.root = tree.currentRoot();
        js.nullifiers = [_fresh(), _fresh()];
        js.commitments = [_fresh(), _fresh()];
        js.encryptedNotes = [bytes("enc0"), bytes("enc1")];
    }

    function test_aRejectedProofLeavesTheTreeUntouched() public {
        tree.joinSplit(_js());
        uint256 leaves = tree.nextLeafIndex();
        bytes32 root = tree.currentRoot();

        verifier.setAccept(false);
        NoteTree.JoinSplit memory js = _js();
        vm.expectRevert(NoteTree.InvalidProof.selector);
        tree.joinSplit(js);
        assertEq(tree.nextLeafIndex(), leaves, "failed proofs must not touch the tree");
        assertEq(tree.currentRoot(), root, "nor publish a root");
        assertFalse(tree.nullifierSpent(js.nullifiers[0]) || tree.nullifierSpent(js.nullifiers[1]), "nor spend nullifiers");
    }

    function test_nullifierReplayReverts() public {
        NoteTree.JoinSplit memory js = _js();
        tree.joinSplit(js);
        assertTrue(tree.nullifierSpent(js.nullifiers[0]) && tree.nullifierSpent(js.nullifiers[1]));
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        tree.joinSplit(js);
    }

    function test_aSpentNullifierCannotReturnInANewPair() public {
        NoteTree.JoinSplit memory js = _js();
        tree.joinSplit(js);
        NoteTree.JoinSplit memory again = _js();
        again.nullifiers[1] = js.nullifiers[0];
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        tree.joinSplit(again);
    }

    function test_duplicateNullifiersInOneJoinSplitRevert() public {
        NoteTree.JoinSplit memory js = _js();
        js.nullifiers[1] = js.nullifiers[0];
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        tree.joinSplit(js);
    }

    function testFuzz_unknownRootReverts(bytes32 root) public {
        NoteTree.JoinSplit memory js = _js();
        vm.assume(!tree.isKnownRoot(root));
        js.root = root;
        vm.expectRevert(NoteTree.UnknownRoot.selector);
        tree.joinSplit(js);
    }

    function testFuzz_nonFieldElementsRevert(uint256 big) public {
        big = bound(big, FIELD, type(uint256).max);
        NoteTree.JoinSplit memory js = _js();
        js.commitments[0] = bytes32(big);
        vm.expectRevert(NoteTree.NotInField.selector);
        tree.joinSplit(js);
        js = _js();
        js.nullifiers[1] = bytes32(big);
        vm.expectRevert(NoteTree.NotInField.selector);
        tree.joinSplit(js);
    }

    function test_historicRootsRemainValidWithinWindow() public {
        bytes32 r0 = tree.currentRoot();
        for (uint256 i; i < 10; ++i) tree.joinSplit(_js());
        assertTrue(tree.isKnownRoot(r0));
        NoteTree.JoinSplit memory js = _js();
        js.root = r0; // a proof built against an older (still known) root is accepted
        tree.joinSplit(js);
    }

    function test_aTransactionAppendsTwoLeavesAndPublishesItsRoot() public {
        uint256 leaves = tree.nextLeafIndex();
        bytes32 before = tree.currentRoot();
        tree.joinSplit(_js());
        assertEq(tree.nextLeafIndex(), leaves + 2, "two commitments appended");
        assertTrue(tree.currentRoot() != before, "a new root");
        assertTrue(tree.isKnownRoot(before) && tree.isKnownRoot(tree.currentRoot()), "the old root stays valid");
    }
}
