// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployMainnet} from "../../script/DeployMainnet.s.sol";
import {ClaimList} from "../../script/ClaimList.sol";
import {DarkPool} from "../../src/dex/DarkPool.sol";
import {Berrycoin} from "../../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../../src/tokens/FairLaunch.sol";
import {LiquidityRewards} from "../../src/tokens/LiquidityRewards.sol";
import {PoolLauncher} from "../../src/periphery/PoolLauncher.sol";
import {JoinSplitGroth16Verifier} from "../fixtures/JoinSplitGroth16Verifier.dev.sol";
import {BatchSwapGroth16Verifier} from "../fixtures/BatchSwapGroth16Verifier.dev.sol";
import {OracleGroth16Verifier} from "../fixtures/OracleGroth16Verifier.dev.sol";
import {ZkDecoOracle} from "../../src/oracle/ZkDecoOracle.sol";
import {ZkPriceFeed} from "../../src/oracle/ZkPriceFeed.sol";
import {MockERC20, MockChainlink} from "../mocks/Mocks.sol";
import {MerkleBuilder} from "../utils/MerkleBuilder.sol";

/// @notice script/DeployMainnet.s.sol, from an explicit configuration: BERRY reaches mainnet only through a fair launch.
contract DeployMainnetTest is Test {
    address holder = makeAddr("holder");
    address treasuryAdmin = makeAddr("treasury admin (multisig)");
    uint256 constant ALLOCATION = 123_456e18;
    DeployMainnet script;

    /// The CREATE2 proxy, as it is on Arbitrum One and Ethereum; a test's empty chain does not have it.
    address constant CREATE2_PROXY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes constant CREATE2_PROXY_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

    function setUp() public {
        vm.chainId(42_161);
        vm.etch(CREATE2_PROXY, CREATE2_PROXY_CODE);
        script = new DeployMainnet();
    }

    function cfg() internal returns (DeployMainnet.Config memory c) {
        c.deployer = makeAddr("deployer");
        c.treasuryAdmin = treasuryAdmin;
        c.operator = makeAddr("operator");
        c.notaries = new address[](3);
        for (uint256 i; i < 3; ++i) c.notaries[i] = makeAddr(string.concat("notary ", vm.toString(i)));
        (address a, address b) = (address(new MockERC20("WETH")), address(new MockERC20("USD")));
        (c.token0, c.token1) = a < b ? (a, b) : (b, a);
        c.fairLaunchRoot = MerkleBuilder.leaf(0, holder, ALLOCATION);
        // Stand-ins with development keys: mainnet's come from the ceremony (script/DeployVerifiers.s.sol).
        c.joinSplitGroth16 = address(new JoinSplitGroth16Verifier());
        c.batchGroth16 = address(new BatchSwapGroth16Verifier());
        c.oracleVerifier = address(new OracleGroth16Verifier());
        c.batchSize = 4;
        c.providerId = keccak256("provider");
        c.queryCommitment = keccak256("commitment");
        c.virtual0 = 0.5e18;
        c.virtual1 = 750e18;
        MockERC20(c.token0).mint(c.deployer, c.virtual0); // the first deposit
        MockERC20(c.token1).mint(c.deployer, c.virtual1);
        c.release = "test";
        c.feedMaxDelay = 30;
        c.feedMinPrice = 1;
        c.feedMaxPrice = 1e24; // the most ZkPriceFeed takes (DarkPool.MAX_PRICE), as in ops/mainnet/*.env.example
        c.quoteFeed = address(new MockChainlink(string.concat(MockERC20(c.token1).symbol(), " / USD")));
        c.quoteMaxAge = 25 hours;
        // no manifest: an empty path writes none
    }

    function test_theWholeSupplyGoesToTheFairLaunch() public {
        DeployMainnet.Deployed memory d = script.deploy(cfg());
        Berrycoin berry = Berrycoin(d.token2);
        FairLaunch launch = FairLaunch(d.fairLaunch);
        assertEq(address(DarkPool(d.pool).token2()), d.token2, "BERRY is the pool's private-only asset");
        assertEq(address(berry.fairLaunch()), d.fairLaunch);
        assertEq(berry.balanceOf(d.fairLaunch), berry.MAX_SUPPLY());
        assertEq(berry.balanceOf(treasuryAdmin), 0, "the treasury has no share");
        launch.claim(0, holder, ALLOCATION, new bytes32[](0));
        assertEq(berry.balanceOf(holder), ALLOCATION);
    }

    /// The pool comes with its first deposit, where it was going to be, and nobody can come before.
    function test_thePoolIsLaunchedWithItsFirstDeposit() public {
        DeployMainnet.Config memory c = cfg();
        (address launcher, address pool,) = script.addresses(c.deployer, c.release, 0);
        DeployMainnet.Deployed memory d = script.deploy(c);
        assertEq(d.launcher, launcher);
        assertEq(d.pool, pool);
        DarkPool p = DarkPool(d.pool);
        assertEq(p.reserve0(), c.virtual0);
        assertEq(p.reserve1(), c.virtual1);
        assertEq(p.virtual0(), p.reserve0(), "half of the effective reserves is virtual");
        assertEq(p.shares(treasuryAdmin) + p.MINIMUM_LIQUIDITY(), p.totalShares(), "the treasury admin owns it");
        assertEq(d.rewards, address(0), "no rewards unless asked for");

        MockERC20(c.token0).mint(c.deployer, c.virtual0);
        MockERC20(c.token1).mint(c.deployer, c.virtual1);
        vm.expectRevert(bytes("this deployer has already launched this RELEASE"));
        script.deploy(c);
        c.release = "another";
        assertTrue(script.deploy(c).pool != pool);
        c.release = "without money";
        vm.expectRevert(bytes("the deployer makes the first deposit: it needs VIRTUAL0 and VIRTUAL1"));
        script.deploy(c);
    }

    /// A list that pays the LPs' rewards 30 %, at the address that they are going to have, and the holder his.
    function _withRewards(uint256 full, uint256 amount) internal returns (DeployMainnet.Config memory c, bytes32[] memory hisProof) {
        c = cfg();
        (,, address rewards) = script.addresses(c.deployer, c.release, full);
        address[] memory accounts = new address[](3);
        uint256[] memory amounts = new uint256[](3);
        (accounts[0], accounts[1], accounts[2]) = (holder, rewards, makeAddr("somebody else"));
        (amounts[0], amounts[1], amounts[2]) = (ALLOCATION, amount, 1e18);
        bytes32[] memory leaves = MerkleBuilder.leaves(accounts, amounts);
        c.fairLaunchRoot = MerkleBuilder.root(leaves);
        (c.rewardsFull, c.rewardsIndex, c.rewardsProof) = (full, 1, MerkleBuilder.proof(leaves, 1));
        hisProof = MerkleBuilder.proof(leaves, 0);
    }

    function test_theLpsRewardsAreFundedAndPay() public {
        uint256 full = 12_846e18;
        (DeployMainnet.Config memory c, bytes32[] memory hisProof) = _withRewards(full, 6_300_000e18);
        DeployMainnet.Deployed memory d = script.deploy(c);
        (,, address foretold) = script.addresses(c.deployer, c.release, full);
        assertEq(d.rewards, foretold);
        LiquidityRewards r = LiquidityRewards(d.rewards);
        assertEq(address(r.pool()), d.pool);
        assertEq(address(r.berry()), d.token2);
        assertEq(r.full(), full);
        assertEq(r.total(), 6_300_000e18, "30 % of BERRY");
        assertEq(Berrycoin(d.token2).balanceOf(d.rewards), 6_300_000e18);
        assertEq(Berrycoin(d.token2).balanceOf(treasuryAdmin), 0, "nothing for the first deposit");
        FairLaunch(d.fairLaunch).claim(0, holder, ALLOCATION, hisProof);
        assertEq(Berrycoin(d.token2).balanceOf(holder), ALLOCATION, "the others' entries are as good as before");

        // somebody provides liquidity through it
        address ana = makeAddr("ana");
        MockERC20(c.token0).mint(ana, 1e18);
        MockERC20(c.token1).mint(ana, 1_500e18);
        vm.startPrank(ana);
        MockERC20(c.token0).approve(d.rewards, 1e18);
        MockERC20(c.token1).approve(d.rewards, 1_500e18);
        uint256 shares = r.deposit(1e18, 1_500e18, 0);
        vm.warp(block.timestamp + 365 days);
        r.claim(ana);
        r.withdraw(shares, 0, 0, ana);
        vm.stopPrank();
        assertApproxEqRel(Berrycoin(d.token2).balanceOf(ana), 6_300_000e18 * shares / full, 1e12);
        assertApproxEqRel(MockERC20(c.token0).balanceOf(ana), 1e18, 1e12);
    }

    /// All of it is paid out from a million dollars of liquidity on. The setting is ETH's price, and the script turns the
    /// million into shares of the pool with it.
    function test_theTargetIsAMillionDollars() public {
        assertApproxEqAbs(script.targetShares(1_515), 12_846e18, 1e18, "the table of docs/FAIRLAUNCH_SPEC.md, 3.1");
        uint256 full = script.targetShares(1_500);
        (DeployMainnet.Config memory c,) = _withRewards(full, 6_300_000e18);
        DeployMainnet.Deployed memory d = script.deploy(c); // the pool opens at 1,500
        LiquidityRewards r = LiquidityRewards(d.rewards);

        address ana = makeAddr("ana");
        uint256 ethers = uint256(500_000e18) / 1_500;
        MockERC20(c.token0).mint(ana, ethers);
        MockERC20(c.token1).mint(ana, 500_000e18);
        vm.startPrank(ana);
        MockERC20(c.token0).approve(d.rewards, ethers);
        MockERC20(c.token1).approve(d.rewards, 500_000e18);
        assertApproxEqRel(r.deposit(ethers, 500_000e18, 0), full, 1e9);
        vm.stopPrank();
        vm.warp(block.timestamp + 365 days);
        assertApproxEqRel(r.earned(ana), 6_300_000e18, 1e9, "a million dollars earns all of it");
    }

    /// If the deployment stops after the pool, anybody can finish it, whatever has been done already.
    function test_theRewardsCanBeFinishedLater() public {
        (DeployMainnet.Config memory c,) = _withRewards(12_846e18, 6_300_000e18);
        uint256 full = c.rewardsFull;
        c.rewardsFull = 0; // as if it had stopped there
        DeployMainnet.Deployed memory d = script.deploy(c);
        c.rewardsFull = full;
        (,, address foretold) = script.addresses(c.deployer, c.release, full);
        uint256 snapshot = vm.snapshotState();

        assertEq(script.finishRewards(c), foretold);
        assertEq(LiquidityRewards(foretold).total(), 6_300_000e18);
        assertEq(script.finishRewards(c), foretold, "a second time changes nothing");
        assertEq(Berrycoin(d.token2).balanceOf(foretold), 6_300_000e18);

        vm.revertToState(snapshot);
        vm.prank(makeAddr("a stranger")); // who claims it for them
        FairLaunch(d.fairLaunch).claim(c.rewardsIndex, foretold, 6_300_000e18, c.rewardsProof);
        assertEq(script.finishRewards(c), foretold);
        assertEq(LiquidityRewards(foretold).total(), 6_300_000e18);
    }

    /// A list built for something else stops the deployment before anything is sent.
    function test_aListThatDoesNotFitTheRewards() public {
        (DeployMainnet.Config memory c,) = _withRewards(12_846e18, 6_299_999e18); // another amount
        _refusesTheList(c);
        (c,) = _withRewards(12_846e18, 6_300_000e18);
        c.rewardsFull += 1; // another target, so another address
        _refusesTheList(c);
        (c,) = _withRewards(12_846e18, 6_300_000e18);
        c.release = "another";
        _refusesTheList(c);
        (c,) = _withRewards(12_846e18, 6_300_000e18);
        c.rewardsIndex = 0;
        _refusesTheList(c);
        (c,) = _withRewards(12_846e18, 6_300_000e18);
        c.rewardsProof[1] = bytes32(uint256(c.rewardsProof[1]) ^ 1);
        _refusesTheList(c);
        (c,) = _withRewards(12_846e18, 6_300_000e18);
        c.token2 = address(new MockERC20("BERRY from another chain"));
        c.fairLaunchRoot = bytes32(0);
        vm.expectRevert(bytes("REWARDS_ETH_PRICE goes with FAIRLAUNCH_LIST"));
        script.deploy(c);
    }

    function _refusesTheList(DeployMainnet.Config memory c) internal {
        (,, address rewards) = script.addresses(c.deployer, c.release, c.rewardsFull);
        vm.expectRevert(
            bytes(string.concat("the claim list does not pay the LPs' rewards 6,300,000 BERRY at ", vm.toString(rewards)))
        );
        script.deploy(c);
    }

    /// Every price needs two of three notaries, and each of the three is somebody else.
    function test_twoOfThreeNotaries() public {
        DeployMainnet.Config memory c = cfg();
        DeployMainnet.Deployed memory d = script.deploy(c);
        assertEq(ZkDecoOracle(d.reg).threshold(), 2);
        address[] memory three = ZkDecoOracle(d.reg).notariesOf(c.providerId);
        assertEq(abi.encode(three), abi.encode(c.notaries));

        c.notaries = new address[](2);
        (c.notaries[0], c.notaries[1]) = (three[0], three[1]);
        vm.expectRevert(bytes("NOTARY_ADDRESSES: three notaries"));
        script.deploy(c);
        c.notaries = three;
        for (uint256 i; i < 3; ++i) {
            address notary = three[i];
            three[i] = three[(i + 1) % 3];
            vm.expectRevert(bytes("duplicate role key")); // one person with two of the three keys
            script.deploy(c);
            three[i] = c.operator;
            vm.expectRevert(bytes("duplicate role key"));
            script.deploy(c);
            three[i] = address(0);
            vm.expectRevert(bytes("missing roles"));
            script.deploy(c);
            three[i] = notary;
        }
        MockERC20(c.token0).mint(c.deployer, c.virtual0);
        MockERC20(c.token1).mint(c.deployer, c.virtual1);
        c.release = "with the right three";
        script.deploy(c);
    }

    /// The pool has no price while token1 is off the dollar, by Chainlink's feed of that very coin.
    function test_theFeedChecksTheQuoteAsset() public {
        DeployMainnet.Config memory c = cfg();
        ZkPriceFeed feed = ZkPriceFeed(script.deploy(c).feed);
        assertEq(address(feed.quoteFeed()), c.quoteFeed);
        assertEq(feed.quoteBandBps(), 200, "2 %: docs/DECISIONS.md, 2");
        assertEq(feed.quoteMaxAge(), 25 hours);

        string memory coin = MockERC20(c.token1).symbol();
        address its = c.quoteFeed;
        c = _again(c);
        c.quoteFeed = address(new MockChainlink("ETH / USD"));
        vm.expectRevert(bytes(string.concat("QUOTE_FEED is the feed of ETH / USD, and token1 needs ", coin, " / USD")));
        script.deploy(c);
        c.quoteFeed = makeAddr("nothing there");
        vm.expectRevert(bytes("QUOTE_FEED: there is no contract at that address"));
        script.deploy(c);
        c.quoteFeed = address(0);
        vm.expectRevert(bytes("QUOTE_FEED: there is no contract at that address"));
        script.deploy(c);
        c.quoteFeed = its;
        script.deploy(c);
    }

    function test_noDeploymentWhileTheQuoteAssetIsOffTheDollar() public {
        DeployMainnet.Config memory c = cfg();
        MockChainlink(c.quoteFeed).set(0.975e8, block.timestamp);
        vm.expectRevert(ZkPriceFeed.QuoteNotADollar.selector);
        script.deploy(c);
    }

    function test_theAgeOfItsPriceIsInSeconds() public {
        DeployMainnet.Config memory c = cfg();
        c.quoteMaxAge = 25; // hours, by mistake
        vm.expectRevert(ZkPriceFeed.BadConfig.selector);
        script.deploy(c);
    }

    /// The same settings for another deployment.
    function _again(DeployMainnet.Config memory c) internal returns (DeployMainnet.Config memory) {
        MockERC20(c.token0).mint(c.deployer, c.virtual0);
        MockERC20(c.token1).mint(c.deployer, c.virtual1);
        c.release = "another";
        return c;
    }

    /// A verifier of another circuit (this one is the join-split's) would leave a pool that never settles a batch.
    function test_theBatchVerifierMustBeOfThisCircuit() public {
        DeployMainnet.Config memory c = cfg();
        c.batchGroth16 = c.joinSplitGroth16;
        vm.expectRevert(bytes("BATCH_GROTH16 is not of this batch circuit"));
        script.deploy(c);
        c = cfg();
        c.batchSize = 8;
        vm.expectRevert(bytes("BATCH_GROTH16 is not of this batch circuit"));
        script.deploy(c);
    }

    function test_berryNeedsItsClaimList() public {
        DeployMainnet.Config memory c = cfg();
        c.fairLaunchRoot = bytes32(0);
        vm.expectRevert(bytes("BERRY needs its claim list (FAIRLAUNCH_LIST)"));
        script.deploy(c);
    }

    /// The testnet list pays anvil's dev accounts, whose private keys everyone has.
    function test_neverTheTestnetClaimList() public {
        DeployMainnet.Config memory c = cfg();
        c.fairLaunchRoot = vm.parseJsonBytes32(vm.readFile("fairlaunch/testnet.json"), ".root");
        vm.expectRevert(bytes("the testnet claim list pays anvil's public accounts"));
        script.deploy(c);
    }

    function test_anExistingToken2IsUsedAsItIs() public {
        DeployMainnet.Config memory c = cfg();
        c.token2 = address(new MockERC20("BERRY"));
        vm.expectRevert(bytes("TOKEN2_ADDRESS or FAIRLAUNCH_LIST, not both"));
        script.deploy(c);
        c.fairLaunchRoot = bytes32(0);
        DeployMainnet.Deployed memory d = script.deploy(c);
        assertEq(address(DarkPool(d.pool).token2()), c.token2);
        assertEq(d.fairLaunch, address(0), "no fair launch of its own");
    }

    function test_onlyOnAMainnet() public {
        DeployMainnet.Config memory c = cfg();
        vm.chainId(421_614);
        vm.expectRevert(bytes("mainnet only (1 or 42161)"));
        script.deploy(c);
    }
}

