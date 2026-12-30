/**
 * Pure helpers of the verification wizard (no React, no DOM), so `node --test`
 * can import them: where to resume, form <-> API mapping, image sizing, the
 * liveness challenges, the declarations of step 3 and the English copy for
 * camera and server errors.
 *
 * The Mexican ID rules themselves live in src/lib/kyc.ts (ported from the
 * backend); this module only adapts them to the wizard's forms.
 */
import type {
  BloqueoKyc,
  DatosPersonalesInput,
  Declaraciones,
  DetalleKyc,
  EstadoKyc,
  ExpedienteKyc,
  OrigenRecursos,
  VistaExpediente,
} from "../../lib/api/types.ts";
import type { CredentialField, CredentialInput, ParsedCurp, ProfileField } from "../../lib/kyc.ts";
import {
  CONTACT_COMPLIANCE,
  KYC_MESSAGES,
  lockMessage,
  describeKycMessage,
  kycMessageInEnglish,
  parseCurp,
  trimWs,
  validateCredential,
} from "../../lib/kyc.ts";
import { t } from "../../lib/i18n/index.ts";

// -----------------------------------------------------------------------------
// Steps
// -----------------------------------------------------------------------------

/** The four steps a customer fills in. */
export type Step = 1 | 2 | 3 | 4;

/** What the wizard shows: a step, or the status page once a verification was submitted. */
export type View = Step | "status";

export interface StepInfo {
  n: Step;
  /** Short label for the progress bar. */
  label: string;
  /** Heading of the step. */
  title: string;
}

export const STEPS: readonly StepInfo[] = [
  { n: 1, label: t("verify.identity"), title: t("verify.personal_and_fiscal_identity") },
  { n: 2, label: t("verify.id_document"), title: t("verify.your_official_id") },
  { n: 3, label: t("verify.step_label_liveness"), title: t("verify.liveness_and_source_of_funds") },
  { n: 4, label: t("verify.step_label_review"), title: t("verify.review_and_sign") },
];

/** What decides which steps are open (see `effectiveStep`). */
export interface RoutingState {
  estado_kyc: EstadoKyc;
  /** Step 1 is saved on the server. */
  profileSaved: boolean;
  /** Both photos of the ID and its details are complete (step 2). */
  ineReady: boolean;
  /** The liveness frames are captured and the declarations are complete (step 3). */
  livenessReady: boolean;
  /** A verification was submitted before: the status page has something to show. */
  hasAttempt: boolean;
}

type ProfileColumns = Pick<ExpedienteKyc, "nombres" | "apellido_paterno" | "curp" | "rfc" | "domicilio">;

/**
 * Step 1 is saved: what POST /kyc/verificar requires before it answers
 * KYC_DATOS_INCOMPLETOS (names, a valid CURP, the RFC and the address).
 * Registration may have stored names, CURP or RFC, but never the address.
 */
export function isProfileSaved(file: ProfileColumns): boolean {
  return Boolean(
    file.nombres &&
      file.apellido_paterno &&
      file.curp &&
      parseCurp(file.curp).ok &&
      file.rfc &&
      file.domicilio?.codigo_postal,
  );
}

/** Where the wizard resumes: step 1 or 2 while PENDIENTE, the status page otherwise. */
export function resumeStep(file: ProfileColumns & Pick<ExpedienteKyc, "estado_kyc">): View {
  if (file.estado_kyc !== "PENDIENTE") return "status";
  return isProfileSaved(file) ? 2 : 1;
}

/**
 * The view actually shown for the one requested: a file that is no longer
 * PENDIENTE only has the status page; each step needs the ones before it
 * (step 2 the saved profile, step 3 the ID, step 4 the liveness frames and
 * the declarations).
 */
export function effectiveStep(requested: View, file: Omit<RoutingState, "hasAttempt">): View {
  if (file.estado_kyc !== "PENDIENTE" || requested === "status") return "status";
  if (requested >= 2 && !file.profileSaved) return 1;
  if (requested >= 3 && !file.ineReady) return 2;
  if (requested === 4 && !file.livenessReady) return 3;
  return requested;
}

/** Views the progress bar lets the customer jump to (besides the current one). */
export function canVisitStep(step: View, file: RoutingState): boolean {
  if (file.estado_kyc !== "PENDIENTE") return step === "status";
  switch (step) {
    case 1:
      return true;
    case 2:
      return file.profileSaved;
    case 3:
      return file.profileSaved && file.ineReady;
    case 4:
      return file.profileSaved && file.ineReady && file.livenessReady;
    case "status":
      return file.hasAttempt;
  }
}

