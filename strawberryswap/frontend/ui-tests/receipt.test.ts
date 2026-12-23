// What counts as a confirmed transaction (src/lib/receipt.ts), with viem's own client over a chain of a few blocks.
// Run: npm run test:unit
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPublicClient, custom, numberToHex, type Hex } from "viem";
import { confirmed } from "../src/lib/receipt";

const [USER, POOL] = [`0x${"a".repeat(40)}`, `0x${"b".repeat(40)}`] as const;
const [SENT, OTHER, BLOCK] = [`0x${"1".repeat(64)}`, `0x${"2".repeat(64)}`, `0x${"3".repeat(64)}`] as const;
const deposit = { from: USER, to: POOL, value: "0x0", input: "0xd0", nonce: "0x5" };

/** A node that knows the transaction SENT until it mines `mined`, one block later. */
function chain(mined: { hash: Hex; tx?: Partial<typeof deposit>; status: "0x0" | "0x1" }) {
  let asked = 0;
  const tx = { ...deposit, ...mined.tx, hash: mined.hash, type: "0x2", gas: "0x1", blockHash: BLOCK, blockNumber: "0x2", transactionIndex: "0x0", chainId: "0x1" };
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    const [arg] = (params ?? []) as [string];
    const done = asked > 3;
    asked++;
    if (method === "eth_blockNumber") return numberToHex(done ? 2 : 1);
    if (method === "eth_getTransactionByHash") return done ? (arg === mined.hash ? tx : null) : arg === SENT ? { ...deposit, hash: SENT, type: "0x2", gas: "0x1", blockHash: null, blockNumber: null } : null;
    if (method === "eth_getTransactionReceipt") return done && arg === mined.hash ? { transactionHash: mined.hash, status: mined.status, blockNumber: "0x2", blockHash: BLOCK, from: USER, to: tx.to, logs: [], type: "0x2", transactionIndex: "0x0" } : null;
    if (method === "eth_getBlockByNumber") return { number: numberToHex(done ? 2 : 1), hash: BLOCK, transactions: done ? [tx] : [] };
    throw new Error(`not expected: ${method}`);
  };
  return createPublicClient({ transport: custom({ request }), pollingInterval: 10, cacheTime: 0 });
}

test("a transaction that succeeds is confirmed", async () => {
  assert.equal((await confirmed(chain({ hash: SENT, status: "0x1" }), SENT)).transactionHash, SENT);
});

test("one that reverts in its block is not", async () => {
  await assert.rejects(confirmed(chain({ hash: SENT, status: "0x0" }), SENT, "approve BERRY"), new Error(`approve BERRY: the transaction reverted (${SENT})`));
});

test("nor is one that the user cancels in the wallet, though the cancellation succeeds", async () => {
  await assert.rejects(confirmed(chain({ hash: OTHER, tx: { to: USER, input: "0x" }, status: "0x1" }), SENT), new Error(`the transaction was cancelled in the wallet (${OTHER})`));
});

test("nor one that another transaction took the place of", async () => {
  await assert.rejects(confirmed(chain({ hash: OTHER, tx: { input: "0xd1" }, status: "0x1" }), SENT), /was replaced by another one in the wallet/);
});

test("the same transaction with a higher fee is, under its new hash, unless it reverts", async () => {
  assert.equal((await confirmed(chain({ hash: OTHER, status: "0x1" }), SENT)).transactionHash, OTHER);
  await assert.rejects(confirmed(chain({ hash: OTHER, status: "0x0" }), SENT), new Error(`the transaction reverted (${OTHER})`));
});

test("nothing in the site waits for a transaction any other way", () => {
  const src = join(import.meta.dirname, "../src");
  const users = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && readFileSync(join(src, f), "utf8").includes("waitForTransactionReceipt("));
  assert.deepEqual(users, [join("lib", "receipt.ts")]);
});
