"use client";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowRight, Save } from "lucide-react";

import { Alert, Button } from "@/components/ui/primitives";
import { dropDraft, keepDraft, readDraft } from "@/lib/drafts";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { DatosGuardados, VistaExpediente } from "@/lib/api/types";
import {
  ESTADOS,
  PROFILE_LABELS,
  PROFILE_MAX_LENGTH,
  SEXO_LABELS,
  checkProfile,
  cleanIdInput,
  describeKycMessage,
  entidadName,
  todayInMexicoCity,
  type ProfileField,
} from "@/lib/kyc";

import {
  PROFILE_FIELDS,
  PROFILE_INPUT_IDS,
  profileFormFromFile,
  profileInputFromForm,
  profileProblem,
  type ProfileForm,
} from "./logic";
import { FormField, OkNote } from "./parts";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";
import { LOCALE } from "@/lib/i18n/format";
import { useAuthStore } from "@/store/auth";

const birthDate = new Intl.DateTimeFormat(LOCALE, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** Fields whose error appears as soon as they are complete, without waiting for blur. */
const COMPLETE_AT: Partial<Record<ProfileField, number>> = { curp: 18, rfc: 13, codigo_postal: 5 };

function focusField(field: ProfileField) {
  document.getElementById(PROFILE_INPUT_IDS[field])?.focus();
}

/** Step 1: names, CURP, RFC and home address, validated as the customer types. */
export function StepPersonal({
  token,
  file,
  onSaved,
  onContinue,
  onReload,
  onUnauthorized,
}: {
  token: string;
  file: VistaExpediente;
  onSaved: (saved: DatosGuardados) => void;
  onContinue: () => void;
  onReload: () => void;
  onUnauthorized: () => void;
}) {
  // What was typed and not saved survives an idle sign-out (lib/drafts.ts).
  const draftKey = `kyc:${useAuthStore((s) => s.clientId)}`;
  const [form, setForm] = useState<ProfileForm>(() => readDraft<ProfileForm>(draftKey) ?? profileFormFromFile(file));
  const [touched, setTouched] = useState<Partial<Record<ProfileField, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Partial<Record<ProfileField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ snapshot: string; warnings: string[] } | null>(null);
  const savedAlertRef = useRef<HTMLDivElement>(null);

  const today = useMemo(() => todayInMexicoCity(), []);
  const check = useMemo(() => checkProfile(profileInputFromForm(form), today), [form, today]);

  const set = (field: ProfileField, value: string) => {
    setForm((f) => {
      const next = { ...f, [field]: value };
      keepDraft(draftKey, next);
      return next;
    });
    setServerErrors((e) => {
      if (!(field in e)) return e;
      const next = { ...e };
      delete next[field];
      return next;
    });
  };
  const touch = (field: ProfileField) => setTouched((t) => (t[field] ? t : { ...t, [field]: true }));

  const visible = (field: ProfileField) => {
    const complete = COMPLETE_AT[field];
    return submitted || Boolean(touched[field]) || (complete !== undefined && form[field].length >= complete);
  };
  const errorFor = (field: ProfileField): string | undefined =>
    serverErrors[field] ?? (visible(field) ? check.errors[field] : undefined);

  const summary = submitted
    ? PROFILE_FIELDS.flatMap((f) => {
        const message = errorFor(f);
        return message ? [{ field: f, message }] : [];
      })
    : [];

  const savedCurrent = saved !== null && saved.snapshot === JSON.stringify(form);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setFormError(null);
    const body = check.body;
    if (!body) {
      const first = PROFILE_FIELDS.find((f) => check.errors[f]);
      if (first) focusField(first);
      return;
    }
    setSaving(true);
    try {
      const result = await api.kycSaveProfile(token, body);
      dropDraft(draftKey);
      onSaved(result);
      if (result.advertencias.length === 0) {
        onContinue();
        return;
      }
      setSaved({ snapshot: JSON.stringify(form), warnings: result.advertencias.map(describeKycMessage) });
      requestAnimationFrame(() => savedAlertRef.current?.focus());
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      const problem = error instanceof ApiError ? profileProblem(error.code, error.message) : null;
      if (problem) {
        setFormError(problem.message);
        if (problem.field) {
          setServerErrors({ [problem.field]: problem.message });
          focusField(problem.field);
        }
        if (problem.reload) onReload();
      } else {
        setFormError(describeError(error));
      }
    } finally {
      setSaving(false);
    }
  };

  const text = (field: ProfileField, props: { autoComplete?: string; optional?: boolean; hint?: string; className?: string } = {}) => (
    <FormField
      id={PROFILE_INPUT_IDS[field]}
      label={PROFILE_LABELS[field]}
      optional={props.optional}
      hint={props.hint}
      error={errorFor(field)}
      className={props.className}
      value={form[field]}
      autoComplete={props.autoComplete ?? "off"}
      maxLength={field in PROFILE_MAX_LENGTH ? PROFILE_MAX_LENGTH[field as keyof typeof PROFILE_MAX_LENGTH] : undefined}
      onChange={(e) => set(field, e.target.value)}
      onBlur={() => touch(field)}
    />
  );

  const curp = check.curp;
  const rfcOk = curp !== null && !check.errors.rfc && form.rfc.length === 13;

  return (
    <form onSubmit={onSubmit} className="space-y-6" noValidate aria-describedby="step1-intro">
      <p id="step1-intro" className="sr-only">
        {t("verify.all_fields_are_required_unless_marked")}
      </p>

      {formError ? <Alert tone="error">{formError}</Alert> : null}

      {summary.length > 0 ? (
        <Alert tone="error" title={summary.length === 1 ? t("verify.check_1_field") : t("verify.check_fields", { length: summary.length })}>
          <ul className="list-disc space-y-0.5 pl-4">
            {summary.map(({ field, message }) => (
              <li key={field}>
                <a
                  href={`#${PROFILE_INPUT_IDS[field]}`}
                  className="underline underline-offset-2"
                  onClick={(e) => {
                    e.preventDefault();
                    focusField(field);
                  }}
                >
                  {message}
                </a>
              </li>
            ))}
          </ul>
        </Alert>
      ) : null}

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">{t("verify.your_name_exactly_as_on_your")}</legend>
        {text("nombres", { autoComplete: "given-name" })}
        <div className="grid gap-4 sm:grid-cols-2">
          {text("apellido_paterno", { autoComplete: "family-name" })}
          {text("apellido_materno", { optional: true, hint: t("verify.leave_empty_if_you_have_only") })}
        </div>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">{t("verify.fiscal_identity")}</legend>
        <FormField
          id="curp"
          label={t("verify.curp")}
          value={form.curp}
          onChange={(e) => set("curp", cleanIdInput(e.target.value).slice(0, 18))}
          onBlur={() => touch("curp")}
          error={errorFor("curp")}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          inputClassName="font-mono tracking-wide uppercase"
          placeholder={t("verify.18_characters")}
          note={
            curp ? (
              <OkNote>
                {tx("verify.born", { value: birthDate.format(new Date(`${curp.fechaNacimiento}T00:00:00Z`)), SEXO_LABELS: SEXO_LABELS[curp.sexo], value2: entidadName(curp.entidad) ?? curp.entidad })}
              </OkNote>
            ) : null
          }
          hint={curp ? t("verify.taken_from_your_curp_if_this") : t("verify.your_birth_date_sex_and_birth")}
        />
        <FormField
          id="rfc"
          label={t("verify.rfc")}
          value={form.rfc}
          onChange={(e) => set("rfc", cleanIdInput(e.target.value).slice(0, 13))}
          onBlur={() => touch("rfc")}
          error={errorFor("rfc")}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          inputClassName="font-mono tracking-wide uppercase"
          placeholder={t("verify.13_characters")}
          note={rfcOk ? <OkNote>{t("verify.check_digit_ok_birth_date_matches")}</OkNote> : null}
          hint={
            curp
              ? t("verify.usually_starts_with_from_your_curp", { value: curp.curp.slice(0, 10) })
              : t("verify.your_tax_id_13_characters_as")
          }
        />
        {check.warnings.length > 0 ? (
          <Alert tone="warning" title={t("verify.please_double_check")}>
            <ul className="list-disc space-y-0.5 pl-4">
              {check.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            <p className="mt-1">
              {t("verify.you_can_continue_but_a_compliance")}
            </p>
          </Alert>
        ) : null}
        {/* Read from the CURP, never typed: nothing to get wrong, and nothing to retype. */}
        <dl className="grid grid-cols-1 gap-px bg-border ring-1 ring-border sm:grid-cols-2">
          <div className="bg-surface-2 px-4 py-3">
            <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{t("verify.date_of_birth")}</dt>
            <dd className="mt-1 text-sm text-ink tabular-nums" data-testid="identity-birth-date">
              {curp ? birthDate.format(new Date(`${curp.fechaNacimiento}T00:00:00Z`)) : t("verify.from_your_curp")}
            </dd>
          </div>
          <div className="bg-surface-2 px-4 py-3">
            <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{t("verify.nationality")}</dt>
            <dd className="mt-1 text-sm text-ink" data-testid="identity-nationality">
              {t("verify.mexican")}
            </dd>
          </div>
        </dl>
        <p className="text-xs text-muted">
          {t("verify.both_are_read_from_your_curp")}
        </p>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">{t("verify.home_address")}</legend>
        {text("calle", { autoComplete: "address-line1" })}
        <div className="grid grid-cols-2 gap-4">
          {text("numero_exterior")}
          {text("numero_interior", { optional: true, autoComplete: "address-line2" })}
        </div>
        {text("colonia", { autoComplete: "address-level3" })}
        <FormField
          id="municipio"
          label={t("verify.municipality_or_borough_alcaldia")}
          value={form.municipio}
          onChange={(e) => set("municipio", e.target.value)}
          onBlur={() => touch("municipio")}
          error={errorFor("municipio")}
          autoComplete="address-level2"
          maxLength={PROFILE_MAX_LENGTH.municipio}
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_8rem]">
          <FormField
            id="estado"
            label={PROFILE_LABELS.estado}
            value={form.estado}
            onChange={(e) => set("estado", e.target.value)}
            onBlur={() => touch("estado")}
            error={errorFor("estado")}
            autoComplete="address-level1"
            maxLength={PROFILE_MAX_LENGTH.estado}
            list="onboarding-estados"
          />
          <FormField
            id="codigo-postal"
            label={PROFILE_LABELS.codigo_postal}
            value={form.codigo_postal}
            onChange={(e) => set("codigo_postal", e.target.value.replace(/\D/g, "").slice(0, 5))}
            onBlur={() => touch("codigo_postal")}
            error={errorFor("codigo_postal")}
            autoComplete="postal-code"
            inputMode="numeric"
            inputClassName="font-mono tabular-nums"
            placeholder={t("verify.5_digits")}
          />
        </div>
        <datalist id="onboarding-estados">
          {ESTADOS.map((e) => (
            <option key={e.code} value={e.name} />
          ))}
        </datalist>
      </fieldset>

      {saved && savedCurrent ? (
        <div ref={savedAlertRef} tabIndex={-1} className="space-y-3 focus:outline-none">
          <Alert tone="warning" title={t("verify.saved_a_person_will_review_these")}>
            <ul className="list-disc space-y-0.5 pl-4">
              {saved.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            <p className="mt-1">{t("verify.correct_them_and_save_again_or")}</p>
          </Alert>
          <Button type="button" className="w-full" size="lg" onClick={onContinue}>
            {t("verify.continue_with_these_details")}
            <ArrowRight className="size-4" aria-hidden />
          </Button>
        </div>
      ) : null}

      <Button
        type="submit"
        className="w-full"
        size="lg"
        variant={saved && savedCurrent ? "secondary" : "primary"}
        loading={saving}
      >
        <Save className="size-4" aria-hidden />
        {t("verify.save_and_continue")}
      </Button>
    </form>
  );
}
