// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {NoteTree} from "../src/privacy/NoteTree.sol";
import {MockVerifier, MockHasher} from "./mocks/Mocks.sol";
import {JoinSplitHost} from "./mocks/JoinSplitHost.sol";

/// @notice NoteTree's own checks, through the minimal host (test/mocks/JoinSplitHost.sol) and a mock verifier that can be
///         told to accept or reject: a rejected proof changes nothing, nullifiers spend once, roots must be known (the
///         last ROOT_HISTORY of them), and every public input must be a field element. The real-proof counterpart is
///         JoinSplitIntegration.t.sol; DarkPool and OptionsMarket inherit the same engine.
contract NoteTreeTest is Test {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    JoinSplitHost host;
    MockVerifier verifier;
    address genesis = address(0xBEEF);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    uint256 nonce;

    function setUp() public {
        verifier = new MockVerifier(true);
        host = new JoinSplitHost(genesis, verifier, new MockHasher());
        vm.prank(genesis);
        host.transfer(alice, 1_000e18);
    }

    function _fresh() internal returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode("fresh", ++nonce))) % FIELD);
    }

    function _js() internal returns (NoteTree.JoinSplit memory js) {
        js.proof = hex"01";
        js.root = host.currentRoot();
        js.nullifiers = [_fresh(), _fresh()];
        js.commitments = [_fresh(), _fresh()];
        js.encryptedNotes = [bytes("enc0"), bytes("enc1")];
    }

    function test_rejectingVerifierBlocksEveryEntrypointAndLeavesTheTreeUntouched() public {
        // Value in the tree first (while proofs are accepted), so unshield gets past its supply ceiling to the proof.
        NoteTree.JoinSplit memory seed = _js();
        vm.prank(alice);
        host.shield(10e18, seed);
        uint256 leaves = host.nextLeafIndex();
        bytes32 root = host.currentRoot();

        verifier.setAccept(false);
        NoteTree.JoinSplit memory js = _js();
        vm.prank(alice);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        host.shield(1e18, js);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        host.transferZK(js);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        host.unshield(1, bob, js);
        assertEq(host.nextLeafIndex(), leaves, "failed proofs must not touch the tree");
        assertEq(host.currentRoot(), root, "nor publish a root");
        assertFalse(host.nullifierSpent(js.nullifiers[0]) || host.nullifierSpent(js.nullifiers[1]), "nor spend nullifiers");
        assertEq(host.shieldedSupply(), 10e18);
    }

    function test_nullifierReplayReverts() public {
        NoteTree.JoinSplit memory js = _js();
        host.transferZK(js);
        assertTrue(host.nullifierSpent(js.nullifiers[0]) && host.nullifierSpent(js.nullifiers[1]));
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        host.transferZK(js);
    }

    function test_aSpentNullifierCannotReturnInANewPair() public {
        NoteTree.JoinSplit memory js = _js();
        host.transferZK(js);
        NoteTree.JoinSplit memory again = _js();
        again.nullifiers[1] = js.nullifiers[0];
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        host.transferZK(again);
    }

    function test_duplicateNullifiersInOneJoinSplitRevert() public {
        NoteTree.JoinSplit memory js = _js();
        js.nullifiers[1] = js.nullifiers[0];
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        host.transferZK(js);
    }

    function testFuzz_unknownRootReverts(bytes32 root) public {
        NoteTree.JoinSplit memory js = _js();
        vm.assume(!host.isKnownRoot(root));
        js.root = root;
        vm.expectRevert(NoteTree.UnknownRoot.selector);
        host.transferZK(js);
    }

    function testFuzz_nonFieldElementsRevert(uint256 big) public {
        big = bound(big, FIELD, type(uint256).max);
        NoteTree.JoinSplit memory js = _js();
        js.commitments[0] = bytes32(big);
        vm.expectRevert(NoteTree.NotInField.selector);
        host.transferZK(js);
        js = _js();
        js.nullifiers[1] = bytes32(big);
        vm.expectRevert(NoteTree.NotInField.selector);
        host.transferZK(js);
    }

    function test_historicRootsRemainValidWithinWindow() public {
        bytes32 r0 = host.currentRoot();
        for (uint256 i; i < 10; ++i) host.transferZK(_js());
        assertTrue(host.isKnownRoot(r0));
        NoteTree.JoinSplit memory js = _js();
        js.root = r0; // a proof built against an older (still known) root is accepted
        host.transferZK(js);
    }

    function test_aTransactionAppendsTwoLeavesAndPublishesItsRoot() public {
        uint256 leaves = host.nextLeafIndex();
        bytes32 before = host.currentRoot();
        host.transferZK(_js());
        assertEq(host.nextLeafIndex(), leaves + 2, "two commitments appended");
        assertTrue(host.currentRoot() != before, "a new root");
        assertTrue(host.isKnownRoot(before) && host.isKnownRoot(host.currentRoot()), "the old root stays valid");
    }
}
