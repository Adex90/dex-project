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
 */

import type {
  Decimal,
  DeclaracionComplementaria,
  DetalleKyc,
  EstadoDeclaraciones,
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
  /** FALTANTES: verified before these answers were asked for; COMPLEMENTARIAS: given afterwards (0040). */
  declaraciones: EstadoDeclaraciones;
  declaraciones_complementarias: DeclaracionComplementaria | null;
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

/**
 * What the client reads (migration 0040): the code of a text compliance
 * approved, or free text (10 to 500 characters) that a second operator
 * approves before anything changes.
 */
export type NotaParaCliente = { plantilla: string } | { nota: string };

/** Body of a status change. Closing it takes a note for the client. */
export type CambioAclaracionInput = { estado: Exclude<EstadoAclaracion, "ABIERTA"> } & Partial<
  Record<"plantilla" | "nota", string>
>;

/** A text for clients that compliance approved (`ifpe.plantillas_nota`). */
export interface PlantillaNota {
  codigo: string;
  texto: string;
  aprobada_en: IsoDateTime;
}

/** Free text waiting for a second operator. The client does not see it. */
export interface NotaPorAprobar {
  id: Uuid;
  aclaracion_id: Uuid | null;
  reclamo_id: Uuid | null;
  /** The case number. */
  numero: number;
  /** Where the case goes once it is approved. */
  estado_final: Exclude<EstadoAclaracion, "ABIERTA"> | Exclude<EstadoReclamo, "ABIERTO">;
  nota: string;
  /** SHA-256 of what was written: approving names the one on screen. */
  huella: string;
  propuesta_por: string;
  propuesta_en: IsoDateTime;
  /** False for whoever wrote it. */
  puede_aprobar: boolean;
}

/** The answer to a change with free text (202): the case did not move yet. */
export interface CambioPorAprobar {
  nota_por_aprobar: NotaPorAprobar;
}

// -----------------------------------------------------------------------------
// Deposits that never arrived (migration 0040)
// -----------------------------------------------------------------------------

export type EstadoReclamo = "ABIERTO" | "EN_REVISION" | "LOCALIZADO" | "NO_LOCALIZADO";

export interface ReclamoDeposito {
  id: Uuid;
  cliente_id: Uuid;
  cliente_nombre: string;
  cliente_email: string;
  numero: number;
  clave_rastreo: string;
  enviado_el: string;
  monto: Decimal;
  banco_emisor: string;
  estado: EstadoReclamo;
  spei_inbound_id: Uuid | null;
  nota_resolucion: string | null;
  creado_en: IsoDateTime;
  cerrado_en: IsoDateTime | null;
  /** A notice with that tracking key waits in the SPEI review queue. The client is not told. */
  en_cola_de_revision: boolean;
}

export interface CasoReclamo extends ReclamoDeposito {
  /** The client's own deposits with that tracking key and amount. */
  coincidencias: { id: Uuid; estado: "ABONADO" | "DEVUELTO"; monto: Decimal; recibido_en: IsoDateTime }[];
  pasos: {
    estado_anterior: EstadoReclamo | null;
    estado_nuevo: EstadoReclamo;
    nota: string | null;
    operador_email: string | null;
    ocurrido_en: IsoDateTime;
  }[];
}

export type CambioReclamoInput = { estado: Exclude<EstadoReclamo, "ABIERTO">; spei_inbound_id?: Uuid } & Partial<
  Record<"plantilla" | "nota", string>
>;

// -----------------------------------------------------------------------------
// Lost sign-in factors (migration 0040)
// -----------------------------------------------------------------------------

export type AlcanceRetiro = "PASSKEYS" | "TOTP" | "TODOS";
export type EstadoRetiro = "SOLICITADO" | "EN_ESPERA" | "RECHAZADO" | "CANCELADO" | "EJECUTADO";

/** Removing the factors a client lost: one operator asks, another decides, 24 hours pass. */
export interface RetiroFactor {
  id: Uuid;
  cliente_id: Uuid;
  cliente_email: string;
  alcance: AlcanceRetiro;
  /** How their identity was checked. The client never reads it. */
  evidencia: string;
  estado: EstadoRetiro;
  solicitado_por: string;
  solicitado_en: IsoDateTime;
  decidido_por: string | null;
  decidido_en: IsoDateTime | null;
  efectivo_desde: IsoDateTime | null;
  ejecutado_en: IsoDateTime | null;
  cancelado_en: IsoDateTime | null;
  cancelado_por: string | null;
  huella: string;
  puede_decidir: boolean;
}

export interface RetiroFactorInput {
  email: string;
  alcance: AlcanceRetiro;
  evidencia: string;
}
