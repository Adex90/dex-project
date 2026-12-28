// The deployment script keeps its own copy of what a ceremony's verifiers must have (contracts/script/CeremonyVerifiers.sol).
// It has to be the checker's (scripts/ceremony.lib.mjs): one wrong digit there could let another phase 1 in.
import { readFileSync } from "node:fs";
import { G2, MIN_CONTRIBUTORS, PUBLIC_PHASE1, RECORD, RECORD_FORMAT } from "../scripts/ceremony.lib.mjs";

let pass = 0, fail = 0;
const gate = readFileSync(new URL("../../contracts/script/CeremonyVerifiers.sol", import.meta.url), "utf8");
const theirs = Object.fromEntries([...gate.matchAll(/\bconstant (\w+)\s*=\s*"?([^";]+)"?;/g)].map((m) => [m[1], m[2]]));
const g2 = (name, [x2, x1, y2, y1]) => ({ [`${name}_X1`]: x1, [`${name}_X2`]: x2, [`${name}_Y1`]: y1, [`${name}_Y2`]: y2 }); // the precompile's order
const ours = {
  DIRECTORY: RECORD.replace("contracts/", "").replace("ceremony.json", ""), RECORD: RECORD.replace("contracts/", ""), RECORD_FORMAT,
  MIN_CONTRIBUTORS: String(MIN_CONTRIBUTORS), PHASE1_16: PUBLIC_PHASE1.blake2b[16], PHASE1_17: PUBLIC_PHASE1.blake2b[17],
  ALPHA_X: PUBLIC_PHASE1.alpha1[0], ALPHA_Y: PUBLIC_PHASE1.alpha1[1], ...g2("BETA", PUBLIC_PHASE1.beta2), ...g2("G2", G2),
};
for (const name of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
  const same = ours[name] !== undefined && ours[name] === theirs[name];
  same ? pass++ : fail++;
  console.log(`${same ? "ok  " : "FAIL"} ${name} is the same in the checker and in the deployment script`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
