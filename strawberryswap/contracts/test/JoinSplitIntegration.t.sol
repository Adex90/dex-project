// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {NoteTree} from "../src/privacy/NoteTree.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {JoinSplitVerifierAdapter, IGroth16Verifier9, PoseidonHasherAdapter, IPoseidonT3} from "../src/verifiers/Groth16Adapters.sol";
import {JoinSplitGroth16Verifier} from "./fixtures/JoinSplitGroth16Verifier.dev.sol";
import {PoseidonT3Code} from "./fixtures/PoseidonT3Code.sol";
import {Fixtures} from "./fixtures/Fixtures.sol";
import {MockERC20, MockOracle, MockTreasury, MockVerifier} from "./mocks/Mocks.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

/// @notice Genuine Groth16 proofs, produced by circuits/joinsplit (circuits/scripts/gen-fixtures.mjs), through every note
///         entry point of DarkPool, in BERRY: depositNote, transferNote, transferNoteRelayed, withdrawNote and
///         withdrawNoteRelayed. snarkjs's verifier checks them, over a Poseidon tree whose bytecode is circomlibjs's.
///         Shows that
///           (1) circuit and contract agree on hashing, tree layout, public-input order and every extDataHash encoding,
///               and custody follows the public amounts through the whole cycle;
///           (2) a proof is good for the one call it was made for; replays, tampering and forgeries fail.
///         The mocks are the parts these calls never reach (batch verifier, oracle, Treasury). Assets 0 and 1 take the
///         same path in BatchSwapE2E.t.sol. A relayed call's proof names its pool and its chain, so both are fixed here.
contract JoinSplitIntegrationTest is Test {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 constant GAS_CAP = 600_000;
    uint256 constant BERRY = 2; // the pool's asset id of token2
    uint256 constant ALLOCATION = 1_000e18;
    address constant THIEF = address(0xBAD);

    DarkPool pool;
    Berrycoin berry;
    JoinSplitVerifierAdapter adapter;

    function setUp() public {
        vm.chainId(Fixtures.CHAIN_ID);
        bytes memory code = PoseidonT3Code.CODE;
        address poseidon;
        assembly {
            poseidon := create(0, add(code, 0x20), mload(code))
        }
        require(poseidon != address(0), "poseidon deploy failed");
        adapter = new JoinSplitVerifierAdapter(IGroth16Verifier9(address(new JoinSplitGroth16Verifier())), GAS_CAP);

        // The real BERRY: Alice's comes from the fair launch, in which she holds the only allocation.
        berry = new Berrycoin(MerkleBuilder.leaf(0, Fixtures.ALICE, ALLOCATION));
        berry.fairLaunch().claim(0, Fixtures.ALICE, ALLOCATION, new bytes32[](0));

        MockERC20 a = new MockERC20("A");
        MockERC20 b = new MockERC20("B");
        (address token0, address token1) = address(a) < address(b) ? (address(a), address(b)) : (address(b), address(a));
        deployCodeTo(
            "DarkPool.sol:DarkPool",
            abi.encode(
                token0, token1, berry, 1000e18, 1000e18, adapter, new MockVerifier(true),
                new PoseidonHasherAdapter(IPoseidonT3(poseidon)), new MockOracle(), new MockTreasury(), 4
            ),
            Fixtures.POOL
        );
        pool = DarkPool(Fixtures.POOL);
        vm.prank(Fixtures.ALICE);
        berry.approve(address(pool), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers
    function _js(Fixtures.Case memory c) internal pure returns (NoteTree.JoinSplit memory js) {
        js.proof = c.proof;
        js.root = c.root;
        js.nullifiers = [c.n0, c.n1];
        js.commitments = [c.c0, c.c1];
        js.encryptedNotes = [c.enc0, c.enc1];
    }

    function _deposit() internal {
        Fixtures.Case memory c = Fixtures.deposit();
        NoteTree.JoinSplit memory js = _js(c);
        vm.prank(Fixtures.ALICE);
        pool.depositNote(BERRY, c.amount, js);
    }

    function _transferRelayed() internal {
        Fixtures.Case memory c = Fixtures.transferRelayed();
        NoteTree.JoinSplit memory js = _js(c);
        vm.prank(Fixtures.RELAYER);
        pool.transferNoteRelayed(BERRY, Fixtures.RELAYER, Fixtures.RELAYER_FEE, js);
    }

    /// The calls before each step, in the order their proofs were made: each one's root is the tree after the previous.
    function _beforeTransferRelayed() internal {
        _deposit();
        pool.transferNote(BERRY, _js(Fixtures.transfer()));
    }

    function _beforeWithdraw() internal {
        _beforeTransferRelayed();
        _transferRelayed();
    }

    function _beforeWithdrawRelayed() internal {
        _beforeWithdraw();
        Fixtures.Case memory c = Fixtures.withdraw();
        pool.withdrawNote(BERRY, c.amount, Fixtures.RECIPIENT, _js(c));
    }

    /// BERRY has no reserves: the pool holds exactly what backs the notes, and none was made or lost.
    function _checkCustody(uint256 expected) internal view {
        assertEq(pool.custody2(), expected);
        assertEq(berry.balanceOf(address(pool)), expected);
        assertEq(uint256(pool.custody0()) + pool.custody1(), 0);
        assertEq(
            berry.balanceOf(Fixtures.ALICE) + berry.balanceOf(Fixtures.RECIPIENT) + berry.balanceOf(Fixtures.RELAYER)
                + expected,
            ALLOCATION
        );
    }

    // ------------------------------------------------------------------ (1) every entry point, one after the other
    function test_realProofs_throughEveryNoteEntryPoint() public {
        // the empty-tree root computed in JS (circomlibjs Poseidon) is the root the first proof was made for
        assertEq(pool.currentRoot(), Fixtures.deposit().root, "on-chain Poseidon tree != circuit tree");

        _deposit(); // Alice puts in 100
        assertEq(berry.balanceOf(Fixtures.ALICE), 900e18);
        _checkCustody(100e18);
        assertEq(pool.currentRoot(), Fixtures.transfer().root, "tree layout / Poseidon mismatch after insertions");

        pool.transferNote(BERRY, _js(Fixtures.transfer())); // 60 to Bob, 40 back to her: anyone may submit it
        _checkCustody(100e18);
        assertEq(pool.currentRoot(), Fixtures.transferRelayed().root);

        _transferRelayed(); // 30 more to Bob, and 1 to whoever relays it
        assertEq(berry.balanceOf(Fixtures.RELAYER), 1e18);
        _checkCustody(99e18);
        assertEq(pool.currentRoot(), Fixtures.withdraw().root);

        Fixtures.Case memory w = Fixtures.withdraw(); // Bob takes out 50 of his 60
        pool.withdrawNote(BERRY, w.amount, Fixtures.RECIPIENT, _js(w));
        assertEq(berry.balanceOf(Fixtures.RECIPIENT), 50e18);
        _checkCustody(49e18);
        assertEq(pool.currentRoot(), Fixtures.withdrawRelayed().root);

        Fixtures.Case memory r = Fixtures.withdrawRelayed(); // he joins his 30 and his 10 to take out 35, 1 of them the fee
        vm.prank(Fixtures.RELAYER);
        pool.withdrawNoteRelayed(BERRY, r.amount, Fixtures.RECIPIENT, Fixtures.RELAYER, Fixtures.RELAYER_FEE, _js(r));
        assertEq(berry.balanceOf(Fixtures.RECIPIENT), 84e18);
        assertEq(berry.balanceOf(Fixtures.RELAYER), 2e18);
        _checkCustody(14e18); // Alice's 9 and Bob's 5, still private
    }

    // ------------------------------------------------------------------ (2) a proof is good for its own call only
    function test_depositProofIsBoundToItsCallerAmountAndAsset() public {
        Fixtures.Case memory c = Fixtures.deposit();
        NoteTree.JoinSplit memory js = _js(c);
        vm.expectRevert(NoteTree.InvalidProof.selector); // a mempool observer submits Alice's proof as their own
        pool.depositNote(BERRY, c.amount, js);
        vm.startPrank(Fixtures.ALICE);
        vm.expectRevert(NoteTree.InvalidProof.selector); // proven: 100. Paid in: 99 (inflation attempt)
        pool.depositNote(BERRY, c.amount - 1e18, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // BERRY notes for a deposit of token0
        pool.depositNote(0, c.amount, js);
        vm.stopPrank();
        _checkCustody(0);
    }

    function test_withdrawalProofIsBoundToItsRecipientAmountAndAsset() public {
        _beforeWithdraw();
        Fixtures.Case memory c = Fixtures.withdraw();
        NoteTree.JoinSplit memory js = _js(c);
        vm.expectRevert(NoteTree.InvalidProof.selector); // a front-runner redirects the funds
        pool.withdrawNote(BERRY, c.amount, THIEF, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // the proof is for 50: claiming more must fail
        pool.withdrawNote(BERRY, c.amount + 1, Fixtures.RECIPIENT, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // and claiming less is just as invalid
        pool.withdrawNote(BERRY, c.amount - 1, Fixtures.RECIPIENT, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // BERRY notes for token1
        pool.withdrawNote(1, c.amount, Fixtures.RECIPIENT, js);
        _checkCustody(99e18);
    }

    function test_relayedTransferProofIsBoundToItsRelayerFeeAssetPoolAndChain() public {
        _beforeTransferRelayed();
        NoteTree.JoinSplit memory js = _js(Fixtures.transferRelayed());
        uint256 fee = Fixtures.RELAYER_FEE;
        vm.startPrank(THIEF);
        vm.expectRevert(DarkPool.UnauthorizedRelayer.selector); // submits it for the relayer it names
        pool.transferNoteRelayed(BERRY, Fixtures.RELAYER, fee, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // or puts themselves in the relayer's place
        pool.transferNoteRelayed(BERRY, THIEF, fee, js);
        vm.stopPrank();

        vm.startPrank(Fixtures.RELAYER);
        vm.expectRevert(NoteTree.InvalidProof.selector); // the relayer takes a larger fee
        pool.transferNoteRelayed(BERRY, Fixtures.RELAYER, 2 * fee, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // or its fee in token0
        pool.transferNoteRelayed(0, Fixtures.RELAYER, fee, js);
        DarkPool other = _sameHistoryElsewhere();
        vm.expectRevert(NoteTree.InvalidProof.selector); // or uses it in another pool with the same notes
        other.transferNoteRelayed(BERRY, Fixtures.RELAYER, fee, js);
        vm.chainId(1);
        vm.expectRevert(NoteTree.InvalidProof.selector); // or on another chain
        pool.transferNoteRelayed(BERRY, Fixtures.RELAYER, fee, js);
        vm.stopPrank();
        _checkCustody(100e18);
    }

    function test_relayedWithdrawalProofIsBoundToEveryTermOfIt() public {
        _beforeWithdrawRelayed();
        Fixtures.Case memory c = Fixtures.withdrawRelayed();
        NoteTree.JoinSplit memory js = _js(c);
        (address to, address relayer, uint256 fee) = (Fixtures.RECIPIENT, Fixtures.RELAYER, Fixtures.RELAYER_FEE);
        vm.startPrank(THIEF);
        vm.expectRevert(DarkPool.UnauthorizedRelayer.selector);
        pool.withdrawNoteRelayed(BERRY, c.amount, to, relayer, fee, js);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        pool.withdrawNoteRelayed(BERRY, c.amount, to, THIEF, fee, js);
        vm.stopPrank();

        vm.startPrank(relayer);
        vm.expectRevert(NoteTree.InvalidProof.selector); // the relayer sends the money elsewhere
        pool.withdrawNoteRelayed(BERRY, c.amount, relayer, relayer, fee, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // takes a larger fee
        pool.withdrawNoteRelayed(BERRY, c.amount, to, relayer, fee + 1, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // takes out more than was proven
        pool.withdrawNoteRelayed(BERRY, c.amount + 1, to, relayer, fee, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); // or another token
        pool.withdrawNoteRelayed(1, c.amount, to, relayer, fee, js);
        DarkPool other = _sameHistoryElsewhere();
        vm.expectRevert(NoteTree.InvalidProof.selector);
        other.withdrawNoteRelayed(BERRY, c.amount, to, relayer, fee, js);
        vm.chainId(1);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        pool.withdrawNoteRelayed(BERRY, c.amount, to, relayer, fee, js);
        vm.stopPrank();
        _checkCustody(49e18);
    }

    /// The same pool, notes and nullifiers at another address.
    function _sameHistoryElsewhere() internal returns (DarkPool other) {
        other = DarkPool(address(0x07E4));
        vm.cloneAccount(address(pool), address(other));
        assertEq(other.currentRoot(), pool.currentRoot());
    }

    function test_directAndRelayedWithdrawalsAreNotInterchangeable() public {
        _beforeWithdraw();
        Fixtures.Case memory c = Fixtures.withdraw();
        vm.expectRevert(NoteTree.InvalidProof.selector);
        pool.withdrawNoteRelayed(BERRY, c.amount, Fixtures.RECIPIENT, address(0), 0, _js(c));
        pool.withdrawNote(BERRY, c.amount, Fixtures.RECIPIENT, _js(c));
        c = Fixtures.withdrawRelayed();
        vm.expectRevert(NoteTree.InvalidProof.selector); // it would leave the relayer without its fee
        pool.withdrawNote(BERRY, c.amount, Fixtures.RECIPIENT, _js(c));
    }

    function test_replayedProofReverts() public {
        _deposit();
        Fixtures.Case memory c = Fixtures.deposit();
        NoteTree.JoinSplit memory js = _js(c);
        vm.prank(Fixtures.ALICE);
        vm.expectRevert(NoteTree.NullifierReuse.selector);
        pool.depositNote(BERRY, c.amount, js);
    }

    function test_proofCannotBeUsedBeforeItsRootExists() public {
        vm.expectRevert(NoteTree.UnknownRoot.selector);
        pool.transferNote(BERRY, _js(Fixtures.transfer()));
    }

    function test_tamperedContentsRejected() public {
        bytes32 emptyRoot = pool.currentRoot();
        _deposit();
        for (uint256 i; i < 7; ++i) {
            NoteTree.JoinSplit memory js = _js(Fixtures.transfer());
            if (i < 2) js.commitments[i] = bytes32(uint256(js.commitments[i]) + 1);
            else if (i < 4) js.nullifiers[i - 2] = bytes32(uint256(js.nullifiers[i - 2]) + 1); // to spend a note twice
            else if (i < 6) js.encryptedNotes[i - 4] = hex"dead"; // a relayer swaps the ciphertext: bound by extDataHash
            else js.root = emptyRoot; // still known, but not the one proven against
            vm.expectRevert(NoteTree.InvalidProof.selector);
            pool.transferNote(BERRY, js);
        }
        pool.transferNote(BERRY, _js(Fixtures.transfer())); // untouched, it goes through
    }

    // ------------------------------------------------------------------ (3) forged proofs vs the REAL verifier
    /// Flip any single bit of any byte of a genuine proof: it must stop verifying.
    function testFuzz_anyTamperedProofByteRejected(uint256 pos, uint8 mask) public {
        mask = mask == 0 ? 1 : mask;
        Fixtures.Case memory c = Fixtures.deposit();
        NoteTree.JoinSplit memory js = _js(c);
        js.proof[pos % js.proof.length] ^= bytes1(mask);
        vm.prank(Fixtures.ALICE);
        vm.expectRevert(); // InvalidProof (or a decoding failure inside the verifier): never success
        pool.depositNote(BERRY, c.amount, js);
    }

    function testFuzz_randomProofBytesNeverVerify(bytes32 a, bytes32 b, bytes32 c, bytes32 d) public {
        bytes memory junk = abi.encodePacked(a, b, c, d, a ^ b, c ^ d, b ^ c, a ^ d);
        assertEq(junk.length, 256);
        NoteTree.JoinSplit memory js = _js(Fixtures.deposit());
        js.proof = junk;
        vm.prank(Fixtures.ALICE);
        vm.expectRevert();
        pool.depositNote(BERRY, 100e18, js);
    }

    function testFuzz_wrongLengthProofRejected(bytes calldata junk) public {
        vm.assume(junk.length != 256);
        NoteTree.JoinSplit memory js = _js(Fixtures.deposit());
        js.proof = junk;
        vm.prank(Fixtures.ALICE);
        vm.expectRevert(NoteTree.InvalidProof.selector);
        pool.depositNote(BERRY, 100e18, js);
    }

    /// The headline attack: an adversary with NO valid proof tries to withdraw the 100 BERRY in custody.
    function testFuzz_forgedWithdrawalAlwaysFails(uint256 amount, bytes32 seed, bool relayed) public {
        _deposit();
        amount = bound(amount, 1, type(uint256).max);
        NoteTree.JoinSplit memory js = _js(Fixtures.withdraw());
        js.nullifiers = [bytes32(uint256(seed) % 1e70), bytes32(uint256(seed) % 1e60)];
        js.root = pool.currentRoot();
        vm.startPrank(THIEF);
        vm.expectRevert();
        if (relayed) pool.withdrawNoteRelayed(BERRY, amount, THIEF, THIEF, 0, js);
        else pool.withdrawNote(BERRY, amount, THIEF, js);
        vm.stopPrank();
        assertEq(berry.balanceOf(THIEF), 0);
        _checkCustody(100e18);
    }

    /// A malformed proof must not be able to burn more than the verifier gas cap, however much gas the caller
    /// supplies (regression test for the all-gas-consumed behaviour of failed EC precompiles).
    function testFuzz_malformedProofCannotBurnMoreThanGasCap(bytes32 a, bytes32 b) public view {
        bytes memory junk = abi.encodePacked(a, b, a, b, a, b, a, b); // 256 bytes, almost surely off-curve
        uint256[] memory pub = new uint256[](9);
        uint256 g = gasleft();
        bool ok = IZKVerifier(adapter).verifyProof(junk, pub);
        uint256 used = g - gasleft();
        assertFalse(ok);
        assertLt(used, GAS_CAP + 100_000, "verifier gas not bounded");
    }

    function test_validProofCostFitsInsideTheGasCap() public {
        Fixtures.Case memory c = Fixtures.deposit();
        uint256[] memory pub = new uint256[](9);
        // the public inputs the pool passes for this deposit (root,n0,n1,c0,c1,in,out,ext,asset)
        pub[0] = uint256(c.root); pub[1] = uint256(c.n0); pub[2] = uint256(c.n1);
        pub[3] = uint256(c.c0); pub[4] = uint256(c.c1); pub[5] = c.amount;
        pub[7] = uint256(keccak256(abi.encode(Fixtures.ALICE, c.enc0, c.enc1))) % FIELD;
        pub[8] = BERRY;
        uint256 g = gasleft();
        bool ok = IZKVerifier(adapter).verifyProof(c.proof, pub);
        uint256 used = g - gasleft();
        assertTrue(ok);
        emit log_named_uint("gas for one genuine JoinSplit verification", used);
        assertLt(used, GAS_CAP, "cap too tight for a valid proof");
    }
}
