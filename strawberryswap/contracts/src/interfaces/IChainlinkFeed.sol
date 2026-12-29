// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IChainlinkFeed
/// @notice The part of Chainlink's AggregatorV3Interface that is read here: a price in dollars, with 8 decimals.
interface IChainlinkFeed {
    function decimals() external view returns (uint8);

    /// @return The pair, such as "DAI / USD".
    function description() external view returns (string memory);

    /// @return roundId         not used here
    /// @return answer          the price
    /// @return startedAt       not used here
    /// @return updatedAt       when it was written, in this chain's time
    /// @return answeredInRound not used here
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
