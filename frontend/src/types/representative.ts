/**
 * A company's documents and the change of its legal representative (migration
 * 0039, backend/src/kyc/representante.rs). A document is its metadata, never
 * the file: this system has nowhere to keep files yet.
 */
import type { IsoDateTime, Uuid } from "../lib/api/types.ts";

export type DocumentKind =
  | "ACTA_CONSTITUTIVA"
  | "PODER_NOTARIAL"
  | "IDENTIFICACION"
  | "CONSTANCIA_FISCAL"
  | "COMPROBANTE_DOMICILIO"
  | "OTRO";

export interface CompanyDocumentInput {
  tipo: DocumentKind;
  nombre_archivo: string;
  mime: string;
  tamano_bytes: number;
  sha256: string;
}

export interface CompanyDocument extends CompanyDocumentInput {
  id: Uuid;
  beneficiario_id: Uuid | null;
  registrado_por_email: string;
  registrado_en: IsoDateTime;
}

export type RepresentativeChangeState =
  | "SOLICITADA"
  | "REVISADA"
  | "EJECUTADA"
  | "RECHAZADA"
  | "DECLINADA"
  | "CANCELADA"
  | "VENCIDA";

export interface RepresentativeChangeInput {
  /** The email of their own individual account. */
  email: string;
  poder_numero_escritura: string;
  poder_fecha: string;
  documento_poder_id: Uuid;
}

export interface Person {
  email: string;
  /** Empty for the company until the person accepts. */
  nombre: string;
}

export interface AuditStep {
  paso: string;
  /** Who took it; null outside the console when it was the KYC desk. */
  persona: string | null;
  ocurrido_en: IsoDateTime;
}

export interface RepresentativeChange {
  id: Uuid;
  empresa_id: Uuid;
  razon_social: string;
  rfc: string;
  estado: RepresentativeChangeState;
  anterior: Person;
  poder_anterior_numero: string;
  poder_anterior_fecha: string;
  nuevo: Person;
  nuevo_verificado: boolean;
  poder_numero_escritura: string;
  poder_fecha: string;
  documento: CompanyDocument;
  /** SHA-256 of what was asked: staff decide on the one on their screen. */
  huella: string;
  solicitada_en: IsoDateTime;
  expira_en: IsoDateTime;
  aceptada_en: IsoDateTime | null;
  revisada_en: IsoDateTime | null;
  cerrada_en: IsoDateTime | null;
  motivo: string | null;
  pasos: AuditStep[];
  puede_revisar: boolean;
  puede_aprobar: boolean;
}
