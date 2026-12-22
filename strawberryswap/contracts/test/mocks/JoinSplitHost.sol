// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NoteTree} from "../../src/privacy/NoteTree.sol";
import {IZKVerifier} from "../../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../../src/interfaces/IPoseidonHasher.sol";

/// @notice TEST ONLY: the smallest ZK-ERC20 on NoteTree, a public ledger plus one shielded asset (asset 0), for the suites
///         that test NoteTree itself: JoinSplitIntegration (real Groth16 proofs) and NoteTree.t.sol (mock verifier).
///         Its three entry points bind the proofs' `extDataHash` exactly as circuits/scripts/gen-fixtures.mjs proved the
///         committed fixtures, the encodings OptionsMarket's shielded domain also uses:
///           shield      (caller, ciphertext 0, ciphertext 1)     publicIn  = amount
///           transferZK  (address(0), ciphertext 0, ciphertext 1) no public amount: anyone may relay it
///           unshield    (recipient, ciphertext 0, ciphertext 1)  publicOut = amount
///         Berrycoin had this shielded domain until it became a plain ERC-20; the production hosts of NoteTree are
///         DarkPool and OptionsMarket.
contract JoinSplitHost is NoteTree {
    uint256 internal constant ASSET_ID = 0;
    uint256 public constant MAX_SUPPLY = 21_000_000e18;

    mapping(address => uint256) public balanceOf;
    /// @notice Value inside unspent notes, as the public amounts in and out account for it.
    uint256 public shieldedSupply;

    error AmountZero();
    error InsufficientBalance();
    error InvalidRecipient();
    error ShieldedSupplyExceeded();

    constructor(address genesisHolder, IZKVerifier verifier_, IPoseidonHasher hasher_) NoteTree(verifier_, hasher_) {
        balanceOf[genesisHolder] = MAX_SUPPLY;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (to == address(0) || to == address(this)) revert InvalidRecipient();
        if (balanceOf[msg.sender] < amount) revert InsufficientBalance();
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function shield(uint256 amount, JoinSplit calldata js) external {
        if (amount == 0) revert AmountZero();
        _applyJoinSplit(js, amount, 0, _ext(msg.sender, js), ASSET_ID);
        if (balanceOf[msg.sender] < amount) revert InsufficientBalance();
        balanceOf[msg.sender] -= amount;
        shieldedSupply += amount;
    }

    function transferZK(JoinSplit calldata js) external {
        _applyJoinSplit(js, 0, 0, _ext(address(0), js), ASSET_ID);
    }

    function unshield(uint256 amount, address recipient, JoinSplit calldata js) external {
        if (amount == 0) revert AmountZero();
        if (recipient == address(0) || recipient == address(this)) revert InvalidRecipient();
        // A ceiling independent of the proof: whatever the verifier accepts, no more than was shielded can leave.
        if (amount > shieldedSupply) revert ShieldedSupplyExceeded();
        _applyJoinSplit(js, 0, amount, _ext(recipient, js), ASSET_ID);
        shieldedSupply -= amount;
        balanceOf[recipient] += amount;
    }

    function _ext(address bound, JoinSplit calldata js) private pure returns (bytes32) {
        return _toField(abi.encode(bound, js.encryptedNotes[0], js.encryptedNotes[1]));
    }
}
