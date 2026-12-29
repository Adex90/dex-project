/**
 * Companies (personas morales, migration 0036).
 *
 * A company opens its own account (src/app/auth/register) and files its
 * record at /kyc/empresa: its RFC and razón social, the acta constitutiva
 * (the deed, its notary and the notary's state), the folio mercantil, and its
 * legal representative: an individual with their own account, named by its
 * email, and the power of attorney that empowers them. The representative
 * accepts the role from their own session; then the KYC desk verifies the
 * record, which unlocks the company's vault. A verified company delegates
 * roles in its treasury (/empresa/usuarios) to other registered individuals,
 * who accept them from their own sessions too.
 *
 * The checks mirror backend/src/kyc/empresa.rs and backend/src/kyc/rfc.rs: a
 * record accepted here is not refused there with 400 VALIDACION.
 *
 * Pure and framework-free with relative `.ts` imports, so `node --test` runs it.
 */
import type {
  DatosEmpresaInput,
  EstadoEmpresa,
  EstadoPapel,
  ExpedienteEmpresa,
  PapelEnEmpresa,
  RolEmpresa,
  SolicitudPapel,
  VistaEmpresa,
} from "./api/types.ts";
import { ESTADOS, KYC_MESSAGES, kycMessageInEnglish, rfcCheckDigit, shortText, trimWs, type Validated } from "./kyc.ts";
import type { StepUpRequest } from "../types/step-up.ts";

/** The treasury page: a company's roles, or an individual's roles in companies. */
export const TREASURY_PATH = "/dashboard/treasury";

/** Suggestions for the notary's state (free text, as the backend takes it): the 32 federal entities. */
export const NOTARY_STATES: readonly string[] = ESTADOS.map((e) => e.name);

export const COMPANY_MESSAGES = {
  rfcLength: "A company's RFC has 12 characters.",
  rfcStructure:
    "The RFC does not follow the official format for a company (3 letters, incorporation date YYMMDD and homoclave).",
  rfcDateMismatch:
    "The date in the RFC is not the incorporation date on the acta. You can still file the record: our KYC desk will review it.",
  incorporationRequired: "Enter the incorporation date on the acta constitutiva.",
  incorporationRange: "The incorporation date is the one on the acta constitutiva: from 1900, and not in the future.",
  powerRequired: "Enter the date of the power of attorney.",
  powerRange: "The power of attorney can't predate the company's incorporation or be in the future.",
  email: "Enter a valid email address.",
  ownEmail:
    "That is this company account's email. Your legal representative is named by the email of their own individual account.",
  representativeUnknown:
    "No individual account uses that email. Your legal representative opens their own individual account with it (and verifies their identity) first.",
  rfcTaken: "That RFC is already registered to another account.",
  alreadyVerified:
    "Your company's record is already verified. Change its legal representative in Treasury; for its other details, contact our KYC desk.",
  companyOnly: "Only a company's own account files a company record and delegates its treasury.",
} as const;

const M = COMPANY_MESSAGES;

function fail<C extends string>(code: C, error: string): { ok: false; code: C; error: string } {
  return { ok: false, code, error };
}

// -----------------------------------------------------------------------------
// RFC of a company (rfc::validar_persona_moral)
// -----------------------------------------------------------------------------

/** 3 letters (Ñ and & too), the incorporation date YYMMDD, a 2-character homoclave and the check digit. */
export const COMPANY_RFC_PATTERN = /^[A-ZÑ&]{3}[0-9]{6}[A-Z0-9]{2}[0-9A]$/u;

export type CompanyRfcErrorCode = "LENGTH" | "STRUCTURE" | "DATE" | "CHECK_DIGIT";

