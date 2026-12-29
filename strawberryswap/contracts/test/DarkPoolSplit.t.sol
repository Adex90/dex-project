// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SecurityBase} from "./security/SecurityBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {Math} from "../src/utils/Math.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {MockERC20, MockSearcher} from "./mocks/Mocks.sol";

/// @dev A token1 that credits 1 wei less than it was told to, once switched on.
contract ShortToken is MockERC20 {
    bool public short;

    constructor() MockERC20("SHORT") {}

    function deliverLess() external {
        short = true;
    }

    function transferFrom(address f, address to, uint256 a) external override returns (bool) {
        balanceOf[f] -= a;
        balanceOf[to] += short ? a - 1 : a;
        return true;
    }
}

/// @notice Who pays for a rebalance: of what the pool loses at the oracle price (the harvest), 70 % returns to the LPs, 10 %
///         goes to the Treasury and 20 % is the searcher's. And what somebody would try in order to get more.
contract DarkPoolSplitTest is SecurityBase {
    DarkPool p;

    function setUp() public {
        _tokens();
        vm.warp(1_000_000);
        p = _pool(t0, t1, 1_000_000e18, 2_000_000e18);
        _addLiq(p, lp, 100_000e18, 200_000e18); // spot 2.0
    }

    /// The LPs' reserves at the price `P`.
    function _worth(DarkPool q, uint256 P) internal view returns (uint256) {
        return uint256(q.reserve0()) * P / WAD + q.reserve1();
    }

    /// A new searcher takes the pool `bps` of the way to the oracle's price `P`. Returns what it earned, at that price.
    function _rebalance(DarkPool q, uint256 P, uint256 bps) internal returns (int256 earned) {
        (uint256 x, uint256 y) = q.effectiveReserves();
        uint256 target = Math.sqrt(x * y / P * WAD);
        MockSearcher s = new MockSearcher(q.token0(), q.token1(), address(q), address(treasury));
        (MockERC20 a, MockERC20 b) = (MockERC20(address(q.token0())), MockERC20(address(q.token1())));
        uint256 float = 1e32; // plenty to pay with
        b.mint(address(s), float);
        if (target > x) {
            uint256 in0 = (target - x) * bps / 10_000;
            a.mint(address(s), in0);
            s.configure(in0, 0, 0);
            s.go(abi.encodeCall(DarkPool.flashRebalance, (0, y - (x * y + x + in0 - 1) / (x + in0), address(s), "")));
            return int256(b.balanceOf(address(s))) - int256(float) - int256(in0 * P / WAD);
        }
        uint256 out0 = (x - target) * bps / 10_000;
        s.configure(0, (x * y + x - out0 - 1) / (x - out0) - y, 0);
        s.go(abi.encodeCall(DarkPool.flashRebalance, (out0, 0, address(s), "")));
        return int256(b.balanceOf(address(s))) - int256(float) + int256(a.balanceOf(address(s)) * P / WAD);
    }

    // ------------------------------------------------------------------ the split
    /// Wherever the price goes, and however far the searcher takes the pool.
    function testFuzz_theLpsLoseThreeTenthsOfTheHarvest(uint256 price, uint256 bps) public {
        uint256 P = bound(price, 1.7e18, 2.3e18);
        if (P > 1.99e18 && P < 2.01e18) P = 1.99e18;
        bps = bound(bps, 1_000, 10_000);
        oracle.set(P);
        uint256 before = _worth(p, P);
        uint256 most = p.extractableValue();
        int256 earned = _rebalance(p, P, bps);
        uint256 lost = before - _worth(p, P);
        uint256 toTreasury = t1.balanceOf(address(treasury));
        assertApproxEqAbs(lost, 3 * toTreasury, 100, "the LPs lose 30 % of it");
        assertApproxEqAbs(uint256(earned), 2 * toTreasury, 100, "the searcher earns 20 %");
        assertApproxEqAbs(lost, uint256(earned) + toTreasury, 10, "and nothing goes missing");
        if (bps == 10_000) assertApproxEqRel(10 * toTreasury, most, 1e12, "a full rebalance harvests all there is");
    }

    /// Nothing harvested, nothing to pay: here the searcher gives more than it takes.
    function test_noHarvestNoPayment() public {
        oracle.set(1.9e18);
        MockSearcher s = new MockSearcher(IERC20Min(address(t0)), IERC20Min(address(t1)), address(p), address(treasury));
        t0.mint(address(s), 10_000e18);
        s.configure(10_000e18, 0, 0);
        s.go(abi.encodeCall(DarkPool.flashRebalance, (0, 1e18, address(s), "")));
        assertEq(t1.balanceOf(address(s)), 1e18);
        assertEq(t1.balanceOf(address(treasury)), 0);
        assertEq(p.reserve1(), 200_000e18 - 1e18);
    }

    // ------------------------------------------------------------------ what somebody would try
    /// Adding liquidity just before one's own rebalance, to collect the LPs' part, and removing it right after. The harvest
    /// grows with the reserves, so the honest LPs get what they would have got; whoever does it earns less than without.
    function test_liquidityAddedJustForTheRebalanceEarnsLess() public {
        uint256 P = 2.2e18;
        oracle.set(P);
        uint256 snapshot = vm.snapshotState();
        int256 plain = _rebalance(p, P, 10_000);
        uint256 honest = _worth(p, P);
        vm.revertToState(snapshot);

        (uint256 a0, uint256 a1) = (uint256(p.reserve0()) * 10, uint256(p.reserve1()) * 10);
        uint256 shares = _addLiq(p, attacker, a0, a1);
        int256 earned = _rebalance(p, P, 10_000);
        vm.prank(attacker);
        (uint256 b0, uint256 b1) = p.removeLiquidity(shares, 0, 0, attacker);
        earned += _valueAt(int256(b0) - int256(a0), int256(b1) - int256(a1), P);
        assertLt(earned, plain / 2, "it earns less than half of a plain rebalance");
        assertApproxEqRel(_worth(p, P), honest, 1e6, "and takes nothing from the other LPs"); // 1e-12
    }

    /// Cutting a rebalance into pieces, to win back part of what each one left in the reserves. The LPs' part of a piece is
    /// paid while token1 is still dear in the pool, so a little of it can be harvested again: about 1 % more here.
    function test_cuttingARebalanceIntoPiecesHardlyPays() public {
        uint256 P = 1.9e18; // the pool is 5 % off
        oracle.set(P);
        uint256 snapshot = vm.snapshotState();
        int256 whole = _rebalance(p, P, 10_000);
        uint256 worth = _worth(p, P);
        vm.revertToState(snapshot);

        int256 pieces;
        for (uint256 left = 20; left > 0; --left) pieces += _rebalance(p, P, 10_000 / left);
        assertGt(pieces, whole);
        assertLt(pieces, whole * 102 / 100, "less than 2 % more for twenty transactions");
        assertApproxEqRel(_worth(p, P), worth, 1e14, "the LPs lose a hundredth of a percent at most");
    }

    /// The LPs' part is token1, so it lifts the pool's price. With the oracle at ten times the pool's price a full rebalance
    /// would end further away than it began, on the other side: it is refused. Going half way is not.
    function test_theFinalReservesHaveToBeCloserToTheOracle() public {
        DarkPool thin = _pool(t0, t1, 1e18, 2e18);
        _addLiq(thin, lp, 100_000e18, 200_000e18);
        oracle.set(20e18);
        vm.expectRevert(DarkPool.DeviationNotReduced.selector);
        this.rebalance(thin, 20e18, 10_000);
        this.rebalance(thin, 20e18, 5_000);
        assertGt(thin.spotPrice(), 2e18);
        assertLt(thin.spotPrice(), 20e18);
    }

    /// The ceiling of the reserves holds for what they are after the LPs' part. The price rises 10 %, so that part is 0.16 %
    /// of the token1 reserve: with 0.2 % to spare it fits, and with 0.05 % it does not.
    function test_theLpsPartHasToFitUnderTheCeiling() public {
        oracle.set(2.2e18);
        uint256 most = p.MAX_RESERVE();
        uint256[2] memory spare = [most / 500, most / 2_000];
        for (uint256 i; i < 2; ++i) {
            DarkPool q = _pool(t0, t1, 1e18, 2e18);
            uint256 r1 = (most - spare[i]) * 1e9 / Math.sqrt(1.1e18); // where it has to start in order to end there
            _addLiq(q, lp, r1 / 2, r1);
            if (i == 1) vm.expectRevert(DarkPool.ReserveOverflow.selector);
            this.rebalance(q, 2.2e18, 10_000);
            if (i == 0) assertGt(q.reserve1(), most - spare[0], "the LPs' part went past where the searcher left it");
        }
    }

    function rebalance(DarkPool q, uint256 P, uint256 bps) external {
        _rebalance(q, P, bps);
    }

    /// I2 holds on the chain, not by trust in the token: the LPs' part counts only if it arrived.
    function test_theLpsPartHasToArrive() public {
        ShortToken b = new ShortToken();
        MockERC20 a = new MockERC20("A");
        while (address(a) > address(b)) a = new MockERC20("A");
        DarkPool q = _pool(a, b, 1_000_000e18, 2_000_000e18);
        _addLiq(q, lp, 100_000e18, 200_000e18);
        oracle.set(1.9e18);
        b.deliverLess();
        vm.expectRevert(DarkPool.BalanceMismatch.selector);
        this.rebalance(q, 1.9e18, 10_000);
    }
}
