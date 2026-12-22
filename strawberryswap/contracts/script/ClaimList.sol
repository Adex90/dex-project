// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";

/// @title ClaimList
/// @notice Reads BERRY's claim lists for the deployment scripts: fairlaunch/<network>.json, which `npm run fairlaunch`
///         (frontend/scripts/fairlaunch.ts) writes from fairlaunch/allocations.<network>.json. Berrycoin is deployed
///         with the list's Merkle root.
abstract contract ClaimList is Script {
    string internal constant CLAIM_LIST_FORMAT = "strawberryswap.fairlaunch.v1";
    /// @dev Its allocations are anvil's dev accounts, whose keys are public: for testnets only.
    string internal constant TESTNET_CLAIM_LIST = "fairlaunch/testnet.json";

    function claimListRoot(string memory path) internal view returns (bytes32) {
        string memory list = vm.readFile(path);
        require(
            keccak256(bytes(vm.parseJsonString(list, ".format"))) == keccak256(bytes(CLAIM_LIST_FORMAT)),
            "FAIRLAUNCH_LIST is not a fair-launch claim list"
        );
        return vm.parseJsonBytes32(list, ".root");
    }
}
