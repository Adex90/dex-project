"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Fingerprint, KeyRound, ListChecks, Loader2, LockKeyhole, ShieldCheck, Smartphone } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { normalizeTotpInput } from "@/lib/mfa";
import { formatRecoveryInput } from "@/lib/recovery-codes";
import { CeremonyStore, closePasskeyPrompt, promptPasskey } from "@/lib/passkey-prompt";
import {
  DEFAULT_WINDOW_SECONDS,
  LOCK_MINUTES,
  METHOD_LABELS,
  attemptsLeftLabel,
  credentialReady,
  isVerified,
  parseStepUpStatus,
  stepUpFeedback,
  windowLabel,
  type StepUpFeedback,
} from "@/lib/step-up";
import {
  assertionToJSON,
  parseCeremony,
  parseRequestOptions,
  passkeyErrorMessage,
  type CredentialLike,
} from "@/lib/webauthn";
import type { StepUpCredential, StepUpMethod, StepUpRequest, StepUpStatus } from "@/types/step-up";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Step-up: "Confirm it's you", right before a withdrawal, a change of
 * beneficiaries or a change to the passkeys and recovery codes (roadmap items
 * 22 and 19, migrations 0022 and 0027).
 *
 * - It asks for the strongest credential the client has (GET /auth/step-up
 *   lists them, preferred first): their passkey (Face ID, Touch ID, Windows
 *   Hello, a security key), else the 6-digit authenticator code, else the
 *   account password. A recovery code stands in for the passkey or the app
 *   when the device is out of reach; the other accepted ways are one tap away.
 * - A right answer opens a 5-minute window on this session and the action
 *   that was waiting goes on by itself. A session already verified (another
 *   tab, a moment ago) skips the question.
 * - Every wrong code or password counts toward the sign-in lockout and the
 *   screen says how many tries are left. The one that locks the account also
 *   ends this session. A passkey that fails does not count: it cannot be guessed.
 * - A native <dialog> above whatever opened it (the withdrawal drawer is one
 *   too): focus stays inside, Escape cancels (not while checking), a click
 *   outside does nothing. Sovereign Gold: square, black and charcoal, one gold
 *   action.
 */

export interface StepUpModalProps {
  token: string;
  request: StepUpRequest;
  /** The window is open: the action goes on. */
  onVerified: () => void;
  /** Closed without confirming: nothing happens. */
  onCancel: () => void;
  /** The session is over: a lockout ended it, or it had already ended. */
  onSessionEnded: (reason: "locked" | "expired") => void;
}

const UNREADABLE_STATUS = t("stepup.the_security_check_could_not_start");
const PASSKEY_UNAVAILABLE = t("stepup.your_passkey_check_could_not_start");

const PRIMARY =
  "inline-flex h-12 min-w-0 flex-1 items-center justify-center gap-2 bg-synthetic-yellow px-4 text-sm font-bold tracking-[0.16em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40";

const SECONDARY =
  "inline-flex h-12 items-center justify-center border border-border-strong px-5 text-sm font-semibold text-ink-2 transition-colors hover:border-ink-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40";

const ALTERNATIVE =
  "inline-flex h-10 w-full items-center gap-2.5 border border-border bg-black/40 px-3 text-left text-sm text-ink-2 transition-colors hover:border-synthetic-yellow/60 hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40";

const ICONS: Readonly<Record<StepUpMethod, typeof Fingerprint>> = {
  passkey: Fingerprint,
  totp: Smartphone,
  recovery: ListChecks,
  password: KeyRound,
};

const PROMPTS: Readonly<Record<StepUpMethod, string>> = {
  passkey: t("stepup.use_your_passkey_your_device_asks"),
  totp: t("stepup.enter_the_6_digit_code_your"),
  recovery: t("stepup.enter_one_of_your_recovery_codes"),
  password: t("stepup.enter_your_account_password"),
};

