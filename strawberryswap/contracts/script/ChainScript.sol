// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";

/// @title ChainScript
/// @notice What the deployment scripts share: addresses that depend only on what is deployed, what the batch circuit's
///         verifier takes, and the chain's own block number.
abstract contract ChainScript is Script {
    /// @dev The deterministic deployment proxy (github.com/Arachnid/deterministic-deployment-proxy), at this address on
    ///      Arbitrum Sepolia, on anvil and on most chains.
    address internal constant CREATE2_PROXY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint256 internal constant ANVIL = 31_337;

    /// @notice Deploys `initCode` (creation code and constructor arguments) with CREATE2. The same salt and code give the
    ///         same address, whoever sends them and whatever was sent before; what is already there is left alone, so
    ///         a deployment that stopped half way is finished by running it again.
    function create2(bytes32 salt, string memory name, bytes memory initCode) internal returns (address at) {
        at = create2Address(salt, initCode);
        if (at.code.length != 0) return at;
        require(CREATE2_PROXY.code.length != 0, "this chain has no CREATE2 proxy at 0x4e59b44847b379578588920cA78FbF26c0B4956C");
        (bool ok,) = CREATE2_PROXY.call(bytes.concat(salt, initCode));
        require(ok && at.code.length != 0, string.concat(name, " did not deploy"));
    }

    function create2Address(bytes32 salt, bytes memory initCode) internal pure returns (address) {
        return vm.computeCreate2Address(salt, keccak256(initCode), CREATE2_PROXY);
    }

    /// @notice The public inputs of the batch circuit with room for `slots` orders: what DarkPool gives its verifier.
    function batchInputs(uint256 slots) internal pure returns (uint256) {
        return 13 + 3 * slots;
    }

    /// @notice Whether a snarkjs verifier answers for `n` public inputs. One of another circuit, or of an earlier version of it,
    ///         has no such function, and a pool on it could never settle a batch.
    function takesInputs(address verifier, uint256 n) internal view returns (bool) {
        bytes4 selector = bytes4(keccak256(bytes(string.concat("verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[", vm.toString(n), "])"))));
        (bool ok, bytes memory answer) = verifier.staticcall(bytes.concat(selector, new bytes(32 * (8 + n))));
        return ok && answer.length == 32;
    }

    /// @notice The chain's own height, which is what eth_getLogs takes and what a manifest's deployBlock must be. On
    ///         Arbitrum `block.number` is Ethereum's: hundreds of millions of blocks earlier.
    function chainBlockNumber() internal returns (uint256 height) {
        if (block.chainid == ANVIL) return block.number;
        bytes memory quantity = vm.rpc("eth_blockNumber", "[]");
        require(quantity.length != 0 && quantity.length <= 8, "eth_blockNumber");
        for (uint256 i; i < quantity.length; ++i) height = height << 8 | uint8(quantity[i]);
    }
}
