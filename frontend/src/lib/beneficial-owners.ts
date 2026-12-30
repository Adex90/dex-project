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
import { t } from "./i18n/index.ts";

export const MECHANISMS: readonly MecanismoControl[] = ["PROPIEDAD", "DERECHOS_DE_VOTO", "DESIGNACION_ADMINISTRACION", "OTRO"];

export const MECHANISM_LABELS: Readonly<Record<MecanismoControl, string>> = {
  PROPIEDAD: t("owners.ownership_of_the_capital"),
  DERECHOS_DE_VOTO: t("owners.voting_rights"),
  DESIGNACION_ADMINISTRACION: t("owners.appoints_the_board_or_management"),
  OTRO: t("owners.other_means_described"),
};

export const PARTICIPATION_LABELS: Readonly<Record<TipoParticipacion, string>> = {
  DIRECTA: t("owners.direct"),
  INDIRECTA: t("owners.indirect_through_other_entities"),
};

export const DOCUMENTS: readonly DocumentoIdentidad[] = [
  "INE",
  "PASAPORTE",
  "CEDULA_PROFESIONAL",
  "TARJETA_RESIDENCIA",
  "OTRO",
];

export const DOCUMENT_LABELS: Readonly<Record<DocumentoIdentidad, string>> = {
  INE: t("owners.ine_voter_card"),
  PASAPORTE: t("owners.passport"),
  CEDULA_PROFESIONAL: t("owners.professional_license"),
  TARJETA_RESIDENCIA: t("owners.residence_card"),
  OTRO: t("owners.other_official_id"),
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
    errors.fullName = t("owners.their_full_name_as_on_their");
  }
  const nationality = draft.nationality.trim().toUpperCase();
  if (!COUNTRY.test(nationality)) errors.nationality = t("owners.the_two_letter_country_code_iso");
  let curp: string | null = null;
  if (draft.curp.trim()) {
    const parsed = parseCurp(draft.curp);
    if (parsed.ok) curp = parsed.value.curp;
    else errors.curp = parsed.error;
  } else if (nationality === "MX") {
    errors.curp = t("owners.a_mexican_national_s_curp_is");
  }
  let rfc: string | null = null;
  if (draft.rfc.trim()) {
    const parsed = validateRfc(draft.rfc);
    if (parsed.ok) rfc = parsed.value;
    else errors.rfc = parsed.error;
  }
  const percent = draft.percent.trim();
  if (!PERCENT.test(percent)) {
    errors.percent = t("owners.a_percentage_from_0_to_100");
  } else if (draft.mechanism === "PROPIEDAD" && cents(percent) === 0) {
    errors.percent = t("owners.an_owner_of_the_capital_holds");
  } else if (cents(currentPercent) + cents(percent) > 10000) {
    const left = (10000 - cents(currentPercent)) / 100;
    errors.percent = t("owners.the_declared_ownership_would_exceed_100", { value: left.toFixed(2) });
  }
  const description = draft.description.trim().split(/\s+/).join(" ");
  if (draft.mechanism === "OTRO" && [...description].length < 3) {
    errors.description = t("owners.describe_how_they_control_the_company");
  } else if ([...description].length > 300) {
    errors.description = t("owners.up_to_300_characters");
  }
  const documentNumber = draft.documentNumber.trim().toUpperCase();
  if (!DOCUMENT.test(documentNumber)) errors.documentNumber = t("owners.3_to_40_letters_digits_or");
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
  return length < 3 || length > 300 ? t("owners.say_why_they_no_longer_qualify") : null;
}

/** "60.00%, ownership of the capital (direct)". */
export function ownerSummary(owner: Pick<BeneficiarioControlador, "porcentaje_participacion" | "mecanismo_control" | "tipo_participacion">): string {
  return `${owner.porcentaje_participacion}%, ${MECHANISM_LABELS[owner.mecanismo_control].toLowerCase()} (${PARTICIPATION_LABELS[owner.tipo_participacion].toLowerCase()})`;
}

/** Who registered a row, as the company reads it. */
export function registrantLabel(r: BeneficiarioControlador["registrado_por"]): string {
  switch (r.tipo) {
    case "EMPRESA":
      return t("owners.the_company");
    case "PERSONA":
      return r.email ?? t("owners.a_treasury_admin");
    case "MESA":
      return t("owners.our_kyc_desk");
  }
}

export function addOwnerCheck(name: string, percent: string): StepUpRequest {
  return {
    action: t("owners.register_as_a_beneficial_owner", { name }),
    detail: t("owners.declared", { participacion_vigente: percent }),
    cancelled: t("owners.not_confirmed_nothing_was_registered"),
  };
}

export function removeOwnerCheck(name: string): StepUpRequest {
  return {
    action: t("owners.remove_as_a_beneficial_owner", { name }),
    detail: t("owners.the_removal_stays_on_record"),
    cancelled: t("owners.not_confirmed_they_stay_registered"),
  };
}
