// Relay orders remembered across reloads, the rescans after settlement (src/lib/relayQueue.ts) and the wallet's
// non-overlapping sync (src/lib/coalesce.ts). Run: npm run test:unit
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { coalesce } from "../src/lib/coalesce";
import {
  applyRelayStates,
  dropClosedOnChain,
  editQueue,
  MAX_QUEUED,
  moves,
  queueKey,
  scheduleSettleSync,
  SETTLE_RESYNC_MS,
  SETTLE_RETRY_MS,
  upsertOrder,
  type QueuedOrder,
  type QueueStore,
} from "../src/lib/relayQueue";

const NOW = 1_796_000_000; // unix seconds, fixed so the test is reproducible
const KEY = queueKey(31337, "0xAbCdEf0000000000000000000000000000000001");

class MemStore implements QueueStore {
  m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

const hex = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;
const order = (n: number, over: Partial<QueuedOrder> = {}): QueuedOrder => ({
  commitment: hex(n),
  receipt: n.toString(16).padStart(32, "0"),
  state: "queued",
  queuedAt: NOW * 1000,
  deadline: NOW + 600,
  ...over,
});

/** Lets pending promise callbacks run (timers are mocked; setImmediate is not). */
const flush = () => new Promise<void>((r) => setImmediate(r));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ------------------------------------------------------------------------------------------ the record

test("the record is scoped by chain and pool (whatever the address casing)", () => {
  assert.equal(KEY, "strawberryswap:relay-queue:v1:31337:0xabcdef0000000000000000000000000000000001");
  assert.notEqual(queueKey(1, "0xabc"), queueKey(31337, "0xabc"));
  assert.notEqual(queueKey(1, "0xabc"), queueKey(1, "0xabd"));
});

test("an accepted order is recorded, and recording it again replaces the record", () => {
  const s = new MemStore();
  editQueue(s, KEY, NOW, upsertOrder(order(1)));
  editQueue(s, KEY, NOW, upsertOrder(order(2)));
  editQueue(s, KEY, NOW, upsertOrder(order(1, { receipt: "f".repeat(32) })));
  const list = editQueue(s, KEY, NOW);
  assert.deepEqual(list.map((o) => o.commitment), [hex(2), hex(1)]);
  assert.equal(list[1]?.receipt, "f".repeat(32));
  assert.deepEqual(JSON.parse(s.getItem(KEY)!), list, "what is read back is what is stored");
});

test("an order past its deadline is dropped on the next read, and an empty record removes the key", () => {
  const s = new MemStore();
  editQueue(s, KEY, NOW, upsertOrder(order(1, { deadline: NOW + 60 })));
  editQueue(s, KEY, NOW, upsertOrder(order(2, { deadline: NOW + 600 })));
  assert.deepEqual(editQueue(s, KEY, NOW + 60).map((o) => o.commitment), [hex(2)], "the deadline itself counts as passed");
  assert.deepEqual(JSON.parse(s.getItem(KEY)!).length, 1, "and the store is cleaned, not just the result");
  assert.deepEqual(editQueue(s, KEY, NOW + 600), []);
  assert.equal(s.getItem(KEY), null);
  assert.deepEqual(editQueue(s, KEY, NOW, upsertOrder(order(3, { deadline: NOW }))), [], "an already expired order is never stored");
});

test("malformed storage reads as empty or loses only the bad entries", () => {
  const s = new MemStore();
  s.setItem(KEY, "{not json");
  assert.deepEqual(editQueue(s, KEY, NOW), []);
  assert.equal(s.getItem(KEY), null);
  s.setItem(KEY, JSON.stringify([order(1), { ...order(2), receipt: "../../steal" }, { ...order(3), state: "settled" }, { ...order(4), commitment: "0x12" }, null, 7]));
  assert.deepEqual(editQueue(s, KEY, NOW).map((o) => o.commitment), [hex(1)]);
});

test("storage that refuses access is survived (the order lives for the page only)", () => {
  const broken: QueueStore = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  assert.deepEqual(editQueue(broken, KEY, NOW, upsertOrder(order(1))).length, 1);
  assert.deepEqual(editQueue(undefined, KEY, NOW, upsertOrder(order(1))).length, 1);
});

test("the record keeps the newest orders only", () => {
  const s = new MemStore();
  for (let i = 1; i <= MAX_QUEUED + 6; i++) editQueue(s, KEY, NOW, upsertOrder(order(i)));
  const list = editQueue(s, KEY, NOW);
  assert.equal(list.length, MAX_QUEUED);
  assert.equal(list[0]?.commitment, hex(7));
  assert.equal(list.at(-1)?.commitment, hex(MAX_QUEUED + 6));
});

test("relay replies: an open state is kept, back in the queue too, and a closing one ends the record", () => {
  const s = new MemStore();
  for (const n of [1, 2, 3, 4, 5]) editQueue(s, KEY, NOW, upsertOrder(order(n)));
  editQueue(s, KEY, NOW, applyRelayStates(new Map([[hex(1), "inflight"]])));
  const list = editQueue(
    s,
    KEY,
    NOW,
    applyRelayStates(
      new Map([
        [hex(1), "queued"], // its batch did not settle
        [hex(2), "settled"],
        [hex(3), "refunded"],
        [hex(4), "dropped"],
      ]),
    ),
  );
  assert.deepEqual(
    list.map((o) => [o.commitment, o.state]),
    [
      [hex(1), "queued"],
      [hex(5), "queued"],
    ],
  );
});

test("an open order goes where the relay says; a closed one stays closed, whatever a late reply says", () => {
  const states = ["queued", "inflight", "settled", "refunded", "dropped"] as const;
  for (const from of states) for (const to of states) assert.equal(moves(from, to), (from === "queued" || from === "inflight") && from !== to, `${from} -> ${to}`);
});

test("orders the chain shows settled or refunded are forgotten; pending and unknown ones are kept", () => {
  const s = new MemStore();
  for (const n of [1, 2, 3, 4]) editQueue(s, KEY, NOW, upsertOrder(order(n)));
  const onChain = new Map([
    [hex(1), "created"],
    [hex(2), "settled"],
    [hex(3), "refunded"],
  ]);
  assert.deepEqual(editQueue(s, KEY, NOW, dropClosedOnChain(onChain)).map((o) => o.commitment), [hex(1), hex(4)]);
});

// ------------------------------------------------------------------------------------------ rescans after settlement

type Wallet = { intents: { commitment: bigint; state: string }[] };
const walletWith = (state: string, c = 7n): Wallet => ({ intents: [{ commitment: c, state }] });

test("a settled order is followed by a rescan 2.5 s later, and no retry once its note is in", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wallet = walletWith("created");
  let scans = 0;
  let done = 0;
  const sync = async () => {
    scans++;
    wallet = walletWith("settled"); // this scan finds the output note
    return wallet;
  };
  scheduleSettleSync([7n], { sync, current: () => wallet, active: () => true, done: () => done++ });
  t.mock.timers.tick(SETTLE_RESYNC_MS - 1);
  await flush();
  assert.equal(scans, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(scans, 1);
  t.mock.timers.tick(SETTLE_RETRY_MS - SETTLE_RESYNC_MS);
  await flush();
  assert.equal(scans, 1, "the note is in: no retry");
  assert.equal(done, 1);
});

test("the retry at 6 s runs when the note is still missing (or the order is not even known yet)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const wallet of [walletWith("created"), walletWith("created", 8n), { intents: [] }]) {
    let scans = 0;
    const sync = async () => {
      scans++;
      return wallet; // the RPC still lags: nothing new
    };
    scheduleSettleSync([7n], { sync, current: () => wallet, active: () => true });
    t.mock.timers.tick(SETTLE_RETRY_MS);
    await flush();
    await flush();
    assert.equal(scans, 2);
  }
});

