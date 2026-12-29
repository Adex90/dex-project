/**
 * Logic of the operations console (/admin/operaciones): the KYC review queue
 * and the SPEI clarifications desk. Pure functions with relative `.ts`
 * imports, so `node --test` runs them.
 *
 * Every rule mirrored here is enforced by the database (migrations 0006, 0017,
 * 0025, 0032 and 0033), which has the final word: the console only tells the
 * operator, before they submit, what the API would refuse and why.
 */

import { daysToDeadline } from "./aml.ts";
import { compareAmounts } from "./decimal.ts";
import type { EstadoKyc, NivelRiesgo, ResultadoKyc } from "./api/types.ts";
import type {
  AclaracionEnCola,
  AlcanceRetiro,
  CambioPorAprobar,
  CasoKyc,
  EstadoAclaracion,
  EstadoReclamo,
  EstadoRetiro,
  MotivoAclaracion,
  PasoKyc,
  PasoPersonal,
  ResultadoBiometrico,
  UmbralesKyc,
} from "../types/operations.ts";

// -----------------------------------------------------------------------------
// Text the client reads: no tipping off
// -----------------------------------------------------------------------------

interface Term {
  /** What the operator sees ("Remove: frozen"). */
  label: string;
  pattern: RegExp;
}

/**
 * The terms of the database's rule (`ifpe.nota_neutral`: 0025, completed in
 * 0033), which refuses a clarification note (0025) or an operator's KYC
 * rejection reason (0032) that contains any of them: compliance work in
 * Spanish and English, and since 0033 also laundering itself, illicit funds,
 * terrorism financing, sanctions and the blocked persons list, monitoring and
 * restrictions. The console checks the same list, so what it lets through the
 * database accepts. `\b` stands in for PostgreSQL's `\m` and `\M` (word start
 * and end).
 */
export const TIPPING_OFF_TERMS: readonly Term[] = [
  { label: "AML", pattern: /\baml\b/i },
  { label: "PLD", pattern: /\bpld\b/i },
  { label: "UIF", pattern: /\buif\b/i },
  { label: "PEP", pattern: /\bpep\b/i },
  { label: "alerta", pattern: /alerta/i },
  { label: "alert", pattern: /\balerts?\b/i },
  { label: "cumplimiento", pattern: /cumplimiento/i },
  { label: "compliance", pattern: /compliance/i },
  { label: "sospecha", pattern: /sospech/i },
  { label: "suspicious", pattern: /suspicious/i },
  { label: "congelamiento", pattern: /congel/i },
  { label: "frozen", pattern: /frozen/i },
  { label: "freeze", pattern: /freez/i },
  { label: "preventivo", pattern: /preventiv/i },
  { label: "investigación", pattern: /investig/i },
  { label: "riesgo", pattern: /riesgo/i },
  { label: "risk", pattern: /\brisks?\b/i },
  { label: "retenido", pattern: /retenid/i },
  { label: "inusual", pattern: /inusual/i },
  // 0033 (risk 56): until then only the console refused these.
  { label: "lavado", pattern: /lavado/i },
  { label: "laundering", pattern: /launder/i },
  { label: "ilícito", pattern: /il+[ií]cit/i },
  { label: "terrorismo", pattern: /terroris/i },
  { label: "sanción", pattern: /sanci[oó]n|sanciones|sanction/i },
  { label: "OFAC", pattern: /\bofac\b/i },
  { label: "personas bloqueadas", pattern: /personas\s+bloqueadas|blocked\s+persons?|\blpb\b/i },
  { label: "monitoreo", pattern: /monitore|monitoring/i },
  { label: "restricción", pattern: /restric|restring/i },
];

/** What `text` mentions that the client must not read, without repeats, in list order. */
export function findTippingOffTerms(text: string): string[] {
  const found: string[] = [];
  for (const term of TIPPING_OFF_TERMS) {
    if (term.pattern.test(text) && !found.includes(term.label)) found.push(term.label);
  }
  return found;
}

/** Whether the database's own rule (`ifpe.nota_neutral`) would refuse `text`. */
export function databaseRefuses(text: string): boolean {
  return TIPPING_OFF_TERMS.some((term) => term.pattern.test(text));
}

/** Characters as the database counts them (`char_length`, code points), after trimming. */
export function textLength(text: string): number {
  return [...text.trim()].length;
}

/** Notes and reasons the client reads: 10 to 500 characters (the database's bounds for a note). */
export const CLIENT_TEXT_MIN = 10;
export const CLIENT_TEXT_MAX = 500;

