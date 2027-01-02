/**
 * Step-up authentication (migration 0022, roadmap item 22; passkeys and
 * recovery codes, migration 0027, roadmap item 19): withdrawals, transfers,
 * linking or unlinking a bank account (migration 0034), changes to the
 * beneficiaries and to the client's passkeys and recovery codes need,
 * besides a valid session, a credential confirmed in the last few minutes:
 * the strongest the client has. A passkey first; else the
 * authenticator code; a recovery code when either is out of reach; the
 * account password only without a passkey or two-step verification.
 *
 * - The server answers such an action with 403 `STEP_UP_REQUERIDO` before
 *   touching anything. The page then asks for the credential
 *   (components/security/step-up-modal.tsx), `POST /auth/step-up` opens a
 *   5-minute window on this session, and the same request goes again, with
 *   the same idempotency key: it cannot run twice.
 * - Every try counts toward the sign-in lockout (5 wrong ones lock the
 *   account for 15 minutes). A refused try says how many are left; the one
 *   that locks the account also closes this session (`SESION_BLOQUEADA`).
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { formatMg } from "./gold.ts";
import { formatMoney } from "./decimal.ts";
import { isTotpCode, normalizeTotpInput } from "./mfa.ts";
import { canonicalRecoveryCode } from "./recovery-codes.ts";
import { isRecord, isText } from "./vault.ts";
import type { StepUpCredential, StepUpMethod, StepUpRequest, StepUpStatus, StepUpWindow } from "../types/step-up.ts";
import { t } from "./i18n/index.ts";

/** The API's 403 for an action that needs a fresh check. */
export const STEP_UP_REQUIRED = "STEP_UP_REQUERIDO";
/** This try locked the account and the server closed the session. */
export const SESSION_LOCKED = "SESION_BLOQUEADA";
/** The account was already locked (by tries elsewhere): nothing was counted. */
export const ACCOUNT_LOCKED = "BLOQUEADO";

/** How long a window lasts until the status says otherwise (the server's `kyc.vigencia_step_up()`). */
export const DEFAULT_WINDOW_SECONDS = 300;
/** Minutes an account stays locked after five wrong tries (the backend's MINUTOS_BLOQUEO). */
export const LOCK_MINUTES = 15;
/** A window this close to its end is not worth resuming on: verify again. */
const MIN_USEFUL_SECONDS = 10;
const MAX_SECONDS = 86_400;

/** What the person sees after a lockout that ended this session. */
export const SESSION_LOCKED_MESSAGE = t("stepup.too_many_failed_attempts_for_your", { LOCK_MINUTES });
/** ...and after a lockout from somewhere else: this session stays, the check cannot run. */
export const ACCOUNT_LOCKED_MESSAGE = t("stepup.too_many_failed_attempts_your_account", { LOCK_MINUTES });

/** The check's own words where the general ones would not fit (there is no "current" password here). */
const CHECK_MESSAGES: Readonly<Record<string, string>> = {
  CONTRASENA_ACTUAL_INCORRECTA: t("stepup.that_password_is_not_correct"),
  CODIGO_RECUPERACION_INVALIDO: t("stepup.that_recovery_code_is_not_valid"),
  PASSKEY_RECHAZADA: t("stepup.your_passkey_could_not_be_verified"),
};

/** Thrown to the action when the person closes the check: the action shows `message` and nothing happened. */
export class StepUpCancelled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepUpCancelled";
  }
}

interface ErrorLike {
  status?: unknown;
  code?: unknown;
  remainingAttempts?: unknown;
}

function fields(error: unknown): ErrorLike {
  return typeof error === "object" && error !== null ? (error as ErrorLike) : {};
}

/** Does this error (an ApiError) ask for a fresh check first? */
export function isStepUpRequired(error: unknown): boolean {
  const { status, code } = fields(error);
  return status === 403 && code === STEP_UP_REQUIRED;
}

function methodOf(value: unknown): StepUpMethod | null {
  if (value === "PASSKEY") return "passkey";
  if (value === "TOTP") return "totp";
  if (value === "CODIGO_RECUPERACION") return "recovery";
  if (value === "CONTRASENA") return "password";
  return null;
}

