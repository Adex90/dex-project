/**
 * SPEI payments an operator enters by hand (migration 0041;
 * backend/src/spei/depositos.rs): what the form sends, and what each operator
 * may do with one. Another operator approves it, and only then does the
 * client's balance change; the database has the final word.
 */

import { clabeEntryProblem } from "./clabe.ts";
import { parseAmountInput } from "./decimal.ts";
import { t } from "./i18n/index.ts";
import type { CapturaInput, PagoCapturado } from "../types/operations.ts";

export const REASON_MIN = 5;
export const REASON_MAX = 200;

export const EMPTY_CAPTURE = { clabe: "", amount: "", bank: "", date: "", trackingKey: "", concept: "", reason: "" };
export type CaptureForm = typeof EMPTY_CAPTURE;

export type CaptureParse = { ok: true; value: CapturaInput } | { ok: false; error: string };

/** A reason the API accepts: 5 to 200 characters. */
export function reasonProblem(raw: string): string | null {
  const length = [...raw.trim()].length;
  return length < REASON_MIN || length > REASON_MAX ? t("ops.cap_reason_length", { min: REASON_MIN, max: REASON_MAX }) : null;
}

/** The request body, or the first thing to fix. `differentFrom`: the earlier payment this one is declared different from. */
export function parseCapture(form: CaptureForm, differentFrom: string | null): CaptureParse {
  const fail = (error: string): CaptureParse => ({ ok: false, error });
  const clabe = form.clabe.replace(/[\s-]/g, "");
  if (!/^\d*$/.test(clabe) || clabeEntryProblem(clabe) !== null) return fail(t("ops.cap_clabe_invalid"));
  const amount = parseAmountInput(form.amount);
  if (!amount.ok) return fail(amount.error);
  // SPEI settles in cents (8 decimals of precision, so a cent is 10^6 units).
  if (amount.units % 1_000_000n !== 0n) return fail(t("ops.cap_amount_cents"));
  const bank = form.bank.trim();
  if (!/^\d{5}$/.test(bank)) return fail(t("ops.cap_bank_invalid"));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return fail(t("ops.cap_date_missing"));
  const trackingKey = form.trackingKey.trim().toUpperCase();
  if (!/^[A-Z0-9]{1,30}$/.test(trackingKey)) return fail(t("ops.cap_key_invalid"));
  const problem = differentFrom === null ? null : reasonProblem(form.reason);
  if (problem) return fail(problem);
  return {
    ok: true,
    value: {
      clabe,
      monto: amount.value,
      banco_emisor: bank,
      fecha_operacion: form.date,
      clave_rastreo: trackingKey,
      concepto: form.concept.trim() || null,
      ...(differentFrom === null ? {} : { distinto_de: differentFrom, motivo: form.reason.trim() }),
    },
  };
}

/** The earlier payment a SPEI_POSIBLE_DUPLICADO answer names ("… distinto_de=<id> …"). */
export function duplicateOf(message: string): string | null {
  return /distinto_de=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(message)?.[1] ?? null;
}

/** What the operator reading it may do: cancel their own, approve or reject somebody else's. */
export function captureActions(row: PagoCapturado): { cancel: boolean; approve: boolean; reject: boolean } {
  const pending = row.estado === "PENDIENTE";
  return {
    cancel: pending && row.propia,
    approve: pending && !row.propia && !row.ya_registrado,
    reject: pending && !row.propia,
  };
}

/** The ones waiting for a decision, and how many of them this operator can decide. */
export function captureSummary(rows: readonly PagoCapturado[]): { pending: number; mine: number } {
  const pending = rows.filter((r) => r.estado === "PENDIENTE");
  return { pending: pending.length, mine: pending.filter((r) => r.propia).length };
}
