// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SecurityBase} from "./security/SecurityBase.sol";
import {MockChainlink, MockERC20, MockSearcher} from "./mocks/Mocks.sol";
import {SwitchVerifier} from "./ZkPriceFeed.t.sol";
import {ZkPriceFeed} from "../src/oracle/ZkPriceFeed.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {IZKDecoOracle} from "../src/interfaces/IZKDecoOracle.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";

/// @dev A feed as mainnet's: ETH in DAI, and none while Chainlink has DAI more than 2 % away from a dollar.
abstract contract QuoteBase is Test {
    bytes32 constant PROVIDER = keccak256("test provider");
    bytes32 constant QUERY = keccak256("test ETHDAI query");
    uint256 constant T = 1_798_800_000; // 2027-01-01T00:00:00Z
    uint256 constant BAND = 200;
    uint256 constant AGE = 25 hours;

    MockChainlink chainlink;
    ZkPriceFeed feed;

    function _quoteConfig() internal returns (ZkPriceFeed.Config memory) {
        return ZkPriceFeed.Config({
            verifier: new SwitchVerifier(),
            providerId: PROVIDER,
            queryCommitment: QUERY,
            maxSubmissionDelay: 30,
            minPrice: 100e18,
            maxPrice: 100_000e18,
            quoteFeed: chainlink,
            quoteBandBps: BAND,
            quoteMaxAge: AGE
        });
    }

    function _deployFeed() internal {
        vm.warp(T);
        chainlink = new MockChainlink("DAI / USD");
        feed = new ZkPriceFeed(_quoteConfig());
    }

    function _push(uint256 price) internal {
        feed.submit(IZKDecoOracle.Attestation(PROVIDER, QUERY, price, uint64(block.timestamp)), hex"01");
    }

    /// Every way in which Chainlink's feed can leave the coin without a dollar to its name.
    uint256 constant WAYS = 12;

    function _break(uint256 way) internal returns (string memory) {
        uint256 at = block.timestamp;
        if (way < 5) chainlink.fail(MockChainlink.Way(way + 1));
        else if (way == 5) chainlink.set(0.98e8 - 1, at);
        else if (way == 6) chainlink.set(1.02e8 + 1, at);
        else if (way == 7) chainlink.set(0, at);
        else if (way == 8) chainlink.set(-1e8, at);
        else if (way == 9) chainlink.set(1e8, at - AGE - 1);
        else if (way == 10) chainlink.set(1e8, at + 1);
        else chainlink.set(1e8, 0); // a round without an answer yet
        return [
            "reverts", "answers short", "answers nothing", "burns its gas", "", "too low", "too high", "zero", "negative",
            "too old", "from the future", "no answer yet"
        ][way];
    }
}

