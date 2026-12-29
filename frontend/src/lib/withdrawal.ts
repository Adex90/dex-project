/**
 * Withdrawals to a linked bank account (types/wealth.ts; the accounts
 * themselves, lib/linked-accounts.ts): validating what the API answers, the
 * amount a numpad builds against the available cash, and the request it
 * becomes.
 *
 * - Only the available cash can leave: cash held by open limit and stop
 *   orders cannot (the backend checks `saldo_disponible`, never
 *   `saldo_comprometido`). "Max" is the available cash rounded down to the
 *   cent, since SPEI settles in cents.
 * - One idempotency key per withdrawal: a retry of the same account and
 *   amount reuses it (`withdrawalSignature`), so a lost answer can never send
 *   the money twice.
 * - Network data is validated before anything renders it: a malformed
 *   payload is rejected whole.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { fromUnits, toUnits } from "./decimal.ts";
import { parseLinkedAccount } from "./linked-accounts.ts";
import { amountForApi, maxAmount, orderProblem, type OrderProblem } from "./market.ts";
import { isOneOf, isPositive, isRecord, isText } from "./vault.ts";
import type { DecimalString } from "../types/vault.ts";
import type { Withdrawal, WithdrawalReceipt, WithdrawalRequest, WithdrawalStatus } from "../types/wealth.ts";
import { t } from "./i18n/index.ts";

const STATUSES: readonly WithdrawalStatus[] = ["processing", "settled", "returned"];
/** A SPEI tracking key: up to 30 capital letters and digits. */
const TRACKING_KEY_RE = /^[A-Z0-9]{1,30}$/;

export const STATUS_LABELS: Record<WithdrawalStatus, string> = {
  processing: t("account.withdrawal.status_processing"),
  settled: t("account.withdrawal.status_settled"),
  returned: t("account.withdrawal.status_returned"),
};

function isInstant(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

/** `POST /api/v1/wealth/withdraw`; null if malformed. */
export function parseWithdrawalReceipt(value: unknown): WithdrawalReceipt | null {
  if (!isRecord(value) || !isRecord(value.withdrawal)) return null;
  const { id, status, amount, tracking_key, requested_at } = value.withdrawal;
  const linked_account = parseLinkedAccount(value.withdrawal.linked_account);
  if (
    !isText(id, 64) ||
    !isOneOf(STATUSES, status) ||
    !isPositive(amount) ||
    !linked_account ||
    typeof tracking_key !== "string" ||
    !TRACKING_KEY_RE.test(tracking_key) ||
    !isInstant(requested_at)
  ) {
    return null;
  }
  return { withdrawal: { id, status, amount, linked_account, tracking_key, requested_at } };
}

export interface WithdrawalAssessment {
  /** Why it cannot be sent: nothing entered, or more than the available cash; null when it can. */
  problem: Exclude<OrderProblem, "too_small"> | null;
  /** The available cash rounded down to the cent, in the entry format ("" with nothing available). */
  max: string;
  /** The amount as the API takes it: "1250.50". */
  amount: DecimalString;
  /** The available cash after it leaves, never below zero. */
  remaining: DecimalString;
  ready: boolean;
}

/** An amount as typed ("1250.5") against the available cash. */
export function assessWithdrawal(amount: string, available: DecimalString): WithdrawalAssessment {
  const problem = orderProblem(amount, available);
  const forApi = amountForApi(amount);
  const left = toUnits(available) - toUnits(forApi);
  return {
    problem: problem === "too_small" ? null : problem,
    max: maxAmount(available),
    amount: forApi,
    remaining: fromUnits(left > 0n ? left : 0n),
    ready: problem === null,
  };
}

/** What makes two attempts the same withdrawal: the account and the amount to the cent. */
export function withdrawalSignature(accountId: string, amount: string): string {
  return `${accountId}|${amountForApi(amount)}`;
}

export function withdrawalRequest(accountId: string, amount: string, idempotencyKey: string): WithdrawalRequest {
  return { linked_account_id: accountId, amount: amountForApi(amount), idempotency_key: idempotencyKey };
}

/** The receipt's headline for each status. */
export function receiptTitle(withdrawal: Pick<Withdrawal, "status">): string {
  switch (withdrawal.status) {
    case "processing":
      return t("account.withdrawal.title_processing");
    case "settled":
      return t("account.withdrawal.title_settled");
    case "returned":
      return t("account.withdrawal.title_returned");
  }
}
