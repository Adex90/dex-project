/**
 * Claims for a SPEI deposit that never showed up (`types/deposit-claims.ts`):
 * validating what the API answers and what the client types, and the words
 * the page uses. The client is told the same whether the bank never sent it or
 * it is somewhere else: the page never hints at a review.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { addDays, daysBetween } from "./dates.ts";
import { parseAmountInput } from "./decimal.ts";
import { TRANSFERS_PATH, isUuid } from "./transfers.ts";
import { isOneOf, isPositive, isRecord, isText } from "./vault.ts";
import {
  CLAIM_STATUSES,
  type ClaimStatus,
  type DepositClaim,
  type DepositClaimRequest,
  type DepositClaimResult,
} from "../types/deposit-claims.ts";

export const DEPOSIT_CLAIMS_PATH = `${TRANSFERS_PATH}/deposit-claims`;
/** The database's window, the same as a clarification's (LTOSF art. 23). */
export const CLAIM_WINDOW_DAYS = 90;

const isDate = (v: unknown): v is string => isText(v, 10) && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isTimestamp = (v: unknown): v is string => isText(v, 40) && Number.isFinite(Date.parse(v));

export function parseDepositClaim(value: unknown): DepositClaim | null {
  if (!isRecord(value)) return null;
  const { claim_id, number, tracking_key, sent_on, amount, sender_bank, status, opened_at } = value;
  if (!isUuid(claim_id) || typeof number !== "number" || !Number.isInteger(number) || number < 1) return null;
  if (!isText(tracking_key, 30) || !isDate(sent_on) || !isPositive(amount)) return null;
  if (!isText(sender_bank, 3) || !isOneOf(CLAIM_STATUSES, status) || !isTimestamp(opened_at)) return null;
  const name = value.sender_bank_name ?? null;
  const transfer = value.transfer_id ?? null;
  const note = value.resolution_note ?? null;
  const closed = value.closed_at ?? null;
  if (!(name === null || isText(name, 80)) || !(note === null || isText(note, 500))) return null;
  // Found names the deposit; closed says when and why. Anything else is an answer we do not understand.
  if ((status === "found") !== (transfer !== null) || !(transfer === null || isUuid(transfer))) return null;
  if (isClosedClaim(status) !== (closed !== null) || !(closed === null || isTimestamp(closed))) return null;
  if (isClosedClaim(status) && note === null) return null;
  return {
    claim_id,
    number,
    tracking_key,
    sent_on,
    amount,
    sender_bank,
    sender_bank_name: name,
    status,
    transfer_id: transfer,
    resolution_note: note,
    opened_at,
    closed_at: closed,
  };
}

export function parseDepositClaims(value: unknown): DepositClaim[] | null {
  if (!isRecord(value) || !Array.isArray(value.claims)) return null;
  const claims = value.claims.map(parseDepositClaim);
  return claims.every((c): c is DepositClaim => c !== null) ? claims : null;
}

export function parseDepositClaimResult(value: unknown): DepositClaimResult | null {
  if (!isRecord(value) || !isOneOf(["credited", "returned", "not_found"] as const, value.status)) return null;
  const transfer = value.transfer_id ?? null;
  if (value.status === "not_found") {
    const claim = parseDepositClaim(value.claim);
    return claim && transfer === null ? { status: "not_found", transfer_id: null, claim } : null;
  }
  return isUuid(transfer) && (value.claim ?? null) === null
    ? { status: value.status, transfer_id: transfer, claim: null }
    : null;
}

export function isClosedClaim(status: ClaimStatus): boolean {
  return status === "found" || status === "not_found";
}

export const CLAIM_STATUS_LABELS: Readonly<Record<ClaimStatus, string>> = {
  open: "Open",
  in_review: "In review",
  found: "Deposit found",
  not_found: "Not found",
};

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

export interface ClaimDraft {
  trackingKey: string;
  sentOn: string;
  amount: string;
  bank: string;
}

export type ClaimField = keyof ClaimDraft;

/** What the sender's bank gives, as the API wants it, or what to fix. `today` is Mexico City's. */
export function checkClaim(
  draft: ClaimDraft,
  today: string,
): { request: Omit<DepositClaimRequest, "idempotency_key"> | null; errors: Partial<Record<ClaimField, string>> } {
  const errors: Partial<Record<ClaimField, string>> = {};
  const tracking = draft.trackingKey.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,30}$/.test(tracking)) {
    errors.trackingKey = "The tracking key has up to 30 letters and numbers, no spaces or dashes.";
  }
  if (!isDate(draft.sentOn)) errors.sentOn = "Choose the day it was sent.";
  else if (daysBetween(today, draft.sentOn) > 0) errors.sentOn = "The date cannot be in the future.";
  else if (daysBetween(draft.sentOn, today) > CLAIM_WINDOW_DAYS) {
    errors.sentOn = `We can look for deposits of the last ${CLAIM_WINDOW_DAYS} days.`;
  }
  const amount = parseAmountInput(draft.amount);
  if (!amount.ok) errors.amount = amount.error;
  else if (amount.units % 1_000_000n !== 0n) errors.amount = "SPEI amounts have at most 2 decimals.";
  // "012 · BBVA México" (chosen from the list) or just the code, for a bank the list does not have.
  const bank = /^\s*(\d{3})(?!\d)/.exec(draft.bank)?.[1];
  if (bank === undefined) errors.bank = "Choose the bank it was sent from, or type its 3-digit code.";
  if (Object.keys(errors).length > 0 || !amount.ok || bank === undefined) return { request: null, errors };
  return {
    request: { tracking_key: tracking, sent_on: draft.sentOn, amount: amount.value, sender_bank: bank },
    errors,
  };
}

/** The first day the date field offers. */
export function earliestClaimDate(today: string): string {
  return addDays(today, -CLAIM_WINDOW_DAYS);
}
