"use client";

import { useState } from "react";
import { Check, FileSignature, X } from "lucide-react";

import { DocumentDialog } from "@/components/documents/document-dialog";
import { Alert, Button, Field, Input, cx } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { formatDate } from "@/components/ui/data";
import { todayInMexicoCity } from "@/lib/kyc";
import { certificationRequest, countryName, formatTaxDate, signatureMatches } from "@/lib/taxes";
import type { TaxProfile, W8benCertification, W8benState } from "@/types/taxes";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Certifying (or renewing) Form W-8BEN, in three steps:
 *
 * 1. Part I, the beneficial owner: what the verified identity file says. The
 *    client does not type it; the database copies it when the form is saved.
 * 2. Parts II and III: the treaty claim and the three statements, each
 *    confirmed on its own.
 * 3. The signature: the full legal name, typed, compared as the server
 *    compares it. The server stamps the date and the validity (December 31
 *    of the third year after signing).
 */

type Step = "details" | "statements" | "sign" | "done";

const STATEMENTS = [
  {
    key: "beneficialOwner",
    testId: "w8ben-check-beneficial-owner",
    text: t("taxes.i_am_the_individual_who_is"),
  },
  {
    key: "notUsPerson",
    testId: "w8ben-check-not-us-person",
    text: t("taxes.i_am_not_a_u_s"),
  },
  {
    key: "treatyResident",
    testId: "w8ben-check-treaty-resident",
    text: t("taxes.i_am_a_resident_of_mexico"),
  },
] as const;

type Statements = { beneficialOwner: boolean; notUsPerson: boolean; treatyResident: boolean };