type RetryView = Pick<VistaExpediente, "estado_kyc" | "intentos" | "intentos_restantes"> & {
  bloqueo?: BloqueoKyc | null;
};

/** A verification was submitted and rejected, and the customer may submit again. */
export function canRetry(file: RetryView): boolean {
  return file.estado_kyc === "PENDIENTE" && !file.bloqueo && file.intentos > 0 && file.intentos_restantes > 0;
}

/**
 * The view after POST /kyc/perfil: the saved file plus the view-only fields of
 * the previous one. A CURP lock belongs to the old CURP; the server re-checks
 * the new one on submission.
 */
export function mergeSavedProfile(view: VistaExpediente, saved: ExpedienteKyc): VistaExpediente {
  const bloqueo = view.bloqueo === "IDENTIDAD_BLOQUEADA" && saved.curp !== view.curp ? null : view.bloqueo;
  return {
    ...view,
    ...saved,
    bloqueo,
    intentos_restantes: bloqueo ? 0 : Math.max(0, view.max_intentos - saved.intentos),
  };
}


// -----------------------------------------------------------------------------
// Step 1 form
// -----------------------------------------------------------------------------

export type ProfileForm = Record<ProfileField, string>;

/** Display order of the step 1 fields (also the order of the error summary). */
export const PROFILE_FIELDS: readonly ProfileField[] = [
  "nombres",
  "apellido_paterno",
  "apellido_materno",
  "curp",
  "rfc",
  "calle",
  "numero_exterior",
  "numero_interior",
  "colonia",
  "municipio",
  "estado",
  "codigo_postal",
];

/** DOM id of each step 1 input (stable for e2e tests). */
export const PROFILE_INPUT_IDS: Record<ProfileField, string> = {
  nombres: "nombres",
  apellido_paterno: "apellido-paterno",
  apellido_materno: "apellido-materno",
  curp: "curp",
  rfc: "rfc",
  calle: "calle",
  numero_exterior: "numero-exterior",
  numero_interior: "numero-interior",
  colonia: "colonia",
  municipio: "municipio",
  estado: "estado",
  codigo_postal: "codigo-postal",
};

/** Prefill from the file (registration may already have stored names, CURP and RFC). */
export function profileFormFromFile(file: Partial<ExpedienteKyc> | null): ProfileForm {
  const d = file?.domicilio ?? {};
  return {
    nombres: file?.nombres ?? "",
    apellido_paterno: file?.apellido_paterno ?? "",
    apellido_materno: file?.apellido_materno ?? "",
    curp: file?.curp ?? "",
    rfc: file?.rfc ?? "",
    calle: d.calle ?? "",
    numero_exterior: d.numero_exterior ?? "",
    numero_interior: d.numero_interior ?? "",
    colonia: d.colonia ?? "",
    municipio: d.municipio ?? "",
    estado: d.estado ?? "",
    codigo_postal: d.codigo_postal ?? "",
  };
}

/** The form as the API's input shape (validated and normalized later by `checkProfile`). */
export function profileInputFromForm(form: ProfileForm): DatosPersonalesInput {
  return {
    nombres: form.nombres,
    apellido_paterno: form.apellido_paterno,
    apellido_materno: form.apellido_materno || null,
    curp: form.curp,
    rfc: form.rfc,
    domicilio: {
      calle: form.calle,
      numero_exterior: form.numero_exterior,
      numero_interior: form.numero_interior || null,
      colonia: form.colonia,
      municipio: form.municipio,
      estado: form.estado,
      codigo_postal: form.codigo_postal,
    },
  };
}

/**
 * Field a VALIDACION message of POST /kyc/perfil refers to (the backend
 * stops at the first error), so it can be shown next to the input.
 */
export function profileFieldForMessage(mensaje: string): ProfileField | null {
  const field = /^(nombres|apellido_paterno|apellido_materno|calle|numero_exterior|numero_interior|colonia|municipio|estado)\b/.exec(
    mensaje,
  );
  if (field) return field[1] as ProfileField;
  if (/código postal/i.test(mensaje)) return "codigo_postal";
  if (/\bRFC\b/.test(mensaje)) return "rfc";
  if (/\bCURP\b|entidad de nacimiento|mayores de edad/.test(mensaje)) return "curp";
  return null;
}

