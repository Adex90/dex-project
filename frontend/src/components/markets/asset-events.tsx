"use client";

import { placeholderRef } from "@/lib/motion";
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { ArrowRight, CalendarDays } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { useSignOutOn401 } from "@/hooks/use-sign-out-on-401";
import { api } from "@/lib/api/endpoints";
import { TYPE_LABELS, calendarPath, eventsFor, parseCalendar, whenLabel } from "@/lib/calendar";
import { formatAmount } from "@/lib/decimal";
import type { CorporateEvent } from "@/types/calendar";

/*
 * Upcoming dates: an asset's next corporate events on its page (roadmap item
 * 12), from the same calendar as /dashboard/calendar (GET
 * /api/v1/market/corporate-events), with the link to the whole calendar.
 * Nothing scheduled says so; a calendar that cannot be read leaves only the
 * link: the asset's page does not depend on it.
 */

const SHOWN = 3;

type State = { status: "loading" } | { status: "ready"; events: CorporateEvent[]; today: string } | { status: "error" };

export function AssetEventsCard({ ticker, token, className }: { ticker: string; token: string; className?: string }) {
  const titleId = useId();
  const signOutOn401 = useSignOutOn401();
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    api
      .corporateEvents(token, "ALL", controller.signal)
      .catch(signOutOn401)
      .then((body) => {
        const calendar = parseCalendar(body);
        if (controller.signal.aborted) return;
        setState(
          calendar
            ? { status: "ready", events: eventsFor(calendar.events, ticker, SHOWN), today: calendar.from }
            : { status: "error" },
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: "error" });
      });
    return () => controller.abort();
  }, [token, ticker, signOutOn401]);

  return (
    <section
      aria-labelledby={titleId}
      className={cx("mt-4 border border-border bg-surface sm:mt-6", className)}
      data-testid="asset-events"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            className="grid size-9 shrink-0 place-items-center border border-control bg-surface-2 text-synthetic-yellow"
          >
            <CalendarDays className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 id={titleId} className="text-base font-semibold tracking-tight text-ink">
              Upcoming dates
            </h3>
            <p className="text-xs text-muted">Reports, maturities, dividends and coupons of {ticker}.</p>
          </div>
        </div>
        <Link
          href={calendarPath()}
          className="inline-flex h-9 items-center gap-2 border border-border px-3 text-[11px] font-semibold tracking-[0.18em] text-ink-2 uppercase transition-colors hover:border-control hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          data-testid="asset-calendar-link"
        >
          Corporate calendar <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      </header>
      {state.status === "loading" ? (
        <div ref={placeholderRef} className="h-16 skeleton" aria-busy="true" />
      ) : state.status === "error" ? (
        <p className="px-5 py-4 text-sm text-muted">The dates could not be loaded. The full calendar has them.</p>
      ) : state.events.length === 0 ? (
        <p className="px-5 py-4 text-sm text-muted" data-testid="asset-events-empty">
          Nothing scheduled for {ticker} in the next six months.
        </p>
      ) : (
        <ol className="divide-y divide-border">
          {state.events.map((event) => (
            <li
              key={event.id}
              className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-3 px-5 py-3"
              data-testid="asset-event"
              data-type={event.type}
              data-date={event.date}
            >
              <div>
                <p className="font-mono text-sm font-semibold text-ink tabular-nums">{event.date}</p>
                <p className="text-[11px] text-muted">{whenLabel(event.date, state.today)}</p>
              </div>
              <div className="min-w-0">
                <p className="text-[10px] font-semibold tracking-[0.12em] text-synthetic-yellow uppercase">
                  {TYPE_LABELS[event.type]} · {event.confirmed ? "Confirmed" : "Estimated"}
                </p>
                <p className="mt-0.5 text-sm font-semibold break-words text-ink">{event.title}</p>
                {event.estimated_amount_mxn !== null ? (
                  <p className="mt-0.5 font-mono text-xs text-ink-2 tabular-nums">
                    Est. ${formatAmount(event.estimated_amount_mxn, 2)} MXN
                  </p>
                ) : event.estimated_yield_pct !== null ? (
                  <p className="mt-0.5 font-mono text-xs text-ink-2 tabular-nums">
                    {formatAmount(event.estimated_yield_pct, 2)}% a year
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
