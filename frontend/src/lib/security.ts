/**
 * The Security Center: validating what the API answers about sessions,
 * the security log and the preferences; the words the screens use for them;
 * the password change rules; and the client side of the inactivity timeout.
 *
 * - Every session is a row on the server (migration 0019): the token names
 *   it, and signing a device out ends that token at once.
 * - The inactivity timeout runs on both sides. The server ends a session
 *   nobody used for that long (requests count, an open tab alone does not);
 *   this tab also signs out after that long without a click, key or touch,
 *   even if the dashboard keeps polling in the background.
 * - Network data is validated before anything renders it: a malformed
 *   payload is rejected whole.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./mfa.ts";
import { isRecord, isText } from "./vault.ts";
import type {
  DeviceSession,
  DeviceSessions,
  InactivityMinutes,
  PasswordChange,
  SecurityEvent,
  SecurityPreferences,
} from "../types/security.ts";
import { t } from "./i18n/index.ts";
import { windowLabel } from "./step-up.ts";
import { LOCALE } from "./i18n/format.ts";

/** The Security Center (roadmap items 20 and 21). */
export const SECURITY_PATH = "/dashboard/security";
/** Back from turning two-step verification on (the Security page says it is on). */
export const TWO_STEP_ON_PATH = `${SECURITY_PATH}?two-step=on`;
/** Turning two-step verification on: the enrollment page, outside the dashboard. */
export const TWO_STEP_SETUP_PATH = "/auth/mfa-setup";

export const INACTIVITY_OPTIONS: readonly InactivityMinutes[] = [5, 15, 30, 60];
/** The server's default when the client never chose one (backend/src/auth/sesiones.rs). */
export const DEFAULT_INACTIVITY_MINUTES: InactivityMinutes = 30;
/** A client keeps a handful of sessions; anything far beyond that is not a list. */
const MAX_SESSIONS = 500;
const MAX_EVENTS = 100;

export function isInactivityMinutes(value: unknown): value is InactivityMinutes {
  return typeof value === "number" && (INACTIVITY_OPTIONS as readonly number[]).includes(value);
}

/** "5 min", t("security.one_hour"): the timeout's label. */
export function inactivityLabel(minutes: InactivityMinutes): string {
  return minutes === 60 ? "1 hour" : t("security.min", { minutes });
}

// ---------------------------------------------------------------------------
// Validating the API's answers
// ---------------------------------------------------------------------------

function isTimestamp(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === null || value === undefined) return null;
  return isText(value, max) ? value : undefined;
}

function parseSession(value: unknown): DeviceSession | null {
  if (!isRecord(value)) return null;
  const { id, dispositivo, ip, creada_en, ultimo_uso_en, expira_en, mfa, actual } = value;
  const address = optionalText(ip, 64);
  if (
    !isText(id, 64) ||
    !isText(dispositivo, 80) ||
    address === undefined ||
    !isTimestamp(creada_en) ||
    !isTimestamp(ultimo_uso_en) ||
    !isTimestamp(expira_en) ||
    typeof mfa !== "boolean" ||
    typeof actual !== "boolean"
  ) {
    return null;
  }
  return {
    id,
    device: dispositivo,
    ip: address,
    signedInAt: creada_en,
    lastActiveAt: ultimo_uso_en,
    expiresAt: expira_en,
    twoStep: mfa,
    current: actual,
  };
}

/** GET /api/v1/auth/sessions; null when malformed. */
export function parseDeviceSessions(value: unknown): DeviceSessions | null {
  if (!isRecord(value) || !Array.isArray(value.sesiones) || value.sesiones.length > MAX_SESSIONS) return null;
  if (!isInactivityMinutes(value.inactividad_minutos)) return null;
  const sessions: DeviceSession[] = [];
  for (const raw of value.sesiones) {
    const session = parseSession(raw);
    if (!session) return null;
    sessions.push(session);
  }
  // At most one is this tab's, and it leads the list.
  const current = sessions.filter((s) => s.current);
  if (current.length > 1) return null;
  return {
    sessions: [...current, ...sessions.filter((s) => !s.current)],
    inactivityMinutes: value.inactividad_minutos,
  };
}