export function StepUpModal({ token, request, onVerified, onCancel, onSessionEnded }: StepUpModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const inputId = useId();
  const feedbackId = useId();
  const [status, setStatus] = useState<StepUpStatus | null>(null);
  const [chosen, setChosen] = useState<StepUpMethod | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadRound, setLoadRound] = useState(0);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<StepUpFeedback | null>(null);
  // The page's callbacks, current at every render: the status request below runs once per check.
  const callbacks = useRef({ onVerified, onSessionEnded });
  useEffect(() => {
    callbacks.current = { onVerified, onSessionEnded };
  });

  // The passkey's options, fetched as soon as the check offers it: Safari opens
  // the prompt only straight from the tap.
  const [ceremonies] = useState(
    () =>
      new CeremonyStore(async () => {
        const ceremony = parseCeremony(await api.stepUpPasskeyStart(token), parseRequestOptions);
        if (!ceremony) throw new Error(PASSKEY_UNAVAILABLE);
        return ceremony;
      }),
  );
  useEffect(() => closePasskeyPrompt, []);

  // A modal from the first frame, above whatever opened it.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  // Which credentials the server accepts, and whether the session is verified already.
  useEffect(() => {
    const controller = new AbortController();
    api.stepUpStatus(token, controller.signal).then(
      (body) => {
        const parsed = parseStepUpStatus(body);
        if (!parsed) {
          setLoadError(UNREADABLE_STATUS);
          return;
        }
        if (isVerified(parsed)) {
          callbacks.current.onVerified();
          return;
        }
        setStatus(parsed);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.isUnauthorized) {
          callbacks.current.onSessionEnded("expired");
          return;
        }
        setLoadError(describeError(error));
      },
    );
    return () => controller.abort();
  }, [token, loadRound]);

  const method: StepUpMethod | null = chosen ?? status?.method ?? null;
  const typed = method === "totp" || method === "password" || method === "recovery";

  useEffect(() => {
    if (method === "passkey") ceremonies.warm();
  }, [method, ceremonies]);

  // The field takes the focus when it appears, and again after a refused try.
  useEffect(() => {
    if (status && typed && !busy && !feedback?.locked) inputRef.current?.focus();
  }, [status, typed, method, busy, feedback]);

  const credential: StepUpCredential | null =
    method === "totp"
      ? { method, code: value }
      : method === "password"
        ? { method, password: value }
        : method === "recovery"
          ? { method, code: value }
          : null;
  const ready = credential !== null && credentialReady(credential) && !busy && !feedback?.locked;
  const windowText = windowLabel(status?.windowSeconds ?? DEFAULT_WINDOW_SECONDS);
  const alternatives = status?.methods.filter((m) => m !== method) ?? [];

  function close() {
    if (busy) return;
    if (feedback?.sessionEnded) onSessionEnded("locked");
    else onCancel();
  }

  function choose(next: StepUpMethod) {
    setChosen(next);
    setValue("");
    setFeedback(null);
  }

  /** A refused try: say why, or end here when the session is over. */
  function refused(error: unknown) {
    const next = stepUpFeedback(error, describeError);
    if (next.sessionEnded && !next.locked) {
      onSessionEnded("expired");
      return;
    }
    setFeedback(next);
    setValue("");
    setBusy(false);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!ready || !credential) return;
    setBusy(true);
    setFeedback(null);
    try {
      // A 2xx opened the window, whatever its body says.
      await api.stepUp(token, credential);
      onVerified();
    } catch (error) {
      refused(error);
    }
  }

  async function confirmWithPasskey() {
    if (busy || feedback?.locked) return;
    setBusy(true);
    setFeedback(null);
    let ceremonyId;
    let assertion;
    try {
      const signed = await promptPasskey(ceremonies, (publicKey, signal) =>
        navigator.credentials.get({ publicKey, signal }),
      );
      ceremonyId = signed.ceremonyId;
      assertion = assertionToJSON(signed.answer as unknown as CredentialLike);
    } catch (error) {
      if (error instanceof ApiError) {
        refused(error);
        return;
      }
      setFeedback({
        message: passkeyErrorMessage(error) ?? PASSKEY_UNAVAILABLE,
        remainingAttempts: null,
        locked: false,
        sessionEnded: false,
      });
      setBusy(false);
      return;
    }
    try {
      await api.stepUp(token, { method: "passkey", ceremonyId, credential: assertion });
      onVerified();
    } catch (error) {
      refused(error);
    }
  }

  const Icon = method ? ICONS[method] : KeyRound;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        // Escape: the page decides what closing means.
        event.preventDefault();
        close();
      }}
      className={cx(
        // Phone: a sheet along the bottom edge. Wider: a panel in the middle.
        "inset-0 mx-0 mt-auto mb-0 h-fit max-h-[92dvh] w-full max-w-full overflow-y-auto p-0",
        "border-t-2 border-synthetic-yellow bg-surface text-ink sm:m-auto sm:max-w-md sm:border sm:border-t-2 sm:border-x-border sm:border-b-border",
        "backdrop:bg-black/80 backdrop:backdrop-blur-[2px]",
        "transition duration-200 starting:translate-y-6 starting:opacity-0 motion-reduce:transition-none",
      )}
      data-testid="step-up-modal"
      data-method={method ?? "loading"}
      data-state={feedback?.locked ? "locked" : busy ? "checking" : "ready"}
    >
      <header className="border-b border-border px-5 pt-4 pb-3.5">
        <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          <ShieldCheck className="size-3.5" aria-hidden />{" "}{t("stepup.security_check")}
        </p>
        <h2 id={titleId} className="mt-1 text-base font-semibold tracking-tight">
          {t("stepup.confirm_it_s_you")}
        </h2>
      </header>

      <form onSubmit={onSubmit} noValidate>
        <div className="space-y-4 px-5 py-5">
          <div className="border border-border bg-black/40 px-4 py-3" data-testid="step-up-action">
            <p className="text-[10px] font-semibold tracking-[0.2em] text-muted uppercase">{t("stepup.waiting_for_you")}</p>
            <p className="mt-1 text-sm font-semibold break-words text-ink">{request.action}</p>
            {request.detail ? <p className="mt-0.5 text-xs break-words text-ink-2">{request.detail}</p> : null}
          </div>

          <p id={descriptionId} className="text-sm leading-relaxed text-ink-2">
            {tx("stepup.once_confirmed_sensitive_actions_stay_unlocked", { choice: method ? PROMPTS[method] : t("stepup.sensitive_actions_need_a_fresh_check"), windowText })}
          </p>

          {loadError ? (
            <div role="alert" className="border border-danger/40 bg-danger-soft px-3 py-3 text-sm text-danger">
              <p>{loadError}</p>
              <button
                type="button"
                onClick={() => {
                  setLoadError(null);
                  setLoadRound((n) => n + 1);
                }}
                className="mt-2 text-xs font-semibold tracking-[0.16em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
              >
                {t("stepup.try_again")}
              </button>
            </div>
          ) : status === null ? (
            <div className="flex h-14 items-center gap-2 text-sm text-muted" aria-busy="true">
              <Loader2 className="size-4 animate-spin text-synthetic-yellow" aria-hidden />{" "}{t("stepup.preparing_the_check")}
            </div>
          ) : feedback?.locked ? null : method === "passkey" ? (
            <button
              type="button"
              onClick={() => void confirmWithPasskey()}
              disabled={busy}
              className="flex w-full items-center gap-4 border border-synthetic-yellow/50 bg-synthetic-yellow/[0.06] px-4 py-4 text-left transition-colors hover:border-synthetic-yellow hover:bg-synthetic-yellow/10 focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:cursor-wait disabled:opacity-70"
              data-testid="step-up-passkey"
            >
              <span className="flex size-11 shrink-0 items-center justify-center bg-synthetic-yellow text-black">
                {busy ? (
                  <Loader2 className="size-5 animate-spin" aria-hidden />
                ) : (
                  <Fingerprint className="size-5" aria-hidden />
                )}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-ink">
                  {busy ? t("stepup.waiting_for_your_passkey") : t("stepup.use_your_passkey")}
                </span>
                <span className="block text-xs text-muted">{t("stepup.face_id_touch_id_windows_hello")}</span>
              </span>
            </button>
          ) : (
            <div className="space-y-1.5">
              <label htmlFor={inputId} className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
                <Icon className="size-3.5 text-synthetic-yellow" aria-hidden />
                {method === "totp" ? t("stepup.authenticator_code") : method === "recovery" ? t("stepup.recovery_code") : t("stepup.password")}
              </label>
              {method === "totp" ? (
                <input
                  ref={inputRef}
                  id={inputId}
                  value={value}
                  onChange={(e) => {
                    setValue(normalizeTotpInput(e.target.value));
                    setFeedback(null);
                  }}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]*"
                  maxLength={7}
                  placeholder="000000"
                  disabled={busy}
                  aria-invalid={feedback ? true : undefined}
                  aria-describedby={feedback ? feedbackId : undefined}
                  className="h-16 w-full border border-border-strong bg-black px-4 text-center font-mono text-3xl font-semibold tracking-[0.5em] text-ink tabular-nums placeholder:text-muted/40 focus:border-synthetic-yellow focus:ring-1 focus:ring-synthetic-yellow focus:outline-none disabled:opacity-60"
                  data-testid="step-up-code"
                />
              ) : method === "recovery" ? (
                <input
                  ref={inputRef}
                  id={inputId}
                  value={value}
                  onChange={(e) => {
                    setValue(formatRecoveryInput(e.target.value));
                    setFeedback(null);
                  }}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={19}
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  disabled={busy}
                  aria-invalid={feedback ? true : undefined}
                  aria-describedby={feedback ? feedbackId : undefined}
                  className="h-14 w-full border border-border-strong bg-black px-3 text-center font-mono text-lg font-semibold tracking-[0.14em] text-ink uppercase placeholder:text-muted/40 focus:border-synthetic-yellow focus:ring-1 focus:ring-synthetic-yellow focus:outline-none disabled:opacity-60 sm:text-xl"
                  data-testid="step-up-recovery"
                />
              ) : (
                <input
                  ref={inputRef}
                  id={inputId}
                  type="password"
                  value={value}
                  onChange={(e) => {
                    setValue(e.target.value);
                    setFeedback(null);
                  }}
                  autoComplete="current-password"
                  maxLength={128}
                  disabled={busy}
                  aria-invalid={feedback ? true : undefined}
                  aria-describedby={feedback ? feedbackId : undefined}
                  className="h-12 w-full border border-border-strong bg-black px-4 text-base text-ink focus:border-synthetic-yellow focus:ring-1 focus:ring-synthetic-yellow focus:outline-none disabled:opacity-60"
                  data-testid="step-up-password"
                />
              )}
            </div>
          )}

          {feedback ? (
            <div
              id={feedbackId}
              role="alert"
              className={cx(
                "flex gap-2.5 border px-3 py-3 text-sm",
                feedback.locked
                  ? "border-danger/50 bg-danger-soft text-danger"
                  : "border-warning/40 bg-warning-soft text-warning",
              )}
              data-testid="step-up-error"
            >
              <LockKeyhole className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="font-semibold">{feedback.message}</p>
                {!feedback.locked && feedback.remainingAttempts !== null ? (
                  <p className="text-[13px]" data-testid="step-up-attempts">
                    {attemptsLeftLabel(feedback.remainingAttempts)}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}

          {status && !feedback?.locked && alternatives.length > 0 ? (
            <div className="space-y-2" data-testid="step-up-alternatives">
              <p className="text-[10px] font-semibold tracking-[0.2em] text-muted uppercase">{t("stepup.other_ways_to_confirm")}</p>
              {alternatives.map((alternative) => {
                const AltIcon = ICONS[alternative];
                return (
                  <button
                    key={alternative}
                    type="button"
                    onClick={() => choose(alternative)}
                    disabled={busy}
                    className={ALTERNATIVE}
                    data-testid={`step-up-use-${alternative}`}
                  >
                    <AltIcon className="size-4 shrink-0 text-synthetic-yellow" aria-hidden />
                    {METHOD_LABELS[alternative]}
                  </button>
                );
              })}
            </div>
          ) : null}

          {method === "password" && !feedback?.locked ? (
            <p className="text-xs leading-relaxed text-balance text-muted">
              {t("stepup.add_a_passkey_or_turn_on")}
            </p>
          ) : null}
        </div>

        <footer className="space-y-3 border-t border-border px-5 py-4">
          <div className="flex gap-2">
            {feedback?.locked ? (
              feedback.sessionEnded ? (
                <button
                  type="button"
                  onClick={() => onSessionEnded("locked")}
                  className={PRIMARY}
                  data-testid="step-up-sign-in"
                >
                  {t("stepup.sign_in_again")}
                </button>
              ) : (
                <button type="button" onClick={onCancel} className={PRIMARY} data-testid="step-up-close">
                  {t("stepup.close")}
                </button>
              )
            ) : (
              <>
                <button
                  type="button"
                  onClick={close}
                  disabled={busy}
                  className={cx(SECONDARY, method === "passkey" && "flex-1")}
                  data-testid="step-up-cancel"
                >
                  {t("stepup.cancel")}
                </button>
                {method === "passkey" ? null : (
                  <button type="submit" disabled={!ready} className={PRIMARY} data-testid="step-up-submit">
                    {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
                    {busy ? t("stepup.checking") : t("stepup.verify_and_continue")}
                  </button>
                )}
              </>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-balance text-muted">
            {tx("stepup.five_wrong_codes_or_passwords_lock", { LOCK_MINUTES })}
          </p>
        </footer>
      </form>
    </dialog>
  );
}
