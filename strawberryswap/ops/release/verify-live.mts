// After publishing the site: proves from outside that what stands in front of the relay (CloudFront) cannot read a private
// order, and that the Options page opens at once. It uses the wallet's own code and spends nothing: its order names a note
// that does not exist, which the relay refuses. Needs Playwright (PLAYWRIGHT_MODULE, like e2e/run.mjs).
//
//   cd strawberryswap/frontend && npx tsx ../ops/release/verify-live.mts https://SITE RELAY_PUBLIC_KEY [https://RELAY]
//
// RELAY_PUBLIC_KEY is what `automator pubkey` prints on the relay's machine. Take it from there, never from the site.
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fetchInfo, NoteNotYetKnown, submitIntent } from "../../frontend/src/lib/automator";
import { parseKeyConfig } from "../../frontend/src/lib/ohttp";

const OPTIONS_SECONDS = 5; // it took 25 before
const [site, pubkey, relayUrl = site] = process.argv.slice(2).map((a) => a.replace(/\/$/, ""));
if (!site || !pubkey) throw new Error("usage: verify-live.mts https://SITE RELAY_PUBLIC_KEY [https://RELAY]");

let failed = 0;
const check = (ok: boolean, what: string, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `: ${detail}` : ""}`);
};
const status = async (method: string, path: string, body?: string) =>
  (await fetch(relayUrl + path, { method, body, headers: body ? { "Content-Type": "message/ohttp-req" } : {}, cache: "no-store" })).status;

// ---- 1. the clear-text routes are gone
for (const [method, path] of [["GET", "/v1/info"], ["POST", "/v1/intents"], ["GET", `/v1/intents/${"0".repeat(32)}`], ["POST", "/v1/relay"]] as const) {
  const s = await status(method, path);
  check(s === 404, `no clear answer to ${method} ${path}`, `${s}, want 404`);
}
const junk = await status("POST", "/v1/ohttp", "x");
check(junk === 400, "the sealed route reaches the relay and refuses what is not sealed to it", `${junk}, want 400`);

// ---- 2. a real check and a real order, as the wallet sends them, seen from the wire
const wire: { url: string; method: string; sent: Buffer; got: Buffer }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  const got = Buffer.from(await res.clone().arrayBuffer());
  wire.push({ url: String(url), method: init?.method ?? "GET", sent: Buffer.from((init?.body ?? new Uint8Array()) as Uint8Array), got });
  return res;
};
const n = () => BigInt(`0x${randomBytes(31).toString("hex")}`).toString();
const opening = { dir: 0 as const, value: (BigInt(`0x${randomBytes(9).toString("hex")}`) + 1n).toString(), destPubKey: n(), refundPubKey: n(), destBlinding: n(), minOut: "987654321987654321", maxSlipBps: 85, deadline: Math.floor(Date.now() / 1000) + 3600 };
try {
  const relay = { url: relayUrl, key: parseKeyConfig(pubkey) };
  const info = await fetchInfo(relay);
  check(true, "the relay holds the private half of that key", `batches of ${info.batchSize}, at least ${info.minSwaps} orders, every ${info.epochSeconds} s`);
  const answer = await submitIntent(relay, opening).then(() => "accepted", (e: unknown) => (e instanceof NoteNotYetKnown ? "unknown note" : String(e)));
  check(answer === "unknown note", "the relay read the order, and refused it because its note does not exist", answer);
} catch (e) {
  check(false, "the relay holds the private half of that key", e instanceof Error ? e.message : String(e));
}
globalThis.fetch = realFetch;
const secrets = [...Object.values(opening).map(String).filter((v) => v.length > 8), "minOut", "destPubKey", "deadline", "/v1/intents", "/v1/info", "batchPubKey"];
const readable = wire.flatMap((w) => secrets.filter((s) => w.sent.includes(s) || w.got.includes(s) || w.url.includes(s)));
check(wire.length === 2 && readable.length === 0, "nothing of either request or answer is readable on the way", readable.join(", ") || `${wire.length} requests`);
check(wire.length === 2 && new Set(wire.map((w) => `${w.method} ${w.url} ${w.sent.length} ${w.got.length}`)).size === 1, "an order looks the same as a check", wire.map((w) => `${w.sent.length} bytes out, ${w.got.length} in`).join("; "));

// ---- 3. the published site: that key, and how long Options takes in a new browser
const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright") as typeof import("playwright");
const browser = await pw.chromium.launch();
try {
  const page = await browser.newPage();
  const scripts: Promise<string>[] = [], errors: string[] = [];
  page.on("response", (r) => { if (r.url().endsWith(".js")) scripts.push(r.text().catch(() => "")); });
  page.on("pageerror", (e) => errors.push(e.message));
  const t0 = Date.now();
  await page.goto(`${site}/options/`);
  const form = page.getByLabel("Contracts to write");
  await form.waitFor({ timeout: 60_000 }).catch(() => undefined);
  const seconds = (Date.now() - t0) / 1000;
  check((await form.count()) > 0 && seconds < OPTIONS_SECONDS, "the Options form is ready", `${seconds.toFixed(1)} s, want under ${OPTIONS_SECONDS}`);
  await page.goto(`${site}/trade/`, { waitUntil: "networkidle" }).catch(() => undefined);
  const code = (await Promise.all(scripts)).join("\n");
  check(code.includes(pubkey), "the site seals to the relay's key and no other", code.includes(pubkey) ? "" : "the key is not in the published code");
  check(code.includes("was cancelled in the wallet"), "the site checks what became of each transaction");
  check((await page.getByText("Private orders are off on this site", { exact: false }).count()) === 0, "private orders are on");
  check(errors.length === 0, "no page errors", errors.join("; "));
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nEverything checks out");
process.exit(failed ? 1 : 0);
