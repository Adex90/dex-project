// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {NoteTree} from "../src/privacy/NoteTree.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {MockERC20, MockHasher, MockOracle, MockTreasury, MockVerifier} from "./mocks/Mocks.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

contract StrictJS is IZKVerifier {
    uint256 eIn; uint256 eOut; uint256 eExt; uint256 eAsset; bool on;
    function set(uint256 a, uint256 b, uint256 c, uint256 d) external { eIn=a; eOut=b; eExt=c; eAsset=d; on=true; }
    function off() external { on = false; }
    function verifyProof(bytes calldata, uint256[] calldata p) external view returns (bool) {
        return !on || (p.length == 9 && p[5] == eIn && p[6] == eOut && p[7] == eExt && p[8] == eAsset);
    }
}

contract DarkPoolRelayAndBerryTest is Test {
    uint256 constant F = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    DarkPool pool; MockERC20 t0; MockERC20 t1; Berrycoin berry; StrictJS jsV; MockHasher hasher;
    address alice = address(0xA11CE); address bob = address(0xB0B); address rel = address(0xEE1);
    uint256 nonce;

    function setUp() public {
        MockERC20 a = new MockERC20("A"); MockERC20 b = new MockERC20("B");
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        jsV = new StrictJS(); hasher = new MockHasher();
        // BERRY is the real Berrycoin: alice's comes from the fair launch, in which she holds the only allocation.
        berry = new Berrycoin(MerkleBuilder.leaf(0, alice, 1_000e18));
        berry.fairLaunch().claim(0, alice, 1_000e18, new bytes32[](0));
        pool = new DarkPool(t0, t1, IERC20Min(address(berry)), 1000e18, 1000e18, jsV, new MockVerifier(true), hasher, new MockOracle(), new MockTreasury(), 4);
        t0.mint(alice, 100e18); t1.mint(alice, 100e18);
        vm.startPrank(alice);
        t0.approve(address(pool), type(uint256).max);
        t1.approve(address(pool), type(uint256).max);
        berry.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }
    function _f() internal returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(++nonce))) % F);
    }
    function _js() internal returns (NoteTree.JoinSplit memory js) {
        js.root = pool.currentRoot();
        js.nullifiers = [_f(), _f()];
        js.commitments = [_f(), _f()];
        js.encryptedNotes = [bytes("e0"), bytes("e1")];
    }
    function _tExt(uint256 id, address r, uint256 fee, NoteTree.JoinSplit memory js) internal view returns (uint256) {
        return uint256(keccak256(abi.encode(pool.TRANSFER_EXT_TAG(), block.chainid, address(pool), id, r, fee, js.encryptedNotes[0], js.encryptedNotes[1]))) % F;
    }
    function _wExt(uint256 id, address to, address r, uint256 fee, NoteTree.JoinSplit memory js) internal view returns (uint256) {
        return uint256(keccak256(abi.encode(pool.WITHDRAW_EXT_TAG(), block.chainid, address(pool), id, to, r, fee, js.encryptedNotes[0], js.encryptedNotes[1]))) % F;
    }
    function test_berryIsolationAndDonation() public {
        NoteTree.JoinSplit memory js = _js();
        vm.prank(alice); berry.transfer(address(pool), 1e18);
        vm.prank(alice); pool.depositNote(2, 20e18, js);
        assertEq(pool.custody2(), 20e18);
        assertEq(pool.custody0() + pool.custody1(), 0);
        js = _js(); pool.transferNote(2, js);
        js = _js(); pool.withdrawNote(2, 5e18, bob, js);
        assertEq(berry.balanceOf(bob), 5e18); assertEq(pool.custody2(), 15e18);
        js = _js();
        vm.expectRevert(DarkPool.BadAsset.selector); pool.depositNote(3, 1e18, js);
        vm.expectRevert(DarkPool.BadAsset.selector); pool.transferNoteRelayed(3, rel, 0, js);
        vm.expectRevert(DarkPool.BadAsset.selector); pool.withdrawNoteRelayed(3, 1e18, bob, rel, 0, js);
    }
    function test_transferNoteRelayed() public {
        NoteTree.JoinSplit memory js = _js();
        vm.prank(alice); pool.depositNote(2, 10e18, js);
        js = _js(); jsV.set(0, 1e18, _tExt(2, rel, 1e18, js), 2);
        vm.expectRevert(DarkPool.UnauthorizedRelayer.selector); vm.prank(bob); pool.transferNoteRelayed(2, rel, 1e18, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); vm.prank(rel); pool.transferNoteRelayed(2, rel, 2e18, js);
        vm.prank(rel); pool.transferNoteRelayed(2, rel, 1e18, js);
        assertEq(berry.balanceOf(rel), 1e18); assertEq(pool.custody2(), 9e18);
    }
    function test_withdrawNoteRelayed() public {
        NoteTree.JoinSplit memory js = _js();
        vm.prank(alice); pool.depositNote(0, 10e18, js);
        js = _js(); jsV.set(0, 6e18, _wExt(0, bob, rel, 1e18, js), 0);
        vm.expectRevert(DarkPool.InsufficientInput.selector); vm.prank(rel); pool.withdrawNoteRelayed(0, 5e18, bob, rel, 6e18, js);
        vm.expectRevert(DarkPool.InsufficientInput.selector); vm.prank(rel); pool.withdrawNoteRelayed(0, 6e18, bob, address(0), 1e18, js);
        vm.expectRevert(DarkPool.UnauthorizedRelayer.selector); vm.prank(bob); pool.withdrawNoteRelayed(0, 6e18, bob, rel, 1e18, js);
        vm.expectRevert(NoteTree.InvalidProof.selector); vm.prank(rel); pool.withdrawNoteRelayed(0, 6e18, alice, rel, 1e18, js);
        vm.prank(rel); pool.withdrawNoteRelayed(0, 6e18, bob, rel, 1e18, js);
        assertEq(t0.balanceOf(bob), 5e18); assertEq(t0.balanceOf(rel), 1e18); assertEq(pool.custody0(), 4e18);
    }
    function testFuzz_withdrawNoteRelayed(uint128 amount, uint128 fee) public {
        vm.assume(amount > 0 && fee <= amount && amount <= 100e18);
        NoteTree.JoinSplit memory js = _js();
        vm.prank(alice); pool.depositNote(2, amount, js);
        js = _js(); jsV.set(0, amount, _wExt(2, bob, rel, fee, js), 2);
        vm.prank(rel); pool.withdrawNoteRelayed(2, amount, bob, rel, fee, js);
        assertEq(berry.balanceOf(bob), amount - fee); assertEq(berry.balanceOf(rel), fee); assertEq(pool.custody2(), 0);
    }
    /// Were the proof system broken (this verifier accepts anything), the three calls that pay tokens out of notes would
    /// still pay no more than the notes hold: not the liquidity providers' reserves, nor what somebody sent to the pool.
    function testFuzz_aForgedProofPaysNoMoreThanTheNotesHold(uint256 id, uint256 held, uint256 extra, uint256 way) public {
        id = bound(id, 0, 2); held = bound(held, 1, 50e18); extra = bound(extra, 1, 50e18); way = bound(way, 0, 2);
        IERC20Min token = [IERC20Min(address(t0)), IERC20Min(address(t1)), IERC20Min(address(berry))][id];
        NoteTree.JoinSplit memory js = _js();
        vm.startPrank(alice);
        pool.addLiquidity(50e18, 50e18, alice);
        berry.transfer(address(pool), 50e18);
        pool.depositNote(id, held, js);
        vm.stopPrank();
        js = _js();
        assertGe(token.balanceOf(address(pool)), held + extra, "the pool does have the tokens");
        vm.expectRevert(DarkPool.InsufficientLiquidity.selector);
        vm.prank(rel);
        if (way == 0) pool.withdrawNote(id, held + extra, bob, js);
        else if (way == 1) pool.withdrawNoteRelayed(id, held + extra, bob, rel, 0, js);
        else pool.transferNoteRelayed(id, rel, held + extra, js);
        pool.withdrawNote(id, held, bob, js);
        assertEq(token.balanceOf(bob), held);
    }
    function test_constructorRejectsBadToken2() public {
        MockOracle o = new MockOracle(); MockTreasury tr = new MockTreasury();
        vm.expectRevert(NoteTree.ZeroAddress.selector);
        new DarkPool(t0, t1, IERC20Min(address(0)), 1e18, 1e18, jsV, jsV, hasher, o, tr, 4);
        vm.expectRevert(DarkPool.BadAsset.selector);
        new DarkPool(t0, t1, t0, 1e18, 1e18, jsV, jsV, hasher, o, tr, 4);
    }
}
