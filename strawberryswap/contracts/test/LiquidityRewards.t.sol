// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SecurityBase} from "./security/SecurityBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {LiquidityRewards} from "../src/tokens/LiquidityRewards.sol";
import {IDarkPoolLiquidity} from "../src/interfaces/IDarkPoolLiquidity.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IFlashRebalancer} from "../src/interfaces/IFlashRebalancer.sol";
import {ReentrancyGuard} from "../src/utils/ReentrancyGuard.sol";
import {Math} from "../src/utils/Math.sol";
import {MockERC20, MockSearcher} from "./mocks/Mocks.sol";

/// @notice A searcher with liquidity of its own, who tries every door of the rewards contract in the middle of a rebalance.
contract Insider is IFlashRebalancer {
    DarkPool immutable p;
    LiquidityRewards immutable r;
    IERC20Min immutable t1;
    bytes public joining;
    bytes public leaving;
    uint256 public due;

    constructor(DarkPool p_, LiquidityRewards r_) {
        (p, r, t1) = (p_, r_, p_.token1());
        p_.token0().approve(address(r_), type(uint256).max);
        t1.approve(address(r_), type(uint256).max);
        t1.approve(address(p_), type(uint256).max); // the pool pulls the LPs' and the Treasury's parts
    }

    function join(uint256 max0, uint256 max1) external {
        r.deposit(max0, max1, 0);
    }

    function rebalance(uint256 out0, uint256 pay1) external {
        p.flashRebalance(out0, 0, address(this), abi.encode(pay1));
    }

    function onFlashRebalance(address, uint256, uint256, bytes calldata data) external {
        (, joining) = address(r).call(abi.encodeCall(r.deposit, (1e17, 200e18, 0)));
        (, leaving) = address(r).call(abi.encodeCall(r.withdraw, (1e18, 0, 0, address(this))));
        due = r.earned(address(this));
        r.claim(address(this));
        t1.transfer(address(p), abi.decode(data, (uint256)));
    }
}

