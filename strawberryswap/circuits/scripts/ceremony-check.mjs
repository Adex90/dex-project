// Checks a trusted setup from its public files, and rehearses one. Anyone can run it: docs/CEREMONY_C0_RUNBOOK.md.
//   node scripts/ceremony-check.mjs phase1     <file.ptau>
//   node scripts/ceremony-check.mjs transcript <circuit> <file.ptau> [at least this many contributors: 10]
//   node scripts/ceremony-check.mjs record     <file.ptau> [contributors: 10]
//   node scripts/ceremony-check.mjs release                 the keys that contracts, wallet, relay and oracle ship with
//   node scripts/ceremony-check.mjs rehearse   [file.ptau] [circuit …: poi]
// `record` checks the ceremony of every circuit that has a verifier on the chain, and that what ships came out of it. Only if
// all of it holds does it write contracts/src/verifiers/ceremony.json, which `release` and script/DeployVerifiers.s.sol want.
// `rehearse` runs a whole ceremony with throwaway contributions in a temporary directory, checks it, and then checks that
// broken ones are refused. It takes about a minute with poi, the smallest circuit, and several with the others; with
// joinsplit it also rehearses the wallet's release step. Exit code 0 only if everything holds.
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as snarkjs from "snarkjs";
import { contributionsOf, hasContributions, hashFile, jsonKey, madeFrom, MIN_CONTRIBUTORS, PUBLIC_PHASE1, readJson, readPhase1, RECORD, RECORD_FORMAT, sameKey, solidityKey } from "./ceremony.lib.mjs";

process.removeAllListeners("warning"); // snarkjs leaves files to the garbage collector, and node says so each time
const run = promisify(execFile), root = resolve(dirname(fileURLToPath(import.meta.url)), "../.."); // strawberryswap/
const template = { groth16: readFileSync(join(root, "circuits/node_modules/snarkjs/templates/verifier_groth16.sol.ejs"), "utf8") };

/** Collects the findings of a check: `ok(condition, what)`. */
const report = (print = console.log) => {
  const failed = [];
  return { failed, ok: (yes, what) => { print(`  ${yes ? "ok" : "NO"}  ${what}`); if (!yes) failed.push(what); return yes; } };
};

function phase1(file, r, rehearsal = false) {
  const p = readPhase1(file), isPublic = hashFile(file, "blake2b512") === PUBLIC_PHASE1.blake2b[p.power];
  if (rehearsal && !isPublic) { console.log(`  --  phase 1: 2^${p.power}, NOT the public one: good for a rehearsal only`); return p; }
  r.ok(isPublic, `phase 1: its BLAKE2b hash is the public file's for 2^${p.power}`);
  r.ok(p.power >= 16, `phase 1: at least 2^16 (it has 2^${p.power})`);
  r.ok(p.prepared, "phase 1: prepared for phase 2");
  r.ok(madeFrom(p, PUBLIC_PHASE1), "phase 1: its alpha and beta are the public ones");
  return p;
}

/** The slow part: `zkey verify` recomputes the circuit's key from phase 1 and follows the contributions from there. It runs
 *  in a process of its own (this file, as `verify`), so that several circuits can be verified at once. */
const verified = async (circuit, ptau, dir = `build/${circuit}`) => JSON.parse((await run(process.execPath, [fileURLToPath(import.meta.url), "verify", circuit, resolve(ptau), resolve(dir)], { maxBuffer: 1 << 26 })).stdout);
async function verify(circuit, ptau, dir) {
  const log = [], logger = { info: (m) => log.push(m), error: (m) => log.push(m), warn() {}, debug() {} };
  const valid = await snarkjs.zKey.verifyFromR1cs(join(dir, `${circuit}.r1cs`), ptau, join(dir, `${circuit}.prod.zkey`), logger);
  return { valid, contributions: contributionsOf(log) };
}