export interface ClientTextCheck {
  length: number;
  tooShort: boolean;
  tooLong: boolean;
  /** What to remove (labels of `TIPPING_OFF_TERMS`). */
  terms: string[];
  ok: boolean;
}

/** Checks a note or reason for the client as the operator types it. */
export function checkClientText(text: string): ClientTextCheck {
  const length = textLength(text);
  const terms = findTippingOffTerms(text);
  const tooShort = length < CLIENT_TEXT_MIN;
  const tooLong = length > CLIENT_TEXT_MAX;
  return { length, tooShort, tooLong, terms, ok: !tooShort && !tooLong && terms.length === 0 };
}

/** The English explanation for a check that fails; null when the text can be sent. */
export function clientTextError(check: ClientTextCheck): string | null {
  if (check.terms.length > 0) {
    const list = check.terms.map((t) => `“${t}”`).join(", ");
    return `The client reads this text. Remove ${list}: it must not mention compliance reviews, monitoring or restrictions.`;
  }
  if (check.tooLong) return `Use at most ${CLIENT_TEXT_MAX} characters.`;
  if (check.tooShort) return `Write at least ${CLIENT_TEXT_MIN} characters.`;
  return null;
}

// -----------------------------------------------------------------------------
// Errors of the operator routes
// -----------------------------------------------------------------------------

/**
 * English for the codes the operator routes answer. Kept here, not in the
 * app-wide map: the database raises some of them (KYC_TRANSICION...) on
 * client paths too, where this wording would be wrong.
 */
const OPS_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  KYC_MOTIVO: "The client reads this reason: it cannot mention compliance reviews, monitoring or restrictions.",
  KYC_DICTAMEN_DESACTUALIZADO:
    "The client sent a new submission after you opened this file. It was reloaded: review the latest submission.",
  KYC_TRANSICION: "This file is no longer in review. It was reloaded.",
  KYC_EVIDENCIA_INSUFICIENTE:
    "The provider's result does not allow verifying this submission. Reject it so the client can try again.",
  KYC_SIN_EVIDENCIA: "There is no provider result for this submission yet.",
  KYC_AUTODICTAMEN: "You cannot decide on your own file.",
  KYC_OPERADOR_INVALIDO: "Only operators can decide on KYC files.",
  ACLARACION_NOTA: "The client reads this note: it cannot mention compliance reviews, monitoring or restrictions.",
  ACLARACION_TRANSICION: "That change is not available in the clarification's current status. It was reloaded.",
  ACLARACION_CERRADA: "This clarification is already closed. It was reloaded.",
  LINGOTE_DUPLICADO: "A bar in this batch is already registered (even if it was taken out) or repeated in the list.",
  LINGOTE_FUERA_DE_CUSTODIA: "One of those bars is no longer in custody in this trust. Refresh the inventory.",
  LINGOTES_RESPALDO_100: "Those bars cannot leave: the ones that stay would not cover the clients' gold.",
  INVENTARIO_NO_CUADRA:
    "The number of bars, the weight or the hash does not match the inventory. Check it with the fiduciary before going on.",
  CONSTANCIA_DUPLICADA: "This trust already has an attestation of that date or a later one.",
  FIDEICOMISO_DE_DEMOSTRACION: "Demo and live gold cannot be mixed: check the trust and the serial numbers (DEMO-…).",
  FIDEICOMISO_INACTIVO: "This trust is not active: it takes no new bars or attestations.",
  // Four eyes in the console (migration 0039).
  CUATRO_OJOS: "Two different operators are needed: whoever requested or reviewed this cannot decide it too.",
  RETIRO_SIN_RESPALDO:
    "Clients' gold needs those bars now, so nothing was taken out. Reject this request and check again which bars can leave.",
  CUSTODIA_ORO_NO_PENDIENTE: "This request was already decided. The list was reloaded.",
  CUSTODIA_ORO_VENCIDA: "This request expired after 72 hours. Check the change and request it again.",
  CUSTODIA_ORO_DISTINTA: "What was on your screen is not what was requested. It was reloaded: review it again.",
  CUSTODIA_ORO_DESACTUALIZADA:
    "The inventory changed after this was requested, so nothing was registered. Reject it, check the change again and request it anew.",
  CAMBIO_REPRESENTANTE_CERRADO: "This change was already decided. The list was reloaded.",
  CAMBIO_REPRESENTANTE_DISTINTO: "What was on your screen is not what the company requested. It was reloaded: review it again.",
  CAMBIO_REPRESENTANTE_SIN_REVISAR: "Another operator has to review this change before it is approved.",
  REPRESENTANTE_SIN_ACEPTAR: "The person named has not accepted yet.",
  REPRESENTANTE_SIN_KYC: "The person named cannot take this role right now. Nothing changed.",
  // Lost factors, client notes and deposit claims (migration 0040).
  RETIRO_FACTOR_ABIERTO: "This client already has an open removal. Decide or cancel it first.",
  RETIRO_FACTOR_SIN_FACTOR: "The client does not have that kind of verification turned on.",
  RETIRO_FACTOR_NO_PENDIENTE: "This removal was already decided or closed. The list was reloaded.",
  RETIRO_FACTOR_DISTINTO: "What was on your screen is not what was requested. It was reloaded: review it again.",
  NOTA_PENDIENTE: "This case already has a note waiting for approval. Approve or reject that one first.",
  NOTA_NO_PENDIENTE: "This note was already decided. The list was reloaded.",
  NOTA_DISTINTA: "What was on your screen is not the note that was written. It was reloaded: read it again.",
  NOTA_CASO_CERRADO: "That case is already closed. The list was reloaded.",
  RECLAMO_CERRADO: "This claim is already closed. It was reloaded.",
  RECLAMO_TRANSICION: "That change is not available in the claim's current status. It was reloaded.",
  RECLAMO_DEPOSITO_AJENO: "That deposit is not this client's, or it is not the one they claim.",
  NO_ENCONTRADO: "That record was not found. It may have been removed; reload the queue.",
};

