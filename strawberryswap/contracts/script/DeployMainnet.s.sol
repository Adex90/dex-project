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
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../src/interfaces/IZKOracle.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {PoseidonHasherAdapter, IPoseidonT3, JoinSplitVerifierAdapter, IGroth16Verifier9} from "../src/verifiers/Groth16Adapters.sol";
import {GenericGroth16Adapter} from "../src/verifiers/GenericGroth16Adapter.sol";
import {PoolLauncher} from "../src/periphery/PoolLauncher.sol";
import {Treasury} from "../src/testnet/Treasury.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {FairLaunch} from "../src/tokens/FairLaunch.sol";
import {LiquidityRewards} from "../src/tokens/LiquidityRewards.sol";
import {Math} from "../src/utils/Math.sol";
import {PoseidonT3Code} from "../test/fixtures/PoseidonT3Code.sol";

interface ISymbol {
    function symbol() external view returns (string memory);
}

/// @notice The pool on Arbitrum One or Ethereum, from the environment (ops/mainnet/*.env.example).
///         BERRY, the pool's private-only asset (token2), is a new Berrycoin whose 21,000,000 BERRY all go to its
///         FairLaunch: nobody, the treasury included, gets a share outside the claim list FAIRLAUNCH_LIST
///         (`npm run fairlaunch -- --network mainnet` in frontend/). Or it is an existing token, TOKEN2_ADDRESS: BERRY
///         launches on one chain only, so a pool on a second one takes the bridged token, not another 21,000,000.
///         The pool is created with its first deposit in one transaction (PoolLauncher): whoever makes that deposit decides
///         how much of the reserves is virtual, for good. The deployer puts in VIRTUAL0 and VIRTUAL1, so they will always be
///         half of the effective ones, and the treasury admin owns it.
///         With REWARDS_ETH_PRICE, 30 % of BERRY goes to LiquidityRewards, which pays it to the LPs over a year: all of it
///         from a million dollars of liquidity on. It is an entry of the claim list, so the list needs its address before
///         any of this exists: `forTheList` prints it.
///         token1 is a dollar, and QUOTE_FEED is Chainlink's price of it on this chain: without it, or with another coin's,
///         nothing is deployed. Send it with `--slow`, so that a step that fails stops the ones after it.
contract DeployMainnet is ClaimList, ChainScript {
    bytes32 internal constant POSEIDON_1_2 = 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a;

    /// @dev Every price needs two of the provider's three notaries (docs/ORACLE.md, "Trust model").
    uint256 internal constant NOTARIES = 3;
    uint256 internal constant NOTARY_THRESHOLD = 2;
    /// @dev How far from a dollar token1 may be before the feed has no price (docs/DECISIONS.md, 2). The price service has
    ///      the same limit: BAND_BPS in oracle/src/sources.rs.
    uint256 internal constant QUOTE_BAND_BPS = 200;
    /// @dev The LPs' BERRY: 30 % of the supply, and the liquidity in dollars from which all of it is paid out
    ///      (docs/DECISIONS.md, 5).
    uint256 internal constant REWARDS = 6_300_000e18;
    uint256 internal constant REWARDS_TARGET = 1_000_000e18;

    struct Config {
        string release; uint256 rewardsFull; uint256 rewardsIndex; bytes32[] rewardsProof;
        address deployer; address treasuryAdmin; address operator; address[] notaries; address relayer; address automator;
        address token0; address token1; address token2; bytes32 fairLaunchRoot;
        address joinSplitGroth16; address batchGroth16; address oracleVerifier;
        uint256 batchSize; bytes32 providerId; bytes32 queryCommitment;
        uint256 gasPerBatch; uint256 gasPerDay;
        uint256 virtual0; uint256 virtual1; uint64 feedMaxDelay; uint256 feedMinPrice; uint256 feedMaxPrice;
        address quoteFeed; uint256 quoteMaxAge;
        string manifest;
    }

    struct Deployed {
        address poseidon; address hasher; address jsVer; address bVer;
        address reg; address feed; address treasury; address token2; address fairLaunch; address pool; address executor;
        address launcher; address rewards;
    }

    /// @notice Where the pool and the LPs' rewards are going to be. It follows from who deploys, the release, the target and
    ///         this very code: build the claim list from the commit that is going to be deployed.
    function addresses(address deployer, string memory release, uint256 rewardsFull)
        public
        pure
        returns (address launcher, address pool, address rewards)
    {
        launcher = create2Address(_salt(release), _launcherCode(deployer));
        pool = vm.computeCreateAddress(launcher, 1);
        rewards = create2Address(_salt(release), _rewardsCode(pool, rewardsFull));
    }

    /// @notice REWARDS_TARGET in shares of the pool, √(token0 · token1): half of it in dollars, and half in ETH.
    /// @param ethPrice in whole dollars, at the claim list's snapshot block (docs/FAIRLAUNCH_SPEC.md, 3.1). The shares go into
    ///        the rewards' address, and that address into the list: whoever builds the list needs the same price.
    function targetShares(uint256 ethPrice) public pure returns (uint256) {
        uint256 half = REWARDS_TARGET / 2;
        return Math.sqrt(half * half / ethPrice);
    }

    /// @notice What the claim list needs to know: `forge script script/DeployMainnet.s.sol --sig 'forTheList()'`.
    function forTheList() external view {
        uint256 ethPrice = vm.envUint("REWARDS_ETH_PRICE");
        uint256 full = targetShares(ethPrice);
        (address launcher, address pool, address rewards) =
            addresses(vm.envAddress("DEPLOYER"), vm.envOr("RELEASE", string("1")), full);
        console2.log("the entry of allocations.mainnet.json for the LPs, 6300000 BERRY:", rewards);
        console2.log("it pays all of it from a million dollars of liquidity on, with ETH at", ethPrice, "dollars");
        console2.log("which in shares of the pool is, in wei:", full);
        console2.log("it pays for the pool at", pool);
        console2.log("which this launcher will create:", launcher);
    }

    function _salt(string memory release) private pure returns (bytes32) {
        return keccak256(abi.encode("strawberryswap.mainnet", release));
    }

    function _launcherCode(address deployer) private pure returns (bytes memory) {
        return abi.encodePacked(type(PoolLauncher).creationCode, abi.encode(deployer));
    }

    function _rewardsCode(address pool, uint256 full) private pure returns (bytes memory) {
        return abi.encodePacked(type(LiquidityRewards).creationCode, abi.encode(pool, full, REWARDS));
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
        c.release = vm.envOr("RELEASE", string("1"));
        string memory ethPrice = vm.envOr("REWARDS_ETH_PRICE", string("")); // empty: no rewards
        if (bytes(ethPrice).length != 0) c.rewardsFull = targetShares(vm.parseUint(ethPrice));
        string memory list = vm.envOr("FAIRLAUNCH_LIST", string(""));
        if (bytes(list).length != 0) c.fairLaunchRoot = claimListRoot(list);
        if (bytes(list).length != 0 && c.rewardsFull != 0) {
            (,, address rewards) = addresses(c.deployer, c.release, c.rewardsFull);
            uint256 amount;
            (c.rewardsIndex, amount, c.rewardsProof) = claimOf(list, rewards);
            require(amount == REWARDS, "the claim list pays the LPs' rewards another amount than 6,300,000 BERRY");
        }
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
        c.quoteFeed = vm.envAddress("QUOTE_FEED");
        c.quoteMaxAge = vm.envOr("QUOTE_MAX_AGE", uint256(25 hours));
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
        _checkQuoteFeed(c);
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
        (address launcher,, address rewards) = addresses(c.deployer, c.release, c.rewardsFull);
        require(
            launcher.code.length == 0 || PoolLauncher(launcher).pool() == address(0), "this deployer has already launched this RELEASE"
        );
        if (c.rewardsFull != 0) {
            require(c.fairLaunchRoot != bytes32(0), "REWARDS_ETH_PRICE goes with FAIRLAUNCH_LIST");
            require(
                _listPays(c, rewards),
                string.concat("the claim list does not pay the LPs' rewards 6,300,000 BERRY at ", vm.toString(rewards))
            );
        }
        require(
            IERC20Min(c.token0).balanceOf(c.deployer) >= c.virtual0 && IERC20Min(c.token1).balanceOf(c.deployer) >= c.virtual1,
            "the deployer makes the first deposit: it needs VIRTUAL0 and VIRTUAL1"
        );
        require(c.joinSplitGroth16.code.length > 0 && c.batchGroth16.code.length > 0 && c.oracleVerifier.code.length > 0, "missing verifier");
        require(c.batchSize >= 4 && c.batchSize <= 64, "invalid batchSize");
        require(_takesInputs(c.batchGroth16, 13 + 2 * c.batchSize), "BATCH_GROTH16 is not of this batch circuit");
    }

    /// @dev The feed of another coin would stop the pool for no reason, or not when it should, and nobody could change it.
    ///      Its decimals, its age and that the coin is worth a dollar today are ZkPriceFeed's own conditions.
    function _checkQuoteFeed(Config memory c) internal view {
        require(c.quoteFeed.code.length > 0, "QUOTE_FEED: there is no contract at that address");
        string memory wanted = string.concat(ISymbol(c.token1).symbol(), " / USD");
        string memory found = IChainlinkFeed(c.quoteFeed).description();
        require(
            keccak256(bytes(found)) == keccak256(bytes(wanted)),
            string.concat("QUOTE_FEED is the feed of ", found, ", and token1 needs ", wanted)
        );
    }

    /// @dev FairLaunch's own check of the rewards' entry, before anything is sent.
    function _listPays(Config memory c, address account) internal pure returns (bool) {
        bytes32 node = keccak256(bytes.concat(keccak256(abi.encode(c.rewardsIndex, account, REWARDS))));
        for (uint256 i; i < c.rewardsProof.length; ++i) {
            bytes32 sibling = c.rewardsProof[i];
            node = node < sibling
                ? keccak256(abi.encodePacked(node, sibling))
                : keccak256(abi.encodePacked(sibling, node));
        }
        return node == c.fairLaunchRoot;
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
        d.feed = address(
            new ZkPriceFeed(
                ZkPriceFeed.Config({
                    verifier: IZKDecoOracle(d.reg),
                    providerId: c.providerId,
                    queryCommitment: c.queryCommitment,
                    maxSubmissionDelay: c.feedMaxDelay,
                    minPrice: c.feedMinPrice,
                    maxPrice: c.feedMaxPrice,
                    quoteFeed: IChainlinkFeed(c.quoteFeed),
                    quoteBandBps: QUOTE_BAND_BPS,
                    quoteMaxAge: c.quoteMaxAge
                })
            )
        );
        d.treasury = address(new Treasury(c.treasuryAdmin, c.gasPerBatch, c.gasPerDay));
        d.token2 = c.token2;
        if (c.token2 == address(0)) {
            Berrycoin berry = new Berrycoin(c.fairLaunchRoot);
            d.token2 = address(berry);
            d.fairLaunch = address(berry.fairLaunch());
        }
        _launch(c, d);
        d.executor = address(new SearcherExecutor(c.operator, IDarkPoolSearcher(d.pool)));
        // Last, because a stranger can claim that entry first. The script then stops here, and `finishRewards` does the rest.
        if (c.rewardsFull != 0) d.rewards = _reward(c);
    }

    /// @dev The pool and its first deposit, in one transaction.
    function _launch(Config memory c, Deployed memory d) internal {
        d.launcher = create2(_salt(c.release), "PoolLauncher", _launcherCode(c.deployer));
        require(IERC20Min(c.token0).approve(d.launcher, c.virtual0) && IERC20Min(c.token1).approve(d.launcher, c.virtual1), "approve");
        bytes memory code = abi.encodePacked(
            type(DarkPool).creationCode,
            abi.encode(c.token0, c.token1, d.token2, c.virtual0, c.virtual1, d.jsVer, d.bVer, d.hasher, d.feed, d.treasury, c.batchSize)
        );
        d.pool = PoolLauncher(d.launcher).launch(code, c.virtual0, c.virtual1, c.treasuryAdmin);
    }

    /// @notice Finishes the LPs' rewards if the deployment stopped after the pool: `--sig 'finishRewards()'`, with the same
    ///         settings, within FairLaunch's 90 days. Anyone can do it.
    function finishRewards() external returns (address) {
        return finishRewards(config());
    }

    function finishRewards(Config memory c) public returns (address rewards) {
        vm.startBroadcast();
        rewards = _reward(c);
        vm.stopBroadcast();
    }

    /// @dev The BERRY first, and the contract on top of it. Neither step is the deployer's alone, so somebody else may have
    ///      done either: then it is left as it is.
    function _reward(Config memory c) internal returns (address rewards) {
        address pool;
        (, pool, rewards) = addresses(c.deployer, c.release, c.rewardsFull);
        FairLaunch launch = Berrycoin(address(DarkPool(pool).token2())).fairLaunch();
        if (!launch.isClaimed(c.rewardsIndex)) launch.claim(c.rewardsIndex, rewards, REWARDS, c.rewardsProof);
        create2(_salt(c.release), "LiquidityRewards", _rewardsCode(pool, c.rewardsFull));
    }

    function _writeManifest(Config memory c, Deployed memory d) internal {
        string memory k = "contracts";
        vm.serializeAddress(k, "token0", c.token0);
        vm.serializeAddress(k, "token1", c.token1);
        vm.serializeAddress(k, "token2", d.token2);
        if (d.fairLaunch != address(0)) vm.serializeAddress(k, "fairLaunch", d.fairLaunch);
        if (d.rewards != address(0)) vm.serializeAddress(k, "liquidityRewards", d.rewards);
        vm.serializeAddress(k, "poolLauncher", d.launcher);
        vm.serializeAddress(k, "poseidon", d.poseidon);
        vm.serializeAddress(k, "hasher", d.hasher);
        vm.serializeAddress(k, "joinSplitGroth16", c.joinSplitGroth16);
        vm.serializeAddress(k, "joinSplitVerifier", d.jsVer);
        vm.serializeAddress(k, "batchGroth16", c.batchGroth16);
        vm.serializeAddress(k, "batchVerifier", d.bVer);
        vm.serializeAddress(k, "oracleVerifier", c.oracleVerifier);
        vm.serializeAddress(k, "notaryRegistry", d.reg);
        vm.serializeAddress(k, "feed", d.feed);
        vm.serializeAddress(k, "quoteFeed", c.quoteFeed);
        vm.serializeAddress(k, "treasury", d.treasury);
        vm.serializeAddress(k, "pool", d.pool);
        string memory cs = vm.serializeAddress(k, "executor", d.executor);
        string memory r = "root";
        vm.serializeUint(r, "chainId", block.chainid);
        vm.serializeUint(r, "deployBlock", chainBlockNumber());
        vm.serializeBool(r, "devKeyVerifiers", false);
        vm.serializeAddress(r, "notaries", c.notaries);
        vm.serializeUint(r, "notaryThreshold", NOTARY_THRESHOLD);
        vm.serializeBool(r, "quoteCheck", true);
        if (d.fairLaunch != address(0)) vm.serializeBytes32(r, "fairLaunchRoot", c.fairLaunchRoot);
        vm.writeJson(vm.serializeString(r, "contracts", cs), c.manifest);
    }
}
