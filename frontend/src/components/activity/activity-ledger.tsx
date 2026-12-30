"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CandlestickChart,
  DollarSign,
  Gem,
  Landmark,
  PiggyBank,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { useRouter } from "next/navigation";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  FILTER_LABELS,
  countFor,
  entryDetail,
  entryLinks,
  entryTime,
  entryTitle,
  groupByDay,
  signedAmount,
  signedNet,
  totalFor,
} from "@/lib/activity";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { formatAmount } from "@/lib/decimal";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useActivityStore, type ActivityFetcher } from "@/store/activity";
import { useAuthStore } from "@/store/auth";
import { useVaultStore } from "@/store/vault";
import { ACTIVITY_FILTERS, type ActivityCategory, type ActivityEntry, type ActivityFilter } from "@/types/activity";
import { t } from "@/lib/i18n";
import { LOCALE } from "@/lib/i18n/format";

/*
 * The activity ledger: every money movement of the vault, newest first, as
 * a terminal-style book.
 *
 * - The totals of the active filter (in, out, net and how many), from the
 *   same snapshot as the list, and the filter pills with their counts.
 * - A heading per day with its net; each line its time, what it was, who or
 *   what (the counterparty and their bank, the asset at its price, the
 *   contract), the exact signed amount in MXN, and its links: the transfer
 *   in the tracker, the trade confirmation and the asset, the fixed-term.
 * - When the vault moves, the first page reloads by itself; deeper in the
 *   list a bar offers to refresh instead of jumping back to the top.
 */

const ICONS: Readonly<Record<ActivityCategory, LucideIcon>> = {
  DEPOSITS: ArrowDownLeft,
  WITHDRAWALS: ArrowUpRight,
  TRADES: CandlestickChart,
  YIELD: PiggyBank,
};

const AS_OF = new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The store's fetcher, bound to the session's token. */
function useActivityFetcher(): ActivityFetcher {
  const { token } = useDashboard();
  return useCallback(
    (filter: ActivityFilter, cursor: string | null, signal: AbortSignal) => api.activity(token, filter, cursor, signal),
    [token],
  );
}

