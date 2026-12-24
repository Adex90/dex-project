// What the ceremony tool (ceremony-phase2.mjs) and its checker (ceremony-check.mjs) share: the public phase 1, and how to read
// verification keys and transcripts out of the files. docs/CEREMONY_C0_RUNBOOK.md.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";

/**
 * The phase 1 that everybody can reuse: powersOfTau28_hez_final_<power>.ptau, 54 contributions and a beacon. The file is
 * identified by its BLAKE2b hash as snarkjs's README prints it, wherever it is downloaded from. Every Groth16 key made from
 * it has the same alpha and beta: the ones below are also those of iden3's circom_runtime/test/circuit/verification_key.json.
 */
export const PUBLIC_PHASE1 = {
  blake2b: {
    16: "6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125",
    17: "6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345",
  },
  alpha1: ["20491192805390485299153009773594534940189261866228447918068658471970481763042", "9383485363053290200918347156157836566562967994039712273449902621266178545958"],
  beta2: ["6375614351688725206403948262868962793625744043794305715222011528459656738731", "4252822878758300859123897981450591353533073413197771768651442665752259397132",
    "10505242626370262277552901082094356697409835680220590971873171140371331206856", "21847035105528745403288232691147584728191162732299865338377159692350059136679"],
};
/** How many people have to contribute at least (docs/DECISIONS.md, 8), and the record that `ceremony-check.mjs record` leaves for the deployment.
 *  contracts/script/CeremonyVerifiers.sol asks for the same (test/ceremony.test.mjs compares the two). */
export const MIN_CONTRIBUTORS = 10, RECORD = "contracts/src/verifiers/ceremony.json", RECORD_FORMAT = "strawberryswap.ceremony.v1";
/** The generator of G2: gamma in every snarkjs key, and delta in a key that nobody has contributed to. */
export const G2 = ["10857046999023057135944570762232829481370756359578518086990519993285655852781", "11559732032986387107991004021392285783925812861821192530917403151452391805634",
  "8495653923123431417604973247489272438418190587263600148770280649306958101930", "4082367875863433681332203403145435568316851327593401208105741076214120093531"];

export function hashFile(file, algorithm = "sha256") {
  const h = createHash(algorithm), fd = openSync(file, "r"), chunk = Buffer.alloc(1 << 22);
  try { for (let n; (n = readSync(fd, chunk)) > 0;) h.update(chunk.subarray(0, n)); } finally { closeSync(fd); }
  return h.digest("hex");
}

/** Power, alpha and beta of a phase-1 file (iden3's binary format: numbered sections, points in Montgomery form). */
export function readPhase1(file) {
  const fd = openSync(file, "r");
  try {
    const read = (at, n) => { const b = Buffer.alloc(n); if (readSync(fd, b, 0, n, at) !== n) throw new Error(`${file}: truncated`); return b; };
    if (read(0, 4).toString("latin1") !== "ptau") throw new Error(`${file} is not a powers of tau file`);
    const at = {};
    for (let i = 0, pos = 12, n = read(8, 4).readUInt32LE(); i < n; i++) { const h = read(pos, 12); at[h.readUInt32LE(0)] = pos + 12; pos += 12 + Number(h.readBigUInt64LE(4)); }
    const le = (b) => BigInt("0x" + Buffer.from(b).reverse().toString("hex")), q = le(read(at[1] + 4, 32));
    let unshift = 1n; for (let i = 0; i < 256; i++) unshift = unshift % 2n === 0n ? unshift / 2n : (unshift + q) / 2n; // 2^-256 mod q
    const words = (pos, n) => Array.from({ length: n }, (_, i) => String(le(read(pos + 32 * i, 32)) * unshift % q));
    return { power: read(at[1] + 36, 4).readUInt32LE(), prepared: at[12] !== undefined, alpha1: words(at[4], 2), beta2: words(at[6], 4) };
  } finally { closeSync(fd); }
}

/** A verification key as one flat list of numbers, from its JSON or from the Solidity verifier: equal lists, equal keys. */
export const jsonKey = (vk) => ({ alpha1: vk.vk_alpha_1.slice(0, 2), beta2: vk.vk_beta_2.slice(0, 2).flat(), gamma2: vk.vk_gamma_2.slice(0, 2).flat(), delta2: vk.vk_delta_2.slice(0, 2).flat(), ic: vk.IC.flatMap((p) => p.slice(0, 2)) });
export function solidityKey(source) {
  const c = Object.fromEntries([...source.matchAll(/uint256 constant (\w+)\s*= (\d+);/g)].map((m) => [m[1], m[2]]));
  const g2 = (n) => [c[`${n}x2`], c[`${n}x1`], c[`${n}y2`], c[`${n}y1`]]; // the precompile wants the imaginary part first
  const ic = []; for (let i = 0; c[`IC${i}x`] !== undefined; i++) ic.push(c[`IC${i}x`], c[`IC${i}y`]);
  return { alpha1: [c.alphax, c.alphay], beta2: g2("beta"), gamma2: g2("gamma"), delta2: g2("delta"), ic };
}
export const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b) && a.ic.length > 2 && !JSON.stringify(a).includes("null");
/** Whether a key was made from that phase 1: its alpha and beta stay in every key. */
export const madeFrom = (k, phase1) => String([k.alpha1, k.beta2]) === String([phase1.alpha1, phase1.beta2]);
export const hasContributions = (k) => String(k.gamma2) === String(G2) && String(k.delta2) !== String(G2);

/** The contributions of a key, first to last, from what `snarkjs zkey verify` logs: [{ name, hash, beacon?, iterations? }]. */
export function contributionsOf(log) {
  const out = [];
  for (const line of log.join("\n").split("\n")) {
    const title = line.match(/^contribution #\d+ (.*):$/), last = out.at(-1);
    if (title) out.push({ name: title[1], hash: "" });
    else if (last && last.hash.length < 128 && /^[\s0-9a-f]+$/.test(line)) last.hash += line.replace(/\s/g, "");
    else if (last && line.startsWith("Beacon generator: ")) last.beacon = line.slice(18);
    else if (last && line.startsWith("Beacon iterations Exp: ")) last.iterations = Number(line.slice(23));
  }
  return out.reverse(); // it logs the last one first
}

export const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
