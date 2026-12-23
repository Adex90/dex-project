// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../src/interfaces/IZKOracle.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {GenericGroth16Adapter} from "../src/verifiers/GenericGroth16Adapter.sol";
import {BatchSwapGroth16Verifier} from "../test/fixtures/BatchSwapGroth16Verifier.dev.sol";
import {MockERC20} from "../test/mocks/Mocks.sol";

contract UpgradeDarkPoolSepolia is Script {
    function run() external {
        vm.startBroadcast();
        IZKVerifier batch = new GenericGroth16Adapter(address(new BatchSwapGroth16Verifier()), 21, 900_000);
        MockERC20 t0 = MockERC20(0x39AbF276A5036482BB6aBc7E491fD3a60fbd4d9A);
        MockERC20 t1 = MockERC20(0x9d52c13014887735ca398dE2D37f0B5A4BDE941c);
        DarkPool pool = new DarkPool(
            IERC20Min(address(t0)), IERC20Min(address(t1)), IERC20Min(address(new MockERC20("BERRY"))), 2_000_000e18, 4_000_000e18,
            IZKVerifier(0xDAAa3d3d3efCF0C21DDceFD4804c03B31B9E5c1e), batch,
            IPoseidonHasher(0x0aAc17df2dd0A17ECe78656570a8Da59dE4f05EB),
            IZKOracle(0xac887C69f5FA28D495aDCF8858554f04F13803AA),
            ITreasury(0x51f456654f6DF63a4B2E412542651Da61E732920), 4
        );
        t0.mint(msg.sender, 1_000_000e18);
        t1.mint(msg.sender, 2_000_000e18);
        t0.approve(address(pool), type(uint256).max);
        t1.approve(address(pool), type(uint256).max);
        pool.addLiquidity(1_000_000e18, 2_000_000e18, msg.sender);
        vm.stopBroadcast();
        console2.log("NEW_DARKPOOL", address(pool));
    }
}