contract ReadsTheList is ClaimList {
    function look(address account) external view returns (uint256, uint256, bytes32[] memory) {
        return claimOf("fairlaunch/testnet.json", account);
    }
}

/// @notice The script finds one account in a claim list, of any length, by its order.
contract ClaimOfTest is Test {
    function test_everyClaimIsFound() public {
        ReadsTheList reader = new ReadsTheList();
        string memory list = vm.readFile("fairlaunch/testnet.json");
        uint256 count = vm.parseJsonUint(list, ".count");
        assertGt(count, 5);
        for (uint256 i; i < count; ++i) {
            string memory claim = string.concat(".claims[", vm.toString(i), "]");
            (uint256 index, uint256 amount, bytes32[] memory proof) =
                reader.look(vm.parseJsonAddress(list, string.concat(claim, ".account")));
            assertEq(index, i);
            assertEq(amount, vm.parseJsonUint(list, string.concat(claim, ".amount")));
            assertEq(abi.encode(proof), abi.encode(vm.parseJsonBytes32Array(list, string.concat(claim, ".proof"))));
        }
        vm.expectRevert(bytes("the claim list pays nothing to 0x0000000000000000000000000000000000000001"));
        reader.look(address(1));
        vm.expectRevert(bytes("the claim list pays nothing to 0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF"));
        reader.look(address(type(uint160).max));
    }
}
