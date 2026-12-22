/**
 * The wallet's end of Oblivious HTTP (RFC 9458). Each request to the relay is encrypted to the relay's public key (HPKE,
 * RFC 9180), and its answer comes back encrypted to this request alone. Whatever terminates TLS in front of the relay, a
 * CDN for one, carries both without reading them and sees one size of message in each direction. It still sees the
 * browser's address and when it asks: only Tor Browser hides those. The relay's end is bots/automator/internal/ohttp.
 */
import { hexToBytes } from "../zk/field";

type Bytes = Uint8Array<ArrayBuffer>;

/** The KEMs with a Web Crypto curve: P-256, which is what the relay's key is (every browser has it), and X25519. */
const KEMS: Readonly<Record<number, { alg: { name: string; namedCurve?: string }; keySize: number }>> = {
  0x0010: { alg: { name: "ECDH", namedCurve: "P-256" }, keySize: 65 },
  0x0020: { alg: { name: "X25519" }, keySize: 32 },
};
const HKDF_SHA256 = 0x0001;
const AES_128_GCM = 0x0001;
const RESPONSE_NONCE = 16; // max(Nn, Nk) of AES-128-GCM: also the length of the response secret

const utf8 = (s: string): Bytes => new Uint8Array(new TextEncoder().encode(s));
const u16 = (n: number): number[] => [n >> 8, n & 0xff];
const EMPTY: Bytes = new Uint8Array(0);

function concat(...parts: (Uint8Array | number[])[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export interface RelayKey {
  id: number;
  kem: number;
  publicKey: Bytes;
}

/**
 * Reads a key configuration (RFC 9458 section 3.1) in hex, as `automator pubkey` prints it: key id, KEM, public key, and
 * the byte length and list of the (KDF, AEAD) pairs it is good for. Throws on anything else.
 */
export function parseKeyConfig(config: string): RelayKey {
  const hex = config.toLowerCase();
  const kem = Number.parseInt(hex.slice(2, 6), 16);
  const end = 6 + 2 * (KEMS[kem]?.keySize ?? 0);
  const suites: string[] = hex.slice(end + 4).match(/.{8}/g) ?? [];
  const whole = /^[0-9a-f]+$/.test(hex) && hex.length === end + 4 + 8 * suites.length && Number.parseInt(hex.slice(end, end + 4), 16) === 4 * suites.length;
  if (!whole || !KEMS[kem] || !suites.includes("00010001")) throw new Error("not a relay public key (print it with: automator pubkey)");
  return { id: Number.parseInt(hex.slice(0, 2), 16), kem, publicKey: concat(hexToBytes(`0x${hex.slice(6, end)}`)) };
}

// ------------------------------------------------------------------------------------------ HPKE, base mode (RFC 9180)

const hmac = async (key: Bytes, data: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), data));

/** HKDF-SHA256 (RFC 5869). An empty salt is a block of zeros; no output here is longer than one hash. */
const extract = (salt: Bytes, ikm: Bytes): Promise<Bytes> => hmac(salt.length > 0 ? salt : new Uint8Array(32), ikm);
const expand = async (prk: Bytes, info: Bytes, length: number): Promise<Bytes> => (await hmac(prk, concat(info, [1]))).slice(0, length);

/** HPKE's labeled versions of both, for one suite (RFC 9180 section 4). */
const labeled = (suite: Bytes) => ({
  extract: (salt: Bytes, label: string, ikm: Bytes) => extract(salt, concat(utf8("HPKE-v1"), suite, utf8(label), ikm)),
  expand: (prk: Bytes, label: string, info: Bytes, length: number) => expand(prk, concat(u16(length), utf8("HPKE-v1"), suite, utf8(label), info), length),
});

async function aesGcm(op: "encrypt" | "decrypt", key: Bytes, iv: Bytes, data: Bytes, additionalData: Bytes = EMPTY): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [op]);
  return new Uint8Array(await crypto.subtle[op]({ name: "AES-GCM", iv, additionalData }, k, data));
}

/**
 * SetupBaseS (RFC 9180 section 5.1.1) for one message: DHKEM over `kem`'s curve, HKDF-SHA256 and AES-128-GCM. The
 * ephemeral private key is a fresh one that never leaves Web Crypto; tests pass the one of a published example.
 */
