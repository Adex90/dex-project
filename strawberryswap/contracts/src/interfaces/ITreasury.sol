// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ITreasury
/// @notice Sink of the protocol's revenue: 10 % of what a rebalance harvests and 20 % of the fee on a batch's net flow.
///         It pays relayers their gas back and keeps the protocol reserve. The pool moves the tokens itself, so the two
///         `record` hooks are informational; `reimburseRelayer` pays, and the pool never lets its failure void a batch.
interface ITreasury {
    function recordExtraction(address token, uint256 amount, address searcher) external;

    /// @notice The Treasury's share of a batch's fee, already transferred here.
    function recordFee(address token, uint256 amount) external;

    /// @notice Pays `relayer` for the transaction that is settling a batch.
    /// @param gasUsed what the pool measured from its first instruction
    /// @param calldataBytes size of the call to the pool
    /// @param ethPrice ETH in the pool's token1, 1e18 (its fresh oracle price)
    /// @return paid amount of token1 sent, 0 when nothing is due or available
    function reimburseRelayer(address relayer, uint256 gasUsed, uint256 calldataBytes, uint256 ethPrice)
        external
        returns (uint256 paid);
}