/// @notice The rules of ZkPriceFeed about its quote asset, one by one.
contract ZkPriceFeedQuoteTest is QuoteBase {
    function setUp() public {
        _deployFeed();
        _push(1_500e18);
    }

    function deploy(ZkPriceFeed.Config memory c) external returns (ZkPriceFeed) {
        return new ZkPriceFeed(c);
    }

    function _isRefused(ZkPriceFeed.Config memory c, bytes4 why) internal {
        vm.expectRevert(why);
        new ZkPriceFeed(c);
    }

    function test_constructor_rejectsSettingsThatCannotWork() public {
        ZkPriceFeed.Config memory c = _quoteConfig();
        c.quoteBandBps = 0;
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        c.quoteBandBps = 1_001;
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        c.quoteBandBps = BAND;
        c.quoteMaxAge = 1 hours - 1; // "25", in hours
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        c.quoteMaxAge = 7 days + 1; // in milliseconds
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        c.quoteMaxAge = AGE;
        chainlink.setDecimals(18); // a price in ETH
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        chainlink.setDecimals(8);
        c.quoteFeed = IChainlinkFeed(makeAddr("nobody"));
        vm.expectRevert();
        new ZkPriceFeed(c);

        // A test token has no feed, and then nothing else either: half of the settings is a mistake.
        c.quoteFeed = IChainlinkFeed(address(0));
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        c.quoteBandBps = 0;
        _isRefused(c, ZkPriceFeed.BadConfig.selector);
        (c.quoteBandBps, c.quoteMaxAge) = (BAND, 0);
        _isRefused(c, ZkPriceFeed.BadConfig.selector);

        // The extremes that are allowed.
        c.quoteFeed = chainlink;
        (c.quoteBandBps, c.quoteMaxAge) = (1, 1 hours);
        new ZkPriceFeed(c);
        (c.quoteBandBps, c.quoteMaxAge) = (1_000, 7 days);
        ZkPriceFeed f = new ZkPriceFeed(c);
        assertEq(address(f.quoteFeed()), address(chainlink));
        assertEq(f.quoteBandBps(), 1_000);
        assertEq(f.quoteMaxAge(), 7 days);
    }

    /// The feed of another coin, or of this one on a bad day, stops the deployment: later nothing could be changed.
    function test_constructor_needsACoinThatIsWorthADollar() public {
        ZkPriceFeed.Config memory c = _quoteConfig();
        for (uint256 way; way < WAYS; ++way) {
            if (way == 4) continue; // it works: see test_theRestOfTheAnswerDoesNotMatter
            _break(way);
            vm.expectRevert(ZkPriceFeed.QuoteNotADollar.selector);
            this.deploy{gas: 8_000_000}(c); // one of the ways takes all the gas that there is
        }
        chainlink.set(1_515e8, block.timestamp); // ETH / USD
        _isRefused(c, ZkPriceFeed.QuoteNotADollar.selector);
        chainlink.set(1e8, block.timestamp);
        new ZkPriceFeed(c);
    }

    function test_aTestTokenIsNotChecked() public {
        ZkPriceFeed.Config memory c = _quoteConfig();
        (c.quoteFeed, c.quoteBandBps, c.quoteMaxAge) = (IChainlinkFeed(address(0)), 0, 0);
        feed = new ZkPriceFeed(c);
        assertTrue(feed.quoteOk());
        _push(1_500e18);
        chainlink.set(0, 0);
        (uint256 price, uint64 at) = feed.latestVerifiedPrice();
        assertEq(price, 1_500e18);
        assertEq(at, T);
    }

    function test_theBandIsTwoPercentToTheLastUnit() public {
        int256[5] memory inside = [int256(0.98e8), 0.99e8, 1e8, 1.01e8, 1.02e8];
        for (uint256 i; i < 5; ++i) {
            chainlink.set(inside[i], T);
            assertTrue(feed.quoteOk());
            (uint256 price, uint64 at) = feed.latestVerifiedPrice();
            assertEq(price, 1_500e18, "the price is the notaries', whatever Chainlink says inside the band");
            assertEq(at, T);
        }
        chainlink.set(0.98e8 - 1, T);
        assertFalse(feed.quoteOk());
        chainlink.set(1.02e8 + 1, T);
        assertFalse(feed.quoteOk());
    }

    function test_itsPriceMayBeSoOldAndNoMore() public {
        vm.warp(T + AGE);
        assertTrue(feed.quoteOk());
        vm.warp(T + AGE + 1);
        assertFalse(feed.quoteOk());
        chainlink.set(1e8, T + AGE + 1);
        assertTrue(feed.quoteOk());
    }

    /// No price while it fails, whatever the way, and never a revert. It comes back by itself.
    function test_thereIsNoPriceWhileTheCheckFails() public {
        for (uint256 way; way < WAYS; ++way) {
            if (way == 4) continue;
            string memory why = _break(way);
            assertFalse(feed.quoteOk(), why);
            (uint256 price, uint64 at) = feed.latestVerifiedPrice{gas: 1_000_000}();
            assertEq(price, 0, why);
            assertEq(at, 0, why);
            (price, at) = feed.lastObservation();
            assertEq(price, 1_500e18, "what was pushed is still there");
            assertEq(at, T);
            chainlink.set(1e8, T);
            (price, at) = feed.latestVerifiedPrice();
            assertEq(price, 1_500e18, "and it is back without another push");
            assertEq(at, T);
        }
    }

    /// Only the answer and its time are read: what else is in a round does not matter, nor what comes after it.
    function test_theRestOfTheAnswerDoesNotMatter() public {
        chainlink.fail(MockChainlink.Way.LONG_ROUNDS);
        assertTrue(feed.quoteOk());
        chainlink.fail(MockChainlink.Way.FLOODS);
        (uint256 price, uint64 at) = feed.latestVerifiedPrice{gas: 1_000_000}();
        assertEq(price, 1_500e18);
        assertEq(at, T);
    }

    /// Relaying goes on being anybody's right. A relayer asks `lastObservation` what is new, and `quoteOk` whether it is any use.
    function test_pricesAreTakenWhileTheCheckFails() public {
        chainlink.set(0.9e8, T);
        vm.warp(T + 15);
        _push(1_501e18);
        (uint256 price, uint64 at) = feed.latestVerifiedPrice();
        assertEq(price, 0);
        assertEq(at, 0);
        (price, at) = feed.lastObservation();
        assertEq(price, 1_501e18);
        assertEq(at, T + 15);
        vm.expectRevert(abi.encodeWithSelector(ZkPriceFeed.NotNewer.selector, T + 15, T + 15));
        _push(1_502e18);
        chainlink.set(1e8, T + 15);
        (price, at) = feed.latestVerifiedPrice();
        assertEq(price, 1_501e18);
    }

    /// Any answer at any time, any settings: exactly the rule, and never a revert.
    function testFuzz_theRule(int256 usd, uint256 at, uint256 now_, uint256 band, uint256 age, bool near) public {
        band = bound(band, 1, 1_000);
        age = bound(age, 1 hours, 7 days);
        ZkPriceFeed.Config memory c = _quoteConfig();
        (c.quoteBandBps, c.quoteMaxAge) = (band, age);
        feed = new ZkPriceFeed(c);
        now_ = bound(now_, T, T + 3650 days);
        if (near) {
            usd = bound(usd, 0.89e8, 1.11e8);
            at = bound(at, now_ - 8 days, now_ + 10);
        }
        vm.warp(now_);
        _push(1_500e18);
        chainlink.set(usd, at);
        bool ok = usd >= 0 && usd <= 2e8 && at <= now_ && now_ - at <= age;
        if (ok) {
            uint256 off = usd > 1e8 ? uint256(usd) - 1e8 : 1e8 - uint256(usd);
            ok = off * 10_000 <= 1e8 * band; // the price service's own words: oracle/src/sources.rs
        }
        assertEq(feed.quoteOk(), ok);
        (uint256 price, uint64 observedAt) = feed.latestVerifiedPrice();
        assertEq(price, ok ? 1_500e18 : 0);
        assertEq(observedAt, ok ? now_ : 0);
    }
}

