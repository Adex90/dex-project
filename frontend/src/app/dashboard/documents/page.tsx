"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

import { DocumentViewer } from "@/components/documents/document-viewer";
import type { SavedPdf } from "@/components/documents/pdf-download-button";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { Money, truncateHash } from "@/components/ui/data";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { SegmentedControl, type SegmentOption } from "@/components/ui/segmented-control";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  DOCUMENTS_PATH,
  documentDate,
  periodLabel,
  byFiscalPeriod,
  filterDocuments,
  isDocumentId,
  parseDocument,
  parseDocumentList,
  type InboxFilter,
} from "@/lib/documents";
import { saveFile } from "@/lib/download";
import { readPdf } from "@/lib/pdf";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { DocumentList, DocumentSummary, FinancialDocument } from "@/types/documents";
import { t } from "@/lib/i18n";

const UNREADABLE_LIST = t("documents.your_documents_could_not_be_read");
const UNREADABLE_DOCUMENT = t("documents.this_document_could_not_be_read");
const NOT_AVAILABLE = t("documents.this_document_is_not_available");
const UNREADABLE_PDF = t("documents.the_pdf_could_not_be_read");

/*
 * Documents (roadmap item 24): the client's inbox of account statements and
 * trade confirmations.
 *
 * - Every executed order has a trade confirmation, and every month with
 *   activity an account statement. The server derives both from the
 *   hash-chained ledgers, so an issued document never changes: its reference
 *   hash proves it. The month in progress is marked "In progress" until it
 *   closes.
 * - A row opens the viewer (components/documents/document-viewer.tsx): the
 *   exact figures, the zero-commission breakdown and the reserve seal, to
 *   download as the server's sealed PDF or as JSON, or to print. `?id=`
 *   opens one directly.
 *
 * Layout: rows stacked on phones; from md, a table of date, document,
 * reference and amount.
 */
