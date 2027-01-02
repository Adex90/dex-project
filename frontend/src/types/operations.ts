/**
 * Wire types of the operations console (`/admin/operaciones`; migration 0032;
 * backend/src/routes/operaciones.rs). Like the compliance console, the
 * operator API keeps the backend's Spanish field names. Operators only: every
 * route answers 403 to any other role, and none of them carries the
 * compliance determination (risk level, the compliance PEP flag, alerts).
 *
 * - `GET /api/v1/operaciones/kyc/pendientes`: KYC files in review, oldest
 *   submission first (`ExpedienteEnRevision[]`).
 * - `GET /api/v1/operaciones/kyc/{cliente_id}`: one file for the decision
 *   (`CasoKyc`).
 * - `POST /api/v1/operaciones/kyc/{cliente_id}`: the decision
 *   (`DictamenKycInput`).
 * - `GET /api/v1/operaciones/spei/aclaraciones`: active SPEI clarifications,
 *   oldest first (`AclaracionEnCola[]`).
 * - `GET /api/v1/operaciones/spei/aclaraciones/{id}`: one, open or closed,
 *   with its transfer and the staff trail (`CasoAclaracion`).
 * - `POST /api/v1/operaciones/spei/aclaraciones/{id}`: a status change
 *   (`CambioAclaracionInput`).
 * - `GET /api/v1/operaciones/depositos`: the SPEI payments entered by hand, the
 *   ones waiting for another operator first (`PagoCapturado[]`; migration 0041).
 * - `POST /api/v1/operaciones/depositos`: enters one (`CapturaInput`).
 * - `POST /api/v1/operaciones/depositos/{id}`: approves, rejects or cancels it
 *   (`DecisionCapturaInput`).
 */

import type {
  Decimal,
  DetalleKyc,
  EstadoKyc,
  EstatusKyc,
  ExpedienteKyc,
  IsoDateTime,
  NivelRiesgo,
  ResultadoKyc,
  TipoPersona,
  Uuid,
} from "@/lib/api/types";

import type { TrackedTransfer } from "./transfers";

// -----------------------------------------------------------------------------
// KYC files
// -----------------------------------------------------------------------------

/** A file in the review queue, with the provider's result for the submission in review. */
export interface ExpedienteEnRevision extends ExpedienteKyc {
  email: string;
  /** Null when the provider has not answered yet. */
  resultado: ResultadoKyc | null;
  /** Decimal string ("0.7800"); null without a comparable face. */
  score_similitud: Decimal | null;
  prueba_vida_exitosa: boolean | null;
  documento_valido: boolean | null;
  coincide_identidad: boolean | null;
  detalles_fallo: DetalleKyc[] | null;
  evaluado_en: IsoDateTime | null;
}

/** The decision thresholds (`kyc.parametros`). */
export interface UmbralesKyc {
  /** Similarity that verifies a file with no human involved. */
  umbral_score_minimo: Decimal;
  /** The lowest similarity an operator may verify; below it, nobody can. */
  umbral_revision: Decimal;
  max_intentos: number;
}

/** One answer of the biometric provider (no evidence, signature or raw payload). */
export interface ResultadoBiometrico {
  verificacion_id: Uuid;
  proveedor: string;
  referencia_proveedor: string | null;
  score_similitud: Decimal | null;
  prueba_vida_exitosa: boolean;
  documento_valido: boolean;
  /** What the provider read on the INE: the database compares it with the declared identity. */
  curp_ocr: string | null;
  clave_elector_ocr: string | null;
  coincide_identidad: boolean;
  resultado: ResultadoKyc;
  umbral_aplicado: Decimal;
  umbral_revision_aplicado: Decimal;
  evaluado_en: IsoDateTime;
  /** Spanish findings (errors reject, warnings send to review). */
  detalles_fallo: DetalleKyc[];
  /** The submission on file: the one a decision applies to. */
  en_curso: boolean;
}

/** One step of the file (`kyc.kyc_historial`, written by the database). */
export interface PasoKyc {
  estado_anterior: EstadoKyc | null;
  estado_nuevo: EstadoKyc;
  verificacion_id: Uuid | null;
  intentos: number;
  /** sc_kyc (the client), sc_kyc_verificador (the provider or an operator) or a database user. */
  rol: string;
  /** The operator who decided; null for the client and the provider. */
  operador_id: Uuid | null;
  operador_email: string | null;
  motivo: string | null;
  ocurrido_en: IsoDateTime;
}

/**
 * The file for the decision: the declared identity (CURP, RFC, INE, address),
 * the client's own declarations (occupation, source of funds and their PEP
 * declaration), the agreements, every provider result (newest first) and the
 * history (oldest first).
 */
export interface CasoKyc extends ExpedienteKyc {
  email: string;
  tipo_persona: TipoPersona;
  /** The account status: mirrors the file, except SUSPENDIDO. */
  estatus_cliente: EstatusKyc;
  nivel_cuenta: number;
  umbrales: UmbralesKyc;
  resultados: ResultadoBiometrico[];
  historial: PasoKyc[];
}

