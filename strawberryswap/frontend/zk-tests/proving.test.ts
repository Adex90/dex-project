// REAL proofs: the browser engine drives snarkjs with the actual joinsplit wasm/zkey and every proof is verified
// against the actual verification key. The artifacts come from the same place as the site's (scripts/prepare-zk.mjs):
// a fresh build in circuits/build/joinsplit (`npm run compile && npm run setup:dev` in circuits/) if there is one,
// else the ones committed in public/zk/, which match the testnet's join-split verifier. Skipped (loudly) if neither,
// unless REQUIRE_ZK is set (CI), which makes missing artifacts a failure instead. The batch circuit's are the relay's
// (bots/automator/zk), as in the site.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import * as snarkjs from "snarkjs";
import type { Hex } from "viem";
import { ZkEngine, type Groth16Prover, type JoinSplitCall } from "../src/zk/engine";
import { proofToHex } from "../src/zk/format";
import { ALICE, FakeChain, maskLikeTheProof, RecordingProver, SIG_A, U } from "./helpers";
import { buildJoinSplitWitness } from "../src/zk/joinsplit";
import { makeNote, swapOutputCommitment } from "../src/zk/notes";
import { NoteTree } from "../src/zk/tree";

const artifacts = (dir: URL, wasmPath: string) => ({
  wasm: new URL(wasmPath, dir).pathname,
  zkey: new URL("joinsplit.zkey", dir).pathname,
  vkeyPath: new URL("joinsplit.vkey.json", dir).pathname,
});
const complete = (a: ReturnType<typeof artifacts>) => existsSync(a.wasm) && existsSync(a.zkey) && existsSync(a.vkeyPath);
const built = artifacts(new URL("../../circuits/build/joinsplit/", import.meta.url), "joinsplit_js/joinsplit.wasm");
const committed = artifacts(new URL("../public/zk/", import.meta.url), "joinsplit.wasm");
const chosen = complete(built) ? built : complete(committed) ? committed : null;
const have = chosen !== null;
const { wasm, zkey, vkeyPath } = chosen ?? built;
if (!have) {
  const msg = "no join-split artifacts in circuits/build/joinsplit or public/zk (run `npm run compile && npm run setup:dev` in circuits/)";
  if (process.env.REQUIRE_ZK) throw new Error(msg);
  console.warn(`SKIPPED: ${msg}`);
}

const batchDir = new URL("../../bots/automator/zk/", import.meta.url);
const batch = { wasm: new URL("main_n4.wasm", batchDir).pathname, zkey: new URL("batch_swap_n4.zkey", batchDir).pathname, vkeyPath: new URL("batch_swap_n4.vkey.json", batchDir).pathname };

class NodeProver implements Groth16Prover {
  readonly verified: { pub: string[]; ok: boolean }[] = [];
  constructor(private readonly from = { wasm, zkey, vkeyPath }) {}
  async prove(input: Record<string, unknown>, expected: bigint[]): Promise<Hex> {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, this.from.wasm, this.from.zkey);
    assert.deepEqual(publicSignals, expected.map(String), "prover public signals must equal what the engine expects");
    const vkey: unknown = JSON.parse(readFileSync(this.from.vkeyPath, "utf8"));
    const ok = await snarkjs.groth16.verify(vkey, publicSignals, proof);
    this.verified.push({ pub: publicSignals, ok });
    return proofToHex(proof);
  }
}

