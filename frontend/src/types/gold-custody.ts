/**
 * The gold custody tab of the operations console
 * (backend/src/oro/fideicomisos.rs, `/api/v1/operaciones/oro/*`): the trusts,
 * their bars and their fiduciary's attestations, and the check of a change
 * before it is requested. One operator requests it and another one approves it
 * (migration 0039); only then is it registered.
 */
import type { AuditStep, Person } from "./representative.ts";
import type { ConstanciaFiduciaria, Decimal, IsoDateTime, Uuid } from "../lib/api/types.ts";

export interface CustodyConsole {
  /** The API runs with MODO_DEMO: the demo trust is in use. */
  modo_demo: boolean;
  /** Changes are requested and approved here, by two operators (0039). */
  registro_en_consola: boolean;
  clientes_mg: Decimal;
  reserva_100: boolean;
  num_lingotes: number;
  lingotes_mg: Decimal;
  /** SC-POR-v1:lingotes over every bar in custody. */
  hash_inventario: string;
  ultimo_corte: { id: Uuid; creado_en: IsoDateTime; hash_inventario: string; coincide: boolean } | null;
  fideicomisos: CustodyTrust[];
  /** Read-only, newest first. */
  tarifas: CustodyFeeVersion[];
}

export interface CustodyFeeVersion {
  tasa_anual_pb: number;
  vigente_desde: string;
  vigente: boolean;
}

export interface CustodyTrust {
  id: Uuid;
  institucion_fiduciaria: string;
  folio_fideicomiso: string;
  tipo_contrato: string;
  irrevocable: boolean;
  activo: boolean;
  /** Its bars do not exist. */
  es_demostracion: boolean;
  /** The API trades against it (a demo trust only with MODO_DEMO). */
  en_uso: boolean;
  clientes_mg: Decimal;
  num_lingotes: number;
  lingotes_mg: Decimal;
  libre_mg: Decimal;
  hash_inventario: string;
  /** The fiduciary's latest attestation. */
  constancia: ConstanciaFiduciaria | null;
  /** It states what is in custody now; null without one. */
  constancia_coincide: boolean | null;
}

export interface CustodyBar {
  id: Uuid;
  refinador: string;
  numero_serie: string;
  ley: Decimal;
  peso_fino_mg: Decimal;
  /** Staff only: the public list never carries it. */
  ubicacion_boveda: string;
  estado: "EN_CUSTODIA" | "RETIRADO";
  es_demostracion: boolean;
  ingresado_en: IsoDateTime;
  retirado_en: IsoDateTime | null;
  /** In the list the latest reserve cut published. */
  en_ultimo_corte: boolean;
}

export interface CustodyTrustDetail extends CustodyTrust {
  /** In custody first, in the inventory's canonical order. */
  lingotes: CustodyBar[];
  /** Newest first. */
  constancias: ConstanciaFiduciaria[];
}

export interface NewBar {
  numero_serie: string;
  refinador: string;
  ley: string;
  peso_fino_mg: string;
  ubicacion_boveda: string;
}

export interface BarBatchInput {
  lingotes: NewBar[];
  num_lingotes: number;
  peso_fino_total_mg: string;
  hash_inventario: string | null;
}

export interface WithdrawalInput {
  lingotes: Uuid[];
}

export interface AttestationInput {
  fecha_constancia: string;
  num_lingotes: number;
  peso_fino_total_mg: string;
  hash_inventario: string | null;
  documento_sha256: string;
  referencia_documento: string;
}

/** A change that passed every check and is still to be registered. */
export interface CustodyReview {
  registrado: false;
  fideicomiso_id: Uuid;
  institucion_fiduciaria: string;
  folio_fideicomiso: string;
  es_demostracion: boolean;
  num_lingotes: number;
  lingotes_mg: Decimal;
  clientes_mg: Decimal;
  libre_mg: Decimal;
  hash_fideicomiso: string;
  hash_inventario: string;
  /** The statement for the schema owner, for when the console cannot be used (DEPLOYMENT.md §10.11). */
  sentencia: string;
}

/** A change as the API takes it. */
export type CustodyChange =
  | { tipo: "ALTA_LINGOTES"; datos: BarBatchInput }
  | { tipo: "RETIRO_LINGOTES"; datos: WithdrawalInput }
  | { tipo: "CONSTANCIA"; datos: AttestationInput };

export interface CustodyRequestInput {
  cambio: CustodyChange;
  /** The digest the check gave for the inventory once the change is in. */
  hash_inventario: string;
  clave_idempotencia: string;
}

export type CustodyRequestState = "PENDIENTE" | "EJECUTADA" | "RECHAZADA" | "CANCELADA" | "VENCIDA";

/** A change requested by one operator, for another one to decide. */
export interface CustodyRequest {
  id: Uuid;
  fideicomiso_id: Uuid;
  institucion_fiduciaria: string;
  folio_fideicomiso: string;
  es_demostracion: boolean;
  tipo: CustodyChange["tipo"];
  lingotes: Pick<CustodyBar, "numero_serie" | "refinador" | "peso_fino_mg" | "ubicacion_boveda">[];
  peso_fino_total_mg: Decimal;
  constancia: AttestationInput | null;
  hash_inventario: string;
  /** SHA-256 of what is registered: approving sends back the one on screen. */
  huella: string;
  estado: CustodyRequestState;
  creada_por: Person;
  creada_en: IsoDateTime;
  expira_en: IsoDateTime;
  cerrada_por: Person | null;
  cerrada_en: IsoDateTime | null;
  motivo: string | null;
  pasos: AuditStep[];
  puede_decidir: boolean;
  puede_cancelar: boolean;
}
