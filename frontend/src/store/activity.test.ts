/** Run with: npm test */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { useActivityStore, type ActivityFetcher } from "./activity.ts";
import type { ActivityFilter } from "../types/activity.ts";

const store = () => useActivityStore.getState();
beforeEach(() => store().reset());

const id = (n: number) => `7d000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

function deposit(seq: number) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-11-30T18:04:05Z",
    category: "DEPOSITS",
    kind: "DEPOSIT",
    direction: "in",
    amount: "100.00000000",
  };
}

function buy(seq: number) {
  return {
    id: id(seq),
    sequence: seq,
    occurred_at: "2026-11-30T19:00:00Z",
    category: "TRADES",
    kind: "BUY",
    direction: "out",
    amount: "50.00000000",
    ticker: "AUG1",
    quantity: "0.03000000",
    price: "1600.00000000",
    order_type: "market",
    order_id: "0d000000-0000-0000-0000-000000000001",
  };
}

const zero = { count: 0, inflow: "0", outflow: "0" };

/** A page the API would answer; the totals count `deposits` deposits and `buys` buys. */
function page(entries: Record<string, unknown>[], next: string | null = null, deposits = 3, buys = 1) {
  return {
    entries,
    next_cursor: next,
    as_of: "2026-12-01T10:00:00Z",
    totals: {
      all: { count: deposits + buys, inflow: `${deposits * 100}`, outflow: `${buys * 50}` },
      deposits: { count: deposits, inflow: `${deposits * 100}`, outflow: "0" },
      withdrawals: zero,
      trades: { count: buys, inflow: "0", outflow: `${buys * 50}` },
      yield: zero,
    },
  };
}

test("the first page fills the list and the totals; a malformed one is refused whole", async () => {
  await store().load(async () => page([buy(4), deposit(3)], "3"));
  assert.equal(store().status, "ready");
  assert.deepEqual(
    store().entries.map((e) => e.sequence),
    [4, 3],
  );
  assert.equal(store().totals?.all.count, 4);
  assert.equal(store().cursor, "3");
  assert.equal(store().pages, 1);

  // A bad payload keeps what is on screen and says so.
  await store().load(async () => ({ ...page([buy(4)]), entries: [{ ...buy(4), kind: "HOLD" }] }));
  assert.equal(store().status, "ready");
  assert.match(store().error?.message ?? "", /No se pud(o|ieron) leer/);
  assert.equal(store().entries.length, 2);
});

test("a failed first load shows the error; a later failure keeps the list", async () => {
  await store().load(async () => {
    throw new Error("offline");
  });
  assert.equal(store().status, "error");
  await store().load(async () => page([deposit(3)]));
  await store().load(async () => {
    throw new Error("again");
  });
  assert.equal(store().status, "ready");
  assert.equal(store().entries.length, 1);
});

test("the filter asks for its own category and empties the list first", async () => {
  const asked: ActivityFilter[] = [];
  const fetchPage: ActivityFetcher = async (filter) => {
    asked.push(filter);
    return filter === "TRADES" ? page([buy(4)]) : page([buy(4), deposit(3), deposit(2), deposit(1)]);
  };
  await store().load(fetchPage);
  const pending = store().load(fetchPage, "TRADES");
  assert.deepEqual(store().entries, [], "emptied while the new filter loads");
  await pending;
  assert.deepEqual(asked, ["ALL", "TRADES"]);
  assert.equal(store().filter, "TRADES");
  assert.deepEqual(
    store().entries.map((e) => e.kind),
    ["BUY"],
  );
  assert.equal(store().totals?.all.count, 4, "the totals do not depend on the filter");
});

test("the next page appends, never twice, and stops at the end", async () => {
  await store().load(async () => page([buy(4), deposit(3)], "3"));
  const cursors: (string | null)[] = [];
  const fetchPage: ActivityFetcher = async (_f, cursor) => {
    cursors.push(cursor);
    return page([deposit(3), deposit(2), deposit(1)]);
  };
  await store().loadMore(fetchPage);
  assert.deepEqual(cursors, ["3"]);
  assert.deepEqual(
    store().entries.map((e) => e.sequence),
    [4, 3, 2, 1],
    "the movement that came twice is not repeated",
  );
  assert.equal(store().cursor, null);
  assert.equal(store().pages, 2);
  assert.equal(store().loadingMore, false);
  await store().loadMore(fetchPage);
  assert.equal(cursors.length, 1, "no cursor, no request");
});

test("a vault move reloads the first page, or only flags the list when older pages are open", async () => {
  let calls = 0;
  const fresh: ActivityFetcher = async () => {
    calls += 1;
    return page([deposit(5), buy(4), deposit(3)], "3", 4, 1);
  };
  // Nothing loaded yet: nothing to do.
  await store().vaultMoved(fresh);
  assert.equal(calls, 0);

  await store().load(async () => page([buy(4), deposit(3)], "3"));
  await store().vaultMoved(fresh);
  assert.equal(calls, 1);
  assert.equal(store().entries[0]?.sequence, 5, "the new movement is on top");
  assert.equal(store().stale, false);

  // Deeper in the list: no jump back to the top.
  await store().loadMore(async () => page([deposit(2), deposit(1)], null, 4, 1));
  await store().vaultMoved(fresh);
  assert.equal(calls, 1);
  assert.equal(store().stale, true);
  assert.equal(store().entries.length, 5);
  // Refreshing by hand clears the flag.
  await store().load(fresh);
  assert.equal(store().stale, false);
  assert.equal(store().pages, 1);
});

test("a vault move while the first page is on its way never aborts it: the page is read again once it lands", async () => {
  const signals: AbortSignal[] = [];
  let release: () => void = () => undefined;
  const fetchPage: ActivityFetcher = (_filter, _cursor, signal) => {
    signals.push(signal);
    if (signals.length === 1) {
      return new Promise((resolve) => {
        release = () => resolve(page([deposit(3)], null, 1, 0));
      });
    }
    return Promise.resolve(page([deposit(4), deposit(3)], null, 2, 0));
  };
  const first = store().load(fetchPage);
  await store().vaultMoved(fetchPage);
  await store().vaultMoved(fetchPage);
  assert.equal(signals.length, 1, "no second request while the first is on its way");
  release();
  await first;
  assert.equal(signals[0]?.aborted, false, "the first page was never aborted");
  for (let i = 0; i < 20 && store().entries.length < 2; i += 1) await new Promise((r) => setTimeout(r, 0));
  assert.equal(signals.length, 2, "one more read for both moves, once the first landed");
  assert.deepEqual(
    store().entries.map((e) => e.sequence),
    [4, 3],
  );
});

test("reset forgets everything, and a load in flight does not come back", async () => {
  await store().load(async () => page([buy(4)], null, 0, 1));
  store().reset();
  assert.deepEqual(store().entries, []);
  assert.equal(store().totals, null);
  assert.equal(store().status, "idle");

  let resolve: (value: unknown) => void = () => undefined;
  const pending = store().load(
    async () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  store().reset();
  resolve(page([deposit(9)], null, 1, 0));
  await pending;
  assert.deepEqual(store().entries, []);
});
