/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_PASSKEYS,
  assertionToJSON,
  fromBase64url,
  isPasskeyCancelled,
  parseCeremony,
  parseCreationOptions,
  parsePasskeyList,
  parseRequestOptions,
  passkeyErrorMessage,
  passkeyKind,
  passkeyNameProblem,
  registrationToJSON,
  suggestPasskeyName,
  toBase64url,
} from "./webauthn.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const CHALLENGE = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"; // 32 bytes of 7
const USER = "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk"; // 32 bytes of 9
const CEREMONY = "6f1c2b9e-8a5d-4c3b-9e7f-0a1b2c3d4e5f";

test("base64url both ways, without padding, never standard base64", () => {
  assert.equal(toBase64url(bytes(0xfb, 0xff)), "-_8");
  assert.equal(toBase64url(bytes(1, 2, 3)), "AQID");
  assert.equal(toBase64url(bytes().buffer), "");
  assert.deepEqual(fromBase64url("-_8"), bytes(0xfb, 0xff));
  assert.deepEqual(fromBase64url("-_8="), bytes(0xfb, 0xff), "padding tolerated");
  assert.equal(fromBase64url("+/8"), null);
  assert.equal(fromBase64url("A"), null, "a length no encoder writes");
  assert.equal(fromBase64url("ab cd"), null);
  // A view into a larger buffer: only its own bytes.
  const big = bytes(9, 1, 2, 3, 9);
  assert.equal(toBase64url(big.subarray(1, 4)), "AQID");
  assert.equal(fromBase64url(CHALLENGE)?.length, 32);
});

function creation(extra: Record<string, unknown> = {}) {
  return {
    challenge: CHALLENGE,
    rp: { id: "localhost", name: "Synthetic Capital" },
    user: { id: USER, name: "ana@example.mx", displayName: "Ana Prueba" },
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -8 },
      { type: "public-key", alg: -257 },
    ],
    timeout: 240000,
    excludeCredentials: [{ type: "public-key", id: "AQIDBAUGBwgJCgsMDQ4PEA", transports: ["internal", "hybrid"] }],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: "none",
    ...extra,
  };
}

test("creation options become buffers for navigator.credentials.create", () => {
  const options = parseCreationOptions(creation());
  assert.ok(options);
  assert.equal((options.challenge as Uint8Array).length, 32);
  assert.equal((options.user.id as Uint8Array)[0], 9);
  assert.equal(options.rp.id, "localhost");
  assert.deepEqual(
    options.pubKeyCredParams.map((p) => p.alg),
    [-7, -8, -257],
  );
  assert.equal(options.excludeCredentials?.[0]?.transports?.join(), "internal,hybrid");
  assert.equal(options.authenticatorSelection?.userVerification, "required");
  assert.equal(options.attestation, "none");
});

