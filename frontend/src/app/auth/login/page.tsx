"use client";

import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Fingerprint, KeyRound, LogIn, ShieldCheck } from "lucide-react";

import { PasswordInput } from "@/components/ui/password-input";
import { Alert, Button, Field, Input } from "@/components/ui/primitives";
import { MFA_SETUP_PATH, NO_CONSOLE_MESSAGE, homeAfterSignIn, useClientHomeRedirect } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import type { Sesion } from "@/lib/api/types";
import { isTotpCode, normalizeTotpInput } from "@/lib/mfa";
import { formatRecoveryInput, isRecoveryCode } from "@/lib/recovery-codes";
import { closePasskeyPrompt } from "@/lib/passkey-prompt";
import { isPasskeyCancelled, isPasskeySupported, passkeyErrorMessage } from "@/lib/webauthn";
import { isPendingUsable, passkeySignIn, useAuthStore } from "@/store/auth";
import { t } from "@/lib/i18n";

/*
 * Sign in: email and password, or a passkey (roadmap item 19).
 *
 * - "Sign in with a passkey" asks the device for a passkey it holds for this
 *   site (Face ID, Touch ID, Windows Hello, a security key): no email, no
 *   password, no code. The fingerprint or face never leaves the device.
 * - With two-step verification on, the password leads to a second step: the
 *   authenticator code or, when the phone is out of reach, a recovery code.
 */

