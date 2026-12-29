/**
 * Four eyes on a company's outgoing payments (migration 0038).
 *
 * Money or gold leaving a company's vault waits for a second person: someone
 * with a treasury role submits the payment from their own sign-in, and another
 * treasury admin approves it from theirs, which pays it at that moment, or
 * rejects it. The company's own sign-in does neither (`paymentDesk`): it does
 * not say which person is using it. It expires after 24 hours. The backend and the
 * database enforce all of it (backend/src/kyc/aprobaciones.rs); these helpers
 * only say it: what is paid, to whom, by when, and what each answer means.
 *
 * A payment route answers 202 with the request (`{ aprobacion }`) instead of a
 * receipt when the money is a company's.
 *
 * Pure and framework-free with relative `.ts` imports, so `node --test` runs it.
 */
import type { EstadoPago, SolicitudPago } from "./api/types.ts";
import { formatMoney } from "./decimal.ts";
import { formatMg, scaled, unscaled } from "./gold.ts";
import { accountLabel } from "./linked-accounts.ts";
import { isRecord } from "./vault.ts";
import type { StepUpRequest } from "../types/step-up.ts";

export const PAYMENT_LABELS: Readonly<Record<SolicitudPago["tipo"], string>> = {
  SPEI_TERCERO: "SPEI payment",
  RETIRO: "Withdrawal to a linked account",
  PAGO_ORO_SPEI: "SPEI payment with gold",
  TRANSFERENCIA_MXN: "Transfer to another vault",
  TRANSFERENCIA_ORO: "Gold transfer to another vault",
};

export const APPROVAL_STATE_LABELS: Readonly<Record<EstadoPago, string>> = {
  PENDIENTE: "Waiting",
  APROBADA: "Approved",
  EJECUTADA: "Approved and paid",
  RECHAZADA: "Rejected",
  CANCELADA: "Cancelled",
  VENCIDA: "Expired",
  FALLIDA: "Not paid",
};

/**
 * How payments leave this vault: a person's own at once; a company's, when
 * someone acts for it, after a second person approves; never from the
 * company's own sign-in (403 EMPRESA_NO_PIDE_PAGOS).
 */
export type PaymentDesk = "own" | "company" | "company-sign-in";

export function paymentDesk(holder: "FISICA" | "MORAL" | undefined, acting: boolean): PaymentDesk {
  if (acting) return "company";
  return holder === "MORAL" ? "company-sign-in" : "own";
}

/** How much more gold than was on screen a company's payment may sell, in basis points (`MARGEN_ORO_PB`). */
export const GOLD_MARGIN_BPS = 50;
/** "0.5%". */
export const GOLD_MARGIN = `${GOLD_MARGIN_BPS / 100}%`;

/** The most gold a payment that showed `expectedMg` may sell, never above the margin; null if it is not a weight. */
export function goldCeiling(expectedMg: string): string | null {
  const ug = scaled(expectedMg, 3);
  return ug === null ? null : unscaled((ug * BigInt(10_000 + GOLD_MARGIN_BPS)) / 10_000n, 3);
}

/** The rule on a price that moves, with its figures: before submitting, while it waits and when approving it. */
export function goldCapNote(expectedMg: string, maxMg: string): string {
  return `Sells gold at the price when it is approved: about ${formatMg(expectedMg)}, never more than ${formatMg(maxMg)} (${GOLD_MARGIN} above). Beyond that nothing is paid, and it has to be submitted again at the current quote.`;
}

/** The request a payment route left waiting (202), or null when the body is something else (a receipt). */
export function submittedPayment(body: unknown): SolicitudPago | null {
  if (!isRecord(body) || !isRecord(body.aprobacion)) return null;
  const a = body.aprobacion;
  return typeof a.id === "string" && typeof a.huella === "string" && typeof a.tipo === "string" &&
    a.tipo in PAYMENT_LABELS && isRecord(a.carga) && typeof a.expira_en === "string"
    ? (a as unknown as SolicitudPago)
    : null;
}

