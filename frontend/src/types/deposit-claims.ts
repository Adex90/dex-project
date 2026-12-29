/**
 * A SPEI deposit the client expects and does not see (migration 0040;
 * backend/src/patrimonio/reclamos.rs). English field names, like every
 * `/wealth` route. `lib/deposit-claims.ts` validates the API's answers.
 */

import type { DecimalString } from "./vault";

export const CLAIM_STATUSES = ["open", "in_review", "found", "not_found"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/** One claim (`GET /api/v1/wealth/spei/deposit-claims`). */
export interface DepositClaim {
  claim_id: string;
  /** The client's case number. */
  number: number;
  tracking_key: string;
  /** ISO date. */
  sent_on: string;
  amount: DecimalString;
  /** Three-digit code of the sending bank. */
  sender_bank: string;
  sender_bank_name: string | null;
  status: ClaimStatus;
  /** The deposit that was found: it opens in Transfers. */
  transfer_id: string | null;
  resolution_note: string | null;
  opened_at: string;
  closed_at: string | null;
}

/** `POST /api/v1/wealth/spei/deposit-claims`: looks for it first; a claim opens only when it is not there. */
export interface DepositClaimRequest {
  tracking_key: string;
  sent_on: string;
  amount: string;
  sender_bank: string;
  idempotency_key: string;
}

export interface DepositClaimResult {
  status: "credited" | "returned" | "not_found";
  /** The deposit, when it was in the account all along. */
  transfer_id: string | null;
  claim: DepositClaim | null;
}