export function ActivityLedger() {
  const router = useRouter();
  const fetchPage = useActivityFetcher();
  const entries = useActivityStore((s) => s.entries);
  const totals = useActivityStore((s) => s.totals);
  const filter = useActivityStore((s) => s.filter);
  const status = useActivityStore((s) => s.status);
  const error = useActivityStore((s) => s.error);
  const cursor = useActivityStore((s) => s.cursor);
  const loadingMore = useActivityStore((s) => s.loadingMore);
  const stale = useActivityStore((s) => s.stale);
  const asOf = useActivityStore((s) => s.asOf);
  // The vault's version (the WebSocket's `seq`): it rises only when the account changes.
  const vaultSeq = useVaultStore((s) => s.lastSeq);
  const seenSeq = useRef(vaultSeq);

  // A session that ended while reading: back to sign in.
  useEffect(() => {
    if (error instanceof ApiError && error.isUnauthorized) {
      useAuthStore.getState().expire();
      router.replace(EXPIRED_LOGIN_PATH);
    }
  }, [error, router]);

  useEffect(() => {
    void useActivityStore.getState().load(fetchPage);
  }, [fetchPage]);

  // The vault moved (a deposit, a trade, a SPEI step): a higher version than the
  // last one seen. The first version the socket delivers is only the baseline,
  // and a resync repeats the version: neither is a move.
  useEffect(() => {
    if (vaultSeq === null) return;
    const before = seenSeq.current;
    seenSeq.current = vaultSeq;
    if (before !== null && vaultSeq > before) void useActivityStore.getState().vaultMoved(fetchPage);
  }, [vaultSeq, fetchPage]);

  const groups = useMemo(() => groupByDay(entries), [entries]);
  const shown = totals ? totalFor(totals, filter) : null;

  return (
    <div className="space-y-4">
      {shown ? (
        <dl
          className="grid grid-cols-2 gap-px border border-border bg-border sm:grid-cols-4"
          data-testid="activity-totals"
        >
          <Figure label={t("inbox.in")} value={`+$${formatAmount(shown.inflow, 2)}`} accent />
          <Figure label={t("inbox.out")} value={`−$${formatAmount(shown.outflow, 2)}`} />
          <Figure label={t("inbox.net")} value={signedNet(shown.net)} testId="activity-net" />
          <Figure
            label={t("inbox.movements")}
            value={String(shown.count)}
            hint={asOf ? t("inbox.as_of", { value: AS_OF.format(new Date(asOf)) }) : undefined}
          />
        </dl>
      ) : null}

      <div className="flex flex-wrap gap-2" role="group" aria-label={t("inbox.filter_activity")}>
        {ACTIVITY_FILTERS.filter(
          (f) => f !== "YIELD" || MODULOS_PROTOTIPO || (totals !== null && countFor(totals, f) > 0),
        ).map((f) => {
          const active = f === filter;
          return (
            <button
              key={f}
              type="button"
              aria-pressed={active}
              data-testid="activity-filter"
              data-filter={f}
              onClick={() => void useActivityStore.getState().load(fetchPage, f)}
              className={cx(
                "inline-flex h-9 items-center gap-2 border px-3 text-xs font-semibold tracking-wide uppercase transition-colors",
                "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
                active
                  ? "border-synthetic-yellow bg-synthetic-yellow text-black"
                  : "border-border bg-surface text-ink-2 hover:border-border-strong hover:text-ink",
              )}
            >
              {FILTER_LABELS[f]}
              {totals ? (
                <span className={cx("font-mono tabular-nums", active ? "text-black/70" : "text-muted")}>
                  {countFor(totals, f)}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {stale ? (
        <div
          className="flex items-center justify-between gap-3 border border-synthetic-yellow/60 bg-synthetic-yellow/10 px-3 py-2"
          role="status"
        >
          <p className="text-xs font-semibold text-ink">{t("inbox.new_activity_since_this_list_loaded")}</p>
          <Button size="sm" variant="secondary" onClick={() => void useActivityStore.getState().load(fetchPage)}>
            <RefreshCw className="size-3.5" aria-hidden />{" "}{t("inbox.refresh")}
          </Button>
        </div>
      ) : null}

      {error && status === "error" ? (
        <Alert tone="error" title={t("inbox.could_not_load_your_activity")}>
          {describeError(error)}{" "}
          <Button variant="ghost" size="sm" onClick={() => void useActivityStore.getState().load(fetchPage)}>
            {t("inbox.retry")}
          </Button>
        </Alert>
      ) : null}
      {error && status === "ready" ? <Alert tone="warning">{describeError(error)}</Alert> : null}

      {status === "loading" || status === "idle" ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      ) : status === "ready" && entries.length === 0 ? (
        <p
          className="border border-dashed border-border-strong px-4 py-10 text-center text-sm text-muted"
          data-testid="activity-empty"
        >
          {filter === "ALL"
            ? t("inbox.no_movements_yet_your_deposits_trades")
            : t("inbox.no_yet", { toLowerCase: FILTER_LABELS[filter].toLowerCase() })}
        </p>
      ) : (
        <div className="border border-border bg-surface" data-testid="activity-ledger">
          {groups.map((g) => (
            <section key={g.day} aria-labelledby={`day-${g.day}`}>
              <header className="sticky top-16 z-10 flex items-center justify-between gap-3 border-b border-border bg-bg/95 px-4 py-2 backdrop-blur-sm sm:px-5">
                <h3
                  id={`day-${g.day}`}
                  className="text-[11px] font-semibold tracking-[0.2em] text-synthetic-yellow uppercase"
                >
                  {g.title}
                </h3>
                <span className="font-mono text-[11px] text-muted tabular-nums" data-testid="activity-day-net">
                  {signedNet(g.net)}
                </span>
              </header>
              <ol className="divide-y divide-border">
                {g.entries.map((e) => (
                  <Row key={e.id} entry={e} />
                ))}
              </ol>
            </section>
          ))}
          {cursor !== null ? (
            <div className="border-t border-border p-3 text-center">
              <Button
                variant="secondary"
                onClick={() => void useActivityStore.getState().loadMore(fetchPage)}
                loading={loadingMore}
                data-testid="activity-more"
              >
                {t("inbox.load_older_movements")}
              </Button>
            </div>
          ) : (
            <p className="border-t border-border px-4 py-3 text-center text-[11px] tracking-[0.2em] text-muted uppercase">
              {t("inbox.beginning_of_your_activity")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Figure({
  label,
  value,
  hint,
  accent = false,
  testId,
}: {
  label: string;
  value: string;
  hint?: string;
  accent?: boolean;
  testId?: string;
}) {
  return (
    <div className="min-w-0 bg-surface px-4 py-3">
      <dt className="text-[10px] font-semibold tracking-[0.2em] text-muted uppercase">{label}</dt>
      <dd
        className={cx(
          "mt-1 truncate font-mono text-base font-semibold tabular-nums",
          accent ? "text-synthetic-yellow" : "text-ink",
        )}
        data-testid={testId}
      >
        {value}
      </dd>
      {hint ? <dd className="mt-0.5 text-[11px] text-muted">{hint}</dd> : null}
    </div>
  );
}

function Row({ entry: e }: { entry: ActivityEntry }) {
  const Icon =
    e.kind === "TRANSFER_IN" || e.kind === "TRANSFER_OUT"
      ? Landmark
      : e.kind === "FX_TO_USD" || e.kind === "FX_TO_MXN"
        ? DollarSign
        : e.kind === "GOLD_BUY" || e.kind === "GOLD_SELL"
          ? Gem
          : ICONS[e.category];
  const links = entryLinks(e);
  const detail = entryDetail(e);
  return (
    <li
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[3.5rem_auto_minmax(0,1fr)_auto] sm:px-5"
      data-testid="activity-row"
      data-kind={e.kind}
      data-direction={e.direction}
      data-id={e.id}
    >
      <span className="hidden pt-0.5 font-mono text-xs text-muted tabular-nums sm:block">
        {entryTime(e.occurred_at)}
      </span>
      <span
        aria-hidden
        className={cx(
          "mt-0.5 grid size-7 shrink-0 place-items-center border",
          e.direction === "in" ? "border-synthetic-yellow/50 text-synthetic-yellow" : "border-border text-ink-2",
        )}
      >
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">
          {entryTitle(e)}
          <span className="ml-2 font-mono text-[11px] font-normal text-muted tabular-nums sm:hidden">
            {entryTime(e.occurred_at)}
          </span>
        </p>
        {detail ? <p className="mt-0.5 text-xs break-words text-ink-2">{detail}</p> : null}
        {links.length > 0 ? (
          <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {links.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className="text-[11px] font-semibold tracking-wide text-synthetic-yellow uppercase underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                data-testid="activity-link"
              >
                {l.label}
              </Link>
            ))}
          </p>
        ) : null}
      </div>
      <span
        className={cx(
          "pt-0.5 text-right font-mono text-sm font-semibold whitespace-nowrap tabular-nums",
          e.direction === "in" ? "text-synthetic-yellow" : "text-ink",
        )}
        data-testid="activity-amount"
      >
        {signedAmount(e)}
        <span className="ml-1 text-[10px] font-normal text-muted">MXN</span>
      </span>
    </li>
  );
}
