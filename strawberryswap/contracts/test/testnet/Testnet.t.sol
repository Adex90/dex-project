// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployLocal} from "../../script/DeployLocal.s.sol";
import {DeployTestnet, CheckTestnet, Deployed} from "../../script/DeployTestnet.s.sol";
import {DarkPool} from "../../src/dex/DarkPool.sol";
import {SearcherExecutor} from "../../src/periphery/SearcherExecutor.sol";
import {TestToken} from "../../src/testnet/TestToken.sol";
import {Treasury} from "../../src/testnet/Treasury.sol";
import {TestnetDisclosure} from "../../src/testnet/TestnetDisclosure.sol";
import {IZKOracle} from "../../src/interfaces/IZKOracle.sol";
import {IERC20Min} from "../../src/interfaces/IERC20Min.sol";
import {Berrycoin} from "../../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../../src/tokens/FairLaunch.sol";
import {OptionsMarket} from "../../src/derivatives/OptionsMarket.sol";
import {DevLiveOracle} from "../mocks/Mocks.sol";

contract TestTokenTest is Test {
    TestToken token;
    address minter = makeAddr("minter");
    address alice = makeAddr("alice");

    function setUp() public {
        token = new TestToken("StrawberrySwap Test USD", "tUSD", minter, 5_000e18, 1 days, 12_000e18);
    }

    function test_the_faucet_pays_once_a_day_until_its_cap() public {
        vm.warp(1_000_000);
        vm.prank(alice);
        token.faucet();
        assertEq(token.balanceOf(alice), 5_000e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TestToken.FaucetCooldown.selector, 1_000_000 + 1 days));
        token.faucet();
        vm.warp(1_000_000 + 1 days);
        vm.prank(alice);
        token.faucet();
        assertEq(token.balanceOf(alice), 10_000e18);
        // A third 5,000 would pass the 12,000 cap, whoever asks.
        vm.prank(makeAddr("bob"));
        vm.expectRevert(abi.encodeWithSelector(TestToken.FaucetDry.selector, 10_000e18, 12_000e18));
        token.faucet();
        assertEq(token.totalSupply(), 10_000e18);
    }

    function test_only_the_minter_mints() public {
        vm.prank(alice);
        vm.expectRevert(TestToken.NotMinter.selector);
        token.mint(alice, 1);
        vm.prank(minter);
        token.mint(alice, 7e18);
        assertEq(token.balanceOf(alice), 7e18);
    }

    function test_transfers_and_allowances() public {
        vm.prank(minter);
        token.mint(alice, 10e18);
        address bob = makeAddr("bob");
        vm.prank(alice);
        token.approve(bob, 4e18);
        vm.prank(bob);
        token.transferFrom(alice, bob, 3e18);
        assertEq(token.allowance(alice, bob), 1e18);
        vm.prank(bob);
        vm.expectRevert(TestToken.InsufficientAllowance.selector);
        token.transferFrom(alice, bob, 2e18);
        vm.prank(alice);
        vm.expectRevert(TestToken.InsufficientBalance.selector);
        token.transfer(bob, 8e18);
        vm.prank(alice);
        vm.expectRevert(TestToken.ZeroAddress.selector);
        token.transfer(address(0), 1);
        assertEq(token.decimals(), 18);
    }

    function test_a_faucet_must_be_bounded() public {
        vm.expectRevert(TestToken.BadFaucet.selector);
        new TestToken("x", "x", minter, 2, 1 days, 1);
        vm.expectRevert(TestToken.BadFaucet.selector);
        new TestToken("x", "x", minter, 1, 0, 1);
        vm.expectRevert(TestToken.ZeroAddress.selector);
        new TestToken("x", "x", address(0), 1, 1, 1);
    }
}

