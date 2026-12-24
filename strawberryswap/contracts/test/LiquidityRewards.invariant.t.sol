// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {SecurityBase} from "./security/SecurityBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {LiquidityRewards} from "../src/tokens/LiquidityRewards.sol";
import {IDarkPoolLiquidity} from "../src/interfaces/IDarkPoolLiquidity.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {Math} from "../src/utils/Math.sol";
import {MockERC20, MockSearcher} from "./mocks/Mocks.sol";

/// @dev A random walk of four accounts through the rewards contract, on a pool that trades, whose price moves, and where
///      others come and go, over more than its year.
contract RewardsHandler is SecurityBase {
    uint256 public constant TOTAL = 6_300_000e18;
    address[4] public who = [address(0xA1), address(0xB2), address(0xC3), address(0xD4)];
    DarkPool public p;
    LiquidityRewards public r;
    MockERC20 public berry;
    MockSearcher searcher;
    uint256 public immutable start;
    uint256 public paid; // BERRY that claims paid
    uint256 public burned;
    uint256 public strays; // BERRY that somebody sent there by mistake
    uint256 public wrongs; // a deposit or a withdrawal that moved something else than it should
    // coverage
    uint256 public deposits;
    uint256 public withdrawals;
    uint256 public claims;
    uint256 public rebalances;
    uint256 public burns;

    constructor() {
        _tokens();
        vm.warp(1_000_000);
        oracle.set(1_500e18);
        p = _pool(t0, t1, 330e18, 495_000e18);
        _addLiq(p, lp, 330e18, 495_000e18);
        berry = MockERC20(address(p.token2()));
        berry.mint(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), TOTAL);
        r = new LiquidityRewards(IDarkPoolLiquidity(address(p)), p.totalShares(), TOTAL);
        start = block.timestamp;
        searcher = new MockSearcher(IERC20Min(address(t0)), IERC20Min(address(t1)), address(p), address(treasury));
        t1.mint(address(searcher), 1e33);
        for (uint256 i; i < 4; ++i) {
            vm.startPrank(who[i]);
            t0.approve(address(r), type(uint256).max);
            t1.approve(address(r), type(uint256).max);
            vm.stopPrank();
        }
    }

    function deposit(uint256 i, uint256 max0, uint256 max1) external {
        address a = who[i % 4];
        max0 = bound(max0, 1e9, 3_000e18);
        max1 = bound(max1, 1e12, 4_500_000e18);
        t0.mint(a, max0);
        t1.mint(a, max1);
        (uint256 had0, uint256 had1, uint256 had, uint256 claimable) = (t0.balanceOf(a), t1.balanceOf(a), r.shares(a), r.earned(a));
        (uint256 r0, uint256 r1, uint256 ts) = (p.reserve0(), p.reserve1(), p.totalShares());
        vm.prank(a);
        try r.deposit(max0, max1, 0) returns (uint256 minted) {
            // worth what was paid, up to the value of a share or two
            if (r.shares(a) != had + minted || r.earned(a) != claimable) wrongs++;
            if (had0 - t0.balanceOf(a) > minted * r0 / ts + r0 / ts + 2) wrongs++;
            if (had1 - t1.balanceOf(a) > minted * r1 / ts + 2 * (r1 / ts) + 2) wrongs++;
            deposits++;
        } catch {}
    }

    function withdraw(uint256 i, uint256 part) external {
        address a = who[i % 4];
        uint256 some = r.shares(a) * bound(part, 1, 1e18) / 1e18;
        (uint256 r0, uint256 r1, uint256 ts, uint256 claimable) = (p.reserve0(), p.reserve1(), p.totalShares(), r.earned(a));
        (uint256 had0, uint256 had1) = (t0.balanceOf(a), t1.balanceOf(a));
        vm.prank(a);
        try r.withdraw(some, 0, 0, a) {
            if (t0.balanceOf(a) - had0 != r0 * some / ts || t1.balanceOf(a) - had1 != r1 * some / ts) wrongs++;
            if (r.earned(a) != claimable) wrongs++;
            withdrawals++;
        } catch {
            if (r0 * some / ts != 0) wrongs++; // whoever has something there can take it out
        }
    }

    function claim(uint256 i) external {
        paid += r.claim(who[i % 4]);
        claims++;
    }

    function pass(uint256 time) external {
        vm.warp(block.timestamp + bound(time, 1, 45 days));
        oracle.set(oracle.price());
    }

    /// The market moves up to 10 %, and a searcher takes the pool there.
    function rebalance(uint256 seed) external {
        uint256 P = p.spotPrice() * bound(seed, 9_000, 11_000) / 10_000;
        oracle.set(P);
        (uint256 x, uint256 y) = p.effectiveReserves();
        uint256 target = Math.sqrt(x * y / P * WAD);
        uint256 out0;
        uint256 out1;
        if (target > x) {
            t0.mint(address(searcher), target - x);
            searcher.configure(target - x, 0, 0);
            out1 = y - (x * y + target - 1) / target;
        } else {
            out0 = x - target;
            searcher.configure(0, (x * y + target - 1) / target - y, 0);
        }
        try searcher.go(abi.encodeCall(DarkPool.flashRebalance, (out0, out1, address(searcher), ""))) {
            rebalances++;
        } catch {}
    }

    /// Others provide liquidity directly, to themselves or, by mistake, to the rewards contract.
    function others(uint256 part, bool mistaken) external {
        part = bound(part, 1e12, 2e18);
        (uint256 a0, uint256 a1) = (p.reserve0() * part / 1e18 + 1, p.reserve1() * part / 1e18 + 1);
        if (a0 > 1e26 || a1 > 1e29) return;
        t0.mint(address(this), a0);
        t1.mint(address(this), a1);
        t0.approve(address(p), a0);
        t1.approve(address(p), a1);
        try p.addLiquidity(a0, a1, mistaken ? address(r) : address(0xE5)) {} catch {}
    }

    function stray(uint256 amount) external {
        amount = bound(amount, 1, 1e24);
        berry.mint(address(r), amount);
        strays += amount;
    }

    function burn() external {
        try r.burnUnearned() returns (uint256 amount) {
            burned += amount;
            burns++;
        } catch {}
    }

    function allEarned() public view returns (uint256 sum) {
        for (uint256 i; i < 4; ++i) sum += r.earned(who[i]);
    }

    function allShares() public view returns (uint256 sum) {
        for (uint256 i; i < 4; ++i) sum += r.shares(who[i]);
    }

    function idle() external view returns (uint256) {
        return t0.balanceOf(address(r)) + t1.balanceOf(address(r));
    }
}

