"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, UserPlus } from "lucide-react";

import { PublishedAgreements } from "@/components/legal/published-agreements";
import { formatDate } from "@/components/ui/data";
import { PasswordInput } from "@/components/ui/password-input";
import { Alert, Button, Field, Input, cx, fieldDescribedBy } from "@/components/ui/primitives";
import { ONBOARDING_PATH, useClientHomeRedirect } from "@/hooks/use-client-home";
import { describeError } from "@/lib/api/client";
import type { RegistroInput, TipoPersona } from "@/lib/api/types";
import { rfcDates, validateCompanyRfc } from "@/lib/company";
import { ComplianceContact } from "@/components/compliance-contact";
import {
  KYC_MESSAGES,
  SEXO_LABELS,
  ageOn,
  cleanIdInput,
  curpNameWarnings,
  entidadName,
  parseCurp,
  rfcCurpCheck,
  todayInMexicoCity,
  validateRfc,
  type ParsedCurp,
} from "@/lib/kyc";
import { useAuthStore } from "@/store/auth";
import { t } from "@/lib/i18n";

const MIN_PASSWORD = 12;

interface FormState {
  tipo: TipoPersona;
  nombre: string;
  paterno: string;
  materno: string;
  email: string;
  password: string;
  confirm: string;
  curp: string;
  rfc: string;
}

type Errors = Partial<Record<keyof FormState, string>>;

/** Form order, for focusing the first invalid input after a failed submit. */
const FIELD_ORDER: Readonly<Record<TipoPersona, readonly (keyof FormState)[]>> = {
  FISICA: ["nombre", "paterno", "email", "password", "confirm", "curp", "rfc"],
  MORAL: ["nombre", "rfc", "email", "password", "confirm"],
};

/** The two kinds of account holder, as the selector offers them. */
const HOLDER_TYPES: readonly { value: TipoPersona; label: string; legal: string }[] = [
  { value: "FISICA", label: t("auth.register.individual"), legal: "Persona física" },
  { value: "MORAL", label: t("auth.register.business"), legal: "Persona moral" },
];

interface IdCheck {
  curp?: string;
  rfc?: string;
  /** Valid CURP of an individual (birth date, sex and state derived from it). */
  parsed: ParsedCurp | null;
  /** Non-blocking: identity verification will go to a manual review. */
  warnings: string[];
}

/**
 * The optional CURP and RFC, checked with the same rules identity
 * verification applies later (src/lib/kyc.ts mirrors backend/src/kyc): a
 * CURP or RFC accepted here will not be rejected at step 1 of onboarding.
 */
function checkIds(f: FormState, today: string): IdCheck {
  const out: IdCheck = { parsed: null, warnings: [] };
  const curp = f.tipo === "FISICA" ? f.curp.trim() : "";
  const rfc = f.rfc.trim().toUpperCase();
  if (curp) {
    const parsed = parseCurp(curp);
    if (!parsed.ok) {
      out.curp = parsed.error;
    } else {
      const age = ageOn(parsed.value.fechaNacimiento, today);
      if (age < 18) out.curp = KYC_MESSAGES.underage;
      else if (age > 120) out.curp = KYC_MESSAGES.implausibleBirth;
      else out.parsed = parsed.value;
    }
  }
  if (rfc) {
    if (f.tipo === "MORAL") {
      // As the backend checks it at sign-up (kyc::rfc_de, rfc::validar_persona_moral): structure, date and check digit.
      const valid = validateCompanyRfc(rfc);
      if (!valid.ok) out.rfc = valid.error;
    } else {
      const valid = validateRfc(rfc);
      if (!valid.ok) {
        out.rfc = valid.error;
      } else if (out.parsed) {
        const cross = rfcCurpCheck(valid.value, out.parsed);
        if (cross.errors[0]) out.rfc = cross.errors[0];
        out.warnings.push(...cross.warnings);
      }
    }
  }
  if (out.parsed && f.nombre.trim() && f.paterno.trim()) {
    out.warnings.push(...curpNameWarnings(out.parsed, f.nombre, f.paterno, f.materno.trim() || null));
  }
  return out;
}

