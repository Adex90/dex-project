"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Printer } from "lucide-react";

import { DocumentDialog } from "@/components/documents/document-dialog";
import { PdfDownloadButton, type SavedPdf } from "@/components/documents/pdf-download-button";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { ConstanciaBody } from "@/components/taxes/constancia-body";
import { FiscalStatusCard } from "@/components/taxes/fiscal-status-card";
import { TaxExportPanel } from "@/components/taxes/tax-export-panel";
import { TaxSummary } from "@/components/taxes/tax-summary";
import { W8benDialog } from "@/components/taxes/w8ben-dialog";
import { Alert, Button, Skeleton } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { saveFile } from "@/lib/download";
import { readPdf } from "@/lib/pdf";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { exportFileName, parseTaxCenter, parseW8benState, verifyExport, type ExportCheck } from "@/lib/taxes";
import { useAuthStore } from "@/store/auth";
import type { TaxCenter, W8benCertification, W8benState } from "@/types/taxes";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

const UNREADABLE = t("taxes.your_tax_information_could_not_be");
const UNREADABLE_PDF = t("taxes.the_pdf_could_not_be_read");

/*
 * Taxes (roadmap item 26): the Tax Center.
 *
 * - Fiscal status (components/taxes/fiscal-status-card.tsx): the RFC, CURP,
 *   residence and citizenship on file, and the W-8BEN: status, validity and
 *   the gold Certify / Renew flow (w8ben-dialog.tsx).
 * - Realized gains & withholding (tax-summary.tsx) for the selected fiscal
 *   year: gross sales, cost basis, net result, fixed-term interest, ISR
 *   withheld and an ISR preview from the year's published rates, and the
 *   allocated gold from its tax lots (what entered and left the vault, the
 *   weighted-average cost each disposition released and its result).
 * - Certificates & export (tax-export-panel.tsx): the accounting CSV,
 *   reconciled with the summary before it is saved, and the Constancia de
 *   Retenciones preview, printed like the Document Inbox's documents or
 *   downloaded as the PDF the server writes (the ISR withheld on each
 *   fixed-term contract, the document's SHA-256 and the reserve seal).
 *
 * Layout: one column on phones (status, summary, export); from xl, the
 * summary in two thirds and the status and export beside it.
 */
