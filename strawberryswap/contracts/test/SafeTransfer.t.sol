// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SafeTransfer} from "../src/utils/SafeTransfer.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";

/// @dev Answers every call with these bytes, or reverts with them.
contract Answers {
    bytes answer;
    bool fails;

    constructor(bytes memory a, bool f) {
        (answer, fails) = (a, f);
    }

    fallback() external {
        bytes memory a = answer;
        if (fails) assembly { revert(add(a, 32), mload(a)) }
        assembly { return(add(a, 32), mload(a)) }
    }
}

/// @notice What the two functions that never revert take for a yes.
contract SafeTransferTest is Test {
    function _asked(bytes memory answer, bool fails) internal returns (bool sent, bool known, uint256 held) {
        IERC20Min t = IERC20Min(address(new Answers(answer, fails)));
        sent = SafeTransfer.trySafeTransfer(t, address(1), 5);
        (known, held) = SafeTransfer.tryBalanceOf(t, address(1));
    }

    function _check(bytes memory answer, bool fails, bool wantSent, bool wantKnown, string memory what) internal {
        (bool sent, bool known,) = _asked(answer, fails);
        assertEq(sent, wantSent, string.concat("sent: ", what));
        assertEq(known, wantKnown, string.concat("balance: ", what));
    }

    function test_whatCountsAsAnAnswer() public {
        _check(abi.encode(true), false, true, true, "true");
        _check("", false, true, false, "nothing, as some old tokens answer a transfer");
        _check(abi.encode(true, 7), false, true, true, "true and more");
        _check(abi.encode(false), false, false, true, "false");
        _check(abi.encode(2), false, false, true, "2");
        _check(new bytes(31), false, false, false, "less than a word");
        _check(hex"01", false, false, false, "a byte");
        _check(abi.encode(true), true, false, false, "true, and it reverts");
        // a byte over what was in that memory before: the end of an old `true`
        IERC20Min t = IERC20Min(address(new Answers(hex"00", false)));
        assembly ("memory-safe") { mstore(0, 1) }
        assertFalse(SafeTransfer.trySafeTransfer(t, address(1), 5), "sent: a zero byte");
        (,, uint256 held) = _asked(abi.encode(123e18), false);
        assertEq(held, 123e18);
        assertEq(address(0xE0A).code.length, 0);
        (bool known,) = SafeTransfer.tryBalanceOf(IERC20Min(address(0xE0A)), address(1));
        assertFalse(known, "there is no token");
    }
}
