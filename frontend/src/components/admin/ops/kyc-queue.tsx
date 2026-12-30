"use client";

import { useMemo, useState } from "react";
import { ChevronRight, Search, UserCheck } from "lucide-react";

import { MxTime } from "@/components/admin/aml/parts";
import { CheckStrip, PepBadge, ProviderResultBadge } from "@/components/admin/ops/parts";
import { Button, Input, Skeleton, cx } from "@/components/ui/primitives";
import type { Uuid } from "@/lib/api/types";
import { formatScore, kycName } from "@/lib/operations";
import type { ExpedienteEnRevision } from "@/types/operations";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

function matches(row: ExpedienteEnRevision, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [kycName(row), row.email, row.curp, row.rfc, row.ine_clave_elector]
    .filter((v): v is string => Boolean(v))
    .some((v) => v.toLowerCase().includes(q));
}

/**
 * Tab 1 of the operations console: the KYC files in review (EN_REVISION),
 * oldest submission first, with the provider's result for the submission on
 * file and the client's PEP declaration. Opening a row shows the whole file
 * and the decision (approve with a risk tier, or reject with a reason).
 */
export function KycQueue({
  rows,
  selectedId,
  onOpen,
  now,
}: {
  rows: ExpedienteEnRevision[] | null;
  selectedId: string | null;
  onOpen: (clienteId: Uuid) => void;
  now: Date;
}) {
  const [query, setQuery] = useState("");
  const [pepOnly, setPepOnly] = useState(false);
  const visible = useMemo(
    () => (rows ?? []).filter((r) => matches(r, query) && (!pepOnly || r.declara_pep === true)),
    [rows, query, pepOnly],
  );
  const pepCount = (rows ?? []).filter((r) => r.declara_pep === true).length;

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
        </span>
      </div>

      {rows === null ? (
        <div className="space-y-2 p-4" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center" data-testid="ops-kyc-empty">
          <UserCheck className="size-6 text-accent" aria-hidden />
          <p className="text-sm font-medium text-ink">{t("ops.no_files_are_waiting_for_review")}</p>
          <p className="max-w-md text-xs text-muted">
            {t("ops.submissions_the_provider_sends_to_human")}
          </p>
        </div>
      ) : visible.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-muted">{t("ops.no_file_matches_the_search")}</p>
      ) : (
        <>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[56rem] text-left text-[13px]">
              <caption className="sr-only">{t("ops.kyc_files_in_review_oldest_submission")}</caption>
              <thead className="border-b border-border text-[11px] tracking-[0.12em] text-muted uppercase">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-semibold">
                    {t("ops.client")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.submitted")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.attempt_2")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.provider")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.similarity")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.checks")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-semibold">
                    {t("ops.declarations")}
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    <span className="sr-only">{t("ops.open_action")}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visible.map((row) => {
                  const selected = row.cliente_id === selectedId;
                  const submitted = row.enviado_en ?? row.actualizado_en;
                  return (
                    <tr
                      key={row.cliente_id}
                      onClick={() => onOpen(row.cliente_id)}
                      className={cx(
                        "cursor-pointer transition-colors hover:bg-surface-2",
                        selected && "bg-accent-soft/60",
                      )}
                      data-testid="ops-kyc-row"
                      data-cliente-id={row.cliente_id}
                    >
                      <td className="max-w-72 px-4 py-3">
                        <p className="truncate font-semibold text-ink">{kycName(row)}</p>
                        <p className="truncate text-xs text-muted">{row.email}</p>
                        {row.curp ? <p className="font-mono text-[11px] text-ink-2">{row.curp}</p> : null}
                      </td>
                      <td className="px-3 py-3 text-ink-2">
                        <MxTime at={submitted} relative now={now} />
                      </td>
                      <td className="px-3 py-3 text-ink-2 tabular-nums">{row.intentos}</td>
                      <td className="px-3 py-3">
                        <ProviderResultBadge resultado={row.resultado} />
                      </td>
                      <td className="px-3 py-3 font-mono text-ink tabular-nums">{formatScore(row.score_similitud)}</td>
                      <td className="px-3 py-3">
                        <CheckStrip
                          checks={[
                            { label: t("ops.liveness"), ok: row.prueba_vida_exitosa },
                            { label: t("ops.valid_ine"), ok: row.documento_valido },
                            { label: t("ops.identity_match"), ok: row.coincide_identidad },
                          ]}
                        />
                      </td>
                      <td className="px-3 py-3">
                        {row.declara_pep ? <PepBadge /> : <span className="text-xs text-muted">{t("ops.no_pep_declared")}</span>}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpen(row.cliente_id);
                          }}
                          aria-label={t("ops.review_the_file_of", { row: kycName(row) })}
                          data-testid="ops-kyc-open"
                        >
                          {t("ops.review")}
                          <ChevronRight className="size-3.5" aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Phones: one card per file. */}
          <ul className="divide-y divide-border md:hidden" aria-label={t("ops.kyc_files_in_review_oldest_submission")}>
            {visible.map((row) => (
              <li key={row.cliente_id}>
                <button
                  type="button"
                  onClick={() => onOpen(row.cliente_id)}
                  className={cx(
                    "flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2",
                    "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                    row.cliente_id === selectedId && "bg-accent-soft/60",
                  )}
                  data-testid="ops-kyc-card"
                >
                  <span className="min-w-0 space-y-1">
                    <span className="block truncate text-sm font-semibold text-ink">{kycName(row)}</span>
                    <span className="block truncate text-xs text-muted">{row.email}</span>
                    <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <ProviderResultBadge resultado={row.resultado} />
                      <span className="font-mono text-xs text-ink tabular-nums">
                        {formatScore(row.score_similitud)}
                      </span>
                      {row.declara_pep ? <PepBadge /> : null}
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1 text-xs text-muted">
                    <MxTime at={row.enviado_en ?? row.actualizado_en} relative now={now} />
                    <ChevronRight className="size-4" aria-hidden />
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
