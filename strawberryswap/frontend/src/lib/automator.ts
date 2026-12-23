import { BATCH_PUBKEY } from "../zk/field";
import type { IntentOpening } from "../zk/notes";
import { decodeResponse, encapsulate, encodeRequest, REQUEST_TYPE, RESPONSE_TYPE, type RelayKey } from "./ohttp";

/**
 * Transport to the Automator's intake API (bots/automator). Rules enforced HERE, in code:
 *  - every request is encrypted to the relay's public key, which this build carries (lib/ohttp), and so is every answer:
 *    what stands in front of the relay reads neither. There is no clear-text path, and no key is taken from the network;
 *  - https, or http ONLY for onion services (Tor already authenticates + encrypts them) and loopback (development);
 *  - no credentials, no referrer, no cache, no redirects, no custom headers: nothing that identifies the user beyond
 *    what the network layer itself reveals (use Tor Browser to hide that);
 *  - the body is only ever the intent OPENING — which contains no key — and is never logged;
 *  - answers are size-capped and strictly validated; a relay advertising a different batch key or version is refused.
 */
export interface Relay {
  url: string;
  key: RelayKey;
}

export interface AutomatorInfo {
  batchSize: number;
  minSwaps: number;
  epochSeconds: number;
  batchPubKey: string;
}

export type AutomatorIntentState = "queued" | "inflight" | "settled" | "refunded" | "dropped";

/** The batches this build makes orders for (contracts/src/dex/DarkPool.sol, bots/automator service.ProtocolVersion). */
export const BATCH_VERSION = 2;

export class NoteNotYetKnown extends Error {
  constructor() {
    super("the Automator has not seen this note on-chain yet");
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function validateAutomatorUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("invalid Automator URL");
  }
  if (u.username || u.password) throw new Error("Automator URL must not contain credentials");
  const host = u.hostname.toLowerCase();
  const secure = u.protocol === "https:";
  const allowedPlain = u.protocol === "http:" && (host.endsWith(".onion") || LOOPBACK.has(host));
  if (!secure && !allowedPlain) throw new Error("Automator URL must be https, or http for an .onion / loopback address");
  return `${u.protocol}//${u.host}`;
}

const MAX_ANSWER = 8 * 1024;

async function request(relay: Relay, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; json: unknown }> {
  const url = validateAutomatorUrl(relay.url);
  const message = await encapsulate(relay.key, encodeRequest({ method, authority: new URL(url).host, path, json: body === undefined ? undefined : JSON.stringify(body) }));
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/v1/ohttp`, {
      method: "POST", headers: { "Content-Type": REQUEST_TYPE }, body: message.sealed,
      credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", mode: "cors", signal: ctl.signal,
    });
    // Only an answer the relay itself sealed counts: anything else is the proxy's, or says the relay has another key.
    if (res.status !== 200 || res.headers.get("Content-Type") !== RESPONSE_TYPE) throw new Error(`the relay did not take the sealed request (${res.status}): it may be down, outdated or using another key than this site`);
    const sealed = new Uint8Array(await res.arrayBuffer());
    if (sealed.length > MAX_ANSWER) throw new Error("Automator response too large");
    const answer = decodeResponse(await message.open(sealed));
    let json: unknown = undefined;
    try {
      json = answer.body ? JSON.parse(answer.body) : undefined;
    } catch {
      throw new Error("Automator returned malformed JSON");
    }
    return { status: answer.status, json };
  } finally {
    clearTimeout(timer);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export async function fetchInfo(relay: Relay): Promise<AutomatorInfo> {
  const { status, json } = await request(relay, "GET", "/v1/info");
  if (status !== 200 || !isRecord(json)) throw new Error(`Automator info failed (${status})`);
  const { version, batchSize, minSwaps, epochSeconds, batchPubKey } = json;
  if (typeof batchSize !== "number" || typeof minSwaps !== "number" || typeof epochSeconds !== "number" || typeof batchPubKey !== "string") throw new Error("Automator info malformed");
  // Another version commits an order to other terms: it would take the note and could never settle it.
  if (version !== BATCH_VERSION) throw new Error(`this Automator settles batches of version ${typeof version === "number" ? version : 1}, and this site makes orders for version ${BATCH_VERSION} — refusing`);
  // The batch key defines which notes are intent notes. A relay with another key would be asking us to lock funds
  // under rules this app's circuits do not implement — refuse before anything is spent.
  if (batchPubKey !== BATCH_PUBKEY.toString()) throw new Error("this Automator uses a different batch key — refusing");
  return { batchSize, minSwaps, epochSeconds, batchPubKey };
}

/** Submits the intent opening. Throws NoteNotYetKnown on 404 so the caller can retry while the relay syncs the chain. */
export async function submitIntent(relay: Relay, opening: IntentOpening): Promise<string> {
  const { status, json } = await request(relay, "POST", "/v1/intents", opening);
  if (status === 404) throw new NoteNotYetKnown();
  if (status !== 202 || !isRecord(json) || typeof json.receipt !== "string" || !/^[0-9a-f]{32}$/.test(json.receipt)) throw new Error(`Automator rejected the intent (${status})`);
  return json.receipt;
}

export async function getIntentStatus(relay: Relay, receipt: string): Promise<{ state: AutomatorIntentState; txHash?: string }> {
  if (!/^[0-9a-f]{32}$/.test(receipt)) throw new Error("bad receipt");
  const { status, json } = await request(relay, "GET", `/v1/intents/${receipt}`);
  if (status === 404) return { state: "dropped" };
  if (status !== 200 || !isRecord(json) || typeof json.state !== "string") throw new Error(`status failed (${status})`);
  const state = json.state as AutomatorIntentState;
  if (!["queued", "inflight", "settled", "refunded", "dropped"].includes(state)) throw new Error("unknown state");
  return typeof json.txHash === "string" ? { state, txHash: json.txHash } : { state };
}
