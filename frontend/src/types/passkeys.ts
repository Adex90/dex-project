/**
 * Passkeys and recovery codes (roadmap item 19, migration 0027), as the
 * screens use them. `lib/webauthn.ts` and `lib/recovery-codes.ts` build these
 * from the API's answers after validating them.
 */

/** A WebAuthn ceremony the server opened: its id, the browser's options, and when it ends. */
export interface Ceremony<Options> {
  ceremonyId: string;
  options: Options;
  expiresAt: string;
}

/** One active passkey (GET /api/v1/auth/passkeys). */
export interface Passkey {
  id: string;
  /** "MacBook", "YubiKey": the name the client gave it. */
  name: string;
  createdAt: string;
  /** Never used yet: null. */
  lastUsedAt: string | null;
  uses: number;
  /** "internal", "hybrid", "usb"...: how the browser reaches it. */
  transports: string[];
  /** Synced by its provider (iCloud Keychain, Google Password Manager): it survives losing the device. */
  synced: boolean;
  /** "Chrome on macOS": where it was added from. */
  registeredFrom: string;
}

export interface PasskeyList {
  /** Newest first. */
  passkeys: Passkey[];
  /** At most this many active at once (10). */
  max: number;
  /** Staff only: the authenticators they may add (migration 0040). Empty: none yet. */
  approvedModels?: string[];
}

/** GET /api/v1/auth/recovery-codes. */
export interface RecoveryStatus {
  /** Codes in a set (8). */
  total: number;
  /** Unused codes of the current set (0 without one). */
  remaining: number;
  /** When the current set was generated; null when there is none. */
  generatedAt: string | null;
}

/** POST /api/v1/auth/recovery-codes/generate: shown once, never again. */
export interface RecoveryCodes {
  /** "7K3M-Q9XA-2B8C-PD4F". */
  codes: string[];
  total: number;
  remaining: number;
  generatedAt: string;
}

/** `AuthenticationResponseJSON`: what the server verifies for a sign-in or a step-up. */
export interface AssertionJSON {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment: string | null;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string | null;
  };
  clientExtensionResults: Record<string, never>;
}

/** `RegistrationResponseJSON`: what the server verifies to add a passkey. */
export interface RegistrationJSON {
  id: string;
  rawId: string;
  type: "public-key";
  authenticatorAttachment: string | null;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports: string[];
  };
  clientExtensionResults: Record<string, never>;
}
