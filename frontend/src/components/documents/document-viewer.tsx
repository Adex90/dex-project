"use client";

import { useEffect, useState } from "react";
import { Download, Loader2, Printer } from "lucide-react";

import { DocumentBody } from "@/components/documents/document-body";
import { DocumentDialog } from "@/components/documents/document-dialog";
import { PdfDownloadButton, type SavedPdf } from "@/components/documents/pdf-download-button";
import { Alert, Button, Skeleton } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { downloadContent, downloadName } from "@/lib/documents";
import { saveFile } from "@/lib/download";
import type { DocumentSummary, FinancialDocument } from "@/types/documents";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The document viewer: one statement or trade confirmation, fetched when it
 * opens, with "Download PDF", "Download (.json)" and "Print / Save as PDF",
 * in the shared document frame (document-dialog.tsx: a modal, and a paper
 * copy to print with every hash in full).
 *
 * - Download PDF: the copy the server writes (pure Rust, no browser): exact
 *   figures, the SHA-256 of the document's JSON and the Proof-of-Reserve
 *   Merkle root printed on it.
 * - Download (.json): the document exactly as the API served it: the
 *   reference hash and the PDF's digest can be recomputed from it.
 */

export function DocumentViewer({
  summary,
  load,
  downloadPdf,
  pdfInfo,
  onClose,
}: {
  /** The inbox row that opened it: its title shows while the document loads. */
  summary: DocumentSummary;
  /** Loads the full document; rejects with the error to show. */
  load: (id: string, signal: AbortSignal) => Promise<FinancialDocument>;
  /** Downloads, checks and saves the server's PDF of the document; rejects with the message to show. */
  downloadPdf: (summary: DocumentSummary) => Promise<SavedPdf>;
  /** The PDF's size and pages, or null when they cannot be told. */
  pdfInfo: (id: string, signal: AbortSignal) => Promise<{ bytes: number; pages: number | null } | null>;
  onClose: () => void;
}) {
  const [doc, setDoc] = useState<FinancialDocument | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const [info, setInfo] = useState<{ bytes: number; pages: number | null } | null>(null);
  // Once the document shows, its PDF's size and pages: a HEAD, so nothing is downloaded.
  const ready = doc !== null;
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void pdfInfo(summary.id, controller.signal).then((next) => {
      if (!controller.signal.aborted) setInfo(next);
    });
    return () => controller.abort();
  }, [ready, pdfInfo, summary.id]);

  useEffect(() => {
    const controller = new AbortController();
    load(summary.id, controller.signal).then(
      (loaded) => {
        setDoc(loaded);
        setError(null);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause);
      },
    );
    return () => controller.abort();
  }, [load, summary.id, round]);

  return (
    <DocumentDialog
      eyebrow={summary.kind === "trade_confirmation" ? t("documents.trade_confirmation") : t("documents.account_statement")}
      title={summary.title}
      testId="document-viewer"
      onClose={onClose}
      printCopy={doc ? <DocumentBody doc={doc} variant="print" /> : null}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => doc && saveFile(downloadName(doc), downloadContent(doc), "application/json")}
            disabled={!doc}
            aria-label={t("documents.download_json")}
            data-testid="document-download"
          >
            <Download className="size-4" aria-hidden />{" "}
            <span className="sm:hidden">{t("documents.json")}</span>
            <span className="max-sm:hidden">{t("documents.download_json")}</span>
          </Button>
          <Button
            variant="secondary"
            onClick={() => window.print()}
            disabled={!doc}
            aria-label={t("documents.print_save_as_pdf")}
            data-testid="document-print"
            className="sm:mr-auto"
          >
            <Printer className="size-4" aria-hidden />{" "}
            <span className="sm:hidden">{t("documents.print")}</span>
            <span className="max-sm:hidden">{t("documents.print_save_as_pdf")}</span>
          </Button>
          {/* The server writes the PDF on its own: it stays available when the view could not be shown. */}
          <PdfDownloadButton download={() => downloadPdf(summary)} info={info} disabled={!doc && !error} testId="document-pdf" />
        </>
      }
    >
      {doc ? (
        <DocumentBody doc={doc} />
      ) : error ? (
        // The month in progress is no failure: it says so, and what can be done meanwhile.
        <Alert
          tone={summary.provisional ? "info" : "error"}
          title={t(summary.provisional ? "documents.still_open" : "documents.could_not_open_this_document")}
        >
          {summary.provisional ? t("documents.still_open_body") : describeError(error)}{" "}
          <Button variant="ghost" size="sm" onClick={() => setRound((n) => n + 1)}>
            {t("documents.try_again")}
          </Button>
        </Alert>
      ) : (
        <div className="space-y-4" aria-busy="true">
          {/* The API sends the document whole, not in pages, so there is no "page 1 of N" to count. */}
          <p className="flex items-center gap-2 text-sm text-muted">
            <Loader2 className="size-4 animate-spin text-ink" aria-hidden />{" "}{tx("documents.opening", { folio: summary.folio })}
          </p>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}
    </DocumentDialog>
  );
}
