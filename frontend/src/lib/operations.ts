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
  CasoKyc,
  EstadoAclaracion,
  MotivoAclaracion,
  PasoKyc,
  PasoPersonal,
  ResultadoBiometrico,
  UmbralesKyc,
} from "../types/operations.ts";
import { t } from "./i18n/index.ts";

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
    return t("ops.the_client_reads_this_text_remove", { list });
  }
  if (check.tooLong) return t("ops.use_at_most_characters", { CLIENT_TEXT_MAX });
  if (check.tooShort) return t("ops.write_at_least_characters", { CLIENT_TEXT_MIN });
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
  KYC_MOTIVO: t("ops.the_client_reads_this_reason_it"),
  KYC_DICTAMEN_DESACTUALIZADO:
    t("ops.the_client_sent_a_new_submission"),
  KYC_TRANSICION: t("ops.this_file_is_no_longer_in"),
  KYC_EVIDENCIA_INSUFICIENTE:
    t("ops.the_provider_s_result_does_not"),
  KYC_SIN_EVIDENCIA: t("ops.there_is_no_provider_result_for"),
  KYC_AUTODICTAMEN: t("ops.you_cannot_decide_on_your_own"),
  KYC_OPERADOR_INVALIDO: t("ops.only_operators_can_decide_on_kyc"),
  ACLARACION_NOTA: t("ops.the_client_reads_this_note_it"),
  ACLARACION_TRANSICION: t("ops.that_change_is_not_available_in"),
  ACLARACION_CERRADA: t("ops.this_clarification_is_already_closed_it"),
  LINGOTE_DUPLICADO: t("ops.a_bar_in_this_batch_is"),
  LINGOTE_FUERA_DE_CUSTODIA: t("ops.one_of_those_bars_is_no"),
  LINGOTES_RESPALDO_100: t("ops.those_bars_cannot_leave_the_ones"),
  INVENTARIO_NO_CUADRA:
    t("ops.the_number_of_bars_the_weight"),
  CONSTANCIA_DUPLICADA: t("ops.this_trust_already_has_an_attestation"),
  FIDEICOMISO_DE_DEMOSTRACION: t("ops.demo_and_live_gold_cannot_be"),
  FIDEICOMISO_INACTIVO: t("ops.this_trust_is_not_active_it"),
  NO_ENCONTRADO: t("ops.that_record_was_not_found_it"),
  // SPEI payments entered by hand (0041).
  DEPOSITO_CUATRO_OJOS: t("ops.cap_error_four_eyes"),
  DEPOSITO_NO_PENDIENTE: t("ops.cap_error_decided"),
  DEPOSITO_YA_SOLICITADO: t("ops.cap_error_already_entered"),
  DEPOSITO_PROPIO: t("ops.cap_error_own_account"),
  SPEI_YA_REGISTRADO: t("ops.cap_error_already_registered"),
  SPEI_POSIBLE_DUPLICADO: t("ops.cap_error_possible_duplicate"),
  SPEI_IDENTIDAD_REUTILIZADA: t("ops.cap_error_other_data"),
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
  PENDIENTE: t("ops.pending"),
  EN_REVISION: t("ops.in_review"),
  VERIFICADO: t("ops.verified"),
  RECHAZADO: t("ops.rejected"),
};

export const PROVIDER_RESULT_LABELS: Readonly<Record<ResultadoKyc, string>> = {
  APROBADO: t("ops.passed"),
  REVISION: t("ops.needs_review"),
  RECHAZADO: t("ops.failed"),
};

