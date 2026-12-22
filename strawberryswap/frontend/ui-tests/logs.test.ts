// Reading a contract's whole event history (src/lib/logs.ts) from nodes that behave as the public ones do: one that
// answers any range, ones that cap it, one that fails now and then, one that goes down halfway. Run: npm run test:unit
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { encodeEventTopics, numberToHex, parseAbiItem, type Address, type Hex } from "viem";

const EVENT = parseAbiItem("event Ping(uint256 indexed n)");
const DAY = 345_600n; // of Arbitrum's blocks
const [FROM, TO] = [1_000n, 1_000n + 5n * DAY];
const EMITTED = [FROM, FROM + 49_999n, FROM + 50_000n, FROM + 700_001n, TO - 1n, TO]; // the edges of the ranges included

interface Node {
  /** Undefined: the node answers the range. */
  refuses: (from: bigint, to: bigint) => string | undefined;
  asked: { from: bigint; to: bigint; answered: boolean }[];
}
const nodes = new Map<Address, Node>(); // one behaviour per contract asked about, so that the tests can run at once

const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [{ address: Address; fromBlock: Hex; toBlock: Hex }] };
    assert.equal(method, "eth_getLogs");
    const [{ address, fromBlock, toBlock }] = params;
    const [from, to] = [BigInt(fromBlock), BigInt(toBlock)];
    const node = nodes.get(address)!;
    const message = node.refuses(from, to);
    node.asked.push({ from, to, answered: message === undefined });
    const result = EMITTED.filter((b) => b >= from && b <= to).map((b) => ({
      address, topics: encodeEventTopics({ abi: [EVENT], args: { n: b } }), data: "0x", blockNumber: numberToHex(b), logIndex: "0x0",
      blockHash: numberToHex(b, { size: 32 }), transactionHash: numberToHex(b, { size: 32 }), transactionIndex: "0x0", removed: false,
    }));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, ...(message === undefined ? { result } : { error: { code: -32000, message } }) }));
  });
});

let scanLogs: typeof import("../src/lib/logs").scanLogs;
before(async () => {
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  process.env.NEXT_PUBLIC_RPC_URL = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`; // read when config.ts loads
  process.env.NEXT_PUBLIC_LOG_CHUNK = "50000";
  ({ scanLogs } = await import("../src/lib/logs"));
});
after(() => rpc.close());

/** Scans [from, to] of a contract whose node refuses what `refuses` says. */
function contract(n: number, refuses: Node["refuses"]) {
  const address = numberToHex(n, { size: 20 });
  const node: Node = { refuses, asked: [] };
  nodes.set(address, node);
  const found: bigint[] = [];
  const reached: bigint[] = [];
  const scan = (from = FROM, to = TO) =>
    scanLogs(address, EVENT, from, to, (logs, end) => {
      found.push(...logs.map((l) => l.args.n!));
      reached.push(end);
    });
  return { node, found, reached, scan };
}
const cap = (limit: bigint) => (from: bigint, to: bigint) => (to - from + 1n > limit ? `exceed maximum block range: ${limit}` : undefined);
/** The ranges the node answered cover the scan with no gap and no overlap. */
const covers = (node: Node, from = FROM, to = TO) => {
  let next = from;
  for (const r of node.asked) if (r.answered) { assert.equal(r.from, next); next = r.to + 1n; }
  assert.equal(next, to + 1n);
};

describe("a contract's whole event history", { concurrency: true }, () => {
  it("takes one request from a node that does not cap the range", async () => {
    const c = contract(1, () => undefined);
    await c.scan();
    assert.deepEqual([c.node.asked, c.found, c.reached], [[{ from: FROM, to: TO, answered: true }], EMITTED, [TO]]);
  });

  it("is read 50,000 blocks at a time, after one refusal, from a node that caps it there", async () => {
    const c = contract(2, cap(50_000n));
    await c.scan();
    covers(c.node);
    assert.deepEqual([c.found, c.node.asked.filter((r) => !r.answered).length], [EMITTED, 1]);
    assert.deepEqual(c.reached.at(-1), TO);
  });

  it("is read in halves of that from a node with a lower cap", async () => {
    const c = contract(3, cap(20_000n));
    await c.scan(FROM, FROM + 200_000n);
    covers(c.node, FROM, FROM + 200_000n);
    assert.deepEqual(c.found, EMITTED.slice(0, 3));
    assert.deepEqual(c.node.asked.slice(0, 4).map((r) => r.to - r.from + 1n), [200_001n, 50_000n, 25_000n, 12_500n]);
  });

  it("survives a node that fails a few times, whatever it is asked", async () => {
    let failures = 8;
    const c = contract(4, () => (failures-- > 0 ? "header not found" : undefined));
    await c.scan(FROM, FROM + 60_000n);
    covers(c.node, FROM, FROM + 60_000n);
    assert.deepEqual(c.found, EMITTED.slice(0, 3));
  });

  it("stops at a node that goes down, and resumes where it stopped", async () => {
    let down = true;
    const c = contract(5, (from, to) => cap(50_000n)(from, to) ?? (down && to > FROM + 120_000n ? "node is down" : undefined));
    await assert.rejects(c.scan(FROM, FROM + 800_000n), /node is down/);
    const reached = c.reached.at(-1)!;
    assert.ok(reached >= FROM + 99_999n && reached <= FROM + 120_000n, `complete up to ${reached}`);
    assert.deepEqual(c.found, EMITTED.slice(0, 3));
    down = false;
    await c.scan(reached + 1n, FROM + 800_000n);
    covers(c.node, FROM, FROM + 800_000n);
    assert.deepEqual(c.found, EMITTED.slice(0, 4));
  });

  it("asks for a short range as it is, and for nothing when there is nothing new", async () => {
    const c = contract(6, () => undefined);
    await c.scan(TO, TO);
    await c.scan(TO + 1n, TO);
    assert.deepEqual([c.node.asked, c.found], [[{ from: TO, to: TO, answered: true }], [TO]]);
  });
});
