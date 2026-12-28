// What each compiled circuit asks of the trusted setup: the power of two it is proven in, and the constraints left there.
//   node scripts/headroom.mjs [file.r1cs ...]        (default: every target in build/)
// `snarkjs groth16 setup` takes the smallest power of two with room for one row per constraint, one per public signal and
// one for the constant 1. Phase 1 (the powers of tau) must reach that power, and proving time roughly doubles with it.
import * as snarkjs from "snarkjs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const found = (existsSync("build") ? readdirSync("build") : []).map((d) => join("build", d, `${d}.r1cs`)).filter((f) => existsSync(f));
const files = process.argv.length > 2 ? process.argv.slice(2) : found;
if (!files.length) throw new Error("nothing compiled: npm run compile");
const rows = [["circuit", "constraints", "public", "rows", "domain", "headroom"]];
for (const f of files) {
  const c = await snarkjs.r1cs.info(f), pub = c.nPubInputs + c.nOutputs, used = c.nConstraints + pub + 1, power = Math.ceil(Math.log2(used));
  rows.push([f.startsWith("build/") ? f.split("/")[1] : f.split("/").pop(), c.nConstraints, pub, used, `2^${power} = ${2 ** power}`, 2 ** power - used].map(String));
}
const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
for (const r of rows) console.log(r.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join("  "));
process.exit(0); // snarkjs keeps its workers alive
