"use client";

import { useMemo, useState } from "react";
import { ChevronRight, Inbox, Search } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { ClarificationStateBadge, DueText } from "@/components/admin/ops/parts";
import { DataTable, Flow, type Column } from "@/components/ui/data";
import { Button, Input, cx } from "@/components/ui/primitives";
import type { Uuid } from "@/lib/api/types";
import { MOTIVO_LABELS, dueStatus } from "@/lib/operations";
import type { AclaracionEnCola } from "@/types/operations";
import { t } from "@/lib/i18n";
import { fold } from "@/lib/search";
import { tx } from "@/lib/i18n/rich";

type DeskFilter = "TODAS" | "ABIERTA" | "EN_REVISION" | "VENCE";

const FILTERS: { id: DeskFilter; label: string }[] = [
  { id: "TODAS", label: t("ops.all_active") },
  { id: "ABIERTA", label: t("ops.open") },
  { id: "EN_REVISION", label: t("ops.in_review") },
  { id: "VENCE", label: t("ops.overdue_or_due_soon") },
];

function matches(row: AclaracionEnCola, query: string): boolean {
  const q = fold(query.trim()).replace(/^#/, "");
  if (!q) return true;
  return [String(row.numero), row.clave_rastreo, row.cliente_nombre, row.cliente_email].some((v) =>
    fold(v).includes(q),
  );
}

/**
 * Tab 2 of the operations console: the open and in-review SPEI
 * clarifications, oldest first, against their 45-day answer target (LTOSF
 * art. 23). Opening a row shows the client's request, the transfer exactly as
 * the client sees it, the staff trail and the actions (start the review,
 * resolve or decline with a note for the client).
 */
export function ClarificationsDesk({
  rows,
  selectedId,
  onOpen,
  now,
}: {
  rows: AclaracionEnCola[] | null;
  selectedId: string | null;
  onOpen: (id: Uuid) => void;
  now: Date;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DeskFilter>("TODAS");
  const visible = useMemo(
    () =>
      (rows ?? []).filter((r) => {
        if (!matches(r, query)) return false;
        if (filter === "TODAS") return true;
        if (filter === "VENCE") {
          const due = dueStatus(r.vence_en, now);
          return due.overdue || due.soon;
        }
        return r.estado === filter;
      }),
    [rows, query, filter, now],
  );
  const columns: Column<AclaracionEnCola>[] = [
    { key: "case", header: t("ops.case"), width: "4.5rem", mono: true, cell: (row) => <span className="font-semibold text-ink">#{row.numero}</span> },
    { key: "key", header: t("ops.clave_de_rastreo"), width: "12rem", mono: true, stack: "hidden", cell: (row) => <span className="block text-xs break-all text-ink-2">{row.clave_rastreo}</span> },
    {
      key: "amount",
      header: t("ops.amount"),
      unit: "MXN",
      width: "9rem",
      numeric: true,
      stack: "amount",
      // The sign says which way the transfer went: out of the client's account, or into it.
      cell: (row) => <Flow value={row.monto} direction={row.direccion === "SALIENTE" ? "out" : "in"} />,
      live: true,
    },
    {
      key: "client",
      header: t("ops.client"),
      stack: "primary",
      cell: (row) => (
        <span className="block min-w-0">
          <span className="block truncate font-medium text-ink">{row.cliente_nombre}</span>
          <span className="block truncate text-xs text-muted max-sm:hidden">{row.cliente_email}</span>
        </span>
      ),
    },
    { key: "reason", header: t("ops.reason"), width: "11rem", stack: "hidden", cell: (row) => <span className="block text-ink-2">{MOTIVO_LABELS[row.motivo]}</span> },
    { key: "opened", header: t("ops.opened"), width: "6rem", stack: "hidden", cell: (row) => <MxTime at={row.creada_en} relative now={now} /> },
    { key: "due", header: t("ops.answer_due"), width: "8rem", cell: (row) => <DueText venceEn={row.vence_en} now={now} /> },
    {
      key: "status",
      header: t("ops.status"),
      width: "9rem",
      cell: (row) => (
        <span className="block min-w-0">
          <ClarificationStateBadge estado={row.estado} />
          {row.revisada_por_email ? <span className="block truncate text-[11px] text-muted max-sm:hidden">{tx("ops.by", { revisada_por_email: row.revisada_por_email })}</span> : null}
        </span>
      ),
      live: true,
    },
    {
      key: "open",
      header: t("ops.open_action"),
      quiet: true,
      width: "7rem",
      numeric: true,
      stack: "hidden",
      cell: (row) => (
        <Button variant="secondary" size="sm" onClick={() => onOpen(row.id)} aria-label={t("ops.open_clarification_of", { numero: row.numero, cliente_nombre: row.cliente_nombre })} data-testid="ops-clarification-open">
          {t("ops.open_action")}
          <ChevronRight className="size-3.5" aria-hidden />
        </Button>
      ),
    },
  ];

  return (
    <div data-testid="ops-clarifications-desk">
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <label className="relative min-w-56 flex-1 sm:max-w-sm">
          <span className="sr-only">{t("ops.search_clarifications")}</span>
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("ops.case_number_clave_de_rastreo_client")}
            className="h-9 pl-9"
          />
        </label>
        <div className="flex flex-wrap gap-1 max-sm:grid max-sm:w-full max-sm:grid-cols-2" role="group" aria-label={t("ops.show")}>
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cx(
                "h-8 border px-2.5 text-[11px] font-semibold tracking-[0.08em] uppercase transition max-sm:px-1 max-sm:tracking-normal",
                "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
                filter === f.id
                  ? "border-accent bg-accent text-accent-ink"
                  : "border-border text-ink-2 hover:bg-surface-2",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span className="ml-auto text-xs text-muted tabular-nums max-sm:ml-0 max-sm:w-full" aria-live="polite">
          {rows === null ? t("ops.loading") : t("ops.of", { length: visible.length, length2: rows.length })}
        </span>
      </div>

      <DataTable
        caption={t("ops.open_and_in_review_spei_clarifications")}
        columns={columns}
        rows={rows === null ? null : visible}
        rowKey={(row) => row.id}
        onRowClick={(row) => onOpen(row.id)}
        rowProps={(row) => ({
          "data-testid": "ops-clarification-row",
          "data-id": row.id,
          "data-clave": row.clave_rastreo,
          "data-estado": row.estado,
          "data-selected": row.id === selectedId ? "true" : undefined,
        })}
        fits="xl"
        minWidth="76rem"
        placeholders={3}
        empty={
          rows?.length === 0 ? (
            
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center" data-testid="ops-clarifications-empty">
          <Inbox className="size-6 text-accent" aria-hidden />
          <p className="text-sm font-medium text-ink">{t("ops.no_open_clarifications")}</p>
          <p className="max-w-md text-xs text-muted">
            {t("ops.when_a_client_opens_a_clarification")}
          </p>
        </div>
          ) : (
            <div className="px-4 py-10 text-center text-sm text-muted">
              <p>{t("ops.no_clarification_matches")}</p>
              <Button
                variant="secondary"
                size="sm"
                className="mt-3"
                onClick={() => {
                  setQuery("");
                  setFilter("TODAS");
                }}
              >
                {t("ops.clear_filters")}
              </Button>
            </div>
          )
        }
      />
    </div>
  );
}
