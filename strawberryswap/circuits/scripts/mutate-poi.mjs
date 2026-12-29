// Mutation tests for the proofs of innocence: each change to circuits/poi (or to the Merkle gadget) must make
// test/poi.test.mjs fail. Exits 1 if one survives, no longer applies or does not compile.
//   CIRCOM=/path/to/circom node scripts/mutate-poi.mjs
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MUTATIONS = [ // [what it breaks, circuit, file, from, to]
  ["the deposit need not be in the set (poi)", "poi", "poi/common.circom", "made.root === aspRoot;", ""],
  ["the deposit need not be in the set (poi_path)", "poi_path", "poi/common.circom", "made.root === aspRoot;", ""],
  ["path indices need not be bits (poi)", "poi", "lib/merkle.circom", "pathIndices[i] * (pathIndices[i] - 1) === 0;", ""],
  ["the position is not the path's", "poi", "poi/common.circom", "position <== idx.out;", "position <== pathIndices[0];"],
  ["the first nullifier is free (poi)", "poi", "poi/poi.circom", "spent.out[0] === nullifier[0];", ""],
  ["the second nullifier is free (poi)", "poi", "poi/poi.circom", "spent.out[1] === nullifier[1];", ""],
  ["the first nullifier is free (poi_path)", "poi_path", "poi/poi_path.circom", "spent.out[0] === nullifier[0];", ""],
  ["the second nullifier is free (poi_path)", "poi_path", "poi/poi_path.circom", "spent.out[1] === nullifier[1];", ""],
  ["steps are never checked", "poi_path", "poi/poi_path.circom", "member.enabled <== active;", "member.enabled <== 0;"],
  ["a step may be neither idle nor taken", "poi_path", "poi/poi_path.circom", "active * (active - 1) === 0;", ""],
  ["a step keeps the old position", "poi_path", "poi/poi_path.circom", "nextPosition <== position + active * (at.position - position);", "nextPosition <== position;"],
  ["batch need not be a bit", "poi_path", "poi/common.circom", "batch * (batch - 1) === 0;", ""],
];

async function survives([, circuit, file, from, to]) { // null when a test caught it, else why not
  const dir = mkdtempSync(join(tmpdir(), "mutate-poi-"));
  try {
    for (const d of ["poi", "lib"]) cpSync(d, join(dir, d), { recursive: true });
    const source = readFileSync(join(dir, file), "utf8");
    if (source.split(from).length !== 2) return "its target line changed";
    writeFileSync(join(dir, file), source.replace(from, to));
    try { await run(process.env.CIRCOM ?? "circom", [join(dir, `poi/${circuit}.circom`), "--wasm", "-l", "node_modules", "-o", dir]); }
    catch { return "it did not compile"; }
    const wasm = join(dir, `${circuit}_js/${circuit}.wasm`);
    try {
      await run(process.execPath, ["test/poi.test.mjs"], { env: { ...process.env, [circuit === "poi" ? "POI_WASM" : "POI_PATH_WASM"]: wasm }, maxBuffer: 1 << 26 });
      return "SURVIVED";
    } catch (e) {
      const caught = String(e.stdout).split("\n").filter((l) => l.startsWith("  FAIL"));
      return caught.length ? { caught } : `the test crashed: ${String(e.stderr).slice(0, 200)}`;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

let bad = 0;
const queue = [...MUTATIONS];
await Promise.all(Array.from({ length: availableParallelism() }, async () => {
  for (let m; (m = queue.shift());) {
    const r = await survives(m);
    if (r?.caught) console.log(`caught    ${m[0].padEnd(46)} ${r.caught[0].trim().slice(5, 110)}${r.caught.length > 1 ? `  (+${r.caught.length - 1})` : ""}`);
    else { bad++; console.log(`!!! ${m[0]}: ${r}`); }
  }
}));
console.log(bad ? `${bad} of ${MUTATIONS.length} mutations were not caught` : `every mutation was caught (${MUTATIONS.length})`);
process.exit(bad ? 1 : 0);
