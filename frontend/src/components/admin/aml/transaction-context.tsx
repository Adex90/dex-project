"use client";

import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Layers } from "lucide-react";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { DataTable, Flow, Money, type Column } from "@/components/ui/data";
import { Badge, cx } from "@/components/ui/primitives";
import type { DetalleAlertaAml, MovimientoAml } from "@/lib/api/types";
import {
  CHANNEL_LABEL,
  DIRECTION_LABEL,
  ENTITY_LABEL,
  describeCounterpartyKey,
  describeDetails,
  formatScore,
  type AlertDetails,
  type Occurrence,
} from "@/lib/aml";
import { t } from "@/lib/i18n";

function OperationFacts({ details }: { details: AlertDetails }) {
  switch (details.kind) {
    case "operacion": {
      const c = details.contraparte;
      return (
        <Facts
          rows={[
            [t("aml.channel"), details.canal ? CHANNEL_LABEL[details.canal] : null],
            [t("aml.direction"), details.sentido ? DIRECTION_LABEL[details.sentido] : null],
            [t("aml.entity"), details.entidad ? ENTITY_LABEL[details.entidad] : null],
            [t("aml.amount"), details.monto ? <Money key="m" value={details.monto} /> : null],
            [t("aml.counterparty"), c?.nombre ?? null],
            [t("aml.counterparty_account"), c?.cuenta ? <span key="c" className="font-mono">{c.cuenta}</span> : null],
            [t("aml.counterparty_rfc_curp"), c?.rfc_curp ? <span key="r" className="font-mono">{c.rfc_curp}</span> : null],
            [t("aml.counterparty_client_id"), c?.cliente_id ? <span key="i" className="font-mono text-xs">{c.cliente_id}</span> : null],
            [
              t("aml.ledger_movement"),
              details.transaccion_id ? (
                <span key="t" className="font-mono text-xs">
                  {details.transaccion_id}
                </span>
              ) : (
                <span key="t" className="text-muted">
                  {t("aml.none_the_operation_was_refused_before")}
                </span>
              ),
            ],
          ]}
        />
      );
    }
    case "motivo":
      return <Facts rows={[[t("aml.reason_recorded"), <span key="m" className="whitespace-pre-wrap">{details.motivo}</span>]]} />;
    case "legado":
      return (
        <Facts
          rows={[
            [t("aml.legacy_folio"), details.folio !== null ? `#${details.folio}` : null],
            [t("aml.legacy_rule"), details.regla],
            [t("aml.description"), details.descripcion],
            [t("aml.detail"), details.detalle ? <span key="d" className="font-mono text-xs break-all">{details.detalle}</span> : null],
            [t("aml.analyst"), details.analista],
            [t("aml.legacy_dictamen"), details.dictamen ? <span key="x" className="whitespace-pre-wrap">{details.dictamen}</span> : null],
          ]}
        />
      );
    case "red":
      return (
        <Facts
          rows={[
            [t("aml.shared_counterparty"), details.clave ? <span key="k" className="font-mono">{details.clave}</span> : null],
            [t("aml.clients_in_the_network"), String(details.clientes.length)],
          ]}
        />
      );
    case "ninguno":
      return <p className="text-sm text-muted">{t("aml.no_operation_details_were_recorded_with")}</p>;
  }
}

function DirectionIcon({ m }: { m: MovimientoAml }) {
  if (m.canal === "TRANSFERENCIA_ENVIADA" || m.canal === "TRANSFERENCIA_RECIBIDA") {
    return <ArrowLeftRight className={cx("size-3.5", m.sentido === "ENTRADA" ? "text-verified" : "text-ink-2")} aria-hidden />;
  }
  return m.sentido === "ENTRADA" ? (
    <ArrowDownLeft className="size-3.5 text-verified" aria-hidden />
  ) : (
    <ArrowUpRight className="size-3.5 text-ink-2" aria-hidden />
  );
}

