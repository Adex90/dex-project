"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Hourglass,
  Lock,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldX,
  type LucideIcon,
} from "lucide-react";

import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, cx, type Tone } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { Cliente, EstatusKyc, TipoPersona, VistaExpediente } from "@/lib/api/types";
import { ComplianceContact } from "@/components/compliance-contact";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { describeKycMessage, lockMessage } from "@/lib/kyc";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";

/**
 * KYC gating on the dashboard. Until the client's identity is VERIFICADO the
 * database itself (row-level security) refuses deposits, transfers,
 * withdrawals and fixed-term investments; these components say so up front
 * and lock the controls instead of letting the customer hit a 422.
 */

const STATUS: Record<EstatusKyc, { label: string; tone: Tone; icon: LucideIcon }> = {
  PENDIENTE: { label: t("dashboard.kyc.state_pending"), tone: "warning", icon: ShieldAlert },
  EN_REVISION: { label: t("dashboard.kyc.state_review"), tone: "info", icon: Hourglass },
  VERIFICADO: { label: t("dashboard.kyc.state_verified"), tone: "verified", icon: ShieldCheck },
  RECHAZADO: { label: t("dashboard.kyc.state_rejected"), tone: "danger", icon: ShieldX },
  // Compliance measure that predates the KYC file (its file reads RECHAZADO).
  SUSPENDIDO: { label: t("dashboard.kyc.suspended"), tone: "danger", icon: ShieldOff },
};

/** True when money movements are locked by KYC (the status is known and is not VERIFICADO). */
export function isKycLocked(client: Pick<Cliente, "estatus_kyc"> | null | undefined): boolean {
  return Boolean(client && client.estatus_kyc !== "VERIFICADO");
}

/**
 * The API refused an operation because the client's own identity is not
 * verified. (A recipient that cannot receive comes back as the generic
 * DESTINO_NO_ACREDITABLE: the vault does not disclose another client's KYC or
 * compliance status.)
 */
export function kycBlockCode(error: unknown): "KYC_NO_VERIFICADO" | null {
  if (!(error instanceof ApiError)) return null;
  return error.code === "KYC_NO_VERIFICADO" ? error.code : null;
}

const linkClass = "font-medium underline underline-offset-2 hover:no-underline";

/** Identity verification status for the dashboard header. Links to onboarding until verified. */
export function KycHeaderBadge({ status }: { status: EstatusKyc }) {
  const { label, tone, icon: Icon } = STATUS[status];
  const badge = (
    // On phones, the icon alone: the word would leave no room for the page's title.
    <Badge tone={tone} icon={<Icon className="size-3" aria-hidden />} className="max-sm:size-8 max-sm:justify-center max-sm:gap-0 max-sm:p-0">
      <span className="sr-only">{t("dashboard.kyc.badge_prefix")}: </span>
      <span className="max-sm:sr-only">{label}</span>
    </Badge>
  );
  const title = `${t("dashboard.kyc.badge_prefix")}: ${label}`;
  if (status === "VERIFICADO") {
    // Nothing to do when verified: phones give the room to the page's title. Any other state stays in sight.
    return (
      <span className="hidden sm:inline-flex" data-testid="kyc-header-badge" data-status={status} title={title}>
        {badge}
      </span>
    );
  }
  return (
    <Link
      href={ONBOARDING_PATH}
      className="inline-flex focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      data-testid="kyc-header-badge"
      data-status={status}
      title={`${title}. ${t("dashboard.kyc.open")}`}
    >
      {badge}
    </Link>
  );
}

const BANNER_TONES: Record<"warning" | "info" | "danger", { box: string; icon: string; cta: string }> = {
  warning: {
    box: "border-warning bg-warning-soft",
    icon: "bg-warning-soft text-warning",
    cta: "bg-accent text-accent-ink shadow-sm hover:brightness-110",
  },
  info: {
    box: "border-info bg-info-soft",
    icon: "bg-info-soft text-info",
    cta: "border border-border-strong bg-surface text-ink hover:bg-surface-2",
  },
  danger: {
    box: "border-danger bg-danger-soft",
    icon: "bg-danger-soft text-danger",
    cta: "border border-border-strong bg-surface text-ink hover:bg-surface-2",
  },
};

