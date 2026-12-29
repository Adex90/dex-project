// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IZKOracle} from "../interfaces/IZKOracle.sol";
import {IZKDecoOracle} from "../interfaces/IZKDecoOracle.sol";
import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";

/// @title ZkPriceFeed
/// @notice The DarkPool's price feed (`IZKOracle`): the newest zk-DECO-attested price of ONE instrument from ONE data
///         provider. Anyone holding a valid attestation may push it (`submit`): the feed trusts the proof, never the
///         relayer. Proofs are checked by `ZkDecoOracle` (Groth16 proof of `circuits/zkdeco_oracle` + the signatures of
///         enough of the provider's registered notaries: 2 out of 3 on mainnet, its only one on the testnet).
///
/// WHAT `submit` ENFORCES (cheap checks first, the proof last)
///   1. Provider and instrument: `a.providerId == providerId` and `a.queryCommitment == queryCommitment`. A valid
///      proof for another provider or another instrument (XAUUSD pushed to an ETHUSD feed) is refused.
///   2. Order: `a.observedAt` is strictly newer than the stored observation. Replays and out-of-order pushes are
///      refused, and the stored time never goes back.
///   3. Time window: `a.observedAt <= block.timestamp`, because DarkPool rejects future-stamped prices and storing one
///      would stop rebalances and batches until the chain caught up; and `block.timestamp - a.observedAt <=
///      maxSubmissionDelay`, so a relayer cannot hold attestations back and pick the price it prefers from a long
///      window.
///   4. Bounds: `minPrice <= price <= maxPrice <= 1e24` (DarkPool's MAX_PRICE). A sanity range against unit and
///      parsing errors, not a substitute for the notaries' honesty.
///   5. Proof: `verifier.verifyAttestation(a, proof)`, a STATICCALL that cannot re-enter or change state.
///
/// UNITS. The circuit attests the decimal quote of one whole token0 in token1, scaled to 1e18 (ETHUSD 3456.789012 ->
///   3456.789012e18). DarkPool prices raw units, P = y·1e18/x, and only accepts 18-decimal tokens (`BadDecimals`), so
///   the attested value IS the pool's price; the feed stores it unchanged.
///
/// FRESHNESS. `latestVerifiedPrice` returns the OBSERVATION time, not the block in which it was pushed, so DarkPool's
///   60 s `MAX_ORACLE_AGE` measures how old the data really is. Before the first push it returns (0, 0), which every
///   consumer must treat as stale (DarkPool does: `StaleOracle`). Liveness is the relayers' job: the testnet relayer
///   pushes every ~15 s, and anyone may run another one.
///
/// THE QUOTE ASSET. The price is in token1, which is meant to be worth a dollar and could stop being worth one. The price
///   service stops then, and so does this contract, whatever the service and its notaries say: while Chainlink's price of
///   token1 on this chain is further from a dollar than `quoteBandBps`, older than `quoteMaxAge` or missing, there is no
///   price, (0, 0), as before the first push (`quoteOk`). That is looked up when the price is read and not when it is
///   pushed, so trading ends at once, and comes back by itself.
///   Chainlink can stop the pool that way and do nothing else: no price comes from it, and withdrawals and refunds read
///   none. If it retires that feed, trading ends for good. docs/FAIRLAUNCH_SPEC.md, 4.1.
///
/// ⚠ TRUST MODEL (honest statement). A price is as honest as (a) the data provider, (b) the provider's notaries
///   registered in `ZkDecoOracle`, until in-circuit TLS verification removes them, and (c) the circuit and its trusted
///   setup; and it is as fresh as (d) the chain's clock, which on Arbitrum the sequencer sets.
///   TESTNET IS A TRUSTED BOOTSTRAP: Rothbard Tecnologías Financieras operates both the price endpoint and the notary,
///   and the verifier uses single-party DEV keys, so testnet prices are only as trustworthy as the operator. Mainnet
///   requires independent providers, three notaries in different hands (or in-circuit TLS), a multi-party ceremony and an
///   external audit. See docs/ORACLE.md.
contract ZkPriceFeed is IZKOracle {
    /// @notice DarkPool's MAX_PRICE: the largest price the pool accepts.
    uint256 public constant MAX_POOL_PRICE = 1e24;
    /// @notice DarkPool's MAX_ORACLE_AGE: an observation older than this is of no use to the pool.
    uint64 public constant MAX_SUBMISSION_DELAY_CAP = 60;
    /// @notice Limits against a mistake in the settings of the quote asset's check: 10 %, and an age in the wrong unit.
    uint256 public constant MAX_QUOTE_BAND_BPS = 1_000;
    uint256 public constant MIN_QUOTE_AGE = 1 hours;
    uint256 public constant MAX_QUOTE_AGE = 7 days;
    /// @dev A dollar, as Chainlink writes it, and a basis point of it.
    int256 private constant USD = 1e8;
    int256 private constant USD_BPS = 1e4;

    struct Config {
        IZKDecoOracle verifier; // ZkDecoOracle
        bytes32 providerId; // the one data provider accepted
        bytes32 queryCommitment; // the one instrument accepted (its hidden query)
        uint64 maxSubmissionDelay; // seconds from observation to push, 1..60
        uint256 minPrice; // 1e18-scaled, > 0
        uint256 maxPrice; // 1e18-scaled, <= MAX_POOL_PRICE
        IChainlinkFeed quoteFeed; // token1 in dollars, on this chain; 0 (with the two below) for a test token, which has none
        uint256 quoteBandBps; // how far from a dollar token1 may be, 1..MAX_QUOTE_BAND_BPS
        uint256 quoteMaxAge; // how old that price may be, in seconds: longer than Chainlink takes to write the next one
    }

    IZKDecoOracle public immutable verifier;
    bytes32 public immutable providerId;
    bytes32 public immutable queryCommitment;
    uint64 public immutable maxSubmissionDelay;
    uint256 public immutable minPrice;
    uint256 public immutable maxPrice;
    IChainlinkFeed public immutable quoteFeed;
    uint256 public immutable quoteBandBps;
    uint256 public immutable quoteMaxAge;

    /// @dev One slot (192 + 64 bits): DarkPool's hot paths read the feed with a single SLOAD.
    uint192 private _price;
    uint64 private _observedAt;

    event PriceUpdated(uint256 price, uint64 observedAt, address indexed relayer);

    error BadConfig();
    error QuoteNotADollar();
    error WrongProvider(bytes32 providerId);
    error WrongInstrument(bytes32 queryCommitment);
    error NotNewer(uint64 observedAt, uint64 latest);
    error FromTheFuture(uint64 observedAt, uint256 blockTime);
    error TooOld(uint64 observedAt, uint256 blockTime);
    error PriceOutOfBounds(uint256 price);
    error InvalidAttestation();

    constructor(Config memory c) {
        if (
            address(c.verifier) == address(0) || c.providerId == bytes32(0) || c.queryCommitment == bytes32(0)
                || c.maxSubmissionDelay == 0 || c.maxSubmissionDelay > MAX_SUBMISSION_DELAY_CAP || c.minPrice == 0
                || c.minPrice > c.maxPrice || c.maxPrice > MAX_POOL_PRICE
        ) {
            revert BadConfig();
        }
        if (address(c.quoteFeed) == address(0)) {
            if (c.quoteBandBps != 0 || c.quoteMaxAge != 0) revert BadConfig();
        } else if (
            c.quoteBandBps == 0 || c.quoteBandBps > MAX_QUOTE_BAND_BPS || c.quoteMaxAge < MIN_QUOTE_AGE
                || c.quoteMaxAge > MAX_QUOTE_AGE || c.quoteFeed.decimals() != 8
        ) {
            revert BadConfig();
        }
        verifier = c.verifier;
        providerId = c.providerId;
        queryCommitment = c.queryCommitment;
        maxSubmissionDelay = c.maxSubmissionDelay;
        minPrice = c.minPrice;
        maxPrice = c.maxPrice;
        quoteFeed = c.quoteFeed;
        quoteBandBps = c.quoteBandBps;
        quoteMaxAge = c.quoteMaxAge;
        // The wrong feed would be found out by the first trade, and nothing here can be changed by then.
        if (!quoteOk()) revert QuoteNotADollar();
    }

    /// @notice Pushes an attested price. Permissionless: the relayer pays the gas and is trusted for nothing.
    /// @param a     the attestation's public statement (provider, instrument commitment, price, observation time)
    /// @param proof the `ZkDecoOracle` wire format: Groth16 proof ‖ bodyCommitment ‖ the notaries' signatures
    function submit(IZKDecoOracle.Attestation calldata a, bytes calldata proof) external {
        if (a.providerId != providerId) revert WrongProvider(a.providerId);
        if (a.queryCommitment != queryCommitment) revert WrongInstrument(a.queryCommitment);
        uint64 latest = _observedAt;
        if (a.observedAt <= latest) revert NotNewer(a.observedAt, latest);
        // Freshness is a comparison with the chain's clock by definition. On Arbitrum the sequencer sets it (the
        // protocol keeps it within hours of L1 time), so these windows, like DarkPool's own 60 s rule, assume an honest
        // sequencer clock: docs/ORACLE.md, trust model.
        // forge-lint: disable-next-line(block-timestamp)
        if (a.observedAt > block.timestamp) revert FromTheFuture(a.observedAt, block.timestamp);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp - a.observedAt > maxSubmissionDelay) revert TooOld(a.observedAt, block.timestamp);
        if (a.price < minPrice || a.price > maxPrice) revert PriceOutOfBounds(a.price);
        if (!verifier.verifyAttestation(a, proof)) revert InvalidAttestation();

        _price = uint192(a.price); // <= MAX_POOL_PRICE < 2^192
        _observedAt = a.observedAt;
        emit PriceUpdated(a.price, a.observedAt, msg.sender);
    }

    /// @inheritdoc IZKOracle
    /// @dev `updatedAt` is the attested observation time; (0, 0) until the first push, and while `quoteOk` is false. It
    ///      never reverts, whatever Chainlink's feed does.
    function latestVerifiedPrice() external view returns (uint256 price1e18, uint64 updatedAt) {
        if (quoteOk()) return (_price, _observedAt);
    }

    /// @notice The newest price that was pushed, whether or not anybody can use it: for relayers, who push what is newer
    ///         than this, and for showing it. NOT a price to trade at.
    function lastObservation() external view returns (uint256 price1e18, uint64 observedAt) {
        return (_price, _observedAt);
    }

    /// @notice Whether token1 is worth a dollar, by Chainlink's feed. Without a feed (a test token) it always is.
    function quoteOk() public view returns (bool) {
        IChainlinkFeed chainlink = quoteFeed;
        if (address(chainlink) == address(0)) return true;
        // Whatever that contract does, this goes on: it reads five words, however long the answer, and if all the gas that
        // is given to it burns, 1/64 is left. (A typed call would revert by itself if the answer were cut short.)
        bytes memory data = abi.encodeCall(IChainlinkFeed.latestRoundData, ());
        uint256[5] memory round; // roundId, answer, startedAt, updatedAt, answeredInRound
        bool ok;
        assembly ("memory-safe") {
            ok := staticcall(gas(), chainlink, add(data, 0x20), mload(data), round, 0xa0)
            ok := and(ok, gt(returndatasize(), 0x9f))
        }
        (int256 usd, uint256 at) = (int256(round[1]), round[3]);
        // forge-lint: disable-next-line(block-timestamp)
        if (!ok || at > block.timestamp || block.timestamp - at > quoteMaxAge) return false;
        int256 band = int256(quoteBandBps) * USD_BPS;
        return usd >= USD - band && usd <= USD + band;
    }
}