type Notice = { tone: "error" | "info"; text: string };

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const login = useAuthStore((s) => s.login);
  const loginWithPasskey = useAuthStore((s) => s.loginWithPasskey);
  const verifyMfa = useAuthStore((s) => s.verifyMfa);
  const pending = useAuthStore((s) => s.pending);
  const clearPending = useAuthStore((s) => s.clearPending);
  // Already signed in: verified clients go to the dashboard, the rest to
  // onboarding; compliance officers and auditors to the compliance console.
  const { claim, release } = useClientHomeRedirect();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  // Known after mounting only (null until then): the server renders without `window`.
  const [passkeys, setPasskeys] = useState<boolean | null>(null);
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPasskeys(isPasskeySupported());
    return closePasskeyPrompt;
  }, []);

  // Second step: the password was right and the authenticator code is missing.
  const verifying = pending?.kind === "verify" && isPendingUsable(pending);

  useEffect(() => {
    if (verifying) codeInput.current?.focus();
  }, [verifying, useRecovery]);

  // The session starts: each role goes to its own home.
  const enter = async (session: Sesion) => {
    const home = await homeAfterSignIn(session);
    if (home) {
      router.replace(home);
      return;
    }
    setNotice({ tone: "error", text: NO_CONSOLE_MESSAGE });
    useAuthStore.getState().logout();
    release();
    setSubmitting(false);
    setPasskeyBusy(false);
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    setSubmitting(true);
    claim();
    try {
      const result = await login(email, password);
      if ("kind" in result) {
        setPassword("");
        if (result.kind === "enroll") {
          // Staff without two-step verification set it up before anything else.
          router.push(MFA_SETUP_PATH);
          return;
        }
        setSubmitting(false);
        return;
      }
      await enter(result);
    } catch (e) {
      release();
      setNotice({ tone: "error", text: describeError(e) });
      setSubmitting(false);
    }
  };

  const onPasskey = async () => {
    setNotice(null);
    setPasskeyBusy(true);
    claim();
    try {
      await enter(await loginWithPasskey());
    } catch (e) {
      release();
      setNotice({
        tone: isPasskeyCancelled(e) ? "info" : "error",
        text: passkeyErrorMessage(e) ?? describeError(e),
      });
      setPasskeyBusy(false);
    }
  };

  const onVerify = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    setSubmitting(true);
    try {
      await enter(await verifyMfa(useRecovery ? { recoveryCode: code } : { code }));
    } catch (e) {
      // An expired sign-in starts over from the password; a wrong code stays here.
      if (e instanceof ApiError && (e.code === "DESAFIO_MFA_VENCIDO" || e.code === "BLOQUEADO")) {
        clearPending();
        release();
      }
      setNotice({ tone: "error", text: describeError(e) });
      setCode("");
      setSubmitting(false);
    }
  };

  const startOver = () => {
    clearPending();
    release();
    setCode("");
    setUseRecovery(false);
    setNotice(null);
  };

  if (verifying) {
    const ready = useRecovery ? isRecoveryCode(code) : isTotpCode(code);
    return (
      <form onSubmit={onVerify} className="space-y-5" noValidate data-testid="two-step-form">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("auth.login.two_step")}</h1>
          <p className="text-sm text-muted">
            {useRecovery ? (
              <>
                {t("auth.login.enter_recovery")} <span className="font-medium text-ink">{pending.email}</span>.{" "}
                {t("auth.login.works_once")}
              </>
            ) : (
              <>
                {t("auth.login.enter_totp")}{" "}
                <span className="font-medium text-ink">{pending.email}</span>.
              </>
            )}
          </p>
        </div>

        {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

        {useRecovery ? (
          <Field
            label={t("auth.login.recovery_label")}
            htmlFor="recovery-code"
            hint={t("auth.login.recovery_hint")}
          >
            <Input
              ref={codeInput}
              id="recovery-code"
              name="recovery-code"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              required
              value={code}
              onChange={(e) => setCode(formatRecoveryInput(e.target.value))}
              placeholder="XXXX-XXXX-XXXX-XXXX"
              className="text-center font-mono text-base tracking-[0.18em] uppercase"
              aria-describedby="recovery-code-hint"
              data-testid="recovery-code-input"
            />
          </Field>
        ) : (
          <Field label={t("auth.login.auth_code")} htmlFor="totp-code" hint={t("auth.login.code_hint")}>
            <Input
              ref={codeInput}
              id="totp-code"
              name="totp-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              enterKeyHint="go"
              pattern="[0-9]*"
              required
              value={code}
              onChange={(e) => setCode(normalizeTotpInput(e.target.value))}
              placeholder="123456"
              className="text-center font-mono text-lg tracking-[0.3em]"
              aria-describedby="totp-code-hint"
            />
          </Field>
        )}

        <Button type="submit" className="w-full" size="lg" loading={submitting} disabled={!ready}>
          <ShieldCheck className="size-4" aria-hidden />
          {t("auth.login.verify")}
        </Button>

        <div className="flex flex-col items-center gap-2 text-sm text-muted">
          <button
            type="button"
            onClick={() => {
              setUseRecovery((v) => !v);
              setCode("");
              setNotice(null);
            }}
            className="font-medium text-accent hover:underline"
            data-testid="toggle-recovery"
          >
            {useRecovery ? t("auth.login.use_app") : t("auth.login.use_recovery")}
          </button>
          <button type="button" onClick={startOver} className="font-medium text-accent hover:underline">
            {t("auth.login.other_account")}
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-5">
      <form onSubmit={onSubmit} className="space-y-5" noValidate>
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("auth.login.sign_in")}</h1>
          <p className="text-sm text-muted">{t("auth.login.access")}</p>
        </div>

        {params.get("expired") === "locked" ? (
          <Alert tone="warning" title={t("auth.login.locked_title")}>
            {t("auth.login.locked_body")}
          </Alert>
        ) : params.get("expired") === "idle" ? (
          <Alert tone="info" title={t("auth.login.idle_title")}>
            {t("auth.login.idle_body")}
          </Alert>
        ) : params.get("expired") ? (
          <Alert tone="info" title={t("auth.login.expired_title")}>
            {t("auth.login.expired_body")}
          </Alert>
        ) : null}
        {params.get("reset") ? (
          <Alert tone="success" title={t("auth.login.changed")}>
            {t("auth.login.new_password")}
          </Alert>
        ) : null}
        {notice ? (
          <Alert tone={notice.tone}>
            <span data-testid="login-notice">{notice.text}</span>
          </Alert>
        ) : null}

        <Field label={t("auth.login.email")} htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            enterKeyHint="next"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={t("auth.email_placeholder")}
          />
        </Field>
        <Field label={t("auth.login.password")} htmlFor="password">
          <PasswordInput
            id="password"
            autoComplete="current-password"
            enterKeyHint="go"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>

        <div className="-mt-2 text-right text-sm">
          <Link href="/auth/forgot-password" className="font-medium text-accent hover:underline">
            {t("auth.login.forgot")}
          </Link>
        </div>

        <Button
          type="submit"
          className="w-full"
          size="lg"
          loading={submitting}
          disabled={!email || !password || passkeyBusy}
        >
          <LogIn className="size-4" aria-hidden />
          {t("auth.login.sign_in")}
        </Button>
      </form>

      {passkeys === false ? (
        <p className="text-center text-xs leading-relaxed text-muted" data-testid="passkey-unsupported">
          {t("auth.login.no_passkeys")}
        </p>
      ) : null}
      {passkeys ? (
        <div className="space-y-4" data-testid="passkey-sign-in">
          <div className="flex items-center gap-3 text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
            <span className="h-px flex-1 bg-border" aria-hidden />
            {t("auth.login.or")}
            <span className="h-px flex-1 bg-border" aria-hidden />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="w-full border-control bg-surface hover:border-action hover:bg-surface-2"
            // Ready by the time of the tap: Safari opens the prompt only straight from it.
            onPointerEnter={() => passkeySignIn.warm()}
            onPointerDown={() => passkeySignIn.warm()}
            onFocus={() => passkeySignIn.warm()}
            onClick={() => void onPasskey()}
            loading={passkeyBusy}
            disabled={submitting}
            data-testid="passkey-sign-in-button"
          >
            {passkeyBusy ? null : <Fingerprint className="size-4 text-synthetic-yellow" aria-hidden />}
            {t("auth.login.passkey")}
          </Button>
          <p className="flex items-start justify-center gap-1.5 text-center text-xs leading-relaxed text-muted">
            <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {t("auth.login.passkey_hint")}
          </p>
        </div>
      ) : null}

      <p className="text-center text-sm text-muted">
        {t("auth.login.new_here")}{" "}
        <Link href="/auth/register" className="font-medium text-accent hover:underline">
          {t("auth.login.open")}
        </Link>
      </p>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
