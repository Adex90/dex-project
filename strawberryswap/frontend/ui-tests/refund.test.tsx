// Taking an expired order back without a relay: when an order has expired (src/lib/cutoff.ts), what is sent and what is not
// while a relay may be doing the same (src/lib/refund.ts), and when the page offers it. The batch itself is tested in
// zk-tests/refund.test.ts. Run: npm run test:unit
import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppState } from "../src/components/AppState";
import { isExpired } from "../src/lib/cutoff";
import { takeBack, type RefundPort } from "../src/lib/refund";
import type { BatchCall } from "../src/zk/batch";
import type { IntentState, IntentView } from "../src/zk/engine";

Object.assign(globalThis, { React }); // tsx compiles JSX to React.createElement; Next's components do not import it

const T = 1_900_000_000;
const order = (n: number, deadline = T, state: IntentState = "created"): IntentView => ({ commitment: BigInt(n), dir: 0, value: 10n ** 18n, minOut: 0n, deadline: BigInt(deadline), index: n, state });

describe("when an order has expired", () => {
  it("after its last second, by the chain's clock, and only while it is open", () => {
    assert.equal(isExpired(order(1), T), false);
    assert.equal(isExpired(order(1), T + 1), true);
    assert.equal(isExpired(order(1), undefined), false, "the chain's time is not known yet");
    for (const state of ["settled", "refunded"] as const) assert.equal(isExpired(order(1, T, state), T + 1), false);
  });
});

/** A wallet and a pool with these orders. A batch takes up to four; an order's nullifier is its commitment plus 1000. */
function world(orders: IntentView[], now = T + 1) {
  const w = {
    now,
    spent: new Set<bigint>(),
    unseen: new Set<bigint>(), // closed in the pool, but the wallet cannot tell
    proven: [] as bigint[][],
    sent: [] as bigint[][],
    whileProving: undefined as (() => void) | undefined,
    refused: undefined as Error | undefined,
    close: (c: bigint) => void w.spent.add(c + 1000n),
  };
  const open = (o: IntentView) => o.state === "created" && (!w.spent.has(o.commitment + 1000n) || w.unseen.has(o.commitment));
  const port: RefundPort = {
    sync: async () => orders.map((o) => (open(o) || o.state !== "created" ? o : { ...o, state: "refunded" as const })),
    now: async () => BigInt(w.now),
    prove: async (at, closed) => {
      const batch = orders.filter((o) => open(o) && o.deadline < at && !closed.includes(o.commitment)).slice(0, 4).map((o) => o.commitment);
      if (batch.length === 0) return undefined;
      w.proven.push(batch);
      w.whileProving?.();
      w.whileProving = undefined;
      return { orders: batch, batch: { nullifiers: batch.map((c) => `0x${(c + 1000n).toString(16)}`) } as unknown as BatchCall };
    },
    spent: async (ns) => ns.filter((n) => w.spent.has(n)),
    send: async (b) => {
      if (w.refused) throw w.refused;
      const ns = b.nullifiers.map(BigInt);
      assert.ok(ns.every((n) => !w.spent.has(n)), "the pool would have refused this batch");
      ns.forEach((n) => w.spent.add(n));
      w.sent.push(ns.map((n) => n - 1000n));
    },
  };
  return { w, port };
}

describe("what is sent", () => {
  it("every expired order, in as many batches as it takes, and nothing else", async () => {
    const { w, port } = world([1, 2, 3, 4, 5, 6].map((n) => order(n)).concat(order(7, T + 999), order(8, T, "settled")));
    assert.equal(await takeBack(port), 0);
    assert.deepEqual(w.sent, [[1n, 2n, 3n, 4n], [5n, 6n]]);
  });
  it("nothing, if none has expired: no proof either", async () => {
    const { w, port } = world([order(1, T + 999)]);
    assert.equal(await takeBack(port), 0);
    assert.deepEqual([w.proven, w.sent], [[], []]);
  });
  it("nothing that a relay gave back while it was proven", async () => {
    const { w, port } = world([order(1)]);
    w.whileProving = () => w.close(1n);
    assert.equal(await takeBack(port), 0);
    assert.deepEqual([w.proven, w.sent], [[[1n]], []]);
  });
  it("the others, without the one that the relay was faster with", async () => {
    const { w, port } = world([order(1), order(2), order(3)]);
    w.whileProving = () => w.close(2n);
    assert.equal(await takeBack(port), 0);
    assert.deepEqual(w.sent, [[1n, 3n]]);
  });
  it("the others too if the wallet never learns what came of one, and it says so", async () => {
    const { w, port } = world([order(1), order(2), order(3)]);
    w.close(2n);
    w.unseen.add(2n);
    assert.equal(await takeBack(port), 1);
    assert.deepEqual([w.proven, w.sent], [[[1n, 2n, 3n], [1n, 3n]], [[1n, 3n]]]);
    assert.equal(await takeBack(port), 1, "again: nothing is left to send, and it ends");
    assert.equal(w.sent.length, 1);
  });
  it("one that expires on the way goes in the next batch", async () => {
    const { w, port } = world([order(1), order(2, T + 60)]);
    w.whileProving = () => void (w.now = T + 61);
    assert.equal(await takeBack(port), 0);
    assert.deepEqual(w.sent, [[1n], [2n]]);
  });
  it("a transaction that fails, or that the user refuses, ends it there", async () => {
    const { w, port } = world([order(1), order(2)]);
    w.refused = new Error("User rejected the request");
    await assert.rejects(takeBack(port), /User rejected/);
    assert.equal(w.proven.length, 1);
  });
});