/** The console's message for an operator-route error code, if it has its own. */
export function opsErrorMessage(code: string): string | undefined {
  return OPS_ERROR_MESSAGES[code];
}

/**
 * Errors after which the record must be reloaded instead of offering the same
 * action again: the file or clarification changed under the operator.
 */
export function isStaleOpsError(status: number, code: string): boolean {
  return (
    status === 409 ||
    code === "KYC_TRANSICION" ||
    code === "KYC_DICTAMEN_DESACTUALIZADO" ||
    code === "ACLARACION_TRANSICION" ||
    code === "ACLARACION_CERRADA"
  );
}

// -----------------------------------------------------------------------------
// KYC files
// -----------------------------------------------------------------------------

export const KYC_STATE_LABELS: Readonly<Record<EstadoKyc, string>> = {
  PENDIENTE: "Pending",
  EN_REVISION: "In review",
  VERIFICADO: "Verified",
  RECHAZADO: "Rejected",
};

export const PROVIDER_RESULT_LABELS: Readonly<Record<ResultadoKyc, string>> = {
  APROBADO: "Passed",
  REVISION: "Needs review",
  RECHAZADO: "Failed",
};

export const RISK_TIER_LABELS: Readonly<Record<NivelRiesgo, string>> = { BAJO: "Low", MEDIO: "Medium", ALTO: "High" };

export const RISK_TIERS: readonly NivelRiesgo[] = ["BAJO", "MEDIO", "ALTO"];

/**
 * The onboarding risk tiers an operator may assign. A client who declared
 * being a politically exposed person gets enhanced due diligence: the
 * database keeps every PEP at High (`ck_clientes_pep_riesgo_alto`).
 */
export function allowedRiskTiers(caso: Pick<CasoKyc, "declara_pep">): readonly NivelRiesgo[] {
  return caso.declara_pep ? ["ALTO"] : RISK_TIERS;
}

/** The tier preselected for an approval: High for a declared PEP; none otherwise (the operator chooses). */
export function defaultRiskTier(caso: Pick<CasoKyc, "declara_pep">): NivelRiesgo | null {
  return caso.declara_pep ? "ALTO" : null;
}

/** The provider's result for the submission on file (the one a decision applies to). */
export function currentResult(caso: Pick<CasoKyc, "resultados">): ResultadoBiometrico | null {
  return caso.resultados.find((r) => r.en_curso) ?? null;
}

/** Where a similarity score falls: verified automatically, verifiable by an operator, or not verifiable. */
export type ScoreBand = "auto" | "review" | "below" | "none";

export function scoreBand(
  score: string | null,
  umbrales: Pick<UmbralesKyc, "umbral_score_minimo" | "umbral_revision">,
): ScoreBand {
  if (score === null) return "none";
  if (compareAmounts(score, umbrales.umbral_score_minimo) >= 0) return "auto";
  if (compareAmounts(score, umbrales.umbral_revision) >= 0) return "review";
  return "below";
}

/** "0.7800" -> "0.78". */
export function formatScore(score: string | null): string {
  if (score === null) return "—";
  const n = Number(score);
  return Number.isFinite(n) ? n.toFixed(2) : score;
}