export function W8benDialog({
  profile,
  renewing,
  treatyRate,
  onSubmit,
  onClose,
}: {
  profile: TaxProfile;
  renewing: boolean;
  /** The treaty's rate on US-source dividends ("10.00"), if published. */
  treatyRate: string | null;
  onSubmit: (body: W8benCertification) => Promise<W8benState>;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>("details");
  const [checked, setChecked] = useState<Statements>({
    beneficialOwner: false,
    notUsPerson: false,
    treatyResident: false,
  });
  const [signature, setSignature] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<W8benState | null>(null);
  const allChecked = checked.beneficialOwner && checked.notUsPerson && checked.treatyResident;
  const matches = signatureMatches(signature, profile.name);
  const validUntil = `${Number(todayInMexicoCity().slice(0, 4)) + 3}-12-31`;

  async function sign() {
    if (!allChecked || !matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await onSubmit(certificationRequest(signature, checked)));
      setStep("done");
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const steps: { id: Step; label: string }[] = [
    { id: "details", label: t("taxes.details") },
    { id: "statements", label: t("taxes.certify") },
    { id: "sign", label: t("taxes.sign") },
  ];
  const current = steps.findIndex((s) => s.id === step);

  return (
    <DocumentDialog
      eyebrow={t("taxes.form_w_8ben_2")}
      title={renewing ? t("taxes.renew_your_foreign_status") : t("taxes.certify_your_foreign_status")}
      testId="w8ben-dialog"
      onClose={onClose}
      footer={
        step === "done" ? (
          <Button size="lg" onClick={onClose} data-testid="w8ben-done" className="min-w-40">
            {t("taxes.done")}
          </Button>
        ) : (
          <>
            {step !== "details" ? (
              <Button
                variant="ghost"
                size="lg"
                onClick={() => setStep(step === "sign" ? "statements" : "details")}
                disabled={busy}
              >
                {t("taxes.back")}
              </Button>
            ) : null}
            {step === "sign" ? (
              <Button
                size="lg"
                onClick={() => void sign()}
                disabled={!allChecked || !matches}
                loading={busy}
                className="min-w-56 font-semibold"
                data-testid="w8ben-sign"
              >
                <FileSignature className="size-4" aria-hidden />{" "}{t("taxes.sign_and_certify")}
              </Button>
            ) : (
              <Button
                size="lg"
                onClick={() => setStep(step === "details" ? "statements" : "sign")}
                disabled={step === "statements" && !allChecked}
                className="min-w-40"
                data-testid="w8ben-continue"
              >
                {t("taxes.continue")}
              </Button>
            )}
          </>
        )
      }
    >
      {step !== "done" ? (
        <ol className="mb-5 grid grid-cols-3 border border-border" aria-label={t("taxes.steps")}>
          {steps.map((s, i) => (
            <li
              key={s.id}
              aria-current={i === current ? "step" : undefined}
              className={cx(
                "border-r border-border px-2 py-2 text-center text-[11px] font-semibold tracking-[0.12em] uppercase last:border-r-0",
                i === current ? "bg-synthetic-yellow text-black" : i < current ? "text-synthetic-yellow" : "text-muted",
              )}
            >
              {i + 1} · {s.label}
            </li>
          ))}
        </ol>
      ) : null}

      {step === "details" ? (
        <div className="space-y-4" data-testid="w8ben-step-details">
          <p className="text-sm text-ink-2">
            {t("taxes.part_i_identifies_you_as_the")}
          </p>
          <dl className="divide-y divide-border border border-border">
            {[
              [t("taxes.name"), profile.name],
              [t("taxes.country_of_citizenship"), countryName(profile.nationality)],
              [t("taxes.permanent_residence_address"), profile.address],
              [t("taxes.foreign_tax_identifying_number_rfc"), profile.rfc ?? "—"],
              [t("taxes.date_of_birth"), profile.birth_date ? formatDate(profile.birth_date) : "—"],
            ].map(([label, value]) => (
              <div key={label} className="grid gap-1 px-4 py-3 sm:grid-cols-[14rem_1fr] sm:gap-4">
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="min-w-0 text-sm font-medium break-words text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

      {step === "statements" ? (
        <div className="space-y-4" data-testid="w8ben-step-statements">
          <p className="text-sm text-ink-2">
            {tx("taxes.part_ii_claims_the_u_s", { choice: treatyRate ? `${Number(treatyRate)}%` : t("taxes.the_treaty_rate") })}
          </p>
          <fieldset className="space-y-2">
            <legend className="sr-only">{t("taxes.statements")}</legend>
            {STATEMENTS.map((s) => (
              <label
                key={s.key}
                className={cx(
                  "flex cursor-pointer items-start gap-3 border px-4 py-3 text-sm transition-colors",
                  checked[s.key]
                    ? "border-synthetic-yellow bg-surface-2 text-ink"
                    : "border-border text-ink-2",
                )}
              >
                <input
                  type="checkbox"
                  checked={checked[s.key]}
                  onChange={(e) => setChecked((c) => ({ ...c, [s.key]: e.target.checked }))}
                  className="mt-0.5 size-4 shrink-0 accent-action"
                  data-testid={s.testId}
                />
                {/* Sworn as written, in English. */}
                <span lang="en">{s.text}</span>
              </label>
            ))}
          </fieldset>
        </div>
      ) : null}

      {step === "sign" ? (
        <div className="space-y-4" data-testid="w8ben-step-sign">
          <p lang="en" className="border-l-2 border-synthetic-yellow pl-3 text-sm text-ink-2">
            {t("taxes.under_penalties_of_perjury_i_declare")}
          </p>
          <Field
            label={t("taxes.signature_type_your_full_legal_name")}
            htmlFor="w8ben-signature"
            hint={
              <span>
                {tx("taxes.as_in_your_file", { name: <span className="font-semibold text-ink">{profile.name}</span> })}
              </span>
            }
          >
            <Input
              id="w8ben-signature"
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              className="h-12 text-base"
              data-testid="w8ben-signature"
              aria-describedby="w8ben-signature-hint w8ben-signature-match"
            />
          </Field>
          <p
            id="w8ben-signature-match"
            className={cx("flex items-center gap-1.5 text-xs", matches ? "text-synthetic-yellow" : "text-muted")}
            data-testid="w8ben-signature-match"
            data-matches={matches}
          >
            {matches ? <Check className="size-3.5" aria-hidden /> : <X className="size-3.5" aria-hidden />}
            {matches ? t("taxes.matches_your_legal_name") : t("taxes.does_not_match_your_legal_name")}
          </p>
          <p className="text-xs text-muted">
            {tx("taxes.signed_today_valid_through_unless_your", { validUntil: formatTaxDate(validUntil) })}
          </p>
          {error ? (
            <Alert tone="error" title={t("taxes.not_certified")}>
              {describeError(error)}
            </Alert>
          ) : null}
        </div>
      ) : null}

      {step === "done" && result?.current ? (
        <div className="space-y-4" data-testid="w8ben-step-done">
          <Alert tone="success" title={t("taxes.w_8ben_certified")}>
            {tx("taxes.version_is_on_record_valid_through", { version: result.current.version, valid_until: formatTaxDate(result.current.valid_until) })}
          </Alert>
          <p className="text-sm text-ink-2">
            {tx("taxes.u_s_source_dividends_are_now", { choice: result.us_dividend_rate ? `${Number(result.us_dividend_rate)}%` : t("taxes.the_treaty_rate") })}
          </p>
        </div>
      ) : null}
    </DocumentDialog>
  );
}