function dateExists(year: number, month: number, day: number): boolean {
  if (![year, month, day].every(Number.isInteger)) return false;
  // setUTCFullYear: Date.UTC would map years 0-99 to 1900-1999.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** A real "YYYY-MM-DD" date. */
export function isIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m !== null && dateExists(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** The dates the RFC's YYMMDD can stand for, in the 1900s or the 2000s ("YYYY-MM-DD"; rfc::fechas). */
export function rfcDates(rfc: string): string[] {
  const chars = [...rfc];
  if (chars.length !== 12) return [];
  const yymmdd = chars.slice(3, 9).join("");
  if (!/^[0-9]{6}$/.test(yymmdd)) return [];
  const [yy, mm, dd] = [Number(yymmdd.slice(0, 2)), Number(yymmdd.slice(2, 4)), Number(yymmdd.slice(4, 6))];
  return [1900, 2000]
    .filter((century) => dateExists(century + yy, mm, dd))
    .map((century) => `${century + yy}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`);
}

/** Validates a company's RFC (rfc::validar_persona_moral) and returns it upper-cased. */
export function validateCompanyRfc(input: string): Validated<string, CompanyRfcErrorCode> {
  const rfc = trimWs(input).toUpperCase();
  const chars = [...rfc];
  if (chars.length !== 12) return fail("LENGTH", M.rfcLength);
  if (!COMPANY_RFC_PATTERN.test(rfc)) return fail("STRUCTURE", M.rfcStructure);
  if (rfcDates(rfc).length === 0) return fail("DATE", KYC_MESSAGES.rfcDate);
  if (rfcCheckDigit(chars.slice(0, 11).join("")) !== chars[11]) return fail("CHECK_DIGIT", KYC_MESSAGES.rfcCheckDigit);
  return { ok: true, value: rfc };
}

/** A company's RFC carries its incorporation date (rfc::coincide_con_la_constitucion). */
export function rfcMatchesIncorporation(rfc: string, incorporation: string): boolean {
  return rfcDates(rfc).includes(incorporation);
}

// -----------------------------------------------------------------------------
// Emails (kyc::email_valido)
// -----------------------------------------------------------------------------

const WHITE_SPACE = /\p{White_Space}/u;
const UTF8 = new TextEncoder();

/**
 * The email as the backend stores it (trimmed, lower case), or null if the
 * backend would refuse it: one "@", no spaces, at most 254 bytes, and a dot
 * inside the domain (neither its first nor its last byte).
 */
export function normalizeEmail(value: string): string | null {
  const email = trimWs(value).toLowerCase();
  if (UTF8.encode(email).length > 254) return null;
  const at = email.indexOf("@");
  if (at < 0) return null;
  const [local, domain] = [email.slice(0, at), email.slice(at + 1)];
  const clean = (part: string) => part.length > 0 && !part.includes("@") && !WHITE_SPACE.test(part);
  if (!clean(local) || !clean(domain)) return null;
  const bytes = UTF8.encode(domain).length;
  let offset = 0;
  for (const ch of domain) {
    if (ch === "." && offset > 0 && offset + 1 < bytes) return email;
    offset += UTF8.encode(ch).length;
  }
  return null;
}

// -----------------------------------------------------------------------------
// The record (empresa::validar)
// -----------------------------------------------------------------------------

/** The record as typed: every field a string, dates "YYYY-MM-DD" (or empty). */
export interface CompanyDraft {
  rfc: string;
  razonSocial: string;
  fechaConstitucion: string;
  actaNumero: string;
  fedatarioNombre: string;
  fedatarioNumero: string;
  entidad: string;
  folioMercantil: string;
  representanteEmail: string;
  poderNumero: string;
  poderFecha: string;
}

export type CompanyField = keyof CompanyDraft;

/** Form order, for focusing the first invalid input. */
export const COMPANY_FIELDS: readonly CompanyField[] = [
  "razonSocial",
  "rfc",
  "fechaConstitucion",
  "actaNumero",
  "fedatarioNombre",
  "fedatarioNumero",
  "entidad",
  "folioMercantil",
  "representanteEmail",
  "poderNumero",
  "poderFecha",
];

/** The id of each field's input. */
export const COMPANY_INPUT_IDS: Readonly<Record<CompanyField, string>> = {
  rfc: "company-rfc",
  razonSocial: "company-name",
  fechaConstitucion: "company-incorporated",
  actaNumero: "company-deed",
  fedatarioNombre: "company-notary",
  fedatarioNumero: "company-notary-number",
  entidad: "company-notary-state",
  folioMercantil: "company-folio",
  representanteEmail: "company-representative",
  poderNumero: "company-power-deed",
  poderFecha: "company-power-date",
};

export const COMPANY_LABELS: Readonly<Record<CompanyField, string>> = {
  rfc: "Company RFC",
  razonSocial: "Razón social",
  fechaConstitucion: "Incorporation date",
  actaNumero: "Deed number",
  fedatarioNombre: "Notary's full name",
  fedatarioNumero: "Notary number",
  entidad: "Notary's state",
  folioMercantil: "Folio mercantil",
  representanteEmail: "Representative's email",
  poderNumero: "Power of attorney deed number",
  poderFecha: "Power of attorney date",
};

/** "up to 30 letters or digits, without accents or spaces (/ and - too)". */
function keyRule(max: number, signs: string): string {
  const list = [...signs];
  const allowed = list.length > 1 ? `${list.slice(0, -1).join(" ")} and ${list.at(-1)}` : (list[0] ?? "");
  return `up to ${max} letters or digits, without accents or spaces${allowed ? ` (${allowed} too)` : ""}`;
}

/** Each field's rule, as the backend checks it: also the English copy of its 400 VALIDACION. */
export const COMPANY_RULES: Readonly<Record<CompanyField, string>> = {
  rfc: M.rfcStructure,
  razonSocial: "Razón social: 2 to 250 characters, as on the acta constitutiva.",
  fechaConstitucion: M.incorporationRange,
  actaNumero: `Deed number: ${keyRule(30, "/-")}.`,
  fedatarioNombre: "Notary's full name: 2 to 200 characters.",
  fedatarioNumero: `Notary number: ${keyRule(10, "-")}.`,
  entidad: "Notary's state: 2 to 60 characters.",
  folioMercantil: `Folio mercantil: ${keyRule(40, "*/-")}.`,
  representanteEmail: M.email,
  poderNumero: `Power of attorney deed number: ${keyRule(30, "/-")}.`,
  poderFecha: M.powerRange,
};

/** Free text of 2 to `max` characters (empresa::texto_libre): trimmed, spaces collapsed. */
function freeText(field: CompanyField, value: string, max: number): Validated<string, "INVALID"> {
  const text = shortText(COMPANY_LABELS[field], value, max);
  if (!text.ok) return fail("INVALID", text.error);
  if ([...text.value].length < 2) return fail("INVALID", `${COMPANY_LABELS[field]} must have at least 2 characters.`);
  return text;
}

const ASCII_ALNUM = /^[A-Za-z0-9]$/;

/** A deed, notary or folio number (empresa::clave): starts with a letter or digit; no spaces; only `signs` besides. */
function key(field: CompanyField, value: string, signs: string, max: number): Validated<string, "INVALID"> {
  const text = trimWs(value);
  const chars = [...text];
  const valid =
    chars.length > 0 &&
    chars.length <= max &&
    ASCII_ALNUM.test(chars[0] ?? "") &&
    chars.every((ch) => ASCII_ALNUM.test(ch) || signs.includes(ch));
  return valid ? { ok: true, value: text } : fail("INVALID", COMPANY_RULES[field]);
}

export interface CompanyCheck {
  errors: Partial<Record<CompanyField, string>>;
  /** Non-blocking: the record can be filed, and the KYC desk reviews them. */
  warnings: string[];
  /** The body of POST /kyc/empresa, when nothing blocks it. */
  input: DatosEmpresaInput | null;
}

/**
 * The record against the backend's rules on `today` (Mexico City). `ownEmail`
 * is the company account's: its representative is someone else.
 */
export function checkCompanyDraft(draft: CompanyDraft, today: string, ownEmail?: string | null): CompanyCheck {
  const errors: Partial<Record<CompanyField, string>> = {};
  const warnings: string[] = [];

  const rfc = validateCompanyRfc(draft.rfc);
  if (!rfc.ok) errors.rfc = trimWs(draft.rfc) ? rfc.error : "Enter the company's RFC.";
  const razonSocial = freeText("razonSocial", draft.razonSocial, 250);
  if (!razonSocial.ok) errors.razonSocial = razonSocial.error;

  const incorporation = draft.fechaConstitucion.trim();
  const incorporationValid = isIsoDate(incorporation) && incorporation >= "1900-01-01" && incorporation <= today;
  if (!incorporation) errors.fechaConstitucion = M.incorporationRequired;
  else if (!incorporationValid) errors.fechaConstitucion = M.incorporationRange;

  const actaNumero = key("actaNumero", draft.actaNumero, "/-", 30);
  if (!actaNumero.ok) errors.actaNumero = actaNumero.error;
  const fedatarioNombre = freeText("fedatarioNombre", draft.fedatarioNombre, 200);
  if (!fedatarioNombre.ok) errors.fedatarioNombre = fedatarioNombre.error;
  const fedatarioNumero = key("fedatarioNumero", draft.fedatarioNumero, "-", 10);
  if (!fedatarioNumero.ok) errors.fedatarioNumero = fedatarioNumero.error;
  const entidad = freeText("entidad", draft.entidad, 60);
  if (!entidad.ok) errors.entidad = entidad.error;
  const folioMercantil = key("folioMercantil", draft.folioMercantil, "*/-", 40);
  if (!folioMercantil.ok) errors.folioMercantil = folioMercantil.error;

  const email = normalizeEmail(draft.representanteEmail);
  const own = ownEmail ? normalizeEmail(ownEmail) : null;
  if (!email) errors.representanteEmail = M.email;
  else if (own !== null && email === own) errors.representanteEmail = M.ownEmail;
  const poderNumero = key("poderNumero", draft.poderNumero, "/-", 30);
  if (!poderNumero.ok) errors.poderNumero = poderNumero.error;
  const power = draft.poderFecha.trim();
  if (!power) errors.poderFecha = M.powerRequired;
  else if (!isIsoDate(power) || power > today || (incorporationValid && power < incorporation)) {
    errors.poderFecha = M.powerRange;
  }

  if (rfc.ok && incorporationValid && !rfcMatchesIncorporation(rfc.value, incorporation)) {
    warnings.push(M.rfcDateMismatch);
  }
  if (
    Object.keys(errors).length > 0 ||
    !rfc.ok ||
    !razonSocial.ok ||
    !actaNumero.ok ||
    !fedatarioNombre.ok ||
    !fedatarioNumero.ok ||
    !entidad.ok ||
    !folioMercantil.ok ||
    !email ||
    !poderNumero.ok
  ) {
    return { errors, warnings, input: null };
  }
  return {
    errors,
    warnings,
    input: {
      rfc: rfc.value,
      razon_social: razonSocial.value,
      fecha_constitucion: incorporation,
      acta: {
        numero_escritura: actaNumero.value,
        fedatario_nombre: fedatarioNombre.value,
        fedatario_numero: fedatarioNumero.value,
        entidad: entidad.value,
      },
      folio_mercantil: folioMercantil.value,
      representante: { email, poder_numero_escritura: poderNumero.value, poder_fecha: power },
    },
  };
}

export const EMPTY_COMPANY_DRAFT: CompanyDraft = {
  rfc: "",
  razonSocial: "",
  fechaConstitucion: "",
  actaNumero: "",
  fedatarioNombre: "",
  fedatarioNumero: "",
  entidad: "",
  folioMercantil: "",
  representanteEmail: "",
  poderNumero: "",
  poderFecha: "",
};

/** The form's starting point: the record on file, else the account's legal name and RFC. */
export function companyDraftFrom(
  record: ExpedienteEmpresa | null,
  account: { nombre: string; rfc: string | null } | null,
): CompanyDraft {
  if (!record) {
    return { ...EMPTY_COMPANY_DRAFT, razonSocial: account?.nombre ?? "", rfc: account?.rfc ?? "" };
  }
  return {
    rfc: record.rfc,
    razonSocial: record.razon_social,
    fechaConstitucion: record.fecha_constitucion,
    actaNumero: record.acta.numero_escritura,
    fedatarioNombre: record.acta.fedatario_nombre,
    fedatarioNumero: record.acta.fedatario_numero,
    entidad: record.acta.entidad,
    folioMercantil: record.folio_mercantil,
    representanteEmail: record.representante.email,
    poderNumero: record.representante.poder_numero_escritura,
    poderFecha: record.representante.poder_fecha,
  };
}

/** The draft holds exactly the record on file (sending it again changes nothing in it). */
export function sameAsRecord(draft: CompanyDraft, record: ExpedienteEmpresa | null, today: string): boolean {
  if (!record) return false;
  const sent = checkCompanyDraft(draft, today).input;
  const filed = checkCompanyDraft(companyDraftFrom(record, null), today).input;
  return sent !== null && filed !== null && JSON.stringify(sent) === JSON.stringify(filed);
}

// -----------------------------------------------------------------------------
// The backend's answers
// -----------------------------------------------------------------------------

/** What to do with an error of POST /kyc/empresa. */
export interface CompanyProblem {
  message: string;
  /** The input it belongs to. */
  field: CompanyField | null;
  /** The record changed elsewhere (e.g. it was verified): reload it. */
  reload: boolean;
}

/** The field a 400 VALIDACION names, by the backend's field path. */
const FIELD_PATHS: readonly (readonly [string, CompanyField])[] = [
  ["razon_social", "razonSocial"],
  ["fecha_constitucion", "fechaConstitucion"],
  ["acta.numero_escritura", "actaNumero"],
  ["acta.fedatario_nombre", "fedatarioNombre"],
  ["acta.fedatario_numero", "fedatarioNumero"],
  ["acta.entidad", "entidad"],
  ["folio_mercantil", "folioMercantil"],
  ["representante.email", "representanteEmail"],
  ["representante.poder_numero_escritura", "poderNumero"],
  ["representante.poder_fecha", "poderFecha"],
];

/** The RFC errors (rfc::ErrorRfc), in English. */
const RFC_ERRORS: Readonly<Record<string, string>> = {
  "el RFC de persona moral tiene 12 caracteres": M.rfcLength,
  "el RFC de persona moral no tiene la estructura oficial (3 letras, fecha AAMMDD y homoclave)": M.rfcStructure,
  "la fecha del RFC no existe": KYC_MESSAGES.rfcDate,
  "el dígito verificador del RFC no corresponde": KYC_MESSAGES.rfcCheckDigit,
};

/** The field of a 400 VALIDACION of POST /kyc/empresa, by its message. */
export function companyFieldForMessage(message: string): CompanyField | null {
  if (Object.hasOwn(RFC_ERRORS, message)) return "rfc";
  const found = FIELD_PATHS.find(([path]) => message.startsWith(`${path} `) || message.startsWith(`${path}:`));
  return found ? found[1] : null;
}

/** English copy for the errors of POST /kyc/empresa; null for codes handled generically. */
export function companyProblem(code: string, message: string): CompanyProblem | null {
  switch (code) {
    case "VALIDACION": {
      const field = companyFieldForMessage(message);
      const english = field === "rfc" ? (RFC_ERRORS[message] ?? M.rfcStructure) : field ? COMPANY_RULES[field] : null;
      return { message: english ?? kycMessageInEnglish(message) ?? message, field, reload: false };
    }
    case "PERSONA_NO_REGISTRADA":
      return { message: M.representativeUnknown, field: "representanteEmail", reload: false };
    case "IDENTIDAD_REGISTRADA":
      return { message: M.rfcTaken, field: "rfc", reload: false };
    case "EMPRESA_VERIFICADA":
      return { message: M.alreadyVerified, field: null, reload: true };
    case "EMPRESA_SOLO_PERSONA_MORAL":
      return { message: M.companyOnly, field: null, reload: false };
    default:
      return null;
  }
}

/** The backend's notes on a record (empresa::advertencias), in English. */
const WARNINGS: Readonly<Record<string, string>> = {
  "la fecha del RFC no coincide con la fecha de constitución del acta; la mesa de KYC lo revisará": M.rfcDateMismatch,
};

export function companyWarningInEnglish(warning: string): string {
  return WARNINGS[warning] ?? kycMessageInEnglish(warning) ?? warning;
}

// -----------------------------------------------------------------------------
// Where the record stands
// -----------------------------------------------------------------------------

/**
 * - file: nothing filed yet.
 * - representative: filed; the legal representative has not answered yet.
 * - declined: the representative declined; the company files again (the same
 *   person is invited again) or names another.
 * - review: the representative accepted; the KYC desk reviews the record.
 * - verified: the account is unlocked; the record no longer changes here.
 * - rejected: not approved, with the desk's reason; the company corrects it.
 */
export type CompanyStage = "file" | "representative" | "declined" | "review" | "verified" | "rejected";

export function companyStage(view: Pick<VistaEmpresa, "expediente">): CompanyStage {
  const record = view.expediente;
  if (!record) return "file";
  if (record.estado === "VERIFICADA") return "verified";
  if (record.estado === "RECHAZADA") return "rejected";
  switch (record.representante.aceptacion) {
    case "ACTIVO":
      return "review";
    case "RECHAZADO":
      return "declined";
    default:
      return "representative";
  }
}

export const COMPANY_STATE_LABELS: Readonly<Record<EstadoEmpresa, string>> = {
  EN_REVISION: "In review",
  VERIFICADA: "Verified",
  RECHAZADA: "Not approved",
};

// -----------------------------------------------------------------------------
// Treasury roles (/empresa/usuarios)
// -----------------------------------------------------------------------------

export const ROLES: readonly RolEmpresa[] = ["ADMIN_TESORERIA", "OPERADOR_PAGOS", "AUDITOR_EXTERNO"];

export const ROLE_LABELS: Readonly<Record<RolEmpresa, string>> = {
  ADMIN_TESORERIA: "Treasury admin",
  OPERADOR_PAGOS: "Payments operator",
  AUDITOR_EXTERNO: "External auditor",
};

export const ROLE_DESCRIPTIONS: Readonly<Record<RolEmpresa, string>> = {
  ADMIN_TESORERIA: "Runs the company's treasury and who takes part in it.",
  OPERADOR_PAGOS: "Submits the company's payments for approval and makes conversions, within their limits.",
  AUDITOR_EXTERNO: "Reviews balances, statements and the ledger; moves nothing.",
};

/** What each role may do when acting for the company from their own sign-in (migration 0037). */
export const ROLE_RESTRICTIONS: Readonly<Record<RolEmpresa, string>> = {
  ADMIN_TESORERIA:
    "Everything: payments, conversions, roles, beneficial owners and agreements. Approves the payments others submit.",
  OPERADOR_PAGOS:
    "Submits payments and makes conversions within their limits; no approvals, no changes to users or beneficial owners.",
  AUDITOR_EXTERNO: "Read only: the vault, Proof of Reserve and the Tax Center.",
};

/** "MXN 1000.00 per operation · MXN 1500.00 per day", for a payments operator. */
export function limitsText(role: { limite_operacion: string | null; limite_diario: string | null }): string | null {
  if (!role.limite_operacion || !role.limite_diario) return null;
  return `MXN ${role.limite_operacion} per operation · MXN ${role.limite_diario} per day`;
}

/** The delegated activity log (GET /empresa/operaciones), in plain words. */
const ACTIONS: Readonly<Record<string, string>> = {
  MXN_TRANSFERENCIA: "Transfer",
  MXN_RETENCION: "SPEI payment",
  MXN_RETIRO: "Withdrawal",
  MXN_DEPOSITO: "Deposit",
  MXN_COMPRA_ORO: "Gold purchase (pesos out)",
  ORO_COMPRA_ORO: "Gold purchase (gold in)",
  ORO_VENTA_ORO: "Gold sale",
  MXN_VENTA_ORO: "Gold sale (pesos in)",
  ORO_TRANSFERENCIA_ORO: "Gold transfer",
  MXN_COMPRA_DIVISAS: "Dollar purchase (pesos out)",
  USD_COMPRA_DIVISAS: "Dollar purchase (dollars in)",
  USD_VENTA_DIVISAS: "Dollar sale",
  MXN_VENTA_DIVISAS: "Dollar sale (pesos in)",
  PAGO_SOLICITADO: "Payment submitted for approval",
  PAGO_APROBADO: "Payment approved",
  PAGO_RECHAZADO: "Payment rejected",
  PAGO_CANCELADO: "Payment cancelled",
  PAGO_FALLIDO: "Payment approved, but not made",
  PAPEL_OTORGADO: "Role granted",
  PAPEL_REVOCADO: "Role revoked",
  BENEFICIARIO_ALTA: "Beneficial owner registered",
  BENEFICIARIO_BAJA: "Beneficial owner removed",
  CONTRATO_ACEPTADO: "Agreement accepted",
};

export function actionLabel(accion: string): string {
  return ACTIONS[accion] ?? accion;
}

export const ROLE_STATE_LABELS: Readonly<Record<EstadoPapel, string>> = {
  PENDIENTE: "Invited",
  ACTIVO: "Active",
  RECHAZADO: "Declined",
  REVOCADO: "Revoked",
};

/** Pending or accepted: the role counts. Declined and revoked ones are history. */
export function isCurrentRole(estado: EstadoPapel): boolean {
  return estado === "PENDIENTE" || estado === "ACTIVO";
}

/** The roles that count, then the history, each in the order given. */
export function splitRoles<T extends { estado: EstadoPapel }>(roles: readonly T[]): { current: T[]; past: T[] } {
  return { current: roles.filter((r) => isCurrentRole(r.estado)), past: roles.filter((r) => !isCurrentRole(r.estado)) };
}

/** The person of a role, as the company sees them: their name once they accepted, else the email. */
export function roleHolder(role: Pick<PapelEnEmpresa, "persona">): string {
  return role.persona.nombre?.trim() || role.persona.email;
}

export interface GrantCheck {
  error: string | null;
  /** The body of POST /empresa/usuarios. */
  input: SolicitudPapel | null;
}

const PESOS = /^[0-9]{1,9}(\.[0-9]{1,2})?$/;

function centsOf(value: string): number {
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/**
 * An invitation before it is sent: a valid email, not the company's own,
 * nobody's current role twice and, for a payments operator (migration 0037),
 * their limits in pesos: per operation and per day, the first no larger.
 */
export function checkGrant(
  email: string,
  rol: RolEmpresa | null,
  context: { ownEmail?: string | null; roles: readonly PapelEnEmpresa[] },
  limits: { perOperation: string; perDay: string } = { perOperation: "", perDay: "" },
): GrantCheck {
  const normalized = normalizeEmail(email);
  if (!normalized) return { error: M.email, input: null };
  const own = context.ownEmail ? normalizeEmail(context.ownEmail) : null;
  if (own !== null && normalized === own) {
    return {
      error: "That is this company account's email: invite a person by the email of their own account.",
      input: null,
    };
  }
  if (!rol) return { error: "Choose a role.", input: null };
  const current = context.roles.find((r) => isCurrentRole(r.estado) && r.persona.email.toLowerCase() === normalized);
  if (current) {
    return {
      error:
        current.rol === rol
          ? `${normalized} already has this role (${ROLE_STATE_LABELS[current.estado].toLowerCase()}).`
          : `${normalized} already has a current role (${ROLE_LABELS[current.rol]}). Revoke it before giving them another.`,
      input: null,
    };
  }
  if (rol !== "OPERADOR_PAGOS") return { error: null, input: { email: normalized, rol } };
  const perOperation = limits.perOperation.trim().replace(/,/g, "");
  const perDay = limits.perDay.trim().replace(/,/g, "");
  if (!PESOS.test(perOperation) || !PESOS.test(perDay) || centsOf(perOperation) === 0 || centsOf(perDay) === 0) {
    return {
      error: "Set the payments operator's limits in pesos: per operation and per day, above zero, with up to two decimals.",
      input: null,
    };
  }
  if (centsOf(perOperation) > centsOf(perDay)) {
    return { error: "The limit per operation cannot exceed the daily limit.", input: null };
  }
  return { error: null, input: { email: normalized, rol, limite_operacion: perOperation, limite_diario: perDay } };
}

/** The roles' answers, by the backend's message (PAPEL_RESPONDIDO). */
const ANSWERED: Readonly<Record<string, string>> = {
  "ya aceptaste ese papel; para dejarlo, la empresa lo revoca":
    "You already accepted this role. To leave it, the company revokes it.",
  "ya rechazaste ese papel": "You already declined this role.",
  "la empresa revocó ese papel": "The company revoked this role.",
  "la persona rechazó ese papel; no hay qué revocar": "That person declined the role: there is nothing to revoke.",
};

/** English copy for the errors of /empresa/usuarios; null for codes handled generically. */
export function treasuryProblem(code: string, message: string): string | null {
  switch (code) {
    case "EMPRESA_NO_VERIFICADA":
      return "You can delegate your treasury once our KYC desk verifies your company's record.";
    case "PERSONA_NO_REGISTRADA":
      return "No individual account uses that email. The person opens their own account with it first; then invite them.";
    case "PAPEL_VIGENTE":
      return "That person already has a current role in your company. Revoke it before giving them another.";
    case "PAPEL_RESPONDIDO":
      return ANSWERED[message] ?? "This role was already answered. Reload to see where it stands.";
    case "REPRESENTANTE_LEGAL":
      return "Your legal representative's role changes with your company's record before it is verified, and from Documents & representative after.";
    case "KYC_NO_VERIFICADO":
      return "Verify your identity first: accepting a role in a company needs it.";
    case "EMPRESA_SOLO_PERSONA_MORAL":
      return M.companyOnly;
    case "VALIDACION":
      return message.startsWith("email") ? M.email : null;
    default:
      return null;
  }
}

/** The check before inviting someone: "Invite ana@example.com as Payments operator". */
export function grantCheck(email: string, rol: RolEmpresa): StepUpRequest {
  return {
    action: `Invite ${email} as ${ROLE_LABELS[rol]}`,
    detail: "They accept the role from their own account",
    cancelled: "Not confirmed: no one was invited.",
  };
}

/** The check before revoking a role: "Revoke Ana López's role", "Payments operator". */
export function revokeCheck(holder: string, rol: RolEmpresa): StepUpRequest {
  return {
    action: `Revoke ${holder}'s role`,
    detail: ROLE_LABELS[rol],
    cancelled: "Not confirmed: the role stays as it was.",
  };
}