test("deposit → intent → withdraw: every browser-engine proof verifies against the circuit's verification key", { skip: !have, timeout: 240_000 }, async () => {
  const prover = new NodeProver();
  const eng = new ZkEngine(prover);
  eng.unlock(SIG_A);
  const chain = new FakeChain();

  const dep = await eng.proveDeposit({ assetId: 0n, amount: 1000n * U, caller: ALICE });
  assert.match(dep.js.proof, /^0x[0-9a-f]{512}$/, "256-byte proof");
  chain.pushPair(dep.js.commitments, dep.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);

  // spends the deposit note: real Merkle membership + nullifier + value conservation (400 -> intent, 600 change)
  const intent = await eng.proveIntent({ dir: 0, amount: 400n * U, minOut: 790n * U, maxSlipBps: 100n, deadline: 1_900_000_000n });
  chain.pushPair(intent.js.commitments, intent.js.encryptedNotes);
  await eng.addLeaves(chain.leaves);

  // pretend the Automator settled it: the batch's output becomes a spendable note, which we withdraw
  const pub = eng.state().pubKey as bigint;
  const terms = { dir: 0 as const, value: 400n * U, destPubKey: pub, refundPubKey: pub, destBlinding: BigInt(intent.opening.destBlinding), minOut: 790n * U, maxSlipBps: 100n, deadline: 1_900_000_000n };
  chain.push(swapOutputCommitment(terms, 799n * U), maskLikeTheProof(terms.destBlinding, swapOutputCommitment(terms, 799n * U), 799n * U));
  const st = await eng.addLeaves(chain.leaves);
  const out = st.notes.find((n) => n.assetId === 1n);
  assert.ok(out && out.value === 799n * U);
  await eng.proveWithdraw({ commitment: out.commitment, recipient: ALICE });

  assert.equal(prover.verified.length, 3);
  assert.ok(prover.verified.every((v) => v.ok), "every proof verifies");

  // A verifier must reject a proof presented with different public data (here: an inflated deposit amount).
  const vkey: unknown = JSON.parse(readFileSync(vkeyPath, "utf8"));
  const first = prover.verified[0];
  assert.ok(first);
  const tampered = [...first.pub];
  tampered[5] = (BigInt(tampered[5] as string) + 1n).toString(); // publicIn + 1
  const w = buildJoinSplitWitness(new NoteTree(), { assetId: 0n, privKey: 1n, ins: [undefined, undefined], outs: [makeNote(0n, 5n, 1n, 2n), makeNote(0n, 0n, 1n, 3n)], publicIn: 5n, publicOut: 0n, ext: 7n });
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(w.input, wasm, zkey);
  assert.equal(await snarkjs.groth16.verify(vkey, publicSignals, proof), true);
  assert.equal(await snarkjs.groth16.verify(vkey, tampered, proof), false, "a proof for other public inputs must not verify");
});

test("expired orders → refunds: a batch of one and a full one, proven with the relay's circuit and key", { skip: !complete(batch), timeout: 240_000 }, async () => {
  const eng = new ZkEngine(new RecordingProver()); // the join-splits' proofs are the test above
  eng.unlock(SIG_A);
  const chain = new FakeChain();
  const push = async (js: JoinSplitCall) => {
    chain.pushPair(js.commitments, js.encryptedNotes);
    await eng.addLeaves(chain.leaves);
  };
  await push((await eng.proveDeposit({ assetId: 0n, amount: 1000n * U, caller: ALICE })).js);
  // One with a bound that no circuit takes for a swap: what the order says besides its deadline does not matter now.
  for (const [i, minOut] of [0n, 790n * U, 2n ** 112n - 1n, 5n, 6n].entries()) {
    const b = await eng.proveIntent({ dir: 0, amount: BigInt(10 + i) * U, minOut, maxSlipBps: BigInt(i * 2500), deadline: 1_900_000_000n });
    eng.markSpent([BigInt(b.js.nullifiers[0])]);
    await push(b.js);
  }
  const prover = new NodeProver(batch);
  // The pool's own reserves: any it has had count, whatever their ratio.
  const pool = { x: 3_000_000n * U + 7n, y: 5_999_999n * U + 1n, feeBps: 5n, minSwaps: 2n, size: 4, now: 1_900_000_001n };
  for (const n of [4, 1]) {
    const r = await eng.proveRefunds(pool, prover);
    assert.equal(r?.orders.length, n);
    assert.match(r.batch.proof, /^0x[0-9a-f]{512}$/);
    for (const [i, c] of r.batch.commitments.entries()) chain.push(BigInt(c), r.batch.encryptedNotes[i] as Hex);
    await eng.addLeaves(chain.leaves);
  }
  assert.deepEqual(prover.verified.map((v) => v.ok), [true, true]);
  assert.ok(eng.state().intents.every((i) => i.state === "refunded"));
});

// snarkjs/ffjavascript keep worker threads alive; release them so the Node test process can exit.
after(async () => {
  const curve = (globalThis as unknown as { curve_bn128?: { terminate(): Promise<void> } }).curve_bn128;
  await curve?.terminate();
});
