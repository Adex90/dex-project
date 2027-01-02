"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, ListTree, ScrollText } from "lucide-react";

import { ClientPanel } from "@/components/admin/aml/client-panel";
import { ClientReviewDrawer } from "@/components/admin/aml/client-review";
import { Dialog } from "@/components/admin/aml/dialog";
import { DualKey } from "@/components/admin/aml/dual-key";
import { FreezePanel, ManualFreezeDialog } from "@/components/admin/aml/freeze-panel";
import { HistoryTimeline } from "@/components/admin/aml/history-timeline";
import {
  AlertStateBadge,
  DeadlineText,
  Facts,
  LevelBadge,
  MxTime,
  ScoreMeter,
  Section,
  personLabel,
  useNow,
} from "@/components/admin/aml/parts";
import { ResolutionForm } from "@/components/admin/aml/resolution-form";
import { ScoreBreakdown } from "@/components/admin/aml/score-breakdown";
import { OccurrencePicker, TransactionContext } from "@/components/admin/aml/transaction-context";
import { UifFolioForm } from "@/components/admin/aml/uif-folio-form";
import { Alert, Badge, Button, Skeleton } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { AlertaAml, DetalleAlertaAml, Rol, Uuid } from "@/lib/api/types";
import {
  DECISION_LABEL,
  ORIGIN_LABEL,
  REPORT_TYPE_LABEL,
  alertOccurrences,
  canAct,
  canRecordUifFolio,
  daysToDeadline,
  defaultOccurrence,
  isOpen,
  isUuid,
  type Thresholds,
} from "@/lib/aml";
import { formatTaxDate } from "@/lib/taxes";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/** Header of the case file: everything the feed row says, in full. */
function CaseHeader({ a, thresholds, me, now }: { a: DetalleAlertaAml["alerta"]; thresholds: Thresholds; me: Uuid; now: Date }) {
  const reportDue = a.estado !== "FALSO_POSITIVO" && !a.folio_uif;
  return (
    <Section title={t("aml.alert")} icon={<FileText className="size-3.5" aria-hidden />}>
      <div className="flex flex-wrap items-center gap-2">
        <LevelBadge level={a.nivel_riesgo} />
        <ScoreMeter score={a.puntaje} level={a.nivel_riesgo} thresholds={thresholds} />
        <AlertStateBadge estado={a.estado} />
        {a.escalada ? <Badge tone="danger">{t("aml.escalated")}</Badge> : null}
        {a.urgente ? <Badge tone="danger">{t("aml.urgent")}</Badge> : null}
        {a.resolucion_propuesta === "FALSO_POSITIVO" ? <Badge tone="info">{t("aml.false_positive_proposed")}</Badge> : null}
        {a.congelamiento?.estado === "ACTIVO" ? <Badge tone="danger">{t("aml.client_restricted")}</Badge> : null}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Facts
          rows={[
            [
              t("aml.rule"),
              <span key="r">
                <span className="font-mono text-xs">{a.regla.codigo}</span> · {a.regla.nombre}{" "}
                <span className="text-muted">{tx("aml.version", { version: a.regla.version })}</span>
              </span>,
            ],
            [t("aml.decision"), DECISION_LABEL[a.decision]],
            [t("aml.report_type"), REPORT_TYPE_LABEL[a.tipo_reporte]],
            [t("aml.origin"), ORIGIN_LABEL[a.origen]],
            [t("aml.detected"), <MxTime key="d" at={a.timestamp} />],
            [
              t("aml.occurrences"),
              <span key="o">
                {a.ocurrencias}
                {a.ocurrencias > 1 ? (
                  <span className="text-muted">
                    {" "}{t("aml.last")}{" "}<MxTime at={a.ultima_ocurrencia_en} />
                  </span>
                ) : null}
              </span>,
            ],
          ]}
        />
        <Facts
          rows={[
            [
              t("aml.uif_deadline"),
              reportDue ? (
                // A deadline within the week stands out as a band, not only in red.
                <span
                  key="u"
                  className={daysToDeadline(a.fecha_limite_reporte, now) < 7 ? "border-l-2 border-danger bg-danger-soft py-0.5 pl-2" : undefined}
                >
                  <DeadlineText fechaLimite={a.fecha_limite_reporte} now={now} />{" "}
                  <span className="text-muted">
                    · <MxTime at={a.fecha_limite_reporte} />
                  </span>
                </span>
              ) : a.folio_uif ? (
                t("aml.reported")
              ) : (
                t("aml.not_applicable")
              ),
            ],
            [
              t("aml.assignee"),
              a.asignada_a ? (
                <span key="a">
                  {personLabel(a.asignada_a, me)}
                  {a.tomada_en ? (
                    <span className="text-muted">
                      {" "}{t("aml.since")}{" "}<MxTime at={a.tomada_en} />
                    </span>
                  ) : null}
                </span>
              ) : (
                t("aml.unassigned")
              ),
            ],
            ...(a.resuelta_por
              ? ([
                  [
                    t("aml.resolved_by"),
                    <span key="rb">
                      {personLabel(a.resuelta_por, me)}
                      {a.resuelta_en ? (
                        <span className="text-muted">
                          {" "}
                          · <MxTime at={a.resuelta_en} />
                        </span>
                      ) : null}
                    </span>,
                  ],
                ] as [string, React.ReactNode][])
              : []),
            ...(a.aprobada_por ? ([[t("aml.approved_by"), personLabel(a.aprobada_por, me)]] as [string, React.ReactNode][]) : []),
            ...(a.folio_uif
              ? ([
                  [
                    t("aml.uif_folio"),
                    <span key="f">
                      <span className="font-mono">{a.folio_uif}</span>
                      {a.reportada_uif_en ? <span className="text-muted">{" "}{tx("aml.filed", { reportada_uif_en: formatTaxDate(a.reportada_uif_en) })}</span> : null}
                    </span>,
                  ],
                ] as [string, React.ReactNode][])
              : []),
          ]}
        />
      </div>
    </Section>
  );
}

