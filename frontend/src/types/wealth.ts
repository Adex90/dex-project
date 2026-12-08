/**
 * Wire types of the wealth routes (backend/src/routes/patrimonio.rs): the
 * bank accounts linked for withdrawals, their verification by a 1-cent SPEI
 * transfer (migration 0034), and a withdrawal.
 */

import type { DecimalString } from "./vault";

/**
 * A bank account linked for withdrawals: always in the client's own name
 * (`GET /api/v1/wealth/linked-accounts`). The full CLABE never leaves the
 * API; its last four digits are enough to recognize it.
 */
export interface LinkedAccount {
  id: string;
  /** The bank's 3-digit code, the CLABE's prefix: "012". */
  bank_code: string;
  /** The bank's name when the backend's short catalog has it ("BBVA México"), else null. */
  bank_name: string | null;
  clabe_last4: string;
  /** The account holder: the client, with the name of their verified identity. */
  holder_name: string;
  /** ISO 8601. */
  linked_at: string;
  /**
   * - verified: the receiving bank confirmed the holder of a 1-cent transfer
   *   (migration 0034).
   * - demo: linked automatically in the demo (`MODO_DEMO`); never in production.
   */
  source: LinkedAccountSource;
}

export type LinkedAccountSource = "verified" | "demo";

/**
 * - sending: the 1-cent transfer is about to leave.
 * - verifying: it left; the receiving bank is confirming the account holder.
 * - verified: the holder is the client: the account is linked.
 * - name_mismatch: the bank reports another holder: not linked.
 * - failed: the cent did not arrive, or the bank did not confirm the holder in time: not linked.
 */
export type ClabeVerificationStatus = "sending" | "verifying" | "verified" | "name_mismatch" | "failed";

/**
 * A CLABE being verified, or verified in the last few days. The holder the
 * bank reported never leaves the API: only whether it is the client.
 */
export interface ClabeVerification {
  id: string;
  bank_code: string;
  /** As in `LinkedAccount`. */
  bank_name: string | null;
  clabe_last4: string;
  status: ClabeVerificationStatus;
  /** ISO 8601. */
  requested_at: string;
  /** ISO 8601, once verified, rejected or failed. */
  completed_at: string | null;
  /** The account it linked, once verified (only in the list). */
  linked_account_id: string | null;
}

export interface LinkingLimits {
  /** Active accounts plus verifications in flight: 3. */
  max_accounts: number;
  /** Verifications a client can start in 24 hours: 5. */
  attempts_per_day: number;
  /** What is left of them right now. */
  attempts_left: number;
}

export interface LinkedAccounts {
  /** Active accounts, oldest first. */
  accounts: LinkedAccount[];
  /** Verifications in flight or from the last 7 days, newest first. */
  verifications: ClabeVerification[];
  limits: LinkingLimits;
  /** False when the bank cannot verify accounts right now: linking is closed, withdrawals are not. */
  linking_available: boolean;
}

/** `POST /api/v1/wealth/linked-accounts/link`. */
export interface LinkAccountRequest {
  /** The 18 digits. */
  clabe: string;
}

/** The answer to a link request: 201 when new, 200 when that CLABE was already being verified. */
export interface LinkReceipt {
  verification: ClabeVerification;
}

/** `POST /api/v1/wealth/linked-accounts/{id}/retire`: the account, no longer linked. */
export interface RetiredAccount {
  account: LinkedAccount;
  /** ISO 8601. */
  retired_at: string;
}

/** `POST /api/v1/wealth/withdraw`. */
export interface WithdrawalRequest {
  linked_account_id: string;
  /** MXN, to the cent: "1250.50". */
  amount: DecimalString;
  idempotency_key: string;
}

/**
 * - processing: the amount left the available cash and travels by SPEI
 *   (the order is pending or sent).
 * - settled: it reached the bank.
 * - returned: the bank rejected or returned it, and it is back in the vault.
 */
export type WithdrawalStatus = "processing" | "settled" | "returned";

export interface Withdrawal {
  /** The SPEI order. */
  id: string;
  status: WithdrawalStatus;
  amount: DecimalString;
  linked_account: LinkedAccount;
  /** The SPEI tracking key (clave de rastreo): with it the receiving bank finds the payment. */
  tracking_key: string;
  /** ISO 8601. */
  requested_at: string;
}

/** The answer to a withdrawal: 201 when new, 200 when its idempotency key repeats it. */
export interface WithdrawalReceipt {
  withdrawal: Withdrawal;
}
