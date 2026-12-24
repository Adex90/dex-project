// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SecurityBase} from "./security/SecurityBase.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {PoolLauncher} from "../src/periphery/PoolLauncher.sol";
import {SafeTransfer} from "../src/utils/SafeTransfer.sol";
import {MockERC20} from "./mocks/Mocks.sol";

/// @notice The pool and its first deposit, in one transaction, at an address that depends on nothing but the launcher's.
contract PoolLauncherTest is SecurityBase {
    uint256 constant V0 = 330e18; // a launch at 1,500, with a million dollars of virtual reserves
    uint256 constant V1 = 495_000e18;
    address deployer = makeAddr("deployer");
    address owner = makeAddr("owner of the first deposit");
    PoolLauncher launcher;
    MockERC20 berry;

    function setUp() public {
        _tokens();
        vm.warp(1_000_000);
        oracle.set(1_500e18);
        berry = new MockERC20("BERRY");
        launcher = new PoolLauncher(deployer);
        t0.mint(deployer, V0);
        t1.mint(deployer, V1);
        vm.startPrank(deployer);
        t0.approve(address(launcher), V0);
        t1.approve(address(launcher), V1);
        vm.stopPrank();
    }

    function _code(address token2, uint256 v0) internal view returns (bytes memory) {
        return abi.encodePacked(
            type(DarkPool).creationCode, abi.encode(t0, t1, token2, v0, V1, acceptAll, acceptAll, hasher, oracle, treasury, N)
        );
    }

    function test_thePoolAndItsFirstDeposit() public {
        address foretold = vm.computeCreateAddress(address(launcher), 1);
        vm.expectEmit(address(launcher));
        emit PoolLauncher.Launched(foretold, V0, V1, _sqrt(V0 * V1) - 1_000);
        vm.prank(deployer);
        address at = launcher.launch(_code(address(berry), V0), V0, V1, owner);
        assertEq(at, foretold, "where it was going to be");
        assertEq(launcher.pool(), at);
        DarkPool p = DarkPool(at);
        assertEq(address(p.token2()), address(berry));
        assertEq(p.shares(owner), p.totalShares() - p.MINIMUM_LIQUIDITY(), "the whole first deposit is the owner's");
        assertEq(p.reserve0(), V0);
        assertEq(p.virtual0(), V0, "virtual reserves as large as the real ones ...");
        assertEq(p.virtual1(), V1);
        assertEq(p.spotPrice(), 1_500e18);
        _addLiq(p, lp, 3 * V0, 3 * V1);
        assertEq(p.virtual0(), p.reserve0(), "... and always");
        assertEq(t0.balanceOf(address(launcher)) + t1.balanceOf(address(launcher)), 0, "nothing is left here");
        assertEq(t0.allowance(address(launcher), at) + t1.allowance(address(launcher), at), 0);
    }

    /// The pool's address does not depend on what it is made of: BERRY's, for one, is not known when it is needed.
    function test_theAddressDoesNotDependOnBerry() public {
        uint256 snapshot = vm.snapshotState();
        vm.prank(deployer);
        address a = launcher.launch(_code(address(berry), V0), V0, V1, owner);
        vm.revertToState(snapshot);
        address another = address(new MockERC20("another BERRY"));
        vm.prank(deployer);
        address b = launcher.launch(_code(another, V0), V0, V1, owner);
        assertEq(a, b);
        assertEq(address(DarkPool(b).token2()), another);
    }

    /// Whatever fails takes everything back, and the next try is at the same address.
    function test_aFailedLaunchCanBeTriedAgain() public {
        address foretold = vm.computeCreateAddress(address(launcher), 1);
        bytes memory broken = _code(address(berry), 0); // no virtual reserves
        bytes memory good = _code(address(berry), V0);
        vm.startPrank(deployer);
        vm.expectRevert(DarkPool.ReserveOverflow.selector); // the pool's own reason
        launcher.launch(broken, V0, V1, owner);
        vm.expectRevert(SafeTransfer.TransferFailed.selector); // more than it has
        launcher.launch(good, V0 + 1, V1, owner);
        assertEq(foretold.code.length, 0);
        assertEq(launcher.launch(good, V0, V1, owner), foretold);
        vm.stopPrank();
    }

    function test_onlyTheDeployerAndOnlyOnce() public {
        bytes memory code = _code(address(berry), V0);
        vm.expectRevert(PoolLauncher.NotDeployer.selector);
        launcher.launch(code, V0, V1, owner);
        vm.startPrank(deployer);
        launcher.launch(code, V0, V1, owner);
        vm.expectRevert(PoolLauncher.AlreadyLaunched.selector);
        launcher.launch(code, 0, 0, owner);
        vm.stopPrank();
    }

    /// Why it exists: a pool that waits for its first deposit can be ruined by whoever makes it, for next to nothing.
    function test_whatAStrangersFirstDepositWouldDo() public {
        DarkPool p = _pool(t0, t1, V0, V1);
        _addLiq(p, attacker, uint256(0.5e18) / 1_500, 0.5e18); // a dollar
        _addLiq(p, lp, V0, V1); // the million that was meant
        assertGt(p.virtual1(), 900_000 * uint256(p.reserve1()), "virtual reserves nearly a million times the real ones");

        p = _pool(t0, t1, V0, V1);
        _addLiq(p, attacker, 1e4, 15e6); // a few wei
        _addLiq(p, lp, V0, V1);
        vm.expectRevert(stdError_arithmetic); // it can never trade
        p.invariantK();
    }

    bytes constant stdError_arithmetic = abi.encodeWithSignature("Panic(uint256)", 0x11);

    function _sqrt(uint256 x) internal pure returns (uint256 z) {
        z = x;
        for (uint256 y = x / 2 + 1; y < z; y = (x / y + y) / 2) z = y;
    }
}
