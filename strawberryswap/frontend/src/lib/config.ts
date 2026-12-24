import { defineChain, isAddress, type Address } from "viem";
import { parseKeyConfig } from "./ohttp";

/**
 * Build-time configuration. `NEXT_PUBLIC_*` values are inlined by Next during `next build`, so the
 * published IPFS CID commits to the exact chain and contract addresses this bundle talks to.
 * Each variable must be referenced literally (`process.env.NEXT_PUBLIC_X`) or Next will not inline it.
 */
const env = {
  chainId: process.env.NEXT_PUBLIC_CHAIN_ID,
  chainName: process.env.NEXT_PUBLIC_CHAIN_NAME,
  rpcUrl: process.env.NEXT_PUBLIC_RPC_URL,
  darkPool: process.env.NEXT_PUBLIC_DARKPOOL_ADDRESS,
  optionsMarket: process.env.NEXT_PUBLIC_OPTIONS_ADDRESS,
  automator: process.env.NEXT_PUBLIC_AUTOMATOR_URL,
  automatorKey: process.env.NEXT_PUBLIC_AUTOMATOR_PUBKEY,
  deployBlock: process.env.NEXT_PUBLIC_DEPLOY_BLOCK,
  logChunk: process.env.NEXT_PUBLIC_LOG_CHUNK,
  quoteFeed: process.env.NEXT_PUBLIC_QUOTE_FEED,
  // Testnet (scripts/env-from-manifest.mjs writes these from contracts/deployments/<chainId>.json).
  testnet: process.env.NEXT_PUBLIC_TESTNET,
  explorer: process.env.NEXT_PUBLIC_EXPLORER_URL,
  disclosure: process.env.NEXT_PUBLIC_DISCLOSURE_ADDRESS,
  tWETH: process.env.NEXT_PUBLIC_TWETH_ADDRESS,
  tUSD: process.env.NEXT_PUBLIC_TUSD_ADDRESS,
  berry: process.env.NEXT_PUBLIC_BERRY_ADDRESS,
};

/** Arbitrum Sepolia and anvil: the chains whose deployments use the dev-key verifiers (contracts/script/DeployTestnet.s.sol). */
export const ARBITRUM_SEPOLIA = 421614;
const TEST_CHAINS: ReadonlySet<number> = new Set([ARBITRUM_SEPOLIA, 31337]);

function addr(v: string | undefined): Address | undefined {
  return v && isAddress(v) ? v : undefined;
}

function httpsUrl(v: string | undefined): string | undefined {
  return v && /^https:\/\/[^\s"'<>]+$/.test(v) ? v.replace(/\/$/, "") : undefined;
}

/** The relay's URL and the public key its requests are sealed to. A malformed key throws, so it fails the build. */
const relayUrl = env.automator ? env.automator.replace(/\/$/, "") : undefined;
const relayKey = env.automatorKey ? parseKeyConfig(env.automatorKey) : undefined;

export const chain = defineChain({
  id: Number(env.chainId ?? 31337),
  name: env.chainName ?? "Local",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [env.rpcUrl ?? "http://127.0.0.1:8545"] } },
});

export const config = {
  chain,
  darkPool: addr(env.darkPool),
  /** contracts/src/derivatives/OptionsMarket.sol */
  optionsMarket: addr(env.optionsMarket),
  /** The Automator that private orders go to, only when its key is known too: nothing is ever sent to it in the clear. */
  relay: relayUrl && relayKey ? { url: relayUrl, key: relayKey } : undefined,
  /** This build names a relay but not its key: private orders are off, and the page says why. */
  relayKeyMissing: !!relayUrl && !relayKey,
  /** First block to scan for NoteInserted (the pool's deployment block). */
  deployBlock: BigInt(env.deployBlock && /^\d+$/.test(env.deployBlock) ? env.deployBlock : "0"),
  /** Blocks per eth_getLogs request, for a node that will not answer a longer range (lib/logs.ts). */
  logChunk: BigInt(env.logChunk && /^[1-9]\d*$/.test(env.logChunk) ? env.logChunk : "50000"),
  /** Chainlink's price of token1 in dollars, on this chain: to say why the pool has no price when token1 is not worth one. */
  quoteFeed: addr(env.quoteFeed),
  pollMs: 12_000,
  /**
   * A testnet build: the trusted-bootstrap banner is shown on every page and cannot be dismissed. A test chain is
   * always a testnet build, whatever NEXT_PUBLIC_TESTNET says; NEXT_PUBLIC_TESTNET=1 marks any other chain as one.
   */
  testnet: TEST_CHAINS.has(chain.id) || env.testnet === "1",
  /** Block explorer (https only), for the disclosure contract and the faucets. */
  explorerUrl: httpsUrl(env.explorer),
  /** contracts/src/testnet/TestnetDisclosure.sol: the same disclosure, on chain, with every address of the deployment. */
  disclosure: addr(env.disclosure),
  /** BERRY (contracts/src/tokens/Berrycoin.sol), the pool's private-only asset. Its fair launch is read from it. */
  berry: addr(env.berry),
  /** The faucet tokens (contracts/src/testnet/TestToken.sol): `faucet()` pays 1 tWETH or 5,000 tUSD a day per address. */
  faucets: { tWETH: addr(env.tWETH), tUSD: addr(env.tUSD) },
} as const;
