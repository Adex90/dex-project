// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {DarkPoolBase} from "./DarkPoolBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../src/interfaces/IZKOracle.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {Treasury} from "../src/testnet/Treasury.sol";
import {MockERC20} from "./mocks/Mocks.sol";

/// @notice Batch v2 in the pool: the fee on the net flow and its split, the oracle price of the proof, batches without
///         swaps, and the relayer's gas. What the circuit enforces is in circuits/test/batch.test.mjs.
contract DarkPoolFeesTest is DarkPoolBase {
    address relayer = address(0x3333);

    function setUp() public {
        _deploy();
        vm.warp(1_000_000);
        _addLiquidity(lp, 1e24, 2e24);
        _custody(0, 1e24);
        _custody(1, 1e24);
    }

    // ================================================================== the fee
    /// Users get the payout less the fee; 80 % of the fee stays in the reserves and 20 % goes to the Treasury.
    function testFuzz_theFeeIsSplitBetweenTheReservesAndTheTreasury(uint256 amount, bool zeroForOne) public {
        amount = bound(amount, 1, 1e24);
        uint256 gross = _curve(amount, zeroForOne);
        DarkPool.Batch memory b = _charged(amount, zeroForOne, gross);
        MockERC20 paid = zeroForOne ? token1 : token0;
        uint256 fee = gross * 5 / 10_000;
        uint256 cut = fee * 2_000 / 10_000;
        (uint256 reserve, uint256 custody) =
            zeroForOne ? (uint256(pool.reserve1()), pool.custody1()) : (uint256(pool.reserve0()), pool.custody0());
        if (fee != 0) {
            vm.expectEmit(address(pool));
            emit DarkPool.BatchFee(b.feeOut0, b.feeOut1, zeroForOne ? 0 : cut, zeroForOne ? cut : 0);
        }
        pool.settleBatch(b);
        (uint256 reserveAfter, uint256 custodyAfter) =
            zeroForOne ? (uint256(pool.reserve1()), pool.custody1()) : (uint256(pool.reserve0()), pool.custody0());
        assertEq(custodyAfter - custody, gross - fee, "the users' notes");
        assertEq(paid.balanceOf(address(treasury)), cut, "the Treasury");
        assertEq(treasury.fees(address(paid)), cut, "and what it recorded");
        assertEq(reserve - reserveAfter, gross - (fee - cut), "the LPs keep the rest");
        assertEq(paid.balanceOf(address(pool)), reserveAfter + custodyAfter, "fully backed");
    }

    /// Orders that offset each other exactly have no net flow: nobody pays and nothing moves.
    function test_aFullyMatchedBatchPaysNothing() public {
        DarkPool.Batch memory b = _batch(0, 0, 0, 0);
        b.P = pool.spotPrice();
        uint256 k = _k();
        pool.settleBatch(b);
        assertEq(_k(), k);
        assertEq(token0.balanceOf(address(treasury)) + token1.balanceOf(address(treasury)), 0);
        assertEq(treasury.asked(), 1, "the relayer is still paid its gas");
    }

    /// I1 and I5 count what goes to the Treasury as paid out.
    function test_theTreasurysShareCannotComeFromTheLiquidity() public {
        uint256 gross = _curve(1e21, true);
        DarkPool.Batch memory b = _batch(1e21, 0, 0, gross); // the users take all the curve gives ...
        b.feeOut1 = gross / 100; // ... and a fee is claimed on top
        vm.expectRevert(DarkPool.InvariantBroken.selector);
        pool.settleBatch(b);

        // K holds with 1e18 to spare, but the oracle values what comes in at just what the users are paid
        b = _batch(1e21, 0, 0, gross - 1e18);
        b.P = b.out1 * WAD / 1e21 + 1;
        oracle.set(b.P);
        b.feeOut1 = 2.5e18; // 0.5e18 of it leaves
        vm.expectRevert(DarkPool.ValueLeak.selector);
        pool.settleBatch(b);
        b.feeOut1 = 0;
        pool.settleBatch(b);
    }

    // ================================================================== the price in the proof
    /// The proof's price must be within 10 bps of the oracle's when the batch settles, to the wei, on both sides.
    function testFuzz_thePriceInTheProofIsTheOraclesWithinTheMargin(uint256 oraclePrice, uint256 proofPrice) public {
        oraclePrice = bound(oraclePrice, 1e6, 1e24);
        proofPrice = bound(proofPrice, oraclePrice * 9_980 / 10_000, oraclePrice * 10_020 / 10_000);
        DarkPool.Batch memory b = _batch(0, 0, 0, 0); // matched inside: no flow for other rules to stop
        b.P = proofPrice;
        oracle.set(oraclePrice);
        uint256 gap = proofPrice > oraclePrice ? proofPrice - oraclePrice : oraclePrice - proofPrice;
        if (gap * 10_000 > oraclePrice * 10) vm.expectRevert(DarkPool.PriceMoved.selector);
        pool.settleBatch(b);
    }

    function test_theMarginIsExact() public {
        DarkPool.Batch memory b = _batch(0, 0, 0, 0);
        oracle.set(2_000e18);
        b.P = 2_002e18 + 1;
        vm.expectRevert(DarkPool.PriceMoved.selector);
        pool.settleBatch(b);
        b.P = 1_998e18 - 1;
        vm.expectRevert(DarkPool.PriceMoved.selector);
        pool.settleBatch(b);
        b.P = 1_998e18;
        pool.settleBatch(b);
        b = _batch(0, 0, 0, 0);
        oracle.set(2_000e18);
        b.P = 2_002e18;
        pool.settleBatch(b);
    }

    /// A price says that there are swaps, so the oracle must be fresh even if nothing flows.
    function test_swapsNeedAFreshOracle() public {
        DarkPool.Batch memory b = _batch(0, 0, 0, 0);
        b.P = pool.spotPrice();
        vm.warp(block.timestamp + pool.MAX_ORACLE_AGE() + 1);
        b.tNow = uint64(block.timestamp);
        vm.expectRevert(DarkPool.StaleOracle.selector);
        pool.settleBatch(b);
    }

    /// Without a price the proof has no swap (the circuit ties the two): nothing may flow or be charged. Refunds go
    /// through with a dead oracle, and nobody is asked to pay for them.
    function test_withoutAPriceNothingMoves() public {
        for (uint256 i; i < 6; ++i) {
            DarkPool.Batch memory f = _batch(0, 0, 0, 0);
            if (i == 0) f.in0 = 1;
            else if (i == 1) f.in1 = 1;
            else if (i == 2) f.out0 = 1;
            else if (i == 3) f.out1 = 1;
            else if (i == 4) f.feeOut0 = 1;
            else f.feeOut1 = 1;
            vm.expectRevert(DarkPool.BadBatch.selector);
            pool.settleBatch(f);
        }
        DarkPool.Batch memory b = _batch(0, 0, 0, 0);
        vm.warp(block.timestamp + 365 days);
        b.tNow = uint64(block.timestamp);
        pool.settleBatch(b);
        assertEq(treasury.asked(), 0);
    }

    // ================================================================== the relayer's gas
    function test_thePoolAsksForTheRelayersGas() public {
        DarkPool.Batch memory b = _charged(1e21, true, _curve(1e21, true));
        vm.prank(relayer);
        pool.settleBatch(b);
        assertEq(treasury.asked(), 1);
        assertEq(treasury.lastRelayer(), relayer);
        assertEq(treasury.lastPrice(), oracle.price(), "at the fresh price, not the proof's");
        assertGt(treasury.lastGas(), 100_000);
    }

    /// A Treasury that fails, or has no code for it, never voids a batch.
    function test_aBrokenTreasuryNeverVoidsABatch() public {
        treasury.breakPayments(true);
        DarkPool.Batch memory b = _charged(1e21, true, _curve(1e21, true));
        vm.mockCallRevert(address(treasury), abi.encodeWithSelector(ITreasury.recordFee.selector), "down");
        pool.settleBatch(b);
        assertEq(treasury.asked(), 0);
        assertEq(token1.balanceOf(address(treasury)), b.feeOut1 / 5, "its share arrives all the same");
    }

    /// The whole loop with the real Treasury: whoever settles is paid about what the call cost, at the oracle's price.
    /// That it is never more than the transaction costs is checked with receipts in e2e/run.mjs: inside a test every
    /// storage slot is already warm.
    function test_aRelayerIsPaidByTheRealTreasury() public {
        Treasury t = new Treasury(address(this), 5e18, 50e18);
        pool = new DarkPool(
            IERC20Min(address(token0)), IERC20Min(address(token1)), pool.token2(), V0, 2_000 * V0,
            IZKVerifier(address(joinSplitV)), IZKVerifier(address(batchV)), IPoseidonHasher(address(hasher)),
            IZKOracle(address(oracle)), ITreasury(address(t)), BATCH_SIZE
        );
        t.registerPool(address(pool), IERC20Min(address(token1)));
        _addLiquidity(lp, 1e24, 2_000e24);
        _custody(0, 1e24);
        vm.fee(0.02 gwei);
        DarkPool.Batch memory b = _charged(1e21, true, _curve(1e21, true));
        vm.prank(relayer, relayer);
        pool.settleBatch(b); // its share of the fee arrives first, so the first batch already pays for itself
        Vm.Gas memory g = vm.lastCallGas();
        uint256 cost = (21_000 + uint256(g.gasTotalUsed)) * 0.02 gwei * oracle.price() / WAD;
        uint256 paid = token1.balanceOf(relayer);
        // Less than its cost: this first payment also fills the Treasury's empty counters, which is not paid back.
        assertGt(paid, cost * 3 / 4);
        assertLt(paid, cost);
        assertEq(paid, t.reimbursed());
        assertEq(token1.balanceOf(address(t)), b.feeOut1 / 5 - paid);
    }
}
