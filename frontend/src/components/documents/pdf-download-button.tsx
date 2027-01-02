"use client";

import { useState } from "react";
import { FileDown } from "lucide-react";

import { Button } from "@/components/ui/primitives";
import { shortDigest } from "@/lib/pdf";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/** What a download saved: its name and the digest of the JSON document it renders. */
export interface SavedPdf {
  name: string;
  digest: string | null;
  /** The file's size in bytes. */
  bytes: number;
}

/** "42 KB" or "1.3 MB". */
function fileSize(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/*
 * "Download PDF": the server-generated copy of a document (the Document
 * Inbox's statements and confirmations, the Tax Center's Constancia), black
 * on white, with exact figures, the SHA-256 of the document and the Proof of
 * Reserve seal printed on it. Sits in a dialog's footer next to the print and
 * JSON actions; after a download it says what was saved, or why not.
 */
export function PdfDownloadButton({
  download,
  info = null,
  disabled = false,
  testId,
}: {
  /** The PDF's size and pages, shown before downloading. */
  info?: { bytes: number; pages: number | null } | null;
  /** Fetches, checks and saves the PDF; rejects with the message to show. */
  download: () => Promise<SavedPdf>;
  disabled?: boolean;
  testId: string;
}) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<SavedPdf | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setSaved(null);
    setError(null);
    try {
      setSaved(await download());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("documents.the_pdf_could_not_be_downloaded"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error ? (
        <p role="alert" className="min-w-0 text-xs text-danger max-sm:col-span-2 [footer_&]:sm:order-first [footer_&]:sm:basis-full [footer_&]:sm:text-right" data-testid={`${testId}-error`}>
          {error}
        </p>
      ) : saved ? (
        <p
          role="status"
          className="min-w-0 truncate text-xs text-muted max-sm:col-span-2 [footer_&]:sm:order-first [footer_&]:sm:basis-full [footer_&]:sm:text-right"
          data-testid={`${testId}-saved`}
          data-digest={saved.digest ?? ""}
          title={saved.digest ? t("documents.sha_256_of_the_document", { digest: saved.digest }) : undefined}
        >
          {tx("documents.saved", { name: saved.name })}
          {" · "}
          {fileSize(saved.bytes)}
          {saved.digest ? <span className="font-mono">{" "}{tx("documents.sha_256", { digest: shortDigest(saved.digest) })}</span> : null}
        </p>
      ) : info ? (
        <p className="text-xs text-muted tabular-nums max-sm:col-span-2 [footer_&]:sm:order-first [footer_&]:sm:basis-full [footer_&]:sm:text-right" data-testid={`${testId}-info`}>
          {info.pages === null
            ? t("documents.pdf_size", { size: fileSize(info.bytes) })
            : t(info.pages === 1 ? "documents.pdf_one_page" : "documents.pdf_pages", { pages: info.pages, size: fileSize(info.bytes) })}
        </p>
      ) : null}
      {/* In a phone's footer grid, the PDF is the whole first row. */}
      <Button onClick={() => void run()} loading={busy} disabled={disabled} className="max-sm:order-first max-sm:col-span-2" data-testid={testId}>
        <FileDown className="size-4" aria-hidden />{" "}{t("documents.download_pdf")}
      </Button>
    </>
  );
}
