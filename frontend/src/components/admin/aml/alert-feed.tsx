"use client";

import { LockKeyhole } from "lucide-react";

import { AlertStateBadge, DeadlineText, LevelBadge, MxTime, personLabel } from "@/components/admin/aml/parts";
import { DataTable, Flow, type Column } from "@/components/ui/data";
import { Badge, Button, cx } from "@/components/ui/primitives";
import type { AlertaAml, Uuid } from "@/lib/api/types";
import { DECISION_LABEL, formatScore, isOpen, type Thresholds } from "@/lib/aml";
import { t } from "@/lib/i18n";

/** UIF deadline cell: only meaningful while a report may still be due. */
function DeadlineCell({ a, now }: { a: AlertaAml; now: Date }) {
  if (a.estado === "FALSO_POSITIVO") return <span className="text-muted">—</span>;
  if (a.folio_uif) return <span className="text-verified">{t("aml.reported")}</span>;
  return <DeadlineText fechaLimite={a.fecha_limite_reporte} now={now} />;
}

/**
 * The alert feed, severity first (`sortAlerts`). Alerts that arrive by polling
 * wait behind the "N new alerts" button of the console's poll bar instead of
 * shifting rows under the officer's cursor; rows updated in place are briefly
 * marked.
 */
export function AlertFeed({
  rows,
  highlighted,
  thresholds,
  me,
  now,
  selectedId,
  onOpen,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  filtered,
}: {
  rows: AlertaAml[];
  highlighted: ReadonlySet<string>;
  thresholds: Thresholds;
  me: Uuid;
  now: Date;
  selectedId: string | null;
  onOpen: (id: Uuid) => void;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** Filters or a search are narrowing the view (changes the empty-state copy). */
  filtered: boolean;
}) {
  const amountOf = (a: AlertaAml) => a.monto_acumulado ?? a.monto;
  const columns: Column<AlertaAml>[] = [
    { key: "folio", header: t("aml.folio"), width: "4rem", mono: true, cell: (a) => <span className="text-xs font-semibold text-ink">#{a.folio}</span> },
    {
      key: "detected",
      header: t("aml.detected"),
      width: "6rem",
      cell: (a) => <MxTime at={a.timestamp} relative now={now} />,
    },
    {
      key: "client",
      header: t("aml.client"),
      stack: "primary",
      cell: (a) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <LevelBadge level={a.nivel_riesgo} className="sm:hidden" />
          <span className="min-w-0 truncate font-medium text-ink" title={a.cliente.nombre_completo}>
            {a.cliente.nombre_completo}
          </span>
          {a.cliente.es_interno ? <Badge tone="accent">{t("aml.staff")}</Badge> : null}
          {a.cliente.es_pep ? <Badge tone="warning">{t("aml.pep")}</Badge> : null}
          {a.congelamiento?.estado === "ACTIVO" ? (
            <span title={t("aml.client_restricted")} className="inline-flex shrink-0 text-danger">
              <LockKeyhole className="size-3.5" aria-hidden />
              <span className="sr-only">{t("aml.client_restricted")}</span>
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: "rule",
      header: t("aml.rule"),
      width: "9.5rem",
      cell: (a) => (
        <span className="block min-w-0">
          <span className="block truncate font-mono text-[11px] text-ink">{a.regla.codigo}</span>
          <span className="block truncate text-xs text-muted max-sm:hidden" title={a.regla.nombre}>
            {a.regla.nombre}
          </span>
        </span>
      ),
    },
    {
      // Severity and score in one cell: shape, word and number. The meter is in the case file.
      key: "level",
      header: `${t("aml.level")} · ${t("aml.score")}`,
      width: "8.5rem",
      stack: "hidden",
      cell: (a) => (
        <span className="flex items-center gap-2">
          <LevelBadge level={a.nivel_riesgo} />
          <span className="font-mono text-xs font-semibold text-ink tabular-nums">{formatScore(a.puntaje)}</span>
        </span>
      ),
      text: (a) => `${a.nivel_riesgo} ${formatScore(a.puntaje)}`,
    },
    {
      key: "amount",
      header: t("aml.amount"),
      unit: "MXN",
      width: "9rem",
      numeric: true,
      stack: "amount",
      cell: (a) => {
        const amount = amountOf(a);
        if (!amount) return null;
        return <Flow value={amount} direction={a.sentido === "ENTRADA" ? "in" : a.sentido === "SALIDA" ? "out" : "none"} />;
      },
      text: (a) => amountOf(a),
    },
    { key: "hits", header: t("aml.hits"), width: "5rem", numeric: true, stack: "hidden", cell: (a) => a.ocurrencias, text: (a) => String(a.ocurrencias) },
    {
      key: "status",
      header: t("aml.status"),
      width: "7.5rem",
      cell: (a) => (
        <span className="block min-w-0">
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            <AlertStateBadge estado={a.estado} />
            {a.escalada ? <Badge tone="danger">{t("aml.escalated")}</Badge> : null}
          </span>
          <span
            className={cx(
              "mt-0.5 block text-xs max-sm:hidden",
              a.decision === "BLOQUEADA" ? "font-semibold text-danger" : a.decision === "RETENIDA" ? "font-semibold text-warning" : "text-muted",
            )}
          >
            {DECISION_LABEL[a.decision]}
          </span>
        </span>
      ),
      text: (a) => `${a.estado}${a.escalada ? "!" : ""} ${a.decision}`,
    },
    { key: "deadline", header: t("aml.uif_deadline"), width: "6rem", stack: "hidden", cell: (a) => <DeadlineCell a={a} now={now} /> },
    {
      key: "assignee",
      header: t("aml.assignee"),
      width: "7rem",
      stack: "hidden",
      cell: (a) => <span className="block truncate" title={personLabel(a.asignada_a, me, "—")}>{personLabel(a.asignada_a, me, "—")}</span>,
      text: (a) => personLabel(a.asignada_a, me, "—"),
    },
  ];

  return (
    <div>
      <DataTable
        caption={t("aml.alerts_most_severe_first_press_enter")}
        columns={columns}
        rows={loading && rows.length === 0 ? null : rows}
        rowKey={(a) => a.id}
        onRowClick={(a) => onOpen(a.id)}
        rowProps={(a) => ({
          "data-testid": "aml-alert-row",
          "data-level": a.nivel_riesgo,
          "data-fresh": highlighted.has(a.id) ? "true" : undefined,
          "data-selected": selectedId === a.id ? "true" : undefined,
          className: isOpen(a) ? undefined : "text-ink-2",
        })}
        fits="xl"
        minWidth="73.5rem"
        placeholders={6}
        empty={
          <p className="p-10 text-center text-sm text-muted">
            {filtered ? t("aml.no_alerts_match_these_filters") : t("aml.no_open_alerts_new_alerts_appear")}
          </p>
        }
      />
      {hasMore ? (
        <div className="border-t border-rule p-3 text-center">
          <Button variant="ghost" size="sm" onClick={onLoadMore} loading={loadingMore}>
            {t("aml.load_older_alerts")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
