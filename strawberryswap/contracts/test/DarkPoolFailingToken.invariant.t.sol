// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {FailingTokenBase} from "./DarkPoolFailingToken.t.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {Math} from "../src/utils/Math.sol";
import {FailingToken} from "./mocks/FailingToken.sol";
import {MockSearcher} from "./mocks/Mocks.sol";

/// @dev Three people and three LPs go in, out and trade while WETH and DAI lose part of the pool's balance, freeze it and
///      come back, at random. It knows what everybody's notes are worth and counts what must never happen.
contract FailingTokenHandler is FailingTokenBase {
    address[3] people = [address(0x10), address(0x20), address(0x30)];
    address[3] lps = [address(0x40), address(0x50), address(0x60)];
    mapping(uint256 => mapping(address => uint256)) public notes; // by asset and owner
    MockSearcher searcher;

    uint256 public locked; // a way out that needed nothing but a token that works, and failed
    uint256 public robbed; // an LP was paid with what the notes needed
    uint256 public unfair; // whoever left took more than their fraction from the rest
    uint256 public joinedALoss; // somebody came in, or traded, while a token was short
    uint256 public deeper; // the hole of a token grew without its issuer
    // what happened
    uint256 public outs;
    uint256 public shortOuts;
    uint256 public owedOuts;
    uint256 public collected;
    uint256 public trades;
    uint256 public rebalances;

    constructor() {
        _deploy();
        searcher = new MockSearcher(t[0], t[1], address(p), address(treasury));
        for (uint256 i; i < 3; ++i) {
            join(lps[i], 100e18, 150_000e18);
            for (uint256 id; id < 3; ++id) _putIn(people[i], id, 50e18);
        }
    }

    function pool() external view returns (DarkPool) {
        return p;
    }

    /// What the notes are worth, what LPs are owed, what is missing.
    function books(uint256 id) external view returns (uint256 custody, uint256 sum, uint256 missing) {
        custody = _notes(id);
        for (uint256 i; i < 3; ++i) sum += notes[id][people[i]] + p.owed(id, lps[i]);
        missing = _hole(id);
    }

    // ---------------------------------------------------------------- the watch
    function _hole(uint256 id) internal view returns (uint256) {
        uint256 books_ = _reserve(id) + _notes(id);
        return books_ > _held(id) ? books_ - _held(id) : 0;
    }

    /// Only the token's issuer makes a hole or makes one deeper.
    modifier watched() {
        uint256[3] memory before = [_hole(0), _hole(1), _hole(2)];
        _;
        for (uint256 id; id < 3; ++id) if (_hole(id) > before[id]) ++deeper;
    }

    function _putIn(address who, uint256 id, uint256 amount) internal {
        deposit(who, id, amount);
        notes[id][who] += amount;
    }

    // ---------------------------------------------------------------- in
    function putIn(uint256 who, uint256 id, uint256 amount) external watched {
        (who, id, amount) = (who % 3, id % 3, bound(amount, 1, 1e23));
        bool short = _hole(id) > 0;
        try this.deposit(people[who], id, amount) {
            notes[id][people[who]] += amount;
            if (short) ++joinedALoss;
        } catch {}
    }

    function joinIn(uint256 who, uint256 amount) external watched {
        amount = bound(amount, 1e12, 1e21);
        bool short = _hole(0) + _hole(1) > 0;
        try this.join(lps[who % 3], amount, amount * 1_500) {
            if (short) ++joinedALoss;
        } catch {}
    }

    // ---------------------------------------------------------------- out
    function takeOut(uint256 who, uint256 id, uint256 amount) external watched {
        address a = people[who % 3];
        id = id % 3;
        if (notes[id][a] == 0) return;
        amount = bound(amount, 1, notes[id][a]);
        (uint256 held, uint256 all) = (_held(id), _notes(id));
        uint256 due = held < all ? amount * held / all : amount;
        try this.withdraw(a, id, amount) returns (uint256 paid) {
            notes[id][a] -= amount;
            if (paid != due) ++unfair;
            if (_held(id) * all < held * _notes(id)) ++unfair;
            held < all ? ++shortOuts : ++outs;
        } catch {
            if (due > 0 && !t[id].frozen(address(p))) ++locked;
        }
    }

    function leave(uint256 who, uint256 part) external watched {
        address a = lps[who % 3];
        uint256 had = p.shares(a);
        if (had == 0) return;
        part = bound(part, 1, had);
        uint256[2] memory due;
        uint256[2] memory owed;
        for (uint256 id; id < 2; ++id) {
            uint256 r = _reserve(id);
            uint256 left = _held(id) > _notes(id) ? _held(id) - _notes(id) : 0;
            (due[id], owed[id]) = (r * part / p.totalShares(), p.owed(id, a));
            if (left < r) due[id] = due[id] * left / r;
        }
        uint256[2] memory spare = [_held(0), _held(1)];
        for (uint256 id; id < 2; ++id) spare[id] = Math.min(spare[id], _notes(id)); // what is there for the notes
        vm.prank(a);
        try p.removeLiquidity(part, 0, 0, a) returns (uint256 a0, uint256 a1) {
            uint256[2] memory got = [a0, a1];
            for (uint256 id; id < 2; ++id) {
                uint256 later = p.owed(id, a) - owed[id];
                bool frozen = t[id].frozen(address(p));
                if (got[id] + later != due[id] || (frozen ? got[id] : later) != 0) ++unfair;
                if (_held(id) < spare[id]) ++robbed;
                if (later > 0) ++owedOuts;
            }
            ++outs;
        } catch {
            if (due[0] + due[1] > 0) ++locked;
        }
    }

    function collect(uint256 who, uint256 id) external watched {
        (address a, uint256 amount) = (lps[who % 3], p.owed(id = id % 2, lps[who % 3]));
        if (amount == 0) return;
        (uint256 held, uint256 all) = (_held(id), _notes(id));
        uint256 due = held < all ? amount * held / all : amount;
        vm.prank(a);
        try p.collect(id, a) returns (uint256 paid) {
            if (paid != due) ++unfair;
            ++collected;
        } catch {
            if (due > 0 && !t[id].frozen(address(p))) ++locked;
        }
    }

    /// The refund of an order: a batch in which nothing changes hands.
    function refund() external watched {
        try p.settleBatch(_oneIntentBatch(p, true, 0, 0)) {} catch { ++locked; }
    }

    // ---------------------------------------------------------------- trade
    function trade(uint256 who, bool sell0, uint256 amount) external watched {
        address a = people[who % 3];
        (uint256 in_, uint256 out_) = sell0 ? (0, 1) : (1, 0);
        if (notes[in_][a] < 1e6) return;
        amount = bound(amount, 1e6, notes[in_][a]);
        DarkPool.Batch memory b =
            _oneIntentBatch(p, sell0, amount, sell0 ? _quoteSell0(p, amount) : _quoteSell1(p, amount));
        bool short = _hole(0) + _hole(1) > 0;
        try p.settleBatch(b) {
            notes[in_][a] -= amount;
            notes[out_][a] += b.out0 + b.out1;
            ++trades;
            if (short) ++joinedALoss;
        } catch {}
    }

    /// The oracle moves, and somebody brings the pool to it, making up for a small hole if there is one.
    function rebalance(uint256 price) external watched {
        price = bound(price, 1_200e18, 1_900e18);
        oracle.set(price);
        (uint256 x, uint256 y) = p.effectiveReserves();
        uint256 xNew = Math.sqrt(x * y / price * WAD);
        t[0].mint(address(searcher), 1e30);
        t[1].mint(address(searcher), 1e30);
        uint256 yNew = (x * y + xNew - 1) / xNew;
        (uint256 out0, uint256 out1) = xNew < x ? (x - xNew, uint256(0)) : (uint256(0), y - yNew);
        searcher.configure(xNew < x ? _hole(0) : xNew - x + _hole(0), xNew < x ? yNew - y + _hole(1) : _hole(1), 0);
        try searcher.go(abi.encodeCall(p.flashRebalance, (out0, out1, address(searcher), ""))) {
            ++rebalances;
            if (_hole(0) + _hole(1) > 0) ++joinedALoss;
        } catch {}
    }

    // ---------------------------------------------------------------- what its issuer does to WETH or DAI
    /// A little, any part of it, or so much that what is left does not cover the notes.
    function destroy(uint256 id, uint256 amount, uint256 how) external {
        uint256 held = _held(id = id % 2);
        uint256 least = how % 3 == 2 ? held - Math.min(held, _notes(id)) : 0;
        t[id].destroy(address(p), bound(amount, least, how % 3 == 0 ? held / 1e6 : held));
    }

    function restore(uint256 id) external {
        t[id % 2].mint(address(p), _hole(id % 2));
    }

    function freeze(uint256 id, bool yes) external {
        t[id % 2].freeze(address(p), yes);
    }
}

