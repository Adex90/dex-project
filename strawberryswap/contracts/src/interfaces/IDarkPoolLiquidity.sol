// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "./IERC20Min.sol";

/// @notice What `PoolLauncher` and `LiquidityRewards` use of the DarkPool.
interface IDarkPoolLiquidity {
    function token0() external view returns (IERC20Min);
    function token1() external view returns (IERC20Min);
    function token2() external view returns (IERC20Min);
    function reserve0() external view returns (uint128);
    function reserve1() external view returns (uint128);
    function addLiquidity(uint256 amount0, uint256 amount1, address to) external returns (uint256 minted);
    function removeLiquidity(uint256 shareAmount, address to) external returns (uint256 amount0, uint256 amount1);
}
