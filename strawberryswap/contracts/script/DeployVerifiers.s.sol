// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/Script.sol";
import {CeremonyVerifiers} from "./CeremonyVerifiers.sol";

/// @notice Mainnet's three Groth16 verifiers: the ones that the trusted-setup ceremony makes (docs/CEREMONY_C0_RUNBOOK.md), or
///         none. Until src/verifiers has all three with a record of the checked ceremony, this reverts, before it reads the
///         deployer's key. DeployMainnet takes the addresses that it prints.
///         The testnets do not come here: DeployTestnet deploys the development verifiers of test/fixtures.
contract DeployVerifiers is CeremonyVerifiers {
    function run() external {
        bytes memory joinSplit = ceremonyVerifier("JoinSplitGroth16Verifier");
        bytes memory batch = ceremonyVerifier("BatchSwapN4Groth16Verifier");
        bytes memory oracle = ceremonyVerifier("ZkDecoOracleGroth16Verifier");

        vm.startBroadcast(vm.envUint("DEPLOYER_PRIVATE_KEY"));
        console2.log("JOINSPLIT_GROTH16=", _create(joinSplit));
        console2.log("BATCH_GROTH16=", _create(batch));
        console2.log("ORACLE_VERIFIER=", _create(oracle));
        vm.stopBroadcast();
    }

    function _create(bytes memory code) private returns (address at) {
        assembly ("memory-safe") {
            at := create(0, add(code, 0x20), mload(code))
        }
        require(at != address(0), "a verifier did not deploy");
    }
}
