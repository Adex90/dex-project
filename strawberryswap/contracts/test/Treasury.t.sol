// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Treasury} from "../src/testnet/Treasury.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {MockERC20} from "./mocks/Mocks.sol";

/// @dev Stands where Arbitrum has its ArbGasInfo precompile.
contract FakeArbGasInfo {
    bytes public answer;

    function set(bytes calldata a) external {
        answer = a;
    }

    fallback() external {
        require(msg.sig == 0xc6f7de0e, "getCurrentTxL1GasFees()"); // as answered by Arbitrum Sepolia
        bytes memory a = answer;
        assembly { return(add(a, 32), mload(a)) }
    }
}

contract TreasuryTest is Test {
    uint256 constant WAD = 1e18;
    uint256 constant ETH_USD = 3_000e18;
    uint256 constant PER_BATCH = 2e18;
    uint256 constant PER_DAY = 5e18;
    address constant ARB_GAS_INFO = address(0x6C);

    Treasury treasury;
    MockERC20 usd;
    MockERC20 weth;
    address admin = makeAddr("admin");
    address pool = makeAddr("pool");
    address relayer = makeAddr("relayer");

    event Reimbursed(address indexed pool, address indexed relayer, uint256 amount, uint256 weiSpent);

    function setUp() public {
        vm.warp(1_700_000_000);
        treasury = new Treasury(admin, PER_BATCH, PER_DAY);
        usd = new MockERC20("tUSD");
        weth = new MockERC20("tWETH");
        vm.prank(admin);
        treasury.registerPool(pool, usd);
        usd.mint(address(treasury), 1_000e18);
        vm.fee(0.02 gwei);
    }

    function pay(uint256 gasUsed, uint256 bytes_, uint256 price) internal returns (uint256) {
        vm.prank(pool, relayer);
        return treasury.reimburseRelayer(relayer, gasUsed, bytes_, price);
    }

    function l1Fee(bytes memory answer) internal {
        vm.etch(ARB_GAS_INFO, type(FakeArbGasInfo).runtimeCode);
        FakeArbGasInfo(ARB_GAS_INFO).set(answer);
    }

    // ================================================================== who may do what
    function test_only_registered_pools_record_or_ask() public {
        address other = makeAddr("other pool");
        vm.startPrank(other, relayer);
        vm.expectRevert(Treasury.NotPool.selector);
        treasury.recordExtraction(address(usd), 5e18, address(this));
        vm.expectRevert(Treasury.NotPool.selector);
        treasury.recordFee(address(usd), 5e18);
        vm.expectRevert(Treasury.NotPool.selector);
        treasury.reimburseRelayer(relayer, 1e6, 1_000, ETH_USD);
        vm.stopPrank();
        vm.startPrank(pool);
        treasury.recordExtraction(address(usd), 5e18, address(this));
        treasury.recordFee(address(usd), 2e18);
        vm.stopPrank();
        assertEq(treasury.recorded(address(usd)), 7e18);
    }

    function test_only_the_admin_registers_and_withdraws() public {
        vm.expectRevert(Treasury.NotAdmin.selector);
        treasury.registerPool(pool, usd);
        vm.expectRevert(Treasury.NotAdmin.selector);
        treasury.withdraw(usd, address(this), 1e18);
        vm.startPrank(admin);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        treasury.registerPool(address(0), usd);
        vm.expectRevert(Treasury.ZeroAddress.selector);
        treasury.withdraw(usd, address(0), 1);
        treasury.withdraw(usd, admin, 4e18);
        vm.stopPrank();
        assertEq(usd.balanceOf(admin), 4e18);
    }

    function test_the_limits_must_make_sense() public {
        vm.expectRevert(Treasury.ZeroAddress.selector);
        new Treasury(address(0), 1, 1);
        vm.expectRevert(Treasury.BadLimits.selector);
        new Treasury(admin, 2, 1);
        vm.expectRevert(Treasury.BadLimits.selector);
        new Treasury(admin, 1, uint256(type(uint192).max) + 1);
        new Treasury(admin, 0, 0); // a treasury that never pays
    }

    // ================================================================== what is paid
    /// 1,210,000 gas at 0.02 gwei and 3,000 tUSD: about 7 cents, with this contract's own part.
    function test_it_pays_the_gas_at_the_base_fee_and_the_oracles_price() public {
        uint256 paid = pay(1_210_000, 1_200, ETH_USD);
        uint256 floor_ = (1_210_000 + 21_000 + 4 * 1_200 + 12_000) * uint256(0.02 gwei) * ETH_USD / WAD;
        assertGe(paid, floor_);
        assertLe(paid, floor_ * 102 / 100, "plus what the payment itself had cost so far");
        assertEq(usd.balanceOf(relayer), paid);
        assertEq(treasury.reimbursed(), paid);
        assertEq(treasury.paidToday(), paid);
    }

    /// On Arbitrum the data fee on L1 is most of the cost when L1 is busy: it is paid back in full.
    function test_it_pays_arbitrums_l1_fee() public {
        uint256 l1 = 0.0001 ether; // 0.30 tUSD
        l1Fee(abi.encode(uint256(0)));
        uint256 without = pay(1_210_000, 1_200, ETH_USD);
        l1Fee(abi.encode(l1));
        uint256 with_ = pay(1_210_000, 1_200, ETH_USD);
        assertApproxEqAbs(with_ - without, l1 * ETH_USD / WAD, 0.002e18, "0.30 tUSD more");
    }

    /// Elsewhere there is no such contract; an answer that makes no sense counts as nothing, a huge one meets the limit.
    function test_odd_answers_of_the_precompile_are_harmless() public {
        uint256 without = pay(1_000_000, 1_000, ETH_USD);
        l1Fee("");
        assertApproxEqRel(pay(1_000_000, 1_000, ETH_USD), without, 0.02e18);
        l1Fee(abi.encode(uint256(1), uint256(2)));
        assertApproxEqRel(pay(1_000_000, 1_000, ETH_USD), without, 0.02e18);
        l1Fee(abi.encode(type(uint256).max));
        assertEq(pay(1_000_000, 1_000, ETH_USD), PER_BATCH);
    }

    // ================================================================== the limits
    function test_a_batch_a_day_and_the_balance_are_the_limits() public {
        vm.fee(100 gwei); // every batch is due hundreds of tUSD
        assertEq(pay(1e6, 1_000, ETH_USD), 2e18);
        assertEq(pay(1e6, 1_000, ETH_USD), 2e18);
        assertEq(pay(1e6, 1_000, ETH_USD), 1e18, "what is left of the day");
        assertEq(pay(1e6, 1_000, ETH_USD), 0, "nothing until tomorrow");
        vm.warp(block.timestamp / 1 days * 1 days + 1 days - 1);
        assertEq(pay(1e6, 1_000, ETH_USD), 0);
        vm.warp(block.timestamp + 1);
        assertEq(pay(1e6, 1_000, ETH_USD), 2e18, "a new day");
        assertEq(treasury.paidToday(), 2e18);
        assertEq(treasury.reimbursed(), 7e18);
        uint256 all = usd.balanceOf(address(treasury));
        vm.prank(admin);
        treasury.withdraw(usd, admin, all - 0.5e18);
        assertEq(pay(1e6, 1_000, ETH_USD), 0.5e18, "all it has");
        assertEq(pay(1e6, 1_000, ETH_USD), 0);
    }

    function test_the_gas_of_one_batch_is_capped() public {
        vm.fee(0.01 gwei);
        assertEq(pay(100_000_000, 1_000, ETH_USD), 4_000_000 * uint256(0.01 gwei) * ETH_USD / WAD);
    }

    /// Whatever is claimed: never above the limits, never above the balance, and never above the gas claimed.
    function testFuzz_never_more_than_due_nor_than_the_limits(
        uint256 gasUsed, uint256 size, uint256 baseFee, uint256 l1, uint256 price, uint256 balance, uint256 today
    ) public {
        gasUsed = bound(gasUsed, 0, 1e9);
        size = bound(size, 0, 1e6);
        baseFee = bound(baseFee, 0, 1_000 gwei);
        l1 = bound(l1, 0, 1 ether);
        price = bound(price, 0, 1e24);
        balance = bound(balance, 0, 10e18);
        vm.fee(1_000 gwei);
        for (uint256 i; i < today % 4; ++i) pay(1e6, 0, ETH_USD); // 0, 2, 4 or 5 tUSD of today's five are gone
        uint256 spent = treasury.paidToday();
        vm.startPrank(admin);
        treasury.withdraw(usd, admin, usd.balanceOf(address(treasury)));
        vm.stopPrank();
        usd.mint(address(treasury), balance);
        l1Fee(abi.encode(l1));
        vm.fee(baseFee);
        uint256 paid = pay(gasUsed, size, price);
        uint256 most = gasUsed + 21_000 + 4 * size + 12_000 + 60_000; // 60,000: above anything it measures of itself
        if (most > 4_000_000) most = 4_000_000;
        assertLe(paid, (most * baseFee + l1) * price / WAD);
        assertLe(paid, PER_BATCH);
        assertLe(paid + spent, PER_DAY);
        assertLe(paid, balance);
        assertEq(usd.balanceOf(address(treasury)), balance - paid);
        assertEq(treasury.paidToday(), spent + paid);
    }

    // ================================================================== who is paid
    /// One transaction, one batch: a contract could settle several and be paid the L1 fee of the whole for each.
    function test_only_a_plain_account_that_called_the_pool_is_paid() public {
        address bundler = address(new Bundler());
        vm.prank(pool, relayer);
        assertEq(treasury.reimburseRelayer(bundler, 1e6, 1_000, ETH_USD), 0, "a contract in between");
        vm.prank(pool, bundler);
        assertEq(treasury.reimburseRelayer(bundler, 1e6, 1_000, ETH_USD), 0, "an account with code (EIP-7702)");
        vm.prank(pool, relayer);
        assertEq(treasury.reimburseRelayer(admin, 1e6, 1_000, ETH_USD), 0, "somebody else");
        assertGt(pay(1e6, 1_000, ETH_USD), 0);
    }

    /// Where the oracle does not price ETH, the pool is registered without a gas token and nobody is paid.
    function test_a_pool_without_a_gas_token_never_pays() public {
        address other = makeAddr("BERRY pool");
        vm.prank(admin);
        treasury.registerPool(other, IERC20Min(address(0)));
        vm.prank(other, relayer);
        assertEq(treasury.reimburseRelayer(relayer, 1e6, 1_000, ETH_USD), 0);
        vm.prank(other);
        treasury.recordFee(address(weth), 1); // it still records
        assertEq(treasury.recorded(address(weth)), 1);
    }

    function test_nothing_is_paid_when_gas_is_free() public {
        vm.fee(0);
        assertEq(pay(1e6, 1_000, ETH_USD), 0);
        assertEq(treasury.paidToday(), 0);
    }

    function test_the_event_says_what_was_spent() public {
        vm.fee(100 gwei);
        vm.recordLogs();
        pay(1e6, 1_000, ETH_USD);
        bytes32 topic = Reimbursed.selector;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs[logs.length - 1].topics[0], topic);
        (uint256 amount, uint256 weiSpent) = abi.decode(logs[logs.length - 1].data, (uint256, uint256));
        assertEq(amount, 2e18);
        assertGt(weiSpent, 1e6 * uint256(100 gwei));
    }
}

contract Bundler {}
