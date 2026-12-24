// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployMainnet} from "../../script/DeployMainnet.s.sol";
import {DarkPool} from "../../src/dex/DarkPool.sol";
import {Berrycoin} from "../../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../../src/tokens/FairLaunch.sol";
import {JoinSplitGroth16Verifier} from "../fixtures/JoinSplitGroth16Verifier.dev.sol";
import {BatchSwapGroth16Verifier} from "../fixtures/BatchSwapGroth16Verifier.dev.sol";
import {OracleGroth16Verifier} from "../fixtures/OracleGroth16Verifier.dev.sol";
import {ZkDecoOracle} from "../../src/oracle/ZkDecoOracle.sol";
import {MockERC20} from "../mocks/Mocks.sol";
import {MerkleBuilder} from "../utils/MerkleBuilder.sol";

/// @notice script/DeployMainnet.s.sol, from an explicit configuration: BERRY reaches mainnet only through a fair launch.
contract DeployMainnetTest is Test {
    address holder = makeAddr("holder");
    address treasuryAdmin = makeAddr("treasury admin (multisig)");
    uint256 constant ALLOCATION = 123_456e18;
    DeployMainnet script;

    function setUp() public {
        vm.chainId(42_161);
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
        c.virtual0 = 100e18;
        c.virtual1 = 100e18;
        c.feedMaxDelay = 30;
        c.feedMinPrice = 1;
        c.feedMaxPrice = 1e24; // the most ZkPriceFeed takes (DarkPool.MAX_PRICE), as in ops/mainnet/*.env.example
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
        script.deploy(c);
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