function parseEvent(value: unknown): SecurityEvent | null {
  if (!isRecord(value)) return null;
  const { id, evento, ocurrido_en, ip, dispositivo, detalle, sesion_actual } = value;
  const address = optionalText(ip, 64);
  const device = optionalText(dispositivo, 80);
  const detail =
    detalle === null || detalle === undefined
      ? null
      : isText(detalle, 6) && /^\d+$/.test(detalle)
        ? Number(detalle)
        : undefined;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    !isText(evento, 64) ||
    // An event code: upper case, digits and underscores ("W8BEN_CERTIFICADO").
    !/^[A-Z][A-Z0-9_]*$/.test(evento) ||
    !isTimestamp(ocurrido_en) ||
    address === undefined ||
    device === undefined ||
    detail === undefined ||
    typeof sesion_actual !== "boolean"
  ) {
    return null;
  }
  return { id, kind: evento, at: ocurrido_en, ip: address, device, detail, fromThisSession: sesion_actual };
}

/** GET /api/v1/auth/security/events, newest first; null when malformed. */
export function parseSecurityEvents(value: unknown): SecurityEvent[] | null {
  if (!isRecord(value) || !Array.isArray(value.eventos) || value.eventos.length > MAX_EVENTS) return null;
  const events: SecurityEvent[] = [];
  for (const raw of value.eventos) {
    const event = parseEvent(raw);
    if (!event) return null;
    events.push(event);
  }
  return events;
}

/** GET (and POST) /api/v1/auth/security/preferences; null when malformed. */
export function parseSecurityPreferences(value: unknown): SecurityPreferences | null {
  if (!isRecord(value)) return null;
  const { inactividad_minutos, opciones_inactividad, mfa_activo } = value;
  if (
    !isInactivityMinutes(inactividad_minutos) ||
    !Array.isArray(opciones_inactividad) ||
    opciones_inactividad.length === 0 ||
    !opciones_inactividad.every(isInactivityMinutes) ||
    typeof mfa_activo !== "boolean"
  ) {
    return null;
  }
  return { inactivityMinutes: inactividad_minutos, options: opciones_inactividad, twoStepEnabled: mfa_activo };
}