/// @notice BERRY for the pool's LPs, by amount and time, against the real pool.
contract LiquidityRewardsTest is SecurityBase {
    uint256 constant TOTAL = 6_300_000e18;
    uint256 constant YEAR = 365 days;
    /// The first deposit: 330 token0 and 495,000 token1. FULL is as much liquidity as that.
    uint256 constant R0 = 330e18;
    uint256 constant R1 = 495_000e18;
    uint256 full;

    DarkPool p;
    LiquidityRewards r;
    MockERC20 berry;
    address ana = makeAddr("ana");
    address bob = makeAddr("bob");
    uint256 start;

    function setUp() public {
        _tokens();
        vm.warp(1_000_000);
        oracle.set(1_500e18);
        p = _pool(t0, t1, R0, R1);
        _addLiq(p, lp, R0, R1); // straight into the pool
        berry = MockERC20(address(p.token2()));
        full = p.totalShares();
        r = _deploy(TOTAL);
        start = block.timestamp;
    }

    /// Funded first, deployed on top: as FairLaunch pays an address that has no code yet.
    function _deploy(uint256 amount) internal returns (LiquidityRewards) {
        berry.mint(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), amount);
        return new LiquidityRewards(IDarkPoolLiquidity(address(p)), full, TOTAL);
    }

    /// `part` (1e18 = 1) of `full`, through the rewards contract.
    function _join(address who, uint256 part) internal returns (uint256 shares) {
        (uint256 a0, uint256 a1) = (p.reserve0() * part / p.totalShares() * full / 1e18, p.reserve1() * part / p.totalShares() * full / 1e18);
        t0.mint(who, a0 + 1);
        t1.mint(who, a1 + 100);
        vm.startPrank(who);
        t0.approve(address(r), type(uint256).max);
        t1.approve(address(r), type(uint256).max);
        shares = r.deposit(a0 + 1, a1 + 100, 0);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ deployment
    function test_itIsFundedOrItIsNotThere() public {
        assertEq(address(r.pool()), address(p));
        assertEq(address(r.token0()), address(t0));
        assertEq(address(r.token1()), address(t1));
        assertEq(address(r.berry()), address(berry));
        assertEq(r.total(), TOTAL);
        assertEq(r.full(), full);
        assertEq(r.end(), start + YEAR);
        vm.expectRevert(LiquidityRewards.NotFunded.selector);
        new LiquidityRewards(IDarkPoolLiquidity(address(p)), full, TOTAL);
        vm.expectRevert(LiquidityRewards.ZeroAmount.selector);
        new LiquidityRewards(IDarkPoolLiquidity(address(p)), 0, TOTAL);
        vm.expectRevert(LiquidityRewards.ZeroAmount.selector);
        new LiquidityRewards(IDarkPoolLiquidity(address(p)), full, 0);
    }

    /// Its address is known beforehand and anyone can deploy it there. With less BERRY than it was made for, a stranger who
    /// came before the rest arrived would leave it paying next to nothing, and all the rest would burn.
    function test_nobodyCanDeployItBeforeItsBerryIsThere() public {
        bytes memory code =
            abi.encodePacked(type(LiquidityRewards).creationCode, abi.encode(address(p), full, TOTAL));
        address there = vm.computeCreate2Address(0, keccak256(code), address(this));
        berry.mint(there, 1);
        assertEq(_create2(code), address(0), "not with one wei");
        berry.mint(there, TOTAL - 2);
        assertEq(_create2(code), address(0), "nor with one wei less");
        berry.mint(there, 1);
        assertEq(_create2(code), there, "with all of it, whoever does it");
        assertEq(LiquidityRewards(there).total(), TOTAL);
    }

    function _create2(bytes memory code) internal returns (address at) {
        assembly ("memory-safe") {
            at := create2(0, add(code, 0x20), mload(code), 0)
        }
    }

    // ------------------------------------------------------------------ liquidity
    /// The pool lets anybody put liquidity in somebody else's name. In this contract's it is nobody's: it cannot be taken out
    /// again, it earns nothing, and what everybody else earns stays the same.
    function test_liquidityPutInItsNameIsLost() public {
        t0.mint(ana, 1e18);
        t1.mint(ana, 1_500e18);
        vm.startPrank(ana);
        t0.approve(address(p), 1e18);
        t1.approve(address(p), 1_500e18);
        uint256 lost = p.addLiquidity(1e18, 1_500e18, address(r));
        vm.expectRevert(stdError_arithmetic);
        r.withdraw(lost, 0, 0, ana);
        vm.stopPrank();
        uint256 bobs = _join(bob, 1e17);
        assertEq(r.totalShares(), bobs);
        vm.warp(start + YEAR);
        assertEq(r.earned(ana), 0);
        assertApproxEqRel(r.earned(bob), TOTAL * bobs / full, 1e12);
        vm.prank(bob);
        r.withdraw(bobs, 0, 0, bob);
        assertEq(p.shares(address(r)), lost);
    }

    /// In the middle of a rebalance the pool's reserves are not settled yet. Nobody can come in or leave then, and a claim,
    /// which does not touch the pool, pays what it would at any other time.
    function test_inTheMiddleOfARebalance() public {
        Insider insider = new Insider(p, r);
        t0.mint(address(insider), 10e18);
        t1.mint(address(insider), 100_000e18);
        insider.join(10e18, 15_000e18);
        uint256 its = r.shares(address(insider));
        vm.warp(start + 1 days);
        oracle.set(1_600e18);
        (uint256 x, uint256 y) = p.effectiveReserves();
        uint256 target = Math.sqrt(x * y / 1_600e18 * 1e18);
        insider.rebalance(x - target, (x * y + target - 1) / target - y);
        assertEq(insider.joining(), abi.encodeWithSelector(ReentrancyGuard.Reentrancy.selector));
        assertEq(insider.leaving(), abi.encodeWithSelector(ReentrancyGuard.Reentrancy.selector));
        assertEq(r.shares(address(insider)), its);
        assertApproxEqRel(insider.due(), TOTAL * its / full / 365, 1e12);
        assertEq(berry.balanceOf(address(insider)), insider.due());
        assertEq(r.earned(address(insider)), 0);
    }

    /// It takes what is in the pool's proportion and no more. Straight into the pool, the rest would be a gift to the others.
    function testFuzz_depositTakesOnlyTheProportion(uint256 max0, uint256 max1) public {
        max0 = bound(max0, 1e15, 1_000e18);
        max1 = bound(max1, 1e18, 1_500_000e18);
        t0.mint(ana, max0);
        t1.mint(ana, max1);
        vm.startPrank(ana);
        t0.approve(address(r), max0);
        t1.approve(address(r), max1);
        uint256 minted = r.deposit(max0, max1, 0);
        vm.stopPrank();
        assertEq(minted, Math.min(max0 * full / R0, max1 * full / R1), "all the shares that these two allow");
        (uint256 paid0, uint256 paid1) = (max0 - t0.balanceOf(ana), max1 - t1.balanceOf(ana));
        assertTrue(paid0 == max0 || paid1 == max1, "one of the two whole");
        assertApproxEqAbs(paid0, minted * R0 / full, 2, "and of the other, what goes with it");
        assertApproxEqAbs(paid1, minted * R1 / full, 100);
        assertEq(r.shares(ana), minted);
        assertEq(r.totalShares(), minted);
        assertEq(p.shares(address(r)), minted);
        assertEq(t0.balanceOf(address(r)) + t1.balanceOf(address(r)), 0, "nothing stays here");

        vm.prank(ana);
        (uint256 back0, uint256 back1) = r.withdraw(minted, 0, 0, bob);
        assertEq(t0.balanceOf(bob), back0, "to whom she says");
        assertApproxEqAbs(back0, paid0, 3);
        assertApproxEqAbs(back1, paid1, 200);
        assertLe(back0, paid0);
        assertLe(back1, paid1);
    }

    function test_theMinimumsHold() public {
        t0.mint(ana, R0);
        t1.mint(ana, R1);
        vm.startPrank(ana);
        t0.approve(address(r), R0);
        t1.approve(address(r), R1);
        vm.expectRevert(LiquidityRewards.BelowMinimum.selector);
        r.deposit(R0, R1, full + 1);
        uint256 minted = r.deposit(R0, R1, full);
        vm.expectRevert(LiquidityRewards.BelowMinimum.selector);
        r.withdraw(minted, R0 + 1, 0, ana);
        vm.expectRevert(LiquidityRewards.BelowMinimum.selector);
        r.withdraw(minted, 0, R1 + 1, ana);
        r.withdraw(minted, R0, R1, ana);
        vm.stopPrank();
        assertEq(t0.balanceOf(ana), R0);
        assertEq(t1.balanceOf(ana), R1);
    }

    function test_nobodyTakesOutWhatIsNotTheirs() public {
        uint256 hers = _join(ana, 1e18);
        uint256 his = _join(bob, 0.1e18);
        vm.prank(bob);
        vm.expectRevert(stdError_arithmetic);
        r.withdraw(his + 1, 0, 0, bob);
        vm.prank(ana);
        r.withdraw(hers, 0, 0, ana);
        assertEq(r.totalShares(), his);
    }

    bytes constant stdError_arithmetic = abi.encodeWithSignature("Panic(uint256)", 0x11);

    // ------------------------------------------------------------------ what a share earns
    function test_aYearOfAllTheLiquidityEarnsAllOfIt() public {
        _join(ana, 1.000001e18);
        assertGt(r.totalShares(), full);
        vm.warp(start + YEAR);
        assertApproxEqAbs(r.earned(ana), TOTAL, 1);
        vm.warp(start + 3 * YEAR);
        assertApproxEqAbs(r.earned(ana), TOTAL, 1, "and nothing after the end");
        assertLe(r.earned(ana), TOTAL);
    }

    /// Below `full`, what one earns does not depend on who else is there: being alone is no advantage.
    function test_aSmallDepositCannotTakeItAll() public {
        uint256 shares = _join(ana, 0.01e18); // 1 % of it, and nobody else
        vm.warp(start + 10 days);
        uint256 alone = r.earned(ana);
        assertApproxEqRel(alone, TOTAL * 10 / 365 / 100, 1e12, "1 % of ten days");
        _join(bob, 0.9e18);
        vm.warp(start + 20 days);
        assertApproxEqAbs(r.earned(ana), 2 * alone, 10, "as much again, with him there");
        assertApproxEqRel(r.earned(bob), alone * r.shares(bob) / shares, 1e12, "and the same for each share");
    }

    /// Beyond `full` they split it.
    function test_beyondFullTheySplitIt() public {
        uint256 a = _join(ana, 1e18);
        uint256 b = _join(bob, 3e18);
        vm.warp(start + YEAR);
        assertApproxEqRel(r.earned(ana), TOTAL * a / (a + b), 1e9);
        assertApproxEqRel(r.earned(bob), TOTAL * b / (a + b), 1e9);
        assertLe(r.earned(ana) + r.earned(bob), TOTAL);
        assertApproxEqAbs(r.earned(ana) + r.earned(bob), TOTAL, 1e4);
    }

    /// By time: in and out within a transaction earns nothing, however much it is.
    function test_noTimeNoReward() public {
        _join(ana, 1e18);
        vm.warp(start + 30 days);
        uint256 before = r.earned(ana);
        uint256 shares = _join(bob, 1_000e18);
        vm.prank(bob);
        r.withdraw(shares, 0, 0, bob);
        assertEq(r.earned(bob), 0);
        assertEq(r.earned(ana), before, "and it takes nothing from her");
    }

    function test_directLiquidityEarnsNothing() public {
        _join(ana, 0.5e18);
        vm.warp(start + YEAR);
        assertEq(r.earned(lp), 0);
        assertApproxEqRel(r.earned(ana), TOTAL / 2, 1e12);
    }

    // ------------------------------------------------------------------ claims
    /// Anyone may ask for it, it goes to the account, and only once.
    function test_claimPaysTheAccountOnce() public {
        uint256 shares = _join(ana, 1e18);
        vm.warp(start + 73 days); // a fifth of the year
        uint256 due = r.earned(ana);
        assertApproxEqRel(due, TOTAL / 5, 1e12);
        vm.prank(bob);
        assertEq(r.claim(ana), due);
        assertEq(berry.balanceOf(ana), due);
        assertEq(berry.balanceOf(bob), 0);
        assertEq(r.earned(ana), 0);
        assertEq(r.claim(ana), 0);
        assertEq(berry.balanceOf(ana), due);

        // leaving does not lose what was earned, and earns no more
        vm.warp(start + 146 days);
        vm.prank(ana);
        r.withdraw(shares, 0, 0, ana);
        vm.warp(start + 300 days);
        assertApproxEqAbs(r.earned(ana), due, 10);
        r.claim(ana);
        assertApproxEqAbs(berry.balanceOf(ana), 2 * due, 10);
    }

    /// Whatever happens to BERRY, the liquidity can leave.
    function test_withdrawingDoesNotNeedBerry() public {
        uint256 shares = _join(ana, 1e18);
        vm.warp(start + 10 days);
        vm.mockCallRevert(address(berry), abi.encodeWithSelector(IERC20Min.transfer.selector), "BERRY does not move");
        vm.expectRevert();
        r.claim(ana);
        vm.prank(ana);
        r.withdraw(shares, 0, 0, ana);
        assertGt(t0.balanceOf(ana), 0);
        vm.clearMockedCalls();
        r.claim(ana);
        assertApproxEqRel(berry.balanceOf(ana), TOTAL * 10 / 365, 1e12, "and nothing was lost");
    }

    // ------------------------------------------------------------------ the end
    function test_whatNobodyEarnedIsBurnedAndWhatIsOwedStays() public {
        _join(ana, 0.25e18);
        vm.warp(start + YEAR - 1);
        vm.expectRevert(LiquidityRewards.NotEnded.selector);
        r.burnUnearned();
        vm.warp(start + YEAR);
        uint256 due = r.earned(ana);
        assertApproxEqRel(due, TOTAL / 4, 1e12);
        vm.prank(bob); // anyone
        uint256 burned = r.burnUnearned();
        assertEq(berry.balanceOf(r.BURN_ADDRESS()), burned);
        assertApproxEqAbs(burned, TOTAL - due, 1, "exactly the rest");
        assertGe(berry.balanceOf(address(r)), due);
        vm.expectRevert(LiquidityRewards.NothingToBurn.selector);
        r.burnUnearned();

        vm.warp(start + 10 * YEAR); // no hurry
        r.claim(ana);
        assertEq(berry.balanceOf(ana), due);
        berry.mint(address(r), 5e18); // what somebody sends here by mistake goes the same way
        assertGe(r.burnUnearned(), 5e18);
    }

    function test_afterTheEndOneCanOnlyLeave() public {
        uint256 shares = _join(ana, 1e18);
        t0.mint(bob, 1e18);
        t1.mint(bob, 1_500e18);
        vm.startPrank(bob);
        t0.approve(address(r), 1e18);
        t1.approve(address(r), 1_500e18);
        vm.warp(start + YEAR);
        vm.expectRevert(LiquidityRewards.Ended.selector);
        r.deposit(1e18, 1_500e18, 0);
        vm.stopPrank();
        vm.prank(ana);
        r.withdraw(shares, 0, 0, ana);
        assertEq(r.totalShares(), 0);
    }

    // ------------------------------------------------------------------ against a calculation of its own
    /// A random year of three accounts, against the sum of (time × their shares ÷ max(all shares, full)) worked out here.
    function testFuzz_everybodyEarnsWhatTheFormulaSays(uint256 seed) public {
        address[3] memory who = [ana, bob, makeAddr("eve")];
        uint256[3] memory expected; // BERRY · 1e18
        uint256[3] memory claimed;
        uint256 at = start;
        for (uint256 i; i < 25; ++i) {
            uint256 x = uint256(keccak256(abi.encode(seed, i)));
            uint256 dt = x % 40 days;
            uint256 until = Math.min(at + dt, start + YEAR);
            uint256 among = r.totalShares() > full ? r.totalShares() : full;
            for (uint256 k; k < 3; ++k) expected[k] += TOTAL * (until - at) * 1e18 / YEAR * r.shares(who[k]) / among;
            at = until;
            vm.warp(block.timestamp + dt);
            uint256 j = (x >> 32) % 3;
            uint256 what = (x >> 64) % 4;
            if (what <= 1 && block.timestamp < start + YEAR) {
                _join(who[j], 1e15 + (x >> 96) % 2e18);
            } else if (what == 2 && r.shares(who[j]) > 1e12) {
                uint256 some = 1e12 + (x >> 96) % (r.shares(who[j]) - 1e12 + 1);
                vm.prank(who[j]);
                r.withdraw(some, 0, 0, who[j]);
            } else {
                claimed[j] += r.claim(who[j]);
            }
        }
        uint256 sum;
        for (uint256 k; k < 3; ++k) {
            uint256 got = claimed[k] + r.earned(who[k]);
            assertApproxEqAbs(got, expected[k] / 1e18, 50, "by the formula, to a few wei");
            assertEq(berry.balanceOf(who[k]), claimed[k]);
            sum += got;
        }
        assertLe(sum, TOTAL * (at - start) / YEAR, "never more than there is for the time gone by");
        assertGe(berry.balanceOf(address(r)), sum - claimed[0] - claimed[1] - claimed[2], "and it is all here");
    }
}
