// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {SafeTransfer} from "../utils/SafeTransfer.sol";

/// @title FairLaunch: BERRY's one-time distribution
/// @notice Holds Berrycoin's entire supply from genesis (Berrycoin's constructor deploys it and mints every token to it)
///         and releases it in exactly two ways, neither of which anyone can steer:
///          * `claim`: during the claim window, the amount a Merkle allocation fixed at deployment assigns to an account,
///            paid to that account, once per allocation;
///          * `burnUnclaimed`: after the window, everything still here goes to the burn address 0x…dEaD.
///         No owner, no admin, no pause, no upgrade, no way to change the root, the window or the recipients.
///
/// THE ALLOCATION. Leaf i of the tree is keccak256(bytes.concat(keccak256(abi.encode(i, account, amount)))): hashed twice
/// (OpenZeppelin's standard leaf), so no 64-byte inner node can pass for a leaf. Inner nodes hash their two children in
/// sorted order, so a proof is just the list of siblings. `frontend/scripts/fairlaunch.ts` builds the tree, the root and
/// every proof from `contracts/fairlaunch/allocations.<network>.json`; anyone can rebuild it from that list and compare
/// the root with `merkleRoot`.
///
/// NOT AUDITED.
contract FairLaunch {
    using SafeTransfer for IERC20Min;

    /// @notice How long allocations can be claimed, from deployment.
    uint256 public constant CLAIM_WINDOW = 90 days;
    /// @notice Where the unclaimed remainder goes after the window: an address nobody holds a key for.
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    IERC20Min public immutable token;
    bytes32 public immutable merkleRoot;
    /// @notice Claims are accepted while block.timestamp < claimDeadline; the burn only from then on.
    uint64 public immutable claimDeadline;

    /// @dev One bit per allocation index: set once its allocation is paid.
    mapping(uint256 => uint256) private _claimedBits;

    event Claimed(uint256 indexed index, address indexed account, uint256 amount);
    event Burned(uint256 amount);

    error ZeroAddress();
    error ZeroRoot();
    error ClaimWindowClosed();
    error ClaimWindowOpen();
    error AlreadyClaimed();
    error InvalidProof();
    error NothingToBurn();

    constructor(IERC20Min token_, bytes32 merkleRoot_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        if (merkleRoot_ == bytes32(0)) revert ZeroRoot();
        token = token_;
        merkleRoot = merkleRoot_;
        // A uint64 of seconds lasts some 584 billion years.
        // forge-lint: disable-next-line(unsafe-typecast)
        claimDeadline = uint64(block.timestamp + CLAIM_WINDOW);
    }

    function isClaimed(uint256 index) public view returns (bool) {
        // Bit (index mod 256) of word (index / 256).
        // forge-lint: disable-next-line(incorrect-shift)
        return _claimedBits[index >> 8] & (1 << (index & 0xff)) != 0;
    }

    /// @notice Pays allocation `index` to its `account`. Anyone may submit it (a relayer, a friend): the tokens can only go
    ///         to the account the allocation names.
    function claim(uint256 index, address account, uint256 amount, bytes32[] calldata proof) external {
        // A 90-day window: the seconds a sequencer or validator can shift a block's timestamp do not matter.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= claimDeadline) revert ClaimWindowClosed();
        if (isClaimed(index)) revert AlreadyClaimed();
        if (!verify(proof, leaf(index, account, amount))) revert InvalidProof();
        // forge-lint: disable-next-line(incorrect-shift)
        _claimedBits[index >> 8] |= 1 << (index & 0xff);
        emit Claimed(index, account, amount);
        token.safeTransfer(account, amount);
    }

    /// @notice After the claim window, sends every token still held here to BURN_ADDRESS. Anyone may call it, as often
    ///         as there is something to burn (tokens sent here later go the same way).
    function burnUnclaimed() external {
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < claimDeadline) revert ClaimWindowOpen();
        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) revert NothingToBurn();
        emit Burned(amount);
        token.safeTransfer(BURN_ADDRESS, amount);
    }

    /// @notice The tree's leaf for allocation `index`.
    function leaf(uint256 index, address account, uint256 amount) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
    }

    /// @notice Whether `proof` links `leafHash` to `merkleRoot`.
    function verify(bytes32[] calldata proof, bytes32 leafHash) public view returns (bool) {
        bytes32 node = leafHash;
        for (uint256 i; i < proof.length; ++i) {
            bytes32 sibling = proof[i];
            node = node < sibling
                ? keccak256(abi.encodePacked(node, sibling))
                : keccak256(abi.encodePacked(sibling, node));
        }
        return node == merkleRoot;
    }
}