export default function DocumentsPage() {
  const router = useRouter();
  const { token } = useDashboard();
  const [list, setList] = useState<DocumentList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [open, setOpen] = useState<DocumentSummary | null>(null);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const parsed = parseDocumentList(await api.documents(token, signal));
        if (!parsed) throw new Error(UNREADABLE_LIST);
        setList(parsed);
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          endSession();
          return;
        }
        setLoadError(describeError(error));
      } finally {
        setLoading(false);
      }
    },
    [token, endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // `?id=` opens that document once the inbox has loaded.
  useEffect(() => {
    if (!list) return;
    const id = new URLSearchParams(window.location.search).get("id");
    if (!id || !isDocumentId(id)) return;
    const found = list.documents.find((d) => d.id === id);
    if (found) setOpen((current) => current ?? found);
  }, [list]);

  const loadDocument = useCallback(
    async (id: string, signal: AbortSignal): Promise<FinancialDocument> => {
      try {
        const parsed = parseDocument(await api.document(token, id, signal));
        if (!parsed || parsed.id !== id) throw new Error(UNREADABLE_DOCUMENT);
        return parsed;
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        if (error instanceof ApiError && error.status === 404) throw new Error(NOT_AVAILABLE);
        throw error;
      }
    },
    [token, endSession],
  );

  /** The server's PDF of a document: checked, then saved under the server's name. */
  const pdfInfo = useCallback((id: string, signal: AbortSignal) => api.documentPdfInfo(token, id, signal), [token]);

  const downloadPdf = useCallback(
    async (summary: DocumentSummary): Promise<SavedPdf> => {
      try {
        const pdf = readPdf(await api.documentPdf(token, summary.id), `synthetic-capital-${summary.folio}.pdf`);
        if (!pdf) throw new Error(UNREADABLE_PDF);
        saveFile(pdf.name, pdf.bytes, "application/pdf");
        return { name: pdf.name, digest: pdf.digest, bytes: pdf.bytes.byteLength };
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        if (error instanceof ApiError && error.status === 404) throw new Error(NOT_AVAILABLE);
        throw new Error(describeError(error));
      }
    },
    [token, endSession],
  );

  const openDocument = useCallback(
    (summary: DocumentSummary) => {
      setOpen(summary);
      router.replace(`${DOCUMENTS_PATH}?id=${encodeURIComponent(summary.id)}`, { scroll: false });
    },
    [router],
  );

  const closeDocument = useCallback(() => {
    setOpen(null);
    router.replace(DOCUMENTS_PATH, { scroll: false });
  }, [router]);

  const counts = useMemo(() => {
    const documents = list?.documents ?? [];
    return {
      all: documents.length,
      account_statement: documents.filter((d) => d.kind === "account_statement").length,
      trade_confirmation: documents.filter((d) => d.kind === "trade_confirmation").length,
    };
  }, [list]);
  const options: SegmentOption<InboxFilter>[] = [
    { value: "all", label: t("documents.filter_all", { n: counts.all }) },
    {
      value: "account_statement",
      label: t("documents.filter_statements", { n: counts.account_statement }),
      shortLabel: t("documents.filter_statements_short", { n: counts.account_statement }),
    },
    { value: "trade_confirmation", label: t("documents.filter_confirmations", { n: counts.trade_confirmation }) },
  ];
  const shown = list ? filterDocuments(list.documents, filter) : null;

  return (
    <div className="space-y-6" data-testid="documents-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("documents.document_inbox")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("documents.statements_and_trade_confirmations")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {t("documents.a_confirmation_for_every_executed_order")}
        </p>
      </div>

      {loadError ? (
        <Alert tone="error" title={t("documents.could_not_load_your_documents")}>
          {loadError}{" "}
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            {t("documents.retry")}
          </Button>
        </Alert>
      ) : null}

      <section className="bg-surface" aria-labelledby="inbox-title">
        {/* Below a desktop the filter has a line of its own, the whole width; refresh stays by the title. */}
        <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-rule px-4 py-3 sm:px-5 lg:flex">
          <h3 id="inbox-title" className="text-sm font-semibold text-ink lg:mr-auto">
            {t("documents.inbox")}
          </h3>
          <SegmentedControl
            legend={t("documents.show")}
            options={options}
            value={filter}
            onChange={setFilter}
            className="min-w-0 max-lg:order-3 max-lg:col-span-2 lg:w-[30rem]"
            testId="documents-filter"
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            aria-label={t("documents.refresh_documents")}
            className="h-10 shrink-0"
          >
            <RefreshCw className={cx("size-4", loading && "animate-spin")} aria-hidden />
          </Button>
        </header>

        {shown === null ? (
          <div className="divide-y divide-rule px-4 sm:px-5" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="py-3">
                <Skeleton className="h-10 w-full" />
              </div>
            ))}
          </div>
        ) : shown.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted" data-testid="documents-empty">
            {filter === "trade_confirmation"
              ? t("documents.no_trade_confirmations_yet_each_executed")
              : filter === "account_statement"
                ? t("documents.no_statements_yet_your_first_one")
                : t("documents.no_documents_yet_your_first_statement")}
          </p>
        ) : (
          // An editorial list: fiscal year, then month, newest first.
          <div data-testid="documents-list">
            {byFiscalPeriod(shown).map(({ year, months }) => (
              <section key={year} aria-labelledby={`documents-${year}`}>
                <h4 id={`documents-${year}`} className="px-4 pt-5 pb-1 text-2xl font-light tracking-tight text-ink tabular-nums sm:px-5">
                  {year}
                </h4>
                {months.map(({ period, documents }) => (
                  <section key={period} aria-labelledby={`documents-${period}`} className="px-4 sm:px-5">
                    <h5 id={`documents-${period}`} className="border-b border-rule pt-3 pb-1.5 text-[11px] font-semibold tracking-[0.14em] text-muted uppercase">
                      {periodLabel(period)}
                    </h5>
                    <ul className="divide-y divide-rule">
                      {documents.map((d) => (
                        <li key={d.id}>
                          <DocumentRow summary={d} onOpen={() => openDocument(d)} />
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </section>
            ))}
          </div>
        )}

        {list?.truncated ? (
          <p className="border-t border-border px-5 py-3 text-xs text-muted">
            {t("documents.showing_your_latest_trade_confirmations_earlier")}
          </p>
        ) : null}
      </section>

      {open ? (
        <DocumentViewer
          key={open.id}
          summary={open}
          load={loadDocument}
          downloadPdf={downloadPdf}
          pdfInfo={pdfInfo}
          onClose={closeDocument}
        />
      ) : null}
    </div>
  );
}

function DocumentRow({ summary, onOpen }: { summary: DocumentSummary; onOpen: () => void }) {
  const statement = summary.kind === "account_statement";
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group grid w-full items-baseline gap-x-4 gap-y-1 py-3 sm:grid-cols-[minmax(0,1fr)_auto] text-left transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none focus-visible:ring-inset"
      data-testid="document-row"
      data-kind={summary.kind}
      data-id={summary.id}
      aria-label={t("documents.open", { title: summary.title, folio: summary.folio })}
    >
      <span className="min-w-0">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-ink">{summary.title}</span>
          {summary.provisional ? (
            <span className="shrink-0 text-[11px] font-semibold tracking-[0.08em] text-muted uppercase">{t("documents.in_progress")}</span>
          ) : null}
        </span>
        <span className="block text-xs text-muted">
          {statement ? t("documents.account_statement") : t("documents.trade_confirmation")} ·{" "}
          {t("documents.issued", { date: documentDate(summary.date) })}
        </span>
        <span className="block font-mono text-[11px] break-words text-muted sm:truncate" title={summary.reference}>
          {summary.folio} · SHA-256 {truncateHash(summary.reference, 8, 6)}
        </span>
      </span>

      <span className="sm:text-right">
        <Money value={summary.amount} className="text-sm font-semibold text-ink" />
        <span className="block text-[10px] text-muted">{statement ? t("documents.closing_balance") : t("documents.order_amount")}</span>
      </span>
    </button>
  );
}