contract LiquidityRewardsInvariantTest is StdInvariant, SecurityBase {
    RewardsHandler h;
    LiquidityRewards r;

    function setUp() public {
        h = new RewardsHandler();
        r = h.r();
        targetContract(address(h));
    }

    /// Whatever has happened, everybody can be paid what they have earned.
    function invariant_everyoneCanBePaid() public view {
        assertGe(h.berry().balanceOf(address(r)), h.allEarned());
    }

    /// Never more than there is for the time gone by, and every BERRY is accounted for.
    function invariant_neverMoreThanTheTimeGoneBy() public view {
        uint256 time = block.timestamp > r.end() ? r.DURATION() : block.timestamp - h.start();
        assertLe(h.paid() + h.allEarned(), h.TOTAL() * time / r.DURATION());
        assertEq(h.berry().balanceOf(address(r)) + h.paid() + h.burned(), h.TOTAL() + h.strays());
    }

    /// The shares written down here are the pool's, and it keeps none of the pool's tokens.
    function invariant_theSharesAreThere() public view {
        assertEq(h.allShares(), r.totalShares());
        assertGe(h.p().shares(address(r)), r.totalShares());
        assertEq(h.idle(), 0);
        assertEq(h.wrongs(), 0);
    }

    /// And at the end of any walk, all of them leave and are paid, and what is left burns to the last few wei.
    function afterInvariant() public {
        for (uint256 i; i < 4; ++i) {
            address a = h.who(i);
            uint256 shares = r.shares(a);
            vm.prank(a);
            if (shares > 1e6) r.withdraw(shares, 0, 0, a);
        }
        if (block.timestamp < r.end()) vm.warp(r.end());
        for (uint256 i; i < 4; ++i) {
            uint256 due = r.earned(h.who(i));
            assertEq(r.claim(h.who(i)), due);
        }
        try r.burnUnearned() {} catch {}
        assertLt(h.berry().balanceOf(address(r)), 1_000, "dust of the rounding");
    }

    /// The walk is not empty: driven by hand, it goes everywhere.
    function test_theWalkGoesEverywhere() public {
        for (uint256 i = 1; i <= 300; ++i) {
            uint256 x = uint256(keccak256(abi.encode("rewards", i)));
            h.deposit(x, x >> 8, x >> 16);
            h.rebalance(x >> 24);
            h.pass((x >> 32) % 3 days);
            if (i % 2 == 0) h.withdraw(x >> 40, (x >> 48) % 1e18);
            if (i % 5 == 0) h.claim(x >> 56);
            if (i % 7 == 0) h.others(x >> 64, x % 2 == 0);
            if (i % 40 == 0) h.stray(x >> 72);
            if (i % 50 == 0) h.burn();
        }
        assertGt(h.deposits(), 50);
        assertGt(h.withdrawals(), 30);
        assertGt(h.rebalances(), 100);
        assertGt(h.burns(), 0);
        assertGt(h.paid(), 0);
        invariant_everyoneCanBePaid();
        invariant_neverMoreThanTheTimeGoneBy();
        invariant_theSharesAreThere();
    }
}
