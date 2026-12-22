// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../src/tokens/FairLaunch.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {MerkleBuilder} from "./utils/MerkleBuilder.sol";

/// @notice Unit and fuzz tests for Berrycoin and its FairLaunch. The theorems under test (Berrycoin's header):
///          A1  the supply is minted once, to FairLaunch, and nothing can mint or burn;
///          A2  Σ balanceOf == MAX_SUPPLY at every point;
///          A3  FairLaunch pays each allocation of its fixed Merkle tree to the account it names, once, during the 90-day
///              window, and afterwards sends the rest to 0x…dEaD, where it stays.
contract BerrycoinTest is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    Berrycoin berry;
    FairLaunch launch;

    // The allocation: five entries, so the tree has an odd node at two levels (5 → 3 → 2 → 1).
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA201);
    address dave = address(0xDA7E);
    address erin = address(0xE217);
    address mallory = address(0xBAD);
    address[] accounts;
    uint256[] amounts;
    bytes32[] tree;
    uint256 allocated;

    function setUp() public {
        address[5] memory who = [alice, bob, carol, dave, erin];
        uint256[5] memory much = [uint256(1_000e18), 2_500e18, 12_345.678e18, 1, 4_000_000e18];
        for (uint256 i; i < who.length; ++i) {
            accounts.push(who[i]);
            amounts.push(much[i]);
            allocated += much[i];
        }
        tree = MerkleBuilder.leaves(accounts, amounts);
        berry = new Berrycoin(MerkleBuilder.root(tree));
        launch = berry.fairLaunch();
    }

    // ------------------------------------------------------------------ helpers
    function _proof(uint256 i) internal view returns (bytes32[] memory) {
        return MerkleBuilder.proof(tree, i);
    }

    function _claim(uint256 i) internal {
        launch.claim(i, accounts[i], amounts[i], _proof(i));
    }

    function _holders() internal view returns (uint256 s) {
        for (uint256 i; i < accounts.length; ++i) s += berry.balanceOf(accounts[i]);
        s += berry.balanceOf(mallory) + berry.balanceOf(address(launch)) + berry.balanceOf(DEAD)
            + berry.balanceOf(address(this));
    }

    function _assertConserved() internal view {
        assertEq(_holders(), berry.MAX_SUPPLY(), "A2: sum(balances) == MAX_SUPPLY");
        assertEq(berry.totalSupply(), berry.MAX_SUPPLY());
    }

    // ------------------------------------------------------------------ A1: genesis
    function test_genesisMintsTheEntireSupplyToFairLaunch() public view {
        assertEq(berry.MAX_SUPPLY(), 21_000_000e18);
        assertEq(berry.totalSupply(), berry.MAX_SUPPLY());
        assertEq(berry.genesisBlock(), block.number);
        assertEq(berry.balanceOf(address(launch)), berry.MAX_SUPPLY(), "no wallet ever holds the supply");
        assertEq(address(launch.token()), address(berry));
        assertEq(launch.merkleRoot(), MerkleBuilder.root(tree));
        assertEq(launch.claimDeadline(), block.timestamp + 90 days);
        assertEq(launch.CLAIM_WINDOW(), 90 days);
        assertEq(launch.BURN_ADDRESS(), DEAD);
        assertEq(berry.decimals(), 18);
        assertEq(berry.symbol(), "BERRY");
        _assertConserved();
    }

    function test_genesisEmitsOneMintToFairLaunch() public {
        bytes32 root = MerkleBuilder.root(tree);
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address expectedLaunch = vm.computeCreateAddress(next, 1); // the first contract Berrycoin creates
        vm.expectEmit(true, true, false, true, next);
        emit Berrycoin.Transfer(address(0), expectedLaunch, 21_000_000e18);
        Berrycoin b = new Berrycoin(root);
        assertEq(address(b), next);
        assertEq(address(b.fairLaunch()), expectedLaunch);
    }

    function test_aZeroRootIsRefused() public {
        vm.expectRevert(FairLaunch.ZeroRoot.selector);
        new Berrycoin(bytes32(0));
    }

    function test_fairLaunchRefusesAZeroToken() public {
        vm.expectRevert(FairLaunch.ZeroAddress.selector);
        new FairLaunch(IERC20Min(address(0)), bytes32(uint256(1)));
    }

    function test_noMintBurnOwnerUpgradeOrShieldedEntrypointsExist() public {
        // Selectors that would be an issuance, admin, upgrade or second-domain path. Neither contract has a fallback, so
        // every unknown selector reverts and each low-level call must fail.
        bytes[12] memory calls = [
            abi.encodeWithSignature("mint(address,uint256)", alice, 1),
            abi.encodeWithSignature("mint(uint256)", 1),
            abi.encodeWithSignature("burn(uint256)", 1),
            abi.encodeWithSignature("burnFrom(address,uint256)", alice, 1),
            abi.encodeWithSignature("owner()"),
            abi.encodeWithSignature("transferOwnership(address)", alice),
            abi.encodeWithSignature("upgradeTo(address)", alice),
            abi.encodeWithSignature("setMinter(address)", alice),
            abi.encodeWithSignature("setMerkleRoot(bytes32)", bytes32(uint256(1))),
            abi.encodeWithSignature("withdraw(address,uint256)", alice, 1),
            abi.encodeWithSignature("shield(uint256,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))"),
            abi.encodeWithSignature("unshield(uint256,address,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))")
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok,) = address(berry).call(calls[i]);
            assertFalse(ok, "forbidden entrypoint exists on Berrycoin");
            (ok,) = address(launch).call(calls[i]);
            assertFalse(ok, "forbidden entrypoint exists on FairLaunch");
        }
        (bool ok2,) = address(berry).call{value: 0}("");
        assertFalse(ok2, "no receive/fallback");
        (ok2,) = address(launch).call{value: 0}("");
        assertFalse(ok2, "no receive/fallback");
    }

    // ------------------------------------------------------------------ A3: claims
    function test_aClaimPaysTheAllocatedAccount() public {
        vm.expectEmit(true, true, false, true, address(launch));
        emit FairLaunch.Claimed(2, carol, amounts[2]);
        vm.prank(mallory); // anyone may submit it: the tokens still go to carol
        _claim(2);
        assertEq(berry.balanceOf(carol), amounts[2]);
        assertEq(berry.balanceOf(mallory), 0);
        assertTrue(launch.isClaimed(2));
        assertEq(berry.balanceOf(address(launch)), berry.MAX_SUPPLY() - amounts[2]);
        _assertConserved();
    }

    function test_everyAllocationIsClaimableAndOnlyItsBitIsSet() public {
        for (uint256 i; i < accounts.length; ++i) {
            for (uint256 j; j < accounts.length; ++j) assertEq(launch.isClaimed(j), j < i);
            _claim(i);
            assertEq(berry.balanceOf(accounts[i]), amounts[i]);
        }
        assertEq(berry.balanceOf(address(launch)), berry.MAX_SUPPLY() - allocated);
        _assertConserved();
    }

    function test_anAllocationIsPaidOnce() public {
        _claim(0);
        vm.expectRevert(FairLaunch.AlreadyClaimed.selector);
        _claim(0);
        assertEq(berry.balanceOf(alice), amounts[0]);
    }

    function test_theProofBindsTheAccountTheAmountAndTheIndex() public {
        bytes32[] memory p = _proof(1);
        vm.startPrank(mallory);
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(1, mallory, amounts[1], p); // redirected
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(1, bob, amounts[1] + 1, p); // inflated
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(1, bob, amounts[1] - 1, p); // and not a partial claim either
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(0, bob, amounts[1], p); // another index
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(1, bob, amounts[1], _proof(0)); // another allocation's proof
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(1, bob, amounts[1], new bytes32[](0));
        vm.stopPrank();
        assertFalse(launch.isClaimed(0) || launch.isClaimed(1));
        _assertConserved();
    }

    function testFuzz_aTamperedProofFails(uint256 which, uint256 element, bytes32 junk) public {
        which = bound(which, 0, accounts.length - 1);
        bytes32[] memory p = _proof(which);
        vm.assume(p.length > 0);
        element = bound(element, 0, p.length - 1);
        vm.assume(junk != p[element]);
        p[element] = junk;
        vm.expectRevert(FairLaunch.InvalidProof.selector);
        launch.claim(which, accounts[which], amounts[which], p);
    }

    function test_aClaimInTheLastSecondOfTheWindowIsPaid() public {
        vm.warp(launch.claimDeadline() - 1);
        _claim(4);
        assertEq(berry.balanceOf(erin), amounts[4]);
    }

    function test_noClaimFromTheDeadlineOn() public {
        vm.warp(launch.claimDeadline());
        vm.expectRevert(FairLaunch.ClaimWindowClosed.selector);
        _claim(0);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(FairLaunch.ClaimWindowClosed.selector);
        _claim(0);
    }

    // ------------------------------------------------------------------ A3: the burn
    function test_nothingBurnsDuringTheWindow() public {
        vm.expectRevert(FairLaunch.ClaimWindowOpen.selector);
        launch.burnUnclaimed();
        vm.warp(launch.claimDeadline() - 1);
        vm.expectRevert(FairLaunch.ClaimWindowOpen.selector);
        launch.burnUnclaimed();
    }

    function test_afterTheWindowTheRemainderIsBurnedByAnyone() public {
        _claim(0);
        _claim(4);
        uint256 remainder = berry.MAX_SUPPLY() - amounts[0] - amounts[4];
        vm.warp(launch.claimDeadline());
        vm.expectEmit(false, false, false, true, address(launch));
        emit FairLaunch.Burned(remainder);
        vm.prank(mallory);
        launch.burnUnclaimed();
        assertEq(berry.balanceOf(DEAD), remainder, "unclaimed and unallocated BERRY are burned");
        assertEq(berry.balanceOf(address(launch)), 0);
        assertEq(berry.balanceOf(mallory), 0);
        assertEq(berry.balanceOf(alice) + berry.balanceOf(erin) + berry.balanceOf(DEAD), berry.MAX_SUPPLY());
        _assertConserved();

        vm.expectRevert(FairLaunch.NothingToBurn.selector);
        launch.burnUnclaimed();
        vm.expectRevert(FairLaunch.ClaimWindowClosed.selector);
        _claim(1); // bob missed the window: his allocation went with the rest
    }

    function test_tokensSentToFairLaunchLaterAreBurnedToo() public {
        _claim(0);
        vm.warp(launch.claimDeadline());
        launch.burnUnclaimed();
        vm.prank(alice);
        berry.transfer(address(launch), 10e18);
        launch.burnUnclaimed();
        assertEq(berry.balanceOf(DEAD), berry.MAX_SUPPLY() - amounts[0] + 10e18);
        _assertConserved();
    }

    // ------------------------------------------------------------------ allocations of any shape
    /// Random allocations (1 to 40 entries, any amounts that fit the supply), claimed in a random order by random
    /// submitters: each account receives exactly its amount, each allocation pays once, the rest burns.
    function testFuzz_anyAllocationPaysEachAccountItsAmountOnce(uint256 seed, uint8 size) public {
        uint256 n = bound(size, 1, 40);
        address[] memory who = new address[](n);
        uint256[] memory much = new uint256[](n);
        uint256 total;
        for (uint256 i; i < n; ++i) {
            who[i] = address(uint160(uint256(keccak256(abi.encode(seed, "account", i))) | 1 << 159)); // distinct, nonzero
            much[i] = bound(uint256(keccak256(abi.encode(seed, "amount", i))), 1, 21_000_000e18 / n);
            total += much[i];
        }
        bytes32[] memory lv = MerkleBuilder.leaves(who, much);
        Berrycoin b = new Berrycoin(MerkleBuilder.root(lv));
        FairLaunch fl = b.fairLaunch();
        for (uint256 k; k < n; ++k) {
            // A permutation when gcd(7, n) = 1; otherwise some indices repeat (and must be refused) and others are
            // left for the sweep below: both are exercised.
            uint256 i = (k * 7 + seed % n) % n;
            bool done = fl.isClaimed(i);
            bytes32[] memory p = MerkleBuilder.proof(lv, i);
            vm.prank(address(uint160(uint256(keccak256(abi.encode(seed, "submitter", k))))));
            if (done) vm.expectRevert(FairLaunch.AlreadyClaimed.selector);
            fl.claim(i, who[i], much[i], p);
        }
        uint256 paid;
        for (uint256 i; i < n; ++i) {
            if (fl.isClaimed(i)) {
                assertEq(b.balanceOf(who[i]), much[i]);
                paid += much[i];
            } else {
                assertEq(b.balanceOf(who[i]), 0);
                fl.claim(i, who[i], much[i], MerkleBuilder.proof(lv, i));
                paid += much[i];
            }
        }
        assertEq(paid, total);
        assertEq(b.balanceOf(address(fl)), b.MAX_SUPPLY() - total);
        vm.warp(fl.claimDeadline());
        if (total < b.MAX_SUPPLY()) {
            fl.burnUnclaimed();
            assertEq(b.balanceOf(DEAD), b.MAX_SUPPLY() - total);
        }
    }

    /// The claimed-bit map packs 256 allocations per slot: allocations on both sides of a word boundary are independent.
    function test_claimedBitsAcrossAWordBoundary() public {
        uint256 n = 300;
        address[] memory who = new address[](n);
        uint256[] memory much = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            who[i] = address(uint160(0x10000 + i));
            much[i] = 1e18 + i;
        }
        bytes32[] memory lv = MerkleBuilder.leaves(who, much);
        Berrycoin b = new Berrycoin(MerkleBuilder.root(lv));
        FairLaunch fl = b.fairLaunch();
        uint256[4] memory picks = [uint256(255), 256, 0, 299];
        for (uint256 k; k < picks.length; ++k) {
            uint256 i = picks[k];
            fl.claim(i, who[i], much[i], MerkleBuilder.proof(lv, i));
            assertEq(b.balanceOf(who[i]), much[i]);
        }
        for (uint256 i; i < n; ++i) {
            assertEq(fl.isClaimed(i), i == 255 || i == 256 || i == 0 || i == 299);
        }
    }

    function test_aSingleAllocationTreeIsItsLeaf() public {
        address[] memory who = new address[](1);
        uint256[] memory much = new uint256[](1);
        who[0] = alice;
        much[0] = 21_000_000e18; // the whole supply: nothing is left to burn
        bytes32[] memory lv = MerkleBuilder.leaves(who, much);
        assertEq(MerkleBuilder.root(lv), FairLaunch(address(launch)).leaf(0, alice, 21_000_000e18));
        Berrycoin b = new Berrycoin(MerkleBuilder.root(lv));
        FairLaunch fl = b.fairLaunch();
        fl.claim(0, alice, 21_000_000e18, new bytes32[](0));
        assertEq(b.balanceOf(alice), b.MAX_SUPPLY());
        vm.warp(fl.claimDeadline());
        vm.expectRevert(FairLaunch.NothingToBurn.selector);
        fl.burnUnclaimed();
    }

    // ------------------------------------------------------------------ the ERC-20
    function testFuzz_transfersConserveSupply(uint256 amount, uint8 fromIdx, uint8 toIdx) public {
        for (uint256 i; i < accounts.length; ++i) _claim(i);
        address from = accounts[fromIdx % accounts.length];
        address to = accounts[toIdx % accounts.length];
        amount = bound(amount, 0, berry.balanceOf(from));
        uint256 before = berry.balanceOf(from) + (from == to ? 0 : berry.balanceOf(to));
        vm.prank(from);
        assertTrue(berry.transfer(to, amount));
        assertEq(berry.balanceOf(from) + (from == to ? 0 : berry.balanceOf(to)), before);
        _assertConserved();
    }

    function testFuzz_transferMoreThanBalanceReverts(uint256 extra) public {
        _claim(0);
        extra = bound(extra, 1, type(uint128).max);
        uint256 tooMuch = berry.balanceOf(alice) + extra;
        vm.prank(alice);
        vm.expectRevert(Berrycoin.InsufficientBalance.selector);
        berry.transfer(bob, tooMuch);
    }

    function test_cannotTransferToZeroOrToTheToken() public {
        _claim(0);
        vm.startPrank(alice);
        vm.expectRevert(Berrycoin.InvalidRecipient.selector);
        berry.transfer(address(0), 1);
        vm.expectRevert(Berrycoin.InvalidRecipient.selector);
        berry.transfer(address(berry), 1);
        vm.stopPrank();
    }

    function testFuzz_transferFromHonoursAllowance(uint256 allowed, uint256 amount) public {
        _claim(0);
        allowed = bound(allowed, 0, amounts[0]);
        vm.expectEmit(true, true, false, true, address(berry));
        emit Berrycoin.Approval(alice, bob, allowed);
        vm.prank(alice);
        berry.approve(bob, allowed);
        amount = bound(amount, 0, amounts[0]);
        vm.prank(bob);
        if (amount > allowed) {
            vm.expectRevert(Berrycoin.InsufficientAllowance.selector);
            berry.transferFrom(alice, bob, amount);
        } else {
            berry.transferFrom(alice, bob, amount);
            assertEq(berry.allowance(alice, bob), allowed - amount);
            assertEq(berry.balanceOf(bob), amount);
        }
        _assertConserved();
    }

    function test_anUnlimitedAllowanceIsNeverSpentDown() public {
        _claim(0);
        vm.prank(alice);
        berry.approve(bob, type(uint256).max);
        vm.prank(bob);
        berry.transferFrom(alice, carol, 400e18);
        assertEq(berry.allowance(alice, bob), type(uint256).max);
        assertEq(berry.balanceOf(carol), 400e18);
    }
}