/**
 * Why approving this file would be refused, in English; empty when it can be
 * approved. Mirrors the database (`kyc.fn_proteger_perfil`, migration 0006):
 * the submission in review needs a provider result with liveness, a valid
 * document and a matching identity, the CURP and voter key read from the INE
 * equal to the declared ones, and a similarity at or above the review
 * threshold. Below that threshold nobody can verify it: the client submits
 * again after a rejection.
 */
export function approvalBlockers(caso: CasoKyc): string[] {
  if (caso.estado_kyc !== "EN_REVISION")
    return [`Only a file in review can be approved (this one is ${KYC_STATE_LABELS[caso.estado_kyc].toLowerCase()}).`];
  const result = currentResult(caso);
  if (!result) return ["The provider has not returned a result for this submission yet."];
  const blockers: string[] = [];
  if (!result.prueba_vida_exitosa) blockers.push("The liveness check failed.");
  if (!result.documento_valido) blockers.push("The provider did not accept the INE as a valid document.");
  if (!result.coincide_identidad) blockers.push("The provider could not match the person to the INE.");
  if (result.curp_ocr !== caso.curp) {
    blockers.push(
      `The CURP read from the INE (${result.curp_ocr ?? "none"}) differs from the declared CURP (${caso.curp ?? "none"}).`,
    );
  }
  if (result.clave_elector_ocr !== caso.ine_clave_elector) {
    blockers.push(
      `The voter key read from the INE (${result.clave_elector_ocr ?? "none"}) differs from the declared one (${caso.ine_clave_elector ?? "none"}).`,
    );
  }
  if (scoreBand(result.score_similitud, caso.umbrales) === "below" || result.score_similitud === null) {
    blockers.push(
      `Face similarity ${formatScore(result.score_similitud)} is below the review threshold ${formatScore(caso.umbrales.umbral_revision)}: no one can verify this submission. Reject it so the client can try again.`,
    );
  }
  return blockers;
}

/** The client's name as declared in the file, or their email before step 1. */
export function kycName(
  caso: Pick<CasoKyc, "nombres" | "apellido_paterno" | "apellido_materno" | "apellidos" | "email">,
): string {
  const name = [caso.nombres, caso.apellido_paterno, caso.apellido_materno].filter((p) => p && p.trim()).join(" ");
  return name || caso.apellidos || caso.email;
}

/** Who took a step of the file: the operator's email, the client, the provider or a database user. */
export function kycStepActor(paso: Pick<PasoKyc, "operador_email" | "operador_id" | "rol">): string {
  if (paso.operador_email) return paso.operador_email;
  if (paso.operador_id) return "An operator";
  if (paso.rol === "sc_kyc") return "Client";
  if (paso.rol === "sc_kyc_verificador") return "Verification provider";
  return `Database user (${paso.rol})`;
}

// -----------------------------------------------------------------------------
// SPEI clarifications
// -----------------------------------------------------------------------------

export const CLARIFICATION_STATE_LABELS: Readonly<Record<EstadoAclaracion, string>> = {
  ABIERTA: "Open",
  EN_REVISION: "In review",
  RESUELTA: "Resolved",
  RECHAZADA: "Declined",
};

/** The client's reason, as the operator reads it. */
export const MOTIVO_LABELS: Readonly<Record<MotivoAclaracion, string>> = {
  RETRASO: "Taking too long",
  NO_RECIBIDO: "Settled but not received",
  DEVOLUCION: "Came back",
  MONTO_INCORRECTO: "Wrong amount",
  NO_RECONOCIDO: "Not recognized",
  OTRO: "Something else",
};

/** LTOSF art. 23: a clarification is answered within 45 calendar days. */
export const RESPONSE_DAYS = 45;
/** Within this many days of its target date a clarification is flagged as due soon. */
export const DUE_SOON_DAYS = 7;

/** The statuses an operator can move it to (the database's transitions, 0025). Closed ones stay closed. */
export function nextStates(estado: EstadoAclaracion): Exclude<EstadoAclaracion, "ABIERTA">[] {
  if (estado === "ABIERTA") return ["EN_REVISION", "RESUELTA", "RECHAZADA"];
  if (estado === "EN_REVISION") return ["RESUELTA", "RECHAZADA"];
  return [];
}

/** Who approves the client's note of a change: nobody more (an approved text) or a second operator. */
export function waitsForApproval(answer: unknown): answer is CambioPorAprobar {
  return typeof answer === "object" && answer !== null && "nota_por_aprobar" in answer;
}

export const CLAIM_STATE_LABELS: Readonly<Record<EstadoReclamo, string>> = {
  ABIERTO: "Open",
  EN_REVISION: "In review",
  LOCALIZADO: "Found",
  NO_LOCALIZADO: "Not found",
};

