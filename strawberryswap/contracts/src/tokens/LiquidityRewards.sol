// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {IDarkPoolLiquidity} from "../interfaces/IDarkPoolLiquidity.sol";
import {ReentrancyGuard} from "../utils/ReentrancyGuard.sol";
import {SafeTransfer} from "../utils/SafeTransfer.sol";
import {Math} from "../utils/Math.sol";

/// @title LiquidityRewards: BERRY for whoever provides the pool's liquidity
/// @notice Holds a part of BERRY from its first block and pays it, over 365 days, to those who provide liquidity through it,
///         by amount and by time. It is one entry of BERRY's claim list, like any other account (FairLaunch).
///
///   * `deposit` adds liquidity to the pool and writes the shares down as the caller's. The pool's shares cannot be
///     transferred, so it is this contract that holds them. It is the only way in: liquidity that somebody puts in the pool
///     in this contract's name (`DarkPool.addLiquidity`, with this address as `to`) is nobody's, and stays there for good.
///   * `withdraw` takes it out again, whenever its owner wants. The pool pays the tokens straight to them, and owes them one
///     that it cannot send (`DarkPool.collect`).
///   * `claim` pays an account the BERRY it has earned, to that account only, whoever asks for it.
///
/// WHAT A SHARE EARNS. While there are fewer than `full` shares here, each one earns `total / 365 days / full` a second,
///   whoever else comes: a small deposit cannot take a large reward for being alone. Beyond `full`, all of them split
///   `total / 365 days` in proportion. What nobody earns that way is burned after the end, like what nobody claims from
///   FairLaunch. Liquidity that goes to the pool directly earns nothing here.
///
/// WHAT NOBODY CAN DO. There is no owner, no pause and no upgrade; the amount, the time and the formula are fixed when it is
///   deployed. Withdrawing does not touch BERRY, so nothing about the reward can hold anybody's liquidity back.
///
/// NOT AUDITED.
contract LiquidityRewards is ReentrancyGuard {
    using SafeTransfer for IERC20Min;

    uint256 public constant DURATION = 365 days;
    /// @notice Where what nobody earned goes: the address that FairLaunch burns to.
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    uint256 private constant SCALE = 1e36;

    IDarkPoolLiquidity public immutable pool;
    IERC20Min public immutable token0;
    IERC20Min public immutable token1;
    IERC20Min public immutable berry;
    /// @notice What `full` shares earn in the whole period.
    uint256 public immutable total;
    /// @notice Shares from which all of it is paid out.
    uint256 public immutable full;
    uint256 public immutable end;

    /// @notice The pool's shares that each account has here, and their sum.
    mapping(address => uint256) public shares;
    uint256 public totalShares;

    uint256 private _updatedAt;
    uint256 private _perShare; // BERRY·SCALE that a share has earned since the start
    uint256 private _owed; // BERRY·SCALE that all shares have earned and nobody has claimed yet
    mapping(address => uint256) private _perShareAt; // `_perShare` when the account's reward was last worked out
    mapping(address => uint256) private _earned; // what it was then, not claimed yet

    event Deposited(address indexed account, uint256 shares, uint256 amount0, uint256 amount1);
    event Withdrawn(address indexed account, address indexed to, uint256 shares, uint256 amount0, uint256 amount1);
    event Claimed(address indexed account, uint256 amount);
    event Burned(uint256 amount);

    error ZeroAmount();
    error NotFunded();
    error Ended();
    error NotEnded();
    error BelowMinimum();
    error NothingToBurn();

    /// @dev Its address is known before BERRY exists (PoolLauncher), so its entry of the list is claimed first and the
    ///      contract is deployed on top of it: there is no moment in which it is there without its BERRY. Anyone can deploy
    ///      it at that address, which is why it checks for all of it: a stranger with one wei could otherwise do it before
    ///      the rest arrived, and leave it paying out that wei.
    /// @param full_ in shares of the pool: √(token0 · token1) at the first deposit's proportion
    constructor(IDarkPoolLiquidity pool_, uint256 full_, uint256 total_) {
        if (full_ == 0 || total_ == 0) revert ZeroAmount();
        pool = pool_;
        full = full_;
        total = total_;
        (token0, token1, berry) = (pool_.token0(), pool_.token1(), pool_.token2());
        if (berry.balanceOf(address(this)) < total_) revert NotFunded();
        end = block.timestamp + DURATION;
        _updatedAt = block.timestamp;
        // This contract never keeps either token, and calls nothing else on the pool that takes them.
        token0.safeApprove(address(pool_), type(uint256).max);
        token1.safeApprove(address(pool_), type(uint256).max);
    }

    // ================================================================== liquidity
    /// @notice Provides the largest amounts within `max0` and `max1` that are in the pool's proportion. (The pool keeps
    ///         whatever is above it from those who deposit directly.)
    /// @param minShares fewer than this and nothing happens: the proportion changes with every batch and rebalance
    function deposit(uint256 max0, uint256 max1, uint256 minShares) external nonReentrant returns (uint256 minted) {
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= end) revert Ended();
        _settle(msg.sender);
        (uint256 r0, uint256 r1) = (pool.reserve0(), pool.reserve1());
        (uint256 amount0, uint256 amount1) =
            max0 * r1 <= max1 * r0 ? (max0, _ceilDiv(max0 * r1, r0)) : (_ceilDiv(max1 * r0, r1), max1);
        token0.safeTransferFrom(msg.sender, address(this), amount0);
        token1.safeTransferFrom(msg.sender, address(this), amount1);
        minted = pool.addLiquidity(amount0, amount1, address(this));
        if (minted < minShares) revert BelowMinimum();
        shares[msg.sender] += minted;
        totalShares += minted;
        emit Deposited(msg.sender, minted, amount0, amount1);
    }

    /// @notice Takes liquidity out, before or after the end. What it has earned stays claimable.
    /// @param min0 the least token0 to be sent to `to`, and `min1` token1, or nothing happens. With 0 for a token that has
    ///        failed, the other one gets out
    function withdraw(uint256 amount, uint256 min0, uint256 min1, address to)
        external
        nonReentrant
        returns (uint256 amount0, uint256 amount1)
    {
        _settle(msg.sender);
        shares[msg.sender] -= amount; // reverts if there are not as many
        totalShares -= amount;
        (amount0, amount1) = pool.removeLiquidity(amount, min0, min1, to);
        emit Withdrawn(msg.sender, to, amount, amount0, amount1);
    }

    // ================================================================== BERRY
    /// @notice Pays `account` what it has earned. Anyone may ask; the BERRY can only go to the account itself.
    function claim(address account) external nonReentrant returns (uint256 amount) {
        _settle(account);
        amount = _earned[account];
        _earned[account] = 0;
        _owed -= amount * SCALE;
        emit Claimed(account, amount);
        berry.safeTransfer(account, amount);
    }

    /// @notice After the end, burns what nobody earned. What is owed stays here for as long as it takes to be claimed.
    function burnUnearned() external nonReentrant returns (uint256 amount) {
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < end) revert NotEnded();
        _update();
        // Everybody is owed a whole number of wei, so all together no more than this.
        amount = berry.balanceOf(address(this)) - _owed / SCALE;
        if (amount == 0) revert NothingToBurn();
        emit Burned(amount);
        berry.safeTransfer(BURN_ADDRESS, amount);
    }

    /// @notice What `account` could claim now.
    function earned(address account) external view returns (uint256) {
        (, uint256 step) = _sinceUpdate();
        return _earned[account] + shares[account] * (_perShare + step - _perShareAt[account]) / SCALE;
    }

    // ================================================================== internals
    /// @dev What each share has earned since the last update, up to the end. Rounded down, so that all shares together never
    ///      earn more than `total` has for that time.
    function _sinceUpdate() private view returns (uint256 until, uint256 step) {
        until = Math.min(block.timestamp, end);
        uint256 among = totalShares > full ? totalShares : full;
        step = total * (until - _updatedAt) * SCALE / (DURATION * among);
    }

    function _update() private {
        (uint256 until, uint256 step) = _sinceUpdate();
        _updatedAt = until;
        _perShare += step;
        _owed += step * totalShares; // exact: the accounts' shares add up to totalShares
    }

    function _settle(address account) private {
        _update();
        _earned[account] += shares[account] * (_perShare - _perShareAt[account]) / SCALE;
        _perShareAt[account] = _perShare;
    }

    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return (a + b - 1) / b;
    }
}
