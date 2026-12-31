"use client";

import {
  FileSignature,
  History,
  Landmark,
  MessageSquareText,
  KeyRound,
  LogIn,
  LogOut,
  ShieldAlert,
  ShieldCheck,
  Timer,
  Users,
  type LucideIcon,
} from "lucide-react";

import { Card, CardHeader, Skeleton, cx } from "@/components/ui/primitives";
import { Time } from "@/components/ui/time";
import { describeEvent, timeAgo, type EventTone } from "@/lib/security";
import { utcTitle } from "@/lib/time";
import type { SecurityEvent } from "@/types/security";
import { t } from "@/lib/i18n";

/*
 * Recent security activity (roadmap item 20): sign-ins and failed attempts,
 * sign-outs and revoked devices, password and two-step changes, the
 * inactivity timeout, every new version of the legal beneficiaries, every
 * W-8BEN certification, every "Confirm it's you" before a withdrawal or a
 * change of beneficiaries, passed or failed, every step of a SPEI
 * clarification (opened, in review, resolved or declined), and every bank
 * account verified, linked, not linked or unlinked. The server keeps it in an
 * append-only log: the database refuses to edit or delete an entry. This
 * shows the latest 50.
 */

const ICONS: Record<string, LucideIcon> = {
  INICIO_SESION: LogIn,
  INICIO_FALLIDO: ShieldAlert,
  CUENTA_BLOQUEADA: ShieldAlert,
  SESION_CERRADA: LogOut,
  SESION_REVOCADA: LogOut,
  SESIONES_REVOCADAS: LogOut,
  CONTRASENA_CAMBIADA: KeyRound,
  CAMBIO_CONTRASENA_RECHAZADO: ShieldAlert,
  RESTABLECIMIENTO_SOLICITADO: KeyRound,
  CONTRASENA_RESTABLECIDA: KeyRound,
  PREFERENCIAS_ACTUALIZADAS: Timer,
  BENEFICIARIOS_DESIGNADOS: Users,
  W8BEN_CERTIFICADO: FileSignature,
  ACLARACION_SPEI_ABIERTA: MessageSquareText,
  ACLARACION_SPEI_EN_REVISION: MessageSquareText,
  ACLARACION_SPEI_RESUELTA: MessageSquareText,
  ACLARACION_SPEI_RECHAZADA: MessageSquareText,
  CLABE_VERIFICACION_INICIADA: Landmark,
  CUENTA_VINCULADA: Landmark,
  CLABE_VERIFICACION_RECHAZADA: ShieldAlert,
  CUENTA_VINCULADA_RETIRADA: Landmark,
  STEP_UP_VERIFICADO: ShieldCheck,
  STEP_UP_FALLIDO: ShieldAlert,
  MFA_CODIGO_RECHAZADO: ShieldAlert,
};

const TONES: Record<EventTone, string> = {
  neutral: "border-border bg-surface-2 text-ink-2",
  accent: "border-synthetic-yellow/40 bg-synthetic-yellow/10 text-synthetic-yellow",
  warning: "border-warning/40 bg-warning-soft text-warning",
  danger: "border-danger/40 bg-danger-soft text-danger",
};

export function SecurityLog({ events }: { events: SecurityEvent[] | null }) {
  return (
    <Card data-testid="security-log">
      <CardHeader
        icon={<History className="size-[18px]" aria-hidden />}
        eyebrow={t("security.audit_trail")}
        title={t("security.recent_security_activity")}
      />
      {events === null ? (
        <div className="space-y-3 p-5" aria-busy="true" aria-label={t("security.loading_your_security_activity")}>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : events.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted">{t("security.no_security_activity_yet")}</p>
      ) : (
        <ol className="divide-y divide-border" aria-label={t("security.security_activity_newest_first")}>
          {events.map((event) => {
            const words = describeEvent(event);
            const Icon = ICONS[event.kind] ?? ShieldCheck;
            return (
              <li
                key={event.id}
                className="flex items-start gap-3 px-5 py-3"
                data-testid="security-event"
                data-kind={event.kind}
              >
                <div
                  className={cx("mt-0.5 flex size-8 shrink-0 items-center justify-center border", TONES[words.tone])}
                >
                  <Icon className="size-4" aria-hidden />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <p className="text-sm font-medium text-ink" data-testid="security-event-title">
                      {words.title}
                    </p>
                    <time dateTime={event.at} title={utcTitle(event.at)} className="text-xs text-muted tabular-nums">
                      {timeAgo(event.at)}
                    </time>
                  </div>
                  {words.detail ? <p className="truncate text-xs text-ink-2">{words.detail}</p> : null}
                  <p className="text-[11px] text-muted tabular-nums">
                    <Time at={event.at} format="short" />
                    {event.ip ? t("security.ip", { ip: event.ip }) : ""}
                    {event.fromThisSession ? (
                      <span className="font-semibold text-synthetic-yellow">{" "}{t("security.this_device")}</span>
                    ) : null}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <p className="border-t border-border px-5 py-3 text-[11px] leading-relaxed text-muted">
        {t("security.this_log_is_append_only_entries")}
      </p>
    </Card>
  );
}
