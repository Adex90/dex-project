/**
 * Step-up authentication (migrations 0022 and 0027): before money leaves the
 * account, the beneficiaries change or a passkey or recovery code is added,
 * the session confirms a credential again: the strongest one the client has.
 */

import type { AssertionJSON } from "./passkeys.ts";

/**
 * How this session confirms, strongest first: a passkey, the authenticator
 * code, a recovery code (the fallback for either), or the password (only
 * without a passkey or two-step verification).
 */
export type StepUpMethod = "passkey" | "totp" | "recovery" | "password";

/** GET /api/v1/auth/step-up. */
export interface StepUpStatus {
  /** The preferred one: the first of `methods`. */
  method: StepUpMethod;
  /** Every method the server accepts now, preferred first. */
  methods: StepUpMethod[];
  /** End of the verified window, if one is open. */
  validUntil: string | null;
  /** Seconds left in it, by the server's clock (0 without one). */
  remainingSeconds: number;
  /** How long a new window lasts (300). */
  windowSeconds: number;
}

/** POST /api/v1/auth/step-up: the window just opened. */
export interface StepUpWindow {
  method: StepUpMethod;
  validUntil: string;
  /** 300, or less when the session ends sooner. */
  seconds: number;
}

/** What the person typed, or what their passkey signed. */
export type StepUpCredential =
  | { method: "totp"; code: string }
  | { method: "password"; password: string }
  | { method: "recovery"; code: string }
  | { method: "passkey"; ceremonyId: string; credential: AssertionJSON };

/** The action waiting behind the check, as the modal names it. */
export interface StepUpRequest {
  /** "Withdraw $1,000.00", "Save your beneficiaries". */
  action: string;
  /** A second line: where the money goes, how many people. */
  detail?: string | null;
  /** The error the action shows if the person closes the check: "Nothing was sent." */
  cancelled: string;
}
