/** Run with: npm test */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { NO_UNREAD, useNotificationsStore } from "./notifications.ts";
import type { NotificationCategory } from "../types/notifications.ts";

const store = () => useNotificationsStore.getState();
beforeEach(() => store().reset());

function market(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    category: "MARKET",
    kind: "PRICE_TARGET_REACHED",
    occurred_at: "2026-11-30T18:04:05Z",
    read: false,
    ticker: "AUG1",
    price: "1701.20000000",
    target_price: "1700.00000000",
    detail: "above",
    ...overrides,
  };
}

function security(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    category: "SECURITY",
    kind: "NEW_DEVICE_SIGN_IN",
    occurred_at: "2026-11-30T17:00:00Z",
    read: false,
    name: "Chrome on macOS",
    ...overrides,
  };
}

const counts = (market: number, transfers: number, security: number) => ({
  total: market + transfers + security,
  market,
  transfers,
  security,
});

/** A page the API would answer. */
function page(notifications: Record<string, unknown>[], unread = counts(1, 0, 1), next: string | null = null) {
  return { notifications, unread, next_cursor: next };
}

test("the first page fills the list and the counts; a malformed one is refused whole", async () => {
  await store().load(async () => page([market("pt-1"), security("ev-1")]));
  assert.equal(store().status, "ready");
  assert.deepEqual(
    store().notifications.map((n) => n.id),
    ["pt-1", "ev-1"],
  );
  assert.deepEqual(store().unread, counts(1, 0, 1));
  assert.equal(store().cursor, null);
  assert.equal(store().stale, false);

  // A bad payload leaves what is on screen and says so.
  await store().load(async () => ({ notifications: [market("pt-1", { kind: "nope" })], unread: counts(1, 0, 1) }));
  assert.equal(store().status, "ready");
  assert.match(store().error?.message ?? "", /No se pud(o|ieron) leer/);
  assert.equal(store().notifications.length, 2, "the list on screen is kept");
});

test("a failed first load shows the error; a later failure keeps the list", async () => {
  await store().load(async () => {
    throw new Error("offline");
  });
  assert.equal(store().status, "error");
  assert.equal(store().error?.message, "offline");
  assert.deepEqual(store().notifications, []);

  await store().load(async () => page([market("pt-1")], counts(1, 0, 0)));
  assert.equal(store().status, "ready");
  await store().load(async () => {
    throw new Error("again");
  });
  assert.equal(store().status, "ready");
  assert.equal(store().notifications.length, 1);
});

test("the filter asks the API for its own category and empties the list first", async () => {
  const asked: NotificationCategory[] = [];
  const fetchPage = async (category: NotificationCategory) => {
    asked.push(category);
    return page(category === "SECURITY" ? [security("ev-1")] : [market("pt-1"), security("ev-1")]);
  };
  await store().load(fetchPage);
  await store().load(fetchPage, "SECURITY");
  assert.deepEqual(asked, ["ALL", "SECURITY"]);
  assert.equal(store().category, "SECURITY");
  assert.deepEqual(
    store().notifications.map((n) => n.id),
    ["ev-1"],
  );
  // The counts do not depend on the filter.
  assert.deepEqual(store().unread, counts(1, 0, 1));
});

test("the bell and the list on arrival share one request", async () => {
  let peticiones = 0;
  const fetchPage = async () => {
    peticiones += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return page([market("pt-1")], counts(1, 0, 0));
  };
  // Two callers at once (the header's bell and the page's own effect).
  await Promise.all([store().load(fetchPage), store().load(fetchPage)]);
  assert.equal(peticiones, 1, "one request served both");
  assert.equal(store().notifications.length, 1);
  assert.equal(store().status, "ready");
  // Once it has settled, asking again does ask again.
  await store().load(fetchPage);
  assert.equal(peticiones, 2);
});

test("the next page appends, and never twice", async () => {
  await store().load(async () => page([market("pt-1")], counts(2, 0, 0), "cursor-1"));
  assert.equal(store().cursor, "cursor-1");

  const cursores: (string | null)[] = [];
  const fetchPage = async (_c: NotificationCategory, cursor: string | null) => {
    cursores.push(cursor);
    return page([market("pt-1"), market("pt-2")], counts(2, 0, 0), null);
  };
  await store().loadMore(fetchPage);
  assert.deepEqual(cursores, ["cursor-1"]);
  assert.deepEqual(
    store().notifications.map((n) => n.id),
    ["pt-1", "pt-2"],
    "the row that came twice is not duplicated",
  );
  assert.equal(store().cursor, null);
  assert.equal(store().loadingMore, false);

  // With no cursor there is nothing more to ask for.
  let llamada = false;
  await store().loadMore(async () => {
    llamada = true;
    return page([]);
  });
  assert.equal(llamada, false);
});

