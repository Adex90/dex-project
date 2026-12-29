// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ITreasury} from "../interfaces/ITreasury.sol";
import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {ReentrancyGuard} from "../utils/ReentrancyGuard.sol";
import {SafeTransfer} from "../utils/SafeTransfer.sol";
import {Math} from "../utils/Math.sol";

/// @title Treasury v2
/// @notice Where the protocol's revenue lands, and what pays relayers their gas.
///         * Income: 10 % of what each `flashRebalance` harvests and 20 % of the fee on each batch's net flow. The pool
///           moves the tokens here and then records them. Only pools the admin registered may record.
///         * Relayers: after a batch with swaps the pool asks for the transaction's gas to be paid back in its token1.
///           What is due is the execution gas at the block's base fee plus, on Arbitrum, the L1 data fee, at the pool's
///           fresh oracle price. It is never more than was spent, nor than `maxPerBatch`, what is left of `maxPerDay`, or
///           the balance.
///         * Only the admin may withdraw: on the testnet the deployer, before mainnet an MPC/TSS vault.
///         Nothing else: no upgrade, no admin change, no arbitrary call.
contract Treasury is ITreasury, ReentrancyGuard {
    using SafeTransfer for IERC20Min;

    /// @dev Arbitrum's ArbGasInfo precompile. Elsewhere there is nothing at this address and the L1 part is 0.
    address internal constant ARB_GAS_INFO = 0x000000000000000000000000000000000000006C;
    uint256 internal constant WAD = 1e18;
    /// @notice Ceiling on the execution gas paid back for one batch.
    uint256 public constant MAX_GAS = 4_000_000;
    /// @dev Every transaction's base cost, and the cheapest a byte of calldata can be: counting more would let a relayer
    ///      earn by padding.
    uint256 internal constant TX_GAS = 21_000;
    uint256 internal constant CALLDATA_GAS = 4;
    /// @dev Below what is still to be spent after the last measurement (the bookkeeping and the transfer, about 21,000)
    ///      less what the reentrancy locks of the pool and this contract get refunded at the end (about 5,600).
    uint256 internal constant PAYMENT_GAS = 12_000;

    address public immutable admin;
    /// @notice Limits of the gas paid back, in the pool's token1, all pools together.
    uint256 public immutable maxPerBatch;
    uint256 public immutable maxPerDay;

    mapping(address => bool) public isPool;
    /// @notice The token a pool's relayers are paid in: its token1. Zero for a pool whose oracle does not price ETH.
    mapping(address => IERC20Min) public gasToken;
    /// @notice Revenue recorded per token, all pools together.
    mapping(address => uint256) public recorded;
    /// @notice Gas paid back on `day` (days since 1970), and since the beginning.
    uint64 public day;
    uint192 public paidToday;
    uint256 public reimbursed;

    event PoolRegistered(address indexed pool, address indexed gasToken);
    event Extraction(address indexed pool, address indexed token, uint256 amount, address indexed searcher);
    event FeeShare(address indexed pool, address indexed token, uint256 amount);
    event Reimbursed(address indexed pool, address indexed relayer, uint256 amount, uint256 weiSpent);
    event Withdrawal(address indexed token, address indexed to, uint256 amount);

    error NotAdmin();
    error NotPool();
    error ZeroAddress();
    error BadLimits();

    constructor(address admin_, uint256 maxPerBatch_, uint256 maxPerDay_) {
        if (admin_ == address(0)) revert ZeroAddress();
        if (maxPerBatch_ > maxPerDay_ || maxPerDay_ > type(uint192).max) revert BadLimits();
        admin = admin_;
        maxPerBatch = maxPerBatch_;
        maxPerDay = maxPerDay_;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier onlyPool() {
        if (!isPool[msg.sender]) revert NotPool();
        _;
    }

    /// @param gasToken_ the pool's token1 if its oracle prices ETH (token0 is WETH), zero to never pay its relayers
    function registerPool(address pool, IERC20Min gasToken_) external onlyAdmin {
        if (pool == address(0)) revert ZeroAddress();
        isPool[pool] = true;
        gasToken[pool] = gasToken_;
        emit PoolRegistered(pool, address(gasToken_));
    }

    /// @inheritdoc ITreasury
    /// @dev The pool has already moved `amount` here (it measures by pulling, not by this call); this only records it.
    function recordExtraction(address token, uint256 amount, address searcher) external onlyPool {
        recorded[token] += amount;
        emit Extraction(msg.sender, token, amount, searcher);
    }

    /// @inheritdoc ITreasury
    function recordFee(address token, uint256 amount) external onlyPool {
        recorded[token] += amount;
        emit FeeShare(msg.sender, token, amount);
    }

    /// @inheritdoc ITreasury
    /// @dev Only a plain account that called the pool itself is paid. Then one transaction is one batch: a contract could
    ///      settle several in one transaction and be paid the L1 fee of the whole for each.
    function reimburseRelayer(address relayer, uint256 gasUsed, uint256 calldataBytes, uint256 ethPrice)
        external
        onlyPool
        nonReentrant
        returns (uint256 paid)
    {
        uint256 start = gasleft();
        IERC20Min token = gasToken[msg.sender];
        // solhint-disable-next-line avoid-tx-origin
        if (address(token) == address(0) || relayer != tx.origin || relayer.code.length != 0) return 0;

        uint256 today = block.timestamp / 1 days;
        uint256 spent = day == today ? paidToday : 0;
        uint256 available = Math.min(maxPerBatch, Math.min(maxPerDay - spent, token.balanceOf(address(this))));
        if (available == 0) return 0;

        uint256 l1 = _l1Fee();
        uint256 gas_ = gasUsed + TX_GAS + CALLDATA_GAS * calldataBytes + PAYMENT_GAS + (start - gasleft());
        uint256 weiSpent = Math.min(gas_, MAX_GAS) * block.basefee + l1;
        paid = Math.min(weiSpent * ethPrice / WAD, available);
        if (paid == 0) return 0;

        day = uint64(today);
        paidToday = uint192(spent + paid);
        reimbursed += paid;
        token.safeTransfer(relayer, paid);
        emit Reimbursed(msg.sender, relayer, paid, weiSpent);
    }

    /// @dev What this transaction pays for its data on L1, in wei; 0 on a chain without the precompile.
    function _l1Fee() private view returns (uint256) {
        (bool ok, bytes memory ret) = ARB_GAS_INFO.staticcall(abi.encodeWithSignature("getCurrentTxL1GasFees()"));
        // Bounded so that a wrong answer cannot overflow the product above: no transaction costs 2^96 wei.
        return ok && ret.length == 32 ? Math.min(abi.decode(ret, (uint256)), type(uint96).max) : 0;
    }

    function withdraw(IERC20Min token, address to, uint256 amount) external onlyAdmin nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        token.safeTransfer(to, amount);
        emit Withdrawal(address(token), to, amount);
    }
}
