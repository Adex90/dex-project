import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
// @ts-expect-error plain JavaScript: the relay's end of the encryption, shared with e2e/run.mjs
import { openRequest, relayPrivateKey } from "../../e2e/ohttp-gateway.mjs";
import { fetchInfo, getIntentStatus, NoteNotYetKnown, submitIntent, validateAutomatorUrl, type Relay } from "../src/lib/automator";
import { parseKeyConfig } from "../src/lib/ohttp";
import { BATCH_PUBKEY } from "../src/zk/field";
import type { IntentOpening } from "../src/zk/notes";

test("automator URL policy: https, or http only for onion services and loopback", () => {
  for (const ok of ["https://relay.example", "http://abcdefghijklmnop.onion", "http://xyz.onion:8080/", "http://127.0.0.1:8787", "http://localhost:8787"]) {
    assert.doesNotThrow(() => validateAutomatorUrl(ok), ok);
  }
  for (const bad of ["http://relay.example", "ftp://x.onion", "javascript:alert(1)", "not a url", "http://127.0.0.1.evil.com", "https://user:pw@relay.example"]) {
    assert.throws(() => validateAutomatorUrl(bad), Error, bad);
  }
});

// ------------------------------------------------------------------------------------------ what goes over the wire

const privateKey: Buffer = relayPrivateKey(randomBytes(32).toString("hex"));
const ecdh = createECDH("prime256v1");
ecdh.setPrivateKey(privateKey);
const relay: Relay = { url: "https://relay.example", key: parseKeyConfig(`070010${ecdh.getPublicKey("hex")}000400010001`) };
const opening: IntentOpening = { dir: 0, value: "1000", destPubKey: "11", refundPubKey: "22", destBlinding: "33", minOut: "5", maxSlipBps: 85, deadline: 1_800_000_000 };
const receipt = "ab".repeat(16);
const info = { batchSize: 4, minSwaps: 2, epochSeconds: 60, batchPubKey: BATCH_PUBKEY.toString() };
const told = { version: 3, ...info }; // what the relay answers

/** A binary HTTP response of known length, padded like the relay's. */
function response(status: number, json: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(json));
  const len = (n: number) => Buffer.from([0x40 | (n >> 8), n & 0xff]);
  const m = Buffer.concat([Buffer.from([1]), len(status), Buffer.from([0]), len(body.length), body]);
  return Buffer.concat([m, Buffer.alloc(1024 - m.length)]);
}

interface Sent {
  url: string;
  init: RequestInit;
  inner: { method: string; authority: string; path: string; fields: Record<string, string>; body: string; trailers: string; padding: Buffer };
}
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

/** Stands in for the CDN and the relay behind it: opens each request, answers it, and lets a test change the answer. */
function serve(answer: (path: string) => [number, unknown], tamper: (r: Response, sealed: Buffer) => Response = (r) => r): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = async (url, init) => {
    const sealed = Buffer.from(init!.body as Uint8Array);
    const opened = openRequest(privateKey, sealed);
    sent.push({ url: String(url), init: init!, inner: opened.request });
    const body: Buffer = opened.answer(response(...answer(opened.request.path)));
    return tamper(new Response(new Uint8Array(body), { headers: { "Content-Type": "message/ohttp-res" } }), body);
  };
  return sent;
}

test("every request is sealed, and on the wire a check, an order and a status poll are the same", async () => {
  const sent = serve((path) => (path === "/v1/info" ? [200, told] : path === "/v1/intents" ? [202, { receipt }] : [200, { state: "settled", txHash: "0x12" }]));
  assert.deepEqual(await fetchInfo(relay), info);
  assert.equal(await submitIntent(relay, opening), receipt);
  assert.deepEqual(await getIntentStatus(relay, receipt), { state: "settled", txHash: "0x12" });

  assert.deepEqual(sent.map(({ inner: r }) => [r.method, r.authority, r.path, r.fields, r.body, r.trailers]), [
    ["GET", "relay.example", "/v1/info", {}, "", ""],
    ["POST", "relay.example", "/v1/intents", { "content-type": "application/json" }, JSON.stringify(opening), ""],
    ["GET", "relay.example", `/v1/intents/${receipt}`, {}, "", ""],
  ]);
  for (const { url, init, inner } of sent) {
    const { body, signal: _, ...rest } = init;
    assert.equal(url, "https://relay.example/v1/ohttp");
    assert.deepEqual(rest, { method: "POST", headers: { "Content-Type": "message/ohttp-req" }, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", mode: "cors" });
    assert.equal((body as Uint8Array).length, 7 + 65 + 1024 + 16);
    assert.ok(inner.padding.every((x) => x === 0));
  }
});

test("the relay's refusals keep their meaning", async () => {
  serve(() => [404, { error: "intent note not found in the note tree" }]);
  await assert.rejects(submitIntent(relay, opening), NoteNotYetKnown);
  assert.deepEqual(await getIntentStatus(relay, receipt), { state: "dropped" });
  serve(() => [400, { error: "invalid intent" }]);
  await assert.rejects(submitIntent(relay, opening), /rejected the intent \(400\)/);
  serve(() => [200, { ...told, batchPubKey: "1" }]);
  await assert.rejects(fetchInfo(relay), /different batch key/);
});

test("a relay of another batch version is refused before anything is spent", async () => {
  serve(() => [200, info]); // batch v1 says no version
  await assert.rejects(fetchInfo(relay), /settles batches of version 1, and this site makes orders for version 3/);
  for (const version of [2, 4]) {
    serve(() => [200, { ...told, version }]);
    await assert.rejects(fetchInfo(relay), new RegExp(`settles batches of version ${version}`));
  }
});

test("an answer the relay did not seal is never taken for one", async () => {
  const clear = (status: number, body: unknown, type = "application/json") => new Response(JSON.stringify(body), { status, headers: { "Content-Type": type } });
  for (const [why, tamper] of Object.entries({
    "an older relay, or none (404)": () => clear(404, { error: "not found" }),
    "a relay with another key (400)": () => clear(400, { title: "not sealed to this relay's key" }, "application/problem+json"),
    "a clear answer from the proxy": () => clear(200, info),
    "a clear answer labeled as sealed": () => clear(200, info, "message/ohttp-res"),
    "a damaged answer": (r: Response, sealed: Buffer) => new Response(new Uint8Array(sealed.map((x, i) => (i === 40 ? x ^ 1 : x))), { headers: r.headers }),
    "an oversized answer": (r: Response) => new Response(new Uint8Array(9000), { headers: r.headers }),
  })) {
    serve(() => [200, told], tamper);
    await assert.rejects(fetchInfo(relay), Error, why);
  }
});

test("a request the holder of the relay's key did not open cannot be read", async () => {
  let sealed: Buffer | undefined;
  serve(() => [202, { receipt }], (r, s) => ((sealed = s), r));
  let body: Buffer | undefined;
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => ((body = Buffer.from(init!.body as Uint8Array)), inner(url, init));
  await submitIntent(relay, opening);
  assert.ok(body && sealed);
  for (const b of [body, sealed]) for (const word of ["value", "destPubKey", "receipt", receipt, "intents"]) assert.ok(!b.includes(word), word);
  assert.throws(() => openRequest(relayPrivateKey(randomBytes(32).toString("hex")), body), "another key");
});
