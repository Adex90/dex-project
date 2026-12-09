"use client";

import { useMemo, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Inbox, Search } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { ClarificationStateBadge, DueText } from "@/components/admin/ops/parts";
import { Button, Input, Skeleton, cx } from "@/components/ui/primitives";
import type { Uuid } from "@/lib/api/types";
import { formatMoney } from "@/lib/decimal";
import { MOTIVO_LABELS, dueStatus } from "@/lib/operations";
import type { AclaracionEnCola } from "@/types/operations";

type DeskFilter = "TODAS" | "ABIERTA" | "EN_REVISION" | "VENCE";

const FILTERS: { id: DeskFilter; label: string }[] = [
  { id: "TODAS", label: "All active" },
  { id: "ABIERTA", label: "Open" },
  { id: "EN_REVISION", label: "In review" },
  { id: "VENCE", label: "Overdue or due soon" },
];

function matches(row: AclaracionEnCola, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  if (!q) return true;
  return [String(row.numero), row.clave_rastreo, row.cliente_nombre, row.cliente_email].some((v) =>
    v.toLowerCase().includes(q),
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

  return (
    <div data-testid="ops-clarifications-desk">
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <label className="relative min-w-56 flex-1 sm:max-w-sm">
          <span className="sr-only">Search clarifications</span>
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Case number, clave de rastreo, client"
            className="h-9 pl-9"
          />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={cx(
                "h-8 border px-2.5 text-[11px] font-semibold tracking-[0.08em] uppercase transition",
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
        <span className="ml-auto text-xs text-muted tabular-nums" aria-live="polite">
          {rows === null ? "Loading…" : `${visible.length} of ${rows.length}`}
        </span>
      </div>

      {rows === null ? (
        <div className="space-y-2 p-4" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center" data-testid="ops-clarifications-empty">
          <Inbox className="size-6 text-accent" aria-hidden />
          <p className="text-sm font-medium text-ink">No open clarifications.</p>
          <p className="max-w-md text-xs text-muted">
            When a client opens a clarification about a SPEI transfer it appears here, oldest first, with 45 days to
            answer it.
          </p>
        </div>
      ) : visible.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-muted">No clarification matches.</p>
      ) : (
        <>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[60rem] text-left text-[13px]">
              <caption className="sr-only">Open and in-review SPEI clarifications, oldest first</caption>
              <thead className="border-b border-border text-[11px] tracking-[0.12em] text-muted uppercase">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-semibold">
                    Case
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Clave de rastreo
                  </th>
                  <th scope="col" className="px-3 py-2.5 text-right font-semibold">
                    Amount
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Client
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Reason
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Opened
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Answer due
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visible.map((row) => {
                  const outgoing = row.direccion === "SALIENTE";
                  const Arrow = outgoing ? ArrowUpRight : ArrowDownLeft;
                  return (
                    <tr
                      key={row.id}
                      onClick={() => onOpen(row.id)}
                      className={cx(
                        "cursor-pointer transition-colors hover:bg-surface-2",
                        row.id === selectedId && "bg-accent-soft/60",
                      )}
                      data-testid="ops-clarification-row"
                      data-id={row.id}
                      data-clave={row.clave_rastreo}
                      data-estado={row.estado}
                    >
                      <td className="px-4 py-3 font-mono font-semibold text-ink tabular-nums">#{row.numero}</td>
                      <td className="max-w-56 px-3 py-3 font-mono text-xs break-all text-ink-2">{row.clave_rastreo}</td>
                      <td className="px-3 py-3 text-right whitespace-nowrap">
                        <span className="font-semibold text-ink tabular-nums">{formatMoney(row.monto)}</span>
                        <span className="ml-1 text-[11px] text-muted">MXN</span>
                        <span className="mt-0.5 flex items-center justify-end gap-1 text-[11px] text-muted">
                          <Arrow className="size-3" aria-hidden />
                          {outgoing ? "Sent by the client" : "Received by the client"}
                        </span>
                      </td>
                      <td className="max-w-60 px-3 py-3">
                        <p className="truncate font-medium text-ink">{row.cliente_nombre}</p>
                        <p className="truncate text-xs text-muted">{row.cliente_email}</p>
                      </td>
                      <td className="max-w-60 px-3 py-3">
                        <p className="text-ink-2">{MOTIVO_LABELS[row.motivo]}</p>
                        {row.descripcion ? <p className="truncate text-xs text-muted">{row.descripcion}</p> : null}
                      </td>
                      <td className="px-3 py-3 text-ink-2">
                        <MxTime at={row.creada_en} relative now={now} />
                      </td>
                      <td className="px-3 py-3">
                        <DueText venceEn={row.vence_en} now={now} />
                      </td>
                      <td className="px-3 py-3">
                        <ClarificationStateBadge estado={row.estado} />
                        {row.revisada_por_email ? (
                          <p className="mt-1 max-w-44 truncate text-[11px] text-muted">by {row.revisada_por_email}</p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpen(row.id);
                          }}
                          aria-label={`Open clarification #${row.numero} of ${row.cliente_nombre}`}
                          data-testid="ops-clarification-open"
                        >
                          Open
                          <ChevronRight className="size-3.5" aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Phones: one card per clarification. */}
          <ul
            className="divide-y divide-border md:hidden"
            aria-label="Open and in-review SPEI clarifications, oldest first"
          >
            {visible.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  onClick={() => onOpen(row.id)}
                  className={cx(
                    "flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2",
                    "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                    row.id === selectedId && "bg-accent-soft/60",
                  )}
                  data-testid="ops-clarification-card"
                >
                  <span className="min-w-0 space-y-1">
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-ink tabular-nums">#{row.numero}</span>
                      <ClarificationStateBadge estado={row.estado} />
                    </span>
                    <span className="block truncate text-xs text-ink-2">{row.cliente_nombre}</span>
                    <span className="block font-mono text-[11px] break-all text-muted">{row.clave_rastreo}</span>
                    <span className="block text-xs text-muted">{MOTIVO_LABELS[row.motivo]}</span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1 text-xs">
                    <span className="text-sm font-semibold text-ink tabular-nums">{formatMoney(row.monto)}</span>
                    <DueText venceEn={row.vence_en} now={now} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
