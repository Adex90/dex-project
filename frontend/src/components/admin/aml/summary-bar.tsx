"use client";

import { placeholderRef } from "@/lib/motion";
import { Changing } from "@/components/ui/data";
import { Alert, cx } from "@/components/ui/primitives";
import type { ResumenAml } from "@/lib/api/types";
import { t } from "@/lib/i18n";

interface Counter {
  label: string;
  /** Null until the first answer. */
  value: number | null;
  /** Red when above zero. */
  alarm?: boolean;
  hint?: string;
}

/**
 * Counters of the console (GET /aml/resumen), each fading in only when its
 * number changes, and the observation-mode banner.
 */
export function SummaryBar({
  summary,
  daysNotice,
}: {
  summary: ResumenAml | null;
  /** Warning window of UIF deadlines (parameter `dias_aviso_plazo`, 7 by default). */
  daysNotice: number;
}) {
  // Before the first answer the tiles are already here, names and all, so their arrival moves nothing.
  const n = (read: (s: ResumenAml) => number): number | null => (summary ? read(summary) : null);
  const counters: Counter[] = [
    { label: t("aml.pending_2_count"), value: n((s) => s.pendientes) },
    { label: t("aml.in_review"), value: n((s) => s.en_revision) },
    { label: t("aml.critical_open"), value: n((s) => s.criticas_abiertas), alarm: true },
    { label: t("aml.frozen_clients"), value: n((s) => s.congelamientos_activos) },
    {
      label: t("aml.awaiting_second_approval"),
      value: n((s) => s.solicitudes_pendientes + s.propuestas_pendientes),
      hint: t("aml.unfreeze_and_release_requests_plus_rule"),
    },
    { label: t("aml.freeze_review_overdue"), value: n((s) => s.sla_congelamiento_vencidos), alarm: true },
    { label: t("aml.uif_reports_due_in_days", { daysNotice }), value: n((s) => s.reportes_por_vencer) },
    { label: t("aml.uif_reports_overdue"), value: n((s) => s.reportes_vencidos), alarm: true },
  ];

  return (
    <section aria-label={t("aml.summary")} className="space-y-3">
      {summary?.modo_observacion ? (
        <Alert band tone="warning">
          {t("aml.observation_mode_is_on_alerts_are")}
        </Alert>
      ) : null}
      <dl aria-busy={summary === null || undefined} className="grid grid-cols-2 gap-px border-y border-rule bg-rule sm:grid-cols-4 xl:grid-cols-8">
        {counters.map((c) => (
          <div key={c.label} className="bg-surface px-3 py-2.5" title={c.hint}>
            <dt className="text-[11px] leading-tight font-medium text-muted">{c.label}</dt>
            <dd className={cx("mt-1 text-xl font-semibold tabular-nums", c.alarm && c.value !== null && c.value > 0 ? "text-danger" : "text-ink")}>
              {c.value === null ? (
                <span ref={placeholderRef} className="skeleton text-muted">--</span>
              ) : (
                <Changing>
                  <span>{c.value}</span>
                </Changing>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