/** What to do with an error of POST /kyc/perfil. */
export interface ProfileProblem {
  message: string;
  /** Input the message belongs to. */
  field: ProfileField | null;
  /** The file is no longer editable: reload it (the status page explains why). */
  reload: boolean;
}

/** English copy for the error codes of POST /kyc/perfil; null for codes handled generically. */
export function profileProblem(code: string, mensaje: string): ProfileProblem | null {
  switch (code) {
    case "VALIDACION":
      return { message: kycMessageInEnglish(mensaje) ?? mensaje, field: profileFieldForMessage(mensaje), reload: false };
    case "KYC_MENOR_DE_EDAD":
      return {
        message: t("verify.the_birth_date_in_your_curp", { underage: KYC_MESSAGES.underage }),
        field: "curp",
        reload: false,
      };
    case "KYC_EXPEDIENTE_NO_EDITABLE":
      return {
        message: t("verify.your_details_can_no_longer_be", { value: kycMessageInEnglish(mensaje) ?? "" }).trim(),
        field: null,
        reload: true,
      };
    case "KYC_SOLO_PERSONA_FISICA":
      return { message: MORAL_EXPLANATION, field: null, reload: true };
    case "IDENTIDAD_EN_USO":
      return { message: IDENTITY_IN_USE, field: null, reload: false };
    default:
      return null;
  }
}

export const MORAL_EXPLANATION =
  t("verify.remote_biometric_verification_is_only_for");

export const IDENTITY_IN_USE = t("verify.that_curp_rfc_or_voter_key", { toLowerCase: CONTACT_COMPLIANCE.charAt(0).toLowerCase(), value: CONTACT_COMPLIANCE.slice(1) });

/** After an IDENTIDAD_EN_USO on POST /kyc/verificar: every identical retry counts against the account. */
export const IDENTITY_CONFLICT_RETRY =
  t("verify.correct_your_curp_rfc_or_voter");

/**
 * The identity a submission declares (CURP, RFC and voter key), to tell
 * whether the customer changed anything after an IDENTIDAD_EN_USO.
 */
export function identityKey(curp: string | null | undefined, rfc: string | null | undefined, claveElector: string): string {
  return [curp ?? "", rfc ?? "", trimWs(claveElector).toUpperCase()].join("|");
}

// -----------------------------------------------------------------------------
// Step 2: credential draft
// -----------------------------------------------------------------------------

/** Step 2 as typed and captured (years as text while typing). */
export interface IneDraft {
  /** JPEG data URLs, re-encoded in the browser. */
  frente: string | null;
  reverso: string | null;
  clave_elector: string;
  cic: string;
  identificador_ciudadano: string;
  emision: string;
  vigencia: string;
}

export const EMPTY_INE: IneDraft = {
  frente: null,
  reverso: null,
  clave_elector: "",
  cic: "",
  identificador_ciudadano: "",
  emision: "",
  vigencia: "",
};

/** Prefill after a rejected attempt: the backend keeps the typed credential (never the photos). */
export function ineDraftFromFile(file: Partial<ExpedienteKyc> | null): IneDraft {
  return {
    ...EMPTY_INE,
    clave_elector: file?.ine_clave_elector ?? "",
    cic: file?.ine_cic ?? "",
    identificador_ciudadano: file?.ine_identificador_ciudadano ?? "",
    emision: file?.ine_emision != null ? String(file.ine_emision) : "",
    vigencia: file?.ine_vigencia != null ? String(file.ine_vigencia) : "",
  };
}

export const CREDENTIAL_FIELDS: readonly CredentialField[] = [
  "clave_elector",
  "cic",
  "identificador_ciudadano",
  "emision",
  "vigencia",
];

/** DOM id of each step 2 input (stable for e2e tests). */
export const CREDENTIAL_INPUT_IDS: Record<CredentialField, string> = {
  clave_elector: "clave-elector",
  cic: "cic",
  identificador_ciudadano: "identificador",
  emision: "emision",
  vigencia: "vigencia",
};

export interface CredentialDraftCheck {
  fieldErrors: Partial<Record<CredentialField, string>>;
  /** Non-blocking (e.g. birth state in the voter key differs from the CURP's). */
  warnings: string[];
  /** The typed data for POST /kyc/verificar, when there are no errors. */
  input: CredentialInput | null;
}

