/**
 * Recovery codes (roadmap item 19, migration 0027): eight single-use codes
 * for when the client cannot reach their passkey or authenticator app.
 *
 * - The server shows a new set once (POST /auth/recovery-codes/generate) and
 *   keeps only a hash of each code; a new set replaces the last one.
 * - A code is 16 characters of Crockford's base32 (no I, L, O or U), shown in
 *   four groups: `7K3M-Q9XA-2B8C-PD4F`. Typed in lower case, with spaces, or
 *   with an I, L or O instead of 1 or 0, it still counts (the server reads it
 *   the same way).
 * - One works instead of the authenticator code at sign-in, and instead of the
 *   passkey or authenticator code when a withdrawal asks to confirm it's you.
 *   Each works once; a wrong one counts toward the sign-in lockout.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { isRecord, isText } from "./vault.ts";
import type { RecoveryCodes, RecoveryStatus } from "../types/passkeys.ts";
import { t } from "./i18n/index.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Characters of a code, without its hyphens. */
export const RECOVERY_CODE_LENGTH = 16;
const SHOWN = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/;

/** The 16 canonical characters of what the person typed, or null while it is not a code. */
export function canonicalRecoveryCode(input: string): string | null {
  if (input.length > 64) return null;
  let code = "";
  for (const raw of input.toUpperCase()) {
    if (/\s|-/.test(raw)) continue;
    const c = raw === "I" || raw === "L" ? "1" : raw === "O" ? "0" : raw;
    if (!ALPHABET.includes(c)) return null;
    code += c;
  }
  return code.length === RECOVERY_CODE_LENGTH ? code : null;
}

export function isRecoveryCode(input: string): boolean {
  return canonicalRecoveryCode(input) !== null;
}

/**
 * The field as the person types: upper case, grouped in fours with hyphens,
 * at most 16 characters (anything that cannot be part of a code is dropped).
 */
export function formatRecoveryInput(input: string): string {
  const kept = [...input.toUpperCase()].filter((c) => /[0-9A-Z]/.test(c)).slice(0, RECOVERY_CODE_LENGTH);
  return (kept.join("").match(/.{1,4}/g) ?? []).join("-");
}

/** GET /api/v1/auth/recovery-codes; null when malformed. */
export function parseRecoveryStatus(value: unknown): RecoveryStatus | null {
  if (!isRecord(value)) return null;
  const { total, remaining, generated_at } = value;
  if (!isCount(total, 1, 100) || !isCount(remaining, 0, total)) return null;
  if (!(generated_at === null || isInstant(generated_at))) return null;
  // Without a set there is nothing left of one.
  if (generated_at === null && remaining !== 0) return null;
  return { total, remaining, generatedAt: generated_at };
}

/** POST /api/v1/auth/recovery-codes/generate; null when malformed. */
export function parseRecoveryCodes(value: unknown): RecoveryCodes | null {
  if (!isRecord(value)) return null;
  const { codes, total, remaining, generated_at } = value;
  if (!isCount(total, 1, 100) || !isCount(remaining, 0, total) || !isInstant(generated_at)) return null;
  if (!Array.isArray(codes) || codes.length !== total || remaining !== total) return null;
  if (!codes.every((c) => typeof c === "string" && SHOWN.test(c))) return null;
  if (new Set(codes).size !== codes.length) return null;
  return { codes: codes as string[], total, remaining, generatedAt: generated_at };
}

function isCount(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isInstant(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

/** "6 of 8 left", "None yet". */
export function remainingLabel(status: RecoveryStatus): string {
  if (status.generatedAt === null) return t("security.none_yet");
  if (status.remaining === 0) return t("security.all_used");
  return t("security.of_left", { remaining: status.remaining, total: status.total });
}

/** Running low: time to generate a new set. */
export function isRunningLow(status: RecoveryStatus): boolean {
  return status.generatedAt !== null && status.remaining <= 2;
}

/** The text file a client saves: what the codes are for, then one per line. */
export function recoveryCodesFile(codes: readonly string[], generatedAt: string, account: string | null): string {
  const lines = [
    t("security.synthetic_capital_recovery_codes"),
    account ? t("security.account_line", { account }) : null,
    t("security.generated_line", { at: new Date(generatedAt).toISOString() }),
    "",
    t("security.each_code_works_once_use_one"),
    t("security.after_your_password_at_sign_in"),
    t("security.generating_new_codes_makes_these_stop"),
    "",
    ...codes.map((code, i) => `${String(i + 1).padStart(2, " ")}. ${code}`),
    "",
  ];
  return lines.filter((line) => line !== null).join("\n");
}

/** "synthetic-capital-recovery-codes-2026-11-30.txt". */
export function recoveryCodesFileName(generatedAt: string): string {
  return `synthetic-capital-recovery-codes-${new Date(generatedAt).toISOString().slice(0, 10)}.txt`;
}