contract DeployTestnetTest is Test {
    address deployer = makeAddr("deployer");
    address operator = makeAddr("operator (KMS)");
    address notary = makeAddr("notary (KMS)");
    address relayer = makeAddr("relayer (KMS)");
    uint256 constant PRICE = 3_456.78e18;

    /// The CREATE2 proxy's code, as it is on Arbitrum Sepolia; anvil has it too, a test's empty chain does not.
    address constant CREATE2_PROXY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes constant CREATE2_PROXY_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

    function setUp() public {
        vm.deal(deployer, 10 ether);
        vm.etch(CREATE2_PROXY, CREATE2_PROXY_CODE);
    }

    /// The configuration `run` would read from the environment (tests pass it directly: they run in parallel).
    function cfg() internal view returns (DeployTestnet.Config memory c) {
        c.deployer = deployer;
        c.operator = operator;
        c.notary = notary;
        c.relayer = relayer;
        c.providerId = keccak256("provider");
        c.queryCommitment = keccak256("ETHUSD commitment");
        c.price = PRICE;
        c.liquidityWeth = 100e18;
        c.virtualWeth = 100e18;
        c.executorWeth = 20e18;
        c.executorUsd = 100_000e18;
        c.feedMaxDelay = 30;
        c.feedMinPrice = 100e18;
        c.feedMaxPrice = 100_000e18;
        c.botGasWei = 0.5 ether;
        c.fairLaunchRoot = vm.parseJsonBytes32(vm.readFile("fairlaunch/testnet.json"), ".root");
        c.release = "test";
    }

    function deploy() internal returns (Deployed memory) {
        return new DeployTestnet().deploy(cfg());
    }

    function test_the_deployment_is_wired_and_seeded() public {
        Deployed memory d = deploy();
        assertLt(uint160(d.tWETH), uint160(d.tUSD), "tWETH is token0");
        DarkPool pool = DarkPool(d.pool);
        assertEq(pool.spotPrice(), PRICE);
        assertEq(TestToken(d.tWETH).balanceOf(d.executor), 20e18);
        assertEq(TestToken(d.tUSD).balanceOf(d.executor), 100_000e18);
        assertEq(TestToken(d.tWETH).symbol(), "tWETH");
        assertEq(TestToken(d.tUSD).symbol(), "tUSD");
        assertEq(SearcherExecutor(d.executor).operator(), operator);
        assertEq(relayer.balance, 0.5 ether, "the bots got their gas");
        assertEq(operator.balance, 0.5 ether);
        address[3] memory dev = TestnetDisclosure(d.disclosure).devKeyVerifiers();
        assertEq(dev[0], d.joinSplitVerifier);
        assertEq(dev[2], d.oracleVerifier);
        assertGt(bytes(TestnetDisclosure(d.disclosure).DISCLOSURE()).length, 200);
        // BERRY: the whole supply in its FairLaunch, with the committed claim list's root; options on the same verifier.
        Berrycoin berry = Berrycoin(d.berrycoin);
        assertEq(address(pool.token2()), d.berrycoin, "BERRY is the pool's private-only asset");
        assertEq(address(berry.fairLaunch()), d.fairLaunch);
        assertEq(berry.balanceOf(d.fairLaunch), berry.MAX_SUPPLY());
        assertEq(FairLaunch(d.fairLaunch).merkleRoot(), cfg().fairLaunchRoot);
        assertEq(FairLaunch(d.fairLaunch).claimDeadline(), block.timestamp + 90 days);
        assertEq(address(OptionsMarket(d.optionsMarket).joinSplitVerifier()), d.joinSplitVerifier);
    }

    // ---- the same inputs, the same deployment
    /// Its addresses, whatever the block it was sent in.
    function id(Deployed memory d) internal pure returns (bytes32) {
        d.deployBlock = 0;
        return keccak256(abi.encode(d));
    }

    function test_the_same_inputs_give_the_same_addresses() public {
        uint256 clean = vm.snapshotState();
        bytes32 first = id(deploy());
        vm.revertToState(clean);
        vm.setNonce(deployer, 77); // the deployer had sent other transactions
        vm.roll(block.number + 12_345);
        assertEq(id(deploy()), first);

        // another release, or another input, is another deployment: nothing of it can be there already
        DeployTestnet script = new DeployTestnet();
        DeployTestnet.Config memory c = cfg();
        c.release = "another";
        Deployed memory other = script.deploy(c);
        assertTrue(id(other) != first);
        c.price += 1e18;
        Deployed memory repriced = script.deploy(c);
        assertTrue(repriced.pool != other.pool, "the starting price is part of the pool");
        assertEq(repriced.tWETH, other.tWETH, "and of nothing before it");
    }

    /// It stopped after the tokens and verifiers, which somebody else had sent: the next run does the rest.
    function test_a_run_finishes_what_another_began() public {
        uint256 clean = vm.snapshotState();
        bytes32 whole = id(deploy());
        vm.revertToState(clean);
        new HalfDeployment().begin(cfg(), makeAddr("a stranger"));
        Deployed memory d = deploy();
        assertEq(id(d), whole);
        assertEq(DarkPool(d.pool).spotPrice(), PRICE);
    }

    function test_a_second_run_changes_nothing_but_the_bots_gas() public {
        DeployTestnet script = new DeployTestnet();
        Deployed memory d = script.deploy(cfg());
        uint256 shares = DarkPool(d.pool).totalShares();
        uint256 usd = TestToken(d.tUSD).totalSupply();
        vm.deal(relayer, 0.1 ether); // it has been at work
        vm.warp(block.timestamp + 30 days);
        Deployed memory again = script.deploy(cfg());
        assertEq(id(again), id(d));
        assertEq(DarkPool(d.pool).totalShares(), shares);
        assertEq(TestToken(d.tUSD).totalSupply(), usd);
        assertEq(relayer.balance, 0.5 ether, "topped up, not paid again");
        assertEq(operator.balance, 0.5 ether);
    }

    /// The site scans events from the manifest's block, so finishing a deployment must not move it.
    function test_the_manifest_keeps_the_first_block() public {
        string memory path = string.concat("deployments/test-b", vm.toString(uint256(uint160(address(this)))), ".json");
        DeployTestnet script = new DeployTestnet();
        DeployTestnet.Config memory c = cfg();
        c.manifest = path;
        c.commit = "0123456789abcdef0123456789abcdef01234567";
        vm.roll(1_000);
        assertEq(script.deploy(c).deployBlock, 1_000);
        vm.roll(1_500);
        assertEq(script.deploy(c).deployBlock, 1_000);
        string memory json = vm.readFile(path);
        assertEq(vm.parseJsonUint(json, ".deployBlock"), 1_000);
        assertEq(vm.parseJsonString(json, ".commit"), c.commit);
        assertEq(vm.parseJsonString(json, ".release"), "test");
        c.release = "next";
        assertEq(script.deploy(c).deployBlock, 1_500, "a new deployment has its own");
        vm.removeFile(path);
    }

    function test_the_testnets_manifest_names_its_commit() public {
        DeployTestnet script = new DeployTestnet();
        vm.chainId(421_614);
        vm.expectRevert(bytes("GIT_COMMIT: the full hash of the commit this is deployed from (git rev-parse HEAD)"));
        script.deploy(cfg());
    }

    /// Anybody can set DevLiveOracle's price, and the local deployment's tokens are free: neither leaves anvil.
    function test_the_development_oracle_exists_on_anvil_only() public {
        new DevLiveOracle(1);
        DeployLocal local = new DeployLocal();
        uint256[3] memory live = [uint256(421_614), 42_161, 1];
        for (uint256 i; i < live.length; ++i) {
            vm.chainId(live[i]);
            vm.expectRevert(DevLiveOracle.AnvilOnly.selector);
            new DevLiveOracle(1);
            vm.expectRevert(bytes("anvil only"));
            local.run();
        }
    }

    /// An allocation of the committed claim list is claimable from the deployed FairLaunch with the list's own proof.
    function test_the_claim_list_pays_out_on_the_deployment() public {
        Deployed memory d = deploy();
        string memory list = vm.readFile("fairlaunch/testnet.json");
        address account = vm.parseJsonAddress(list, ".claims[3].account");
        uint256 amount = vm.parseJsonUint(list, ".claims[3].amount");
        FairLaunch(d.fairLaunch).claim(3, account, amount, vm.parseJsonBytes32Array(list, ".claims[3].proof"));
        assertEq(Berrycoin(d.berrycoin).balanceOf(account), amount);
    }

    function test_a_fair_launch_needs_a_root() public {
        DeployTestnet script = new DeployTestnet();
        DeployTestnet.Config memory c = cfg();
        c.fairLaunchRoot = bytes32(0);
        vm.expectRevert(bytes("a fair-launch root (FAIRLAUNCH_LIST)"));
        script.deploy(c);
    }

    /// The pool trades and pays the real Treasury: the operator's rebalance toward a fresh oracle price is recorded.
    function test_a_rebalance_pays_the_treasury() public {
        Deployed memory d = deploy();
        vm.mockCall(
            d.feed,
            abi.encodeWithSelector(IZKOracle.latestVerifiedPrice.selector),
            abi.encode(uint256(3_500e18), uint64(block.timestamp))
        );
        Treasury treasury = Treasury(d.treasury);
        uint256 reserve1 = DarkPool(d.pool).reserve1();
        vm.prank(operator);
        SearcherExecutor(d.executor).rebalance(1e18, 0, 0, 3_475e18, 25e18);
        // At 3,500 the pool's value falls by 1 tWETH·3,500 − 3,475 tUSD = 25 tUSD: the pool pulls 80 % of it.
        uint256 paid = TestToken(d.tUSD).balanceOf(d.treasury);
        assertEq(paid, 2.5e18, "10 % of the 25 tUSD harvest");
        assertEq(DarkPool(d.pool).reserve1(), reserve1 + 3_475e18 + 17.5e18, "and 70 % for the LPs");
        assertEq(treasury.recorded(d.tUSD), paid);
        assertEq(TestToken(d.tUSD).balanceOf(d.executor), 100_000e18 - 3_475e18 - 20e18);
        assertEq(TestToken(d.tWETH).balanceOf(d.executor), 21e18);
        assertGt(DarkPool(d.pool).spotPrice(), PRICE, "the pool moved toward the oracle");
        // Nobody but the operator rebalances.
        vm.expectRevert(SearcherExecutor.NotOperator.selector);
        SearcherExecutor(d.executor).rebalance(1e18, 0, 0, 3_475e18, 25e18);
    }

    function test_never_on_another_chain() public {
        DeployTestnet script = new DeployTestnet();
        DeployTestnet.Config memory c = cfg();
        vm.chainId(1);
        vm.expectRevert(
            bytes("testnet only: Arbitrum Sepolia (421614) or anvil (31337); the dev-key verifiers never go to mainnet")
        );
        script.deploy(c);
    }

    function test_one_key_per_role() public {
        DeployTestnet script = new DeployTestnet();
        DeployTestnet.Config memory c = cfg();
        c.notary = operator;
        vm.expectRevert(bytes("one key per role"));
        script.deploy(c);
        c = cfg();
        c.relayer = deployer;
        vm.expectRevert(bytes("one key per role"));
        script.deploy(c);
        c = cfg();
        c.automator = relayer;
        vm.expectRevert(bytes("one key per role"));
        script.deploy(c);
        c = cfg();
        c.price = 99e18;
        vm.expectRevert(bytes("INITIAL_PRICE within the feed's bounds"));
        script.deploy(c);
    }

    function test_the_manifest_is_checked_back() public {
        string memory path = string.concat("deployments/test-", vm.toString(uint256(uint160(address(this)))), ".json");
        DeployTestnet.Config memory c = cfg();
        c.manifest = path;
        Deployed memory d = new DeployTestnet().deploy(c);
        Deployed memory checked = new CheckTestnet().checkManifest(path);
        assertEq(checked.pool, d.pool);
        assertEq(checked.executor, d.executor);
        assertEq(checked.berrycoin, d.berrycoin);
        assertEq(checked.fairLaunch, d.fairLaunch);
        assertEq(checked.optionsMarket, d.optionsMarket);
        assertEq(checked.fairLaunchRoot, c.fairLaunchRoot);
        assertEq(vm.parseJsonUint(vm.readFile(path), ".batchSize"), 4);
        assertEq(vm.parseJsonBool(vm.readFile(path), ".devKeyVerifiers"), true);
        assertEq(vm.parseJsonBool(vm.readFile(path), ".quoteCheck"), false, "nobody publishes a price of tUSD");
        assertEq(vm.parseJsonUint(vm.readFile(path), ".batchVersion"), DarkPool(d.pool).BATCH_VERSION());

        // The site is built from this file, for the batches that it names. And a verifier of another circuit would not be noticed
        // before the first batch, which would fail like all the others after it.
        CheckTestnet again = new CheckTestnet();
        vm.writeJson("2", path, ".batchVersion");
        vm.expectRevert(bytes("the pool's batch version"));
        again.checkManifest(path);
        vm.writeJson("3", path, ".batchVersion");
        vm.etch(d.batchGroth16, d.joinSplitGroth16.code);
        vm.expectRevert(bytes("the batch verifier is of another circuit: no batch would ever settle"));
        again.checkManifest(path);
        vm.removeFile(path);
    }
}

/// The deployment's first half, sent by `sender`: anybody can, and it is the same contracts at the same addresses.
contract HalfDeployment is DeployTestnet {
    function begin(Config memory c, address sender) external {
        Deployed memory d;
        vm.startPrank(sender);
        deployTokens(c, d);
        deployVerifiers(c, d);
        vm.stopPrank();
    }
}
