"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, CalendarDays, RefreshCw } from "lucide-react";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { tabFor, useNavOrigin } from "@/components/layout/navigation";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { SegmentedControl, type SegmentOption } from "@/components/ui/segmented-control";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  SCOPE_LABELS,
  TYPE_LABELS,
  calendarPath,
  countByType,
  groupByMonth,
  parseCalendar,
  scopeFromQuery,
  whenLabel,
} from "@/lib/calendar";
import { formatAmount } from "@/lib/decimal";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import {
  CALENDAR_SCOPES,
  EVENT_TYPES,
  type CalendarScope,
  type CorporateCalendar,
  type CorporateEvent,
  type CorporateEventType,
} from "@/types/calendar";
import { t } from "@/lib/i18n";

/*
 * Corporate calendar: /dashboard/calendar (roadmap item 12). The market's
 * upcoming dates in one chronological, terminal-style list: quarterly
 * reports, maturities, dividends and coupons of the assets on offer, and the
 * client's own fixed-term maturities with what each returns.
 *
 * - "All market" or "My portfolio & watchlist" (what the client holds or
 *   watches, and their fixed terms), as the API filters it. The address
 *   keeps the choice (`?scope=MY_PORTFOLIO`), as the Orders page keeps its
 *   tab: a link can open either.
 * - Months, then days, each event with its type badge, its asset (a link to
 *   its page), whether the date is confirmed or estimated, and its estimate:
 *   a yield, or an amount.
 * - Opens from Discover and from each asset, and belongs to the tab that
 *   opened it: its Back link returns there.
 */

const SCOPES: readonly SegmentOption<CalendarScope>[] = CALENDAR_SCOPES.map((value) => ({
  value,
  label: SCOPE_LABELS[value],
}));

const TYPE_BADGE: Readonly<Record<CorporateEventType, string>> = {
  DIVIDEND: "border-synthetic-yellow bg-synthetic-yellow text-black",
  QUARTERLY_REPORT: "border-ink-2 text-ink",
  MATURITY: "border-synthetic-yellow/70 text-synthetic-yellow",
  COUPON: "border-border-strong bg-surface-2 text-ink-2",
};

