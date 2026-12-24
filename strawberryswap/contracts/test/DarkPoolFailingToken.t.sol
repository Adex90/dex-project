// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SecurityBase} from "./security/SecurityBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {NoteTree} from "../src/privacy/NoteTree.sol";
import {LiquidityRewards} from "../src/tokens/LiquidityRewards.sol";
import {IDarkPoolLiquidity} from "../src/interfaces/IDarkPoolLiquidity.sol";
import {Math} from "../src/utils/Math.sol";
import {SafeTransfer} from "../src/utils/SafeTransfer.sol";
import {FailingToken} from "./mocks/FailingToken.sol";
import {MockSearcher} from "./mocks/Mocks.sol";

/// @dev A pool of three tokens that can fail: 330 WETH and 495,000 DAI of liquidity, at 1,500 DAI for one WETH.
abstract contract FailingTokenBase is SecurityBase {
    uint256 constant R0 = 330e18;
    uint256 constant R1 = 495_000e18;
    uint256 constant WETH = 0;
    uint256 constant DAI = 1;
    uint256 constant BERRY = 2;

    FailingToken[3] t;
    DarkPool p;
    address ana = address(0xA11A);
    address relayer = address(0xFEE);

    function _deploy() internal {
        vm.warp(1_000_000);
        _tokens(); // the oracle, the Treasury, the hasher and the verifier
        oracle.set(1_500e18);
        t = [new FailingToken(), new FailingToken(), new FailingToken()];
        if (address(t[0]) > address(t[1])) (t[0], t[1]) = (t[1], t[0]);
        p = new DarkPool(t[0], t[1], t[2], R0, R1, acceptAll, acceptAll, hasher, oracle, treasury, N);
        _addLiq(p, lp, R0, R1);
    }

    function _held(uint256 id) internal view returns (uint256) {
        return t[id].balanceOf(address(p));
    }

    function _notes(uint256 id) internal view returns (uint256) {
        return id == 0 ? p.custody0() : id == 1 ? p.custody1() : p.custody2();
    }

    function _reserve(uint256 id) internal view returns (uint256) {
        return id == 0 ? p.reserve0() : id == 1 ? p.reserve1() : 0;
    }

    // external, so that a test can expect them to revert
    function deposit(address who, uint256 id, uint256 amount) public {
        t[id].mint(who, amount);
        vm.startPrank(who);
        t[id].approve(address(p), amount);
        p.depositNote(id, amount, _js(p));
        vm.stopPrank();
    }

    function withdraw(address who, uint256 id, uint256 amount) public returns (uint256) {
        uint256 had = t[id].balanceOf(who);
        p.withdrawNote(id, amount, who, _js(p));
        return t[id].balanceOf(who) - had;
    }

    function swap(bool sell0, uint256 amount) public {
        p.settleBatch(_oneIntentBatch(p, sell0, amount, sell0 ? _quoteSell0(p, amount) : _quoteSell1(p, amount)));
    }

    function join(address who, uint256 a0, uint256 a1) public returns (uint256) {
        return _addLiq(p, who, a0, a1);
    }
}

