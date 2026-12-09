/** Run with: npm test */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { UNREADABLE_LINKED_ACCOUNTS, useLinkedAccountsStore } from "./linked-accounts.ts";
import type { ClabeVerification, ClabeVerificationStatus, LinkedAccount } from "../types/wealth.ts";

const store = () => useLinkedAccountsStore.getState();
beforeEach(() => store().reset());

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function account(n: number): LinkedAccount {
  return {
    id: id(n),
    bank_code: "012",
    bank_name: "BBVA México",
    clabe_last4: String(1000 + n),
    holder_name: "ANA PRUEBA SINTETICA",
    linked_at: "2026-12-08T18:00:00Z",
    source: "verified",
  };
}

function verification(n: number, status: ClabeVerificationStatus, linked: number | null = null): ClabeVerification {
  const done = status !== "sending" && status !== "verifying";
  return {
    id: id(100 + n),
    bank_code: "638",
    bank_name: "Nu México",
    clabe_last4: "4321",
    status,
    requested_at: "2026-12-08T18:00:00Z",
    completed_at: done ? "2026-12-08T18:01:00Z" : null,
    linked_account_id: linked === null ? null : id(linked),
  };
}

/** `GET /api/v1/wealth/linked-accounts` as the API answers it. */
function answer(accounts: LinkedAccount[], verifications: ClabeVerification[] = []) {
  return {
    accounts,
    verifications,
    limits: { max_accounts: 3, attempts_per_day: 5, attempts_left: 5 - verifications.length },
    linking_available: true,
  };
}

/** A fetch that answers when the test says so. */
function deferred() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { fetch: () => promise, resolve, reject };
}

test("load: the API's answer, validated", async () => {
  assert.equal(store().status, "idle");
  const pending = deferred();
  const loading = store().load(pending.fetch);
  assert.equal(store().status, "loading");
  pending.resolve(answer([account(1)], [verification(1, "verifying")]));
  await loading;
  assert.equal(store().status, "ready");
  assert.equal(store().error, null);
  assert.deepEqual(store().data, answer([account(1)], [verification(1, "verifying")]));
});

test("load: an answer it cannot read is an error when nothing is on screen", async () => {
  await assert.rejects(
    store().load(async () => ({ accounts: [] })),
    new Error(UNREADABLE_LINKED_ACCOUNTS),
  );
  assert.equal(store().status, "error");
  assert.equal((store().error as Error).message, UNREADABLE_LINKED_ACCOUNTS);
  assert.equal(store().data, null);
  // The next good answer clears it.
  await store().load(async () => answer([account(1)]));
  assert.equal(store().status, "ready");
  assert.equal(store().error, null);
});

test("load: a failed refresh keeps what is on screen", async () => {
  await store().load(async () => answer([account(1)]));
  const offline = new Error("offline");
  await assert.rejects(
    store().load(async () => {
      throw offline;
    }),
    offline,
  );
  assert.equal(store().status, "ready", "a refresh never shows as loading or failed");
  assert.equal(store().error, null);
  assert.deepEqual(store().data?.accounts, [account(1)]);
});

test("load: only the latest answer lands", async () => {
  const slow = deferred();
  const first = store().load(slow.fetch);
  await store().load(async () => answer([account(1), account(2)]));
  // The first load answers late, with the state from before.
  slow.resolve(answer([account(1)]));
  await first;
  assert.deepEqual(
    store().data?.accounts.map((a) => a.id),
    [id(1), id(2)],
  );
  // A late failure is dropped too.
  const failing = deferred();
  const third = store().load(failing.fetch);
  await store().load(async () => answer([account(2)]));
  failing.reject(new Error("timeout"));
  await third;
  assert.equal(store().status, "ready");
  assert.deepEqual(
    store().data?.accounts.map((a) => a.id),
    [id(2)],
  );
});

test("load: a change made while it was on its way wins", async () => {
  await store().load(async () => answer([account(1)]));
  const slow = deferred();
  const refresh = store().load(slow.fetch);
  store().applyVerification(verification(7, "sending"));
  slow.resolve(answer([account(1)]));
  await refresh;
  assert.deepEqual(
    store().data?.verifications.map((v) => v.status),
    ["sending"],
    "the answer from before the link is dropped",
  );
});

test("load: an aborted load leaves no trace", async () => {
  await store().load(async () => answer([account(1)]));
  const controller = new AbortController();
  const slow = deferred();
  const refresh = store().load(slow.fetch, controller.signal);
  controller.abort();
  slow.resolve(answer([]));
  await refresh;
  assert.deepEqual(store().data?.accounts, [account(1)]);
  // A fetch that rejects on abort is not an error either.
  const aborted = new AbortController();
  const failing = deferred();
  const second = store().load(failing.fetch, aborted.signal);
  aborted.abort();
  failing.reject(new DOMException("aborted", "AbortError"));
  await second;
  assert.equal(store().status, "ready");
});

test("applyVerification: a new one shows first; a known one is replaced, keeping its account", async () => {
  await store().load(async () => answer([account(1)], [verification(1, "verified", 1)]));
  store().applyVerification(verification(2, "sending"));
  assert.deepEqual(
    store().data?.verifications.map((v) => [v.id, v.status]),
    [
      [id(102), "sending"],
      [id(101), "verified"],
    ],
  );
  store().applyVerification(verification(2, "verifying"));
  assert.equal(store().data?.verifications.length, 2);
  assert.equal(store().data?.verifications[0]?.status, "verifying");
  // A link answer does not carry the account it linked: the list's copy keeps it.
  store().applyVerification(verification(1, "verified"));
  assert.equal(store().data?.verifications[1]?.linked_account_id, id(1));
});

test("applyRetired: the unlinked account leaves the list", async () => {
  await store().load(async () => answer([account(1), account(2)]));
  store().applyRetired({ account: account(1), retired_at: "2026-12-08T19:00:00Z" });
  assert.deepEqual(
    store().data?.accounts.map((a) => a.id),
    [id(2)],
  );
  // Unlinking one that is not there changes nothing else.
  store().applyRetired({ account: account(9), retired_at: "2026-12-08T19:00:00Z" });
  assert.equal(store().data?.accounts.length, 1);
});

test("changes before anything loaded only overtake the loads on their way", async () => {
  const slow = deferred();
  const first = store().load(slow.fetch);
  store().applyVerification(verification(1, "sending"));
  store().applyRetired({ account: account(1), retired_at: "2026-12-08T19:00:00Z" });
  assert.equal(store().data, null);
  slow.resolve(answer([account(1)]));
  await first;
  assert.equal(store().data, null, "the answer from before the changes is dropped");
});

test("reset: back to nothing, as after signing out", async () => {
  await store().load(async () => answer([account(1)]));
  store().reset();
  assert.equal(store().data, null);
  assert.equal(store().status, "idle");
  assert.equal(store().revision, 0);
});
