// A pool takes orders from this site only if it settles the batches that the site makes them for (src/hooks/useDarkPool.ts). Each
// batch version proves something else: an order in a pool of another one would wait until it expires. Run: npm run test:unit
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { toFunctionSelector } from "viem";
import { BATCH_VERSION } from "../src/lib/automator";

process.env.NEXT_PUBLIC_CHAIN_ID = "31337"; // read once, when lib/config is loaded

/** What a pool answers: its functions and their values. One that it does not have reverts. */
let pool: Record<string, bigint> = {};
let down = false;
globalThis.fetch = async (_url, init) => {
  if (down) return new Response("", { status: 503 });
  const asked = JSON.parse(String(init?.body)) as { id: number; params: [{ data: string }] };
  const found = Object.entries(pool).find(([f]) => toFunctionSelector(`${f}()`) === asked.params[0].data);
  return Response.json({ jsonrpc: "2.0", id: asked.id, ...(found ? { result: `0x${found[1].toString(16).padStart(64, "0")}` } : { error: { code: 3, message: "execution reverted" } }) });
};

const v2 = { FEE_BPS: 5n, TREASURY_FEE_SHARE_BPS: 2_000n, MIN_SWAPS: 2n };
let n = 0;
const ask = async (functions: Record<string, bigint>) => {
  pool = functions;
  const { poolRules } = await import("../src/hooks/useDarkPool");
  return poolRules(`0x${(++n).toString(16).padStart(40, "0")}`); // another address each time: it is asked once for each
};

test("a pool of this site's batch version says its rules", async () => {
  assert.equal(BATCH_VERSION, 3);
  assert.deepEqual(await ask({ ...v2, BATCH_VERSION: 3n }), { feeBps: 5n, treasuryShareBps: 2_000n, minSwaps: 2 });
});

test("one of any other version has none for it: notes can be withdrawn from it, and it is sent no orders", async () => {
  assert.equal(await ask({}), undefined, "version 1 had none of these functions");
  assert.equal(await ask(v2), undefined, "version 2 did not say that it was version 2");
  for (const v of [2n, 4n, 0n]) assert.equal(await ask({ ...v2, BATCH_VERSION: v }), undefined);
});

test("a node that does not answer is not a pool of another version", async () => {
  down = true;
  await assert.rejects(ask({ ...v2, BATCH_VERSION: 3n }));
  down = false;
});