export default function CalendarPage() {
  const router = useRouter();
  const { token } = useDashboard();
  const back = tabFor(useNavOrigin());
  // Null until the address is read: no request for the other scope first.
  const [scope, setScope] = useState<CalendarScope | null>(null);
  const [data, setData] = useState<CorporateCalendar | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);

  const load = useCallback(
    async (wanted: CalendarScope, signal: AbortSignal) => {
      try {
        const parsed = parseCalendar(await api.corporateEvents(token, wanted, signal));
        if (!parsed) throw new Error("The calendar could not be read. Please try again.");
        if (!signal.aborted) {
          setData(parsed);
          setError(null);
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        setError(cause);
      }
    },
    [token, router],
  );

  useEffect(() => {
    setScope(scopeFromQuery(new URLSearchParams(window.location.search).get("scope")));
  }, []);

  useEffect(() => {
    if (scope === null) return;
    const controller = new AbortController();
    void load(scope, controller.signal);
    return () => controller.abort();
  }, [load, scope, round]);

  const choose = (next: CalendarScope) => {
    setScope(next);
    window.history.replaceState(window.history.state, "", calendarPath(next));
  };

  const shown = data?.scope === scope ? data : null;
  const months = useMemo(() => (shown ? groupByMonth(shown.events) : []), [shown]);
  const counts = useMemo(() => (shown ? countByType(shown.events) : null), [shown]);

  return (
    <div className="space-y-6" data-testid="calendar-page">
      <Link
        href={back.href}
        className="inline-flex h-9 items-center gap-2 border border-border px-3 text-[11px] font-semibold tracking-[0.18em] text-ink-2 uppercase transition-colors hover:border-synthetic-yellow/60 hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none"
        data-testid="calendar-back"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {t("shell.back_to", { section: back.label })}
      </Link>
      <header className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          Corporate calendar
        </p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">What is coming up</h2>
        <p className="max-w-2xl text-sm text-muted">
          Earnings, custody attestations, maturities, dividends and coupons of the assets on offer, and the maturities
          of your fixed-term investments, for the next six months.
        </p>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          legend="Show"
          options={SCOPES}
          value={scope ?? "ALL"}
          onChange={choose}
          className="w-full sm:w-96"
          testId="calendar-scope"
        />
        {counts ? (
          <ul className="flex flex-wrap gap-2" aria-label="Events by type" data-testid="calendar-legend">
            {EVENT_TYPES.map((t) => (
              <li key={t} className="flex items-center gap-1.5 text-[11px] text-muted">
                <TypeBadge type={t} />
                <span className="font-mono tabular-nums">{counts[t]}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {error !== null && !shown ? (
        <Alert tone="error" title="Could not load the calendar">
          {describeError(error)}{" "}
          <Button variant="ghost" size="sm" onClick={() => setRound((n) => n + 1)}>
            <RefreshCw className="size-3.5" aria-hidden /> Retry
          </Button>
        </Alert>
      ) : !shown ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      ) : shown.events.length === 0 ? (
        <p
          className="border border-dashed border-border-strong px-4 py-10 text-center text-sm text-muted"
          data-testid="calendar-empty"
        >
          {scope === "MY_PORTFOLIO"
            ? "Nothing coming up for what you hold or watch. Watch an asset to see its dates here."
            : "No events in the next six months."}
        </p>
      ) : (
        <div className="border border-border bg-surface" data-testid="calendar-list">
          {months.map((month) => (
            <section key={month.key} aria-labelledby={`month-${month.key}`}>
              <h3
                id={`month-${month.key}`}
                className="sticky top-16 z-10 border-b border-border bg-bg/95 px-4 py-2 text-[11px] font-semibold tracking-[0.2em] text-synthetic-yellow uppercase backdrop-blur-sm sm:px-5"
              >
                {month.title}
              </h3>
              <ol className="divide-y divide-border">
                {month.days.map((day) => (
                  <li
                    key={day.date}
                    className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 px-4 py-3 sm:grid-cols-[6rem_minmax(0,1fr)] sm:px-5"
                  >
                    <div className="pt-0.5">
                      <p className="font-mono text-sm font-semibold text-ink tabular-nums">{day.label}</p>
                      <p className="text-[11px] text-muted">{whenLabel(day.date, shown.from)}</p>
                    </div>
                    <ul className="space-y-3">
                      {day.events.map((event) => (
                        <EventRow key={event.id} event={event} />
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
            </section>
          ))}
          <p className="flex items-center gap-2 border-t border-border px-4 py-3 text-[11px] text-muted sm:px-5">
            <CalendarDays className="size-3.5" aria-hidden />
            Through {shown.until}. Estimated dates are the issuer&apos;s usual calendar until it confirms them.
          </p>
        </div>
      )}
    </div>
  );
}

function TypeBadge({ type }: { type: CorporateEventType }) {
  return (
    <span
      className={cx(
        "inline-flex h-5 items-center border px-1.5 text-[10px] font-semibold tracking-[0.12em] uppercase",
        TYPE_BADGE[type],
      )}
      data-testid="calendar-type"
      data-type={type}
    >
      {TYPE_LABELS[type]}
    </span>
  );
}

function EventRow({ event }: { event: CorporateEvent }) {
  const estimate =
    event.estimated_amount_mxn !== null
      ? `${event.source === "fixed_term" ? "Returns" : "Est."} $${formatAmount(event.estimated_amount_mxn, 2)} MXN`
      : event.estimated_yield_pct !== null
        ? `${formatAmount(event.estimated_yield_pct, 2)}% a year`
        : null;
  return (
    <li
      className="min-w-0"
      data-testid="calendar-event"
      data-id={event.id}
      data-type={event.type}
      data-source={event.source}
      data-ticker={event.ticker ?? ""}
      data-date={event.date}
    >
      <div className="flex flex-wrap items-center gap-2">
        <TypeBadge type={event.type} />
        {event.ticker ? (
          <Link
            href={`/dashboard/asset/${encodeURIComponent(event.ticker)}`}
            className="font-mono text-xs font-semibold tracking-wide text-synthetic-yellow underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            data-testid="calendar-ticker"
          >
            {event.ticker}
          </Link>
        ) : (
          <Link
            href="/dashboard/invest"
            className="font-mono text-xs font-semibold tracking-wide text-synthetic-yellow underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          >
            Fixed term #{event.contract_folio}
          </Link>
        )}
        <span className={cx("text-[10px] tracking-[0.12em] uppercase", event.confirmed ? "text-ink-2" : "text-muted")}>
          {event.confirmed ? "Confirmed" : "Estimated"}
        </span>
        {event.held || event.watched ? (
          <span className="text-[10px] tracking-[0.12em] text-muted uppercase">
            {event.source === "fixed_term" ? "Yours" : event.held ? "In your portfolio" : "Watching"}
          </span>
        ) : null}
      </div>
      <p className="mt-1 text-sm font-semibold text-ink">{event.title}</p>
      <p className="mt-0.5 text-xs leading-relaxed break-words text-ink-2">{event.detail}</p>
      {estimate ? (
        <p className="mt-1 font-mono text-xs text-synthetic-yellow tabular-nums" data-testid="calendar-estimate">
          {estimate}
        </p>
      ) : null}
    </li>
  );
}