const REQUIRED_CREDENTIAL: Record<"clave_elector" | "cic" | "emision" | "vigencia", string> = {
  clave_elector: t("verify.enter_your_voter_key_clave_de"),
  cic: t("verify.enter_the_9_digit_cic_from"),
  emision: t("verify.enter_the_issue_year_emision"),
  vigencia: t("verify.enter_the_expiry_year_vigencia"),
};

const YEAR = /^[0-9]{4}$/;

/**
 * Step 2 fields against the CURP saved in step 1 (`validateCredential`, the
 * backend's ine::validar_credencial), with friendlier messages for empty or
 * partial input.
 */
export function checkCredentialDraft(draft: IneDraft, curp: ParsedCurp, today: string): CredentialDraftCheck {
  const fieldErrors: CredentialDraftCheck["fieldErrors"] = {};
  const year = (value: string) => (YEAR.test(trimWs(value)) ? Number(trimWs(value)) : Number.NaN);
  const input: CredentialInput = {
    clave_elector: trimWs(draft.clave_elector).toUpperCase(),
    cic: trimWs(draft.cic),
    identificador_ciudadano: trimWs(draft.identificador_ciudadano) || null,
    emision: year(draft.emision),
    vigencia: year(draft.vigencia),
  };
  const check = validateCredential(input, curp, today);
  for (const field of CREDENTIAL_FIELDS) {
    const own = check.fieldErrors[field];
    if (own) fieldErrors[field] = own;
  }
  // Empty or partial years: the library would say "Issue year NaN is not valid".
  for (const field of ["emision", "vigencia"] as const) {
    const raw = trimWs(draft[field]);
    if (!raw) fieldErrors[field] = REQUIRED_CREDENTIAL[field];
    else if (!YEAR.test(raw)) fieldErrors[field] = t("verify.enter_a_4_digit_year");
  }
  for (const field of ["clave_elector", "cic"] as const) {
    if (!trimWs(draft[field])) fieldErrors[field] = REQUIRED_CREDENTIAL[field];
  }
  const ok = Object.keys(fieldErrors).length === 0;
  return { fieldErrors, warnings: check.warnings, input: ok ? input : null };
}

/** The voter key's birth date (characters 7-12) for a CURP: "531113". */
export function expectedClaveDate(curp: ParsedCurp): string {
  const f = curp.fechaNacimiento;
  return f.slice(2, 4) + f.slice(5, 7) + f.slice(8, 10);
}

/** Missing or repeated INE photos. */
export function checkIneImages(draft: Pick<IneDraft, "frente" | "reverso">): { frente?: string; reverso?: string } {
  const errors: { frente?: string; reverso?: string } = {};
  if (!draft.frente) errors.frente = t("verify.add_a_photo_of_the_front");
  if (!draft.reverso) errors.reverso = t("verify.add_a_photo_of_the_back");
  else if (draft.frente && draft.frente === draft.reverso) {
    errors.reverso = t("verify.the_back_photo_is_identical_to");
  }
  return errors;
}

// -----------------------------------------------------------------------------
// Images and camera
// -----------------------------------------------------------------------------

/** Longest side of the re-encoded INE photos. */
export const ID_MAX_SIDE = 1600;
/** Longest side of the selfie frames. */
export const SELFIE_MAX_SIDE = 720;
export const JPEG_QUALITY = 0.85;
/** Selfie frames captured while the challenge is shown, and the pause between them. */
export const SELFIE_FRAMES = 4;
export const FRAME_INTERVAL_MS = 700;
/** Files larger than this are refused before decoding (a phone photo is 2-12 MB). */
export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
export const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

