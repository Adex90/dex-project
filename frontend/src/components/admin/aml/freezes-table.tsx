"use client";

import { Snowflake } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { FreezePanel } from "@/components/admin/aml/freeze-panel";
import { MxTime, SlaText, useNow } from "@/components/admin/aml/parts";
import { DataTable, type Column } from "@/components/ui/data";
import { Alert, Badge, cx } from "@/components/ui/primitives";
import type { CongelamientoAml, Rol, Uuid } from "@/lib/api/types";
import type { FreezeListState } from "@/hooks/use-aml-feed";
import { FREEZE_ORIGIN_LABEL, FREEZE_STATE_LABEL, REQUEST_TYPE_LABEL, compareInstants } from "@/lib/aml";
import { formatMoney, isZero } from "@/lib/decimal";
import { t } from "@/lib/i18n";

const STATES: [FreezeListState, string][] = [
  ["ACTIVO", t("aml.active")],
  ["LEVANTADO", t("aml.lifted_filter")],
  ["TODOS", t("aml.all")],
];

/**
 * The frozen-clients tab: restrictions of the selected state (active by
 * default), most recent first. A row opens the restriction panel in a drawer.
 */
export function FreezesTable({
  freezes,
  state,
  onStateChange,
  onOpen,
}: {
  freezes: CongelamientoAml[] | null;
  state: FreezeListState;
  onStateChange: (state: FreezeListState) => void;
  onOpen: (id: Uuid) => void;
}) {
  const now = useNow();
  const rows = freezes ? [...freezes].sort((a, b) => compareInstants(b.congelado_en, a.congelado_en) || b.folio - a.folio) : null;
  const columns: Column<CongelamientoAml>[] = [
    { key: "folio", header: t("aml.folio"), width: "4rem", mono: true, cell: (c) => <span className="text-xs font-semibold text-ink">#{c.folio}</span> },
    {
      key: "client",
      header: t("aml.client"),
      stack: "primary",
      cell: (c) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate font-medium text-ink" title={c.cliente.nombre_completo}>
            {c.cliente.nombre_completo}
          </span>
          {c.confirmado ? <Badge tone="danger">{t("aml.confirmed")}</Badge> : null}
        </span>
      ),
    },
    { key: "origin", header: t("aml.origin"), width: "9rem", stack: "hidden", cell: (c) => FREEZE_ORIGIN_LABEL[c.origen] },
    { key: "since", header: t("aml.since_2"), width: "7rem", cell: (c) => <MxTime at={c.congelado_en} relative now={now} /> },
    {
      key: "review",
      header: t("aml.review_2"),
      width: "9rem",
      cell: (c) => (c.estado === "ACTIVO" ? <SlaText slaVenceEn={c.sla_vence_en} now={now} /> : <Badge>{FREEZE_STATE_LABEL[c.estado]}</Badge>),
    },
    {
      key: "held",
      header: t("aml.held_3"),
      unit: "MXN",
      width: "9rem",
      numeric: true,
      stack: "amount",
      cell: (c) => (isZero(c.retenido_vigente) ? null : <span className="font-semibold">{formatMoney(c.retenido_vigente)}</span>),
      text: (c) => c.retenido_vigente,
    },
    { key: "attempts", header: t("aml.blocked_attempts"), width: "6rem", numeric: true, stack: "hidden", cell: (c) => c.intentos_bloqueados, text: (c) => String(c.intentos_bloqueados) },
    {
      key: "request",
      header: t("aml.pending_request_2"),
      width: "12rem",
      cell: (c) =>
        c.solicitud_pendiente ? (
          <Badge tone="info">
            #{c.solicitud_pendiente.folio} · {REQUEST_TYPE_LABEL[c.solicitud_pendiente.tipo]}
          </Badge>
        ) : null,
    },
  ];

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div role="group" aria-label={t("aml.restriction_state")} className="inline-flex overflow-hidden rounded-lg border border-border-strong">
          {STATES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={state === value}
              onClick={() => onStateChange(value)}
              className={cx(
                "h-8 border-r border-border-strong px-3 text-xs font-medium transition last:border-r-0",
                "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                state === value ? "bg-accent-soft text-accent" : "bg-surface text-ink-2 hover:bg-surface-2",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="text-xs text-muted">{t("aml.restricted_clients_cannot_send_money_incoming")}</p>
      </div>

      <DataTable
        caption={t("aml.restricted_clients_press_enter_on_a")}
        columns={columns}
        rows={rows}
        rowKey={(c) => c.id}
        onRowClick={(c) => onOpen(c.id)}
        rowProps={() => ({ "data-testid": "aml-freeze-row" })}
        fits="xl"
        minWidth="60rem"
        placeholders={4}
        empty={
          <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted">
            <Snowflake className="size-5" aria-hidden />
            {state === "ACTIVO" ? t("aml.no_client_is_restricted_right_now") : t("aml.no_restrictions_to_show")}
          </div>
        }
      />
    </div>
  );
}

/** A restriction opened from the frozen-clients tab, with a link to the alert that caused it. */
export function FreezeDrawer({
  congelamiento,
  role,
  me,
  token,
  notice,
  onClose,
  onOpenAlert,
  onChanged,
  onStale,
}: {
  congelamiento: CongelamientoAml;
  role: Rol | null;
  me: Uuid;
  token: string;
  notice: string | null;
  onClose: () => void;
  onOpenAlert: (id: Uuid) => void;
  onChanged: (message: string) => void;
  /** A request found the restriction changed (409): refresh the list it comes from. */
  onStale?: (message: string) => void;
}) {
  return (
    <Dialog
      open
      variant="drawer"
      className="max-w-2xl"
      onClose={onClose}
      title={congelamiento.cliente.nombre_completo}
    >
      {notice ? (
        <div className="px-5 pt-4">
          <Alert tone="success">{notice}</Alert>
        </div>
      ) : null}
      <FreezePanel
        congelamiento={congelamiento}
        role={role}
        me={me}
        token={token}
        onChanged={onChanged}
        onStale={onStale}
        onOpenAlert={onOpenAlert}
      />
    </Dialog>
  );
}
