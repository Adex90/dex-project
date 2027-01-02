"use client";

import { useMemo, useState } from "react";
import { ChevronRight, Search, UserCheck } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { CheckStrip, PepBadge, ProviderResultBadge } from "@/components/admin/ops/parts";
import { DataTable, type Column } from "@/components/ui/data";
import { Button, Input } from "@/components/ui/primitives";
import type { Uuid } from "@/lib/api/types";
import { formatScore, kycName } from "@/lib/operations";
import type { ExpedienteEnRevision } from "@/types/operations";
import { t } from "@/lib/i18n";
import { fold } from "@/lib/search";
import { tx } from "@/lib/i18n/rich";

function matches(row: ExpedienteEnRevision, query: string): boolean {
  const q = fold(query.trim());
  if (!q) return true;
  return [kycName(row), row.email, row.curp, row.rfc, row.ine_clave_elector]
    .filter((v): v is string => Boolean(v))
    .some((v) => fold(v).includes(q));
}

/**
 * Tab 1 of the operations console: the KYC files in review (EN_REVISION),
 * oldest submission first, with the provider's result for the submission on
 * file and the client's PEP declaration. Opening a row shows the whole file
 * and the decision (approve with a risk tier, or reject with a reason).
 */
export function KycQueue({
  held = 0,
  rows,
  selectedId,
  onOpen,
  now,
}: {
  /** New cases waiting behind "Show". */
  held?: number;
  rows: ExpedienteEnRevision[] | null;
  selectedId: string | null;
  onOpen: (clienteId: Uuid) => void;
  now: Date;
}) {
  const [query, setQuery] = useState("");
  const clear = () => {
    setQuery("");
    setPepOnly(false);
  };
  const [pepOnly, setPepOnly] = useState(false);
  const visible = useMemo(
    () => (rows ?? []).filter((r) => matches(r, query) && (!pepOnly || r.declara_pep === true)),
    [rows, query, pepOnly],
  );
  const pepCount = (rows ?? []).filter((r) => r.declara_pep === true).length;
  const columns: Column<ExpedienteEnRevision>[] = [
    {
      key: "client",
      header: t("ops.client"),
      stack: "primary",
      cell: (row) => (
        <span className="block min-w-0">
          <span className="block truncate font-semibold text-ink">{kycName(row)}</span>
          <span className="block truncate text-xs text-muted">{row.email}</span>
          {row.curp ? <span className="block truncate font-mono text-[11px] text-ink-2 max-sm:hidden">{row.curp}</span> : null}
        </span>
      ),
    },
    { key: "submitted", header: t("ops.submitted"), width: "7rem", cell: (row) => <MxTime at={row.enviado_en ?? row.actualizado_en} relative now={now} /> },
    { key: "attempt", header: t("ops.attempt_2"), width: "5rem", numeric: true, stack: "hidden", cell: (row) => row.intentos, live: true },
    { key: "provider", header: t("ops.provider"), width: "8rem", cell: (row) => <ProviderResultBadge resultado={row.resultado} />, live: true },
    {
      key: "similarity",
      header: t("ops.similarity"),
      width: "6rem",
      numeric: true,
      mono: true,
      // A stacked row has no column header: the figure says what it is.
      cell: (row) => (
        <span>
          <span className="font-sans sm:hidden">{t("ops.similarity")} </span>
          {formatScore(row.score_similitud)}
        </span>
      ),
      live: true,
    },
    {
      key: "checks",
      header: t("ops.checks"),
      width: "16rem",
      stack: "hidden",
      cell: (row) => (
        <CheckStrip
          checks={[
            { label: t("ops.liveness"), ok: row.prueba_vida_exitosa },
            { label: t("ops.valid_ine"), ok: row.documento_valido },
            { label: t("ops.identity_match"), ok: row.coincide_identidad },
          ]}
        />
      ),
    },
    {
      key: "declarations",
      header: t("ops.declarations"),
      width: "8rem",
      cell: (row) => (row.declara_pep ? <PepBadge /> : <span className="text-xs text-muted">{t("ops.no_pep_declared")}</span>),
    },
    {
      key: "open",
      header: t("ops.open_action"),
      quiet: true,
      width: "7.5rem",
      numeric: true,
      stack: "amount",
      cell: (row) => (
        <Button variant="secondary" size="sm" onClick={() => onOpen(row.cliente_id)} aria-label={t("ops.review_the_file_of", { row: kycName(row) })} data-testid="ops-kyc-open">
          {t("ops.review")}
          <ChevronRight className="size-3.5" aria-hidden />
        </Button>
      ),
    },
  ];

  return (
    <div data-testid="ops-kyc-queue">
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <label className="relative min-w-56 flex-1 sm:max-w-sm">
          <span className="sr-only">{t("ops.search_files")}</span>
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
            aria-hidden
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("ops.name_email_curp_rfc_or_voter")}
            className="h-9 pl-9"
          />
        </label>
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-2">
          <input
            type="checkbox"
            checked={pepOnly}
            onChange={(e) => setPepOnly(e.target.checked)}
            className="accent-accent"
          />
          {tx("ops.declared_pep_only", { pepCount })}
        </label>
        <span className="ml-auto text-xs text-muted tabular-nums" aria-live="polite">
          {rows === null ? t("ops.loading") : rows.length === 1 ? t("ops.of_one_file", { n: visible.length }) : t("ops.of_many_files", { n: visible.length, total: rows.length })}
          {/* Cases that arrived wait behind "Show": the tab's badge already counts them. */}
          {held > 0 ? ` · ${t(held === 1 ? "ops.one_new" : "ops.n_new", { n: held })}` : null}
        </span>
      </div>

      <DataTable
        caption={t("ops.kyc_files_in_review_oldest_submission")}
        columns={columns}
        rows={rows === null ? null : visible}
        rowKey={(row) => row.cliente_id}
        onRowClick={(row) => onOpen(row.cliente_id)}
        rowProps={(row) => ({
          "data-testid": "ops-kyc-row",
          "data-cliente-id": row.cliente_id,
          "data-selected": row.cliente_id === selectedId ? "true" : undefined,
        })}
        fits="xl"
        minWidth="68rem"
        placeholders={3}
        empty={
          rows?.length === 0 ? (
            
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center" data-testid="ops-kyc-empty">
          <UserCheck className="size-6 text-accent" aria-hidden />
          <p className="text-sm font-medium text-ink">{t("ops.no_files_are_waiting_for_review")}</p>
          <p className="max-w-md text-xs text-muted">
            {t("ops.submissions_the_provider_sends_to_human")}
          </p>
        </div>
          ) : (
            <div className="px-4 py-10 text-center text-sm text-muted">
              <p>{t("ops.no_file_matches_the_search")}</p>
              <Button variant="secondary" size="sm" className="mt-3" onClick={clear}>
                {t("ops.clear_filters")}
              </Button>
            </div>
          )
        }
      />
    </div>
  );
}
