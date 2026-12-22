// A relay's end of Oblivious HTTP (RFC 9458) on node:crypto, for tests: it opens what the wallet sealed (written on Web
// Crypto, frontend/src/lib/ohttp.ts) and seals an answer. The real one is bots/automator/internal/ohttp (Go).
import { createCipheriv, createDecipheriv, createECDH, createHmac, randomBytes } from "node:crypto";

const u16 = (n) => Buffer.from([n >> 8, n & 0xff]);
const hmac = (key, ...data) => createHmac("sha256", key).update(Buffer.concat(data)).digest();
const expand = (prk, info, length) => hmac(prk, info, Buffer.from([1])).subarray(0, length);
const labeled = (suite) => ({
  extract: (salt, label, ikm) => hmac(salt, Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm),
  expand: (prk, label, info, length) => expand(prk, Buffer.concat([u16(length), Buffer.from("HPKE-v1"), suite, Buffer.from(label), info]), length),
});
const none = Buffer.alloc(0);

/** The P-256 private key the Automator derives from its AUTOMATOR_OHTTP_KEY (DeriveKeyPair, RFC 9180 section 7.1.3). */
export function relayPrivateKey(seedHex) {
  const kem = labeled(Buffer.concat([Buffer.from("KEM"), u16(0x0010)]));
  const prk = kem.extract(none, "dkp_prk", Buffer.from(seedHex, "hex"));
  return kem.expand(prk, "candidate", Buffer.from([0]), 32); // the first candidate is a valid scalar but once in 2^32
}

/** Opens a sealed request with that key: { request, answer(message) }, or throws. */
export function openRequest(privateKey, sealed) {
  const [header, enc, ct] = [sealed.subarray(0, 7), sealed.subarray(7, 7 + 65), sealed.subarray(7 + 65)];
  if (header.subarray(1).toString("hex") !== "001000010001") throw new Error("not DHKEM(P-256), HKDF-SHA256, AES-128-GCM");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  const kem = labeled(Buffer.concat([Buffer.from("KEM"), header.subarray(1, 3)]));
  const shared = kem.expand(kem.extract(none, "eae_prk", ecdh.computeSecret(enc)), "shared_secret", Buffer.concat([enc, ecdh.getPublicKey()]), 32);
  const hpke = labeled(Buffer.concat([Buffer.from("HPKE"), header.subarray(1)]));
  const info = Buffer.concat([Buffer.from("message/bhttp request\0"), header]);
  const context = Buffer.concat([Buffer.from([0]), hpke.extract(none, "psk_id_hash", none), hpke.extract(none, "info_hash", info)]);
  const secret = hpke.extract(shared, "secret", none);
  const d = createDecipheriv("aes-128-gcm", hpke.expand(secret, "key", context, 16), hpke.expand(secret, "base_nonce", context, 12));
  d.setAuthTag(ct.subarray(-16));
  const message = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  const exporter = hpke.expand(secret, "exp", context, 32);
  return {
    message,
    request: decodeRequest(message),
    answer(response) {
      const nonce = randomBytes(16);
      const prk = hmac(Buffer.concat([enc, nonce]), hpke.expand(exporter, "sec", Buffer.from("message/bhttp response"), 16));
      const c = createCipheriv("aes-128-gcm", expand(prk, Buffer.from("key"), 16), expand(prk, Buffer.from("nonce"), 12));
      return Buffer.concat([nonce, c.update(response), c.final(), c.getAuthTag()]);
    },
  };
}

/** A binary HTTP request of known length (RFC 9292): what the relay is asked, and nothing it carries is skipped. */
function decodeRequest(b) {
  let at = 0;
  const int = () => {
    const size = 1 << (b[at] >> 6);
    let v = b[at] & 0x3f;
    for (let i = 1; i < size; i++) v = v * 256 + b[at + i];
    at += size;
    return v;
  };
  const bytes = () => {
    const n = int();
    at += n;
    return b.subarray(at - n, at).toString();
  };
  if (int() !== 0) throw new Error("not a request of known length");
  const [method, scheme, authority, path] = [bytes(), bytes(), bytes(), bytes()];
  const fields = {};
  for (const end = int() + at; at < end; ) fields[bytes()] = bytes();
  const body = bytes();
  const trailers = bytes();
  return { method, scheme, authority, path, fields, body, trailers, padding: b.subarray(at) };
}