/** Ledger movements of a client (staff view): time, channel, direction, amount, counterparty key and the "Held" marker. */
export function MovementsTable({ movimientos, caption }: { movimientos: MovimientoAml[]; caption: string }) {
  const columns: Column<MovimientoAml>[] = [
    { key: "time", header: t("aml.time"), width: "12rem", cell: (m) => <MxTime at={m.creado_en} /> },
    {
      key: "channel",
      header: t("aml.channel"),
      stack: "primary",
      cell: (m) => <span className="block truncate">{CHANNEL_LABEL[m.canal]}</span>,
    },
    {
      key: "direction",
      header: t("aml.direction"),
      width: "7rem",
      stack: "hidden",
      cell: (m) => (
        <span className="inline-flex items-center gap-1">
          <DirectionIcon m={m} />
          {DIRECTION_LABEL[m.sentido]}
        </span>
      ),
    },
    {
      key: "amount",
      header: t("aml.amount"),
      unit: "MXN",
      width: "9rem",
      numeric: true,
      stack: "amount",
      cell: (m) => <Flow value={m.monto} direction={m.sentido === "ENTRADA" ? "in" : "out"} />,
    },
    {
      key: "counterparty",
      header: t("aml.counterparty"),
      width: "11rem",
      mono: true,
      cell: (m) => {
        const counterparty = describeCounterpartyKey(m.contraparte);
        return counterparty ? (
          <span className="block text-[11px] break-words whitespace-normal">
            <span className="font-sans text-muted">{counterparty.label}</span> {counterparty.value}
          </span>
        ) : null;
      },
    },
    { key: "held", header: t("aml.held_3"), width: "6rem", cell: (m) => (m.retenido ? <Badge tone="warning">{t("aml.held_3")}</Badge> : null) },
  ];
  return (
    <DataTable
      caption={caption}
      columns={columns}
      rows={movimientos}
      rowKey={(m) => `${m.entidad}:${m.transaccion_id}:${m.sentido}`}
      // Fixed columns take 45rem: the channel needs the rest.
      minWidth="54rem"
    />
  );
}

/** Which of the operations grouped in an alert is on screen, in this section and in the score breakdown. */
export function OccurrencePicker({
  occurrences,
  total,
  selected,
  onSelect,
}: {
  occurrences: readonly Occurrence[];
  /** How many times the alert has been hit (the file carries at most 50 evaluations). */
  total: number;
  selected: Occurrence | null;
  onSelect: (evaluationId: string) => void;
}) {
  if (occurrences.length < 2) return null;
  return (
    <Section title={t("aml.occurrences_in_this_alert")} icon={<Layers className="size-3.5" aria-hidden />}>
      <div role="radiogroup" aria-label={t("aml.occurrences_in_this_alert")} className="divide-y divide-rule border-y border-rule">
        {occurrences.map((o) => {
          const e = o.evaluation;
          const on = o === selected || e.id === selected?.evaluation.id;
          return (
            <button
              key={e.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onSelect(e.id)}
              className={cx(
                "flex w-full min-w-0 items-start gap-3 px-2 py-2 text-left text-xs hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-action",
                on && "bg-surface-2",
              )}
              data-testid="aml-occurrence"
            >
              <span aria-hidden className={cx("mt-0.5 size-3 shrink-0 rounded-full border border-control", on && "border-4 border-action")} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5">
                  <MxTime at={e.creado_en} />
                  {o.trigger ? <Badge tone="accent">{t("aml.occurrence_trigger")}</Badge> : null}
                  {o.strongest ? <Badge tone="info">{t("aml.occurrence_strongest")}</Badge> : null}
                  {o.latest ? <Badge>{t("aml.occurrence_latest")}</Badge> : null}
                </span>
                <span className="mt-0.5 block text-muted">
                  {t("aml.occurrence_of", { n: o.position, total: occurrences.length })}
                  {e.puntaje ? ` · ${t("aml.occurrence_score", { score: formatScore(e.puntaje) })}` : ""}
                </span>
              </span>
              <Flow value={e.monto} direction={e.sentido === "ENTRADA" ? "in" : "out"} />
            </button>
          );
        })}
      </div>
      {total > occurrences.length ? (
        <p className="text-xs text-muted">{t("aml.occurrences_shown", { n: occurrences.length, total })}</p>
      ) : null}
    </Section>
  );
}

/**
 * The operation on screen and the client's movements in the alert's pattern.
 * An alert's `detalles.operacion` describes only its newest occurrence, so the
 * facts come from the chosen evaluation; alerts without evaluations (manual,
 * legacy, network) keep what their details say.
 */
export function TransactionContext({ detalle, selected }: { detalle: DetalleAlertaAml; selected: Occurrence | null }) {
  const recorded = describeDetails(detalle.alerta.detalles);
  const e = selected?.evaluation;
  const details: AlertDetails =
    e && (recorded.kind === "operacion" || recorded.kind === "ninguno")
      ? {
          kind: "operacion",
          entidad: e.entidad === "IFPE" || e.entidad === "SOFOM" ? e.entidad : null,
          sentido: e.sentido,
          canal: e.canal,
          monto: e.monto,
          transaccion_id: e.transaccion_id,
          contraparte: e.contraparte,
        }
      : recorded;
  const { movimientos } = detalle;

  return (
    <Section title={t("aml.transaction_context")} icon={<ArrowLeftRight className="size-3.5" aria-hidden />}>
      <div data-testid="aml-context">
        <OperationFacts details={details} />
      </div>
      <div className="space-y-2">
        <p className="text-xs font-medium text-ink-2">{t("aml.movements_in_the_pattern")}</p>
        {movimientos.length === 0 ? (
          <p className="text-xs text-muted">{t("aml.no_ledger_movements_are_linked_to")}</p>
        ) : (
          <MovementsTable movimientos={movimientos} caption={t("aml.ledger_movements_in_the_alert_s")} />
        )}
      </div>
    </Section>
  );
}