export const REMOVAL_SCOPE_LABELS: Readonly<Record<AlcanceRetiro, string>> = {
  TODOS: "Everything: passkeys, authenticator app and recovery codes",
  PASSKEYS: "Passkeys and recovery codes",
  TOTP: "Authenticator app and recovery codes",
};

export const REMOVAL_STATE_LABELS: Readonly<Record<EstadoRetiro, string>> = {
  SOLICITADO: "Waiting for a second operator",
  EN_ESPERA: "Approved: 24-hour wait",
  RECHAZADO: "Not approved",
  CANCELADO: "Cancelled",
  EJECUTADO: "Removed",
};

/** Still open: it can be decided or cancelled. */
export function isOpenRemoval(estado: EstadoRetiro): boolean {
  return estado === "SOLICITADO" || estado === "EN_ESPERA";
}

export function isClosedClarification(estado: EstadoAclaracion): boolean {
  return estado === "RESUELTA" || estado === "RECHAZADA";
}

export interface DueStatus {
  /** Mexico City calendar days to the target date; negative once overdue. */
  days: number;
  overdue: boolean;
  soon: boolean;
  text: string;
}

/** How far the 45-day target date is ("12 days left", "Due today", "Overdue by 3 days"). */
export function dueStatus(venceEn: string, now: Date = new Date()): DueStatus {
  const days = daysToDeadline(venceEn, now);
  const plural = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
  const text = days < 0 ? `Overdue by ${plural(-days)}` : days === 0 ? "Due today" : `${plural(days)} left`;
  return { days, overdue: days < 0, soon: days >= 0 && days <= DUE_SOON_DAYS, text };
}

export interface DeskSummary {
  open: number;
  inReview: number;
  overdue: number;
  dueSoon: number;
}

/** Counts for the desk's header. */
export function deskSummary(
  rows: readonly Pick<AclaracionEnCola, "estado" | "vence_en">[],
  now: Date = new Date(),
): DeskSummary {
  const summary: DeskSummary = { open: 0, inReview: 0, overdue: 0, dueSoon: 0 };
  for (const row of rows) {
    if (row.estado === "ABIERTA") summary.open += 1;
    if (row.estado === "EN_REVISION") summary.inReview += 1;
    const due = dueStatus(row.vence_en, now);
    if (due.overdue) summary.overdue += 1;
    else if (due.soon) summary.dueSoon += 1;
  }
  return summary;
}

/** Who took a step of the staff trail. */
export function clarificationStepActor(paso: Pick<PasoPersonal, "operador_email" | "operador_id" | "rol">): string {
  if (paso.operador_email) return paso.operador_email;
  if (paso.operador_id) return "An operator";
  if (paso.rol === "sc_ifpe") return "Client";
  if (paso.rol === "sc_spei") return "SPEI operations (before the staff trail)";
  return `Database user (${paso.rol})`;
}

/**
 * Starting points for a closing note, in neutral terms the client can read.
 * The operator edits them before sending; each passes `checkClientText`.
 */
export const NOTE_TEMPLATES: Readonly<Record<"RESUELTA" | "RECHAZADA", readonly { label: string; text: string }[]>> = {
  RESUELTA: [
    {
      label: "Credited by the receiving bank",
      text: "The receiving bank confirmed that the transfer was credited to the destination account.",
    },
    {
      label: "Returned and refunded",
      text: "The transfer was returned by the receiving bank and the full amount is back in your account.",
    },
    {
      label: "Corrected",
      text: "We corrected the issue with this transfer and the amount is now reflected in your account.",
    },
  ],
  RECHAZADA: [
    {
      label: "Processed as instructed",
      text: "We reviewed the transfer and it was processed exactly as instructed. Its CEP receipt shows the details.",
    },
    {
      label: "Amount confirmed",
      text: "The receiving bank confirmed that the amount credited matches the amount that was sent.",
    },
    {
      label: "Sent by the client's bank",
      text: "The sending bank confirmed this transfer was sent from an account in your name, as shown on its CEP receipt.",
    },
  ],
};

/**
 * Starting points for a KYC rejection reason: what the client must do next,
 * in neutral terms. The operator edits them before sending.
 */
export const REJECTION_TEMPLATES: readonly { label: string; text: string }[] = [
  {
    label: "Unreadable INE",
    text: "We could not read your INE clearly. Please submit new photos of both sides in good light.",
  },
  {
    label: "Data mismatch",
    text: "The data on your INE does not match the details you entered. Please review them and submit again.",
  },
  {
    label: "Selfie",
    text: "We could not match your selfie to your INE photo. Please take a new selfie facing the camera in good light.",
  },
];
