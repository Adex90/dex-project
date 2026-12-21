/*
 * A company's beneficial owners (beneficiarios controladores, migration 0037):
 * the individuals who own the company, directly or indirectly, or control it
 * by other means. Registered from the company's own sign-in or its treasury
 * admin's, with a fresh check (step-up); removing one records the removal,
 * nothing is deleted. The backend repeats every rule
 * (backend/src/kyc/controladores.rs); these give the same answer sooner.
 */

import type {
  BeneficiarioControlador,
  DocumentoIdentidad,
  MecanismoControl,
  SolicitudBeneficiarioControlador,
  TipoParticipacion,
} from "./api/types.ts";
import { parseCurp, validateRfc } from "./kyc.ts";
import type { StepUpRequest } from "../types/step-up.ts";

export const MECHANISMS: readonly MecanismoControl[] = ["PROPIEDAD", "DERECHOS_DE_VOTO", "DESIGNACION_ADMINISTRACION", "OTRO"];

export const MECHANISM_LABELS: Readonly<Record<MecanismoControl, string>> = {
  PROPIEDAD: "Ownership of the capital",
  DERECHOS_DE_VOTO: "Voting rights",
  DESIGNACION_ADMINISTRACION: "Appoints the board or management",
  OTRO: "Other means (described)",
};

export const PARTICIPATION_LABELS: Readonly<Record<TipoParticipacion, string>> = {
  DIRECTA: "Direct",
  INDIRECTA: "Indirect (through other entities)",
};

export const DOCUMENTS: readonly DocumentoIdentidad[] = [
  "INE",
  "PASAPORTE",
  "CEDULA_PROFESIONAL",
  "TARJETA_RESIDENCIA",
  "OTRO",
];

export const DOCUMENT_LABELS: Readonly<Record<DocumentoIdentidad, string>> = {
  INE: "INE voter card",
  PASAPORTE: "Passport",
  CEDULA_PROFESIONAL: "Professional license",
  TARJETA_RESIDENCIA: "Residence card",
  OTRO: "Other official ID",
};

/** What the form holds while typing. */
export interface OwnerDraft {
  fullName: string;
  curp: string;
  rfc: string;
  nationality: string;
  participation: TipoParticipacion;
  percent: string;
  mechanism: MecanismoControl;
  description: string;
  documentType: DocumentoIdentidad;
  documentNumber: string;
}

export const EMPTY_OWNER: OwnerDraft = {
  fullName: "",
  curp: "",
  rfc: "",
  nationality: "MX",
  participation: "DIRECTA",
  percent: "",
  mechanism: "PROPIEDAD",
  description: "",
  documentType: "INE",
  documentNumber: "",
};

export type OwnerField = "fullName" | "curp" | "rfc" | "nationality" | "percent" | "description" | "documentNumber";

export interface OwnerCheck {
  errors: Partial<Record<OwnerField, string>>;
  /** The body of the POST, once nothing is wrong. */
  input: SolicitudBeneficiarioControlador | null;
}

const PERCENT = /^(100(\.0{1,2})?|[0-9]{1,2}(\.[0-9]{1,2})?)$/;
const COUNTRY = /^[A-Z]{2}$/;
const DOCUMENT = /^[A-Z0-9-]{3,40}$/;

function cents(value: string): number {
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/** The draft against the rules of the table and the ownership already declared (`currentPercent`). */
export function checkOwner(draft: OwnerDraft, currentPercent: string): OwnerCheck {
  const errors: Partial<Record<OwnerField, string>> = {};
  const fullName = draft.fullName.trim().split(/\s+/).join(" ");
  if ([...fullName].length < 3 || [...fullName].length > 200) {
    errors.fullName = "Their full name, as on their ID (3 to 200 characters).";
  }
  const nationality = draft.nationality.trim().toUpperCase();
  if (!COUNTRY.test(nationality)) errors.nationality = "The two-letter country code (ISO 3166-1), e.g. MX or US.";
  let curp: string | null = null;
  if (draft.curp.trim()) {
    const parsed = parseCurp(draft.curp);
    if (parsed.ok) curp = parsed.value.curp;
    else errors.curp = parsed.error;
  } else if (nationality === "MX") {
    errors.curp = "A Mexican national's CURP is required.";
  }
  let rfc: string | null = null;
  if (draft.rfc.trim()) {
    const parsed = validateRfc(draft.rfc);
    if (parsed.ok) rfc = parsed.value;
    else errors.rfc = parsed.error;
  }
  const percent = draft.percent.trim();
  if (!PERCENT.test(percent)) {
    errors.percent = "A percentage from 0 to 100, with up to two decimals.";
  } else if (draft.mechanism === "PROPIEDAD" && cents(percent) === 0) {
    errors.percent = "An owner of the capital holds more than 0%.";
  } else if (cents(currentPercent) + cents(percent) > 10000) {
    const left = (10000 - cents(currentPercent)) / 100;
    errors.percent = `The declared ownership would exceed 100%: at most ${left.toFixed(2)}% is left.`;
  }
  const description = draft.description.trim().split(/\s+/).join(" ");
  if (draft.mechanism === "OTRO" && [...description].length < 3) {
    errors.description = "Describe how they control the company.";
  } else if ([...description].length > 300) {
    errors.description = "Up to 300 characters.";
  }
  const documentNumber = draft.documentNumber.trim().toUpperCase();
  if (!DOCUMENT.test(documentNumber)) errors.documentNumber = "3 to 40 letters, digits or dashes.";
  if (Object.keys(errors).length > 0) return { errors, input: null };
  return {
    errors,
    input: {
      nombre_completo: fullName,
      curp,
      rfc,
      nacionalidad: nationality,
      tipo_participacion: draft.participation,
      porcentaje_participacion: percent,
      mecanismo_control: draft.mechanism,
      descripcion_control: description || null,
      documento_tipo: draft.documentType,
      documento_numero: documentNumber,
    },
  };
}

/** A removal's reason, as the backend takes it (3 to 300 characters). */
export function checkReason(reason: string): string | null {
  const length = [...reason.trim()].length;
  return length < 3 || length > 300 ? "Say why they no longer qualify (3 to 300 characters)." : null;
}

/** "60.00%, ownership of the capital (direct)". */
export function ownerSummary(owner: Pick<BeneficiarioControlador, "porcentaje_participacion" | "mecanismo_control" | "tipo_participacion">): string {
  return `${owner.porcentaje_participacion}%, ${MECHANISM_LABELS[owner.mecanismo_control].toLowerCase()} (${PARTICIPATION_LABELS[owner.tipo_participacion].toLowerCase()})`;
}

/** Who registered a row, as the company reads it. */
export function registrantLabel(r: BeneficiarioControlador["registrado_por"]): string {
  switch (r.tipo) {
    case "EMPRESA":
      return "the company";
    case "PERSONA":
      return r.email ?? "a treasury admin";
    case "MESA":
      return "our KYC desk";
  }
}

export function addOwnerCheck(name: string, percent: string): StepUpRequest {
  return {
    action: `Register ${name} as a beneficial owner`,
    detail: `${percent}% declared`,
    cancelled: "Not confirmed: nothing was registered.",
  };
}

export function removeOwnerCheck(name: string): StepUpRequest {
  return {
    action: `Remove ${name} as a beneficial owner`,
    detail: "The removal stays on record",
    cancelled: "Not confirmed: they stay registered.",
  };
}