/** The written record: final dictamen, a pending false-positive proposal and the legacy analyst. */
function DictamenRecord({ a, me }: { a: DetalleAlertaAml["alerta"]; me: Uuid }) {
  if (!a.dictamen && !a.dictamen_propuesto && !a.legado_analista) return null;
  return (
    <Section title={t("aml.dictamen")} icon={<ScrollText className="size-3.5" aria-hidden />}>
      {a.dictamen ? (
        <div className="space-y-1">
          <p className="text-xs text-muted">{tx("aml.recorded_by", { resuelta_por: personLabel(a.resuelta_por, me) })}</p>
          <p className="text-[13px] whitespace-pre-wrap text-ink">{a.dictamen}</p>
        </div>
      ) : null}
      {a.dictamen_propuesto ? (
        <div className="space-y-1 border border-info bg-info-soft p-3">
          <p className="text-xs font-semibold text-info">
            {tx("aml.false_positive_proposal_by_awaiting_a", { propuesta_por: personLabel(a.propuesta_por, me) })}
          </p>
          <p className="text-[13px] whitespace-pre-wrap text-ink">{a.dictamen_propuesto}</p>
          <DualKey first={personLabel(a.propuesta_por, me)} />
        </div>
      ) : null}
      {a.legado_analista ? <p className="text-xs text-muted">{tx("aml.legacy_analyst", { legado_analista: a.legado_analista })}</p> : null}
    </Section>
  );
}