test("the retry waits for a slow first rescan: they never overlap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gates: ReturnType<typeof deferred<Wallet>>[] = [];
  let running = 0;
  let most = 0;
  const sync = () => {
    running++;
    most = Math.max(most, running);
    const d = deferred<Wallet>();
    gates.push(d);
    return d.promise.finally(() => running--);
  };
  let current = walletWith("created");
  scheduleSettleSync([7n], { sync, current: () => current, active: () => true });
  t.mock.timers.tick(SETTLE_RESYNC_MS);
  await flush();
  assert.equal(gates.length, 1);
  t.mock.timers.tick(SETTLE_RETRY_MS - SETTLE_RESYNC_MS); // the first scan is still running at 6 s
  await flush();
  assert.equal(gates.length, 1, "the retry has not started on top of it");
  gates[0]!.resolve(walletWith("created"));
  await flush();
  await flush();
  assert.equal(gates.length, 2, "it runs once the first is done, as the note is still missing");
  current = walletWith("settled");
  gates[1]!.resolve(current);
  await flush();
  assert.equal(most, 1);
});

test("a slow first rescan that finds the note makes the retry unnecessary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = deferred<Wallet>();
  let scans = 0;
  const sync = () => {
    scans++;
    return first.promise;
  };
  scheduleSettleSync([7n], { sync, current: () => walletWith("created"), active: () => true });
  t.mock.timers.tick(SETTLE_RETRY_MS);
  await flush();
  first.resolve(walletWith("settled")); // React's copy has not caught up yet, the scan's own result has
  await flush();
  await flush();
  assert.equal(scans, 1);
});