/** Everything that build/<circuit>/ says about its ceremony, against what `verified` found in the key. */
async function transcript(circuit, ptau, r, found, { dir = `build/${circuit}`, contributors = MIN_CONTRIBUTORS, phase = PUBLIC_PHASE1 } = {}) {
  const file = (suffix) => join(dir, circuit + suffix), said = readJson(join(dir, "ceremony-attestation.json")), people = found.contributions.slice(0, -1), last = found.contributions.at(-1);
  r.ok(found.valid, `${circuit}: zkey verify: this circuit, this phase 1, and an unbroken chain of contributions`);
  r.ok(people.length >= contributors && people.every((c) => !c.beacon) && new Set(people.map((c) => c.name)).size === people.length, `${circuit}: ${people.length} contributions by different names (at least ${contributors})`);
  r.ok(!!last?.beacon && last.beacon === said.beacon && last.iterations === said.beaconIterations && !!said.beaconSource, `${circuit}: closed by the beacon that was announced (${said.beaconSource})`);
  const attested = readdirSync(join(dir, "ceremony")).filter((f) => /^step_\d{4}\.json$/.test(f)).sort().map((f) => ({ ...readJson(join(dir, "ceremony", f)), zkey: join(dir, "ceremony", f.replace(".json", ".zkey")) }));
  r.ok(attested.length === people.length + 1 && people.every((c, i) => attested[i + 1].contributor === c.name && attested[i + 1].contributionHash === c.hash && attested[i + 1].previousSha256 === attested[i].sha256),
    `${circuit}: every contributor's attestation names the contribution in the key, and the file before it`);
  r.ok(said.r1csSha256 === hashFile(file(".r1cs")) && said.phase1Blake2b === hashFile(ptau, "blake2b512") && said.zkeySha256 === hashFile(file(".prod.zkey")) && attested.every((a) => !existsSync(a.zkey) || hashFile(a.zkey) === a.sha256),
    `${circuit}: the attestations' hashes are the files'`);
  await keys(circuit, { zkey: file(".prod.zkey"), vkey: file(".prod.vkey.json"), solidity: file(".ProdVerifier.sol") }, r, phase);
}