/**
 * Body of the decision. Approving names the submission reviewed
 * (`verificacion_id`: if the client submitted again meanwhile, the API answers
 * 409 KYC_DICTAMEN_DESACTUALIZADO) and the onboarding risk tier; rejecting
 * gives the client a reason (they read it).
 */
export type DictamenKycInput =
  | { estatus_kyc: "VERIFICADO"; verificacion_id: Uuid; nivel_riesgo_pld: NivelRiesgo }
  | { estatus_kyc: "RECHAZADO"; motivo: string };

// -----------------------------------------------------------------------------
// SPEI clarifications
// -----------------------------------------------------------------------------

export type EstadoAclaracion = "ABIERTA" | "EN_REVISION" | "RESUELTA" | "RECHAZADA";

/** Why the client opened it (the database's codes for the client's `reason`). */
export type MotivoAclaracion = "RETRASO" | "NO_RECIBIDO" | "DEVOLUCION" | "MONTO_INCORRECTO" | "NO_RECONOCIDO" | "OTRO";

/** A clarification in the desk's queue. */
export interface AclaracionEnCola {
  id: Uuid;
  cliente_id: Uuid;
  /** The client's case number. */
  numero: number;
  spei_outbound_id: Uuid | null;
  spei_inbound_id: Uuid | null;
  /** The SPEI clave de rastreo. */
  clave_rastreo: string;
  motivo: MotivoAclaracion;
  /** What the client wrote (required with OTRO). */
  descripcion: string | null;
  estado: EstadoAclaracion;
  /** The note the client reads once it is closed. */
  nota_resolucion: string | null;
  creada_en: IsoDateTime;
  actualizada_en: IsoDateTime;
  cerrada_en: IsoDateTime | null;
  /** MXN of the transfer. */
  monto: Decimal;
  /** SALIENTE: an order of the client; ENTRANTE: a transfer they received. */
  direccion: "SALIENTE" | "ENTRANTE";
  cliente_nombre: string;
  cliente_email: string;
  /** The operator who put it in review (the staff trail). */
  revisada_por: Uuid | null;
  revisada_por_email: string | null;
  /** 45 calendar days after it was opened (LTOSF art. 23). */
  vence_en: IsoDateTime;
}

/** One step of the staff trail (`ifpe.aclaraciones_pasos`, immutable). */
export interface PasoPersonal {
  /** Null on the step that opened it. */
  estado_anterior: EstadoAclaracion | null;
  estado_nuevo: EstadoAclaracion;
  /** The note for the client after the step. */
  nota: string | null;
  /** Null when the client opened it, for the schema owner, or before migration 0032. */
  operador_id: Uuid | null;
  operador_email: string | null;
  /** sc_ifpe (the client), sc_spei (an operator) or a database user. */
  rol: string;
  ocurrido_en: IsoDateTime;
}

/** One clarification, with the transfer exactly as its client sees it and the staff trail. */
export interface CasoAclaracion extends AclaracionEnCola {
  transferencia: TrackedTransfer;
  pasos: PasoPersonal[];
}

/** Body of a status change. Closing it takes a note for the client (10 to 500 characters). */
export interface CambioAclaracionInput {
  estado: Exclude<EstadoAclaracion, "ABIERTA">;
  nota?: string;
}

// -----------------------------------------------------------------------------
// SPEI payments entered by hand (0041)
// -----------------------------------------------------------------------------

export type EstadoCaptura = "PENDIENTE" | "APROBADA" | "RECHAZADA" | "CANCELADA";

/** A SPEI payment an operator entered: another one approves it, and only then does the balance change. */
export interface PagoCapturado {
  id: Uuid;
  /** The sending bank's SPEI participant code (5 digits). */
  institucion_emisora: string;
  clave_rastreo: string;
  /** SPEI operation day (YYYY-MM-DD). */
  fecha_operacion: string;
  receptor_clabe: string;
  cuenta_id: Uuid;
  monto: Decimal;
  concepto: string | null;
  /** The earlier, similar payment it was declared different from, and why. */
  distinto_de_tx: Uuid | null;
  motivo_distinto: string | null;
  solicitada_por: Uuid;
  solicitada_en: IsoDateTime;
  estado: EstadoCaptura;
  decidida_por: Uuid | null;
  decidida_en: IsoDateTime | null;
  motivo_rechazo: string | null;
  spei_inbound_id: Uuid | null;
  cliente_nombre: string;
  solicitada_por_email: string;
  decidida_por_email: string | null;
  /** Entered by the operator reading it: they can cancel it, not approve it. */
  propia: boolean;
  /** The provider reported the same payment meanwhile: it can no longer be approved. */
  ya_registrado: boolean;
}

export interface CapturaInput {
  clabe: string;
  monto: Decimal;
  banco_emisor: string;
  fecha_operacion: string;
  clave_rastreo: string;
  concepto: string | null;
  distinto_de?: Uuid;
  motivo?: string;
}

export type DecisionCapturaInput = { decision: "APROBAR" | "CANCELAR" } | { decision: "RECHAZAR"; motivo: string };

/** `solicitud` is null when the payment was already registered. */
export interface ResultadoCaptura {
  solicitud: Pick<PagoCapturado, "id" | "estado"> | null;
  idempotente: boolean;
}
