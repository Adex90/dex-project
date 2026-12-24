// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/Script.sol";
import {ChainScript} from "./ChainScript.sol";
import {ClaimList} from "./ClaimList.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {SearcherExecutor, IDarkPoolSearcher} from "../src/periphery/SearcherExecutor.sol";
import {ZkDecoOracle, IGroth16Verifier5} from "../src/oracle/ZkDecoOracle.sol";
import {ZkPriceFeed} from "../src/oracle/ZkPriceFeed.sol";
import {IZKDecoOracle} from "../src/interfaces/IZKDecoOracle.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../src/interfaces/IZKOracle.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {PoseidonHasherAdapter, IPoseidonT3, JoinSplitVerifierAdapter, IGroth16Verifier9} from "../src/verifiers/Groth16Adapters.sol";
import {GenericGroth16Adapter} from "../src/verifiers/GenericGroth16Adapter.sol";
import {Treasury} from "../src/testnet/Treasury.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {PoseidonT3Code} from "../test/fixtures/PoseidonT3Code.sol";

/// @notice The pool on Arbitrum One or Ethereum, from the environment (ops/mainnet/*.env.example).
///         BERRY, the pool's private-only asset (token2), is a new Berrycoin whose 21,000,000 BERRY all go to its
///         FairLaunch: nobody, the treasury included, gets a share outside the claim list FAIRLAUNCH_LIST
///         (`npm run fairlaunch -- --network mainnet` in frontend/). Or it is an existing token, TOKEN2_ADDRESS: BERRY
///         launches on one chain only, so a pool on a second one takes the bridged token, not another 21,000,000.
contract DeployMainnet is ClaimList, ChainScript {
    bytes32 internal constant POSEIDON_1_2 = 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a;

    /// @dev Every price needs two of the provider's three notaries (docs/ORACLE.md, "Trust model").
    uint256 internal constant NOTARIES = 3;
    uint256 internal constant NOTARY_THRESHOLD = 2;

    struct Config {
        address deployer; address treasuryAdmin; address operator; address[] notaries; address relayer; address automator;
        address token0; address token1; address token2; bytes32 fairLaunchRoot;
        address joinSplitGroth16; address batchGroth16; address oracleVerifier;
        uint256 batchSize; bytes32 providerId; bytes32 queryCommitment;
        uint256 gasPerBatch; uint256 gasPerDay;
        uint256 virtual0; uint256 virtual1; uint64 feedMaxDelay; uint256 feedMinPrice; uint256 feedMaxPrice;
        string manifest;
    }

    struct Deployed {
        address poseidon; address hasher; address jsVer; address bVer;
        address reg; address feed; address treasury; address token2; address fairLaunch; address pool; address executor;
    }

    function config() public view returns (Config memory c) {
        c.deployer = vm.envOr("DEPLOYER", msg.sender);
        c.treasuryAdmin = vm.envAddress("TREASURY_ADMIN");
        c.operator = vm.envAddress("OPERATOR_ADDRESS");
        c.notaries = vm.envAddress("NOTARY_ADDRESSES", ",");
        c.relayer = vm.envOr("RELAYER_ADDRESS", address(0));
        c.automator = vm.envOr("AUTOMATOR_ADDRESS", address(0));
        c.token0 = vm.envAddress("TOKEN0_ADDRESS");
        c.token1 = vm.envAddress("TOKEN1_ADDRESS");
        c.token2 = vm.envOr("TOKEN2_ADDRESS", address(0));
        string memory list = vm.envOr("FAIRLAUNCH_LIST", string(""));
        if (bytes(list).length != 0) c.fairLaunchRoot = claimListRoot(list);
        c.joinSplitGroth16 = vm.envAddress("JOINSPLIT_GROTH16");
        c.batchGroth16 = vm.envAddress("BATCH_GROTH16");
        c.oracleVerifier = vm.envAddress("ORACLE_VERIFIER");
        c.batchSize = vm.envOr("BATCH_SIZE", uint256(4));
        c.providerId = vm.envBytes32("PROVIDER_ID");
        c.queryCommitment = vm.envBytes32("QUERY_COMMITMENT");
        // What the Treasury may pay relayers back, in token1.
        c.gasPerBatch = vm.envOr("TREASURY_GAS_PER_BATCH", uint256(25e18));
        c.gasPerDay = vm.envOr("TREASURY_GAS_PER_DAY", uint256(2_500e18));
        c.virtual0 = vm.envUint("VIRTUAL0");
        c.virtual1 = vm.envUint("VIRTUAL1");
        c.feedMaxDelay = uint64(vm.envOr("FEED_MAX_DELAY", uint256(30)));
        c.feedMinPrice = vm.envUint("FEED_MIN_PRICE");
        c.feedMaxPrice = vm.envUint("FEED_MAX_PRICE");
        c.manifest = vm.envOr("MANIFEST", string.concat("deployments/", vm.toString(block.chainid), ".json"));
    }

    function run() external returns (Deployed memory) {
        return deploy(config());
    }

    /// @notice The deployment itself, from an explicit configuration (`run` reads it from the environment).
    function deploy(Config memory c) public returns (Deployed memory d) {
        require(block.chainid == 42_161 || block.chainid == 1, "mainnet only (1 or 42161)");
        _validate(c);
        vm.startBroadcast(c.deployer);
        _deployVerifiers(c, d);
        _deployCore(c, d);
        vm.stopBroadcast();
        if (bytes(c.manifest).length != 0) _writeManifest(c, d);
        console2.log("MAINNET DEPLOYED pool", d.pool);
    }

    function _validate(Config memory c) internal view {
        require(c.treasuryAdmin != address(0) && c.operator != address(0), "missing roles");
        require(c.notaries.length == NOTARIES, "NOTARY_ADDRESSES: three notaries");
        address[] memory keys = new address[](5 + NOTARIES);
        (keys[0], keys[1], keys[2], keys[3], keys[4]) = (c.deployer, c.treasuryAdmin, c.operator, c.relayer, c.automator);
        for (uint256 i; i < NOTARIES; ++i) {
            require(c.notaries[i] != address(0), "missing roles");
            keys[5 + i] = c.notaries[i];
        }
        for (uint256 i; i < keys.length; ++i) {
            for (uint256 j = i + 1; j < keys.length; ++j) require(keys[j] == address(0) || keys[i] != keys[j], "duplicate role key");
        }
        require(c.token0 < c.token1 && c.token0.code.length > 0 && c.token1.code.length > 0, "invalid tokens");
        require(IERC20Min(c.token0).decimals() == 18 && IERC20Min(c.token1).decimals() == 18, "18 decimals required");
        if (c.token2 != address(0)) {
            require(c.token2 != c.token0 && c.token2 != c.token1 && c.token2.code.length > 0, "invalid token2");
            require(IERC20Min(c.token2).decimals() == 18, "token2 18 decimals required");
            require(c.fairLaunchRoot == bytes32(0), "TOKEN2_ADDRESS or FAIRLAUNCH_LIST, not both");
        } else {
            require(c.fairLaunchRoot != bytes32(0), "BERRY needs its claim list (FAIRLAUNCH_LIST)");
            require(
                c.fairLaunchRoot != claimListRoot(TESTNET_CLAIM_LIST), "the testnet claim list pays anvil's public accounts"
            );
        }
        require(c.joinSplitGroth16.code.length > 0 && c.batchGroth16.code.length > 0 && c.oracleVerifier.code.length > 0, "missing verifier");
        require(c.batchSize >= 4 && c.batchSize <= 64, "invalid batchSize");
        require(_takesInputs(c.batchGroth16, 13 + 2 * c.batchSize), "BATCH_GROTH16 is not of this batch circuit");
    }

    /// @dev Whether a snarkjs verifier answers for `n` public inputs. One made for another circuit (batch v1 had 5 fewer) has
    ///      no such function, and a pool on it could never settle a batch.
    function _takesInputs(address verifier, uint256 n) internal view returns (bool) {
        bytes4 selector = bytes4(keccak256(bytes(string.concat("verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[", vm.toString(n), "])"))));
        (bool ok, bytes memory answer) = verifier.staticcall(bytes.concat(selector, new bytes(32 * (8 + n))));
        return ok && answer.length == 32;
    }

    function _deployVerifiers(Config memory c, Deployed memory d) internal {
        bytes memory code = PoseidonT3Code.CODE;
        address p;
        assembly { p := create(0, add(code, 0x20), mload(code)) }
        require(p != address(0), "poseidon deploy failed");
        d.poseidon = p;
        d.hasher = address(new PoseidonHasherAdapter(IPoseidonT3(p)));
        require(IPoseidonHasher(d.hasher).poseidon(bytes32(uint256(1)), bytes32(uint256(2))) == POSEIDON_1_2, "bad poseidon");
        d.jsVer = address(new JoinSplitVerifierAdapter(IGroth16Verifier9(c.joinSplitGroth16), 600_000));
        d.bVer = address(new GenericGroth16Adapter(c.batchGroth16, 13 + 2 * c.batchSize, 1_200_000));
    }

    function _deployCore(Config memory c, Deployed memory d) internal {
        bytes32[] memory provs = new bytes32[](1); provs[0] = c.providerId;
        address[][] memory nots = new address[][](1); nots[0] = c.notaries;
        d.reg = address(new ZkDecoOracle(IGroth16Verifier5(c.oracleVerifier), 600_000, NOTARY_THRESHOLD, provs, nots));
        d.feed = address(new ZkPriceFeed(ZkPriceFeed.Config(IZKDecoOracle(d.reg), c.providerId, c.queryCommitment, c.feedMaxDelay, c.feedMinPrice, c.feedMaxPrice)));
        d.treasury = address(new Treasury(c.treasuryAdmin, c.gasPerBatch, c.gasPerDay));
        d.token2 = c.token2;
        if (c.token2 == address(0)) {
            Berrycoin berry = new Berrycoin(c.fairLaunchRoot);
            d.token2 = address(berry);
            d.fairLaunch = address(berry.fairLaunch());
        }
        d.pool = address(new DarkPool(IERC20Min(c.token0), IERC20Min(c.token1), IERC20Min(d.token2), c.virtual0, c.virtual1, IZKVerifier(d.jsVer), IZKVerifier(d.bVer), IPoseidonHasher(d.hasher), IZKOracle(d.feed), ITreasury(d.treasury), c.batchSize));
        d.executor = address(new SearcherExecutor(c.operator, IDarkPoolSearcher(d.pool)));
    }

    function _writeManifest(Config memory c, Deployed memory d) internal {
        string memory k = "contracts";
        vm.serializeAddress(k, "token0", c.token0);
        vm.serializeAddress(k, "token1", c.token1);
        vm.serializeAddress(k, "token2", d.token2);
        if (d.fairLaunch != address(0)) vm.serializeAddress(k, "fairLaunch", d.fairLaunch);
        vm.serializeAddress(k, "poseidon", d.poseidon);
        vm.serializeAddress(k, "hasher", d.hasher);
        vm.serializeAddress(k, "joinSplitGroth16", c.joinSplitGroth16);
        vm.serializeAddress(k, "joinSplitVerifier", d.jsVer);
        vm.serializeAddress(k, "batchGroth16", c.batchGroth16);
        vm.serializeAddress(k, "batchVerifier", d.bVer);
        vm.serializeAddress(k, "oracleVerifier", c.oracleVerifier);
        vm.serializeAddress(k, "notaryRegistry", d.reg);
        vm.serializeAddress(k, "feed", d.feed);
        vm.serializeAddress(k, "treasury", d.treasury);
        vm.serializeAddress(k, "pool", d.pool);
        string memory cs = vm.serializeAddress(k, "executor", d.executor);
        string memory r = "root";
        vm.serializeUint(r, "chainId", block.chainid);
        vm.serializeUint(r, "deployBlock", chainBlockNumber());
        vm.serializeBool(r, "devKeyVerifiers", false);
        vm.serializeAddress(r, "notaries", c.notaries);
        vm.serializeUint(r, "notaryThreshold", NOTARY_THRESHOLD);
        if (d.fairLaunch != address(0)) vm.serializeBytes32(r, "fairLaunchRoot", c.fairLaunchRoot);
        vm.writeJson(vm.serializeString(r, "contracts", cs), c.manifest);
    }
}
