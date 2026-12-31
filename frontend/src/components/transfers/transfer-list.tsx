"use client";

import { useId } from "react";
import Link from "next/link";
import { MessageSquareText } from "lucide-react";

import { ClarificationStatusBadge, TransferStatusBadge } from "@/components/transfers/transfer-parts";
import { DataTable, Flow, type Column } from "@/components/ui/data";
import { cx } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { KIND_LABELS, transferTitle, formatTransferTime } from "@/lib/transfers";
import { useTransfersStore } from "@/store/transfers";
import type { TrackedTransfer } from "@/types/transfers";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The client's SPEI transfers, in and out, newest first: what each one was,
 * where it is (Processing, Settled, Returned) and its tracking key. A row
 * opens the transfer in the inspector (transfer-inspector.tsx): its steps,
 * its Banxico CEP and the clarification form.
 *
 * Pages of 25 with "Load more"; the first page reloads whenever the vault
 * moves, so a deposit that arrives or a withdrawal that settles shows at once
 * without losing the older pages already shown.
 */

export const QUIET_BUTTON = cx(
  "inline-flex h-10 items-center gap-1.5 border border-border px-4",
  "text-[11px] font-semibold tracking-[0.18em] text-muted uppercase transition-colors",
  "hover:border-control hover:text-synthetic-yellow disabled:cursor-wait disabled:opacity-60",
  "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none",
);

/** A section of the page: hairlines inside it, no box around it. */
export const CARD = "min-w-0 bg-surface";

