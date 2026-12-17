// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "../src/verifiers/JoinSplitGroth16Verifier.sol";
import "../src/verifiers/BatchSwapN4Groth16Verifier.sol";
import "../src/verifiers/ZkDecoOracleGroth16Verifier.sol";

contract DeployVerifiers is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(pk);
        address js = address(new JoinSplitGroth16Verifier());
        address bs = address(new BatchSwapN4Groth16Verifier());
        address or = address(new ZkDecoOracleGroth16Verifier());
        vm.stopBroadcast();

        console2.log("JOINSPLIT_GROTH16=", js);
        console2.log("BATCH_GROTH16=", bs);
        console2.log("ORACLE_VERIFIER=", or);
    }
}
