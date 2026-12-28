// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/Script.sol";
import {ChainScript} from "./ChainScript.sol";
import {ClaimList} from "./ClaimList.sol";
import {DarkPool} from "../src/dex/DarkPool.sol";
import {OptionsMarket} from "../src/derivatives/OptionsMarket.sol";
import {IERC20Min} from "../src/interfaces/IERC20Min.sol";
import {IZKVerifier} from "../src/interfaces/IZKVerifier.sol";
import {IPoseidonHasher} from "../src/interfaces/IPoseidonHasher.sol";
import {IZKOracle} from "../src/interfaces/IZKOracle.sol";
import {ITreasury} from "../src/interfaces/ITreasury.sol";
import {PoseidonHasherAdapter, IPoseidonT3, JoinSplitVerifierAdapter, IGroth16Verifier9} from "../src/verifiers/Groth16Adapters.sol";
import {GenericGroth16Adapter} from "../src/verifiers/GenericGroth16Adapter.sol";
import {JoinSplitGroth16Verifier} from "../test/fixtures/JoinSplitGroth16Verifier.dev.sol";
import {BatchSwapGroth16Verifier} from "../test/fixtures/BatchSwapGroth16Verifier.dev.sol";
import {MockERC20, DevLiveOracle} from "../test/mocks/Mocks.sol";
import {Treasury} from "../src/testnet/Treasury.sol";
import {Berrycoin} from "../src/tokens/Berrycoin.sol";

/// @notice LOCAL DEVELOPMENT / E2E ONLY. Deploys a complete DarkPool (real Poseidon, real Groth16 verifiers built
///         from DEV keys, batch size 4) plus open-mint dev tokens, an always-fresh dev oracle at the seeded spot price
///         (2.0), a Treasury with some tUSD to pay relayers their gas, and an OptionsMarket, seeds liquidity, and funds
///         a user. It runs on anvil only: the tokens are freely mintable and the keys are insecure.
///         BERRY, the pool's private-only asset, is the real Berrycoin with the testnet claim list's root, whose
///         allocations are anvil's dev accounts: the browser test claims the user's BERRY through the Portfolio.
///         The Poseidon contract's bytecode cannot be deployed with `new`, so e2e/run.mjs deploys it first and passes
///         its address in $POSEIDON.
/// Usage: POSEIDON=0x… USER=0x… forge script script/DeployLocal.s.sol --rpc-url … --private-key … --broadcast
contract DeployLocal is ClaimList, ChainScript {
    function run() external {
        require(block.chainid == 31_337, "anvil only");
        address poseidon = vm.envAddress("POSEIDON");
        address user = vm.envAddress("USER");

        vm.startBroadcast();
        // The pool requires token0 < token1, and token0 is tWETH, as on the testnet: the lower address gets that name.
        uint256 nonce = vm.getNonce(msg.sender);
        bool inOrder = vm.computeCreateAddress(msg.sender, nonce) < vm.computeCreateAddress(msg.sender, nonce + 1);
        MockERC20 a = new MockERC20(inOrder ? "tWETH" : "tUSD");
        MockERC20 b = new MockERC20(inOrder ? "tUSD" : "tWETH");
        (MockERC20 t0, MockERC20 t1) = inOrder ? (a, b) : (b, a);

        IZKVerifier joinSplit = new JoinSplitVerifierAdapter(IGroth16Verifier9(address(new JoinSplitGroth16Verifier())), 600_000);
        IZKVerifier batch = new GenericGroth16Adapter(address(new BatchSwapGroth16Verifier()), batchInputs(4), 900_000);
        IPoseidonHasher hasher = new PoseidonHasherAdapter(IPoseidonT3(poseidon));

        Berrycoin berry = new Berrycoin(claimListRoot(TESTNET_CLAIM_LIST));
        Treasury treasury = new Treasury(msg.sender, 2e18, 100e18);
        DarkPool pool = new DarkPool(
            IERC20Min(address(t0)), IERC20Min(address(t1)), berry, 2_000_000e18, 4_000_000e18, joinSplit, batch, hasher,
            IZKOracle(address(new DevLiveOracle(2e18))), ITreasury(address(treasury)), 4
        );

        OptionsMarket options = new OptionsMarket(joinSplit, hasher);

        t0.mint(msg.sender, 1_000_000e18);
        t1.mint(msg.sender, 2_000_000e18);
        t0.approve(address(pool), type(uint256).max);
        t1.approve(address(pool), type(uint256).max);
        pool.addLiquidity(1_000_000e18, 2_000_000e18, msg.sender);

        treasury.registerPool(address(pool), IERC20Min(address(t1)));
        t1.mint(address(treasury), 100e18);

        t0.mint(user, 10_000e18);
        t1.mint(user, 10_000e18);
        vm.stopBroadcast();

        console2.log("ADDR_POOL", address(pool));
        console2.log("ADDR_TOKEN0", address(t0));
        console2.log("ADDR_TOKEN1", address(t1));
        console2.log("ADDR_BERRY", address(berry));
        console2.log("ADDR_OPTIONS", address(options));
        console2.log("ADDR_TREASURY", address(treasury));
    }
}
