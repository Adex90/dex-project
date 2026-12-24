// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../interfaces/IERC20Min.sol";

/// @dev Handles tokens that return no value / return false. Reverts on failure, except the two `try` functions.
library SafeTransfer {
    error TransferFailed();

    function safeTransfer(IERC20Min t, address to, uint256 amt) internal {
        (bool ok, bytes memory r) = address(t).call(abi.encodeCall(IERC20Min.transfer, (to, amt)));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function safeTransferFrom(IERC20Min t, address from, address to, uint256 amt) internal {
        (bool ok, bytes memory r) = address(t).call(abi.encodeCall(IERC20Min.transferFrom, (from, to, amt)));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    // Whatever the token does in these two, the caller goes on. They read one word of the answer, however long it is, and a
    // token that burns all the gas it gets leaves the caller 1/64 of it.

    /// @return ok false if nothing was sent
    function trySafeTransfer(IERC20Min t, address to, uint256 amt) internal returns (bool ok) {
        bytes memory data = abi.encodeCall(IERC20Min.transfer, (to, amt));
        uint256 size;
        uint256 answer;
        assembly ("memory-safe") {
            ok := call(gas(), t, 0, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            answer := mload(0)
        }
        ok = ok && (size == 0 || (size >= 0x20 && answer == 1));
    }

    /// @return ok false if the token does not say, or is not there
    function tryBalanceOf(IERC20Min t, address who) internal view returns (bool ok, uint256 held) {
        bytes memory data = abi.encodeCall(IERC20Min.balanceOf, (who));
        uint256 size;
        assembly ("memory-safe") {
            ok := staticcall(gas(), t, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            held := mload(0)
        }
        ok = ok && size >= 0x20;
    }

    /// @dev Sets an allowance; callers use it as approve(x) ... approve(0) around a single call.
    function safeApprove(IERC20Min t, address spender, uint256 amt) internal {
        (bool ok, bytes memory r) = address(t).call(abi.encodeCall(IERC20Min.approve, (spender, amt)));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }
}