test("marking one read drops its badge at once and keeps the server's counts", async () => {
  await store().load(async () => page([market("pt-1"), security("ev-1")]));
  const marcadas: (string | undefined)[] = [];
  await store().markRead("pt-1", async (id) => {
    marcadas.push(id);
    // The row is already read before the server answers.
    assert.equal(store().notifications.find((n) => n.id === "pt-1")?.read, true);
    assert.deepEqual(store().unread, counts(0, 0, 1));
    return { marked: 1, unread: counts(0, 0, 1) };
  });
  assert.deepEqual(marcadas, ["pt-1"]);
  assert.deepEqual(store().unread, counts(0, 0, 1));
  assert.equal(store().marking.length, 0);

  // Already read: nothing is sent again.
  let otra = false;
  await store().markRead("pt-1", async () => {
    otra = true;
    return {};
  });
  assert.equal(otra, false);
});

test("one that is not on screen is still marked, and the server's counts decide", async () => {
  await store().load(async () => page([market("pt-1")], counts(1, 0, 1)));
  // The dashboard's price-target notice marks a target the bell's page does not hold.
  const marcadas: (string | undefined)[] = [];
  await store().markRead("pt-999", async (id) => {
    marcadas.push(id);
    return { marked: 1, unread: counts(0, 0, 1) };
  });
  assert.deepEqual(marcadas, ["pt-999"]);
  assert.deepEqual(store().unread, counts(0, 0, 1), "the server's counts take over");
  assert.deepEqual(
    store().notifications.map((n) => n.id),
    ["pt-1"],
    "no row is invented for it",
  );
  assert.equal(store().marking.length, 0);
  assert.equal(store().notice, null);
});

test("a failed marking puts the row back and leaves a notice", async () => {
  await store().load(async () => page([market("pt-1"), security("ev-1")]));
  await store().markRead("pt-1", async () => {
    throw new Error("no network");
  });
  assert.equal(store().notifications.find((n) => n.id === "pt-1")?.read, false);
  assert.equal(store().unread.total, 2, "it is still unread");
  assert.ok(store().notice);
  assert.equal(store().stale, true);
  store().dismissNotice();
  assert.equal(store().notice, null);
});

test("marking all read empties the badge, and the server's counts win", async () => {
  await store().load(async () => page([market("pt-1"), security("ev-1")], counts(1, 0, 1)));
  await store().markAllRead(async (id) => {
    assert.equal(id, undefined, "no id means every one the client can see");
    assert.deepEqual(store().unread, NO_UNREAD);
    assert.ok(store().notifications.every((n) => n.read));
    // The server had one more than this page: its counts are the truth.
    return { marked: 3, unread: counts(0, 1, 0) };
  });
  assert.deepEqual(store().unread, counts(0, 1, 0));

  // Nothing unread: nothing is sent.
  await store().load(async () => page([market("pt-1", { read: true })], NO_UNREAD));
  let llamada = false;
  await store().markAllRead(async () => {
    llamada = true;
    return {};
  });
  assert.equal(llamada, false);
});

test("a failed mark-all brings every row back", async () => {
  await store().load(async () => page([market("pt-1"), security("ev-1")]));
  await store().markAllRead(async () => {
    throw new Error("no network");
  });
  assert.deepEqual(
    store().notifications.map((n) => n.read),
    [false, false],
  );
  assert.ok(store().notice);
  assert.equal(store().stale, true);
});

test("the counts the socket pushes update the badge, and more than before means the list is behind", async () => {
  await store().load(async () => page([market("pt-1")], counts(1, 0, 0)));
  assert.equal(store().stale, false);

  // Another tab marked them read: fewer, and the list is still fine.
  store().applyUnread(NO_UNREAD);
  assert.deepEqual(store().unread, NO_UNREAD);
  assert.equal(store().stale, false);

  // Something arrived: the badge rises and the list needs a reload.
  store().applyUnread(counts(0, 1, 0));
  assert.deepEqual(store().unread, counts(0, 1, 0));
  assert.equal(store().stale, true);

  // The same counts again change nothing.
  await store().load(async () => page([market("pt-1")], counts(0, 1, 0)));
  assert.equal(store().stale, false);
  store().applyUnread(counts(0, 1, 0));
  assert.equal(store().stale, false);
});

test("reset forgets everything (sign-out)", async () => {
  await store().load(async () => page([market("pt-1")], counts(1, 0, 0), "cursor-1"));
  store().reset();
  assert.deepEqual(store().notifications, []);
  assert.deepEqual(store().unread, NO_UNREAD);
  assert.equal(store().status, "idle");
  assert.equal(store().category, "ALL");
  assert.equal(store().cursor, null);
  assert.equal(store().stale, false);
  assert.equal(store().notice, null);

  // A load that was in flight when the session ended does not come back.
  let resolver: (value: unknown) => void = () => undefined;
  const pendiente = store().load(
    async () =>
      new Promise((resolve) => {
        resolver = resolve;
      }),
  );
  store().reset();
  resolver(page([market("pt-9")], counts(1, 0, 0)));
  await pendiente;
  assert.deepEqual(store().notifications, []);
});
