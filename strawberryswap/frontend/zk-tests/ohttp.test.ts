import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCK, decodeResponse, encapsulate, encodeRequest, hpkeSender, parseKeyConfig } from "../src/lib/ohttp";

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex.replace(/\s/g, ""), "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const b64u = (h: string) => Buffer.from(h, "hex").toString("base64url");

/** The ephemeral key pair of a published example. */
async function keyPair(alg: { name: string; namedCurve?: string }, jwk: JsonWebKey): Promise<CryptoKeyPair> {
  const { d: _, ...pub } = jwk;
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwk, alg, false, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("jwk", pub, alg, true, []),
  };
}

test("HPKE with P-256 gives RFC 9180's published values (appendix A.3.1)", async () => {
  const pkE = "04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4";
  const skE = "4995788ef4b9d6132b249ce59a77281493eb39af373d236a1fe415cb0c2d7beb";
  const pkR = bytes("04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0");
  const pair = await keyPair({ name: "ECDH", namedCurve: "P-256" }, { kty: "EC", crv: "P-256", d: b64u(skE), x: b64u(pkE.slice(2, 66)), y: b64u(pkE.slice(66)) });
  const s = await hpkeSender(0x0010, pkR, bytes("4f6465206f6e2061204772656369616e2055726e"), pair);
  assert.equal(hex(s.enc), pkE);
  assert.equal(
    hex(await s.seal(bytes("4265617574792069732074727574682c20747275746820626561757479"), bytes("436f756e742d30"))),
    "5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f9076ac232e3ab2523f39513434",
  );
  assert.equal(hex(await s.exportSecret(bytes(""), 32)), "5e9bc3d236e1911d95e65b576a8a86d478fb827e8bdfe77b741b289890490d4d");
  assert.equal(hex(await s.exportSecret(bytes("54657374436f6e74657874"), 32)), "d8f1ea7942adbba7412c6d431c62d01371ea476b823eb697e1f6e6cae1dab85a");
});

// The complete example of RFC 9458, appendix A.
const EXAMPLE_KEY = "01002031e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e79815500080001000100010003";
const EXAMPLE_REQUEST = "00034745540568747470730b6578616d706c652e636f6d012f"; // GET https://example.com/

test("a request and its answer are encapsulated as in RFC 9458's example", async () => {
  const pair = await keyPair({ name: "X25519" }, {
    kty: "OKP", crv: "X25519", d: b64u("bc51d5e930bda26589890ac7032f70ad12e4ecb37abb1b65b1256c9c48999c73"), x: b64u("4b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b472"),
  });
  const m = await encapsulate(parseKeyConfig(EXAMPLE_KEY), bytes(EXAMPLE_REQUEST), pair);
  assert.equal(
    hex(m.sealed),
    "010020000100014b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b4726374e469135906992e1268c594d2a10c695d858c40a026e7965e7d86b83dd440b2c0185204b4d63525",
  );
  const answer = "c789e7151fcba46158ca84b04464910d86f9013e404feea014e7be4a441f234f857fbd";
  assert.deepEqual(decodeResponse(await m.open(bytes(answer))), { status: 200, body: "" });
  await assert.rejects(m.open(bytes(answer.slice(0, -2) + "be")), "a damaged answer");
  const other = await encapsulate(parseKeyConfig(EXAMPLE_KEY), bytes(EXAMPLE_REQUEST));
  assert.notEqual(hex(other.sealed), hex(m.sealed), "every request has a key of its own");
  await assert.rejects(other.open(bytes(answer)), "the answer to another request");
});

test("only a whole key configuration for a known suite is a relay key", () => {
  assert.deepEqual(parseKeyConfig(EXAMPLE_KEY.toUpperCase()), { id: 1, kem: 0x0020, publicKey: bytes(EXAMPLE_KEY.slice(6, 70)) });
  const p256 = `2a0010${"04" + "ab".repeat(64)}000400010001`; // as `automator pubkey` prints it
  assert.deepEqual(parseKeyConfig(p256), { id: 0x2a, kem: 0x0010, publicKey: bytes(p256.slice(6, 136)) });
  for (const [why, bad] of Object.entries({
    empty: "", "not hex": p256.replace("ab", "zz"), "odd length": p256.slice(0, -1), cut: p256.slice(0, -8), "bytes after it": p256 + "00", "another KEM": p256.replace("2a0010", "2a0012"),
    "no known suite": p256.slice(0, -8) + "00010003", "wrong list length": p256.replace("000400010001", "000800010001"), "a bare public key": p256.slice(6, 136),
  })) {
    assert.throws(() => parseKeyConfig(bad), /not a relay public key/, why);
  }
});

test("requests are padded binary HTTP: whatever is asked, the same size", () => {
  const get = encodeRequest({ method: "GET", authority: "example.com", path: "/" });
  assert.equal(get.length, BLOCK);
  assert.equal(hex(get), EXAMPLE_REQUEST.padEnd(2 * BLOCK, "0"));
  const post = encodeRequest({ method: "POST", authority: "example.com", path: "/v1/intents", json: "x".repeat(700) });
  assert.equal(post.length, BLOCK);
  assert.equal(encodeRequest({ method: "POST", authority: "example.com", path: "/", json: "x".repeat(BLOCK) }).length, 2 * BLOCK);
});

test("an answer is a whole binary HTTP response or an error", () => {
  const json = "{}";
  const answer = `01 4194 00 02 ${hex(new TextEncoder().encode(json))} 00`; // 404, no header, {}
  assert.deepEqual(decodeResponse(bytes(answer)), { status: 404, body: json });
  assert.deepEqual(decodeResponse(bytes(answer + "0000")), { status: 404, body: json }, "padded");
  assert.deepEqual(decodeResponse(bytes("0140cc")), { status: 204, body: "" }, "its empty end left out");
  for (const [why, bad] of Object.entries({
    empty: "", "a request": EXAMPLE_REQUEST, "indeterminate length": "03" + answer.slice(2), "an informational status": "014066 00 00", "status over 599": "01 4258",
    "cut in the body": answer.slice(0, 13), "non-zero padding": answer + "0001", "a length past the end": "0140c800bfffffff", "not UTF-8": "0140c80001ff00",
  })) {
    assert.throws(() => decodeResponse(bytes(bad)), why);
  }
});