/** Size that fits `width` x `height` within `maxSide` keeping the aspect ratio; never upscales. */
export function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } {
  if (!(width > 0 && height > 0 && maxSide > 0)) throw new RangeError("dimensions must be positive");
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Indexes of entries equal to an earlier one (byte-identical frames must be recaptured). */
export function duplicateIndexes(values: readonly string[]): number[] {
  const seen = new Set<string>();
  const dup: number[] = [];
  values.forEach((v, i) => {
    if (seen.has(v)) dup.push(i);
    else seen.add(v);
  });
  return dup;
}

/**
 * Why the camera cannot be used: a DOMException name from getUserMedia
 * ("NotAllowedError", "NotFoundError"...) or one of our own codes:
 * "insecure", "unsupported", "ended" (track stopped), "no-frame",
 * "hidden" (released because the page was hidden).
 */
export type CameraProblem = string;

export interface CameraProblemCopy {
  title: string;
  message: string;
}

/**
 * Guidance for a camera failure. `purpose` "id" can fall back to uploading
 * a photo; the liveness selfie cannot (it must come from a live camera).
 */
export function describeCameraProblem(problem: CameraProblem, purpose: "id" | "selfie"): CameraProblemCopy {
  const fallback = purpose === "id" ? t("verify.you_can_upload_photos_of_your") : "";
  switch (problem) {
    case "insecure":
      return {
        title: t("verify.the_camera_needs_a_secure_connection"),
        message:
          t("verify.browsers_only_allow_the_camera_on") +
          fallback,
      };
    case "unsupported":
      return {
        title: t("verify.this_browser_cannot_use_the_camera"),
        message: t("verify.use_an_up_to_date_version") + fallback,
      };
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return {
        title: t("verify.camera_access_is_blocked"),
        message:
          t("verify.allow_camera_access_for_this_site") +
          fallback,
      };
    case "NotFoundError":
    case "DevicesNotFoundError":
    case "OverconstrainedError":
      return {
        title: t("verify.no_camera_found"),
        message:
          purpose === "id"
            ? t("verify.we_could_not_find_a_camera") + fallback
            : t("verify.we_could_not_find_a_camera_2"),
      };
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return {
        title: t("verify.the_camera_is_busy"),
        message: t("verify.another_app_or_browser_tab_may") + fallback,
      };
    case "hidden":
      return {
        title: t("verify.the_camera_was_turned_off"),
        message: t("verify.the_camera_turns_off_when_you") + fallback,
      };
    case "ended":
      return {
        title: t("verify.the_camera_stopped"),
        message: t("verify.the_camera_was_disconnected_or_its") + fallback,
      };
    case "no-frame":
      return {
        title: t("verify.the_camera_is_not_sending_images"),
        message: t("verify.we_could_not_read_an_image") + fallback,
      };
    default:
      return { title: t("verify.the_camera_could_not_start"), message: t("verify.try_again_or_reload_the_page") + fallback };
  }
}

// -----------------------------------------------------------------------------
// Step 3: liveness challenge
// -----------------------------------------------------------------------------

export interface Challenge {
  /** Sent as `selfie.reto` (informative for the provider and the audit trail). */
  code: string;
  /** Instruction shown to the customer. */
  text: string;
}

export const CHALLENGES: readonly Challenge[] = [
  { code: "PARPADEA_DOS_VECES", text: t("verify.blink_twice") },
  { code: "GIRA_IZQUIERDA", text: t("verify.turn_your_head_slightly_left") },
  { code: "GIRA_DERECHA", text: t("verify.turn_your_head_slightly_right") },
  { code: "SONRIE", text: t("verify.smile") },
  { code: "ASIENTE", text: t("verify.nod_slowly") },
];

/** Challenge for a uniform random number in [0, 1). */
export function pickChallenge(random: number): Challenge {
  const i = Math.min(CHALLENGES.length - 1, Math.max(0, Math.floor(random * CHALLENGES.length)));
  return CHALLENGES[i] ?? { code: "SONRIE", text: t("verify.smile") };
}

/**
 * What the liveness step should offer after an error of POST /kyc/verificar.
 * "identity": the declared identity is in use elsewhere, so edit the CURP,
 * RFC or voter key before retrying.
 */
export type VerificationAction =
  | "status"
  | "profile"
  | "id"
  | "identity"
  | "selfie"
  | "consent"
  | "declarations"
  | "agreements"
  | null;

export interface VerificationProblem {
  message: string;
  action: VerificationAction;
  /** Remote verification cannot be retried now (no more submissions until compliance acts). */
  lock?: boolean;
}

/** English copy and next action for the error codes of POST /kyc/verificar; null for generic codes. */
export function verificationProblem(code: string, mensaje: string): VerificationProblem | null {
  switch (code) {
    case "VALIDACION": {
      if (/ocupacion|origen_recursos|declaraciones/.test(mensaje)) {
        return { message: DECLARATIONS_INVALID, action: "declarations" };
      }
      if (/contratos/.test(mensaje)) return { message: AGREEMENTS_OUTDATED, action: "agreements" };
      const message = kycMessageInEnglish(mensaje) ?? mensaje;
      const selfie = /selfie|cuadros de la cámara|prueba de vida/.test(mensaje) && !/ine\.(frente|reverso)/.test(mensaje);
      return { message, action: selfie ? "selfie" : "id" };
    }
    case "KYC_DECLARACIONES_INCOMPLETAS":
      return { message: DECLARATIONS_INVALID, action: "declarations" };
    case "KYC_SIN_ACEPTACION":
      return {
        message: t("verify.accept_the_account_agreement_the_privacy"),
        action: "agreements",
      };
    case "KYC_CONTRATOS_DESACTUALIZADOS":
      return { message: AGREEMENTS_OUTDATED, action: "agreements" };
    case "KYC_SIN_CONSENTIMIENTO":
      return {
        message: t("verify.to_verify_your_identity_we_need"),
        action: "consent",
      };
    case "KYC_DATOS_INCOMPLETOS":
      return { message: t("verify.first_save_your_personal_details_and"), action: "profile" };
    case "KYC_SIN_INTENTOS":
    case "KYC_IDENTIDAD_BLOQUEADA":
      return {
        message: kycMessageInEnglish(mensaje) ?? t("verify.you_cannot_submit_another_verification_right", { CONTACT_COMPLIANCE }),
        action: "status",
        lock: true,
      };
    case "KYC_EXPEDIENTE_NO_EDITABLE":
      return { message: kycMessageInEnglish(mensaje) ?? t("verify.your_file_can_no_longer_be"), action: "status" };
    case "KYC_SOLO_PERSONA_FISICA":
      return { message: MORAL_EXPLANATION, action: "status" };
    case "IDENTIDAD_EN_USO":
      return { message: `${IDENTITY_IN_USE} ${IDENTITY_CONFLICT_RETRY}`, action: "identity" };
    case "CUERPO_DEMASIADO_GRANDE":
      return { message: KYC_MESSAGES.bodyTooLarge, action: "id" };
    default:
      return null;
  }
}

const DECLARATIONS_INVALID =
  t("verify.complete_your_occupation_the_source_of");
const AGREEMENTS_OUTDATED = t("verify.our_agreements_were_updated_read_them");

// -----------------------------------------------------------------------------
// Step 3: declarations (migration 0017)
// -----------------------------------------------------------------------------

/** The backend's catalog (`kyc.kyc_perfiles.origen_recursos`), in the order offered. */
export const SOURCES_OF_FUNDS: readonly { value: OrigenRecursos; label: string }[] = [
  { value: "SALARIO", label: t("verify.salary_or_wages") },
  { value: "NEGOCIO_PROPIO", label: t("verify.my_own_business") },
  { value: "HONORARIOS", label: t("verify.professional_fees_self_employed") },
  { value: "INVERSIONES", label: t("verify.investment_returns") },
  { value: "PENSION", label: t("verify.pension_or_retirement") },
  { value: "HERENCIA_O_DONACION", label: t("verify.inheritance_or_gift") },
  { value: "VENTA_DE_BIENES", label: t("verify.sale_of_property_or_other_assets") },
  { value: "APOYO_FAMILIAR", label: t("verify.support_from_my_family") },
];

export interface DeclarationsDraft {
  ocupacion: string;
  origen_recursos: OrigenRecursos | "";
  /** null until answered: there is no default answer. */
  declara_pep: boolean | null;
}

export type DeclarationField = keyof DeclarationsDraft;

export const EMPTY_DECLARATIONS: DeclarationsDraft = { ocupacion: "", origen_recursos: "", declara_pep: null };

/** Element ids, to move the focus to a field with a problem. */
export const DECLARATION_INPUT_IDS: Record<DeclarationField, string> = {
  ocupacion: "ocupacion",
  origen_recursos: "origen-recursos",
  declara_pep: "declara-pep-no",
};

/** What a previous submission declared (a retry starts from it). */
export function declarationsFromFile(
  file: Partial<Pick<ExpedienteKyc, "ocupacion" | "origen_recursos" | "declara_pep">> | null,
): DeclarationsDraft {
  return {
    ocupacion: file?.ocupacion ?? "",
    origen_recursos: file?.origen_recursos ?? "",
    declara_pep: file?.declara_pep ?? null,
  };
}

/** The declarations as the API takes them, or why not (the backend's rules: 2 to 120 characters, with letters). */
export function checkDeclarations(draft: DeclarationsDraft): {
  input: Declaraciones | null;
  errors: Partial<Record<DeclarationField, string>>;
} {
  const errors: Partial<Record<DeclarationField, string>> = {};
  const ocupacion = draft.ocupacion.trim().replace(/\s+/g, " ");
  if (ocupacion.length < 2 || !/\p{L}/u.test(ocupacion)) {
    errors.ocupacion = t("verify.tell_us_your_occupation_for_example");
  } else if (ocupacion.length > 120) {
    errors.ocupacion = t("verify.use_at_most_120_characters");
  }
  if (draft.origen_recursos === "") errors.origen_recursos = t("verify.choose_where_the_money_you_will");
  if (draft.declara_pep === null) errors.declara_pep = t("verify.answer_whether_you_are_a_politically");
  if (Object.keys(errors).length > 0 || draft.origen_recursos === "" || draft.declara_pep === null) {
    return { input: null, errors };
  }
  return { input: { ocupacion, origen_recursos: draft.origen_recursos, declara_pep: draft.declara_pep }, errors };
}

export function sourceOfFundsLabel(value: OrigenRecursos | "" | null | undefined): string {
  return SOURCES_OF_FUNDS.find((s) => s.value === value)?.label ?? "—";
}

// -----------------------------------------------------------------------------
// Status page
// -----------------------------------------------------------------------------

/** "0.9300" -> "93.0%"; null or garbage -> null. */
export function formatPercent(decimal: string | null | undefined, digits = 1): string | null {
  if (decimal == null || trimWs(decimal) === "") return null;
  const n = Number(decimal);
  if (!Number.isFinite(n)) return null;
  return `${(n * 100).toFixed(digits)}%`;
}

/** Findings of a result, translated, split into errors (rejection) and warnings (human review). */
export function splitDetails(details: readonly DetalleKyc[] | null | undefined): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const d of details ?? []) {
    (d.tipo === "ERROR" ? errors : warnings).push(describeKycMessage(d.mensaje));
  }
  return { errors, warnings };
}