export async function hpkeSender(kem: number, publicKey: Bytes, info: Bytes, ephemeral?: CryptoKeyPair) {
  const alg = KEMS[kem]!.alg;
  const pair = ephemeral ?? ((await crypto.subtle.generateKey(alg, false, ["deriveBits"])) as CryptoKeyPair);
  const recipient = await crypto.subtle.importKey("raw", publicKey, alg, true, []);
  const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: alg.name, public: recipient }, pair.privateKey, 256));
  const enc = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));

  const k = labeled(concat(utf8("KEM"), u16(kem)));
  const shared = await k.expand(await k.extract(EMPTY, "eae_prk", dh), "shared_secret", concat(enc, publicKey), 32);

  const h = labeled(concat(utf8("HPKE"), u16(kem), u16(HKDF_SHA256), u16(AES_128_GCM)));
  const context = concat([0], await h.extract(EMPTY, "psk_id_hash", EMPTY), await h.extract(EMPTY, "info_hash", info));
  const secret = await h.extract(shared, "secret", EMPTY);
  const key = await h.expand(secret, "key", context, 16);
  const nonce = await h.expand(secret, "base_nonce", context, 12);
  const exporter = await h.expand(secret, "exp", context, 32);
  return {
    enc,
    seal: (plaintext: Bytes, aad?: Bytes) => aesGcm("encrypt", key, nonce, plaintext, aad),
    exportSecret: (label: Bytes, length: number) => h.expand(exporter, "sec", label, length),
  };
}

// ------------------------------------------------------------------------------------------ binary HTTP messages (RFC 9292)

/** Requests are padded to a whole number of these, as the relay pads its answers: every message of the API fits in one. */
export const BLOCK = 1024;

/** A QUIC variable-length integer (RFC 9000 section 16), up to 2^30 - 1. */
const varint = (n: number): number[] => (n < 1 << 6 ? [n] : n < 1 << 14 ? u16(n | (1 << 14)) : [(n >>> 24) | 0x80, (n >>> 16) & 0xff, ...u16(n & 0xffff)]);
const prefixed = (b: Uint8Array): Bytes => concat(varint(b.length), b);

export interface InnerRequest {
  method: "GET" | "POST";
  authority: string;
  path: string;
  json?: string;
}

/** A request of known length, without trailers. */
export function encodeRequest(r: InnerRequest): Bytes {
  const field = r.json === undefined ? EMPTY : concat(prefixed(utf8("content-type")), prefixed(utf8("application/json")));
  const m = concat(varint(0), ...[r.method, "https", r.authority, r.path].map((s) => prefixed(utf8(s))), prefixed(field), prefixed(utf8(r.json ?? "")), varint(0));
  return concat(m, new Uint8Array((BLOCK - (m.length % BLOCK)) % BLOCK));
}

export interface InnerResponse {
  status: number;
  body: string;
}

/** A response of known length. The empty parts at its end may be missing, and zeros may follow it. */
export function decodeResponse(b: Bytes): InnerResponse {
  let at = 0;
  const int = (): number => {
    const size = 1 << ((b[at] ?? 0) >> 6);
    if (at >= b.length || at + size > b.length || size > 4) throw new Error("malformed answer from the relay");
    let v = b[at]! & 0x3f;
    for (let i = 1; i < size; i++) v = v * 256 + b[at + i]!;
    at += size;
    return v;
  };
  const section = (): Bytes => {
    if (at === b.length) return EMPTY;
    const end = int() + at;
    if (end > b.length) throw new Error("malformed answer from the relay");
    const v = b.slice(at, end);
    at = end;
    return v;
  };
  const framing = int();
  const status = int();
  section(); // header fields: the API answers JSON or nothing
  const body = section();
  section(); // trailers
  if (framing !== 1 || status < 200 || status > 599 || b.subarray(at).some((x) => x !== 0)) throw new Error("malformed answer from the relay");
  return { status, body: new TextDecoder("utf-8", { fatal: true }).decode(body) };
}

// ------------------------------------------------------------------------------------------ encapsulation (RFC 9458 section 4)

export const REQUEST_TYPE = "message/ohttp-req";
export const RESPONSE_TYPE = "message/ohttp-res";

/** Encapsulates a binary message to the relay's key; `open` undoes the relay's encapsulation of the answer to it. */
export async function encapsulate(key: RelayKey, message: Bytes, ephemeral?: CryptoKeyPair) {
  const header = concat([key.id], u16(key.kem), u16(HKDF_SHA256), u16(AES_128_GCM));
  const hpke = await hpkeSender(key.kem, key.publicKey, concat(utf8("message/bhttp request"), [0], header), ephemeral);
  return {
    sealed: concat(header, hpke.enc, await hpke.seal(message)),
    /** Throws unless this very request was opened and answered by the holder of the relay's private key. */
    open: async (answer: Bytes): Promise<Bytes> => {
      const nonce = answer.slice(0, RESPONSE_NONCE);
      const prk = await extract(concat(hpke.enc, nonce), await hpke.exportSecret(utf8("message/bhttp response"), RESPONSE_NONCE));
      return aesGcm("decrypt", await expand(prk, utf8("key"), 16), await expand(prk, utf8("nonce"), 12), answer.slice(RESPONSE_NONCE));
    },
  };
}
