/**
 * Bank accounts linked for withdrawals (migrations 0016 and 0034, roadmap
 * item 16): validating what the API answers, and the words the screens use.
 *
 * - An account is linked only in the client's own name. Linking sends 1 cent
 *   (MXN 0.01, from Synthetic Capital's own operating account: the client's balance
 *   does not move) to the CLABE by SPEI; the receiving bank reports who holds
 *   the account (the CEP, Banxico's electronic payment receipt), and the
 *   database links it only when that holder is the client's verified name.
 * - A verification is "sending" (the cent is about to leave), "verifying"
 *   (it left; the bank is confirming the holder), then "verified" (linked),
 *   "name_mismatch" (another holder: not linked) or "failed" (the cent did
 *   not arrive, or the bank did not confirm the holder in time).
 * - The screens never learn whose an account is when it is not the client's:
 *   only that it is not in their name. Only the CLABE's last four digits
 *   leave the API.
 * - Network data is validated before anything renders it: a malformed
 *   payload is rejected whole.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { institutionName } from "./banks.ts";
import { isOneOf, isRecord, isText } from "./vault.ts";
import type {
  ClabeVerification,
  ClabeVerificationStatus,
  LinkReceipt,
  LinkedAccount,
  LinkedAccountSource,
  LinkedAccounts,
  LinkingLimits,
  RetiredAccount,
} from "../types/wealth.ts";
import { t } from "./i18n/index.ts";

const SOURCES: readonly LinkedAccountSource[] = ["verified", "demo"];
const STATUSES: readonly ClabeVerificationStatus[] = ["sending", "verifying", "verified", "name_mismatch", "failed"];
/** A client links a handful of accounts at most; anything far beyond that is not a list. */
const MAX_ACCOUNTS = 20;
/** The API shows 20 verifications at most (the last 7 days). */
const MAX_VERIFICATIONS = 50;
const MAX_LIMIT = 100;
const DAY_MS = 86_400_000;

function isInstant(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function isBankCode(value: unknown): value is string {
  return typeof value === "string" && /^\d{3}$/.test(value);
}

function isLast4(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}$/.test(value);
}

function isBankName(value: unknown): value is string | null {
  return value === null || isText(value, 80);
}

// ---------------------------------------------------------------------------
// What the API answers
// ---------------------------------------------------------------------------

/** One linked account; null if malformed. */
export function parseLinkedAccount(value: unknown): LinkedAccount | null {
  if (!isRecord(value)) return null;
  const { id, bank_code, bank_name, clabe_last4, holder_name, linked_at, source } = value;
  if (
    !isText(id, 64) ||
    !isBankCode(bank_code) ||
    !isBankName(bank_name) ||
    !isLast4(clabe_last4) ||
    !isText(holder_name, 120) ||
    !isInstant(linked_at) ||
    !isOneOf(SOURCES, source)
  ) {
    return null;
  }
  return { id, bank_code, bank_name, clabe_last4, holder_name, linked_at, source };
}

/** One verification; null if malformed. */
export function parseVerification(value: unknown): ClabeVerification | null {
  if (!isRecord(value)) return null;
  const { id, bank_code, bank_name, clabe_last4, status, requested_at, completed_at, linked_account_id } = value;
  if (
    !isText(id, 64) ||
    !isBankCode(bank_code) ||
    !isBankName(bank_name) ||
    !isLast4(clabe_last4) ||
    !isOneOf(STATUSES, status) ||
    !isInstant(requested_at) ||
    !(completed_at === null || isInstant(completed_at)) ||
    !(linked_account_id === null || isText(linked_account_id, 64))
  ) {
    return null;
  }
  const done = status !== "sending" && status !== "verifying";
  // Finished exactly when it has a finish time; an account only from a verified one.
  if (done !== (completed_at !== null) || (linked_account_id !== null && status !== "verified")) return null;
  return { id, bank_code, bank_name, clabe_last4, status, requested_at, completed_at, linked_account_id };
}

function parseLimits(value: unknown): LinkingLimits | null {
  if (!isRecord(value)) return null;
  const { max_accounts, attempts_per_day, attempts_left } = value;
  if (
    !isCount(max_accounts, MAX_LIMIT) ||
    max_accounts === 0 ||
    !isCount(attempts_per_day, MAX_LIMIT) ||
    attempts_per_day === 0 ||
    !isCount(attempts_left, attempts_per_day)
  ) {
    return null;
  }
  return { max_accounts, attempts_per_day, attempts_left };
}

