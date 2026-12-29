/**
 * Passkeys in the browser (roadmap item 19, migration 0027): the bridge
 * between the server's WebAuthn options (JSON, base64url) and
 * `navigator.credentials`, which wants and returns binary buffers.
 *
 * - The server sends `PublicKeyCredentialCreationOptionsJSON` (to add a
 *   passkey) or `PublicKeyCredentialRequestOptionsJSON` (to sign in or
 *   confirm a step-up), inside a ceremony with an id that expires in 5
 *   minutes. Each ceremony works once.
 * - What the authenticator returns goes back as `RegistrationResponseJSON` or
 *   `AuthenticationResponseJSON` (the same shape `PublicKeyCredential.toJSON()`
 *   gives, built here by hand so older browsers work too). The server checks
 *   the challenge, the origin, the signature and the signature counter.
 * - The face, fingerprint or PIN never leaves the device: the browser only
 *   hands back a signature.
 *
 * Network data is validated before use: a malformed answer is rejected whole.
 * Pure functions (apart from `isPasskeySupported`, which reads `window`), with
 * relative `.ts` imports so `node --test` runs them.
 */

import { isRecord, isText } from "./vault.ts";
import type { AssertionJSON, Ceremony, Passkey, PasskeyList, RegistrationJSON } from "../types/passkeys.ts";

/** At most this many active passkeys per client (the server's `kyc.maximo_passkeys()`). */
export const MAX_PASSKEYS = 10;
/** The name a client gives a passkey: 1 to 60 characters. */
export const PASSKEY_NAME_MAX = 60;
/** The transports the WebAuthn specification names (others are ignored). */
const TRANSPORTS = new Set(["usb", "nfc", "ble", "internal", "hybrid", "smart-card"]);
/** The algorithms the server accepts: ES256, EdDSA, RS256. */
const ALGORITHMS = new Set([-7, -8, -257]);
const MAX_ID = 1023;

// ---------------------------------------------------------------------------
// base64url
// ---------------------------------------------------------------------------

/** base64url without padding, as WebAuthn's JSON forms use it. */
export function toBase64url(bytes: ArrayBuffer | ArrayBufferView): string {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url string (padding tolerated); null when it is not base64url. */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text) || text.replace(/=+$/, "").length % 4 === 1) return null;
  const base64 = text.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesOf(value: unknown, min: number, max: number): Uint8Array<ArrayBuffer> | null {
  if (!isText(value, Math.ceil((max * 4) / 3) + 2)) return null;
  const bytes = fromBase64url(value);
  return bytes && bytes.length >= min && bytes.length <= max ? bytes : null;
}

// ---------------------------------------------------------------------------
// The server's options
// ---------------------------------------------------------------------------

function parseDescriptors(value: unknown): PublicKeyCredentialDescriptor[] | null {
  if (!Array.isArray(value) || value.length > MAX_PASSKEYS * 2) return null;
  const descriptors: PublicKeyCredentialDescriptor[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || raw.type !== "public-key") return null;
    const id = bytesOf(raw.id, 1, MAX_ID);
    if (!id) return null;
    const transports =
      raw.transports === undefined
        ? undefined
        : Array.isArray(raw.transports) && raw.transports.every((t) => typeof t === "string" && TRANSPORTS.has(t))
          ? (raw.transports as AuthenticatorTransport[])
          : null;
    if (transports === null) return null;
    descriptors.push(transports ? { type: "public-key", id, transports } : { type: "public-key", id });
  }
  return descriptors;
}

function isTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 10_000 && value <= 600_000;
}

