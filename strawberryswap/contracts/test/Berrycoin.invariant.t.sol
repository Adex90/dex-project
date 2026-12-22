// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../src/tokens/FairLaunch.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

/// @dev Random-walk handler over the fair launch and the token: claims (genuine, repeated, redirected, inflated), public
///      transfers and allowances, tokens sent back to FairLaunch, time passing, and the burn. Calls that must fail are
///      counted when they succeed, so the invariants can say they never did.
contract BerryHandler is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    Berrycoin public berry;
    FairLaunch public launch;
    address[] public actors; // actors[i] is allocation i's account
    uint256[] public amounts;
    bytes32[] internal tree;

    uint256 public ghostClaimed; // paid by claims
    uint256 public ghostBurned; // sent to DEAD by the burn
    uint256 public ghostReturned; // sent back to FairLaunch by holders
    mapping(uint256 => uint256) public paidCount; // per allocation: must stay <= 1
    uint256 public forbiddenSucceeded; // must stay 0: a claim after the window, a forged claim, a burn during the window
    uint256 public claims;
    uint256 public burns;

    constructor(Berrycoin b, address[] memory a, uint256[] memory m) {
        berry = b;
        launch = b.fairLaunch();
        actors = a;
        amounts = m;
        tree = MerkleBuilder.leaves(a, m);
    }

    function _actor(uint256 s) internal view returns (address) {
        return actors[s % actors.length];
    }

    /// A genuine claim of allocation `seed`, submitted by anyone: pays once, within the window.
    function claim(uint256 seed, uint256 submitterSeed) external {
        uint256 i = seed % actors.length;
        bool open = block.timestamp < launch.claimDeadline();
        bool fresh = !launch.isClaimed(i);
        bytes32[] memory p = MerkleBuilder.proof(tree, i);
        vm.prank(_actor(submitterSeed));
        try launch.claim(i, actors[i], amounts[i], p) {
            if (!open || !fresh) forbiddenSucceeded++;
            ghostClaimed += amounts[i];
            paidCount[i]++;
            claims++;
        } catch {}
    }

    /// A claim with one field changed (the account, the amount or the index): never pays.
    function forgedClaim(uint256 seed, uint256 how, uint256 delta) external {
        uint256 i = seed % actors.length;
        address account = actors[i];
        uint256 amount = amounts[i];
        uint256 index = i;
        delta = bound(delta, 1, type(uint128).max);
        if (how % 3 == 0) account = address(uint160(account) ^ uint160(delta));
        else if (how % 3 == 1) amount = amount + delta;
        else index = i + delta;
        bytes32[] memory p = MerkleBuilder.proof(tree, i);
        try launch.claim(index, account, amount, p) {
            forbiddenSucceeded++;
        } catch {}
    }

    function transfer(uint256 fromSeed, uint256 toSeed, uint256 amt) external {
        address from = _actor(fromSeed);
        amt = bound(amt, 0, berry.balanceOf(from));
        vm.prank(from);
        berry.transfer(_actor(toSeed), amt);
    }

    function approveAndPull(uint256 ownerSeed, uint256 spenderSeed, uint256 allowed, uint256 amt) external {
        address owner = _actor(ownerSeed);
        address spender = _actor(spenderSeed);
        allowed = bound(allowed, 0, berry.balanceOf(owner));
        vm.prank(owner);
        berry.approve(spender, allowed);
        amt = bound(amt, 0, allowed);
        vm.prank(spender);
        berry.transferFrom(owner, spender, amt);
    }

    function returnToFairLaunch(uint256 seed, uint256 amt) external {
        address from = _actor(seed);
        amt = bound(amt, 0, berry.balanceOf(from));
        vm.prank(from);
        berry.transfer(address(launch), amt);
        ghostReturned += amt;
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 30 days));
    }

    function burn() external {
        bool open = block.timestamp < launch.claimDeadline();
        uint256 held = berry.balanceOf(address(launch));
        try launch.burnUnclaimed() {
            if (open) forbiddenSucceeded++;
            ghostBurned += held;
            burns++;
        } catch {}
    }
}

contract BerrycoinInvariantTest is StdInvariant, Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    Berrycoin berry;
    FairLaunch launch;
    BerryHandler handler;
    address[] actors;
    uint256[] amounts;

    function setUp() public {
        // Seven allocations (an odd number) worth 6,300,000 BERRY: the other 14,700,000 are never allocated.
        for (uint256 i; i < 7; ++i) {
            actors.push(address(uint160(0xA000 + i)));
            amounts.push((i + 1) * 300_000e18);
        }
        berry = new Berrycoin(MerkleBuilder.root(MerkleBuilder.leaves(actors, amounts)));
        launch = berry.fairLaunch();
        handler = new BerryHandler(berry, actors, amounts);
        targetContract(address(handler));
    }

    /// THE THEOREM: whatever the sequence of calls, every token is in exactly one place, and the total never changes.
    function invariant_supplyConservation() public view {
        uint256 sum = berry.balanceOf(address(launch)) + berry.balanceOf(DEAD);
        for (uint256 i; i < actors.length; ++i) sum += berry.balanceOf(actors[i]);
        assertEq(sum, berry.MAX_SUPPLY());
        assertEq(berry.totalSupply(), berry.MAX_SUPPLY());
    }

    /// FairLaunch holds the supply, less what claims paid and the burn destroyed, plus what holders sent back.
    function invariant_fairLaunchLedgerMatchesGhost() public view {
        assertEq(
            berry.balanceOf(address(launch)),
            berry.MAX_SUPPLY() + handler.ghostReturned() - handler.ghostClaimed() - handler.ghostBurned()
        );
        assertEq(berry.balanceOf(DEAD), handler.ghostBurned(), "only the burn reaches the burn address");
    }

    /// No allocation was ever paid twice, and the claims paid no more than was allocated.
    function invariant_eachAllocationPaysAtMostOnce() public view {
        uint256 allocated;
        for (uint256 i; i < actors.length; ++i) {
            assertLe(handler.paidCount(i), 1);
            assertEq(launch.isClaimed(i), handler.paidCount(i) == 1);
            allocated += amounts[i];
        }
        assertLe(handler.ghostClaimed(), allocated);
    }

    /// No claim after the window, no forged claim and no burn during the window ever succeeded.
    function invariant_noForbiddenCallSucceeded() public view {
        assertEq(handler.forbiddenSucceeded(), 0);
    }
}
