"use client";

import { Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Fingerprint, KeyRound, LogIn, ShieldCheck } from "lucide-react";

import { Alert, Button, Field, Input } from "@/components/ui/primitives";
import { MFA_SETUP_PATH, NO_CONSOLE_MESSAGE, homeAfterSignIn, useClientHomeRedirect } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import type { Sesion } from "@/lib/api/types";
import { isTotpCode, normalizeTotpInput } from "@/lib/mfa";
import { formatRecoveryInput, isRecoveryCode } from "@/lib/recovery-codes";
import { closePasskeyPrompt } from "@/lib/passkey-prompt";
import { isPasskeyCancelled, isPasskeySupported, passkeyErrorMessage } from "@/lib/webauthn";
import { isPendingUsable, passkeySecondStep, passkeySignIn, useAuthStore } from "@/store/auth";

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
  const verifyWithPasskey = useAuthStore((s) => s.verifyWithPasskey);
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
  // Known after mounting only: the server renders without `window`.
  const [passkeys, setPasskeys] = useState(false);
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

  const onPasskey = async (ask: () => Promise<Sesion>) => {
    setNotice(null);
    setPasskeyBusy(true);
    claim();
    try {
      await enter(await ask());
    } catch (e) {
      release();
      if (e instanceof ApiError && e.code === "DESAFIO_MFA_VENCIDO") clearPending();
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
          <h1 className="text-xl font-semibold tracking-tight">Two-step verification</h1>
          <p className="text-sm text-muted">
            {useRecovery ? (
              <>
                Enter one of your recovery codes for <span className="font-medium text-ink">{pending.email}</span>. Each
                code works once.
              </>
            ) : (
              <>
                Enter the 6-digit code from your authenticator app for{" "}
                <span className="font-medium text-ink">{pending.email}</span>.
              </>
            )}
          </p>
        </div>

        {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

        {useRecovery ? (
          <Field
            label="Recovery code"
            htmlFor="recovery-code"
            hint="16 letters and numbers, as saved: XXXX-XXXX-XXXX-XXXX."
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
          <Field label="Authentication code" htmlFor="totp-code" hint="The code changes every 30 seconds.">
            <Input
              ref={codeInput}
              id="totp-code"
              name="totp-code"
              inputMode="numeric"
              autoComplete="one-time-code"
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

        <Button type="submit" className="w-full" size="lg" loading={submitting} disabled={!ready || passkeyBusy}>
          <ShieldCheck className="size-4" aria-hidden />
          Verify
        </Button>
        {pending.passkey && passkeys ? (
          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="w-full"
            // Ready by the time of the tap, as on the first step.
            onPointerEnter={() => passkeySecondStep.warm()}
            onPointerDown={() => passkeySecondStep.warm()}
            onFocus={() => passkeySecondStep.warm()}
            onClick={() => void onPasskey(verifyWithPasskey)}
            loading={passkeyBusy}
            disabled={submitting}
            data-testid="passkey-second-step"
          >
            {passkeyBusy ? null : <Fingerprint className="size-4" aria-hidden />}
            Use your passkey instead
          </Button>
        ) : null}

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
            {useRecovery ? "Use your authenticator app instead" : "Can't use your app? Use a recovery code"}
          </button>
          <button type="button" onClick={startOver} className="font-medium text-accent hover:underline">
            Use a different account
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-5">
      <form onSubmit={onSubmit} className="space-y-5" noValidate>
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
          <p className="text-sm text-muted">Access your vault and fixed-term contracts.</p>
        </div>

        {params.get("expired") === "locked" ? (
          <Alert tone="warning" title="Signed out after too many failed attempts">
            For your security, your account is locked for 15 minutes after too many wrong codes or passwords. Sign in
            again once it ends.
          </Alert>
        ) : params.get("expired") === "idle" ? (
          <Alert tone="info" title="Signed out after inactivity">
            For your security, you were signed out after the inactivity time set in Security. Please sign in again.
          </Alert>
        ) : params.get("expired") ? (
          <Alert tone="info" title="Your session expired">
            For your security, sessions end automatically. Please sign in again.
          </Alert>
        ) : null}
        {params.get("reset") ? (
          <Alert tone="success" title="Password changed">
            Sign in with your new password.
          </Alert>
        ) : null}
        {notice ? (
          <Alert tone={notice.tone}>
            <span data-testid="login-notice">{notice.text}</span>
          </Alert>
        ) : null}

        <Field label="Email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
          />
        </Field>
        <Field label="Password" htmlFor="password">
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>

        <div className="-mt-2 text-right text-sm">
          <Link href="/auth/forgot-password" className="font-medium text-accent hover:underline">
            Forgot your password?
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
          Sign in
        </Button>
      </form>

      {passkeys ? (
        <div className="space-y-4" data-testid="passkey-sign-in">
          <div className="flex items-center gap-3 text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
            <span className="h-px flex-1 bg-border" aria-hidden />
            or
            <span className="h-px flex-1 bg-border" aria-hidden />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="w-full border-synthetic-yellow/60 bg-black hover:border-synthetic-yellow hover:bg-synthetic-yellow/10"
            // Ready by the time of the tap: Safari opens the prompt only straight from it.
            onPointerEnter={() => passkeySignIn.warm()}
            onPointerDown={() => passkeySignIn.warm()}
            onFocus={() => passkeySignIn.warm()}
            onClick={() => void onPasskey(loginWithPasskey)}
            loading={passkeyBusy}
            disabled={submitting}
            data-testid="passkey-sign-in-button"
          >
            {passkeyBusy ? null : <Fingerprint className="size-4 text-synthetic-yellow" aria-hidden />}
            Sign in with a passkey
          </Button>
          <p className="flex items-start justify-center gap-1.5 text-center text-xs leading-relaxed text-muted">
            <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Face ID, Touch ID, Windows Hello or a security key. Add one in Security once you&apos;re signed in.
          </p>
        </div>
      ) : null}

      <p className="text-center text-sm text-muted">
        New to Synthetic Capital?{" "}
        <Link href="/auth/register" className="font-medium text-accent hover:underline">
          Open an account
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