test("creation options that weaken the passkey or are malformed are refused", () => {
  for (const extra of [
    { challenge: "AQID" }, // too short
    { challenge: "+/+/" },
    { attestation: "direct" },
    { authenticatorSelection: { residentKey: "preferred", requireResidentKey: false, userVerification: "required" } },
    { authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" } },
    { pubKeyCredParams: [{ type: "public-key", alg: -35 }] },
    { pubKeyCredParams: [] },
    { timeout: 5 },
    { rp: { id: "", name: "Synthetic Capital" } },
    { user: { id: USER, name: "ana@example.mx" } },
    { excludeCredentials: [{ type: "public-key", id: "AQID", transports: ["carrier-pigeon"] }] },
    { excludeCredentials: [{ type: "password", id: "AQID" }] },
  ]) {
    assert.equal(parseCreationOptions(creation(extra)), null, JSON.stringify(extra));
  }
  assert.equal(parseCreationOptions(null), null);
});

test("staff are asked to show the maker of their authenticator; clients never are", () => {
  const direct = { ...creation(), attestation: "direct" };
  assert.equal(parseCreationOptions(direct, "direct")?.attestation, "direct");
  assert.equal(parseCreationOptions(direct), null);
  assert.equal(parseCreationOptions(creation(), "direct"), null);
});

test("request options: discoverable for sign-in, the client's passkeys for a step-up", () => {
  const signIn = parseRequestOptions({
    challenge: CHALLENGE,
    timeout: 240000,
    rpId: "localhost",
    allowCredentials: [],
    userVerification: "required",
  });
  assert.ok(signIn);
  assert.deepEqual(signIn.allowCredentials, []);
  const stepUp = parseRequestOptions({
    challenge: CHALLENGE,
    timeout: 240000,
    rpId: "localhost",
    allowCredentials: [{ type: "public-key", id: "AQIDBAUGBwgJCgsMDQ4PEA" }],
    userVerification: "required",
  });
  assert.equal(stepUp?.allowCredentials?.length, 1);
  assert.equal(
    parseRequestOptions({ challenge: CHALLENGE, timeout: 240000, rpId: "localhost", userVerification: "preferred" }),
    null,
    "the person must be verified (biometrics or PIN)",
  );
});

test("a ceremony: an id, options and when it ends", () => {
  const body = {
    ceremony_id: CEREMONY,
    options: {
      challenge: CHALLENGE,
      timeout: 240000,
      rpId: "localhost",
      allowCredentials: [],
      userVerification: "required",
    },
    expires_at: "2026-11-30T18:05:00.123456Z",
  };
  const ceremony = parseCeremony(body, parseRequestOptions);
  assert.equal(ceremony?.ceremonyId, CEREMONY);
  assert.equal(parseCeremony({ ...body, ceremony_id: "1" }, parseRequestOptions), null);
  assert.equal(parseCeremony({ ...body, expires_at: "soon" }, parseRequestOptions), null);
  assert.equal(parseCeremony({ ...body, options: {} }, parseRequestOptions), null);
});

test("what the authenticator returns, as the server reads it", () => {
  const rawId = bytes(1, 2, 3).buffer;
  const registration = registrationToJSON({
    id: "AQID",
    rawId,
    type: "public-key",
    authenticatorAttachment: "platform",
    response: {
      clientDataJSON: bytes(123, 125).buffer,
      attestationObject: bytes(0xa0).buffer,
      getTransports: () => ["internal", "carrier-pigeon", "hybrid"],
    },
  });
  assert.deepEqual(registration, {
    id: "AQID",
    rawId: "AQID",
    type: "public-key",
    authenticatorAttachment: "platform",
    response: { clientDataJSON: "e30", attestationObject: "oA", transports: ["internal", "hybrid"] },
    clientExtensionResults: {},
  });
  const assertion = assertionToJSON({
    id: "AQID",
    rawId,
    type: "public-key",
    response: {
      clientDataJSON: bytes(123, 125).buffer,
      authenticatorData: bytes(0).buffer,
      signature: bytes(48, 0).buffer,
      userHandle: bytes(9, 9).buffer,
    },
  });
  assert.deepEqual(assertion.response, {
    clientDataJSON: "e30",
    authenticatorData: "AA",
    signature: "MAA",
    userHandle: "CQk",
  });
  assert.equal(assertion.authenticatorAttachment, null);
  assert.throws(() => assertionToJSON({ id: "AQID", rawId, type: "public-key", response: { clientDataJSON: rawId } }));
});

test("the browser's errors in words; cancelling is not a failure", () => {
  const error = (name: string) => Object.assign(new Error("x"), { name });
  assert.equal(isPasskeyCancelled(error("NotAllowedError")), true);
  assert.equal(isPasskeyCancelled(error("AbortError")), true);
  assert.equal(isPasskeyCancelled(error("InvalidStateError")), false);
  assert.match(passkeyErrorMessage(error("NotAllowedError")) ?? "", /cancelled or timed out/);
  assert.match(passkeyErrorMessage(error("InvalidStateError")) ?? "", /already has a passkey/);
  assert.match(passkeyErrorMessage(error("SecurityError")) ?? "", /usual address/);
  assert.equal(passkeyErrorMessage(new Error("network")), null, "an API error is described by the caller");
  assert.equal(passkeyErrorMessage(null), null);
});

function passkey(extra: Record<string, unknown> = {}) {
  return {
    passkey_id: "0f8e7d6c-5b4a-4939-8271-605f4e3d2c1b",
    name: "MacBook",
    created_at: "2026-11-30T15:00:00Z",
    last_used_at: null,
    uses: 0,
    transports: ["internal", "hybrid"],
    synced: true,
    registered_from: "Chrome on macOS",
    ...extra,
  };
}

test("the client's passkeys, validated whole", () => {
  const list = parsePasskeyList({
    passkeys: [passkey(), passkey({ last_used_at: "2026-11-30T16:00:00Z", uses: 3 })],
    max: 10,
  });
  assert.equal(list?.passkeys.length, 2);
  assert.deepEqual(list?.passkeys[1], {
    id: "0f8e7d6c-5b4a-4939-8271-605f4e3d2c1b",
    name: "MacBook",
    createdAt: "2026-11-30T15:00:00Z",
    lastUsedAt: "2026-11-30T16:00:00Z",
    uses: 3,
    transports: ["internal", "hybrid"],
    synced: true,
    registeredFrom: "Chrome on macOS",
  });
  for (const bad of [
    passkey({ passkey_id: "1" }),
    passkey({ name: "" }),
    passkey({ name: "x".repeat(61) }),
    passkey({ uses: -1 }),
    passkey({ transports: ["telepathy"] }),
    passkey({ synced: "yes" }),
    passkey({ last_used_at: "yesterday" }),
  ]) {
    assert.equal(parsePasskeyList({ passkeys: [bad], max: 10 }), null, JSON.stringify(bad));
  }
  assert.equal(
    parsePasskeyList({ passkeys: Array.from({ length: MAX_PASSKEYS + 1 }, () => passkey()), max: 10 }),
    null,
  );
  assert.equal(parsePasskeyList({ passkeys: [], max: 0 }), null);
  // Staff: the models they may add.
  assert.deepEqual(parsePasskeyList({ passkeys: [], max: 10, approved_models: ["Key"] })?.approvedModels, ["Key"]);
  assert.equal(parsePasskeyList({ passkeys: [], max: 10 })?.approvedModels, undefined);
  assert.equal(parsePasskeyList({ passkeys: [], max: 10, approved_models: [1] }), null);
});

test("names, suggestions and kinds", () => {
  assert.equal(passkeyNameProblem("  MacBook  "), null);
  assert.match(passkeyNameProblem("   ") ?? "", /Give this passkey a name/);
  assert.match(passkeyNameProblem("x".repeat(61)) ?? "", /at most 60/);
  assert.match(passkeyNameProblem("Mac\nBook") ?? "", /letters, numbers/);
  assert.equal(
    suggestPasskeyName("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15"),
    "iPhone",
  );
  assert.equal(suggestPasskeyName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126"), "Mac");
  assert.equal(suggestPasskeyName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126"), "Windows PC");
  assert.equal(suggestPasskeyName("Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126"), "Android phone");
  assert.equal(suggestPasskeyName("curl/8.4"), "This device");
  assert.equal(passkeyKind({ synced: true, transports: ["internal"] }), "Synced passkey");
  assert.equal(passkeyKind({ synced: false, transports: ["usb", "nfc"] }), "Security key");
  assert.equal(passkeyKind({ synced: false, transports: ["internal"] }), "This device only");
});