/// @notice One of the pool's tokens fails: its issuer destroys the pool's, freezes it, or breaks the contract. Nobody can keep
///         that from happening. What is not in that token gets out all the same, and what is in it is shared.
contract DarkPoolFailingTokenTest is FailingTokenBase {
    uint256 constant GAS = 32_000_000; // of a transaction: a token that burns all it gets leaves half a million of it

    string[3] names = ["WETH ", "DAI ", "BERRY "];
    string[8] ways = [
        "is destroyed: ", "freezes the pool: ", "is paused: ", "answers false: ", "reverts: ", "is empty: ", "burns gas: ", "floods: "
    ];

    function setUp() public {
        _deploy();
        for (uint256 id; id < 3; ++id) deposit(ana, id, 100e18);
    }

    /// The first two are its issuer's, and the rest FailingToken's own.
    function _break(uint256 id, uint256 way) internal {
        if (way == 0) t[id].destroy(address(p), _held(id));
        else if (way == 1) t[id].freeze(address(p), true);
        else t[id].fail(FailingToken.Way(way - 1));
    }

    function _out(string memory what, address who, bytes memory call_) internal {
        vm.prank(who);
        (bool ok,) = address(p).call{gas: GAS}(call_);
        assertTrue(ok, what);
    }

    function _loss(uint256 id, uint256 amount) internal {
        t[id].destroy(address(p), amount);
    }

    // ------------------------------------------------------------------ the others get out
    /// Every way that each token can fail, against every way out of the other two. To the wei.
    function test_noTokenKeepsAnotherOneIn() public {
        uint256 part = p.shares(lp) / 10;
        for (uint256 i; i < 3 * ways.length; ++i) {
            uint256 snapshot = vm.snapshotState();
            (uint256 bad, uint256 way) = (i / ways.length, i % ways.length);
            _break(bad, way);
            string memory why = string.concat(names[bad], ways[way]);
            for (uint256 id; id < 3; ++id) {
                if (id == bad) continue;
                _out(string.concat(why, names[id], "note"), ana, abi.encodeCall(p.withdrawNote, (id, 10e18, ana, _js(p))));
                _out(
                    string.concat(why, names[id], "note, relayed"),
                    relayer,
                    abi.encodeCall(p.withdrawNoteRelayed, (id, 10e18, ana, relayer, 1e18, _js(p)))
                );
                _out(
                    string.concat(why, names[id], "sent in private"),
                    relayer,
                    abi.encodeCall(p.transferNoteRelayed, (id, relayer, 1e18, _js(p)))
                );
                assertEq(t[id].balanceOf(ana), 19e18);
                assertEq(t[id].balanceOf(relayer), 2e18);
            }
            // an order whose time is over goes back to its owner, in a batch without swaps
            _out(string.concat(why, "a refund"), relayer, abi.encodeCall(p.settleBatch, (_oneIntentBatch(p, true, 0, 0))));
            // an LP asks for all of their part of what works, and for nothing of what does not
            uint256 min0 = bad == WETH ? 0 : R0 * part / p.totalShares();
            uint256 min1 = bad == DAI ? 0 : R1 * part / p.totalShares();
            _out(string.concat(why, "an LP"), lp, abi.encodeCall(p.removeLiquidity, (part, min0, min1, lp)));
            vm.revertToState(snapshot);
        }
    }

    // ------------------------------------------------------------------ nothing comes in
    /// Without one wei of a token, nobody can put more of it in or trade against it: that would be paying for the loss of
    /// others. The other tokens go on, and with that wei back so does everything. More than it is no trouble either.
    function test_whatEntersOrTradesNeedsItsOwnTokensWhole() public {
        for (uint256 bad; bad < 3; ++bad) {
            _loss(bad, 1);
            _everythingIn(bad);
            t[bad].mint(address(p), 1); // anybody can send it back
            _everythingIn(3);
            t[bad].mint(address(p), 5);
            _everythingIn(3);
            _loss(bad, 5);
        }
    }

    function _everythingIn(uint256 bad) internal {
        for (uint256 id; id < 3; ++id) {
            if (id == bad) vm.expectRevert(DarkPool.BalanceMismatch.selector);
            this.deposit(ana, id, 1e18);
        }
        if (bad < 2) vm.expectRevert(DarkPool.BalanceMismatch.selector);
        this.join(ana, 1e18, 1_500e18);
        for (uint256 dir; dir < 2; ++dir) {
            if (bad < 2) vm.expectRevert(DarkPool.BalanceMismatch.selector);
            this.swap(dir == 0, dir == 0 ? 1e15 : 1e18);
        }
    }

    /// A small loss ends with the next rebalance, which counts what is there: K may not fall, so whoever makes it brings
    /// what is missing, and it still pays.
    function test_aRebalanceMakesUpForASmallLoss() public {
        _loss(DAI, 10e18);
        oracle.set(1_650e18);
        (uint256 x, uint256 y) = p.effectiveReserves();
        uint256 xNew = Math.sqrt(x * y / 1_650e18 * WAD);
        uint256 pays = (x * y + xNew - 1) / xNew - y + 10e18;
        MockSearcher s = new MockSearcher(t[WETH], t[DAI], address(p), address(treasury));
        t[DAI].mint(address(s), 1e24);
        s.configure(0, pays, 0);
        s.go(abi.encodeCall(p.flashRebalance, (x - xNew, 0, address(s), "")));
        assertEq(_held(DAI), p.reserve1() + p.custody1(), "whole again");
        assertGt(t[DAI].balanceOf(address(s)) + (x - xNew) * 1_650, 1e24, "and it paid");
        swap(false, 1e18);
    }

    /// What this does not do: a frozen token is all there, so whoever has notes of it can still trade them for the other one,
    /// at the LPs' expense. DAI cannot be frozen (docs/FAIRLAUNCH_SPEC.md, 4.3).
    function test_LIMITATION_aFrozenTokenStillTrades() public {
        t[DAI].freeze(address(p), true);
        swap(false, 90e18);
        assertGt(p.custody0(), 100e18);
    }

    // ------------------------------------------------------------------ what is left is shared
    /// The LPs' reserve bears a loss first. While it lasts, the notes are paid in full.
    function test_notesComeBeforeTheLps() public {
        _loss(DAI, R1 / 10);
        assertEq(withdraw(ana, DAI, 40e18), 40e18);
        uint256 all = p.shares(lp);
        vm.prank(lp);
        (uint256 a0, uint256 a1) = p.removeLiquidity(all, 0, 0, lp);
        assertApproxEqAbs(a0, R0, 1e6, "all their WETH");
        assertApproxEqAbs(a1, R1 * 9 / 10, 1e8, "and nine tenths of their DAI");
        assertEq(withdraw(ana, DAI, 60e18), 60e18, "the notes, whoever leaves first");
    }

    /// Any loss, any notes, any order: three notes and two LPs get what the loss left them, whenever they leave. A note gets
    /// its fraction of the smaller of the balance and the notes; an LP theirs of what is above the notes.
    function testFuzz_aLossIsSharedInAnyOrder(uint256 lost, uint256[3] memory notes, uint256 more, uint256 order) public {
        address[5] memory who = [address(0x10), address(0x20), address(0x30), lp, address(0x50)];
        withdraw(ana, DAI, 100e18);
        for (uint256 i; i < 3; ++i) deposit(who[i], DAI, notes[i] = bound(notes[i], 1e18, 1e24));
        more = bound(more, 1e18, R0 * 10);
        join(who[4], more, more * 1_500);

        uint256 held = _held(DAI);
        lost = bound(lost, 0, held);
        _loss(DAI, lost);
        held -= lost;
        (uint256 owedToNotes, uint256 reserve, uint256 supply) = (p.custody1(), p.reserve1(), p.totalShares());
        uint256 forNotes = Math.min(held, owedToNotes);

        uint256 paid;
        for (uint256 left = 5; left > 0; --left) {
            uint256 k = uint256(keccak256(abi.encode(order, left))) % left;
            (address a, uint256 want, uint256 got) = (who[k], 0, 0);
            if (a == who[4] || a == lp) {
                uint256 shares = p.shares(a);
                want = reserve * shares / supply * (held - forNotes) / reserve;
                uint256 weth = p.reserve0() * shares / p.totalShares();
                vm.prank(a);
                (, got) = p.removeLiquidity(shares, weth, 0, a);
            } else {
                uint256 amount = notes[a == address(0x10) ? 0 : a == address(0x20) ? 1 : 2];
                want = amount * forNotes / owedToNotes;
                if (want == 0) vm.expectRevert(DarkPool.InsufficientLiquidity.selector);
                (bool ok, bytes memory out) = address(this).call(abi.encodeCall(this.withdraw, (a, DAI, amount)));
                if (want != 0) assertTrue(ok);
                if (want != 0) got = abi.decode(out, (uint256));
            }
            assertApproxEqAbs(got, want, 1e4, "the same, whoever left before");
            paid += got;
            who[k] = who[left - 1];
        }
        assertLe(paid, held);
        assertApproxEqAbs(paid, held, 1e5 + held * p.MINIMUM_LIQUIDITY() / supply, "and nothing stays behind");
    }

    /// Through a relayer, the fee bears its part too.
    function test_aLossIsSharedWithTheRelayer() public {
        _loss(DAI, R1 + 25e18); // of 100 in notes, 75 are left
        vm.startPrank(relayer);
        _says(relayer, 3e18, 27e18);
        p.withdrawNoteRelayed(DAI, 40e18, ana, relayer, 4e18, _js(p));
        assertEq(t[DAI].balanceOf(ana), 27e18);
        assertEq(t[DAI].balanceOf(relayer), 3e18);
        _says(relayer, 3e18, 0);
        p.transferNoteRelayed(DAI, relayer, 4e18, _js(p));
        assertEq(t[DAI].balanceOf(relayer), 6e18);
        _says(address(0), 0, 6e18);
        p.withdrawNote(DAI, 8e18, ana, _js(p));
        assertEq(_held(DAI) * 4, p.custody1() * 3, "the fraction is still the same");
    }

    /// The events say what was paid, not what the note was for.
    function _says(address to, uint256 fee, uint256 net) internal {
        if (fee > 0) vm.expectEmit();
        if (fee > 0) emit DarkPool.RelayerFeePaid(DAI, to, fee);
        if (net > 0) vm.expectEmit();
        if (net > 0) emit DarkPool.NoteWithdrawn(DAI, ana, net);
    }

    /// With nothing left to pay, a note is not spent for nothing: it is worth something again if the token comes back.
    function test_aNoteIsNotSpentForNothing() public {
        uint256 all = _held(DAI);
        _loss(DAI, all);
        vm.expectRevert(DarkPool.InsufficientLiquidity.selector);
        this.withdraw(ana, DAI, 100e18);
        t[DAI].mint(address(p), all);
        assertEq(withdraw(ana, DAI, 100e18), 100e18);
    }

    /// The last resort against forged proofs (docs/AUDIT_PHASE8.md, L-2): no more than the notes, whatever the proof says.
    function test_nobodyTakesOutMoreThanTheNotes() public {
        uint256[3] memory amounts = [uint256(100e18 + 1), uint256(1 << 128), uint256(1 << 128) + 1e18];
        for (uint256 i; i < 3; ++i) {
            vm.expectRevert(DarkPool.InsufficientLiquidity.selector);
            this.withdraw(ana, DAI, amounts[i]);
        }
    }

    // ------------------------------------------------------------------ what cannot be sent is owed
    /// A quarter of the LP's shares, and their part of each reserve.
    function _quarter() internal view returns (uint256 part, uint256 weth, uint256 dai) {
        part = p.shares(lp) / 4;
        (weth, dai) = (R0 * part / p.totalShares(), R1 * part / p.totalShares());
    }

    /// The least of each that an LP accepts, to the wei.
    function test_anLpSetsTheLeastOfEach() public {
        (uint256 part, uint256 weth, uint256 dai) = _quarter();
        vm.startPrank(lp);
        vm.expectRevert(DarkPool.BelowMinimum.selector);
        p.removeLiquidity(part, weth + 1, dai, lp);
        vm.expectRevert(DarkPool.BelowMinimum.selector);
        p.removeLiquidity(part, weth, dai + 1, lp);
        p.removeLiquidity(part, weth, dai, lp);
        assertEq(t[WETH].balanceOf(lp), weth);
        assertEq(t[DAI].balanceOf(lp), dai);
    }

    /// An LP takes their WETH out while DAI is frozen. The DAI stays theirs, and is no liquidity any more.
    function test_whatCannotBeSentIsOwed() public {
        (uint256 part, uint256 weth, uint256 dai) = _quarter();
        uint256 spot = p.spotPrice();
        t[DAI].freeze(address(p), true);
        vm.startPrank(lp);
        vm.expectRevert(DarkPool.BelowMinimum.selector); // unless they do not want it that way
        p.removeLiquidity(part, 0, 1, ana);
        vm.expectEmit();
        emit DarkPool.Owed(DAI, ana, dai);
        vm.expectEmit();
        emit DarkPool.LiquidityRemoved(lp, ana, weth, 0);
        (uint256 a0, uint256 a1) = p.removeLiquidity(part, weth, 0, ana);
        vm.stopPrank();
        assertEq(a0, weth);
        assertEq(a1, 0);
        assertEq(t[WETH].balanceOf(ana), weth);
        assertEq(p.owed(DAI, ana), dai, "to whom they were sending it");
        assertEq(p.owed(DAI, lp) + p.owed(WETH, ana), 0);
        assertEq(p.custody1(), 100e18 + dai);
        assertEq(p.reserve1(), R1 - dai);
        assertApproxEqAbs(p.spotPrice(), spot, 1e4, "the price does not move");

        vm.startPrank(ana);
        vm.expectRevert(SafeTransfer.TransferFailed.selector); // not yet
        p.collect(DAI, ana);
        t[DAI].freeze(address(p), false);
        vm.expectRevert(NoteTree.ZeroAddress.selector);
        p.collect(DAI, address(0));
        vm.expectEmit();
        emit DarkPool.Collected(DAI, ana, address(0xCAFE), dai);
        assertEq(p.collect(DAI, address(0xCAFE)), dai, "wherever they say");
        assertEq(t[DAI].balanceOf(address(0xCAFE)), dai);
        vm.expectRevert(DarkPool.InsufficientLiquidity.selector); // once
        p.collect(DAI, ana);
        vm.stopPrank();
        assertEq(p.custody1(), 100e18);
        assertEq(_held(DAI), p.reserve1() + p.custody1());
    }

    /// Trading goes on with what is owed set apart: a rebalance reads the reserves from the balance.
    function test_whatIsOwedIsNotLiquidity() public {
        (uint256 part,, uint256 dai) = _quarter();
        t[DAI].freeze(address(p), true);
        vm.prank(lp);
        p.removeLiquidity(part, 0, 0, ana);
        t[DAI].freeze(address(p), false);
        swap(true, 1e18);
        oracle.set(1_510e18);
        MockSearcher s = new MockSearcher(t[WETH], t[DAI], address(p), address(treasury));
        t[DAI].mint(address(s), 1e24);
        s.configure(0, 1_600e18, 0);
        s.go(abi.encodeCall(p.flashRebalance, (1e18, 0, address(s), "")));
        assertEq(p.reserve1() + p.custody1(), _held(DAI));
        vm.prank(ana);
        assertEq(p.collect(DAI, ana), dai);
    }

    /// Owed as DAI is owed to a note: if DAI falls short of all of them, by the same fraction.
    function test_whatIsOwedSharesALossLikeANote() public {
        (uint256 part,, uint256 dai) = _quarter();
        t[DAI].freeze(address(p), true);
        vm.prank(lp);
        p.removeLiquidity(part, 0, 0, lp);
        t[DAI].freeze(address(p), false);
        _loss(DAI, _held(DAI) - (100e18 + dai) / 2); // half of what notes and that LP have
        vm.prank(lp);
        assertEq(p.collect(DAI, lp), dai / 2);
        assertEq(withdraw(ana, DAI, 100e18), 50e18);
        uint256 rest = p.shares(lp);
        vm.prank(lp);
        (, uint256 a1) = p.removeLiquidity(rest, 0, 0, lp);
        assertLe(a1, 1, "and nothing for those who are LPs still");
    }

    /// It is the recipient that is frozen: they can take it elsewhere, and nobody else can take it.
    function test_anLpWhoseOwnAddressIsFrozen() public {
        (uint256 part, uint256 weth, uint256 dai) = _quarter();
        t[DAI].freeze(lp, true);
        vm.prank(lp);
        p.removeLiquidity(part, weth, 0, lp);
        vm.expectRevert(DarkPool.InsufficientLiquidity.selector);
        p.collect(DAI, address(this));
        vm.prank(lp);
        assertEq(p.collect(DAI, ana), dai);
    }

    /// Through the contract that pays the LPs in BERRY it is the same, and what is owed is owed to them and not to it.
    function test_throughTheRewardsContract() public {
        t[BERRY].mint(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), 1e24);
        LiquidityRewards r = new LiquidityRewards(IDarkPoolLiquidity(address(p)), p.totalShares(), 1e24);
        t[WETH].mint(ana, 1e18);
        t[DAI].mint(ana, 1_500e18);
        vm.startPrank(ana);
        t[WETH].approve(address(r), 1e18);
        t[DAI].approve(address(r), 1_500e18);
        uint256 part = r.deposit(1e18, 1_500e18, 0);
        t[DAI].fail(FailingToken.Way.BurnsGas); // the worst: what is left is 1/64 of the gas
        vm.expectRevert(DarkPool.BelowMinimum.selector);
        r.withdraw{gas: GAS}(part, 0, 1, ana);
        (uint256 a0, uint256 a1) = r.withdraw{gas: GAS}(part, 1e18 - 1, 0, ana);
        vm.stopPrank();
        assertEq(t[WETH].balanceOf(ana), a0);
        assertEq(a1, 0);
        assertApproxEqAbs(p.owed(DAI, ana), 1_500e18, 100);
        assertEq(p.owed(DAI, address(r)), 0);
    }
}
