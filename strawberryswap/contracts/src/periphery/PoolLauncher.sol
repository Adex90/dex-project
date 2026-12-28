// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {IDarkPoolLiquidity} from "../interfaces/IDarkPoolLiquidity.sol";
import {SafeTransfer} from "../utils/SafeTransfer.sol";

/// @title PoolLauncher
/// @notice Creates the DarkPool and makes its first deposit, in one transaction. It is used once and then does nothing.
///
/// WHY IN ONE TRANSACTION. The pool's virtual reserves scale with its shares, and the first deposit sets the scale for good
///   (`DarkPool.refShares`). Where virtual reserves of a million dollars were meant for a million of real ones, somebody who
///   comes first with a dollar leaves them a million times the real ones, for whatever comes later: a small move of the
///   price then empties the pool. With less than that, its product overflows and it never trades again. Here nobody can
///   come first.
///
/// WHY AT A FIXED ADDRESS. The pool is the first contract that this one creates, so its address depends on this contract's
///   alone, and not on BERRY's, which the pool takes in its constructor. That lets BERRY's claim list pay a contract that
///   needs to know the pool (`LiquidityRewards`), although BERRY's own address comes out of that list.
///
/// WHO. Only `deployer`, which is part of this contract's address. It has the power that whoever deploys always has, to put
///   the wrong thing here, and no other: afterwards everybody can see what is at that address.
contract PoolLauncher {
    using SafeTransfer for IERC20Min;

    address public immutable deployer;
    /// @notice The pool, once it is there.
    address public pool;

    event Launched(address indexed pool, uint256 amount0, uint256 amount1, uint256 shares);

    error NotDeployer();
    error AlreadyLaunched();

    constructor(address deployer_) {
        deployer = deployer_;
    }

    /// @param code DarkPool's creation code and its constructor's arguments
    /// @param amount0 the first deposit, taken from the deployer, who has to have approved it. The scale of the virtual
    ///        reserves comes from here: with amounts equal to the constructor's, they will always equal the real ones.
    /// @param to who owns the shares of that deposit
    function launch(bytes calldata code, uint256 amount0, uint256 amount1, address to) external returns (address created) {
        if (msg.sender != deployer) revert NotDeployer();
        if (pool != address(0)) revert AlreadyLaunched();
        bytes memory initCode = code;
        assembly ("memory-safe") {
            created := create(0, add(initCode, 0x20), mload(initCode))
            if iszero(created) {
                // The constructor's own reason. Reverting takes the nonce back too, so the next try has the same address.
                let size := returndatasize()
                let at := mload(0x40)
                returndatacopy(at, 0, size)
                revert(at, size)
            }
        }
        pool = created;
        _give(IDarkPoolLiquidity(created).token0(), created, amount0);
        _give(IDarkPoolLiquidity(created).token1(), created, amount1);
        emit Launched(created, amount0, amount1, IDarkPoolLiquidity(created).addLiquidity(amount0, amount1, to));
    }

    function _give(IERC20Min token, address created, uint256 amount) private {
        token.safeTransferFrom(msg.sender, address(this), amount);
        token.safeApprove(created, amount);
    }
}
