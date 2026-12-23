/**
 * The first passkey or authenticator app of an account (risk 3): the password
 * alone does not add it. The server emails a code to the account's address
 * and gives this page a token that only works together with it.
 *
 * Someone who already has a passkey or an authenticator app confirms with it
 * instead (step-up): the server then asks for no code.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { isRecord, isText } from "./vault.ts";

/** Letters and digits in a code: "7K3M-Q9XA". */
export const EMAIL_CODE_LENGTH = 8;

/** A code on its way to the person's email. */
export interface EmailCodeSent {
  token: string;
  /** "a•••@example.mx". */
  sentTo: string;
  /** The code itself, only in a demo: no email leaves it. */
  demoCode: string | null;
}

/** What proves the person reads the account's email. */
export interface EmailProof {
  email_token: string;
  email_code: string;
}

/** POST /api/v1/auth/mfa/email-code: the code sent, "not-needed", or null when malformed. */
export function parseEmailCodeSent(value: unknown): EmailCodeSent | "not-needed" | null {
  if (!isRecord(value)) return null;
  if (value.required === false) return "not-needed";
  const { required, email_token, sent_to, demo_code } = value;
  if (required !== true || !isText(email_token, 4096) || !isText(sent_to, 320)) return null;
  if (!(demo_code === undefined || isText(demo_code, 32))) return null;
  return { token: email_token, sentTo: sent_to, demoCode: demo_code ?? null };
}

/** The code as typed, tidied: "7k3m q9xa" -> "7K3M-Q9XA" (O is 0; I and L are 1). */
export function formatEmailCode(typed: string): string {
  const code = typed
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, "")
    .slice(0, EMAIL_CODE_LENGTH);
  return code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

export function isEmailCode(typed: string): boolean {
  return formatEmailCode(typed).length === EMAIL_CODE_LENGTH + 1;
}

export function emailProof(sent: EmailCodeSent, typed: string): EmailProof {
  return { email_token: sent.token, email_code: formatEmailCode(typed) };
}