function OtherAlerts({ alertas, onOpen }: { alertas: AlertaAml[]; onOpen: (id: Uuid) => void }) {
  return (
    <Section title={t("aml.other_alerts_of_this_client")} icon={<ListTree className="size-3.5" aria-hidden />}>
      {alertas.length === 0 ? (
        <p className="text-xs text-muted">{t("aml.no_other_alerts")}</p>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {alertas.map((o) => (
            <li key={o.id}>
              <button
                type="button"
                onClick={() => onOpen(o.id)}
                className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left text-xs transition hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                <span className="font-mono font-semibold text-ink">#{o.folio}</span>
                <span className="font-mono text-[11px] text-ink-2">{o.regla.codigo}</span>
                <LevelBadge level={o.nivel_riesgo} />
                <AlertStateBadge estado={o.estado} />
                <span className="ml-auto text-muted">
                  <MxTime at={o.timestamp} style="date" />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * The case file (`?alerta=<id>`): loads GET /aml/alertas/{id} on open, which
 * the backend logs as a consultation, and again after every action and after
 * an action the API refused because the alert changed meanwhile (409, e.g.
 * another officer took it): the refreshed file then shows the new assignee or
 * state with the conflict message, instead of offering the same doomed
 * action. An id that is not a UUID shows "Alert not found" without a request
 * (a mistyped deep link). Composes
 * the score breakdown, transaction context, client and restriction panels,
 * the resolution form, the client's other alerts and the history.
 */
export function AlertDrawer({
  alertId,
  token,
  role,
  me,
  thresholds,
  onClose,
  onOpenAlert,
  onChanged,
}: {
  alertId: Uuid;
  token: string;
  role: Rol | null;
  me: Uuid;
  thresholds: Thresholds;
  onClose: () => void;
  onOpenAlert: (id: Uuid) => void;
  /** After a successful POST: the alerts it returned (the feed updates them at once) and a poll of the summary. */
  onChanged: (alerts: AlertaAml[]) => void;
}) {
  const router = useRouter();
  const now = useNow();
  const [detalle, setDetalle] = useState<DetalleAlertaAml | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(() => isUuid(alertId));
  const [reloadKey, setReloadKey] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  // The last action found the alert changed: its message, shown over the reloaded file.
  const [conflict, setConflict] = useState<string | null>(null);
  // Remounts the forms after a conflict (fresh state and idempotency keys for the new situation).
  const [formsKey, setFormsKey] = useState(0);
  const validId = isUuid(alertId);
  const [freezing, setFreezing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [shownId, setShownId] = useState(alertId);
  // The occurrence chosen in the case file; null shows the one that set the score.
  const [picked, setPicked] = useState<Uuid | null>(null);

  // Another alert opened from this drawer: start clean.
  if (shownId !== alertId) {
    setShownId(alertId);
    setDetalle(null);
    setError(null);
    setNotice(null);
    setConflict(null);
    setFreezing(false);
    setReviewing(false);
    setPicked(null);
  }

  useEffect(() => {
    if (!validId) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    api.amlAlert(token, alertId, controller.signal).then(
      (d) => {
        setDetalle(d);
        setError(null);
        setLoading(false);
      },
      (e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        setError(e);
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [alertId, validId, token, reloadKey, router]);

  const done = (message: string, alerts: AlertaAml[]) => {
    setNotice(message);
    setConflict(null);
    setReloadKey((k) => k + 1);
    onChanged(alerts);
  };
  const stale = (message: string) => {
    setNotice(null);
    setConflict(message);
    setFreezing(false);
    setFormsKey((k) => k + 1);
    setReloadKey((k) => k + 1);
    onChanged([]);
  };

  const a = detalle?.alerta ?? null;
  const freeze = detalle?.congelamiento ?? null;
  const occurrences = detalle && a ? alertOccurrences(a, detalle.evaluaciones) : [];
  const selected = occurrences.find((o) => o.evaluation.id === picked) ?? defaultOccurrence(occurrences);
  const restricted = freeze?.estado === "ACTIVO";
  const mayFreeze = Boolean(detalle && canAct(role) && detalle.cliente.id !== me && !restricted);
  const notFound = !validId || (error instanceof ApiError && error.status === 404);

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={a ? t("aml.alert_number", { folio: a.folio }) : t("aml.alert")}
      description={
        a ? (
          <span>
            <span className="font-mono text-xs">{a.regla.codigo}</span> · {a.regla.nombre} · {a.cliente.nombre_completo}
          </span>
        ) : undefined
      }
    >
      <div aria-busy={loading || undefined}>
        {notice ? (
          <div className="px-5 pt-4">
            <Alert tone="success">{notice}</Alert>
          </div>
        ) : null}
        {conflict ? (
          <div className="px-5 pt-4">
            <Alert band tone="warning" title={t("aml.the_alert_changed")}>
              {tx("aml.the_case_file_was_refreshed", { conflict })}
            </Alert>
          </div>
        ) : null}
        {error || notFound ? (
          <div className="px-5 pt-4">
            <Alert tone={detalle ? "warning" : "error"} title={notFound ? t("aml.alert_not_found") : detalle ? t("aml.showing_the_last_data_received_2") : t("aml.could_not_load_the_case_file")}>
              {notFound ? t("aml.this_alert_does_not_exist_or") : describeError(error)}{" "}
              {notFound ? null : (
                <Button variant="ghost" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
                  {t("aml.retry")}
                </Button>
              )}
            </Alert>
          </div>
        ) : null}

        {!detalle && loading ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : null}

        {detalle && a ? (
          <>
            <CaseHeader a={a} thresholds={thresholds} me={me} now={now} />
            <DictamenRecord a={a} me={me} />
            <OccurrencePicker occurrences={occurrences} total={a.ocurrencias} selected={selected} onSelect={setPicked} />
            <ScoreBreakdown alerta={a} occurrences={occurrences} selected={selected} thresholds={thresholds} />
            <TransactionContext detalle={detalle} selected={selected} />
            <ClientPanel
              cliente={detalle.cliente}
              cuentas={detalle.cuentas}
              onFreezeClient={mayFreeze ? () => setFreezing(true) : undefined}
              onOpenReview={() => setReviewing(true)}
            />
            {freeze ? (
              <FreezePanel
                key={`freeze:${formsKey}`}
                congelamiento={freeze}
                role={role}
                me={me}
                token={token}
                onChanged={(message) => done(message, [])}
                onStale={stale}
              />
            ) : null}
            <ResolutionForm
              key={`${a.id}:${formsKey}`}
              alerta={a}
              role={role}
              me={me}
              token={token}
              restricted={restricted}
              pendingRequest={restricted ? (freeze?.solicitud_pendiente ?? null) : null}
              onDone={(message, result) => done(message, [result.alerta])}
              onStale={stale}
            />
            {canRecordUifFolio(role, me, a) ? (
              <UifFolioForm
                key={`uif:${a.id}:${formsKey}`}
                alerta={a}
                token={token}
                onDone={(message, result) => done(message, [result.alerta])}
                onStale={stale}
              />
            ) : null}
            <OtherAlerts alertas={detalle.otras_alertas} onOpen={onOpenAlert} />
            <HistoryTimeline historial={detalle.historial} me={me} />
          </>
        ) : null}
      </div>

      {reviewing && detalle ? (
        <ClientReviewDrawer
          clientId={detalle.cliente.id}
          token={token}
          role={role}
          me={me}
          onClose={() => setReviewing(false)}
          onOpenAlert={(id) => {
            setReviewing(false);
            if (id !== alertId) onOpenAlert(id);
          }}
          onChanged={(message) => done(message, [])}
        />
      ) : null}

      {freezing && detalle ? (
        <ManualFreezeDialog
          token={token}
          cliente={{ id: detalle.cliente.id, nombre_completo: detalle.cliente.nombre_completo }}
          alerta={a && isOpen(a) ? { id: a.id, folio: a.folio } : null}
          onClose={() => setFreezing(false)}
          onDone={(message, alerts) => {
            setFreezing(false);
            done(message, alerts);
          }}
          onStale={stale}
        />
      ) : null}
    </Dialog>
  );
}