/** POST /api/v1/auth/sessions/revoke-others: how many were signed out; null when malformed. */
export function parseRevokedCount(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const n = value.sesiones_revocadas;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Words for the screens
// ---------------------------------------------------------------------------

export type DeviceKind = "phone" | "tablet" | "computer" | "unknown";

/** What kind of device a summary like "Safari on iPhone" names, for its icon. */
export function deviceKind(device: string): DeviceKind {
  if (/\b(iPhone|iPod|Android)\b/.test(device)) return "phone";
  if (/\biPad\b/.test(device)) return "tablet";
  if (/\b(macOS|Windows|Linux|ChromeOS)\b/.test(device)) return "computer";
  return "unknown";
}

export type EventTone = "neutral" | "accent" | "warning" | "danger";

export interface EventDescription {
  title: string;
  /** A second line: the device concerned, a count. */
  detail: string | null;
  tone: EventTone;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A CLABE's last four digits as the log keeps them (a number: 71 is "0071"): "Ending in 0071". */
function clabeEnding(digits: number | null): string | null {
  return digits === null || digits > 9999 ? null : t("security.ending_in", { value: String(digits).padStart(4, "0") });
}

/**
 * The log entry in words. The device in `detail` is the one concerned (the
 * one signed out, for a single revocation); the row also shows where the
 * action came from.
 */
export function describeEvent(event: SecurityEvent): EventDescription {
  const n = event.detail ?? 0;
  switch (event.kind) {
    case "INICIO_SESION":
      return { title: t("security.signed_in_2"), detail: event.device, tone: "neutral" };
    // Passkeys and recovery codes (migration 0027): `detail` counts the
    // passkeys still active, or the recovery codes still unused.
    case "INICIO_SESION_PASSKEY":
      return { title: t("security.signed_in_with_a_passkey"), detail: event.device, tone: "neutral" };
    case "PASSKEY_REGISTRADA":
      return { title: t("security.passkey_added"), detail: plural(n, t("security.passkey_active"), t("security.passkeys_active")), tone: "accent" };
    case "PASSKEY_REVOCADA":
      // Without a session behind it, support removed it at the client's request.
      return event.fromThisSession || event.device
        ? { title: t("security.passkey_removed"), detail: plural(n, t("security.passkey_active"), t("security.passkeys_active")), tone: "accent" }
        : {
            title: t("security.passkey_removed_by_support"),
            detail: plural(n, t("security.passkey_active"), t("security.passkeys_active")),
            tone: "warning",
          };
    case "PASSKEY_RECHAZADA":
      return { title: t("security.passkey_refused"), detail: t("security.it_could_not_be_verified"), tone: "warning" };
    case "CODIGOS_RECUPERACION_GENERADOS":
      return { title: t("security.recovery_codes_generated"), detail: t("security.earlier_codes_stopped_working"), tone: "accent" };
    case "CODIGO_RECUPERACION_USADO":
      return { title: t("security.recovery_code_used"), detail: plural(n, t("security.code_left"), t("security.codes_left")), tone: "accent" };
    case "CODIGO_RECUPERACION_RECHAZADO":
      return { title: t("security.wrong_recovery_code"), detail: null, tone: "warning" };
    case "INICIO_FALLIDO":
      return { title: t("security.failed_sign_in_attempt"), detail: t("security.wrong_password"), tone: "warning" };
    case "CUENTA_BLOQUEADA":
      return { title: t("security.sign_in_locked_for_15_minutes"), detail: t("security.too_many_wrong_passwords_or_codes"), tone: "danger" };
    case "SESION_CERRADA":
      return { title: t("security.signed_out"), detail: event.device, tone: "neutral" };
    case "SESION_REVOCADA":
      return { title: t("security.device_signed_out"), detail: event.device, tone: "accent" };
    case "SESIONES_REVOCADAS":
      // Without a session behind it, the server signed every device out.
      return event.fromThisSession || event.device
        ? {
            title: t("security.signed_out_all_other_devices"),
            detail: plural(n, t("security.session_ended"), t("security.sessions_ended")),
            tone: "accent",
          }
        : { title: t("security.signed_out_on_every_device"), detail: plural(n, t("security.session_ended"), t("security.sessions_ended")), tone: "accent" };
    case "CONTRASENA_CAMBIADA":
      return {
        title: t("security.password_changed"),
        detail: n > 0 ? t("security.signed_out_2", { n: plural(n, t("security.other_device"), t("security.other_devices_2")) }) : t("security.no_other_device_was_signed_in_2"),
        tone: "accent",
      };
    case "CAMBIO_CONTRASENA_RECHAZADO":
      return { title: t("security.password_change_refused"), detail: t("security.wrong_current_password_or_code"), tone: "warning" };
    case "RESTABLECIMIENTO_SOLICITADO":
      return { title: t("security.password_reset_requested"), detail: t("security.a_reset_link_was_emailed"), tone: "neutral" };
    case "CONTRASENA_RESTABLECIDA":
      return {
        title: t("security.password_reset_with_an_email_link"),
        detail: n > 0 ? t("security.signed_out_2", { n: plural(n, "device", "devices") }) : null,
        tone: "accent",
      };
    case "PREFERENCIAS_ACTUALIZADAS":
      return {
        title: t("security.inactivity_timeout_changed"),
        detail: isInactivityMinutes(n) ? t("security.now", { n: inactivityLabel(n) }) : null,
        tone: "neutral",
      };
    case "BENEFICIARIOS_DESIGNADOS":
      // Who inherits the account changed: worth noticing if it was not the client.
      return { title: t("security.beneficiaries_updated"), detail: n > 0 ? t("security.version_on_record", { n }) : null, tone: "accent" };
    case "W8BEN_CERTIFICADO":
      return { title: t("security.w_8ben_certified"), detail: n > 0 ? t("security.version_on_record", { n }) : null, tone: "accent" };
    // The investor profile (migration 0029): `detail` is the version answered.
    case "PERFIL_INVERSIONISTA_ACTUALIZADO":
      return { title: t("security.investor_profile_updated"), detail: n > 0 ? t("security.version_on_record", { n }) : null, tone: "accent" };
    // SPEI clarifications (migration 0025): `detail` is the case number. The client opens
    // one (from their session); our team moves it to review and closes it (no session).
    case "ACLARACION_SPEI_ABIERTA":
      return { title: t("security.spei_clarification_opened"), detail: n > 0 ? t("security.case_number", { n }) : null, tone: "accent" };
    case "ACLARACION_SPEI_EN_REVISION":
      return { title: t("security.spei_clarification_in_review"), detail: n > 0 ? t("security.case_number", { n }) : null, tone: "neutral" };
    case "ACLARACION_SPEI_RESUELTA":
      return { title: t("security.spei_clarification_resolved"), detail: n > 0 ? t("security.case_number", { n }) : null, tone: "neutral" };
    case "ACLARACION_SPEI_RECHAZADA":
      return { title: t("security.spei_clarification_declined"), detail: n > 0 ? t("security.case_number", { n }) : null, tone: "neutral" };
    // Linked bank accounts (migration 0034): `detail` is the CLABE's last four digits.
    case "CLABE_VERIFICACION_INICIADA":
      return { title: t("security.bank_account_verification_started"), detail: clabeEnding(event.detail), tone: "accent" };
    case "CUENTA_VINCULADA":
      return { title: t("security.bank_account_linked"), detail: clabeEnding(event.detail), tone: "accent" };
    // Not in the client's name, or the bank did not confirm the holder: either way, not linked.
    case "CLABE_VERIFICACION_RECHAZADA":
      return { title: t("security.bank_account_not_linked"), detail: clabeEnding(event.detail), tone: "warning" };
    case "CUENTA_VINCULADA_RETIRADA":
      // Without a session behind it, the server unlinked it.
      return event.fromThisSession || event.device
        ? { title: t("security.bank_account_unlinked"), detail: clabeEnding(event.detail), tone: "accent" }
        : { title: t("security.bank_account_unlinked_by_the_bank"), detail: clabeEnding(event.detail), tone: "warning" };
    // Step-up (migration 0022): `detail` is the window's length in seconds.
    case "STEP_UP_VERIFICADO":
      return {
        title: t("security.identity_confirmed"),
        detail: n > 0 ? t("security.sensitive_actions_unlocked_for", { n: windowLabel(n) }) : null,
        tone: "accent",
      };
    case "STEP_UP_FALLIDO":
      return { title: t("security.identity_check_failed"), detail: t("security.wrong_code_or_password"), tone: "warning" };
    case "MFA_SECRETO_GENERADO":
      return { title: t("security.two_step_verification_setup_started"), detail: null, tone: "neutral" };
    case "MFA_ACTIVADO":
      return { title: t("security.two_step_verification_turned_on"), detail: t("security.other_devices_were_signed_out"), tone: "accent" };
    case "MFA_VERIFICADO":
      return { title: t("security.authenticator_code_accepted"), detail: null, tone: "neutral" };
    case "MFA_CODIGO_RECHAZADO":
      return { title: t("security.wrong_authenticator_code"), detail: null, tone: "warning" };
    case "MFA_DESACTIVADO":
      return { title: t("security.two_step_verification_reset_by_support"), detail: null, tone: "warning" };
    default:
      return { title: t("security.security_event"), detail: null, tone: "neutral" };
  }
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return t("security.just_now");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("security.min_ago", { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("security.hours_ago", { n: hours });
  const days = Math.floor(hours / 24);
  return days === 1 ? t("security.days_ago_one") : t("security.days_ago_many", { n: days });
}

/** "Nov 18, 14:05": a date and time in the reader's time zone. */
export function formatWhen(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(LOCALE, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).format(new Date(iso));
}

// ---------------------------------------------------------------------------
// Password change
// ---------------------------------------------------------------------------

export interface PasswordRule {
  label: string;
  met: boolean;
}

/**
 * The new password's rules, as a checklist (the backend enforces the same:
 * backend/src/auth/password.rs): length, different from the current one,
 * confirmed.
 */
export function passwordRules(
  current: string,
  next: string,
  confirmation: string,
): [length: PasswordRule, different: PasswordRule, confirmed: PasswordRule] {
  const length = [...next].length;
  return [
    {
      label: t("security.to_characters", { PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH }),
      met: length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH,
    },
    { label: t("security.different_from_your_current_password"), met: next.length > 0 && next !== current },
    { label: t("security.both_new_passwords_match"), met: next.length > 0 && next === confirmation },
  ];
}

/** The request, or why it cannot be sent yet. */
export function passwordChangeRequest(
  form: { current: string; next: string; confirmation: string; code: string },
  twoStepEnabled: boolean,
): { request: PasswordChange } | { problem: string } {
  if (!form.current) return { problem: t("security.enter_your_current_password") };
  const unmet = passwordRules(form.current, form.next, form.confirmation).find((rule) => !rule.met);
  if (unmet) return { problem: t("security.new_password_2", { toLowerCase: unmet.label.toLowerCase() }) };
  if (twoStepEnabled && !/^\d{6}$/.test(form.code))
    return { problem: t("security.enter_the_6_digit_code_from") };
  return {
    request: twoStepEnabled
      ? { current: form.current, next: form.next, code: form.code }
      : { current: form.current, next: form.next },
  };
}

/** The body the API expects. */
export function passwordChangeBody(change: PasswordChange): Record<string, string> {
  const body: Record<string, string> = { password_actual: change.current, password_nueva: change.next };
  if (change.code) body.codigo = change.code;
  return body;
}

// ---------------------------------------------------------------------------
// Inactivity, in this tab
// ---------------------------------------------------------------------------

/** Whether a tab whose last click, key or touch was at `lastActivity` has been idle for `minutes`. */
export function isIdle(lastActivity: number, minutes: number, now = Date.now()): boolean {
  return now - lastActivity >= minutes * 60_000;
}

// ---------------------------------------------------------------------------
// Passkeys (Face ID, Touch ID, Windows Hello, a security key)
// ---------------------------------------------------------------------------

export type PasskeyReadiness = "checking" | "ready" | "no-authenticator" | "unsupported";

/** What the browser says about this device's own authenticator, in words. */
export function passkeyStatus(readiness: PasskeyReadiness): { label: string; detail: string } {
  switch (readiness) {
    case "checking":
      return { label: t("security.checking_this_device"), detail: t("security.looking_for_a_built_in_authenticator") };
    case "ready":
      return {
        label: t("security.this_device_is_ready"),
        detail: t("security.it_can_keep_a_passkey_behind"),
      };
    case "no-authenticator":
      return {
        label: t("security.no_built_in_authenticator"),
        detail: t("security.use_a_security_key_or_a"),
      };
    case "unsupported":
      return { label: t("security.not_supported_here"), detail: t("security.this_browser_does_not_support_passkeys") };
  }
}
