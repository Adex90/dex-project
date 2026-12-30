"use client";

import { useState } from "react";
import { CheckCircle2, Download, FileText } from "lucide-react";

import { Alert, Button } from "@/components/ui/primitives";
import { exportFileName, type ExportCheck } from "@/lib/taxes";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Certificates and export, for the selected fiscal year:
 *
 * - The accounting CSV (RFC 4180): every movement that changed the balance,
 *   with each trade's cost basis and result, and every gold movement with
 *   its tax lot. Before it is saved, the page reconciles it with the year's
 *   summary to the unit (the gold's grams to the microgram); a CSV that does
 *   not match is not saved.
 * - The Constancia de Retenciones, as a preview to print, or as the PDF the
 *   server generates with its SHA-256 digest and proof-of-reserve seal.
 */

export function TaxExportPanel({
  year,
  inProgress,
  onDownload,
  onConstancia,
}: {
  year: number;
  inProgress: boolean;
  /** Fetches, reconciles and saves the CSV; resolves with the check, rejects with the API's error. */
  onDownload: () => Promise<ExportCheck>;
  onConstancia: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<ExportCheck | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setBusy(true);
    setCheck(null);
    setError(null);
    try {
      setCheck(await onDownload());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("taxes.the_export_could_not_be_downloaded"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="border border-border bg-surface" aria-labelledby="tax-export-title" data-testid="tax-export">
      <header className="border-b border-border px-4 py-3 sm:px-5">
        <h3 id="tax-export-title" className="text-sm font-semibold text-ink">
          {t("taxes.certificates_export")}
        </h3>
      </header>
      <div className="divide-y divide-border">
        <div className="space-y-3 px-4 py-4 sm:px-5">
          <div className="flex items-start gap-3">
            <Download className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-semibold text-ink">{tx("taxes.accounting_csv", { year })}</p>
              <p className="text-xs text-ink-2">
                {t("taxes.every_movement_that_changed_your_balance")}
              </p>
            </div>
          </div>
          <Button
            variant="secondary"
            onClick={() => void download()}
            loading={busy}
            className="w-full"
            data-testid="tax-csv"
          >
            {tx("taxes.download", { year: exportFileName(year) })}
          </Button>
          {check?.ok ? (
            <p className="flex items-center gap-1.5 text-xs text-synthetic-yellow" data-testid="tax-csv-verified">
              <CheckCircle2 className="size-3.5" aria-hidden />{" "}{tx("taxes.verified_movement_totals_match_the_summary", { rows: check.rows, choice: check.rows === 1 ? "" : "s", choice2: check.goldRows > 0 ? t("taxes.in_gold", { goldRows: check.goldRows }) : "" })}
            </p>
          ) : null}
          {check && !check.ok ? (
            <Alert tone="error" title={t("taxes.not_saved")}>
              {tx("taxes.reload_and_try_again", { problem: check.problem })}
            </Alert>
          ) : null}
          {error ? (
            <Alert tone="error" title={t("taxes.could_not_download_the_export")}>
              {error}
            </Alert>
          ) : null}
        </div>

        <div className="space-y-3 px-4 py-4 sm:px-5">
          <div className="flex items-start gap-3">
            <FileText className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-semibold text-ink">{tx("taxes.constancia_de_retenciones_2", { year })}</p>
              <p className="text-xs text-ink-2">
                {tx("taxes.interest_the_isr_withheld_on_it", { choice: inProgress ? t("taxes.a_preview_the_year_is_still") : t("taxes.a_preview_of_the_year_s") })}
              </p>
            </div>
          </div>
          <Button onClick={onConstancia} className="w-full" data-testid="tax-constancia">
            {t("taxes.open_preview")}
          </Button>
        </div>
      </div>
    </section>
  );
}
