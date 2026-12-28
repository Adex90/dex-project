// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NoteTree} from "../privacy/NoteTree.sol";
import {ReentrancyGuard} from "../utils/ReentrancyGuard.sol";
import {Math} from "../utils/Math.sol";
import {SafeTransfer} from "../utils/SafeTransfer.sol";
import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {IZKVerifier} from "../interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../interfaces/IZKOracle.sol";
import {ITreasury} from "../interfaces/ITreasury.sol";
import {IFlashRebalancer} from "../interfaces/IFlashRebalancer.sol";

/// @title DarkPool — Module 2: Dark Pool AMM (SKELETON)
///
/// CURVE ("adjusted constant product")
///   (R0 + v0) · (R1 + v1) = K          R = real reserves, v = virtual offsets
///   Effective reserves x = R0+v0, y = R1+v1. Offsets flatten the curve around the launch price (less
///   slippage per unit of real capital) while keeping the exact x·y=k algebra. Rounding always favours the
///   pool, so K is monotonically non-decreasing: no fee is needed for the invariant to be safe.
///   The offsets scale with totalShares (v = v_ref · totalShares / refShares): the pool is a single-range
///   concentrated position, so a PROPORTIONAL deposit or withdrawal never moves the price [audit C-2].
///
/// WHAT KEEPS THE POOL WHOLE
///   A batch pays FEE_BPS of the NET amount the pool pays out: orders that offset each other inside it pay nothing.
///   The circuit withholds it from the payouts; it stays in the reserves, except TREASURY_FEE_SHARE_BPS of it, which
///   goes to the Treasury. The net is public anyway, so the fee reveals nothing about an order.
///   Value that a constant-product AMM leaks to arbitrageurs (loss-versus-rebalancing, LVR) is taken back:
///   `flashRebalance` lets any searcher move the pool to the zk-attested oracle price, and the pool PULLS
///   EXTRACTION_BPS of the harvested value from the initiator in the same transaction [audit H-1]. The harvest comes
///   out of the LPs' reserves, so most of it returns to them; TREASURY_HARVEST_BPS of it goes to the Treasury.
///   A batch can never lower the pool's value at the oracle price (I5), so arbitrage TOWARD the oracle is
///   only possible through flashRebalance [audit C-1]. Residual: when the market moves before the oracle
///   updates, a batch trading WITH that move is still nearly free; MAX_ORACLE_AGE bounds that window.
///   The Treasury pays back the gas of whoever settles a batch with swaps, within its limits.
///
/// PRIVACY
///   Swaps are never executed one-by-one on-chain. Users hold *notes* (ZK-ERC1155: assetId 0/1) in this
///   contract's own `NoteTree`. An Automator/aggregator collects signed intents off-chain and submits ONE
///   proof per batch (`settleBatch`). The chain sees only the aggregate flows (in0,in1,out0,out1) plus
///   opaque nullifiers/commitments. Intent nullifiers are keyed by a secret of the intent [audit H-7], so a
///   spent intent cannot be linked to the transaction that created it.
///   A batch has no swap or at least MIN_SWAPS, checked in the proof [audit M-6].
///   What each owner was paid is in the proof too, masked so that only they can read it: nobody can spend a note without
///   its exact amount, so whoever sends a batch must not be able to keep it to themselves.
///   LIMITATIONS: small batches still leak by arithmetic to whoever knows the other orders, and the Automator can
///   add its own; the transaction that CREATES an intent note is public, so it must be relayed, not sent from
///   the user's own address; whoever holds an intent's opening can order batches around it, within its minOut and
///   its bound against the oracle [audit H-4, P-9].
///
/// WHEN A TOKEN FAILS (its issuer destroys some of the pool's, freezes the pool, or breaks the contract)
///   What enters or trades needs all of the tokens it uses to be there. What leaves needs its own token and nothing else,
///   so a token's trouble never keeps another one in:
///     - A note never touches a token that is not its own. If its own fell short, the notes come before the LPs: they are
///       paid in full while the LPs' reserve makes up for the loss. Past that, each gets the same fraction, in any order.
///     - An LP is paid each token by itself, up to what the notes leave of it. One that cannot be sent is `owed`.
///     - An order is refunded after its deadline: a batch without swaps asks nothing of any token.
///   LIMITATION: a frozen token is all there, so batches go on. Its notes can be traded for the other token at the oracle's
///   price, at the LPs' expense. With a token that can be frozen, a batch would have to check first that it still moves.
///
/// INVARIANTS (checked on-chain every time)
///   I1  K' >= K for settleBatch and flashRebalance.
///   I2  token.balanceOf(pool) >= reserve + noteCustody for each token that enters or trades: after every deposit, batch
///       with swaps and rebalance. An exit never takes more from the balance than from the books, so it keeps I2 true.
///   I3  flashRebalance strictly reduces |spot - oraclePrice|, and the initiator pays exactly 80% of the harvest:
///       10% goes to the Treasury and 70% into the reserves, so a rebalance costs the LPs 30% of it and no more.
///   I4  Σ note value of an asset + Σ owed[asset] == noteCustody[asset] (the first by the join-split/batch circuits).
///   I5  settleBatch: (in0 − out0)·P + (in1 − out1) >= 0 at the fresh oracle price P, the Treasury's share of the fee
///       counted as paid out (refund-only batches, which move no value, are exempt and never need the oracle).
///
/// REENTRANCY MODEL: every state-mutating entrypoint is `nonReentrant`. `flashRebalance` makes an
/// external callback before it writes reserves, which is safe ONLY because no other mutating function or
/// price-reading path can run during the callback.
///
/// Internal adversarial review: docs/AUDIT_PHASE8.md. NOT externally audited.
/// Token assumptions: 18 decimals, no fee-on-transfer, no rebasing.
contract DarkPool is NoteTree, ReentrancyGuard {
    using SafeTransfer for IERC20Min;

    // ------------------------------------------------------------------ parameters
    /// @notice Fee on the net amount a batch takes out of the pool, in bps. Public input of the batch proof.
    uint256 public constant FEE_BPS = 5;
    /// @notice The Treasury's share of that fee; the rest stays in the reserves, for the LPs.
    uint256 public constant TREASURY_FEE_SHARE_BPS = 2_000;
    /// @notice A batch settles no swap or at least this many [audit M-6]. Public input of the batch proof.
    uint256 public constant MIN_SWAPS = 2;
    /// @notice What a batch has to prove and publish here; relays and wallets ask before they make anything for a pool.
    ///         2: MIN_SWAPS, FEE_BPS and the oracle's bound. 3: what each owner was paid. Earlier pools do not have this.
    uint256 public constant BATCH_VERSION = 3;
    /// @notice How far the price in a batch proof may be from the oracle's when it settles. A user's worst price against
    ///         the oracle is their own bound plus this [audit P-9].
    uint256 public constant ORACLE_MARGIN_BPS = 10;
    /// @notice Share of the harvested rebalancing value that the searcher pays; the rest is its reward.
    uint256 public constant EXTRACTION_BPS = 8_000;
    /// @notice The Treasury's share of the harvest, out of that payment. The rest of it stays in the reserves, for the LPs.
    uint256 public constant TREASURY_HARVEST_BPS = 1_000;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    uint256 public constant MAX_RESERVE = type(uint104).max; // keeps every intermediate product < 2^256
    uint256 public constant MAX_PRICE = 1e24;
    uint256 public constant MAX_ORACLE_AGE = 60; // seconds
    uint256 public constant MINIMUM_LIQUIDITY = 1_000;
    /// @notice Hard ceiling on the circuit's slot count (public inputs = 13 + 3·batchSize).
    uint256 public constant MAX_BATCH_SIZE = 64;
    /// @notice A batch proof carries a coarse prover-supplied clock `tNow` (deadline checks happen in-circuit).
    ///         It must satisfy  tNow <= block.timestamp <= tNow + BATCH_CLOCK_WINDOW.
    uint256 public constant BATCH_CLOCK_WINDOW = 300;

    IERC20Min public immutable token0;
    IERC20Min public immutable token1; // quote asset: Treasury is paid in token1
    IERC20Min public immutable token2; // private-only asset (Berrycoin)
    IZKVerifier public immutable batchVerifier;
    /// @notice Slot count N of the deployed `batch_swap` circuit (verifier key). Padding slots carry zeros.
    uint256 public immutable batchSize;
    IZKOracle public immutable oracle;
    ITreasury public immutable treasury;
    uint256 internal immutable _v0; // [audit C-2]: virtual reserves at `refShares`; they scale with totalShares
    uint256 internal immutable _v1;

    // ------------------------------------------------------------------ storage
    uint128 public reserve0; // LP-owned reserves (price-setting)
    uint128 public reserve1;
    uint128 public custody0; // value backing users' shielded notes (NOT part of the curve)
    uint128 public custody1;
    uint128 public custody2;
    uint256 public totalShares;
    mapping(address => uint256) public shares;
    uint256 public refShares; // [audit C-2]: totalShares right after the first deposit
    // [audit H-5]: reserve states a batch proof may still be bound to (hash(X, Y) => block it stopped being current)
    uint256 public constant STATE_WINDOW_BLOCKS = 64;
    bytes32 public currentState;
    mapping(bytes32 => uint256) public stateEndedAt;
    /// @notice By asset and account: what the pool could not send to an LP who left. It is in custody, like a note, until they
    ///         `collect` it.
    mapping(uint256 => mapping(address => uint256)) public owed;

    // ------------------------------------------------------------------ types
    /// @dev All flow fields are NET per asset (the circuit keeps gross volumes private): `inK` is value the pool
    ///      RECEIVES of asset K, `outK` value it PAYS after the fee; for each asset at most one of the two is non-zero.
    struct Batch {
        bytes proof;
        bytes32 root;
        uint64 tNow; // prover's clock, see BATCH_CLOCK_WINDOW
        bytes32[] nullifiers; // spent intent notes, active slots first, <= batchSize
        bytes32[] commitments; // new output notes (one per intent), same length as nullifiers
        bytes[] encryptedNotes; // each note's amount, 32 bytes: plus Poseidon(destBlinding, commitment), as the proof says
        uint256 in0;
        uint256 in1;
        uint256 out0;
        uint256 out1;
        uint256 X; // [audit H-5]: the (recent) effective reserves the proof was generated against
        uint256 Y;
        uint256 P; // the oracle price the users' bounds were checked at; 0 exactly when the batch has no swap
        uint256 feeOut0; // fee withheld from the payouts, in the asset the pool pays
        uint256 feeOut1;
    }

    // ------------------------------------------------------------------ events / errors
    event Sync(uint256 reserve0, uint256 reserve1);
    event BatchSettled(uint256 in0, uint256 in1, uint256 out0, uint256 out1, uint32 firstLeaf);
    event BatchFee(uint256 feeOut0, uint256 feeOut1, uint256 treasury0, uint256 treasury1);
    event LiquidityAdded(address indexed to, uint256 amount0, uint256 amount1, uint256 shares);
    event LiquidityRemoved(address indexed from, address indexed to, uint256 amount0, uint256 amount1);
    event Owed(uint256 indexed assetId, address indexed account, uint256 amount);
    event Collected(uint256 indexed assetId, address indexed account, address to, uint256 amount);
    event NoteDeposited(uint256 indexed assetId, uint256 amount);
    event NoteWithdrawn(uint256 indexed assetId, address indexed to, uint256 amount);
    event RelayerFeePaid(uint256 indexed assetId, address indexed relayer, uint256 fee);
    event Rebalanced(address indexed searcher, uint256 harvest, uint256 lpsPaid, uint256 treasuryPaid, uint256 priceBefore);

    error BadTokenOrder();
    error BadDecimals();
    error BadBatch();
    error InvariantBroken();
    error ReserveOverflow();
    error InsufficientLiquidity();
    error InsufficientInput();
    error BelowMinimum();
    error StaleOracle();
    error BadPrice();
    error DeviationNotReduced();
    error BalanceMismatch();
    error BadAsset();
    error StaleBatchClock();
    error PriceMoved(); // [audit P-9]: the oracle left the margin of the price in the proof
    error ValueLeak(); // [audit C-1]
    error StaleState(); // [audit H-5]
    error UnauthorizedRelayer();
    bytes32 public constant TRANSFER_EXT_TAG = keccak256("STRAWBERRY_TRANSFER_V1");
    bytes32 public constant WITHDRAW_EXT_TAG = keccak256("STRAWBERRY_WITHDRAW_V1");

    constructor(
        IERC20Min token0_,
        IERC20Min token1_,
        IERC20Min token2_,
        uint256 virtual0_,
        uint256 virtual1_,
        IZKVerifier joinSplitVerifier_,
        IZKVerifier batchVerifier_,
        IPoseidonHasher hasher_,
        IZKOracle oracle_,
        ITreasury treasury_,
        uint256 batchSize_
    ) NoteTree(joinSplitVerifier_, hasher_) {
        if (batchSize_ == 0 || batchSize_ > MAX_BATCH_SIZE) revert BadBatch();
        if (address(token0_) >= address(token1_)) revert BadTokenOrder();
        if (address(token2_) == address(0)) revert ZeroAddress();
        if (address(token2_) == address(token0_) || address(token2_) == address(token1_)) revert BadAsset();
        if (token0_.decimals() != 18 || token1_.decimals() != 18 || token2_.decimals() != 18) revert BadDecimals();
        if (virtual0_ == 0 || virtual1_ == 0 || virtual0_ > MAX_RESERVE || virtual1_ > MAX_RESERVE) {
            revert ReserveOverflow();
        }
        if (address(batchVerifier_) == address(0) || address(oracle_) == address(0) || address(treasury_) == address(0)) {
            revert ZeroAddress();
        }
        token0 = token0_;
        token1 = token1_;
        token2 = token2_;
        _v0 = virtual0_;
        _v1 = virtual1_;
        batchVerifier = batchVerifier_;
        batchSize = batchSize_;
        oracle = oracle_;
        treasury = treasury_;
    }

    // ================================================================== curve maths (views)
    /// @notice Effective reserves (real + virtual).
    function virtual0() public view returns (uint256) {
        uint256 rs = refShares;
        return rs == 0 ? _v0 : _v0 * totalShares / rs;
    }

    function virtual1() public view returns (uint256) {
        uint256 rs = refShares;
        return rs == 0 ? _v1 : _v1 * totalShares / rs;
    }

    function effectiveReserves() public view returns (uint256 x, uint256 y) {
        x = uint256(reserve0) + virtual0();
        y = uint256(reserve1) + virtual1();
    }

    /// @dev [audit H-5]: remember the state that stops being current so in-flight batch proofs stay valid for a window.
    function _markState() private {
        (uint256 x, uint256 y) = effectiveReserves();
        bytes32 h = keccak256(abi.encode(x, y));
        bytes32 old = currentState;
        if (h == old) return;
        if (old != bytes32(0)) stateEndedAt[old] = block.number;
        currentState = h;
    }

    function invariantK() public view returns (uint256) {
        (uint256 x, uint256 y) = effectiveReserves();
        return x * y;
    }

    /// @notice Spot price of token0 in token1 (1e18 fixed point).
    function spotPrice() public view returns (uint256) {
        (uint256 x, uint256 y) = effectiveReserves();
        return y * WAD / x;
    }

    /// @notice Exact-in quote, rounded down (in the pool's favour), of an order that nothing in its batch offsets: its
    ///         whole payout is net flow and pays the fee. An order that is partly matched gets more.
    function getAmountOut(uint256 amountIn, bool zeroForOne) public view returns (uint256) {
        (uint256 x, uint256 y) = effectiveReserves();
        (uint256 rin, uint256 rout) = zeroForOne ? (x, y) : (y, x);
        // out = rout * in / (rin + in)  =>  (rin+in)(rout-out) >= rin*rout
        uint256 out = rout * amountIn / (rin + amountIn);
        return out - out * FEE_BPS / BPS;
    }

    // ================================================================== liquidity (public domain)
    /// @notice Shares for `amount0` and `amount1`. Whatever is above the pool's proportion stays in it, for all LPs:
    ///         `LiquidityRewards` takes the exact proportion.
    /// @dev The first deposit fixes the scale of the virtual reserves for good (`refShares`), so it must not be left to
    ///      whoever comes first: `PoolLauncher` makes it in the transaction that creates the pool.
    function addLiquidity(uint256 amount0, uint256 amount1, address to)
        external
        nonReentrant
        returns (uint256 minted)
    {
        if (to == address(0)) revert ZeroAddress();
        uint256 r0 = reserve0;
        uint256 r1 = reserve1;
        uint256 ts = totalShares;

        if (ts == 0) {
            minted = Math.sqrt(amount0 * amount1);
            if (minted <= MINIMUM_LIQUIDITY) revert InsufficientInput();
            minted -= MINIMUM_LIQUIDITY;
            totalShares = MINIMUM_LIQUIDITY; // permanently locked: pool can never be fully drained
            shares[address(0)] = MINIMUM_LIQUIDITY;
            ts = MINIMUM_LIQUIDITY;
        } else {
            minted = Math.min(amount0 * ts / r0, amount1 * ts / r1);
            if (minted == 0) revert InsufficientInput();
        }

        // effects
        if (r0 + amount0 > MAX_RESERVE || r1 + amount1 > MAX_RESERVE) revert ReserveOverflow();
        totalShares = ts + minted;
        shares[to] += minted;
        if (refShares == 0) refShares = ts + minted; // [audit C-2]
        reserve0 = uint128(r0 + amount0);
        reserve1 = uint128(r1 + amount1);
        _markState();

        // interactions
        token0.safeTransferFrom(msg.sender, address(this), amount0);
        token1.safeTransferFrom(msg.sender, address(this), amount1);
        _requireWhole(0);
        _requireWhole(1);
        emit LiquidityAdded(to, amount0, amount1, minted);
        emit Sync(reserve0, reserve1);
    }

    /// @notice Pays the shares' part of both reserves, each token by itself. One that lost some of the pool's balance pays that
    ///         much less. One that cannot be sent is `owed` to `to`, and does not hold the other back.
    /// @param min0 the least token0 to be sent, and `min1` token1, or nothing happens. With 0 for a token that has failed, the
    ///        other one gets out
    /// @return a0 token0 sent
    /// @return a1 token1 sent
    function removeLiquidity(uint256 shareAmount, uint256 min0, uint256 min1, address to)
        external
        nonReentrant
        returns (uint256 a0, uint256 a1)
    {
        if (to == address(0)) revert ZeroAddress();
        uint256 ts = totalShares;
        uint256 r0 = reserve0;
        uint256 r1 = reserve1;
        a0 = r0 * shareAmount / ts;
        a1 = r1 * shareAmount / ts;
        if (a0 == 0 && a1 == 0) revert InsufficientInput();

        shares[msg.sender] -= shareAmount; // reverts on underflow
        totalShares = ts - shareAmount;
        reserve0 = uint128(r0 - a0);
        reserve1 = uint128(r1 - a1);
        _markState();

        a0 = _payLp(0, a0, r0, to);
        a1 = _payLp(1, a1, r1, to);
        if (a0 < min0 || a1 < min1) revert BelowMinimum();
        emit LiquidityRemoved(msg.sender, to, a0, a1);
        emit Sync(reserve0, reserve1);
    }

    /// @dev Sends `amount`, an LP's part of `reserve`, or the same part of what the notes leave if that is less. Returns what
    ///      was sent. Nothing that the token does can make this revert.
    function _payLp(uint256 assetId, uint256 amount, uint256 reserve, address to) private returns (uint256) {
        IERC20Min token = _token(assetId);
        (bool ok, uint256 held) = token.tryBalanceOf(address(this));
        if (ok) {
            uint256 notes = _custody(assetId);
            uint256 left = held > notes ? held - notes : 0;
            if (left < reserve) amount = amount * left / reserve;
            ok = amount == 0 || token.trySafeTransfer(to, amount);
        }
        if (ok) return amount;
        _addCustody(assetId, amount);
        owed[assetId][to] += amount;
        emit Owed(assetId, to, amount);
        return 0;
    }

    /// @notice Sends `to` what the pool owes the caller, once the token works again.
    function collect(uint256 assetId, address to) external nonReentrant returns (uint256 paid) {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = owed[assetId][msg.sender];
        owed[assetId][msg.sender] = 0;
        paid = _takeOut(assetId, amount);
        _token(assetId).safeTransfer(to, paid);
        emit Collected(assetId, msg.sender, to, paid);
    }

    // ================================================================== shielded note ledger (ZK-ERC1155)
    /// @notice public -> note. Revealed amount; creates private balance of `assetId` (0 or 1).
    function _token(uint256 assetId) private view returns (IERC20Min) {
        if (assetId == 0) return token0;
        if (assetId == 1) return token1;
        if (assetId == 2) return token2;
        revert BadAsset();
    }

    function _custody(uint256 assetId) private view returns (uint256) {
        if (assetId == 0) return custody0;
        if (assetId == 1) return custody1;
        if (assetId == 2) return custody2;
        revert BadAsset();
    }

    function _addCustody(uint256 assetId, uint256 amount) private {
        if (assetId == 0) custody0 += uint128(amount);
        else if (assetId == 1) custody1 += uint128(amount);
        else if (assetId == 2) custody2 += uint128(amount);
        else revert BadAsset();
    }

    /// @dev Takes `amount` out of custody and returns what the pool pays for it: all of it, unless the token itself left the
    ///      pool with less than its notes. Then everyone gets the same fraction, and since that leaves the fraction as it was,
    ///      in any order [as audit M-1, M-2]. With nothing to pay it reverts: the note is worth more unspent.
    function _takeOut(uint256 assetId, uint256 amount) private returns (uint256 paid) {
        uint256 notes = _custody(assetId);
        if (amount > notes) revert InsufficientLiquidity();
        uint256 held = _token(assetId).balanceOf(address(this));
        paid = held < notes ? amount * held / notes : amount;
        if (paid == 0) revert InsufficientLiquidity();
        if (assetId == 0) custody0 = uint128(notes - amount);
        else if (assetId == 1) custody1 = uint128(notes - amount);
        else custody2 = uint128(notes - amount);
    }

    function depositNote(uint256 assetId, uint256 amount, JoinSplit calldata js) external nonReentrant {
        if (assetId > 2) revert BadAsset();
        if (amount == 0) revert InsufficientInput();
        bytes32 ext = _toField(abi.encode(msg.sender, js.encryptedNotes[0], js.encryptedNotes[1]));
        _applyJoinSplit(js, amount, 0, ext, assetId);
        _addCustody(assetId, amount);
        _token(assetId).safeTransferFrom(msg.sender, address(this), amount);
        _requireWhole(assetId);
        emit NoteDeposited(assetId, amount);
    }

    /// @notice note -> public. `recipient` is bound into the proof.
    function withdrawNote(uint256 assetId, uint256 amount, address recipient, JoinSplit calldata js)
        external
        nonReentrant
    {
        if (assetId > 2) revert BadAsset();
        if (amount == 0 || recipient == address(0)) revert InsufficientInput();
        bytes32 ext = _toField(abi.encode(recipient, js.encryptedNotes[0], js.encryptedNotes[1]));
        _applyJoinSplit(js, 0, amount, ext, assetId);
        uint256 paid = _takeOut(assetId, amount);
        _token(assetId).safeTransfer(recipient, paid);
        emit NoteWithdrawn(assetId, recipient, paid);
    }

    /// @notice Private shielded transfer inside the pool (no public leg).
    function transferNote(uint256 assetId, JoinSplit calldata js) external nonReentrant {
        if (assetId > 2) revert BadAsset();
        _applyJoinSplit(js, 0, 0, _toField(abi.encode(js.encryptedNotes[0], js.encryptedNotes[1])), assetId);
    }

    function transferNoteRelayed(
        uint256 assetId,
        address relayer,
        uint256 relayerFee,
        JoinSplit calldata js
    ) external nonReentrant {
        if (assetId > 2) revert BadAsset();
        if (relayerFee > type(uint128).max) revert InsufficientInput();
        if (relayerFee > 0 && relayer == address(0)) revert InsufficientInput();
        if (relayer != address(0) && msg.sender != relayer) revert UnauthorizedRelayer();
        bytes32 ext = _toField(abi.encode(
            TRANSFER_EXT_TAG, block.chainid, address(this), assetId,
            relayer, relayerFee, js.encryptedNotes[0], js.encryptedNotes[1]
        ));
        _applyJoinSplit(js, 0, relayerFee, ext, assetId);
        if (relayerFee > 0) {
            uint256 paid = _takeOut(assetId, relayerFee);
            _token(assetId).safeTransfer(relayer, paid);
            emit RelayerFeePaid(assetId, relayer, paid);
        }
    }

    function withdrawNoteRelayed(
        uint256 assetId,
        uint256 amount,
        address recipient,
        address relayer,
        uint256 relayerFee,
        JoinSplit calldata js
    ) external nonReentrant {
        if (assetId > 2) revert BadAsset();
        if (amount == 0 || amount > type(uint128).max || recipient == address(0)) revert InsufficientInput();
        if (relayerFee > amount) revert InsufficientInput();
        if (relayerFee > 0 && relayer == address(0)) revert InsufficientInput();
        if (relayer != address(0) && msg.sender != relayer) revert UnauthorizedRelayer();
        bytes32 ext = _toField(abi.encode(
            WITHDRAW_EXT_TAG, block.chainid, address(this), assetId,
            recipient, relayer, relayerFee, js.encryptedNotes[0], js.encryptedNotes[1]
        ));
        _applyJoinSplit(js, 0, amount, ext, assetId);
        uint256 paid = _takeOut(assetId, amount);
        uint256 fee = relayerFee * paid / amount; // the relayer bears its part of a loss too
        uint256 netAmount = paid - fee;
        IERC20Min token = _token(assetId);
        if (netAmount > 0) token.safeTransfer(recipient, netAmount);
        if (fee > 0) {
            token.safeTransfer(relayer, fee);
            emit RelayerFeePaid(assetId, relayer, fee);
        }
        emit NoteWithdrawn(assetId, recipient, netAmount);
    }

    // ================================================================== private batch settlement
    /// @notice Settles an off-chain batch of shielded swap intents with ONE proof (`circuits/batch_swap`).
    /// @dev    Public inputs, in the order the circuit declares them (13 + 3·batchSize):
    ///           [root, tNow, X, Y, in0, in1, out0, out1, P, FEE_BPS, feeOut0, feeOut1, MIN_SWAPS,
    ///            nullifier[0..N), commitment[0..N), encryptedNote[0..N)]
    ///         with (X, Y) = the effective reserves the proof was generated against, accepted if they are the current
    ///         state or stopped being current at most STATE_WINDOW_BLOCKS ago [audit H-5], and the three arrays
    ///         zero-padded to N. NO hashing of the arrays: putting them straight into the public inputs costs ~7k
    ///         verifier gas each instead of ~100k SNARK constraints each.
    ///         The proof establishes (see the circuit header): every intent note exists under `root`; each user is paid
    ///         ⌊value·price⌋ at the ONE uniform curve price implied by (X, Y, gross flows), less their share of the fee
    ///         on the net flow; at least their own `minOut`, and within their own bound of P; to the destination they
    ///         committed to (or refunded after their deadline). There is no swap or at least MIN_SWAPS, and the NET flow
    ///         equals gross-in minus gross-out. This contract independently enforces, against the CURRENT state, the
    ///         pool's economics (I1: K' >= K; I5: no value leaves the pool at the oracle price), that P is the oracle's
    ///         within ORACLE_MARGIN_BPS, and full backing (I2). An aggregator cannot redirect or keep funds, nor keep from
    ///         their owner what they were paid, which the event carries; one that knows intent openings can still choose
    ///         WHEN and in which order to settle them, within each user's bounds [audit H-4].
    function settleBatch(Batch calldata b) external nonReentrant {
        uint256 gasStart = gasleft();
        _validateBatch(b);
        uint256 price = _batchPrice(b);
        uint256 r0 = reserve0;
        uint256 r1 = reserve1;
        uint256 kBefore = (r0 + virtual0()) * (r1 + virtual1());

        // ---- checks: proof bound to a RECENT state (P-8); the pool's own protections apply to the CURRENT state
        bytes32 h = keccak256(abi.encode(b.X, b.Y));
        if (h != currentState) {
            uint256 ended = stateEndedAt[h]; // 0 = never was a state of this pool
            if (ended == 0 || block.number > ended + STATE_WINDOW_BLOCKS) revert StaleState();
        }
        if (!batchVerifier.verifyProof(b.proof, _batchInputs(b))) revert InvalidProof();

        // ---- effects: nullifiers first (replay protection), then the tree, then reserves
        uint32 firstLeaf = _consumeBatch(b);
        uint256 cut0 = b.feeOut0 * TREASURY_FEE_SHARE_BPS / BPS;
        uint256 cut1 = b.feeOut1 * TREASURY_FEE_SHARE_BPS / BPS;
        _applyFlows(b, r0, r1, cut0, cut1, kBefore);
        // [audit C-1]: a batch may never make the pool lose value at the zk-oracle price. Arbitrage (moving the pool
        // TOWARD the oracle) is therefore only possible through flashRebalance, which pays the Treasury. Pure refund
        // batches move no value and never need the oracle.
        if (price != 0 && b.in0 * price + b.in1 * WAD < (b.out0 + cut0) * price + (b.out1 + cut1) * WAD) {
            revert ValueLeak();
        }

        // ---- interactions: only the Treasury's share moves; the rest is re-labelling custody <-> reserve
        _payFeeShare(token0, cut0);
        _payFeeShare(token1, cut1);
        // I2, for the two that trade. Refunds move no value, so whatever happened to a token does not stop them.
        if (price != 0) {
            _requireWhole(0);
            _requireWhole(1);
        }
        emit BatchSettled(b.in0, b.in1, b.out0, b.out1, firstLeaf);
        if ((b.feeOut0 | b.feeOut1) != 0) emit BatchFee(b.feeOut0, b.feeOut1, cut0, cut1);
        emit Sync(reserve0, reserve1);

        // The relayer's gas, for batches with swaps. Whatever happens there, the batch stands.
        if (price != 0) {
            try treasury.reimburseRelayer(msg.sender, gasStart - gasleft(), msg.data.length, price) returns (uint256) {} catch {}
        }
    }

    /// @dev The fresh oracle price for a batch with swaps, which must be the proof's within the margin; 0 for one
    ///      without, which moves nothing. The circuit ties P = 0 to having no swap.
    function _batchPrice(Batch calldata b) private view returns (uint256 price) {
        if (b.P == 0) {
            if ((b.in0 | b.in1 | b.out0 | b.out1 | b.feeOut0 | b.feeOut1) != 0) revert BadBatch();
            return 0;
        }
        price = _freshPrice();
        if (Math.absDiff(b.P, price) * BPS > price * ORACLE_MARGIN_BPS) revert PriceMoved();
    }

    function _payFeeShare(IERC20Min token, uint256 amount) private {
        if (amount == 0) return;
        token.safeTransfer(address(treasury), amount);
        try treasury.recordFee(address(token), amount) {} catch {} // informational: a batch never waits on it
    }

    function _validateBatch(Batch calldata b) private view {
        uint256 n = b.nullifiers.length;
        if (n == 0 || n > batchSize || b.commitments.length != n || b.encryptedNotes.length != n) revert BadBatch();
        if (!_knownRoot(b.root)) revert UnknownRoot();
        if (b.tNow > block.timestamp || block.timestamp - b.tNow > BATCH_CLOCK_WINDOW) revert StaleBatchClock();
    }

    function _batchInputs(Batch calldata b) private view returns (uint256[] memory pub) {
        uint256 size = batchSize;
        pub = new uint256[](13 + 3 * size);
        pub[0] = uint256(b.root);
        pub[1] = b.tNow;
        pub[2] = b.X;
        pub[3] = b.Y;
        pub[4] = b.in0;
        pub[5] = b.in1;
        pub[6] = b.out0;
        pub[7] = b.out1;
        pub[8] = b.P;
        pub[9] = FEE_BPS;
        pub[10] = b.feeOut0;
        pub[11] = b.feeOut1;
        pub[12] = MIN_SWAPS;
        uint256 n = b.nullifiers.length;
        for (uint256 i; i < n; ++i) {
            if (b.encryptedNotes[i].length != 32) revert BadBatch();
            pub[13 + i] = uint256(b.nullifiers[i]);
            pub[13 + size + i] = uint256(b.commitments[i]);
            pub[13 + 2 * size + i] = uint256(bytes32(b.encryptedNotes[i]));
        } // remaining entries stay 0 = padding slots
    }

    function _consumeBatch(Batch calldata b) private returns (uint32 firstLeaf) {
        uint256 n = b.nullifiers.length;
        for (uint256 i; i < n; ++i) {
            if (uint256(b.nullifiers[i]) >= FIELD) revert NotInField();
            if (b.nullifiers[i] == bytes32(0) || b.commitments[i] == bytes32(0)) revert BadBatch(); // [audit L-1]
            _spend(b.nullifiers[i]); // reverts on duplicate, also within the same batch
        }
        firstLeaf = nextLeafIndex;
        bytes32 root;
        for (uint256 i; i < n; ++i) {
            root = _append(b.commitments[i], b.encryptedNotes[i]);
        }
        _pushRoot(root); // [audit H-2]
    }

    /// @dev Moves NET value between note custody and curve reserves. The fee was withheld from the payouts, so it is
    ///      already in the reserves; the Treasury's share leaves them. Checked arithmetic = no free lunch.
    function _applyFlows(Batch calldata b, uint256 r0, uint256 r1, uint256 cut0, uint256 cut1, uint256 kBefore) private {
        custody0 = uint128(uint256(custody0) - b.in0 + b.out0);
        custody1 = uint128(uint256(custody1) - b.in1 + b.out1);
        uint256 n0 = r0 + b.in0 - b.out0 - cut0;
        uint256 n1 = r1 + b.in1 - b.out1 - cut1;
        if (n0 > MAX_RESERVE || n1 > MAX_RESERVE) revert ReserveOverflow();
        // I1: aggregate economics. The circuit's rounding favours the pool, and the LPs keep most of the fee => K never
        // decreases.
        if ((n0 + virtual0()) * (n1 + virtual1()) < kBefore) revert InvariantBroken();
        reserve0 = uint128(n0);
        reserve1 = uint128(n1);
        _markState();
    }

    // ================================================================== MEV internalisation
    /// @notice Searchers rebalance the pool towards the zk-attested oracle price, and pay the LPs and the Treasury.
    ///
    /// FLOW (Uniswap-V2-style optimistic transfer):
    ///   1. snapshot state, read zk-attested price P, enforce freshness
    ///   2. optimistically send `amount0Out`/`amount1Out` to `to`
    ///   3. callback `onFlashRebalance` — the searcher repays the pool
    ///   4. recompute reserves from real balances and enforce:
    ///        I1  K' >= K                                (pool never loses curve value), before any payment
    ///        I3a |spot' - P| < |spot - P|               (must genuinely rebalance), with the LPs' part already in
    ///   5. PULL exactly 80% · harvest of token1 from msg.sender (harvest = pool value lost at P): 70% into the
    ///      reserves and 10% to the Treasury.
    ///      The initiator must have approved the pool; the allowance doubles as its maximum-payment guard.
    ///      Pulling (rather than measuring the Treasury's balance) is what makes the payment per-pool: nested
    ///      rebalances of pools that share a Treasury each pay in full [audit H-1].
    ///   Harvest = V(before) - V(after), V(R) = x·P + y measured in token1 at the ORACLE price. Because K
    ///   cannot fall, this is exactly the searcher's gross arbitrage profit; it keeps 20% + inventory risk
    ///   compensation. Pre-trade quote: `quoteMinPayment`.
    ///   Adding liquidity just for the rebalance does not pay: the harvest grows with the reserves, and whoever adds
    ///   them bears their part of the 30% that does not come back.
    function flashRebalance(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data)
        external
        nonReentrant
    {
        if (to == address(0) || to == address(token0) || to == address(token1)) revert ZeroAddress();
        if (amount0Out == 0 && amount1Out == 0) revert InsufficientInput();

        uint256 r0 = reserve0;
        uint256 r1 = reserve1;
        if (amount0Out >= r0 || amount1Out >= r1) revert InsufficientLiquidity();

        uint256 price = _freshPrice();
        uint256 v0 = virtual0();
        uint256 v1 = virtual1();
        uint256 kBefore = (r0 + v0) * (r1 + v1);
        uint256 devBefore = _deviation((r0 + v0), (r1 + v1), price);
        uint256 valueBefore = _value(r0 + v0, r1 + v1, price);

        // ---- interactions (optimistic)
        if (amount0Out > 0) token0.safeTransfer(to, amount0Out);
        if (amount1Out > 0) token1.safeTransfer(to, amount1Out);
        IFlashRebalancer(to).onFlashRebalance(msg.sender, amount0Out, amount1Out, data);

        // ---- re-derive reserves from balances (never trust the callee)
        uint256 n0 = token0.balanceOf(address(this)) - custody0;
        uint256 n1 = token1.balanceOf(address(this)) - custody1;
        if (n0 > MAX_RESERVE || n1 > MAX_RESERVE || n0 == 0 || n1 == 0) revert ReserveOverflow();

        // I1
        if ((n0 + v0) * (n1 + v1) < kBefore) revert InvariantBroken();
        // I3b: what the initiator pays, in two parts
        uint256 valueAfter = _value(n0 + v0, n1 + v1, price);
        uint256 harvest = valueBefore > valueAfter ? valueBefore - valueAfter : 0;
        uint256 toTreasury = harvest * TREASURY_HARVEST_BPS / BPS;
        uint256 toLps = harvest * EXTRACTION_BPS / BPS - toTreasury;
        n1 += toLps;
        if (n1 > MAX_RESERVE) revert ReserveOverflow();
        // I3a, on the reserves that stay: the LPs' part, in token1, moves the price up a little
        if (_deviation(n0 + v0, n1 + v1, price) >= devBefore) revert DeviationNotReduced();

        // ---- effects (guarded by nonReentrant for the whole callback window)
        reserve0 = uint128(n0);
        reserve1 = uint128(n1);
        _markState();
        emit Sync(n0, n1);
        emit Rebalanced(msg.sender, harvest, toLps, toTreasury, price);
        // [audit H-1]: PULL exactly what is due from the initiator. No shared-balance measurement => no double counting
        // across pools sharing the Treasury, and the searcher no longer has to over-pay a safety margin.
        if (toLps > 0) token1.safeTransferFrom(msg.sender, address(this), toLps);
        if (toTreasury > 0) token1.safeTransferFrom(msg.sender, address(treasury), toTreasury);
        // I2: the reserves were read before the LPs' part arrived, so make sure that it did
        if (token1.balanceOf(address(this)) < n1 + custody1) revert BalanceMismatch();
        treasury.recordExtraction(address(token1), toTreasury, msg.sender); // trusted immutable, informational
    }

    /// @notice Off-chain helper for searchers: what the pool pulls from them (token1) for leaving reserves of (n0, n1),
    ///         before that payment.
    function quoteMinPayment(uint256 n0, uint256 n1) external view returns (uint256) {
        uint256 price = _freshPrice();
        uint256 vb = _value(uint256(reserve0) + virtual0(), uint256(reserve1) + virtual1(), price);
        uint256 va = _value(n0 + virtual0(), n1 + virtual1(), price);
        return vb > va ? (vb - va) * EXTRACTION_BPS / BPS : 0;
    }

    /// @notice Upper bound of extractable value right now (LVR in token1): xP + y − 2√(x·y·P).
    ///         Bots poll this to decide whether a rebalance is worth the gas.
    function extractableValue() external view returns (uint256) {
        uint256 price = _freshPrice();
        (uint256 x, uint256 y) = effectiveReserves();
        uint256 v = _value(x, y, price);
        uint256 vStar = 2 * Math.sqrt(x * (y * price / WAD));
        return v > vStar ? v - vStar : 0;
    }

    // ================================================================== internals
    function _freshPrice() private view returns (uint256 price) {
        uint64 ts;
        (price, ts) = oracle.latestVerifiedPrice();
        if (ts > block.timestamp || block.timestamp - ts > MAX_ORACLE_AGE) revert StaleOracle();
        if (price == 0 || price > MAX_PRICE) revert BadPrice();
    }

    /// @dev Pool value in token1 at oracle price P: x·P + y. x,y < 2^105, P <= 1e24 => no overflow.
    function _value(uint256 x, uint256 y, uint256 price) private pure returns (uint256) {
        return x * price / WAD + y;
    }

    /// @dev |spot - P| / P in bps, spot = y/x.
    function _deviation(uint256 x, uint256 y, uint256 price) private pure returns (uint256) {
        return Math.absDiff(y * WAD / x, price) * BPS / price;
    }

    /// @dev I2 for one token: its real balance must COVER curve reserve + note custody. `>=` (not `==`) so a
    ///      donation cannot brick the pool; surplus is absorbed into reserves at the next flashRebalance.
    ///      Only for what enters or trades. On the way out it would lock everybody in, for a loss that is none of theirs.
    function _requireWhole(uint256 assetId) private view {
        uint256 reserve = assetId == 0 ? reserve0 : assetId == 1 ? reserve1 : 0;
        if (_token(assetId).balanceOf(address(this)) < reserve + _custody(assetId)) revert BalanceMismatch();
    }
}
