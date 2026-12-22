// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../src/tokens/FairLaunch.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

/// @notice The committed claim list (fairlaunch/testnet.json, built by frontend/scripts/fairlaunch.ts from
///         fairlaunch/allocations.testnet.json) against the contracts: the tree rebuilt here, in Solidity, has the list's
///         root; a Berrycoin deployed with that root pays every allocation exactly its amount with the list's proofs; and
///         after the window exactly the unallocated remainder is burned. The TypeScript tree and the contract cannot
///         drift apart without this test failing; CI also rebuilds the list from the allocations (npm run fairlaunch --
///         --check).
contract FairLaunchListTest is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    string constant LIST = "fairlaunch/testnet.json";

    string json;
    uint256 count;
    address[] accounts;
    uint256[] amounts;

    function setUp() public {
        json = vm.readFile(LIST);
        assertEq(vm.parseJsonString(json, ".format"), "strawberryswap.fairlaunch.v1");
        count = vm.parseJsonUint(json, ".count");
        assertGt(count, 0);
        for (uint256 i; i < count; ++i) {
            string memory c = string.concat(".claims[", vm.toString(i), "]");
            assertEq(vm.parseJsonUint(json, string.concat(c, ".index")), i, "claims in index order");
            accounts.push(vm.parseJsonAddress(json, string.concat(c, ".account")));
            amounts.push(vm.parseJsonUint(json, string.concat(c, ".amount")));
        }
    }

    function _proof(uint256 i) internal view returns (bytes32[] memory) {
        return vm.parseJsonBytes32Array(json, string.concat(".claims[", vm.toString(i), "].proof"));
    }

    function test_theListsRootIsTheTreeOfItsAllocations() public view {
        bytes32[] memory leaves = MerkleBuilder.leaves(accounts, amounts);
        bytes32 root = vm.parseJsonBytes32(json, ".root");
        assertEq(MerkleBuilder.root(leaves), root, "Solidity and TypeScript build the same tree");
        for (uint256 i; i < count; ++i) {
            bytes32[] memory p = _proof(i);
            assertEq(keccak256(abi.encode(p)), keccak256(abi.encode(MerkleBuilder.proof(leaves, i))), "the same proofs");
        }
        uint256 total;
        for (uint256 i; i < count; ++i) {
            assertTrue(accounts[i] != address(0) && accounts[i] != DEAD && amounts[i] > 0);
            if (i > 0) assertLt(uint160(accounts[i - 1]), uint160(accounts[i]), "sorted by address, no duplicates");
            total += amounts[i];
        }
        assertEq(total, vm.parseJsonUint(json, ".total"));
        assertLe(total, 21_000_000e18);
    }

    function test_everyAllocationIsPaidWithItsProofAndTheRestIsBurned() public {
        Berrycoin berry = new Berrycoin(vm.parseJsonBytes32(json, ".root"));
        FairLaunch launch = berry.fairLaunch();
        uint256 total;
        for (uint256 i; i < count; ++i) {
            bytes32[] memory p = _proof(i);
            vm.expectRevert(FairLaunch.InvalidProof.selector);
            launch.claim(i, accounts[i], amounts[i] + 1, p);
            vm.prank(address(0xBEEF)); // submitted by anyone
            launch.claim(i, accounts[i], amounts[i], p);
            assertEq(berry.balanceOf(accounts[i]), amounts[i]);
            total += amounts[i];
        }
        assertEq(berry.balanceOf(address(launch)), berry.MAX_SUPPLY() - total);
        vm.warp(launch.claimDeadline());
        launch.burnUnclaimed();
        assertEq(berry.balanceOf(DEAD), berry.MAX_SUPPLY() - total, "the unallocated remainder is burned");
        assertEq(berry.balanceOf(address(launch)), 0);
    }
}
