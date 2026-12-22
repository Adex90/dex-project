// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../interfaces/IERC20Min.sol";
import {FairLaunch} from "./FairLaunch.sol";

/// @title Berrycoin (BERRY): hard money
/// @notice A plain ERC-20 with a fixed supply, all of it minted once, in the constructor, to its own FairLaunch.
///
/// AXIOMS ENFORCED BY CONSTRUCTION
///  A1. Zero inflation: `MAX_SUPPLY` is a compile-time constant credited exactly once, in the constructor. There is no
///      `mint`, no `burn`, no owner, no admin, no proxy or upgrade hook, no `selfdestruct` or `delegatecall`: those
///      functions do not exist in the deployed bytecode, and the code is immutable.
///  A2. Conservation: tokens only move between balances, so Σ balanceOf == MAX_SUPPLY == totalSupply at all times.
///  A3. A fair launch: the constructor deploys `fairLaunch` and mints the entire supply to it, so no wallet ever holds
///      the supply. FairLaunch pays the Merkle allocation fixed at deployment to the accounts it names for 90 days, then
///      sends whatever is left to 0x…dEaD, where it stays: unclaimed BERRY is burned, never reallocated.
///
/// Private BERRY is the dark pool's business (its note tree), not the token's: Berrycoin has no shielded domain of its own.
///
/// NOT AUDITED.
contract Berrycoin is IERC20Min {
    string public constant name = "Berrycoin";
    string public constant symbol = "BERRY";
    uint8 public constant decimals = 18;

    /// @notice Hard cap AND total supply: 21,000,000 BERRY. It cannot change after deployment.
    uint256 public constant MAX_SUPPLY = 21_000_000 * 1e18;
    uint256 public constant totalSupply = MAX_SUPPLY;

    /// @notice Block in which the supply was minted: genesis happened exactly once.
    uint256 public immutable genesisBlock;
    /// @notice The distribution contract that received the entire supply at genesis.
    FairLaunch public immutable fairLaunch;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error InsufficientBalance();
    error InsufficientAllowance();
    error InvalidRecipient();

    /// @param merkleRoot the root of the FairLaunch allocation (frontend/scripts/fairlaunch.ts builds it).
    constructor(bytes32 merkleRoot) {
        genesisBlock = block.number;
        FairLaunch launch = new FairLaunch(IERC20Min(address(this)), merkleRoot);
        fairLaunch = launch;
        balanceOf[address(launch)] = MAX_SUPPLY; // the one and only issuance, forever
        emit Transfer(address(0), address(launch), MAX_SUPPLY);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) private {
        if (to == address(0) || to == address(this)) revert InvalidRecipient();
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = bal - amount;
            balanceOf[to] += amount; // cannot overflow: Σ balances == MAX_SUPPLY (A2)
        }
        emit Transfer(from, to, amount);
    }
}