interface BannerCopy {
  tone: keyof typeof BANNER_TONES;
  title: string;
  body: string;
  cta: string;
}

/** Why movements are locked at all (shown with the pending copy). */
function bannerCopy(status: Exclude<EstatusKyc, "VERIFICADO">, tipo: TipoPersona): BannerCopy {
  switch (status) {
    case "PENDIENTE":
      if (tipo === "MORAL") {
        return {
          tone: "warning",
          title: t("dashboard.kyc.company_title"),
          body: t("dashboard.kyc.company_body", { reason: t("dashboard.kyc.regulatory") }),
          cta: t("dashboard.kyc.verify_company"),
        };
      }
      return {
        tone: "warning",
        title: t("dashboard.kyc.id_title"),
        body: t("dashboard.kyc.person_body", { reason: t("dashboard.kyc.regulatory") }),
        cta: t("dashboard.kyc.complete"),
      };
    case "EN_REVISION":
      return {
        tone: "info",
        title: t("dashboard.kyc.review_title"),
        body: t("dashboard.kyc.review_body"),
        cta: t("dashboard.kyc.view_status"),
      };
    case "RECHAZADO":
      return {
        tone: "danger",
        title: t("dashboard.kyc.reason_retry"),
        body: t("dashboard.kyc.rejected_body"),
        cta: t("dashboard.kyc.view_details"),
      };
    case "SUSPENDIDO":
      return {
        tone: "danger",
        title: t("dashboard.kyc.suspended_title"),
        body: t("dashboard.kyc.suspended_body"),
        cta: t("dashboard.kyc.view_details"),
      };
  }
}

/** First blocking finding of the last biometric result, in English when recognized. */
function lastFailure(file: VistaExpediente): string | null {
  const detail = file.ultimo_resultado?.detalles_fallo.find((d) => d.tipo === "ERROR");
  return detail ? describeKycMessage(detail.mensaje) : null;
}

/** What the KYC file adds to the banner: the reason of a rejection, attempts left, submission time. */
function fileDetails(status: EstatusKyc, file: VistaExpediente | null): ReactNode[] {
  if (!file) return [];
  const lines: ReactNode[] = [];
  if (status === "RECHAZADO" || status === "SUSPENDIDO") {
    const reason = file.motivo_rechazo ? describeKycMessage(file.motivo_rechazo) : lastFailure(file);
    if (reason) {
      lines.push(
        <span key="reason" data-testid="kyc-rejection-reason">
          <span className="font-semibold">{t("dashboard.kyc.reason")}</span> {reason}
        </span>,
      );
    }
  } else if (status === "PENDIENTE") {
    if (file.bloqueo) {
      const lock = lockMessage(file.bloqueo);
      lines.push(
        <span key="lock" data-testid="kyc-lock">
          <span className="font-semibold">{lock.title}.</span> {lock.body}
        </span>,
      );
      return lines;
    }
    if (file.intentos > 0 && file.ultimo_resultado?.resultado === "RECHAZADO") {
      const reason = lastFailure(file);
      lines.push(
        <span key="retry">
          <span className="font-semibold">{t("dashboard.kyc.not_approved")}{reason ? ":" : "."}</span>
          {reason ? ` ${reason}` : null}
        </span>,
      );
    }
    if (file.intentos > 0) {
      const left = file.intentos_restantes;
      lines.push(
        <span key="left">
          {t(isOne(left) ? "dashboard.kyc.attempts_left_one" : "dashboard.kyc.attempts_left", { left, max: file.max_intentos })}
        </span>,
      );
    } else if (file.curp) {
      lines.push(<span key="next">{t("dashboard.kyc.saved")}</span>);
    }
  } else if (status === "EN_REVISION" && file.enviado_en) {
    lines.push(<span key="sent">{t("dashboard.kyc.submitted", { when: formatDateTime(file.enviado_en) })}</span>);
  }
  return lines;
}

/**
 * Prominent notice shown while the client is not VERIFICADO: what is locked,
 * why, and the way to unlock it. Reads GET /kyc/expediente for the details
 * (rejection reason, attempts left); the status itself comes from the tablero.
 */