export function TransferList({
  onOpen,
  onRetry,
  onLoadMore,
  openId,
}: {
  onOpen: (transferId: string) => void;
  onRetry: () => void;
  onLoadMore: () => void;
  /** The transfer open in the inspector, marked in the list. */
  openId: string | null;
}) {
  const titleId = useId();
  const transfers = useTransfersStore((s) => s.transfers);
  const cursor = useTransfersStore((s) => s.cursor);
  const status = useTransfersStore((s) => s.status);
  const loadingMore = useTransfersStore((s) => s.loadingMore);
  const error = useTransfersStore((s) => s.error);

  if (transfers.length === 0 && (status === "idle" || status === "loading")) return <ListSkeleton />;
  if (transfers.length === 0 && status === "error") {
    return (
      <section className={cx(CARD, "px-5 py-4 sm:px-6")} data-testid="transfers-error">
        <p role="alert" className="text-sm text-danger">
          {tx("transfers.could_not_load_your_transfers", { error: describeError(error) })}
        </p>
        <button type="button" onClick={onRetry} className={cx(QUIET_BUTTON, "mt-3")}>
          {t("transfers.retry")}
        </button>
      </section>
    );
  }

  return (
    <section aria-labelledby={titleId} className={CARD} data-testid="transfers-list">
      <header className="border-b border-border px-5 py-3 sm:px-6">
        {/* The tab above already says "SPEI transfers": the heading is for screen readers. */}
        <h3 id={titleId} className="sr-only">
          {t("transfers.spei_transfers")}
        </h3>
        <p className="text-xs text-muted">{t("transfers.deposits_withdrawals_and_payments_newest_first")}</p>
      </header>

      <DataTable
        caption={t("transfers.spei_transfers")}
        columns={columns}
        rows={transfers}
        rowKey={(transfer) => transfer.transfer_id}
        onRowClick={(transfer) => onOpen(transfer.transfer_id)}
        rowProps={(transfer) => ({
          "data-testid": "transfer-row",
          "data-transfer-id": transfer.transfer_id,
          "data-direction": transfer.direction,
          "data-status": transfer.status,
          "aria-haspopup": "dialog",
          "aria-current": transfer.transfer_id === openId ? "true" : undefined,
        })}
        fits="xl"
        minWidth="44rem"
        empty={
          
        <div className="flex flex-col items-start gap-3 px-5 py-6 sm:px-6" data-testid="transfers-empty">
          <p className="text-sm text-ink-2">
            {t("transfers.no_spei_transfers_yet_deposits_to")}
          </p>
          <Link href="/dashboard/account" className={QUIET_BUTTON}>
            {t("transfers.go_to_your_account")}
          </Link>
        </div>
        }
      />

      {transfers.length > 0 ? (
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3 sm:px-6">
          {error !== null ? (
            <p role="alert" className="text-xs text-danger">
              {tx("transfers.some_transfers_could_not_be_loaded", { error: describeError(error) })}
            </p>
          ) : (
            <p className="text-xs text-muted" data-testid="transfers-shown">
              {cursor === null
                ? t("transfers.that_s_all_of_them", { length: transfers.length, choice: transfers.length === 1 ? t("transfers.transfer_word") : t("transfers.transfers_word") })
                : t("transfers.showing_the_latest", { length: transfers.length })}
            </p>
          )}
          {cursor !== null ? (
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loadingMore}
              className={QUIET_BUTTON}
              data-testid="transfers-more"
            >
              {loadingMore ? t("transfers.loading") : t("transfers.load_more")}
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------------ */

const incoming = (transfer: TrackedTransfer) => transfer.direction === "incoming";

const columns: Column<TrackedTransfer>[] = [
  {
    key: "date",
    header: t("account.ledger.date"),
    width: "9.5rem",
    cell: (transfer) => <span className="tabular-nums">{formatTransferTime(transfer.initiated_at)}</span>,
  },
  {
    key: "concept",
    header: t("account.ledger.concept"),
    stack: "primary",
    cell: (transfer) => (
      <span className="block min-w-0">
        <span className="block font-medium break-words whitespace-normal text-ink" data-testid="transfer-title">
          {transferTitle(transfer)}
        </span>
        {transfer.simulated ? (
          <span className="mt-0.5 inline-block border border-control px-1.5 text-[10px] font-semibold tracking-[0.14em] text-muted uppercase" data-testid="transfer-demo">
            {t("transfers.demo_tag")}
          </span>
        ) : null}
        <span className="block text-xs text-muted max-sm:hidden">{KIND_LABELS[transfer.kind]}</span>
      </span>
    ),
  },
  {
    key: "key",
    header: t("transfers.tracking_key"),
    width: "15rem",
    mono: true,
    // On a phone the key has a line of its own, whole: banks need every character.
    stack: "tail",
    cell: (transfer) => (
      <span className="block truncate text-[11px] tracking-wide text-muted max-sm:break-all max-sm:whitespace-normal" data-testid="transfer-key">
        {transfer.tracking_key}
      </span>
    ),
  },
  {
    key: "status",
    header: t("account.ledger.status"),
    width: "11rem",
    cell: (transfer) => (
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <TransferStatusBadge transfer={transfer} />
        {transfer.clarification ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted" data-testid="transfer-clarification">
            <MessageSquareText className="size-3.5" aria-hidden />
            <span className="sr-only">{t("transfers.clarification_2")}</span>#{transfer.clarification.number}
            <ClarificationStatusBadge status={transfer.clarification.status} />
          </span>
        ) : null}
      </span>
    ),
    live: true,
  },
  {
    key: "amount",
    header: t("account.ledger.amount"),
    unit: "MXN",
    width: "10rem",
    numeric: true,
    stack: "amount",
    // A transfer that came back moved no money in the end: no sign.
    cell: (transfer) => (
      <Flow
        value={transfer.amount}
        direction={transfer.status === "returned" ? "none" : incoming(transfer) ? "in" : "out"}
        className={transfer.status === "returned" ? "text-muted" : undefined}
      />
    ),
    live: true,
  },
];

function ListSkeleton() {
  return (
    <div className={CARD} data-testid="transfers-loading">
      <span className="sr-only" role="status">
        {t("transfers.loading_your_transfers")}
      </span>
      <DataTable caption={t("transfers.spei_transfers")} columns={columns} rows={null} rowKey={(row) => row.transfer_id} minWidth="55rem" />
    </div>
  );
}