/** Under the company's RFC: what it holds, then the incorporation date it carries once it is valid. */
function companyRfcHint(rfc: string, today: string): string {
  const valid = validateCompanyRfc(rfc);
  if (!valid.ok) return t("auth.register.check_rfc");
  const dates = rfcDates(valid.value).filter((d) => d <= today);
  return dates.length === 1 ? t("auth.register.check_incorporated", { date: formatDate(dates[0] ?? "") }) : t("auth.register.check_ok");
}

function validate(f: FormState, ids: IdCheck): Errors {
  const e: Errors = {};
  if (!f.nombre.trim()) e.nombre = f.tipo === "FISICA" ? t("auth.register.given") : t("auth.register.legal_name");
  if (f.tipo === "FISICA" && !f.paterno.trim()) e.paterno = t("auth.register.paternal");
  // A company's record starts from its RFC: it is required for a Business Treasury account.
  if (f.tipo === "MORAL" && !f.rfc.trim()) e.rfc = t("auth.register.company_rfc_req");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.trim())) e.email = t("auth.register.valid_email");
  if ([...f.password].length < MIN_PASSWORD) e.password = t("auth.register.min_password", { min: MIN_PASSWORD });
  if (f.confirm !== f.password) e.confirm = t("auth.register.mismatch");
  if (ids.curp) e.curp = ids.curp;
  if (ids.rfc) e.rfc = ids.rfc;
  return e;
}

