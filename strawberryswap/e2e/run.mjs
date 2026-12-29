// FULL-STACK END-TO-END (local): anvil + real contracts + static frontend in real Chromium + the Go Automator.
//
//   browser (snarkjs in a Web Worker, mock wallet) ── deposit ─► DarkPool ◄── Go Automator (batch proof) ── signer ─► anvil
//                                                   ── 2 intents ─►        ── openings, sealed to the relay's key ─►
//                                                   ◄─ output notes recovered, withdrawn ─
//                                                                            Treasury ── gas ─► the relayer
//                                                   ── claim ─► FairLaunch ── BERRY ─► the user ── deposit, withdraw ─► DarkPool
//                                                   ── write ─► OptionsMarket
//                 token1 is destroyed in the pool: orders come back, and the token0 in them is withdrawn
//                 token1 leaves the dollar: ZkPriceFeed gives no price, and the page says why
//                 the relay is gone and there is no price: the browser takes two expired orders back by itself
//
// Needs: anvil/forge/cast, solc 0.8.26 (set SOLC), the Go binary (AUTOMATOR_BIN), Node + playwright (PLAYWRIGHT_MODULE),
// and snarkjs in circuits/node_modules. The proving artifacts are the committed dev keys, which match the verifiers
// script/DeployLocal.s.sol deploys: the batch prover's in bots/automator/zk (override with BATCH_WASM and BATCH_ZKEY,
// e.g. circuits/build/batch_swap_n4 after a fresh setup, with its verifier), the browser's join-split key in
// frontend/public/zk (scripts/prepare-zk.mjs prefers circuits/build/joinsplit when that holds a complete set).
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { openRequest, relayPrivateKey } from "./ohttp-gateway.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const env = process.env;
const SOLC = env.SOLC ?? "";
const AUTOMATOR_BIN = env.AUTOMATOR_BIN ?? (() => { throw new Error("set AUTOMATOR_BIN"); })();
const PW = createRequire(import.meta.url)(env.PLAYWRIGHT_MODULE ?? "playwright");
const PK0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil #0 (deployer)
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // anvil #1 (the retail user)
const RPC = "http://127.0.0.1:8545", SITE = "http://127.0.0.1:4173", RELAY = "http://127.0.0.1:8787";
const RELAY_ENV = { ...env, AUTOMATOR_OHTTP_KEY: randomBytes(32).toString("hex") }; // the relay's private key; the site gets its public half
const procs = [];
const log = (...a) => console.log("[e2e]", ...a);
const sh = (cmd, args, opts = {}) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  } catch (e) {
    // never echo the full command line (it can contain kilobytes of bytecode)
    throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} … failed:\n${String(e.stderr ?? e.message).slice(-1500)}`);
  }
};
const cast = (...a) => sh("cast", a).trim();
const bg = (name, cmd, args, opts = {}) => {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  const out = [];
  p.stdout.on("data", (d) => out.push(String(d)));
  p.stderr.on("data", (d) => out.push(String(d)));
  p.logs = () => out.join("");
  procs.push(p);
  p.name = name;
  return p;
};
const until = async (what, fn, ms = 60_000, step = 500) => {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, step));
  }
};

async function main() {
  // ------------------------------------------------------------------------------------------ chain + contracts
  bg("anvil", "anvil", ["--port", "8545", "--block-time", "2", "--silent"]);
  await until("anvil", async () => cast("chain-id", "--rpc-url", RPC) === "31337");
  const startBlock = cast("block-number", "--rpc-url", RPC);

  const hex = readFileSync(join(root, "contracts/test/fixtures/PoseidonT3Code.sol"), "utf8").match(/hex"([0-9a-f]+)"/)[1];
  const poseidon = JSON.parse(cast("send", "--private-key", PK0, "--rpc-url", RPC, "--json", "--create", "0x" + hex)).contractAddress;
  log("poseidon", poseidon);

  const forgeArgs = ["script", "script/DeployLocal.s.sol", "--rpc-url", RPC, "--private-key", PK0, "--broadcast", ...(SOLC ? ["--use", SOLC] : [])];
  const out = sh("forge", forgeArgs, { cwd: join(root, "contracts"), env: { ...env, POSEIDON: poseidon, USER, FOUNDRY_OFFLINE: "true" } });
  const addr = Object.fromEntries([...out.matchAll(/ADDR_(\w+)\s+(0x[0-9a-fA-F]{40})/g)].map((m) => [m[1], m[2]]));
  assert.ok(addr.POOL && addr.TOKEN0 && addr.TOKEN1 && addr.BERRY && addr.OPTIONS && addr.TREASURY, "deployment addresses not found");
  log("pool", addr.POOL);
  const sym = (t) => cast("call", t, "symbol()(string)", "--rpc-url", RPC).replaceAll('"', "");
  const [s0, s1] = [sym(addr.TOKEN0), sym(addr.TOKEN1)];
  const bal = (t, a) => BigInt(cast("call", t, "balanceOf(address)(uint256)", a, "--rpc-url", RPC).split(" ")[0]);
  const U = 10n ** 18n;
  const rpc = async (method, params) => (await (await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
  /** Every event `signature` of `address`: its transaction, and its unindexed words. */
  const events = async (address, signature) =>
    (await rpc("eth_getLogs", [{ address, topics: [cast("keccak", signature)], fromBlock: "0x0", toBlock: "latest" }]))
      .map((l) => ({ tx: l.transactionHash, words: (l.data.slice(2).match(/.{64}/g) ?? []).map((w) => BigInt(`0x${w}`)) }));

  // The testnet's own tokens, only for their faucets: the pool of this test has others, that anybody can mint
  const DEPLOYER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // anvil #0
  const faucetToken = (symbol, amount) => JSON.parse(sh("forge", ["create", "src/testnet/TestToken.sol:TestToken", "--rpc-url", RPC, "--private-key", PK0, "--broadcast", "--json", ...(SOLC ? ["--use", SOLC] : []),
    "--constructor-args", symbol, symbol, DEPLOYER, String(amount * U), "86400", String(100n * amount * U)], { cwd: join(root, "contracts"), env: { ...env, FOUNDRY_OFFLINE: "true" } })).deployedTo;
  const faucets = { tWETH: faucetToken("tWETH", 1n), tUSD: faucetToken("tUSD", 5_000n) };

  // ------------------------------------------------------------------------------------------ frontend (static export)
  log("building the static frontend …");
  sh("npm", ["run", "build"], {
    cwd: join(root, "frontend"),
    env: { ...env, NEXT_TELEMETRY_DISABLED: "1", REQUIRE_ZK: "1", NEXT_PUBLIC_CHAIN_ID: "31337", NEXT_PUBLIC_CHAIN_NAME: "Local", NEXT_PUBLIC_RPC_URL: RPC,
      NEXT_PUBLIC_TWETH_ADDRESS: faucets.tWETH, NEXT_PUBLIC_TUSD_ADDRESS: faucets.tUSD,
      NEXT_PUBLIC_DARKPOOL_ADDRESS: addr.POOL, NEXT_PUBLIC_BERRY_ADDRESS: addr.BERRY, NEXT_PUBLIC_OPTIONS_ADDRESS: addr.OPTIONS, NEXT_PUBLIC_DEPLOY_BLOCK: startBlock,
      NEXT_PUBLIC_AUTOMATOR_URL: RELAY, NEXT_PUBLIC_AUTOMATOR_PUBKEY: sh(AUTOMATOR_BIN, ["pubkey"], { env: RELAY_ENV }).trim() },
  });
  sh("npm", ["run", "verify:static"], { cwd: join(root, "frontend") });
  bg("site", "python3", ["-m", "http.server", "4173", "--bind", "127.0.0.1", "--directory", join(root, "frontend/out")]);

  // ------------------------------------------------------------------------------------------ signer gateway + Automator
  const signer = bg("signer", "node", [join(here, "dev-signer.mjs")]);
  const cfg = {
    listen: "127.0.0.1:8787", rpcUrl: RPC, signerUrl: "http://127.0.0.1:8788", chainId: 31337, pool: addr.POOL, deployBlock: Number(startBlock),
    batchSize: 4, minSwaps: 2, intervalSeconds: 15, jitterSeconds: 0, gasLimit: 6_000_000,
    snarkjs: join(root, "circuits/node_modules/.bin/snarkjs"),
    wasm: env.BATCH_WASM ?? join(root, "bots/automator/zk/main_n4.wasm"), zkey: env.BATCH_ZKEY ?? join(root, "bots/automator/zk/batch_swap_n4.zkey"),
    proverTmpDir: "/tmp", devAllowDirectEgress: true, // no Tor in CI; production refuses to start without it
  };
  mkdirSync(join(here, "build"), { recursive: true });
  writeFileSync(join(here, "build/automator.json"), JSON.stringify(cfg));
  const automator = bg("automator", AUTOMATOR_BIN, ["serve", "--config", join(here, "build/automator.json")], { env: RELAY_ENV });
  await until("automator", async () => (await fetch(`${RELAY}/healthz`)).status === 204, 20_000);
  log("automator up");

  // ------------------------------------------------------------------------------------------ the browser
  const browser = await PW.chromium.launch();
  const ctx = await browser.newContext();
  const sigs = [];
  await ctx.exposeFunction("__recordSig", (s) => void sigs.push(s));
  await ctx.addInitScript({ content: readFileSync(join(here, "wallet-mock.js"), "utf8").replace("__ACCOUNT__", USER) });
  const page = await ctx.newPage();
  const requests = [];
  // blob:/data: are in-page (snarkjs spawns helper workers from blobs); only real network requests count
  page.on("request", (r) => { if (/^https?:/.test(r.url())) requests.push({ url: r.url(), method: r.method(), bytes: r.postDataBuffer() ?? Buffer.alloc(0) }); });
  page.on("response", (r) => { if (r.status() === 404) log("404:", r.url()); });
  const pageErrors = new Set(); // checked at the end: an uncaught error breaks part of the page without stopping the flow
  page.on("pageerror", (e) => { pageErrors.add(e.message); log("PAGE ERROR:", e.message); });
  page.on("console", (m) => { if (m.type() === "error") log("console.error:", m.text().slice(0, 200)); });

  // --- options: the form does not wait for the list of series, which comes from the chain's events (held back here)
  let readEvents;
  const held = new Promise((r) => { readEvents = r; });
  const toRpc = (url) => url.href.startsWith(RPC);
  await page.route(toRpc, async (route) => {
    const q = (route.request().postData() ?? "").toLowerCase();
    if (q.includes("eth_getlogs") && q.includes(addr.OPTIONS.toLowerCase())) await held;
    await route.continue();
  });
  await page.goto(`${SITE}/options/`);
  await page.getByText("0x7099…79C8").waitFor({ timeout: 30_000 }); // the mock wallet is already authorised
  await page.getByText(`Wallet ${s0}: 10,000`).waitFor({ timeout: 30_000 });
  const write = page.getByRole("button", { name: "Write 5 CALL contract" }); // the form's defaults: 1 tWETH each
  assert.ok(await write.isEnabled(), "the form is ready to use");
  assert.equal(await page.getByText("Loading OptionsMarket series").count(), 1, "while the list is still loading");
  readEvents();
  await page.getByText("No option series created on-chain yet.", { exact: false }).waitFor({ timeout: 30_000 });
  await page.unroute(toRpc);
  await write.click();
  const series = page.locator("li", { hasText: `${s0}/${s1}` });
  await series.getByRole("button", { name: "Close 5 before expiry" }).waitFor({ timeout: 60_000 }); // offered to who wrote 5 and holds them
  assert.equal(bal(addr.TOKEN0, addr.OPTIONS), 5n * U, "each contract is fully covered");
  log(`wrote 5 calls, covered by 5 ${s0}; the new series is on the list`);

  // --- claim BERRY from the fair launch: the browser finds the account in the claim list and proves its allocation
  const nav = page.getByRole("navigation", { name: "Main" }).getByRole("link");
  assert.deepEqual(await nav.allInnerTexts(), ["Trade", "Options", "Portfolio"], "the frozen modules have no tab");
  await nav.filter({ hasText: "Portfolio" }).click();
  const allocation = 25_000n * U; // contracts/fairlaunch/allocations.testnet.json
  assert.equal(bal(addr.BERRY, USER), 0n);
  await page.getByRole("button", { name: "Claim 25,000 BERRY" }).click({ timeout: 60_000 });
  await page.getByText("Claimed: 25,000 BERRY were paid to this address.").waitFor({ timeout: 60_000 });
  assert.equal(bal(addr.BERRY, USER), allocation, "the fair launch paid the allocation");
  assert.equal(await page.getByRole("button", { name: /^Claim / }).count(), 0, "an allocation is claimed once");
  log("claimed 25,000 BERRY from the fair launch");
  await page.getByRole("link", { name: "Hold them privately" }).click(); // leads to the deposit form
  await page.waitForURL(`${SITE}/trade/#shielded-wallet`);
  await page.waitForFunction(() => {
    const [card, header] = ["#shielded-wallet", "header"].map((q) => document.querySelector(q).getBoundingClientRect());
    return card.top >= header.bottom && card.top < innerHeight; // in view, and not under the fixed header
  });

  // --- test tokens, from any page: the banner's link leads to the card, and each faucet pays once a day
  await page.getByRole("link", { name: "Get test tokens" }).click();
  await page.waitForURL(`${SITE}/trade/#test-tokens`);
  const tokens = page.locator("#test-tokens");
  for (const [symbol, amount, text] of [["tWETH", 1n, "Get 1 tWETH"], ["tUSD", 5_000n, "Get 5,000 tUSD"]]) {
    const row = tokens.locator("li", { hasText: symbol });
    await row.getByRole("button", { name: text }).click({ timeout: 30_000 });
    await tokens.getByText(`${text} confirmed`, { exact: false }).waitFor({ timeout: 30_000 });
    assert.equal(bal(faucets[symbol], USER), amount * U, `the faucet paid ${amount} ${symbol}`);
    await row.getByRole("button", { name: "Again in 24 h" }).waitFor({ timeout: 10_000 });
    assert.ok(await row.getByRole("button").isDisabled(), "a second time on the same day would revert");
    await row.getByText(`in your wallet: ${amount.toLocaleString("en")}`, { exact: true }).waitFor({ timeout: 10_000 });
  }
  log("got 1 tWETH and 5,000 tUSD from their faucets");

  await page.getByRole("button", { name: "Unlock shielded wallet" }).click();
  log("unlocking (downloads + verifies ~11 MB of proving artifacts, then scans the chain) …");
  await page.getByText("local tree == on-chain root").waitFor({ timeout: 180_000 });
  log("wallet unlocked and in sync");

  // --- deposit 1000 of each token of the pair and 1000 BERRY, which the pool keeps but does not trade (real proofs,
  // generated in the worker)
  const tile = (symbol) => page.locator("#shielded-wallet .card-inset", { hasText: `Shielded ${symbol}` });
  let deposits = 0;
  for (const [symbol, token] of [[s0, addr.TOKEN0], [s1, addr.TOKEN1], ["BERRY", addr.BERRY]]) {
    const [mine, pools] = [bal(token, USER), bal(token, addr.POOL)];
    // The token pickers are custom listboxes: open one and pick the token.
    await page.getByRole("button", { name: /^Deposit asset:/ }).click();
    await page.getByRole("listbox", { name: "Deposit asset" }).getByRole("option", { name: symbol, exact: true }).click();
    assert.equal(await page.getByText("its issuer, can destroy").count(), 0, "a test token has no such issuer (src/lib/issuerNote.ts)");
    await page.locator('input[aria-label="Deposit amount"]').fill("1000");
    const t0 = Date.now();
    await page.getByRole("button", { name: "Deposit", exact: true }).click();
    await page.getByText("✓ Recovering the new note from chain events").nth(deposits++).waitFor({ timeout: 240_000 });
    log(`deposited 1,000 ${symbol} in ${((Date.now() - t0) / 1000).toFixed(1)} s (incl. proof generation)`);
    assert.deepEqual([mine - bal(token, USER), bal(token, addr.POOL) - pools], [1000n * U, 1000n * U], `1000 ${symbol} went from the user to the pool`);
    await tile(symbol).getByText("1,000", { exact: true }).waitFor({ timeout: 10_000 });
  }

  // --- private swaps: 100 token0 for token1, and 100 token1 for token0. No batch has fewer than two orders, so the first
  // one waits for the second.
  await page.getByText("≤ 0.05% fee", { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByText("A batch needs at least 2 orders", { exact: false }).waitFor({ timeout: 10_000 });
  let orders = 0;
  const order = async (symbol, amount) => {
    await page.getByRole("button", { name: /^Asset to sell:/ }).click();
    await page.getByRole("listbox", { name: "Asset to sell" }).getByRole("option", { name: symbol, exact: true }).click();
    await page.locator('input[aria-label="Amount to sell"]').fill(amount);
    const t1 = Date.now();
    await page.getByRole("button", { name: "Shield & Swap (ZK)" }).click(); // the swap card's primary action
    await page.getByText("✓ Sending the intent to the Automator").nth(orders++).waitFor({ timeout: 300_000 });
    log(`intent to sell ${amount} ${symbol} created + sent in ${((Date.now() - t1) / 1000).toFixed(1)} s`);
  };
  await fetch("http://127.0.0.1:8788/fail-next", { method: "POST" });
  for (const symbol of [s0, s1]) await order(symbol, "100");

  // --- the first transaction fails on the chain, as when the oracle moves just before it is mined. Once its proof is of no
  // use to anybody, five minutes after its clock, the Automator queues the orders again.
  const failed = await until("a batch that fails", () => signer.logs().match(/made to fail: (0x[0-9a-f]{64})/)?.[1], 90_000);
  await until("its receipt", async () => (await rpc("eth_getTransactionReceipt", [failed])).status === "0x0");
  assert.ok(!automator.logs().includes("its orders are queued again"), "not while it could still settle");
  await rpc("evm_increaseTime", [301]);

  // --- the Go Automator proves and settles the batch; the browser then reads from the chain what each was paid
  log("the first batch failed on the chain; waiting for the Automator to settle another (Go prover) …");
  await page.locator("li", { hasText: "→ ≥" }).getByText("settled", { exact: true }).nth(1).waitFor({ timeout: 480_000 });
  assert.match(automator.logs(), /its orders are queued again" orders=2/, "both went back to the queue");
  log("both intents settled; output notes recovered by the wallet");

  // --- what the chain shows: one batch, its net flow, and a fee on that alone
  const batches = await events(addr.POOL, "BatchSettled(uint256,uint256,uint256,uint256,uint32)");
  assert.equal(batches.length, 1, "the two orders went in one batch");
  const [in0, in1, out0, out1] = batches[0].words;
  assert.ok(in0 > 49n * U && in0 < 51n * U && in1 === 0n && out0 === 0n && out1 > 99n * U && out1 < 101n * U, `only the net flow is public: ${[in0, in1, out0, out1]}`);
  const [[fee0, fee1, cut0, cut1]] = (await events(addr.POOL, "BatchFee(uint256,uint256,uint256,uint256)")).map((e) => e.words);
  const f = ((out1 + fee1) * 5n) / 10_000n;
  assert.ok(fee0 === 0n && cut0 === 0n && fee1 >= f && fee1 < f + 2n, `5 bps of the ${s1} the pool added: ${fee1}, want ${f}`);
  assert.equal(cut1, fee1 / 5n, "a fifth of it for the Treasury");
  log(`one batch: net +${Number(in0 / 10n ** 15n) / 1000} ${s0}, -${Number(out1 / 10n ** 15n) / 1000} ${s1}, fee ${Number(fee1 / 10n ** 12n) / 1e6} ${s1}`);

  // --- the relayer's gas, in token1: never more than what the receipt says it cost at the oracle's price
  const [paid] = await events(addr.TREASURY, "Reimbursed(address,address,uint256,uint256)");
  assert.equal(paid.tx, batches[0].tx, "paid in the same transaction");
  const receipt = await rpc("eth_getTransactionReceipt", [paid.tx]);
  const { baseFeePerGas } = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
  const cost = (BigInt(receipt.gasUsed) * BigInt(baseFeePerGas) * 2n * U) / U; // DevLiveOracle: 2 token1 per ETH
  assert.equal(bal(addr.TOKEN1, receipt.from), paid.words[0], "the relayer has it");
  assert.ok(paid.words[0] <= cost && paid.words[0] * 100n >= cost * 90n, `paid ${paid.words[0]} for a cost of ${cost}`);
  log(`settleBatch used ${BigInt(receipt.gasUsed)} gas; the Treasury paid back ${Number((paid.words[0] * 1000n) / cost) / 10} % of its cost`);

  // --- withdraw the output notes, then the BERRY: each returns what reached the user's public balance
  let withdrawals = 0;
  const withdraw = async (symbol, token, note = "") => { // `note`: which one, by the start of its amount
    const before = bal(token, USER);
    await page.locator("li", { hasText: symbol }).filter({ hasText: note }).getByRole("button", { name: "Withdraw" }).click();
    await page.getByText("✓ Updating balances").nth(withdrawals++).waitFor({ timeout: 240_000 });
    return bal(token, USER) - before;
  };
  const milli = (x) => Number(x / 10n ** 15n) / 1000;
  const gained1 = await withdraw(s1, addr.TOKEN1, "199.9");
  assert.ok(gained1 > 199_900n * (U / 1000n) && gained1 < 200n * U, `100 × price(≈2), less the batch's fee: got ${gained1}`);
  const gained0 = await withdraw(s0, addr.TOKEN0, "50.0");
  assert.ok(gained0 > 50n * U && gained0 < 50_010n * (U / 1000n), `the other order was offset inside the batch and paid no fee: got ${gained0}`);
  log(`withdrew ${milli(gained1)} ${s1} and ${milli(gained0)} ${s0} to the public balance`);
  assert.equal(await withdraw("BERRY", addr.BERRY), 1000n * U, "the BERRY note was withdrawn whole");
  assert.equal(bal(addr.BERRY, addr.POOL), 0n, "the pool keeps no BERRY of its own");
  await tile("BERRY").getByText("0", { exact: true }).waitFor({ timeout: 10_000 });
  log("withdrew the 1,000 BERRY");

  // --- token1's issuer destroys all that the pool has of it (docs/INVARIANTS.md, I-EXIT). The pool refuses to trade, so
  // the relay sends nothing. After an hour, when their time is over, it gives two orders back in a batch without swaps, and
  // the token0 in them can be withdrawn.
  const slot = cast("index", "address", addr.POOL, "3"); // MockERC20.balanceOf
  const set = (x) => rpc("anvil_setStorageAt", [addr.TOKEN1, slot, `0x${x.toString(16).padStart(64, "0")}`]);
  const whole = bal(addr.TOKEN1, addr.POOL);
  await set(0n);
  assert.equal(bal(addr.TOKEN1, addr.POOL), 0n);
  for (const symbol of [s0, s1]) await order(symbol, "10");
  await until("the relay to see that the pool refuses the swaps", () => automator.logs().includes("batch with swaps held back: the pool refuses it"), 90_000);
  assert.equal((await events(addr.POOL, "BatchSettled(uint256,uint256,uint256,uint256,uint32)")).length, 1, "nothing was settled");
  await rpc("evm_increaseTime", [3_700]);
  await page.locator("li", { hasText: "→ ≥" }).getByText("refunded", { exact: true }).nth(1).waitFor({ timeout: 180_000 });
  assert.equal(await withdraw(s0, addr.TOKEN0, "10"), 10n * U, "the token0 of that order, to the wei");
  await set(whole);
  log(`with all of its ${s1} destroyed the pool gave both orders back, and the ${s0} was withdrawn`);

  // --- the quote asset leaves the dollar: the price feed's own check stops the pool (docs/FAIRLAUNCH_SPEC.md, 4.1), and the
  // page says why. The pool's oracle becomes the real ZkPriceFeed, by its code; a verifier that takes any proof and
  // Chainlink's feed are a few bytes each.
  const [VERIFIER, CHAINLINK, ID] = [`0x${"0".repeat(36)}1a7d`, `0x${"0".repeat(36)}1a7c`, `0x${"11".repeat(32)}`];
  const chainlink = (usd) => rpc("anvil_setCode", [CHAINLINK, usd ? `0x60085f5263${usd.toString(16).padStart(8, "0")}6020524260605260a05ff3` : "0x5f5ffd"]); // (8, usd, 0, now, 0), or an error
  await rpc("anvil_setCode", [VERIFIER, "0x60015f5260205ff3"]);
  await chainlink(99_990_000);
  const settings = cast("abi-encode", "f((address,bytes32,bytes32,uint64,uint256,uint256,address,uint256,uint256))", `(${VERIFIER},${ID},${ID},30,1,${10n ** 24n},${CHAINLINK},200,90000)`);
  const { bytecode } = JSON.parse(readFileSync(join(root, "contracts/out/ZkPriceFeed.sol/ZkPriceFeed.json"), "utf8"));
  const feed = JSON.parse(cast("send", "--private-key", PK0, "--rpc-url", RPC, "--json", "--create", bytecode.object + settings.slice(2))).contractAddress;
  const oracle = cast("call", addr.POOL, "oracle()(address)", "--rpc-url", RPC);
  await rpc("anvil_setCode", [oracle, cast("code", feed, "--rpc-url", RPC)]);
  const pushPrice = () => {
    const now = cast("block", "latest", "--field", "timestamp", "--rpc-url", RPC);
    cast("send", oracle, "submit((bytes32,bytes32,uint256,uint64),bytes)", `(${ID},${ID},${2n * U},${now})`, "0x01", "--private-key", PK0, "--rpc-url", RPC);
  };
  const extractable = () => cast("call", addr.POOL, "extractableValue()(uint256)", "--rpc-url", RPC);
  const status = (text) => page.getByTestId("market-oracle").getByText(text, { exact: true }).waitFor({ timeout: 30_000 });
  pushPrice();
  extractable();
  await status("fresh");
  await page.locator('input[aria-label="Amount to sell"]').fill("1");
  await chainlink(97_120_000);
  assert.throws(extractable, /StaleOracle|0x[0-9a-f]{8}/, "the pool stops at once, with a price a few seconds old");
  await status(`stopped: ${s1} at $0.9712`);
  await page.getByText(`${s1} is at $0.9712`, { exact: false }).waitFor({ timeout: 10_000 });
  assert.match(await page.getByTestId("market-oracle").innerText(), /\b2\b[\s\S]*Observed\s+\d+ (s|min) ago/, "and the last price is still shown, with its age");
  await chainlink(undefined);
  await status(`stopped: no price of ${s1}`);
  await page.getByText(`Chainlink has no recent price of ${s1}`, { exact: false }).waitFor({ timeout: 10_000 });
  await chainlink(100_010_000);
  pushPrice();
  extractable();
  await status("fresh");
  log(`with ${s1} at $0.9712, and then without a price of it, the pool stopped at once and the page said why`);

  // --- the relay is gone for good, and there is no price either: two orders whose time is over come back from the browser
  // alone, in one batch that the user's own account sends (docs/MAINNET_DECENTRALIZATION.md, 4.5)
  await chainlink(undefined);
  await status(`stopped: no price of ${s1}`);
  for (const symbol of [s0, s1]) await order(symbol, "73");
  automator.kill("SIGKILL");
  await until("the relay to be gone", () => fetch(`${RELAY}/healthz`).then(() => false, () => true));
  const settled = () => events(addr.POOL, "BatchSettled(uint256,uint256,uint256,uint256,uint32)");
  const batchesBefore = (await settled()).length;
  const refunded = page.locator("li", { hasText: "→ ≥" }).getByText("refunded", { exact: true });
  const refundedBefore = await refunded.count();
  assert.equal(await page.getByTestId("expired-orders").count(), 0, "nothing to take back while their time runs");
  await rpc("evm_increaseTime", [3_700]);
  const expired = page.getByTestId("expired-orders");
  await expired.getByText("2 orders have expired", { exact: true }).waitFor({ timeout: 60_000 });
  const batchKey = () => requests.filter((r) => r.url.startsWith(`${SITE}/zk/batch/`)).length;
  assert.equal(batchKey(), 0, "its proving key is not downloaded before it is needed");
  const t2 = Date.now();
  await expired.getByRole("button", { name: "Take back without a relay" }).click();
  await refunded.nth(refundedBefore + 1).waitFor({ timeout: 240_000 });
  const took = ((Date.now() - t2) / 1000).toFixed(1);
  await expired.waitFor({ state: "detached", timeout: 30_000 });
  assert.equal(batchKey(), 3, "the witness generator, the proving key and the verification key, once");
  const own = (await settled()).slice(batchesBefore);
  assert.deepEqual(own.map((b) => b.words.slice(0, 4)), [[0n, 0n, 0n, 0n]], "one batch for both, which moved nothing in the pool");
  const sent = await rpc("eth_getTransactionReceipt", [own[0].tx]);
  assert.equal(sent.from.toLowerCase(), USER.toLowerCase(), "sent by the user's own account");
  assert.equal(await withdraw(s0, addr.TOKEN0, "73"), 73n * U, "to the wei");
  assert.equal(await withdraw(s1, addr.TOKEN1, "73"), 73n * U, "to the wei");
  log(`with no relay and no price, the browser took two expired orders back in ${took} s with ${BigInt(sent.gasUsed)} gas, and both were withdrawn`);

  // ------------------------------------------------------------------------------------------ privacy assertions on everything the page sent
  const hosts = new Set(requests.map((r) => new URL(r.url).host));
  assert.deepEqual([...hosts].sort(), ["127.0.0.1:4173", "127.0.0.1:8545", "127.0.0.1:8787"], `the page talked to unexpected hosts: ${[...hosts]}`);
  // The claim list is fetched whole: neither the site nor the relay learns which account looked itself up.
  assert.equal(requests.filter((r) => r.url.startsWith(`${SITE}/fairlaunch/`)).length, 1, "the claim list was fetched once");

  // What a proxy in front of the relay sees: one path and one size, whether the page checks the relay, sends an order
  // or asks how it is going. What only the relay's key opens follows.
  const relay = requests.filter((r) => r.url.startsWith(RELAY));
  assert.deepEqual([...new Set(relay.map((r) => `${r.method} ${r.url} ${r.bytes.length}`))], [`POST ${RELAY}/v1/ohttp ${7 + 65 + 1024 + 16}`], "every request to the relay looks the same");
  const key = relayPrivateKey(RELAY_ENV.AUTOMATOR_OHTTP_KEY);
  const opened = relay.map((r) => openRequest(key, r.bytes).request);
  for (const [i, r] of relay.entries()) r.body = JSON.stringify(opened[i]);
  for (const r of requests) r.body ??= r.bytes.toString("utf8");
  const asked = (what) => opened.filter((r) => `${r.method} ${r.path}`.match(what));
  const [checks, posts, polls] = [asked(/^GET \/v1\/info$/), asked(/^POST \/v1\/intents$/), asked(/^GET \/v1\/intents\/[0-9a-f]{32}$/)];
  assert.equal(checks.length + posts.length + polls.length, opened.length, "the page asked the relay for something else");
  assert.ok(checks.length >= 1 && posts.length >= 1 && polls.length >= 1, "a check, the intent and its status");
  // A note created seconds ago can still be unknown to the relay (its on-demand resync runs at most every 15 s); the
  // wallet then re-sends the SAME opening every 5 s until it is accepted (usePrivateSwap.postOpening). The property is
  // therefore "one distinct opening per order, byte-identical on every attempt", not "one HTTP request".
  assert.equal(new Set(posts.map((p) => p.body)).size, orders, "exactly one opening per order was transmitted (retries re-send the same bytes)");
  for (const p of posts) assert.deepEqual(Object.keys(JSON.parse(p.body)).sort(), ["deadline", "destBlinding", "destPubKey", "dir", "maxSlipBps", "minOut", "refundPubKey", "value"], "the relay received only the intent opening");
  for (const r of opened) {
    assert.deepEqual([r.scheme, r.authority, r.fields, r.trailers], ["https", new URL(RELAY).host, r.body ? { "content-type": "application/json" } : {}, ""], "nothing else travels with a request");
    assert.ok(r.padding.every((x) => x === 0), "the padding carries nothing");
  }

  const account = USER.slice(2).toLowerCase();
  assert.ok(!requests.some((r) => !r.url.startsWith(RPC) && `${r.url} ${r.body}`.toLowerCase().includes(account)), "the user's address reached the site or the relay");
  assert.ok(sigs.length >= 1, "the wallet signed the key-derivation message");
  for (const r of requests) {
    for (const s of sigs) assert.ok(!r.url.includes(s) && !r.body.includes(s), "the key-derivation signature leaked in a request");
    if (!r.url.startsWith(RPC)) assert.ok(!/inPrivKey|privKey|witness/i.test(r.body), `a witness/private field left the device in ${r.url}`);
  }
  log(`privacy: ${requests.length} requests to 3 local hosts only; ${relay.length} sealed ones to the relay, all alike, with ${checks.length} checks, ${orders} intent openings (sent ${posts.length}x, 8 fields) and ${polls.length} status polls; the signature never left the page`);

  assert.deepEqual([...pageErrors], [], "the page threw errors");
  await browser.close();
  log("E2E PASSED");
}

let failed = false;
try { await main(); } catch (e) {
  failed = true;
  console.error("[e2e] FAILED:", e);
  for (const p of procs) if (["automator", "signer"].includes(p.name)) console.error(`--- ${p.name} output ---\n${p.logs().slice(-3000)}`);
} finally {
  for (const p of procs) p.kill("SIGKILL");
}
process.exit(failed ? 1 : 0);
