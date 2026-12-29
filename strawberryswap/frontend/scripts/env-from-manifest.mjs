// The frontend's build configuration for a deployment, from the manifest its deploy script wrote
// (contracts/deployments/<chainId>.json: script/DeployTestnet.s.sol or script/DeployMainnet.s.sol). Every value is
// inlined into the public bundle at `next build`, so the site's IPFS CID commits to the exact chain and contracts it
// talks to.
//
//   node scripts/env-from-manifest.mjs ../contracts/deployments/421614.json [--rpc-url URL] \
//        [--automator-url URL --automator-pubkey HEX] [--out .env.production.local]
//
// A testnet manifest (Arbitrum Sepolia, anvil) is accepted only with the dev-key verifiers flagged, so its build always
// shows the trusted-bootstrap banner; a mainnet one (Ethereum, Arbitrum One) only without them. The RPC URL ships in the
// bundle: never pass a URL with an API key in it (the default is the chain's public endpoint). The relay's URL and the
// public key its requests are sealed to (`automator pubkey` prints it) go together: the wallet sends nothing in the clear.
//
// The pool must settle the batches that this site makes orders for: on another one it would take no orders from anybody.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CHAINS = {
  1: { name: "Ethereum Mainnet", rpc: "https://eth.llamarpc.com", explorer: "https://etherscan.io", testnet: false },
  42161: { name: "Arbitrum One", rpc: "https://arb1.arbitrum.io/rpc", explorer: "https://arbiscan.io", testnet: false },
  421614: { name: "Arbitrum Sepolia", rpc: "https://sepolia-rollup.arbitrum.io/rpc", explorer: "https://sepolia.arbiscan.io", testnet: true },
  31337: { name: "Anvil", rpc: "http://127.0.0.1:8545", explorer: "", testnet: true },
};