/** `PublicKeyCredentialCreationOptionsJSON` → what `navigator.credentials.create` takes; null when malformed. */
export function parseCreationOptions(
  value: unknown,
  expected: "none" | "direct" = "none",
): PublicKeyCredentialCreationOptions | null {
  if (!isRecord(value)) return null;
  const { challenge, rp, user, pubKeyCredParams, timeout, excludeCredentials, authenticatorSelection, attestation } =
    value;
  const challengeBytes = bytesOf(challenge, 16, 64);
  if (!challengeBytes || !isRecord(rp) || !isRecord(user) || !isRecord(authenticatorSelection)) return null;
  if (!isText(rp.id, 253) || !isText(rp.name, 64)) return null;
  const userId = bytesOf(user.id, 1, 64);
  if (!userId || !isText(user.name, 254) || !isText(user.displayName, 254)) return null;
  if (
    !Array.isArray(pubKeyCredParams) ||
    pubKeyCredParams.length === 0 ||
    !pubKeyCredParams.every((p) => isRecord(p) && p.type === "public-key" && ALGORITHMS.has(p.alg as number))
  ) {
    return null;
  }
  const exclude = parseDescriptors(excludeCredentials ?? []);
  if (!exclude || !isTimeout(timeout)) return null;
  const { residentKey, requireResidentKey, userVerification } = authenticatorSelection;
  if (residentKey !== "required" || requireResidentKey !== true || userVerification !== "required") return null;
  if (attestation !== expected) return null;
  return {
    challenge: challengeBytes,
    rp: { id: rp.id, name: rp.name },
    user: { id: userId, name: user.name, displayName: user.displayName },
    pubKeyCredParams: pubKeyCredParams.map((p) => ({ type: "public-key" as const, alg: (p as { alg: number }).alg })),
    timeout,
    excludeCredentials: exclude,
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    attestation: expected,
  };
}

/** `PublicKeyCredentialRequestOptionsJSON` → what `navigator.credentials.get` takes; null when malformed. */
export function parseRequestOptions(value: unknown): PublicKeyCredentialRequestOptions | null {
  if (!isRecord(value)) return null;
  const { challenge, timeout, rpId, allowCredentials, userVerification } = value;
  const challengeBytes = bytesOf(challenge, 16, 64);
  const allow = parseDescriptors(allowCredentials ?? []);
  if (!challengeBytes || !allow || !isTimeout(timeout) || !isText(rpId, 253) || userVerification !== "required") {
    return null;
  }
  return { challenge: challengeBytes, timeout, rpId, allowCredentials: allow, userVerification: "required" };
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isInstant(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

/** A ceremony from the server: `{ ceremony_id, options, expires_at }`; null when malformed. */
export function parseCeremony<Options>(
  value: unknown,
  parseOptions: (options: unknown) => Options | null,
): Ceremony<Options> | null {
  if (!isRecord(value) || !isUuid(value.ceremony_id) || !isInstant(value.expires_at)) return null;
  const options = parseOptions(value.options);
  return options ? { ceremonyId: value.ceremony_id, options, expiresAt: value.expires_at } : null;
}

// ---------------------------------------------------------------------------
// What the authenticator returns
// ---------------------------------------------------------------------------

/** The parts of a `PublicKeyCredential` this file reads (so tests can pass plain objects). */
export interface CredentialLike {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  response: {
    clientDataJSON: ArrayBuffer;
    attestationObject?: ArrayBuffer;
    getTransports?: () => string[];
    authenticatorData?: ArrayBuffer;
    signature?: ArrayBuffer;
    userHandle?: ArrayBuffer | null;
  };
}

/** A new passkey, as the server reads it (`RegistrationResponseJSON`). */
export function registrationToJSON(credential: CredentialLike): RegistrationJSON {
  const { response } = credential;
  if (!response.attestationObject) throw new Error("The device did not return a new passkey.");
  let transports: string[] = [];
  try {
    transports = (response.getTransports?.() ?? []).filter((t) => TRANSPORTS.has(t));
  } catch {
    transports = [];
  }
  return {
    id: toBase64url(credential.rawId),
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
      transports,
    },
    clientExtensionResults: {},
  };
}

/** A signature with a passkey, as the server reads it (`AuthenticationResponseJSON`). */
export function assertionToJSON(credential: CredentialLike): AssertionJSON {
  const { response } = credential;
  if (!response.authenticatorData || !response.signature) throw new Error("The device did not sign in.");
  return {
    id: toBase64url(credential.rawId),
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      userHandle: response.userHandle ? toBase64url(response.userHandle) : null,
    },
    clientExtensionResults: {},
  };
}

// ---------------------------------------------------------------------------
// The browser's own errors, in words
// ---------------------------------------------------------------------------

/** The person closed the prompt, it timed out, or it wants another tap: nothing to report as a failure. */
export function isPasskeyCancelled(error: unknown): boolean {
  const name = isRecord(error) || error instanceof Error ? (error as { name?: unknown }).name : undefined;
  return name === "NotAllowedError" || name === "AbortError" || name === "PasskeyTapNeeded";
}

/**
 * What a failed `navigator.credentials` call means for the person, or null
 * when the error is not the browser's (an API error: the caller describes it).
 */
