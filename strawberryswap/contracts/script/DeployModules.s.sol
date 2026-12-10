// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKDecoOracle} from "../src/interfaces/IZKDecoOracle.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";
import {SovereignBank} from "../src/banking/SovereignBank.sol";
import {StrategyVault, IStrategyAdapter} from "../src/funds/StrategyVault.sol";
import {OptionsMarket} from "../src/derivatives/OptionsMarket.sol";
import {ZkDecoOracle, IGroth16Verifier5} from "../src/oracle/ZkDecoOracle.sol";
import {OracleGroth16Verifier} from "../test/fixtures/OracleGroth16Verifier.dev.sol";
import {SyntheticRWA} from "../src/derivatives/SyntheticRWA.sol";
import {SearcherExecutor, IDarkPoolSearcher} from "../src/periphery/SearcherExecutor.sol";

contract IdleStrategyAdapter is IStrategyAdapter {
    function execute(address, uint256, bytes calldata) external pure {}
    function unwind(address) external pure {}
    function valueOf(address) external pure returns (uint256) {
        return 0;
    }
}

contract DeployModules is Script {
    function run() external {
        address deployer = vm.envAddress("DEPLOYER");
        address oracleNotary = vm.envAddress("ORACLE_NOTARY");
        address vaultManager = vm.envAddress("VAULT_MANAGER");
        address engineOperator = vm.envAddress("ENGINE_OPERATOR");

        address darkpool = vm.envAddress("DARKPOOL_ADDRESS");
        address usdb = vm.envAddress("TOKEN1_USDB");
        address joinSplitAdapter = vm.envAddress("JOINSPLIT_ADAPTER");
        address poseidonAdapter = vm.envAddress("POSEIDON_ADAPTER");

        vm.startBroadcast();

        Berrycoin berrycoin = new Berrycoin(
            deployer,
            IZKVerifier(joinSplitAdapter),
            IPoseidonHasher(poseidonAdapter)
        );

        SovereignBank bank = new SovereignBank();

        IStrategyAdapter[] memory adapters = new IStrategyAdapter[](1);
        adapters[0] = new IdleStrategyAdapter();
        StrategyVault vault = new StrategyVault(
            IERC20Min(usdb),
            vaultManager,
            keccak256("did:strawberryswap:vault-manager"),
            adapters,
            2_000,
            2_500,
            500
        );

        OptionsMarket options = new OptionsMarket(
            IZKVerifier(joinSplitAdapter),
            IPoseidonHasher(poseidonAdapter)
        );

        OracleGroth16Verifier oracleVerifier = new OracleGroth16Verifier();
        bytes32[] memory providerIds = new bytes32[](1);
        address[] memory notaries = new address[](1);
        providerIds[0] = keccak256("strawberryswap.oracle.v1");
        notaries[0] = oracleNotary;

        ZkDecoOracle zkOracle = new ZkDecoOracle(
            IGroth16Verifier5(address(oracleVerifier)),
            600_000,
            providerIds,
            notaries
        );
        SyntheticRWA rwa = new SyntheticRWA(IZKDecoOracle(address(zkOracle)));

        SearcherExecutor searcher = new SearcherExecutor(
            engineOperator,
            IDarkPoolSearcher(darkpool)
        );

        vm.stopBroadcast();

        console2.log("BERRYCOIN_ADDRESS", address(berrycoin));
        console2.log("SOVEREIGN_BANK_ADDRESS", address(bank));
        console2.log("DEMAND_DEPOSITS_ADDRESS", address(bank.demand()));
        console2.log("TIME_DEPOSITS_ADDRESS", address(bank.time()));
        console2.log("STRATEGY_VAULT_ADDRESS", address(vault));
        console2.log("OPTIONS_MARKET_ADDRESS", address(options));
        console2.log("ZK_DECO_ORACLE_ADDRESS", address(zkOracle));
        console2.log("SYNTHETIC_RWA_ADDRESS", address(rwa));
        console2.log("SEARCHER_EXECUTOR_ADDRESS", address(searcher));
    }
}