export function KycBanner({ client, token }: { client: Cliente; token: string }) {
  const status = client.estatus_kyc;
  const [file, setFile] = useState<VistaExpediente | null>(null);

  useEffect(() => {
    if (status === "VERIFICADO") return;
    const controller = new AbortController();
    api.kycFile(token, controller.signal).then(
      (f) => setFile(f),
      () => setFile(null), // details are optional; the status is already known
    );
    return () => controller.abort();
  }, [token, status]);

  if (status === "VERIFICADO") return null;
  const copy = bannerCopy(status, client.tipo_persona);
  const contact = status === "RECHAZADO" || status === "SUSPENDIDO";
  const tone = BANNER_TONES[copy.tone];
  const Icon = STATUS[status].icon;
  // A file fetched before the status changed would describe the old state.
  const details = fileDetails(status, file && file.estado_kyc === expectedFileState(status) ? file : null);

  return (
    <section
      data-testid="kyc-banner"
      data-status={status}
      aria-labelledby="kyc-banner-title"
      className={cx("border p-4 shadow-sm sm:p-5", tone.box)}
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <div className={cx("flex size-10 shrink-0 items-center justify-center", tone.icon)}>
          <Icon className="size-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <h2 id="kyc-banner-title" className="text-base font-semibold text-ink">
            {copy.title}
          </h2>
          <p className="text-sm leading-relaxed text-ink-2">
            {copy.body}
            {contact ? (
              <>
                {" "}
                <ComplianceContact className={cx(linkClass, "break-all")} />
                {copy.body.endsWith(":") ? "." : null}
              </>
            ) : null}
          </p>
          {details.length ? (
            <div className="space-y-1 text-sm leading-relaxed text-ink-2">
              {details.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          ) : null}
          <ul
            className="flex flex-wrap gap-1.5 pt-1"
            aria-label={client.tipo_persona === "MORAL" ? t("dashboard.kyc.locked_company") : t("dashboard.kyc.locked_identity")}
          >
            {[t("dashboard.kyc.deposits"), t("dashboard.kyc.transfers"), ...(MODULOS_PROTOTIPO ? [t("dashboard.kyc.fixed_term")] : [])].map((feature) => (
              <li key={feature}>
                <Badge tone="neutral" icon={<Lock className="size-3" aria-hidden />}>
                  {feature}
                </Badge>
              </li>
            ))}
          </ul>
          <p className="text-xs text-ink-2">
            {t("dashboard.kyc.balances")}
          </p>
        </div>
        <Link
          href={ONBOARDING_PATH}
          data-testid="kyc-banner-cta"
          className={cx(
            "inline-flex h-10 shrink-0 items-center justify-center gap-2 self-start px-4 text-sm font-medium transition",
            "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none",
            tone.cta,
          )}
        >
          {copy.cta} <ArrowRight className="size-4" aria-hidden />
        </Link>
      </div>
    </section>
  );
}

/** State of the KYC file behind each mirrored `estatus_kyc` (SUSPENDIDO keeps a RECHAZADO file). */
function expectedFileState(status: EstatusKyc): VistaExpediente["estado_kyc"] {
  return status === "SUSPENDIDO" ? "RECHAZADO" : status;
}

/**
 * Explanation next to a control that is locked by KYC. Give the control
 * `aria-describedby={id}` so assistive technology reads why.
 */
export function KycLockNote({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-xs leading-relaxed text-muted">
      <Lock className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span>
        {children}{" "}
        <Link href={ONBOARDING_PATH} className={cx(linkClass, "text-accent")}>
          {t("dashboard.kyc.complete")}
        </Link>
      </span>
    </p>
  );
}

/**
 * Error of a money movement. A KYC refusal (422 KYC_NO_VERIFICADO) is
 * explained as such, with a way forward, instead of a bare error.
 */
export function MovementErrorAlert({ error }: { error: unknown }) {
  const code = kycBlockCode(error);
  if (code === "KYC_NO_VERIFICADO") {
    return (
      <Alert tone="warning" title={t("dashboard.kyc.required")}>
        {describeError(error)}{" "}
        <Link href={ONBOARDING_PATH} className={linkClass}>
          {t("dashboard.kyc.complete")}
        </Link>
      </Alert>
    );
  }
  return <Alert tone="error">{describeError(error)}</Alert>;
}