export function passkeyErrorMessage(error: unknown): string | null {
  const name = isRecord(error) || error instanceof Error ? (error as { name?: unknown }).name : undefined;
  switch (name) {
    case "NotAllowedError":
    case "AbortError":
      return "The passkey request was cancelled or timed out. Nothing changed.";
    case "InvalidStateError":
      return "This device already has a passkey for your account.";
    case "PasskeyTapNeeded":
    case "PasskeyPromptOpen":
      return (error as Error).message;
    case "OperationError":
      return "Your device is already asking for a passkey. Finish or cancel that request first.";
    case "SecurityError":
      return "Passkeys are not available at this address. Open Synthetic Capital from its usual address and try again.";
    case "NotSupportedError":
      return "This device cannot create a passkey with the protections we require (a fingerprint, face or PIN).";
    default:
      return null;
  }
}

/** This browser can use passkeys at all (it may still lack an authenticator). */
export function isPasskeySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.get === "function"
  );
}

// ---------------------------------------------------------------------------
// The client's passkeys
// ---------------------------------------------------------------------------

function parsePasskey(value: unknown): Passkey | null {
  if (!isRecord(value)) return null;
  const { passkey_id, name, created_at, last_used_at, uses, transports, synced, registered_from } = value;
  if (
    !isUuid(passkey_id) ||
    !isText(name, PASSKEY_NAME_MAX) ||
    !isInstant(created_at) ||
    !(last_used_at === null || isInstant(last_used_at)) ||
    typeof uses !== "number" ||
    !Number.isSafeInteger(uses) ||
    uses < 0 ||
    !Array.isArray(transports) ||
    transports.length > 6 ||
    !transports.every((t) => typeof t === "string" && TRANSPORTS.has(t)) ||
    typeof synced !== "boolean" ||
    !isText(registered_from, 80)
  ) {
    return null;
  }
  return {
    id: passkey_id,
    name,
    createdAt: created_at,
    lastUsedAt: last_used_at,
    uses,
    transports: transports as string[],
    synced,
    registeredFrom: registered_from,
  };
}

/** GET /api/v1/auth/passkeys (and the passkey POST .../register/finish returns); null when malformed. */
export function parsePasskeyList(value: unknown): PasskeyList | null {
  if (!isRecord(value) || !Array.isArray(value.passkeys) || value.passkeys.length > MAX_PASSKEYS) return null;
  if (typeof value.max !== "number" || !Number.isSafeInteger(value.max) || value.max < 1 || value.max > 100) {
    return null;
  }
  const passkeys: Passkey[] = [];
  for (const raw of value.passkeys) {
    const passkey = parsePasskey(raw);
    if (!passkey) return null;
    passkeys.push(passkey);
  }
  const models = value.approved_models;
  if (models === undefined) return { passkeys, max: value.max };
  if (!Array.isArray(models) || !models.every((m): m is string => isText(m, 80))) return null;
  return { passkeys, max: value.max, approvedModels: models };
}

/** One passkey (the answer to adding one); null when malformed. */
export function parseNewPasskey(value: unknown): Passkey | null {
  return parsePasskey(value);
}

/** The name as it will be saved, or why it cannot be. */
export function passkeyNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return "Give this passkey a name, like the device it lives on.";
  if ([...trimmed].length > PASSKEY_NAME_MAX) return `Use at most ${PASSKEY_NAME_MAX} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "Use letters, numbers and spaces.";
  return null;
}

/** A first name for a passkey added from this browser: "iPhone", "Mac", "Windows PC". */
export function suggestPasskeyName(userAgent: string): string {
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent)) return "iPad";
  if (/Android/.test(userAgent)) return "Android phone";
  if (/CrOS/.test(userAgent)) return "Chromebook";
  if (/Windows/.test(userAgent)) return "Windows PC";
  if (/Macintosh|Mac OS X/.test(userAgent)) return "Mac";
  if (/Linux/.test(userAgent)) return "Linux computer";
  return "This device";
}

/** "Synced across your devices" or "This device only", from the backup flag. */
export function passkeyKind(passkey: Pick<Passkey, "synced" | "transports">): string {
  if (passkey.synced) return "Synced passkey";
  if (passkey.transports.some((t) => t === "usb" || t === "nfc" || t === "ble")) return "Security key";
  return "This device only";
}