test("nothing is rescanned while the wallet is locked, nor after cancelling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let scans = 0;
  const sync = async () => {
    scans++;
    return walletWith("created");
  };
  let done = 0;
  scheduleSettleSync([7n], { sync, current: () => undefined, active: () => false, done: () => done++ });
  const cancel = scheduleSettleSync([7n], { sync, current: () => walletWith("created"), active: () => true, done: () => done++ });
  cancel();
  t.mock.timers.tick(SETTLE_RETRY_MS);
  await flush();
  await flush();
  assert.equal(scans, 0);
  assert.equal(done, 1, "the locked one completes; the cancelled one reports nothing");
});

test("a failing rescan does not stop the retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let scans = 0;
  const sync = async () => {
    scans++;
    if (scans === 1) throw new Error("rpc down");
    return walletWith("settled");
  };
  scheduleSettleSync([7n], { sync, current: () => walletWith("created"), active: () => true });
  t.mock.timers.tick(SETTLE_RETRY_MS);
  await flush();
  await flush();
  assert.equal(scans, 2);
});

// ------------------------------------------------------------------------------------------ non-overlapping sync

test("sync: calls made during a scan share one fresh scan after it; scans never overlap", async () => {
  let running = 0;
  let most = 0;
  let runs = 0;
  const gates: (() => void)[] = [];
  const run = coalesce(
    () =>
      new Promise<number>((resolve) => {
        const n = ++runs;
        running++;
        most = Math.max(most, running);
        gates.push(() => {
          running--;
          resolve(n);
        });
      }),
  );
  const a = run();
  const b = run();
  const c = run();
  assert.equal(runs, 1, "the later calls wait instead of starting a second scan");
  gates[0]!();
  assert.equal(await a, 1);
  await flush();
  assert.equal(runs, 2, "then exactly one more, for both");
  gates[1]!();
  assert.equal(await b, 2);
  assert.equal(await c, 2);
  const d = run();
  assert.equal(runs, 3, "idle again: a call starts at once");
  gates[2]!();
  assert.equal(await d, 3);
  assert.equal(most, 1);
});

test("sync: a failed scan rejects its own callers only", async () => {
  let n = 0;
  const run = coalesce(async () => {
    n++;
    if (n === 1) throw new Error("rpc down");
    return n;
  });
  const a = run();
  const b = run();
  await assert.rejects(a, /rpc down/);
  assert.equal(await b, 2);
  assert.equal(await run(), 3);
});