export default function TaxesPage() {
  const router = useRouter();
  const { token } = useDashboard();
  const [year, setYear] = useState<number | null>(null);
  const [center, setCenter] = useState<TaxCenter | null>(null);
  // The server computes the figures on each read: this is when the ones shown were.
  const [computedAt, setComputedAt] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [certifying, setCertifying] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  /** The Tax Center for `year` (the current one when null); rethrows after ending the session on a 401. */
  const fetchCenter = useCallback(
    async (wanted: number | null, signal?: AbortSignal): Promise<TaxCenter> => {
      try {
        const parsed = parseTaxCenter(await api.taxCenter(token, wanted ?? undefined, signal));
        if (!parsed) throw new Error(UNREADABLE);
        return parsed;
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
    },
    [token, endSession],
  );

  const load = useCallback(
    async (wanted: number | null, signal?: AbortSignal) => {
      setLoading(true);
      try {
        setCenter(await fetchCenter(wanted, signal));
        setComputedAt(Date.now());
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadError(describeError(error));
      } finally {
        setLoading(false);
      }
    },
    [fetchCenter],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(year, controller.signal);
    return () => controller.abort();
  }, [load, year]);

  const certify = useCallback(
    async (body: W8benCertification): Promise<W8benState> => {
      let raw: unknown;
      try {
        raw = await api.certifyW8ben(token, body);
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
      // A 2xx means it is on record: if the answer cannot be read, read the record.
      const state = parseW8benState(raw) ?? (await fetchCenter(year)).w8ben;
      setCenter((c) => (c ? { ...c, w8ben: state } : c));
      return state;
    },
    [token, endSession, fetchCenter, year],
  );

  const download = useCallback(async (): Promise<ExportCheck> => {
    if (!center) throw new Error(UNREADABLE);
    const wanted = center.summary.year;
    // The summary again, then the export: both from the ledgers as they are now.
    const fresh = await fetchCenter(wanted);
    setCenter(fresh);
    setComputedAt(Date.now());
    let text: string;
    try {
      ({ text } = await api.taxExport(token, wanted));
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) endSession();
      throw new Error(describeError(error));
    }
    const check = verifyExport(text, fresh.summary);
    // With a byte-order mark, so that Excel on Windows reads the accents and the ñ.
    if (check.ok) saveFile(exportFileName(wanted), `\uFEFF${text}`, "text/csv;charset=utf-8");
    return check;
  }, [center, fetchCenter, token, endSession]);

  /** The year's Constancia de Retenciones as the server's PDF: checked, then saved. */
  const downloadConstancia = useCallback(async (): Promise<SavedPdf> => {
    if (!center) throw new Error(UNREADABLE);
    const wanted = center.summary.year;
    try {
      const pdf = readPdf(await api.taxCertificatePdf(token, wanted), `synthetic-capital-constancia-${wanted}.pdf`);
      if (!pdf) throw new Error(UNREADABLE_PDF);
      saveFile(pdf.name, pdf.bytes, "application/pdf");
      return { name: pdf.name, digest: pdf.digest, bytes: pdf.bytes.byteLength };
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) endSession();
      throw new Error(describeError(error));
    }
  }, [center, token, endSession]);

  return (
    <div className="space-y-10 sm:space-y-14" data-testid="taxes-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">{t("taxes.tax_center")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("taxes.your_taxes_from_the_ledgers")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {tx("taxes.your_fiscal_status_what_you_realized", { choice: MODULOS_PROTOTIPO ? t("taxes.and_w_8ben") : "" })}
        </p>
      </div>

      {loadError ? (
        <Alert tone="error" title={t("taxes.could_not_load_your_tax_information")}>
          {loadError}{" "}
          <Button variant="ghost" size="sm" onClick={() => void load(year)}>
            {t("taxes.retry")}
          </Button>
        </Alert>
      ) : null}

      {center ? (
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
          <div className="min-w-0 xl:col-start-3 xl:row-start-1">
            <FiscalStatusCard
              profile={center.profile}
              w8ben={center.w8ben}
              onCertify={() => setCertifying(true)}
              showW8ben={MODULOS_PROTOTIPO}
            />
          </div>
          <div className="min-w-0 xl:col-span-2 xl:col-start-1 xl:row-span-2 xl:row-start-1">
            <TaxSummary summary={center.summary} years={center.years} onYear={setYear} loading={loading} computedAt={computedAt} />
          </div>
          <div className="min-w-0 xl:col-start-3 xl:row-start-2">
            <TaxExportPanel
              key={center.summary.year}
              year={center.summary.year}
              inProgress={center.summary.in_progress}
              onDownload={download}
              onConstancia={() => setPreviewing(true)}
            />
          </div>
        </div>
      ) : loadError ? null : (
        <div className="grid gap-6 xl:grid-cols-3" aria-busy="true">
          <Skeleton className="h-96 xl:col-span-2" />
          <Skeleton className="h-96" />
        </div>
      )}

      {MODULOS_PROTOTIPO && certifying && center ? (
        <W8benDialog
          profile={center.profile}
          renewing={center.w8ben.status !== "pending"}
          treatyRate={center.w8ben.us_dividend_rate_treaty}
          onSubmit={certify}
          onClose={() => setCertifying(false)}
        />
      ) : null}

      {previewing && center ? (
        <DocumentDialog
          eyebrow={t("taxes.constancia_de_retenciones")}
          title={t("taxes.fiscal_year_preview", { year: center.summary.year })}
          testId="constancia-viewer"
          onClose={() => setPreviewing(false)}
          printCopy={<ConstanciaBody center={center} variant="print" />}
          footer={
            <>
              <Button
                variant="secondary"
                onClick={() => window.print()}
                aria-label={t("taxes.print_save_as_pdf")}
                data-testid="constancia-print"
                className="sm:mr-auto"
              >
                <Printer className="size-4" aria-hidden />{" "}
                <span className="sm:hidden">{t("documents.print")}</span>
                <span className="max-sm:hidden">{t("taxes.print_save_as_pdf")}</span>
              </Button>
              <PdfDownloadButton download={downloadConstancia} testId="constancia-pdf" />
            </>
          }
        >
          <ConstanciaBody center={center} />
        </DocumentDialog>
      ) : null}
    </div>
  );
}