/** What leaves, exactly: "$1,500.00 MXN" or "500.000 mg of gold". */
export function paymentAmount(p: SolicitudPago): string {
  return p.tipo === "TRANSFERENCIA_ORO" ? `${formatMg(p.carga.oro_mg)} of gold` : `${formatMoney(p.carga.monto)} MXN`;
}

/** What else the amount implies: the gold a payment may sell, or what a gold transfer was worth. */
export function amountNote(p: SolicitudPago): string | null {
  if (p.tipo === "PAGO_ORO_SPEI") {
    return goldCapNote(p.carga.oro_esperado_mg, p.carga.oro_maximo_mg);
  }
  if (p.tipo === "TRANSFERENCIA_ORO") return `Worth ${formatMoney(p.monto_mxn)} MXN when it was submitted.`;
  return null;
}

/** "012 180 00123456789 9": a CLABE in its bank, city, account and check digits. */
export function formatClabe(clabe: string): string {
  return /^\d{18}$/.test(clabe)
    ? `${clabe.slice(0, 3)} ${clabe.slice(3, 6)} ${clabe.slice(6, 17)} ${clabe.slice(17)}`
    : clabe;
}

/** Who receives it: the beneficiary's name, the company's own linked account, or a client of the vault. */
export function paymentRecipient(p: SolicitudPago): string {
  if (p.cuenta_vinculada) return `${accountLabel(p.cuenta_vinculada)}, in the company's name`;
  if (p.tipo === "SPEI_TERCERO") return p.carga.beneficiario_nombre;
  if (p.tipo === "PAGO_ORO_SPEI" && p.carga.beneficiario_nombre) return p.carga.beneficiario_nombre;
  if (p.tipo === "RETIRO" || p.tipo === "PAGO_ORO_SPEI") return "The company's linked account";
  return "A client of Synthetic Capital";
}

export function personName(who: { nombre: string; email: string }): string {
  return who.nombre.trim() || who.email;
}

/** "Expires in 23 h 59 min", "Expires in 4 min", or "Expired". */
export function timeLeft(expiresAt: string, now: number): string {
  const minutes = Math.ceil((Date.parse(expiresAt) - now) / 60_000);
  if (!(minutes > 0)) return "Expired";
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `Expires in ${hours} h ${minutes % 60} min` : `Expires in ${minutes} min`;
}

/** Why the viewer cannot approve or reject a waiting payment, or null when they can. */
export function decisionBlock(p: Pick<SolicitudPago, "puede_decidir" | "es_propia">, acting: boolean): string | null {
  if (p.puede_decidir) return null;
  if (p.es_propia) return "You submitted this payment, so someone else has to approve it.";
  return acting
    ? "Only a treasury admin approves or rejects payments."
    : "A treasury admin approves it from their own sign-in, acting for the company.";
}

/** The check before approving: "Approve and pay $1,500.00 MXN", "To Proveedor, •••• 2239". */
export function approvalCheck(p: SolicitudPago): StepUpRequest {
  return {
    action: `Approve and pay ${paymentAmount(p)}`,
    detail: `To ${paymentRecipient(p)}, CLABE ending ${p.carga.clabe.slice(-4)}`,
    cancelled: "Not confirmed: nothing was paid and the payment is still waiting.",
  };
}

/** A rejection's reason, as the backend takes it. */
export function reasonProblem(reason: string): string | null {
  const length = [...reason.trim()].length;
  return length < 3 || length > 300 ? "Say why, in 3 to 300 characters." : null;
}

/** Waiting ones first as the backend orders them, then the decided ones. */
export function splitPayments(payments: readonly SolicitudPago[]): { waiting: SolicitudPago[]; decided: SolicitudPago[] } {
  return {
    waiting: payments.filter((p) => p.estado === "PENDIENTE"),
    decided: payments.filter((p) => p.estado !== "PENDIENTE"),
  };
}
