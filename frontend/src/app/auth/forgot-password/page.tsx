"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Mail } from "lucide-react";

import { Alert, Button, Field, Input } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { t } from "@/lib/i18n";

/**
 * Asks for a password reset link. The answer is the same whether or not the
 * email has an account, so this page never reveals who is a customer.
 */
export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.forgotPassword(email.trim());
      setSent(true);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setSubmitting(false);
    }
  };

  if (sent) {
    return (
      <div className="space-y-5">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("auth.forgot.check")}</h1>
        </div>
        <Alert tone="success" title={t("auth.forgot.received")}>
          {t("auth.forgot.if_exists")} <span className="font-medium">{email.trim()}</span>, {t("auth.forgot.link_sent")}
        </Alert>
        <p className="text-center text-sm text-muted">
          <Link href="/auth/login" className="font-medium text-accent hover:underline">
            {t("auth.forgot.back")}
          </Link>
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="space-y-5" noValidate>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{t("auth.forgot.title")}</h1>
        <p className="text-sm text-muted">{t("auth.forgot.intro")}</p>
      </div>

      {error ? <Alert tone="error">{error}</Alert> : null}

      <Field label={t("auth.forgot.email")} htmlFor="email">
        <Input
          id="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={t("auth.email_placeholder")}
        />
      </Field>

      <Button type="submit" className="w-full" size="lg" loading={submitting} disabled={!email.includes("@")}>
        <Mail className="size-4" aria-hidden />
        {t("auth.forgot.send")}
      </Button>

      <p className="text-center text-sm text-muted">
        {t("auth.forgot.remembered")}{" "}
        <Link href="/auth/login" className="font-medium text-accent hover:underline">
          {t("auth.forgot.sign_in")}
        </Link>
      </p>
    </form>
  );
}
