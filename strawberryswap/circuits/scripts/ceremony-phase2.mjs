import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

const SNARKJS = "node_modules/.bin/snarkjs";
const sj = (...args) => execFileSync(SNARKJS, args, { stdio: "inherit" });
const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

const [cmd, circuit, ...rest] = process.argv.slice(2);
if (!cmd || !circuit) throw new Error("usage: ceremony-phase2.mjs <init|contribute|beacon> <circuit> ...");

const buildDir = `build/${circuit}`;
const r1cs = `${buildDir}/${circuit}.r1cs`;
const cerDir = `${buildDir}/ceremony`;
mkdirSync(cerDir, { recursive: true });

const steps = () => existsSync(cerDir) ? readdirSync(cerDir).filter((f) => /^step_\d{4}\.zkey$/.test(f)).sort() : [];
const latestZkey = () => { const s = steps(); return s.length ? `${cerDir}/${s[s.length - 1]}` : null; };

if (cmd === "init") {
  const [ptau] = rest;
  if (!ptau || !existsSync(ptau) || !existsSync(r1cs)) throw new Error("missing r1cs or phase-1 ptau");
  sj("powersoftau", "verify", ptau);
  const out0 = `${cerDir}/step_0000.zkey`;
  sj("groth16", "setup", r1cs, ptau, out0);
  console.log(`Initialized ${out0} sha256=${sha256(out0)}`);
} else if (cmd === "contribute") {
  const [name = "contributor", userEntropy = ""] = rest;
  const prev = latestZkey();
  if (!prev) throw new Error("run init first");
  const idx = String(steps().length).padStart(4, "0");
  const out = `${cerDir}/step_${idx}.zkey`;
  sj("zkey", "contribute", prev, out, `--name=${name}`, `-e=${randomBytes(32).toString("hex")}${userEntropy}`);
  console.log(`Contribution ${idx} done: ${out} sha256=${sha256(out)}`);
} else if (cmd === "beacon") {
  const [ptau, beaconHex, iterExp = "10"] = rest;
  const prev = latestZkey();
  if (!prev || !ptau || !/^[0-9a-fA-F]{64,}$/.test(beaconHex ?? "")) throw new Error("invalid beacon args");
  const fZ = `${buildDir}/${circuit}.prod.zkey`, fV = `${buildDir}/${circuit}.prod.vkey.json`, fS = `${buildDir}/${circuit}.ProdVerifier.sol`;
  sj("zkey", "beacon", prev, fZ, beaconHex, iterExp, "--name=PublicBeacon");
  sj("zkey", "verify", r1cs, ptau, fZ);
  sj("zkey", "export", "verificationkey", fZ, fV);
  sj("zkey", "export", "solidityverifier", fZ, fS);
  writeFileSync(`${buildDir}/ceremony-attestation.json`, JSON.stringify({
    circuit, timestamp: new Date().toISOString(), ptauSha256: sha256(ptau), r1csSha256: sha256(r1cs),
    beaconHex, iterationsExp: Number(iterExp), contributions: steps().length,
    zkeySha256: sha256(fZ), vkeySha256: sha256(fV), verifierSha256: sha256(fS), bytes: statSync(fZ).size
  }, null, 2) + "\n");
  console.log("Ceremony complete:", fZ);
}
