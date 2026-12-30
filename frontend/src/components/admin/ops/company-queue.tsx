"use client";

import { useMemo, useState } from "react";
import { Building2, ChevronRight, Search } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { CheckStrip } from "@/components/admin/ops/parts";
import { Input, Skeleton, cx } from "@/components/ui/primitives";
import type { EmpresaEnRevision, Uuid } from "@/lib/api/types";
import { t } from "@/lib/i18n";

function matches(row: EmpresaEnRevision, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [row.razon_social, row.rfc].some((v) => v.toLowerCase().includes(q));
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
      {rows === null ? (
        <div className="space-y-2 p-4" aria-busy="true">
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      ) : visible.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-muted" data-testid="ops-company-empty">
          {rows.length === 0 ? t("ops.no_company_records_are_waiting_for") : t("ops.no_company_record_matches_the_search")}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {visible.map((row) => (
            <li key={row.cliente_id}>
              <button
                type="button"
                onClick={() => onOpen(row.cliente_id)}
                className={cx(
                  "flex w-full items-center gap-4 px-4 py-3 text-left transition hover:bg-surface-2",
                  "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                  selectedId === row.cliente_id && "bg-surface-2",
                )}
                data-testid="ops-company-row"
                data-id={row.cliente_id}
              >
                <Building2 className="size-4 shrink-0 text-synthetic-yellow" aria-hidden />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="truncate text-sm font-semibold text-ink">{row.razon_social}</p>
                  <p className="font-mono text-xs text-muted">{row.rfc}</p>
                </div>
                <CheckStrip
                  checks={[
                    { label: t("ops.representative_accepted"), ok: row.representante_acepto },
                    { label: t("ops.beneficial_owners_2", { beneficiarios_vigentes: row.beneficiarios_vigentes }), ok: row.beneficiarios_vigentes > 0 },
                  ]}
                />
                <span className="hidden text-xs text-muted sm:block">
                  <MxTime at={row.enviado_en} relative now={now} />
                </span>
                <ChevronRight className="size-4 text-muted" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