export type StatusTone = "verified" | "info" | "warning" | "danger";

export const STATUS_TONES: Record<EstadoKyc, StatusTone> = {
  PENDIENTE: "warning",
  EN_REVISION: "info",
  VERIFICADO: "verified",
  RECHAZADO: "danger",
};

/**
 * Headline of the status page. `awaitingProvider`: a submission is in review
 * but its provider result has not arrived yet (202). `suspended`: the client
 * is SUSPENDIDO (its file reads RECHAZADO).
 */
export function statusHeadline(
  file: RetryView,
  context: { awaitingProvider?: boolean; suspended?: boolean } = {},
): {
  title: string;
  body: string;
} {
  if (context.suspended) {
    return {
      title: t("verify.your_account_is_suspended"),
      body: t("verify.operations_on_this_account_are_suspended"),
    };
  }
  if (file.estado_kyc === "EN_REVISION" && context.awaitingProvider) {
    return {
      title: t("verify.we_are_checking_your_photos"),
      body: t("verify.the_verification_provider_is_analyzing_your"),
    };
  }
  switch (file.estado_kyc) {
    case "VERIFICADO":
      return {
        title: t("verify.your_identity_is_verified"),
        body: t("verify.deposits_withdrawals_trading_and_fixed_term"),
      };
    case "EN_REVISION":
      return {
        title: t("verify.a_compliance_analyst_is_reviewing_your"),
        body: t("verify.some_checks_need_a_person_to"),
      };
    case "RECHAZADO":
      return {
        title: t("verify.we_could_not_verify_your_identity"),
        body: t("verify.your_file_was_closed_after_the"),
      };
    case "PENDIENTE":
      if (file.bloqueo) return lockMessage(file.bloqueo);
      return canRetry(file)
        ? {
            title: t("verify.your_last_attempt_was_not_approved"),
            body: t("verify.review_the_reasons_below_and_try", { intentos_restantes: file.intentos_restantes, choice: file.intentos_restantes === 1 ? t("verify.attempt_word") : t("verify.attempts_word") }),
          }
        : {
            title: t("verify.verification_not_completed"),
            body: t("verify.finish_the_steps_to_verify_your"),
          };
  }
}
