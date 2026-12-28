// How long a browser takes to prove each circuit the wallet would run, and that the proofs hold: headless Chromium, snarkjs
// in a Web Worker, artifacts in memory (as frontend/src/zk/prover.worker.ts does). Each proof is verified here, and a proof
// of innocence must stop verifying when its tag changes.
//   node scripts/setup-dev.mjs joinsplit poi poi_path          (dev keys)
//   PLAYWRIGHT_MODULE=/path/to/playwright [RUNS=5] node scripts/bench-browser.mjs
// Behind `taskset -c 0` it runs on one core, which stands in for a slow machine (Chromium's own CPU throttle does not: it
// never reaches the prover's worker threads).
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { availableParallelism, cpus } from "node:os";
import * as snarkjs from "snarkjs";
import { init, Tree, makeNote, dummyNote, buildInput, stringify } from "../test/lib.mjs";
import { MiniPool, recordsFromEvents, poiSet, historyTree, buildPoiInput } from "../test/poi.lib.mjs";

const RUNS = Number(process.env.RUNS ?? 5);
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");

const h = await init();
const E = 10n ** 18n, tree = new Tree(h), mine = makeNote(h, { value: 100n * E });
for (let i = 0; i < 5; i++) tree.insert(makeNote(h, { value: 1n }).commitment);
const index = tree.insert(mine.commitment);
const pool = new MiniPool(h), order = pool.order(pool.deposit(100n * E));
pool.settle([order, pool.order(pool.deposit(7n * E))]);
const direct = pool.withdraw(pool.deposit(5n * E)), payout = pool.withdraw(order.payout), records = recordsFromEvents(pool.events), set = poiSet(h, records, () => true);
const circuits = {
  joinsplit: buildInput(h, tree, { ins: [{ note: mine, index }, null], outs: [dummyNote(h), dummyNote(h)], publicOut: 100n * E, ext: 1n }),
  poi: buildPoiInput({ set, withdrawal: direct, tag: 5n }),
  poi_path: buildPoiInput({ set, history: historyTree(h, records), withdrawal: payout, tag: 5n }),
};
// One more circuit with join-split inputs may be named: EXTRA=name:dir, for measuring a variant (docs/POI_DESIGN.md, option A).
const dirs = Object.fromEntries(Object.keys(circuits).map((n) => [n, `build/${n}`]));
if (process.env.EXTRA) {
  const [name, dir] = process.env.EXTRA.split(":"), p = tree.path(index), none = { pathElements: Array(20).fill(0n), pathIndices: Array(20).fill(0) };
  circuits[name] = { ...circuits.joinsplit, aspRoot: tree.root, aspPathElements: [p.pathElements, none.pathElements], aspPathIndices: [p.pathIndices, none.pathIndices] };
  dirs[name] = dir;
}

const WORKER = `importScripts("/snarkjs.js");
onmessage = async ({ data: { wasm, zkey, input } }) => {
  try {
    const get = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer()), w = await get(wasm), z = await get(zkey), ms = [];
    let last;
    for (let i = 0; i < ${RUNS + 1}; i++) { const t = performance.now(); last = await snarkjs.groth16.fullProve(input, { type: "mem", data: w }, { type: "mem", data: z }); ms.push(performance.now() - t); }
    postMessage({ ms, ...last });
  } catch (e) { postMessage({ error: String(e) }); }
};`;
const files = { "/": ["text/html", "<!doctype html><title>bench</title>"], "/worker.js": ["text/javascript", WORKER], "/snarkjs.js": ["text/javascript", readFileSync("node_modules/snarkjs/build/snarkjs.min.js")] };
for (const [n, d] of Object.entries(dirs)) { files[`/${n}.wasm`] = ["application/wasm", readFileSync(`${d}/${n}_js/${n}.wasm`)]; files[`/${n}.zkey`] = ["application/octet-stream", readFileSync(`${d}/${n}.zkey`)]; }
const server = createServer((q, r) => { const f = files[q.url]; r.writeHead(f ? 200 : 404, f ? { "content-type": f[0] } : {}); r.end(f?.[1]); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));

const browser = await chromium.launch();
let bad = 0;
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  console.log(`${browser.browserType().name()} ${browser.version()}, ${availableParallelism()} × ${cpus()[0].model}; median of ${RUNS} proofs after one warm-up`);
  for (const [name, input] of Object.entries(circuits)) {
    const r = await page.evaluate(({ name, input }) => new Promise((ok) => { const w = new Worker("/worker.js"); w.onmessage = (e) => { w.terminate(); ok(e.data); }; w.postMessage({ wasm: `/${name}.wasm`, zkey: `/${name}.zkey`, input }); }), { name, input: stringify(input) });
    if (r.error) throw new Error(`${name}: ${r.error}`);
    const [first, ...ms] = r.ms, sorted = [...ms].sort((x, y) => x - y), s = (x) => (x / 1000).toFixed(2);
    const vkey = JSON.parse(readFileSync(`${dirs[name]}/${name}.vkey.json`, "utf8"));
    const valid = await snarkjs.groth16.verify(vkey, r.publicSignals, r.proof);
    const other = [...r.publicSignals]; other[other.length - 1] = String(BigInt(other.at(-1)) + 1n); // the tag (or the join-split's last input)
    const rebound = await snarkjs.groth16.verify(vkey, other, r.proof);
    if (!valid || rebound) bad++;
    console.log(`${name.padEnd(12)} ${s(sorted[sorted.length >> 1])} s  (${s(sorted[0])} to ${s(sorted.at(-1))}; first ${s(first)})  zkey ${(files[`/${name}.zkey`][1].length / 1e6).toFixed(1)} MB, wasm ${(files[`/${name}.wasm`][1].length / 1e6).toFixed(1)} MB  ${valid ? "verifies" : "DOES NOT VERIFY"}, ${rebound ? "AND FOR ANOTHER TAG TOO" : "and not for another last input"}`);
  }
} finally { await browser.close(); server.close(); }
process.exit(bad ? 1 : 0);