function parseList<T>(value: unknown, max: number, parse: (raw: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const items: T[] = [];
  for (const raw of value) {
    const item = parse(raw);
    if (!item) return null;
    items.push(item);
  }
  return items;
}

/** `GET /api/v1/wealth/linked-accounts`; null if anything in it is malformed. */
export function parseLinkedAccounts(value: unknown): LinkedAccounts | null {
  if (!isRecord(value) || typeof value.linking_available !== "boolean") return null;
  const accounts = parseList(value.accounts, MAX_ACCOUNTS, parseLinkedAccount);
  const verifications = parseList(value.verifications, MAX_VERIFICATIONS, parseVerification);
  const limits = parseLimits(value.limits);
  if (!accounts || !verifications || !limits) return null;
  return { accounts, verifications, limits, linking_available: value.linking_available };
}

/** `POST /api/v1/wealth/linked-accounts/link`; null if malformed. */
export function parseLinkReceipt(value: unknown): LinkReceipt | null {
  if (!isRecord(value)) return null;
  const verification = parseVerification(value.verification);
  return verification ? { verification } : null;
}

/** `POST /api/v1/wealth/linked-accounts/{id}/retire`; null if malformed. */
export function parseRetiredAccount(value: unknown): RetiredAccount | null {
  if (!isRecord(value) || !isInstant(value.retired_at)) return null;
  const account = parseLinkedAccount(value.account);
  return account ? { account, retired_at: value.retired_at } : null;
}

// ---------------------------------------------------------------------------
// Words for the screens
// ---------------------------------------------------------------------------

type BankFields = Pick<LinkedAccount, "bank_code" | "bank_name">;

/** The bank's name: the API's, else the catalog's (lib/banks.ts), else its code: "Bank 999". */
export function bankName(account: BankFields): string {
  return account.bank_name ?? institutionName(account.bank_code) ?? t("account.link.bank_n", { code: account.bank_code });
}

/** The CLABE as the screens show it: "•••• 1234". */
export function maskedClabe(account: Pick<LinkedAccount, "clabe_last4">): string {
  return `•••• ${account.clabe_last4}`;
}

/**
 * The 18 digits grouped as a CLABE reads (bank, branch, account, check digit),
 * with what the API does not send left as dots: "012 ••• •••••••• 1234" (its
 * last four are the account's end and the check digit).
 */
export function groupedClabe(account: Pick<LinkedAccount, "bank_code" | "clabe_last4">): string {
  return `${account.bank_code} ••• •••••••• ${account.clabe_last4}`;
}

/** "BBVA México •••• 1234". */
export function accountLabel(account: BankFields & Pick<LinkedAccount, "clabe_last4">): string {
  return `${bankName(account)} ${maskedClabe(account)}`;
}

/** The client's name as their verified identity has it: "Ana Prueba Sintética". */
export function legalName(client: {
  nombre: string;
  apellido_paterno: string | null;
  apellido_materno: string | null;
}): string {
  return [client.nombre, client.apellido_paterno, client.apellido_materno]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join(" ");
}

/** The badge of each status. */
export const VERIFICATION_LABELS: Record<ClabeVerificationStatus, string> = {
  sending: t("account.link_status.sending"),
  verifying: t("account.link_status.verifying"),
  verified: t("account.link_status.verified"),
  name_mismatch: t("account.link_status.mismatch"),
  failed: t("account.link_status.failed"),
};

/** A badge's look: in progress (gold), done well (green), or not linked. */
export type VerificationTone = "progress" | "success" | "danger" | "muted";

export function verificationTone(status: ClabeVerificationStatus): VerificationTone {
  switch (status) {
    case "sending":
    case "verifying":
      return "progress";
    case "verified":
      return "success";
    case "name_mismatch":
      return "danger";
    case "failed":
      return "muted";
  }
}

/** What each status means, in a sentence. */
export function verificationMessage(status: ClabeVerificationStatus): string {
  switch (status) {
    case "sending":
      return t("account.link_status.m_sending");
    case "verifying":
      return t("account.link_status.m_verifying");
    case "verified":
      return t("account.link_status.m_verified");
    case "name_mismatch":
      return t("account.link_status.m_mismatch");
    case "failed":
      return t("account.link_status.m_failed");
  }
}

/** Still waiting on the bank. */
export function isInFlight(verification: Pick<ClabeVerification, "status">): boolean {
  return verification.status === "sending" || verification.status === "verifying";
}

/**
 * The verifications worth a row: those in flight and those that did not link
 * the account, newest first. A verified one is the linked account itself.
 */
export function openVerifications(data: Pick<LinkedAccounts, "verifications">): ClabeVerification[] {
  return data.verifications.filter((v) => v.status !== "verified");
}

/** Why another account cannot be linked right now. */
export type LinkingBlock = "unavailable" | "max_accounts" | "no_attempts";

export function linkingBlock(data: LinkedAccounts): LinkingBlock | null {
  if (!data.linking_available) return "unavailable";
  const occupied = data.accounts.length + data.verifications.filter(isInFlight).length;
  if (occupied >= data.limits.max_accounts) return "max_accounts";
  if (data.limits.attempts_left <= 0) return "no_attempts";
  return null;
}

/**
 * When a verification can start again after the 24-hour limit: the moment
 * enough of the last day's verifications are a day old. Null when one can
 * start now or the list does not say.
 */
export function nextAttemptAt(data: Pick<LinkedAccounts, "verifications" | "limits">, now = Date.now()): string | null {
  if (data.limits.attempts_left > 0) return null;
  const recent = data.verifications
    .map((v) => Date.parse(v.requested_at))
    .filter((t) => now - t < DAY_MS)
    .sort((a, b) => a - b);
  const index = recent.length - data.limits.attempts_per_day;
  const oldest = recent[index];
  return index >= 0 && oldest !== undefined ? new Date(oldest + DAY_MS).toISOString() : null;
}

/** The words for a block; `when` is `nextAttemptAt` formatted for the reader. */
export function linkingBlockMessage(block: LinkingBlock, limits: LinkingLimits, when: string | null): string {
  switch (block) {
    case "unavailable":
      return t("account.link.block_unavailable");
    case "max_accounts":
      return t("account.link.block_max", { max: limits.max_accounts });
    case "no_attempts":
      return when
        ? t("account.link.block_attempts_until", { attempts: limits.attempts_per_day, when })
        : t("account.link.block_attempts", { attempts: limits.attempts_per_day });
  }
}
