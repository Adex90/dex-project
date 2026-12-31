"use client";

import { ActionButton } from "@/components/admin/stale";
import { useState, type ReactNode } from "react";
import { Check, Minus, X } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Textarea } from "@/components/admin/aml/parts";
import { Alert, Badge, Button, cx, type Tone } from "@/components/ui/primitives";
import { formatMexicoCity } from "@/lib/time";
import type { EstadoKyc, ResultadoKyc } from "@/lib/api/types";
import {
  CLARIFICATION_STATE_LABELS,
  CLIENT_TEXT_MAX,
  CLIENT_TEXT_MIN,
  KYC_STATE_LABELS,
  PROVIDER_RESULT_LABELS,
  checkClientText,
  clientTextError,
  dueStatus,
} from "@/lib/operations";
import type { EstadoAclaracion } from "@/types/operations";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Pieces shared by the two tabs of the operations console: status badges, the
 * 45-day countdown, pass/fail checks, the field for text the client reads
 * (checked live against tipping-off terms) and the confirmation dialog.
 */

const KYC_STATE_TONES: Readonly<Record<EstadoKyc, Tone>> = {
  PENDIENTE: "neutral",
  EN_REVISION: "accent",
  VERIFICADO: "verified",
  RECHAZADO: "danger",
};

export function KycStateBadge({ estado }: { estado: EstadoKyc }) {
  return (
    <Badge tone={KYC_STATE_TONES[estado]} className="tracking-[0.08em] uppercase">
      {KYC_STATE_LABELS[estado]}
    </Badge>
  );
}

const RESULT_TONES: Readonly<Record<ResultadoKyc, Tone>> = {
  APROBADO: "verified",
  REVISION: "warning",
  RECHAZADO: "danger",
};

export function ProviderResultBadge({ resultado }: { resultado: ResultadoKyc | null }) {
  if (resultado === null) return <Badge tone="neutral">{t("ops.no_result_yet")}</Badge>;
  return <Badge tone={RESULT_TONES[resultado]}>{PROVIDER_RESULT_LABELS[resultado]}</Badge>;
}

/** The client's own declaration of being a politically exposed person (never the compliance determination). */
export function PepBadge({ className }: { className?: string }) {
  return (
    <Badge tone="warning" className={cx("tracking-[0.08em] uppercase", className)}>
      {t("ops.declared_pep_one")}
    </Badge>
  );
}

const CLARIFICATION_TONES: Readonly<Record<EstadoAclaracion, Tone>> = {
  ABIERTA: "accent",
  EN_REVISION: "info",
  RESUELTA: "verified",
  RECHAZADA: "neutral",
};

export function ClarificationStateBadge({ estado }: { estado: EstadoAclaracion }) {
  return (
    <Badge tone={CLARIFICATION_TONES[estado]} className="tracking-[0.08em] uppercase">
      <span data-testid="ops-clarification-state" data-state={estado}>
        {CLARIFICATION_STATE_LABELS[estado]}
      </span>
    </Badge>
  );
}

/** The 45-day answer target of a clarification: red once overdue, orange within a week. */
export function DueText({ venceEn, now }: { venceEn: string; now: Date }) {
  const due = dueStatus(venceEn, now);
  return (
    <span
      className={cx(
        "whitespace-nowrap tabular-nums",
        due.overdue ? "font-semibold text-danger" : due.soon ? "font-medium text-warning" : "text-ink-2",
      )}
      title={t("ops.answer_due_45_days_ltosf_art", { venceEn: formatMexicoCity(venceEn, "date") })}
    >
      {due.text}
    </span>
  );
}

/** A pass/fail check of the provider (null: not reported). */
export function CheckItem({ ok, label, detail }: { ok: boolean | null; label: string; detail?: ReactNode }) {
  const Icon = ok === null ? Minus : ok ? Check : X;
  return (
    <li className="flex items-start gap-2.5 text-[13px]">
      <span
        aria-hidden
        className={cx(
          "mt-0.5 grid size-5 shrink-0 place-items-center border",
          ok === null
            ? "border-border text-muted"
            : ok
              ? "border-verified/40 bg-verified-soft text-verified"
              : "border-danger/40 bg-danger-soft text-danger",
        )}
      >
        <Icon className="size-3" strokeWidth={2.75} />
      </span>
      <span className="min-w-0">
        <span className="text-ink">{label}</span>
        <span className="sr-only">: {ok === null ? t("ops.not_reported") : ok ? t("ops.passed_word") : t("ops.failed_word")}</span>
        {detail ? <span className="block text-xs text-muted">{detail}</span> : null}
      </span>
    </li>
  );
}