/** The three forms of one verification key: inside the proving key, as JSON for the prover, and in Solidity for the chain. */
async function keys(circuit, { zkey, vkey, solidity }, r, phase = PUBLIC_PHASE1) {
  const missing = [zkey, vkey, solidity].filter((f) => !existsSync(f)).map((f) => f.replace(`${root}/`, ""));
  if (missing.length) { r.ok(false, `${circuit}: missing ${missing.join(", ")}`); return; }
  const own = await snarkjs.zKey.exportVerificationKey(zkey), k = jsonKey(own), source = readFileSync(solidity, "utf8"), chain = solidityKey(source), which = phase === PUBLIC_PHASE1 ? "public" : "rehearsal's";
  r.ok(readFileSync(vkey, "utf8") === JSON.stringify(own, null, 1), `${circuit}: the JSON key is, byte for byte, what the proving key exports`);
  const name = source.match(/contract (\w+) \{/)?.[1], fresh = (await snarkjs.zKey.exportSolidityVerifier(zkey, template)).replace("contract Groth16Verifier {", `contract ${name} {`);
  r.ok(source.trim() === fresh.trim(), `${circuit}: so is the Solidity verifier (but for its name, ${name})`);
  r.ok(sameKey(chain, k), `${circuit}: the Solidity verifier and the JSON key hold the same ${k.ic.length / 2 + 4} points, for ${k.ic.length / 2 - 1} public inputs`);
  r.ok(hasContributions(k), `${circuit}: somebody contributed (delta is not the generator, which would let anyone forge proofs)`);
  r.ok(madeFrom(k, phase), `${circuit}: the proving key was made from the ${which} phase 1`);
  r.ok(madeFrom(chain, phase), `${circuit}: the Solidity verifier was made from the ${which} phase 1`);
}

/** The circuits with a verifier on the chain: its contract, and where the proving key that goes with it ships. */
const SHIPS = {
  joinsplit: ["JoinSplitGroth16Verifier", "frontend/public/zk/joinsplit"],
  batch_swap_n4: ["BatchSwapN4Groth16Verifier", "bots/automator/zk/batch_swap_n4"],
  zkdeco_oracle: ["ZkDecoOracleGroth16Verifier", "oracle/zk/zkdeco_oracle"],
};
const solidityOf = (at, c) => join(at, "contracts/src/verifiers", `${SHIPS[c][0]}.sol`), zkeyOf = (at, c) => join(at, `${SHIPS[c][1]}.zkey`);

/** What would be shipped today: contracts, wallet, relay and oracle, one key per circuit. `at` is strawberryswap/. */
async function release(r, { at = root, phase = PUBLIC_PHASE1, circuits = Object.keys(SHIPS) } = {}) {
  const manifest = readJson(join(at, "frontend/src/zk/manifest.generated.json"));
  const pins = (set, fileOf) => { const { size, ...files } = set ?? {}, all = Object.values(files); return all.length === 3 && all.every((a) => existsSync(fileOf(a)) && hashFile(fileOf(a)) === a.sha256); };
  if (circuits.includes("joinsplit")) {
    r.ok(manifest.devKeys === false, "wallet: devKeys is false");
    r.ok(pins(manifest.artifacts, (a) => join(at, "frontend/public", a.path)), "wallet: the bundle pins the files it ships");
  }
  // The build copies them from the relay's: with them a wallet takes its expired orders back by itself.
  if (circuits.includes("batch_swap_n4")) r.ok(pins(manifest.batch, (a) => join(at, "bots/automator/zk", basename(a.path))), "wallet: the batch key that it refunds orders with is the relay's");
  for (const c of circuits) await keys(c, { zkey: zkeyOf(at, c), vkey: zkeyOf(at, c).replace(/zkey$/, "vkey.json"), solidity: solidityOf(at, c) }, r, phase);
}

/** The record of a checked ceremony, and that it is of what ships: contracts/script/CeremonyVerifiers.sol asks for the same. */
function recorded(r, { at = root, phase = PUBLIC_PHASE1, circuits = Object.keys(SHIPS), contributors = MIN_CONTRIBUTORS } = {}) {
  if (!r.ok(existsSync(join(at, RECORD)), `${RECORD}: the record of a checked ceremony`)) return;
  const said = readJson(join(at, RECORD));
  r.ok(said.format === RECORD_FORMAT && Object.values(phase.blake2b).includes(said.phase1Blake2b), "the record is of a ceremony on this phase 1");
  for (const c of circuits) {
    const e = said.verifiers?.[SHIPS[c][0]] ?? {}, is = (f, sha256) => existsSync(f) && hashFile(f) === sha256;
    r.ok(e.contributions >= contributors && e.beacon?.length >= 64 && !!e.beaconSource, `${c}: the record has at least ${contributors} contributions and a beacon`);
    r.ok(is(solidityOf(at, c), e.sourceSha256?.slice(2)) && is(zkeyOf(at, c), e.zkeySha256), `${c}: the record names this verifier and this proving key`);
  }
}

/** The ceremony of every circuit, and what ships. Only if all of it holds does it leave the record for whoever deploys. */
async function record(ptau, contributors, r, { at = root, phase = PUBLIC_PHASE1, circuits = Object.keys(SHIPS), build = (c) => `build/${c}`, found } = {}) {
  found ??= Object.fromEntries(await Promise.all(circuits.map(async (c) => [c, await verified(c, ptau, build(c))])));
  for (const c of circuits) await transcript(c, ptau, r, found[c], { dir: build(c), contributors, phase });
  await release(r, { at, phase, circuits });
  if (r.failed.length) return;
  const verifiers = Object.fromEntries(circuits.map((c) => {
    const { beacon, beaconSource, r1csSha256, zkeySha256 } = readJson(join(build(c), "ceremony-attestation.json"));
    return [SHIPS[c][0], { circuit: c, contributions: found[c].contributions.length - 1, beacon, beaconSource, r1csSha256, zkeySha256, sourceSha256: `0x${hashFile(solidityOf(at, c))}` }];
  }));
  writeFileSync(join(at, RECORD), JSON.stringify({ format: RECORD_FORMAT, phase1Blake2b: hashFile(ptau, "blake2b512"), verifiers }, null, 2) + "\n");
  recorded(r, { at, phase, circuits, contributors });
}

async function rehearse(args) {
  const given = args.find((a) => a.endsWith(".ptau")), ptau = resolve(given ?? "build/ptau/dev_15_final.ptau"), names = args.filter((a) => !a.endsWith(".ptau"));
  const circuits = names.length ? names : ["poi"], r = report(), dir = mkdtempSync(join(tmpdir(), "ceremony-"));
  try {
    phase1(ptau, r, true);
    symlinkSync(resolve("node_modules"), join(dir, "node_modules")); cpSync("scripts", join(dir, "scripts"), { recursive: true });
    const tool = (...a) => run(process.execPath, ["scripts/ceremony-phase2.mjs", ...a], { cwd: dir, env: { ...process.env, REHEARSAL: "1" }, maxBuffer: 1 << 26 });
    const beacon = hashFile("package-lock.json"); // in a real ceremony: a public value that nobody knew when the last person contributed
    const at = (c) => join(dir, "build", c), phase = { ...readPhase1(ptau), blake2b: [hashFile(ptau, "blake2b512")] }, found = {}, subject = circuits.includes("poi") ? "poi" : circuits[0]; // the one that is tampered with
    await Promise.all(circuits.map(async (c) => {
      const b = join(dir, "build", c); mkdirSync(b, { recursive: true }); cpSync(`build/${c}/${c}.r1cs`, join(b, `${c}.r1cs`));
      await tool("init", c, ptau);
      for (const who of ["Ana (rehearsal)", "Bruno (rehearsal)", "Chen (rehearsal)"]) await tool("contribute", c, who);
      await tool("beacon", c, ptau, beacon, "rehearsal: not a real beacon");
      const wrong = `${b}.wrong`; // the same key, said to be for another circuit
      if (c === subject) { cpSync(b, wrong, { recursive: true }); cpSync("build/zkdeco_oracle/zkdeco_oracle.r1cs", join(wrong, `${c}.r1cs`)); }
      [found[c], found.wrong] = await Promise.all([verified(c, ptau, b), c === subject ? verified(c, ptau, wrong) : found.wrong]);
    }));
    console.log(`rehearsed ${circuits.join(", ")}: three contributions and a beacon each`);
    for (const c of circuits.filter((c) => c !== "joinsplit")) await transcript(c, ptau, r, found[c], { dir: at(c), contributors: 3, phase });

    // the join-split goes all the way: the wallet's own release step on the rehearsal's keys, and the record for the deployment
    const site = join(dir, "site"), shipped = { at: site, phase, circuits: ["joinsplit"] }, recording = (q, contributors) => record(ptau, contributors, q, { ...shipped, build: at, found });
    if (circuits.includes("joinsplit")) {
      mkdirSync(join(site, "frontend/src/zk"), { recursive: true }); mkdirSync(join(site, "contracts/src/verifiers"), { recursive: true });
      cpSync(join(root, "frontend/scripts/prepare-zk.mjs"), join(site, "frontend/scripts/prepare-zk.mjs"));
      cpSync("build/joinsplit/joinsplit_js", join(at("joinsplit"), "joinsplit_js"), { recursive: true });
      await run(process.execPath, [join(site, "frontend/scripts/prepare-zk.mjs")], { env: { ...process.env, ZK_SRC: at("joinsplit"), ZK_PRODUCTION_KEYS: "1" } });
      const named = readFileSync(join(at("joinsplit"), "joinsplit.ProdVerifier.sol"), "utf8").replace("contract Groth16Verifier {", "contract JoinSplitGroth16Verifier {");
      writeFileSync(join(site, "contracts/src/verifiers/JoinSplitGroth16Verifier.sol"), named);
      await recording(r, 3);
    }

    console.log("and what must be refused:");
    const c = subject, z = at(c);
    const refused = async (what, because, check) => {
      const q = report(() => {}); await check(q);
      const why = q.failed.find((x) => because.test(x)); r.ok(!!why, `${what}  [${(why ?? `ACCEPTED, or refused for something else: ${q.failed}`).slice(0, 100)}]`);
    };
    const altered = (name, path, change) => { const d = join(dir, name); cpSync(z, d, { recursive: true }); const f = join(d, path); writeFileSync(f, change(readFileSync(f, "utf8"))); return d; };
    const claims = (q, d, x = {}) => transcript(c, ptau, q, x.found ?? found[c], { dir: d, contributors: x.contributors ?? 3, phase });
    const digit = (s, at) => s.slice(0, at) + (s[at] === "1" ? "2" : "1") + s.slice(at + 1); // another digit there
    await refused("too few contributors", /contributions by different names/, (q) => claims(q, z, { contributors: 4 }));
    await refused("a key that nobody contributed to", /delta is not the generator/, async (q) => {
      const zkey = join(z, "ceremony/step_0000.zkey"), vkey = join(dir, "zero.json"), solidity = join(dir, "zero.sol");
      writeFileSync(vkey, JSON.stringify(await snarkjs.zKey.exportVerificationKey(zkey), null, 1)); writeFileSync(solidity, await snarkjs.zKey.exportSolidityVerifier(zkey, template));
      await keys(c, { zkey, vkey, solidity }, q, phase);
    });
    await refused("a Solidity verifier with one digit changed", /hold the same/, (q) => claims(q, altered("digit", `${c}.ProdVerifier.sol`, (s) => digit(s, s.indexOf("deltax1 = ") + 12))));
    await refused("a Solidity verifier with the right key and other code", /so is the Solidity verifier/, (q) => claims(q, altered("code", `${c}.ProdVerifier.sol`, (s) => s.replace("return(0, 0x20)", "return(0, 0x40)"))));
    await refused("a JSON key with one digit changed", /byte for byte/, (q) => claims(q, altered("json", `${c}.prod.vkey.json`, (s) => digit(s, s.indexOf('"vk_delta_2"') + 30))));
    await refused("an attestation for a contribution that is not in the key", /attestation names the contribution/, (q) => claims(q, altered("liar", "ceremony/step_0002.json", (s) => digit(s, s.indexOf('"contributionHash": "') + 25))));
    await refused("another beacon than the one announced", /beacon that was announced/, (q) => claims(q, altered("beacon", "ceremony-attestation.json", (s) => digit(s, s.indexOf('"beacon": "') + 15))));
    await refused("a key made for another circuit", /zkey verify/, (q) => claims(q, `${z}.wrong`, { found: found.wrong }));
    if (!given) await refused("this phase 1 in a real ceremony", /BLAKE2b hash/, async (q) => phase1(ptau, q));
    if (circuits.includes("joinsplit")) {
      const file = join(site, RECORD), whole = readFileSync(file, "utf8"), says = (q, s) => { writeFileSync(file, s); return recorded(q, { ...shipped, contributors: 3 }); };
      await refused("a verifier that the record does not name", /names this verifier/, (q) => says(q, digit(whole, whole.indexOf('"sourceSha256": "0x') + 25)));
      await refused("a proving key that the record does not name", /names this verifier/, (q) => says(q, digit(whole, whole.indexOf('"zkeySha256": "') + 20)));
      await refused("a record of another phase 1", /ceremony on this phase 1/, (q) => says(q, digit(whole, whole.indexOf('"phase1Blake2b": "') + 25)));
      await refused("a record of fewer contributions than asked for", /3 contributions and a beacon/, (q) => says(q, whole.replace('"contributions": 3', '"contributions": 2')));
      await refused("a record without a beacon", /3 contributions and a beacon/, (q) => says(q, whole.replace(/"beacon": "\w+"/, '"beacon": ""')));
      rmSync(file);
      await refused("verifiers without a record", /the record of a checked ceremony/, (q) => recorded(q, shipped));
      await refused("recording a ceremony with too few contributors", /contributions by different names/, (q) => recording(q, 4));
      await refused("a wallet still on development keys", /devKeys is false/, (q) => { const f = join(site, "frontend/src/zk/manifest.generated.json"); writeFileSync(f, readFileSync(f, "utf8").replace('"devKeys": false', '"devKeys": true')); return recording(q, 3); });
      r.ok(!existsSync(file), "neither of those two left a record");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return r.failed;
}

const [cmd, ...args] = process.argv.slice(2), r = report();
if (cmd === "verify") { console.log(JSON.stringify(await verify(...args))); process.exit(0); }
let failed = r.failed;
if (cmd === "phase1" && args[0]) phase1(args[0], r);
else if (cmd === "transcript" && args[1]) { phase1(args[1], r); await transcript(args[0], args[1], r, await verified(args[0], args[1]), { contributors: Number(args[2] ?? MIN_CONTRIBUTORS) }); }
else if (cmd === "record" && args[0]) { phase1(args[0], r); await record(args[0], Number(args[1] ?? MIN_CONTRIBUTORS), r); }
else if (cmd === "release") { await release(r); recorded(r); }
else if (cmd === "rehearse") failed = await rehearse(args);
else throw new Error("usage: ceremony-check.mjs phase1 <ptau> | transcript <circuit> <ptau> [contributors] | record <ptau> [contributors] | release | rehearse [ptau] [circuit …]");
console.log(failed.length ? `\n${failed.length} check(s) failed` : "\neverything holds");
process.exit(failed.length ? 1 : 0); // snarkjs keeps its workers alive