/// @notice WETH and DAI fail at random moments and come back, and nobody is locked in, robbed or left with somebody else's loss.
contract DarkPoolFailingTokenInvariantTest is StdInvariant, FailingTokenBase {
    FailingTokenHandler h;

    function setUp() public {
        h = new FailingTokenHandler();
        bytes4[] memory s = new bytes4[](11);
        (s[0], s[1], s[2], s[3]) = (h.putIn.selector, h.joinIn.selector, h.takeOut.selector, h.leave.selector);
        (s[4], s[5], s[6], s[7]) = (h.collect.selector, h.refund.selector, h.trade.selector, h.rebalance.selector);
        (s[8], s[9], s[10]) = (h.destroy.selector, h.restore.selector, h.freeze.selector);
        targetSelector(FuzzSelector(address(h), s));
        targetContract(address(h));
    }

    function invariant_aFailingTokenHurtsOnlyWhoHasIt() public view {
        assertEq(h.locked(), 0, "locked in");
        assertEq(h.robbed(), 0, "an LP took what the notes needed");
        assertEq(h.unfair(), 0, "not their fraction");
        assertEq(h.joinedALoss(), 0, "somebody paid for a loss that was there before");
        assertEq(h.deeper(), 0, "the pool lost what its issuer did not take");
        for (uint256 id; id < 3; ++id) {
            (uint256 custody, uint256 sum, uint256 missing) = h.books(id);
            assertEq(custody, sum, "I4");
            if (id == BERRY) assertEq(missing, 0, "nothing ever happened to BERRY");
        }
    }

    /// The same walk, longer and always the same, to see that it gets everywhere.
    function test_theWalkGetsEverywhere() public {
        for (uint256 i; i < 3_000; ++i) {
            uint256[3] memory r;
            for (uint256 k; k < 3; ++k) r[k] = uint256(keccak256(abi.encode(i, k)));
            uint256 what = uint256(keccak256(abi.encode(i))) % 11;
            if (what == 0) h.putIn(r[0], r[1], r[2]);
            else if (what == 1) h.joinIn(r[0], r[1]);
            else if (what == 2) h.takeOut(r[0], r[1], r[2]);
            else if (what == 3) h.leave(r[0], r[1]);
            else if (what == 4) h.collect(r[0], r[1]);
            else if (what == 5) h.refund();
            else if (what == 6) h.trade(r[0], r[1] % 2 == 0, r[2]);
            else if (what == 7) h.rebalance(r[0]);
            else if (what == 8) h.destroy(r[0], r[1], r[2]);
            else if (what == 9) h.restore(r[0]);
            else h.freeze(r[0], r[1] % 2 == 0);
        }
        invariant_aFailingTokenHurtsOnlyWhoHasIt();
        uint256[6] memory n = [h.outs(), h.shortOuts(), h.owedOuts(), h.collected(), h.trades(), h.rebalances()];
        string[6] memory what_ = ["paid in full", "paid a fraction", "owed to an LP", "collected", "trades", "rebalances"];
        for (uint256 i; i < 6; ++i) {
            emit log_named_uint(what_[i], n[i]);
            assertGt(n[i], 20, what_[i]);
        }
    }
}