export default function RegisterPage() {
  const router = useRouter();
  const register = useAuthStore((s) => s.register);
  // Already signed in: verified clients go to the dashboard, the rest to onboarding.
  const { claim, release } = useClientHomeRedirect();
  const [form, setForm] = useState<FormState>({
    tipo: "FISICA",
    nombre: "",
    paterno: "",
    materno: "",
    email: "",
    password: "",
    confirm: "",
    curp: "",
    rfc: "",
  });
  const [touched, setTouched] = useState(false);
  // ID fields are checked as soon as they are left, not only on submit.
  const [blurred, setBlurred] = useState<{ curp?: boolean; rfc?: boolean }>({});
  const [idsOpen, setIdsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const ids = checkIds(form, todayInMexicoCity());
  const allErrors = validate(form, ids);
  const errors: Errors = touched
    ? allErrors
    : { ...(blurred.curp ? { curp: allErrors.curp } : {}), ...(blurred.rfc ? { rfc: allErrors.rfc } : {}) };

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    setError(null);
    if (form.tipo === "FISICA" && (allErrors.curp || allErrors.rfc)) setIdsOpen(true);
    const firstInvalid = FIELD_ORDER[form.tipo].find((f) => allErrors[f]);
    if (firstInvalid) {
      // After the commit: the IDs section may only now be opening.
      requestAnimationFrame(() => document.getElementById(firstInvalid)?.focus());
      return;
    }
    const input: RegistroInput = {
      tipo_persona: form.tipo,
      nombre: form.nombre.trim(),
      email: form.email.trim(),
      password: form.password,
      ...(form.tipo === "FISICA" && form.paterno.trim() ? { apellido_paterno: form.paterno.trim() } : {}),
      ...(form.tipo === "FISICA" && form.materno.trim() ? { apellido_materno: form.materno.trim() } : {}),
      ...(form.tipo === "FISICA" && ids.parsed ? { curp: ids.parsed.curp } : {}),
      ...(form.rfc.trim() ? { rfc: form.rfc.trim().toUpperCase() } : {}),
    };
    setSubmitting(true);
    claim();
    try {
      await register(input);
      // Every new client starts with a PENDIENTE KYC file: deposits, transfers
      // and investments stay locked until identity verification (or, for a
      // company, the KYC desk's review of its record) is complete.
      router.replace(ONBOARDING_PATH);
    } catch (e) {
      release();
      setError(describeError(e));
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={onSubmit} className="space-y-5" noValidate>
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{t("auth.register.open")}</h1>
        <p className="text-sm text-muted">
          {form.tipo === "MORAL"
            ? t("auth.register.intro_company")
            : t("auth.register.intro_person")}
        </p>
      </div>

      {error ? <Alert tone="error">{error}</Alert> : null}

      <fieldset className="grid grid-cols-2 gap-1 border border-border bg-surface-2 p-1" data-testid="register-holder-type">
        <legend className="sr-only">{t("auth.register.holder_type")}</legend>
        {HOLDER_TYPES.map(({ value, label, legal }) => (
          <label
            key={value}
            className={cx(
              "cursor-pointer px-3 py-1.5 text-center text-sm font-medium transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent",
              form.tipo === value ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink",
            )}
          >
            <input
              type="radio"
              name="tipo"
              value={value}
              checked={form.tipo === value}
              onChange={() => set("tipo", value)}
              className="sr-only"
            />
            <span className="block">{label}</span>
            <span className="block text-[11px] font-normal italic text-muted">{legal}</span>
          </label>
        ))}
      </fieldset>

      <Field
        label={form.tipo === "FISICA" ? t("auth.register.given_names") : t("auth.register.legal")}
        htmlFor="nombre"
        error={errors.nombre}
        hint={form.tipo === "MORAL" ? t("auth.register.legal_hint") : undefined}
      >
        <Input
          id="nombre"
          autoComplete={form.tipo === "FISICA" ? "given-name" : "organization"}
          value={form.nombre}
          onChange={(e) => set("nombre", e.target.value)}
          invalid={Boolean(errors.nombre)}
          aria-describedby={fieldDescribedBy("nombre", errors.nombre, form.tipo === "MORAL" ? true : undefined)}
        />
      </Field>

      {form.tipo === "MORAL" ? (
        <Field label={t("auth.register.company_rfc")} htmlFor="rfc" error={errors.rfc} hint={companyRfcHint(form.rfc, todayInMexicoCity())}>
          <Input
            id="rfc"
            autoComplete="off"
            spellCheck={false}
            value={form.rfc}
            onChange={(e) => set("rfc", cleanIdInput(e.target.value).slice(0, 12))}
            onBlur={() => setBlurred((b) => ({ ...b, rfc: true }))}
            invalid={Boolean(errors.rfc)}
            aria-describedby={fieldDescribedBy("rfc", errors.rfc, true)}
            className="font-mono uppercase"
          />
        </Field>
      ) : null}

      {form.tipo === "FISICA" ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("auth.register.paterno")} htmlFor="paterno" error={errors.paterno}>
            <Input
              id="paterno"
              autoComplete="family-name"
              value={form.paterno}
              onChange={(e) => set("paterno", e.target.value)}
              invalid={Boolean(errors.paterno)}
            aria-describedby={fieldDescribedBy("paterno", errors.paterno, undefined)}
            />
          </Field>
          <Field label={t("auth.register.materno")} htmlFor="materno" hint={t("auth.register.optional")}>
            <Input
              id="materno"
              value={form.materno}
              onChange={(e) => set("materno", e.target.value)}
              aria-describedby="materno-hint"
            />
          </Field>
        </div>
      ) : null}

      <Field label={t("auth.register.email")} htmlFor="email" error={errors.email}>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          value={form.email}
          onChange={(e) => set("email", e.target.value)}
          invalid={Boolean(errors.email)}
          aria-describedby={fieldDescribedBy("email", errors.email, undefined)}
        />
      </Field>

      {/* One column: beside its "Show" button, half of this card leaves no room to type. */}
      <div className="grid gap-3">
        <Field label={t("auth.register.password")} htmlFor="password" error={errors.password} hint={t("auth.register.password_hint", { min: MIN_PASSWORD })}>
          <PasswordInput
            id="password"
            autoComplete="new-password"
            value={form.password}
            onChange={(e) => set("password", e.target.value)}
            invalid={Boolean(errors.password)}
            aria-describedby={fieldDescribedBy("password", errors.password, t("auth.register.password_hint", { min: MIN_PASSWORD }))}
          />
        </Field>
        <Field label={t("auth.register.confirm")} htmlFor="confirm" error={errors.confirm}>
          <PasswordInput
            id="confirm"
            autoComplete="new-password"
            value={form.confirm}
            onChange={(e) => set("confirm", e.target.value)}
            invalid={Boolean(errors.confirm)}
            aria-describedby={fieldDescribedBy("confirm", errors.confirm, undefined)}
          />
        </Field>
      </div>

      {form.tipo === "FISICA" ? (
        <details
          className="group border border-border px-3 py-2 text-sm"
          open={idsOpen}
          onToggle={(e) => setIdsOpen(e.currentTarget.open)}
        >
          <summary className="cursor-pointer text-ink-2 select-none">{t("auth.register.ids")}</summary>
          {/* One column: an 18-character CURP does not fit in half of the card. */}
          <div className="mt-3 grid gap-3">
            <Field
              label="CURP"
              htmlFor="curp"
              error={errors.curp}
              hint={
                ids.parsed && !allErrors.curp
                  ? `${t("auth.register.born")} ${formatDate(ids.parsed.fechaNacimiento)} · ${SEXO_LABELS[ids.parsed.sexo]} · ${entidadName(ids.parsed.entidad) ?? ids.parsed.entidad}`
                  : t("auth.register.curp_hint")
              }
            >
              <Input
                id="curp"
                autoComplete="off"
                spellCheck={false}
                value={form.curp}
                // Not maxLength: it would cut a pasted value before its spaces are removed.
                onChange={(e) => set("curp", cleanIdInput(e.target.value).slice(0, 18))}
                onBlur={() => setBlurred((b) => ({ ...b, curp: true }))}
                invalid={Boolean(errors.curp)}
                aria-describedby={fieldDescribedBy("curp", errors.curp, true)}
                className="font-mono uppercase"
              />
            </Field>
            <Field label="RFC" htmlFor="rfc" error={errors.rfc} hint={t("auth.register.rfc_hint")}>
              <Input
                id="rfc"
                autoComplete="off"
                spellCheck={false}
                value={form.rfc}
                onChange={(e) => set("rfc", cleanIdInput(e.target.value).slice(0, 13))}
                onBlur={() => setBlurred((b) => ({ ...b, rfc: true }))}
                invalid={Boolean(errors.rfc)}
                aria-describedby={fieldDescribedBy("rfc", errors.rfc, true)}
                className="font-mono uppercase"
              />
            </Field>
          </div>
          {ids.warnings.length && !allErrors.curp && !allErrors.rfc ? (
            <div
              className="mt-3 flex gap-2 border border-warning bg-warning-soft px-3 py-2 text-[12px] leading-relaxed text-warning"
              role="status"
              data-testid="register-id-warnings"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <div className="space-y-1">
                {ids.warnings.map((w) => (
                  <p key={w}>{w}</p>
                ))}
                <p>
                  {t("auth.register.manual_review")}
                </p>
              </div>
            </div>
          ) : null}
        </details>
      ) : null}

      <Button type="submit" className="w-full" size="lg" loading={submitting}>
        <UserPlus className="size-4" aria-hidden />
        {t("auth.register.create")}
      </Button>

      <p className="text-xs leading-relaxed text-ink-2">
        {t("auth.register.privacy")}{" "}
        <ComplianceContact className="font-medium break-all text-accent hover:underline" />
        .
      </p>

      {/* Migration 0037: the full, versioned texts, with their SHA-256. */}
      <PublishedAgreements title={t("auth.register.agreements")} heading="h2" />

      <p className="text-center text-sm text-muted">
        {t("auth.register.already")}{" "}
        <Link href="/auth/login" className="font-medium text-accent hover:underline">
          {t("auth.register.sign_in")}
        </Link>
      </p>
    </form>
  );
}
