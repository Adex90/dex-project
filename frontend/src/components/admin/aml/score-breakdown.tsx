"use client";

import { Gauge } from "lucide-react";

import { LevelBadge, METER_FILL, MxTime, Section } from "@/components/admin/aml/parts";
import { DataTable, Flow, Money, type Column } from "@/components/ui/data";
import { Alert, Badge, cx } from "@/components/ui/primitives";
import type { AlertaAml, CalculoAml, EvaluacionAml, FactorAml } from "@/lib/api/types";
import {
  BLOCK_REASON_LABEL,
  CHANNEL_LABEL,
  DIRECTION_LABEL,
  EVALUATION_ORIGIN_LABEL,
  RESULT_LABEL,
  factorRows,
  formatScore,
  isScoringError,
  strongestEvaluation,
  windowWithOperation,
  type Occurrence,
  type Thresholds,
} from "@/lib/aml";
import { formatMoney } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

function Evidence({ evidencia }: { evidencia: Record<string, unknown> | null }) {
  if (!evidencia || Object.keys(evidencia).length === 0) return null;
  return (
    <details className="mt-1 text-[11px] text-muted">
      <summary className="cursor-pointer select-none hover:text-ink-2">{t("aml.evidence")}</summary>
      <dl className="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 bg-surface-2 p-2 font-mono">
        {Object.entries(evidencia).map(([key, value]) => (
          <div key={key} className="contents">
            <dt>{key}</dt>
            <dd className="min-w-0 break-all text-ink-2">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function FactorBar({
  row,
  factor,
}: {
  row: ReturnType<typeof factorRows>[number];
  factor: FactorAml | undefined;
}) {
  const primary = row.tipo === "PRIMARIA";
  return (
    <li className="grid grid-cols-[minmax(0,11rem)_1fr_3.5rem] items-start gap-3">
      <div className="min-w-0 pt-0.5">
        <span className="block truncate font-mono text-[11px] text-ink" title={row.codigo}>
          {row.codigo}
        </span>
        {factor?.permite_congelar ? (
          <span className="text-[10px] font-medium text-danger">{t("aml.may_restrict")}</span>
        ) : null}
        <Evidence evidencia={factor?.evidencia ?? null} />
      </div>
      <div className="relative mt-1 h-2.5 bg-surface-2">
        <div
          className={cx("absolute inset-y-0 left-0", primary ? "bg-accent" : "bg-info/70")}
          style={{ width: `${row.width * 100}%` }}
        />
      </div>
      <span className="text-right font-mono text-xs font-semibold text-ink tabular-nums">+{formatScore(row.puntos)}</span>
    </li>
  );
}

function WindowFigure({ label, n, amount, before, testId }: { label: string; n: number; amount: string; before: [number, string]; testId: string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="font-semibold text-ink tabular-nums" data-testid={testId}>
        {n} · <Money value={amount} />
      </dd>
      <dd className="text-muted tabular-nums" data-testid={`${testId}-before`}>
        {t("aml.before_this", { n: before[0], amount: formatMoney(before[1]) })}
      </dd>
    </div>
  );
}

function Breakdown({ calculo, operation, thresholds }: { calculo: CalculoAml; operation: EvaluacionAml; thresholds: Thresholds }) {
  const rows = factorRows(calculo);
  const byCode = new Map(calculo.factores.map((f) => [`${f.tipo}:${f.codigo}`, f]));
  const primaries = rows.filter((r) => r.tipo === "PRIMARIA");
  const modifiers = rows.filter((r) => r.tipo === "MODIFICADOR");
  const scale = Math.max(100, Number(calculo.puntaje_bruto) || 0);
  const criticalAt = Math.min(100, (Number(thresholds.critico) / scale) * 100);
  const totalWidth = Math.min(100, ((Number(calculo.puntaje_bruto) || 0) / scale) * 100);
  const v = calculo.ventana;
  const w = windowWithOperation(v, operation);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-xs font-medium text-ink-2">{t("aml.rules_that_fired")}</p>
        {primaries.length ? (
          <ul className="space-y-2">
            {primaries.map((r) => (
              <FactorBar key={`p:${r.codigo}`} row={r} factor={byCode.get(`PRIMARIA:${r.codigo}`)} />
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted">{t("aml.no_rule_fired_on_this_evaluation")}</p>
        )}
      </div>
      {modifiers.length ? (
        <div className="space-y-2">
          <p className="text-xs font-medium text-ink-2">
            {tx("aml.profile_modifiers", { mark: <span className="font-normal text-muted">{t("aml.count_only_when_a_rule_fires")}</span> })}
          </p>
          <ul className="space-y-2">
            {modifiers.map((r) => (
              <FactorBar key={`m:${r.codigo}`} row={r} factor={byCode.get(`MODIFICADOR:${r.codigo}`)} />
            ))}
          </ul>
        </div>
      ) : null}

      <div className="space-y-1.5 border-t border-rule pt-3">
        <div className="relative h-3 bg-surface-2" aria-hidden>
          <div className={cx("absolute inset-y-0 left-0", METER_FILL[calculo.nivel])} style={{ width: `${totalWidth}%` }} data-testid="aml-total-bar" data-level={calculo.nivel} />
          <div className="absolute -inset-y-1 w-0 border-l-2 border-dashed border-ink" style={{ left: `${criticalAt}%` }} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted">
            {tx("aml.critical_line_at", { critico: <span className="font-semibold text-ink">{formatScore(thresholds.critico)}</span> })}
          </span>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {tx("aml.raw_total", { puntaje_bruto: <span className="font-mono font-semibold text-ink">{formatScore(calculo.puntaje_bruto)}</span> })}
            </span>
            <span>
              {tx("aml.score_2", { puntaje: <span className="font-mono font-semibold text-ink">{formatScore(calculo.puntaje)}</span> })}
              {Number(calculo.puntaje_bruto) > Number(calculo.puntaje) ? <span className="text-muted">{" "}{t("aml.capped_at_100")}</span> : null}
            </span>
            <LevelBadge level={calculo.nivel} />
          </span>
        </div>
        <p className="text-xs text-muted">
          {calculo.congelar
            ? t("aml.automatic_restriction_criteria_met_critical_score")
            : t("aml.automatic_restriction_criteria_not_met")}
          {calculo.dominante ? t("aml.dominant_rule", { dominante: calculo.dominante }) : ""}
        </p>
      </div>

      <p className="text-xs text-muted">{t("aml.window_note")}</p>
      <dl className="grid grid-cols-2 gap-3 bg-surface-2 p-3 text-xs sm:grid-cols-4" data-testid="aml-window">
        <div>
          <dt className="text-muted">{t("aml.window")}</dt>
          <dd className="font-semibold text-ink">{tx("aml.h", { horas: v.horas })}</dd>
        </div>
        <WindowFigure label={t("aml.incoming_with_this")} n={w.entradas_n} amount={w.entradas_monto} before={[v.entradas_n, v.entradas_monto]} testId="aml-window-incoming" />
        <WindowFigure label={t("aml.outgoing_with_this")} n={w.salidas_n} amount={w.salidas_monto} before={[v.salidas_n, v.salidas_monto]} testId="aml-window-outgoing" />
        <div>
          <dt className="text-muted">{t("aml.pattern_funds")}</dt>
          <dd className="font-semibold text-ink" data-testid="aml-pattern-funds">
            <Money value={calculo.monto_patron} />
          </dd>
          {calculo.transacciones_patron.length === 0 ? <dd className="text-muted">{t("aml.only_this_operation")}</dd> : null}
        </div>
      </dl>
    </div>
  );
}

/**
 * Why an operation scored what it did: one bar per factor (primaries and
 * modifiers apart), the raw total, the capped score and the critical line, for
 * the occurrence chosen in the case file (by default the one that set the
 * alert's score). Scores are computed by the database from ledger data; this
 * panel only displays them.
 */
export function ScoreBreakdown({
  alerta,
  occurrences,
  selected,
  thresholds,
}: {
  alerta: AlertaAml;
  occurrences: readonly Occurrence[];
  selected: Occurrence | null;
  thresholds: Thresholds;
}) {
  const evaluaciones = occurrences.map((o) => o.evaluation);
  const failed = evaluaciones.filter((e) => isScoringError(e.factores));
  const e = selected?.evaluation ?? null;
  const calculo = e && strongestEvaluation([e])?.factores;
  const columns: Column<EvaluacionAml>[] = [
    { key: "time", header: t("aml.time"), width: "12rem", cell: (x) => <MxTime at={x.creado_en} /> },
    { key: "channel", header: t("aml.channel"), stack: "primary", cell: (x) => CHANNEL_LABEL[x.canal] },
    {
      key: "amount",
      header: t("aml.amount"),
      unit: "MXN",
      width: "9rem",
      numeric: true,
      stack: "amount",
      cell: (x) => <Flow value={x.monto} direction={x.sentido === "ENTRADA" ? "in" : "out"} />,
    },
    { key: "score", header: t("aml.score"), width: "4.5rem", numeric: true, cell: (x) => (x.puntaje ? formatScore(x.puntaje) : null) },
    {
      key: "result",
      header: t("aml.result"),
      width: "9rem",
      cell: (x) => (
        <span>
          {RESULT_LABEL[x.resultado]}
          {x.motivo_bloqueo ? <span className="text-muted"> · {BLOCK_REASON_LABEL[x.motivo_bloqueo]}</span> : null}
          {isScoringError(x.factores) ? (
            <Badge tone="warning" className="ml-1">
              {t("aml.scoring_failed")}
            </Badge>
          ) : null}
        </span>
      ),
    },
    { key: "origin", header: t("aml.origin"), width: "8rem", stack: "hidden", cell: (x) => EVALUATION_ORIGIN_LABEL[x.origen] },
  ];

  return (
    <Section title={t("aml.score_breakdown")} icon={<Gauge className="size-3.5" aria-hidden />}>
      {failed.length > 0 ? <Alert band tone="warning">{t("aml.scoring_failed_re_evaluated_by_the")}</Alert> : null}
      {e ? (
        <>
          <p className="text-xs text-muted" data-testid="aml-breakdown-of">
            {t("aml.evaluation_of")}{" "}<MxTime at={e.creado_en} /> · {CHANNEL_LABEL[e.canal]} · {DIRECTION_LABEL[e.sentido]} ·{" "}
            <Money value={e.monto} /> · {RESULT_LABEL[e.resultado]}
            {occurrences.length > 1 ? ` · ${t("aml.occurrence_of", { n: selected!.position, total: occurrences.length })}` : ""}
          </p>
          {calculo ? (
            <Breakdown calculo={calculo} operation={e} thresholds={thresholds} />
          ) : (
            <p className="text-sm text-ink-2">{t("aml.no_breakdown_for_occurrence")}</p>
          )}
        </>
      ) : (
        <p className="text-sm text-ink-2">
          {tx("aml.no_automatic_score_breakdown_for_this", { puntaje: <span className="font-mono font-semibold">{formatScore(alerta.puntaje)}</span> })}
        </p>
      )}
      {evaluaciones.length > 0 ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted select-none hover:text-ink-2">
            {tx("aml.all_evaluations", { length: evaluaciones.length })}
          </summary>
          <div className="mt-2">
            <DataTable
              caption={t("aml.all_evaluations", { length: evaluaciones.length })}
              columns={columns}
              rows={evaluaciones}
              rowKey={(x) => x.id}
              minWidth="52rem"
            />
          </div>
        </details>
      ) : null}
    </Section>
  );
}