/** The accepted methods: known, without repeats, the preferred one first; null when malformed. */
function methodsOf(value: unknown, preferred: StepUpMethod): StepUpMethod[] | null {
  // A server from before migration 0027 names only one.
  if (value === undefined) return [preferred];
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return null;
  const methods: StepUpMethod[] = [];
  for (const raw of value) {
    const method = methodOf(raw);
    if (method === null || methods.includes(method)) return null;
    methods.push(method);
  }
  return methods[0] === preferred ? methods : null;
}

function isInstant(value: unknown): value is string {
  return isText(value, 64) && !Number.isNaN(Date.parse(value));
}

function isSeconds(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** GET /api/v1/auth/step-up; null if malformed. */
export function parseStepUpStatus(body: unknown): StepUpStatus | null {
  if (!isRecord(body)) return null;
  const { metodo, metodos, valido_hasta, segundos_restantes, vigencia_segundos } = body;
  const method = methodOf(metodo);
  if (method === null || !isSeconds(vigencia_segundos, MAX_SECONDS) || vigencia_segundos === 0) return null;
  const methods = methodsOf(metodos, method);
  if (methods === null) return null;
  if (!isSeconds(segundos_restantes, vigencia_segundos)) return null;
  if (!(valido_hasta === null || isInstant(valido_hasta))) return null;
  // Without a window, nothing is left of it.
  if (valido_hasta === null && segundos_restantes !== 0) return null;
  return {
    method,
    methods,
    validUntil: valido_hasta,
    remainingSeconds: segundos_restantes,
    windowSeconds: vigencia_segundos,
  };
}

/** POST /api/v1/auth/step-up; null if malformed (the window is open all the same: it answered 2xx). */
export function parseStepUpWindow(body: unknown): StepUpWindow | null {
  if (!isRecord(body)) return null;
  const { metodo, valido_hasta, segundos } = body;
  const method = methodOf(metodo);
  if (method === null || !isInstant(valido_hasta) || !isSeconds(segundos, MAX_SECONDS)) return null;
  return { method, validUntil: valido_hasta, seconds: segundos };
}

/** The session is already verified (another tab, a moment ago): the action can go on without asking. */
export function isVerified(status: StepUpStatus): boolean {
  return status.validUntil !== null && status.remainingSeconds >= MIN_USEFUL_SECONDS;
}

/** The request body: the code's six digits, the recovery code, the password exactly as typed, or the passkey's signature. */
export function stepUpBody(
  credential: StepUpCredential,
):
  | { codigo: string }
  | { password: string }
  | { codigo_recuperacion: string }
  | { passkey: { ceremony_id: string; credential: unknown } } {
  switch (credential.method) {
    case "totp":
      return { codigo: normalizeTotpInput(credential.code) };
    case "recovery":
      return { codigo_recuperacion: canonicalRecoveryCode(credential.code) ?? credential.code.trim() };
    case "passkey":
      return { passkey: { ceremony_id: credential.ceremonyId, credential: credential.credential } };
    case "password":
      return { password: credential.password };
  }
}

/** Complete enough to send: six digits, a whole recovery code, a password, or a signature. */
export function credentialReady(credential: StepUpCredential): boolean {
  switch (credential.method) {
    case "totp":
      return isTotpCode(normalizeTotpInput(credential.code));
    case "recovery":
      return canonicalRecoveryCode(credential.code) !== null;
    case "passkey":
      return true;
    case "password":
      return credential.password !== "";
  }
}

/** How each method is offered as an alternative: "Use your authenticator app". */
export const METHOD_LABELS: Readonly<Record<StepUpMethod, string>> = {
  passkey: t("stepup.use_your_passkey"),
  totp: t("stepup.use_your_authenticator_app"),
  recovery: t("stepup.use_a_recovery_code"),
  password: t("stepup.use_your_password"),
};

/** "5 minutes", "1 minute": a window's length in words. */
export function windowLabel(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `${minutes} ${minutes === 1 ? t("stepup.minute") : t("stepup.minutes")}`;
}

/** "3 attempts left before your account locks for 15 minutes." */
export function attemptsLeftLabel(remaining: number): string {
  if (remaining <= 1) return t("stepup.last_attempt_before_your_account_locks", { LOCK_MINUTES });
  return t("stepup.attempts_left_before_your_account_locks", { remaining, LOCK_MINUTES });
}

/** What the check shows after a refused try. */
export interface StepUpFeedback {
  message: string;
  /** Tries left before the lockout (the server counts them together with sign-ins). */
  remainingAttempts: number | null;
  /** The account is locked: no more tries from here. */
  locked: boolean;
  /** The session is over (this try locked the account, or it had already ended): sign in again. */
  sessionEnded: boolean;
}

/** The feedback for `error`; `describe` turns any other error into its English message. */
export function stepUpFeedback(error: unknown, describe: (error: unknown) => string): StepUpFeedback {
  const { status, code, remainingAttempts } = fields(error);
  if (code === SESSION_LOCKED) {
    return {
      message: SESSION_LOCKED_MESSAGE,
      remainingAttempts: 0,
      locked: true,
      sessionEnded: true,
    };
  }
  if (code === ACCOUNT_LOCKED) {
    return {
      message: ACCOUNT_LOCKED_MESSAGE,
      remainingAttempts: null,
      locked: true,
      sessionEnded: false,
    };
  }
  const own = typeof code === "string" && Object.hasOwn(CHECK_MESSAGES, code) ? CHECK_MESSAGES[code] : undefined;
  return {
    message: own ?? describe(error),
    remainingAttempts: isSeconds(remainingAttempts, 99) ? remainingAttempts : null,
    locked: false,
    sessionEnded: status === 401,
  };
}

/** The check before a withdrawal: "Withdraw $1,250.50", "To BBVA ••0019, by SPEI". */
export function withdrawalCheck(amount: string, account: string): StepUpRequest {
  return {
    action: t("stepup.withdraw", { amount: formatMoney(amount) }),
    detail: t("stepup.to_by_spei", { account }),
    cancelled: t("stepup.not_confirmed_nothing_was_sent"),
  };
}

/** The check before paying with gold: "Pay $1,000.00 with gold", "To BBVA ••0019, by SPEI · sells 427.671 mg". */
export function goldPaymentCheck(amount: string, destination: string, goldMg: string): StepUpRequest {
  return {
    action: t("stepup.pay_with_gold", { amount: formatMoney(amount) }),
    detail: t("stepup.to_by_spei_sells", { destination, goldMg }),
    cancelled: t("stepup.not_confirmed_no_gold_was_sold"),
  };
}

/** The check before selling gold: "Sell 12.5 mg", "Pays $29.22 into your vault". */
export function goldSaleCheck(goldMg: string, mxn: string): StepUpRequest {
  return {
    action: t("stepup.sell_gold", { goldMg: formatMg(goldMg) }),
    detail: t("stepup.pays_into_your_vault", { amount: formatMoney(mxn) }),
    cancelled: t("stepup.not_confirmed_no_gold_was_sold"),
  };
}

/** The check before linking a bank account: "Link Banorte •••• 0071", confirmed by a 1-cent transfer. */
export function linkAccountCheck(account: string): StepUpRequest {
  return {
    action: t("stepup.link", { account }),
    detail: t("stepup.we_send_it_1_cent_to"),
    cancelled: t("stepup.not_confirmed_nothing_was_sent"),
  };
}

/** The check before unlinking one, for good: "Unlink BBVA México •••• 1234". */
export function unlinkAccountCheck(account: string): StepUpRequest {
  return {
    action: t("stepup.unlink", { account }),
    detail: t("stepup.withdrawals_can_no_longer_go_to"),
    cancelled: t("stepup.not_confirmed_the_account_is_still"),
  };
}

/** "60.00" -> "60", "33.30" -> "33.3": a share as people say it. */
function shareLabel(percent: string): string {
  const p = percent.trim();
  return p.includes(".") ? p.replace(/\.?0+$/, "") : p;
}

/** The check before saving the beneficiaries: who, and each one's share. */
export function designationCheck(drafts: readonly { fullName: string; percent: string }[]): StepUpRequest {
  const cancelled = t("stepup.not_confirmed_nothing_was_saved");
  if (drafts.length === 0) {
    return {
      action: t("stepup.remove_every_beneficiary"),
      detail: t("stepup.saves_a_version_with_no_one"),
      cancelled,
    };
  }
  return {
    action: t("stepup.save", { length: drafts.length, choice: drafts.length === 1 ? t("stepup.beneficiary_word") : t("stepup.beneficiaries_word") }),
    detail: drafts.map((d) => `${d.fullName.trim().replace(/\s+/g, " ")} ${shareLabel(d.percent)}%`).join(" · "),
    cancelled,
  };
}