/// @notice The same with the real pool, which knows nothing of it: trading stops at once, and nothing stays in.
contract ZkPriceFeedQuotePoolTest is QuoteBase, SecurityBase {
    uint256 constant GAS = 32_000_000; // of a transaction: one of the ways takes all the gas that it is given

    DarkPool p;
    MockSearcher searcher;

    function setUp() public {
        _deployFeed();
        _tokens();
        p = new DarkPool(
            IERC20Min(address(t0)), IERC20Min(address(t1)), IERC20Min(address(new MockERC20("BERRY"))), 330e18, 495_000e18,
            IZKVerifier(address(acceptAll)), IZKVerifier(address(acceptAll)), IPoseidonHasher(address(hasher)), feed,
            ITreasury(address(treasury)), N
        );
        _addLiq(p, lp, 330e18, 495_000e18);
        searcher = new MockSearcher(IERC20Min(address(t0)), IERC20Min(address(t1)), address(p), address(treasury));
        t0.mint(address(searcher), 1_000e18);
        t1.mint(address(searcher), 1_000_000e18);
        for (uint256 id; id < 2; ++id) {
            MockERC20 token = id == 0 ? t0 : t1;
            token.mint(victim, 100e18);
            vm.startPrank(victim);
            token.approve(address(p), 100e18);
            p.depositNote(id, 100e18, _js(p));
            vm.stopPrank();
        }
        _price(1_500e18);
    }

    function _price(uint256 price) internal {
        oracle.set(price); // what the helpers put into a batch
        _push(price);
    }

    function _trade() internal {
        p.settleBatch(_oneIntentBatch(p, true, 1e18, _quoteSell0(p, 1e18)));
    }

    /// Nothing that moves value through a price: neither a batch with a swap nor a rebalance.
    function _nobodyTrades(string memory why) internal {
        DarkPool.Batch memory b = _oneIntentBatch(p, true, 1e18, _quoteSell0(p, 1e18));
        vm.expectRevert(DarkPool.StaleOracle.selector);
        p.settleBatch{gas: GAS}(b);
        vm.expectRevert(DarkPool.StaleOracle.selector);
        searcher.go{gas: GAS}(abi.encodeCall(p.flashRebalance, (1e18, 0, address(searcher), "")));
        vm.expectRevert(DarkPool.StaleOracle.selector);
        p.extractableValue{gas: GAS}();
        assertEq(p.reserve0(), 330e18, why);
    }

    /// An order back to its owner, both notes, and the LP's part of both tokens.
    function _everythingGetsOut(string memory why) internal {
        p.settleBatch(_oneIntentBatch(p, true, 0, 0));
        p.withdrawNote(0, 100e18, victim, _js(p));
        p.withdrawNote(1, 100e18, victim, _js(p));
        assertEq(t0.balanceOf(victim), 100e18, why);
        assertEq(t1.balanceOf(victim), 100e18, why);
        uint256 all = p.shares(lp);
        vm.prank(lp);
        p.removeLiquidity(all, 329e18, 494_000e18, lp);
        assertGt(t0.balanceOf(lp), 329e18, why);
        assertGt(t1.balanceOf(lp), 494_000e18, why);
    }

    function test_tradingStopsAtOnceAndEverythingGetsOut() public {
        for (uint256 way; way < WAYS; ++way) {
            if (way == 4) continue;
            uint256 snapshot = vm.snapshotState();
            _trade();
            vm.revertToState(snapshot);
            snapshot = vm.snapshotState();
            string memory why = _break(way); // in the same second: the last price is as fresh as can be
            _nobodyTrades(why);
            chainlink.set(1e8, block.timestamp);
            _trade(); // back at once, without another push
            vm.revertToState(snapshot);
            snapshot = vm.snapshotState();
            _break(way);
            _everythingGetsOut(why);
            vm.revertToState(snapshot);
        }
    }

    /// A rebalance that would go through while the coin is worth a dollar.
    function test_aRebalanceWaitsForTheDollarToo() public {
        vm.warp(block.timestamp + 1);
        _price(1_650e18); // ETH rises 10 %: the pool sells it too cheap
        (uint256 x, uint256 y) = p.effectiveReserves();
        uint256 out0 = 10e18;
        uint256 pays = (x * y + (x - out0) - 1) / (x - out0) - y;
        searcher.configure(0, pays, 0);
        bytes memory call_ = abi.encodeCall(p.flashRebalance, (out0, 0, address(searcher), ""));
        uint256 snapshot = vm.snapshotState();
        searcher.go(call_);
        vm.revertToState(snapshot);
        chainlink.set(0.9799e8, block.timestamp);
        vm.expectRevert(DarkPool.StaleOracle.selector);
        searcher.go(call_);
    }

    /// If Chainlink never writes again: a day later nobody trades, and a year later everything still gets out.
    function test_ifChainlinkRetiresTheFeed() public {
        vm.warp(T + AGE);
        _price(1_500e18);
        _trade();
        vm.warp(T + AGE + 1);
        _price(1_500e18);
        DarkPool.Batch memory b = _oneIntentBatch(p, true, 1e18, _quoteSell0(p, 1e18));
        vm.expectRevert(DarkPool.StaleOracle.selector);
        p.settleBatch(b);
        vm.warp(T + 365 days);
        p.settleBatch(_oneIntentBatch(p, true, 0, 0));
        (uint256 notes0, uint256 notes1) = (p.custody0(), p.custody1());
        p.withdrawNote(0, notes0, victim, _js(p));
        p.withdrawNote(1, notes1, victim, _js(p));
        assertEq(t0.balanceOf(victim), 99e18, "one was sold");
        assertGt(t1.balanceOf(victim), 1_500e18, "for this");
        uint256 all = p.shares(lp);
        vm.prank(lp);
        p.removeLiquidity(all, 330e18, 493_000e18, lp);
        assertLt(t0.balanceOf(address(p)) + t1.balanceOf(address(p)), 1e18, "what is left is dust");
    }
}
