"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { MailCheck } from "lucide-react";

import { Alert, Button, Field, Input } from "@/components/ui/primitives";
import { formatEmailCode, isEmailCode, type EmailCodeSent } from "@/lib/first-factor";

/*
 * The emailed code that adds an account's first passkey or authenticator app
 * (lib/first-factor.ts). The parent keeps the token, checks the code with the
 * server and says what went wrong.
 */
export function EmailCodeForm({
  sent,
  busy,
  error,
  onSubmit,
  onResend,
}: {
  sent: EmailCodeSent;
  busy: boolean;
  error?: string | null;
  onSubmit: (code: string) => void;
  onResend: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");

  // A new code: start over, ready to type.
  useEffect(() => {
    setCode("");
    input.current?.focus();
  }, [sent]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isEmailCode(code) && !busy) onSubmit(code);
  };

  return (
    <form onSubmit={submit} className="space-y-4" noValidate data-testid="email-code-form">
      <p className="text-sm text-ink-2">
        We sent a code to <span className="font-medium text-ink">{sent.sentTo}</span>. Enter it to continue: it proves
        that adding this protection is your decision, not just someone with your password.
      </p>
      {sent.demoCode ? (
        <Alert tone="info">
          Demo: no email is sent. Your code is{" "}
          <span className="font-mono font-semibold" data-testid="email-code-demo">
            {sent.demoCode}
          </span>
        </Alert>
      ) : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      <Field label="Code from your email" htmlFor={id} hint="8 letters and numbers. It works for 10 minutes.">
        <Input
          ref={input}
          id={id}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          required
          value={code}
          onChange={(e) => setCode(formatEmailCode(e.target.value))}
          placeholder="XXXX-XXXX"
          className="text-center font-mono text-lg tracking-[0.2em] uppercase"
          aria-describedby={`${id}-hint`}
          data-testid="email-code-input"
        />
      </Field>
      <Button type="submit" className="w-full" size="lg" loading={busy} disabled={!isEmailCode(code)}>
        <MailCheck className="size-4" aria-hidden />
        Continue
      </Button>
      <button
        type="button"
        onClick={onResend}
        disabled={busy}
        className="block w-full text-center text-sm font-medium text-accent hover:underline disabled:opacity-50"
        data-testid="email-code-resend"
      >
        Send a new code
      </button>
    </form>
  );
}
