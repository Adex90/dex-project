"use client";

import { useMemo, useState } from "react";
import { Search } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { CheckStrip } from "@/components/admin/ops/parts";
import { DataTable, type Column } from "@/components/ui/data";
import { Button, Input } from "@/components/ui/primitives";
import type { EmpresaEnRevision, Uuid } from "@/lib/api/types";
import { t } from "@/lib/i18n";
import { fold } from "@/lib/search";

function matches(row: EmpresaEnRevision, query: string): boolean {
  const q = fold(query.trim());
  if (!q) return true;
  return [row.razon_social, row.rfc].some((v) => fold(v).includes(q));
}

/**
 * The corporate KYC queue of the operations console (personas morales,
 * migrations 0036 and 0037): the company records in review, oldest
 * submission first, with whether the legal representative accepted and how
 * many beneficial owners are registered (the desk verifies with both).
 * Opening a row shows the deed, the representative, the treasury roles and
 * the beneficial owners, and the verdict.
 */
export function CompanyQueue({
  rows,
  selectedId,
  onOpen,
  now,
}: {
  rows: EmpresaEnRevision[] | null;
  selectedId: string | null;
  onOpen: (clienteId: Uuid) => void;
  now: Date;
}) {
  const [query, setQuery] = useState("");
  const visible = useMemo(() => (rows ?? []).filter((r) => matches(r, query)), [rows, query]);
  const columns: Column<EmpresaEnRevision>[] = [
    {
      key: "company",
      header: t("ops.client"),
      stack: "primary",
      cell: (row) => (
        <span className="block min-w-0">
          <span className="block truncate font-semibold text-ink">{row.razon_social}</span>
          <span className="block truncate font-mono text-xs text-muted">{row.rfc}</span>
        </span>
      ),
    },
    {
      key: "checks",
      header: t("ops.checks"),
      width: "20rem",
      cell: (row) => (
        <CheckStrip
          checks={[
            { label: t("ops.representative_accepted"), ok: row.representante_acepto },
            { label: t("ops.beneficial_owners_2", { beneficiarios_vigentes: row.beneficiarios_vigentes }), ok: row.beneficiarios_vigentes > 0 },
          ]}
        />
      ),
    },
    { key: "submitted", header: t("ops.submitted"), width: "8rem", stack: "amount", cell: (row) => <MxTime at={row.enviado_en} relative now={now} /> },
  ];

  return (
    <div data-testid="ops-company-queue">
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <label className="relative min-w-56 flex-1 sm:max-w-sm">
          <span className="sr-only">{t("ops.search_company_records")}</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("ops.razon_social_or_rfc")}
            className="h-9 pl-9"
          />
        </label>
        <p className="text-xs text-muted">{t("ops.oldest_submission_first")}</p>
      </div>
      <DataTable
        caption={t("ops.search_company_records")}
        columns={columns}
        rows={rows === null ? null : visible}
        rowKey={(row) => row.cliente_id}
        onRowClick={(row) => onOpen(row.cliente_id)}
        rowProps={(row) => ({
          "data-testid": "ops-company-row",
          "data-id": row.cliente_id,
          "data-selected": row.cliente_id === selectedId ? "true" : undefined,
        })}
        minWidth="46rem"
        placeholders={2}
        empty={
          <div className="px-4 py-10 text-center text-sm text-muted" data-testid="ops-company-empty">
            <p>{rows?.length === 0 ? t("ops.no_company_records_are_waiting_for") : t("ops.no_company_record_matches_the_search")}</p>
            {rows?.length ? (
              <Button variant="secondary" size="sm" className="mt-3" onClick={() => setQuery("")}>
                {t("ops.clear_filters")}
              </Button>
            ) : null}
          </div>
        }
      />
    </div>
  );
}