/** A compact row of the three provider checks for the queue (liveness, document, identity). */
export function CheckStrip({ checks }: { checks: { label: string; ok: boolean | null }[] }) {
  return (
    <span className="inline-flex items-center gap-1">
      {checks.map((c) => {
        const Icon = c.ok === null ? Minus : c.ok ? Check : X;
        const word = c.ok === null ? t("ops.not_reported") : c.ok ? t("ops.passed_word") : t("ops.failed_word");
        return (
          <span
            key={c.label}
            title={`${c.label}: ${word}`}
            className={cx(
              "grid size-5 place-items-center border",
              c.ok === null
                ? "border-border text-muted"
                : c.ok
                  ? "border-verified/40 text-verified"
                  : "border-danger/40 bg-danger-soft text-danger",
            )}
          >
            <Icon className="size-3" strokeWidth={2.75} aria-hidden />
            <span className="sr-only">
              {c.label}: {word}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * A note or reason the client will read word for word (a clarification's
 * closing note, a KYC rejection reason). Checked as the operator types: any
 * term that would tip the client off about compliance work is named at once
 * and the action stays disabled until it is gone (the database refuses the
 * same terms: `ifpe.nota_neutral`). Length problems show once the field was
 * left, or at once when the text is too long.
 */
export function ClientTextField({
  id,
  label,
  value,
  onChange,
  templates,
  disabled,
  placeholder,
  testId,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  templates?: readonly { label: string; text: string }[];
  disabled?: boolean;
  placeholder?: string;
  testId: string;
}) {
  const [touched, setTouched] = useState(false);
  const check = checkClientText(value);
  const showLength = check.tooLong || (touched && value.trim() !== "" && check.tooShort);
  const error = check.terms.length > 0 || showLength ? clientTextError(check) : null;
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="block text-xs font-medium text-ink-2">
          {label}
        </label>
        <span
          id={`${id}-count`}
          className={cx(
            "text-[11px] tabular-nums",
            check.tooLong ? "font-semibold text-danger" : check.tooShort ? "text-muted" : "text-verified",
          )}
        >
          {check.length} / {CLIENT_TEXT_MAX}
          <span className="sr-only">
            {" "}{tx("ops.characters_between_and", { CLIENT_TEXT_MIN, CLIENT_TEXT_MAX })}
          </span>
        </span>
      </div>
      {templates && templates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={t("ops.start_from_a_template")} role="group">
          <span className="text-[11px] text-muted">{t("ops.start_from")}</span>
          {templates.map((t) => (
            <button
              key={t.label}
              type="button"
              disabled={disabled}
              onClick={() => onChange(t.text)}
              className={cx(
                "border border-border px-2 py-1 text-[11px] font-medium text-ink-2 transition",
                "hover:border-accent/60 hover:text-accent disabled:cursor-not-allowed disabled:opacity-50",
                "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      ) : null}
      <Textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => setTouched(true)}
        invalid={Boolean(error)}
        className={error ? "focus:border-danger! focus:ring-danger/25!" : undefined}
        disabled={disabled}
        placeholder={placeholder}
        aria-describedby={`${id}-feedback ${id}-count`}
        data-testid={testId}
      />
      <p
        id={`${id}-feedback`}
        aria-live="polite"
        className={cx("text-xs leading-relaxed", error ? "text-danger" : "text-muted")}
        data-testid={error ? `${testId}-error` : `${testId}-hint`}
      >
        {error ??
          t("ops.the_client_reads_this_in_their")}
      </p>
    </div>
  );
}

/**
 * Asks before an action that cannot be undone (a KYC decision, closing a
 * clarification). Stays open with the API's message when the action fails.
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  danger = false,
  busy,
  error,
  onConfirm,
  onCancel,
  testId,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  testId: string;
}) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      busy={busy}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>
            {t("ops.cancel")}
          </Button>
          <ActionButton
            variant={danger ? "danger" : "primary"}
            size="sm"
            onClick={onConfirm}
            loading={busy}
            data-testid={`${testId}-button`}
            data-autofocus
          >
            {confirmLabel}
          </ActionButton>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-sm leading-relaxed text-ink-2" data-testid={testId}>
        {children}
        {error ? <Alert tone="error">{error}</Alert> : null}
      </div>
    </Dialog>
  );
}
