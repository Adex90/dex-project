// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "../src/verifiers/JoinSplitGroth16Verifier.sol";
import "../src/verifiers/ZkDecoOracleGroth16Verifier.sol";

/// @notice The join-split and oracle verifiers. The batch verifier is not here: batch v2 changed its circuit, so it comes
///         from that circuit's own ceremony (circuits/scripts/ceremony-phase2.mjs, batch_swap_n4), which is still to be held.
///         DeployMainnet refuses a BATCH_GROTH16 that does not take the circuit's public inputs.
contract DeployVerifiers is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(pk);
        address js = address(new JoinSplitGroth16Verifier());
        address or = address(new ZkDecoOracleGroth16Verifier());
        vm.stopBroadcast();

        console2.log("JOINSPLIT_GROTH16=", js);
        console2.log("ORACLE_VERIFIER=", or);
    }
}