/** The version of the batches that this site makes orders for: src/lib/automator.ts, where the wallet has it. */
export const BATCH_VERSION = Number(readFileSync(new URL("../src/lib/automator.ts", import.meta.url), "utf8").match(/export const BATCH_VERSION = (\d+);/)?.[1]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SAFE_VALUE = /^[^\s"'`$\\#]*$/; // one dotenv token, nothing to expand or comment out

function address(manifest, key) {
  const value = manifest.contracts?.[key];
  if (typeof value !== "string" || !ADDRESS.test(value) || /^0x0{40}$/.test(value)) throw new Error(`manifest: contracts.${key} is not an address`);
  return value;
}

/** "" when the manifest has no such contract; present, it must be an address. */
function optional(manifest, key) {
  const value = manifest.contracts?.[key];
  return value === undefined || value === "" ? "" : address(manifest, key);
}

function url(value, flag, { httpsOnly }) {
  if (!SAFE_VALUE.test(value)) throw new Error(`${flag}: not a plain URL`);
  const u = new URL(value);
  if (u.protocol !== "https:" && (httpsOnly || u.protocol !== "http:")) throw new Error(`${flag}: must be https`);
  if (u.username || u.password) throw new Error(`${flag}: credentials would ship in the public bundle`);
  return value.replace(/\/$/, "");
}

/**
 * The relay's URL and public key, or neither. The build checks the key itself (src/lib/config.ts). A line break after the key
 * is not part of it: GitHub keeps the one that comes along when a variable is pasted.
 */
function relay(automatorUrl, pasted) {
  const automatorPubkey = pasted?.trim();
  if (!automatorUrl !== !automatorPubkey) throw new Error("--automator-url and --automator-pubkey go together: without the relay's key the wallet sends it nothing");
  if (!automatorUrl) return ["", ""];
  if (!/^([0-9a-f]{2})+$/.test(automatorPubkey)) throw new Error("--automator-pubkey: not hex (print it with: automator pubkey)");
  return [url(automatorUrl, "--automator-url", { httpsOnly: false }), automatorPubkey];
}

/** The NEXT_PUBLIC_* variables for `manifest` (parsed JSON), as ordered [name, value] pairs. */
export function envFromManifest(manifest, { rpcUrl, automatorUrl, automatorPubkey } = {}) {
  const chainId = Number(manifest.chainId);
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`manifest: unsupported chain ${manifest.chainId}`);
  if (chain.testnet && manifest.devKeyVerifiers !== true) throw new Error("manifest: testnet requires devKeyVerifiers === true");
  if (!chain.testnet && manifest.devKeyVerifiers !== false) throw new Error("manifest: mainnet requires devKeyVerifiers === false");
  if (!BATCH_VERSION) throw new Error("src/lib/automator.ts has no BATCH_VERSION");
  if (manifest.batchVersion !== BATCH_VERSION) throw new Error(`manifest: the pool settles batches of ${manifest.batchVersion === undefined ? "an earlier version" : `version ${manifest.batchVersion}`}, and this site makes orders for version ${BATCH_VERSION}`);
  const deployBlock = Number(manifest.deployBlock);
  if (!Number.isSafeInteger(deployBlock) || deployBlock < 0) throw new Error("manifest: deployBlock is not a block number");
  const live = chainId !== 31337;
  const [relayUrl, relayKey] = relay(automatorUrl, automatorPubkey);
  return [
    ["NEXT_PUBLIC_CHAIN_ID", String(chainId)],
    ["NEXT_PUBLIC_CHAIN_NAME", chain.name],
    ["NEXT_PUBLIC_RPC_URL", url(rpcUrl ?? chain.rpc, "--rpc-url", { httpsOnly: live })],
    ["NEXT_PUBLIC_DARKPOOL_ADDRESS", address(manifest, "pool")],
    ["NEXT_PUBLIC_AUTOMATOR_URL", relayUrl],
    ["NEXT_PUBLIC_AUTOMATOR_PUBKEY", relayKey],
    ["NEXT_PUBLIC_DEPLOY_BLOCK", String(deployBlock)],
    ["NEXT_PUBLIC_LOG_CHUNK", "50000"],
    ["NEXT_PUBLIC_TESTNET", chain.testnet ? "1" : "0"],
    ["NEXT_PUBLIC_EXPLORER_URL", chain.explorer],
    ["NEXT_PUBLIC_DISCLOSURE_ADDRESS", chain.testnet ? address(manifest, "disclosure") : ""],
    ["NEXT_PUBLIC_TWETH_ADDRESS", address(manifest, chain.testnet ? "tWETH" : "token0")],
    ["NEXT_PUBLIC_TUSD_ADDRESS", address(manifest, chain.testnet ? "tUSD" : "token1")],
    ["NEXT_PUBLIC_BERRY_ADDRESS", chain.testnet ? address(manifest, "berrycoin") : optional(manifest, "token2")],
    ["NEXT_PUBLIC_OPTIONS_ADDRESS", chain.testnet ? address(manifest, "optionsMarket") : optional(manifest, "optionsMarket")],
  ];
}

export function render(pairs, source) {
  return [`# Generated by scripts/env-from-manifest.mjs from ${source}. Do not edit: regenerate.`, ...pairs.map(([k, v]) => `${k}=${v}`)].join("\n") + "\n";
}

function main(argv) {
  const args = [...argv];
  const flags = {};
  const positional = [];
  while (args.length) {
    const a = args.shift();
    if (["--rpc-url", "--automator-url", "--automator-pubkey", "--out"].includes(a)) {
      if (!args.length) throw new Error(`${a} needs a value`);
      flags[a] = args.shift();
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else positional.push(a);
  }
  if (positional.length !== 1) throw new Error("usage: env-from-manifest.mjs <deployments/<chainId>.json> [--rpc-url URL] [--automator-url URL --automator-pubkey HEX] [--out FILE]");
  const manifest = JSON.parse(readFileSync(positional[0], "utf8"));
  const text = render(envFromManifest(manifest, { rpcUrl: flags["--rpc-url"], automatorUrl: flags["--automator-url"], automatorPubkey: flags["--automator-pubkey"] }), positional[0]);
  if (flags["--out"]) {
    writeFileSync(flags["--out"], text, { mode: 0o644 });
    console.error(`env-from-manifest: wrote ${flags["--out"]} (chain ${manifest.chainId}, pool ${manifest.contracts.pool})`);
  } else process.stdout.write(text);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`env-from-manifest: ${e.message}`);
    process.exit(1);
  }
}
