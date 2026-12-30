/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Ceremony } from "../types/passkeys.ts";
import {
  CEREMONY_FRESH_MS,
  CeremonyStore,
  PasskeyPromptOpen,
  PasskeyTapNeeded,
  closePasskeyPrompt,
  promptPasskey,
} from "./passkey-prompt.ts";
import { isPasskeyCancelled, passkeyErrorMessage } from "./webauthn.ts";

/** A server that numbers its ceremonies, and a clock the test moves. */
function server() {
  const state = { now: 0, calls: 0, fail: false };
  const store = new CeremonyStore<string>(
    async (): Promise<Ceremony<string>> => {
      state.calls += 1;
      if (state.fail) throw new Error("offline");
      return { ceremonyId: `c${state.calls}`, options: `o${state.calls}`, expiresAt: "2030-01-01T00:00:00Z" };
    },
    () => state.now,
  );
  return { state, store };
}

const refusal = () => new DOMException("not allowed", "NotAllowedError");

test("Safari: with the options ready, the prompt opens inside the tap, before anything is awaited", async () => {
  const { state, store } = server();
  await store.load();
  let asked: string | null = null;
  const pending = promptPasskey(store, (options) => {
    asked = options;
    return Promise.resolve("signed");
  });
  assert.equal(asked, "o1", "asked synchronously");
  assert.deepEqual(await pending, { ceremonyId: "c1", answer: "signed" });
  assert.equal(store.ready(), null, "each ceremony is used once");
  assert.equal(state.calls, 1);
});

test("Safari: a prompt refused at once after waiting asks for one more tap, which works directly", async () => {
  const { state, store } = server();
  await assert.rejects(
    promptPasskey(store, () => Promise.reject(refusal()), { recent: () => null, now: () => 0 }),
    PasskeyTapNeeded,
  );
  let direct = false;
  const second = promptPasskey(store, async () => {
    direct = true;
    return "signed";
  });
  assert.ok(direct);
  assert.equal((await second).ceremonyId, "c1", "the same options: no second request");
  assert.equal(state.calls, 1);
});

test("a tap the browser already forgot opens no prompt", async () => {
  const { store } = server();
  let asked = 0;
  const ask = async () => {
    asked += 1;
    return "signed";
  };
  await assert.rejects(promptPasskey(store, ask, { recent: () => false }), PasskeyTapNeeded);
  assert.equal(asked, 0);
  // With the options ready, what the browser says about earlier taps does not matter.
  await promptPasskey(store, ask, { recent: () => false });
  assert.equal(asked, 1);
});

test("a person cancelling is not a missing tap, and trying again needs no request", async () => {
  const { state, store } = server();
  let clock = 0;
  const slowNo = () => {
    clock += 3_000;
    return Promise.reject(refusal());
  };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(promptPasskey(store, slowNo, { recent: () => true, now: () => clock }), {
      name: "NotAllowedError",
    });
  }
  // An instant refusal straight from the tap is the browser's last word: no endless "tap again".
  await assert.rejects(promptPasskey(store, () => Promise.reject(refusal()), { now: () => 0 }), {
    name: "NotAllowedError",
  });
  await assert.rejects(promptPasskey(store, async () => null), { name: "NotAllowedError" });
  assert.equal(state.calls, 1);
});

test("one prompt at a time, and closing the screen closes it", async () => {
  const { store } = server();
  await store.load();
  const first = promptPasskey(
    store,
    (_, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("closed", "AbortError")));
      }),
  );
  await assert.rejects(promptPasskey(store, async () => "signed"), PasskeyPromptOpen);
  closePasskeyPrompt();
  await assert.rejects(first, { name: "AbortError" });
  closePasskeyPrompt();
  assert.equal((await promptPasskey(store, async () => "signed")).answer, "signed");
});

test("getting the options may open another prompt first: confirming with a passkey to add one", async () => {
  const check = server();
  await check.store.load();
  const adding = new CeremonyStore<string>(async () => {
    await promptPasskey(check.store, async () => "confirmed");
    return { ceremonyId: "new", options: "create", expiresAt: "2030-01-01T00:00:00Z" };
  });
  assert.equal((await promptPasskey(adding, async () => "created", { recent: () => true })).ceremonyId, "new");
});

test("options are asked for once, renewed before the server ends them, and a failed warm-up is retried", async () => {
  const { state, store } = server();
  store.warm();
  store.warm();
  assert.equal((await store.load()).ceremonyId, "c1");
  state.now = CEREMONY_FRESH_MS - 1;
  assert.equal(store.ready()?.ceremonyId, "c1");
  state.now = CEREMONY_FRESH_MS;
  assert.equal(store.ready(), null);
  state.fail = true;
  store.warm();
  await assert.rejects(store.load(), /offline/);
  state.fail = false;
  assert.equal((await store.load()).ceremonyId, "c3");
});

test("both are said in words, and one more tap is not an error", () => {
  assert.match(passkeyErrorMessage(new PasskeyTapNeeded()) ?? "", /Toca una vez más para abrir tu llave de acceso\./);
  assert.match(passkeyErrorMessage(new PasskeyPromptOpen()) ?? "", /Tu dispositivo ya está pidiendo una llave de acceso\. Termina o cancela/);
  assert.match(passkeyErrorMessage(new DOMException("pending", "OperationError")) ?? "", /Tu dispositivo ya está pidiendo una llave de acceso\. Termina o cancela/);
  assert.equal(isPasskeyCancelled(new PasskeyTapNeeded()), true);
  assert.equal(isPasskeyCancelled(new PasskeyPromptOpen()), false);
});