describe("what the page offers", () => {
  let show: (orders: IntentView[], x?: { time?: number | undefined; rules?: unknown; busy?: boolean; inSync?: boolean; ready?: boolean; phase?: string; relay?: string }) => string;

  before(async () => {
    const { AppStateContext } = await import("../src/components/appStateContext");
    const { SettingsProvider } = await import("../src/components/settings/Settings");
    const { ExpiredOrders, IntentRow } = await import("../src/components/trade/OrdersCard");
    show = (orders, x = {}) => {
      // Only what the two read.
      const app = {
        ready: x.ready ?? true,
        pool: { state: { symbol0: "WETH", symbol1: "DAI", time: "time" in x ? x.time : T + 1, rules: "rules" in x ? x.rules : { feeBps: 5n, minSwaps: 2 } } },
        shielded: { phase: x.phase ?? "ready", inSync: x.inSync ?? true, wallet: { notes: [], intents: orders } },
        swapper: { busy: x.busy ?? false, steps: [], tracked: x.relay ? orders.map((o) => ({ commitment: o.commitment, receipt: "r", state: x.relay })) : [] },
      } as unknown as AppState;
      return renderToStaticMarkup(
        <SettingsProvider>
          <AppStateContext.Provider value={app}>
            <ExpiredOrders />
            <ul>{orders.map((o) => <IntentRow key={String(o.commitment)} i={o} />)}</ul>
          </AppStateContext.Provider>
        </SettingsProvider>,
      );
    };
  });
  const button = (html: string) => html.match(/<button[^>]*>Take back without a relay<\/button>/)?.[0];

  it("the button, how many it is for, and what it costs", () => {
    const one = show([order(1), order(2, T + 999)]);
    assert.match(one, /One order has expired/);
    assert.match(one, /You pay the gas, it downloads 26 MB the first time, and the chain shows that your account took them back/);
    assert.ok(button(one) && !button(one)?.includes("disabled"));
    assert.match(show([order(1), order(2)]), /2 orders have expired/);
  });
  it("no button while nothing has expired, before the chain's time is known, or in a pool of an earlier version", () => {
    for (const html of [show([order(1, T + 999)]), show([order(1, T, "refunded")]), show([]), show([order(1)], { time: undefined }), show([order(1)], { rules: undefined })])
      assert.equal(button(html), undefined);
  });
  it("it waits for whatever else is running, and for the wallet to match the chain", () => {
    for (const x of [{ busy: true }, { inSync: false }, { ready: false }, { phase: "syncing" }]) assert.match(button(show([order(1)], x)) ?? "", /disabled/);
  });
  it("whatever a relay last said of the order: it may never speak again", () => {
    for (const relay of ["queued", "inflight", "dropped", "refunded"]) assert.ok(button(show([order(1)], { relay })), relay);
  });
  it("the order says that it has expired, not when the next cutoff is, unless a relay is giving it back", () => {
    for (const html of [show([order(1)]), show([order(1)], { relay: "queued" })]) {
      assert.match(html, />expired</);
      assert.match(html, />comes back whole</);
      assert.ok(!html.includes("cutoff in") && !html.includes("not yet sent"));
    }
    assert.match(show([order(1)], { relay: "inflight" }), /relay: inflight/);
    assert.ok(!show([order(1, T + 999)]).includes(">expired<"));
  });
});