export const RISK_TIER_LABELS: Readonly<Record<NivelRiesgo, string>> = { BAJO: t("ops.low"), MEDIO: t("ops.medium"), ALTO: t("ops.high") };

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
    return [t("ops.only_a_file_in_review_can", { toLowerCase: KYC_STATE_LABELS[caso.estado_kyc].toLowerCase() })];
  const result = currentResult(caso);
  if (!result) return [t("ops.the_provider_has_not_returned_a")];
  const blockers: string[] = [];
  if (!result.prueba_vida_exitosa) blockers.push(t("ops.the_liveness_check_failed"));
  if (!result.documento_valido) blockers.push(t("ops.the_provider_did_not_accept_the"));
  if (!result.coincide_identidad) blockers.push(t("ops.the_provider_could_not_match_the"));
  if (result.curp_ocr !== caso.curp) {
    blockers.push(
      t("ops.the_curp_read_from_the_ine", { value: result.curp_ocr ?? "none", value2: caso.curp ?? "none" }),
    );
  }
  if (result.clave_elector_ocr !== caso.ine_clave_elector) {
    blockers.push(
      t("ops.the_voter_key_read_from_the", { value: result.clave_elector_ocr ?? "none", value2: caso.ine_clave_elector ?? "none" }),
    );
  }
  if (scoreBand(result.score_similitud, caso.umbrales) === "below" || result.score_similitud === null) {
    blockers.push(
      t("ops.face_similarity_is_below_the_review", { score_similitud: formatScore(result.score_similitud), umbral_revision: formatScore(caso.umbrales.umbral_revision) }),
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
  if (paso.operador_id) return t("ops.an_operator");
  if (paso.rol === "sc_kyc") return t("ops.client");
  if (paso.rol === "sc_kyc_verificador") return t("ops.verification_provider");
  return t("ops.database_user", { rol: paso.rol });
}

// -----------------------------------------------------------------------------
// SPEI clarifications
// -----------------------------------------------------------------------------

export const CLARIFICATION_STATE_LABELS: Readonly<Record<EstadoAclaracion, string>> = {
  ABIERTA: t("ops.open_state"),
  EN_REVISION: t("ops.in_review"),
  RESUELTA: t("ops.resolved"),
  RECHAZADA: t("ops.declined"),
};

/** The client's reason, as the operator reads it. */
export const MOTIVO_LABELS: Readonly<Record<MotivoAclaracion, string>> = {
  RETRASO: t("ops.taking_too_long"),
  NO_RECIBIDO: t("ops.settled_but_not_received"),
  DEVOLUCION: t("ops.came_back"),
  MONTO_INCORRECTO: t("ops.wrong_amount"),
  NO_RECONOCIDO: t("ops.not_recognized"),
  OTRO: t("ops.something_else"),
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
  const plural = (n: number) => (n === 1 ? t("ops.days_one") : t("ops.days_many", { n: n }));
  const text = days < 0 ? t("ops.overdue_by", { value: plural(-days) }) : days === 0 ? t("ops.due_today") : t("ops.left", { days: plural(days) });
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
  if (paso.operador_id) return t("ops.an_operator");
  if (paso.rol === "sc_ifpe") return t("ops.client");
  if (paso.rol === "sc_spei") return t("ops.spei_operations_before_the_staff_trail");
  return t("ops.database_user", { rol: paso.rol });
}

/**
 * Starting points for a closing note, in neutral terms the client can read.
 * The operator edits them before sending; each passes `checkClientText`.
 */
export const NOTE_TEMPLATES: Readonly<Record<"RESUELTA" | "RECHAZADA", readonly { label: string; text: string }[]>> = {
  RESUELTA: [
    {
      label: t("ops.credited_by_the_receiving_bank"),
      text: t("ops.the_receiving_bank_confirmed_that_the"),
    },
    {
      label: t("ops.returned_and_refunded"),
      text: t("ops.the_transfer_was_returned_by_the"),
    },
    {
      label: t("ops.corrected"),
      text: t("ops.we_corrected_the_issue_with_this"),
    },
  ],
  RECHAZADA: [
    {
      label: t("ops.processed_as_instructed"),
      text: t("ops.we_reviewed_the_transfer_and_it"),
    },
    {
      label: t("ops.amount_confirmed"),
      text: t("ops.the_receiving_bank_confirmed_that_the_2"),
    },
    {
      label: t("ops.sent_by_the_client_s_bank"),
      text: t("ops.the_sending_bank_confirmed_this_transfer"),
    },
  ],
};

/**
 * Starting points for a KYC rejection reason: what the client must do next,
 * in neutral terms. The operator edits them before sending.
 */
export const REJECTION_TEMPLATES: readonly { label: string; text: string }[] = [
  {
    label: t("ops.unreadable_ine"),
    text: t("ops.we_could_not_read_your_ine"),
  },
  {
    label: t("ops.data_mismatch"),
    text: t("ops.the_data_on_your_ine_does"),
  },
  {
    label: t("ops.selfie"),
    text: t("ops.we_could_not_match_your_selfie"),
  },
];
