// Phase 2 of a circuit's trusted setup, one step at a time (docs/CEREMONY_C0_RUNBOOK.md). One honest contributor is enough.
//   node scripts/ceremony-phase2.mjs init       <circuit> <phase1.ptau>
//   node scripts/ceremony-phase2.mjs contribute <circuit> "<name>"
//   node scripts/ceremony-phase2.mjs beacon     <circuit> <phase1.ptau> <beacon, 64+ hex> "<where the beacon comes from>" [iterations, 2^n: 10]
// Files, in build/<circuit>/: ceremony/step_NNNN.zkey with its attestation step_NNNN.json, and at the end <circuit>.prod.zkey,
// .prod.vkey.json, .ProdVerifier.sol and ceremony-attestation.json. All of them are published; ceremony-check.mjs checks them.
// REHEARSAL=1 accepts a phase 1 that is not the public one.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import * as snarkjs from "snarkjs";
import { hashFile, PUBLIC_PHASE1, readPhase1 } from "./ceremony.lib.mjs";

const [cmd, circuit, ...rest] = process.argv.slice(2);
const usage = () => { throw new Error("usage: ceremony-phase2.mjs <init|contribute|beacon> <circuit> …"); };
if (!cmd || !circuit) usage();
const sj = (...args) => execFileSync("node_modules/.bin/snarkjs", args, { stdio: "inherit" });

const dir = `build/${circuit}`, r1cs = `${dir}/${circuit}.r1cs`, steps = `${dir}/ceremony`;
mkdirSync(steps, { recursive: true });
const done = readdirSync(steps).filter((f) => /^step_\d{4}\.zkey$/.test(f)).sort();
const step = (n) => `${steps}/step_${String(n).padStart(4, "0")}`;
const attest = (n, what) => { writeFileSync(`${step(n)}.json`, JSON.stringify({ circuit, step: n, ...what, sha256: hashFile(`${step(n)}.zkey`) }, null, 2) + "\n"); console.log(`${step(n)}.json written: publish it with the key`); };

if (cmd === "init") {
  const [ptau] = rest;
  if (!ptau || !existsSync(ptau) || !existsSync(r1cs)) throw new Error("missing the compiled circuit or the phase 1 file");
  if (done.length) throw new Error(`${steps} already has a ceremony`);
  const blake2b = hashFile(ptau, "blake2b512");
  if (blake2b !== PUBLIC_PHASE1.blake2b[readPhase1(ptau).power] && !process.env.REHEARSAL) throw new Error("this is not the public phase 1 (2^16 or 2^17): see docs/CEREMONY_C0_RUNBOOK.md");
  sj("groth16", "setup", r1cs, ptau, `${step(0)}.zkey`);
  attest(0, { phase1Blake2b: blake2b, r1csSha256: hashFile(r1cs) });
} else if (cmd === "contribute") {
  const [name] = rest;
  if (!name) throw new Error("say who is contributing");
  if (!done.length) throw new Error("run init first");
  // in this process and not through the command line, where any other program of the machine could read the entropy
  const n = done.length, hash = await snarkjs.zKey.contribute(`${step(n - 1)}.zkey`, `${step(n)}.zkey`, name, randomBytes(64).toString("hex"));
  attest(n, { contributor: name, previousSha256: hashFile(`${step(n - 1)}.zkey`), contributionHash: Buffer.from(hash).toString("hex") });
} else if (cmd === "beacon") {
  const [ptau, beacon, source, iterations = "10"] = rest;
  if (done.length < 2 || !ptau || !source || !/^[0-9a-fA-F]{64,}$/.test(beacon ?? "")) throw new Error("the beacon needs at least one contribution, the phase 1 file, 64 or more hex digits, and where they come from");
  const zkey = `${dir}/${circuit}.prod.zkey`, vkey = `${dir}/${circuit}.prod.vkey.json`, verifier = `${dir}/${circuit}.ProdVerifier.sol`;
  sj("zkey", "beacon", `${step(done.length - 1)}.zkey`, zkey, beacon, iterations, "--name=beacon");
  sj("zkey", "export", "verificationkey", zkey, vkey);
  sj("zkey", "export", "solidityverifier", zkey, verifier);
  writeFileSync(`${dir}/ceremony-attestation.json`, JSON.stringify({
    circuit, contributions: done.length - 1, beacon: beacon.toLowerCase(), beaconSource: source, beaconIterations: Number(iterations),
    phase1Blake2b: hashFile(ptau, "blake2b512"), r1csSha256: hashFile(r1cs), zkeySha256: hashFile(zkey), vkeySha256: hashFile(vkey), verifierSha256: hashFile(verifier),
  }, null, 2) + "\n");
  console.log(`${zkey} written. Now: node scripts/ceremony-check.mjs transcript ${circuit} ${ptau}`);
} else usage();
process.exit(0); // snarkjs keeps its workers alive
