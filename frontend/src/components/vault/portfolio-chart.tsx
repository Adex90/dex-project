"use client";

import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDownRight, ArrowUpRight, Minus, type LucideIcon } from "lucide-react";

import { RangePicker } from "@/components/charts/range-picker";
import { TrendChart } from "@/components/charts/trend-chart";
import { useBalanceText } from "@/components/ui/discreet";
import { cx } from "@/components/ui/primitives";
import { formatMoney, fromUnits, isZero, toUnits } from "@/lib/decimal";
import { crossfade, snapshot } from "@/lib/motion";
import {
  drawable,
  pointsInRange,
  rangeChange,
  readoutDate,
  type BalancePoint,
  type ChartRangeId,
} from "@/lib/portfolio";
import { formatMexicoCity } from "@/lib/time";
import { signedMoney, signedPercent, type Trend } from "@/lib/vault";
import { t } from "@/lib/i18n";
import { LOCALE } from "@/lib/i18n/format";

/*
 * Portfolio Chart: the trend of the client's balance, drawn in ink. The plot
 * is the shared TrendChart (components/charts); this card adds the title, the time
 * ranges and the readout.
 *
 * - By default a balance is drawn as steps: it holds its value until the
 *   next movement, which is what the ledger says happened.
 * - The readout shows the latest balance and its change over the range, or
 *   the balance at the point under the pointer or the keyboard cursor.
 * - Amounts come in as exact decimal strings and are shown exactly.
 */

/** The ranges a balance is read over: a single day of a cash balance says little. */
const BALANCE_RANGES: readonly ChartRangeId[] = ["1W", "1M", "3M", "1Y", "ALL"];

export interface PortfolioChartProps {
  /** Balance points, oldest first (`cashBalanceHistory` in lib/portfolio). */
  points: readonly BalancePoint[];
  /** When the balance was read (epoch ms): the right edge of every range. */
  now: number;
  title?: string;
  /** One line under the title: what the line measures. */
  caption?: string;
  curve?: "step" | "linear";
  defaultRange?: ChartRangeId;
  className?: string;
}


/** "31 dic 2026, 00:17 · +$1,000.00 · saldo $5,000.00": when, what moved and what was left. */
function movementNote(point: BalancePoint, previous: BalancePoint | null): string {
  const moved = previous ? fromUnits(toUnits(point.value) - toUnits(previous.value)) : null;
  return [
    readoutDate(point.at, LOCALE),
    moved === null || toUnits(moved) === 0n ? t("dashboard.chart.no_change") : signedMoney(moved).text,
    t("dashboard.chart.left", { amount: formatMoney(point.value) }),
  ].join(" · ");
}

/* The ranges' words here; the market pages keep the English of CHART_RANGES. */
const RANGE_WORDS: Record<ChartRangeId, { label: string; name: string }> = {
  "1D": { label: t("dashboard.chart.range_day_short"), name: t("dashboard.chart.range_day") },
  "1W": { label: t("dashboard.chart.range_week_short"), name: t("dashboard.chart.range_week") },
  "1M": { label: t("dashboard.chart.range_month_short"), name: t("dashboard.chart.range_month") },
  "3M": { label: t("dashboard.chart.range_quarter_short"), name: t("dashboard.chart.range_quarter") },
  "1Y": { label: t("dashboard.chart.range_year_short"), name: t("dashboard.chart.range_year") },
  "ALL": { label: t("dashboard.chart.range_all_label"), name: t("dashboard.chart.range_all") },
};
export function PortfolioChart({
  points,
  now,
  title = t("dashboard.chart.balance"),
  caption,
  curve = "step",
  defaultRange = "1M",
  className,
}: PortfolioChartProps) {
  const { hidden, money } = useBalanceText();
  const titleId = useId();
  const [range, setRange] = useState<ChartRangeId>(defaultRange);
  const [active, setActive] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const leaving = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (leaving.current && plot.current) crossfade(plot.current, leaving.current, 200);
    leaving.current = null;
  }, [range]);

  const shown = useMemo(() => drawable(pointsInRange(points, range, now)), [points, range, now]);
  const rangeInfo = RANGE_WORDS[range];
  const latest = shown.at(-1) ?? null;
  const focus = active !== null ? (shown[active] ?? null) : null;
  const readout = focus ?? latest;
  const change = rangeChange(shown);
  const empty = points.length === 0;
  // The balance is known but nothing has moved it yet: a flat line, no change to report.
  const noMovements = points.length === 1;
  // Nothing ever held and nothing moved: a flat line at zero would be a picture of nothing.
  const nothingYet = noMovements && isZero(points[0]!.value);

  return (
    <section
      aria-labelledby={titleId}
      className={cx("bg-surface p-5 sm:p-6", className)}
      data-testid="portfolio-chart"
    >
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold tracking-tight">
              {title}
            </h2>
            {caption ? <p className="mt-0.5 text-sm text-muted">{caption}</p> : null}
            <p className="mt-0.5 text-xs text-muted tabular-nums" data-testid="chart-updated-at">
              {t("dashboard.balance.updated", { time: formatMexicoCity(now, "time") })}
            </p>
          </div>
        </div>
        <RangePicker
          ranges={BALANCE_RANGES}
          words={{
            group: t("dashboard.chart.time_range"),
            show: (range) => t("dashboard.chart.show_range", { range }),
            ranges: RANGE_WORDS,
          }}
          value={range}
          onChange={(id) => {
            // The old plot fades out over the new one, axes and all.
            if (plot.current && id !== range) leaving.current = snapshot(plot.current);
            setRange(id);
            setActive(null);
          }}
        />
      </header>

      <div ref={plot}>
      {/* The readout: the latest balance, or the one under the pointer or the keyboard cursor. */}
      <div className="mt-5 min-h-[3.75rem]" aria-hidden>
        {readout ? (
          <>
            <p className="text-2xl font-medium tracking-tight text-ink tabular-nums sm:text-3xl">
              {money(readout.value)}
              <span className="ml-2 text-xs font-medium tracking-[0.12em] text-muted">MXN</span>
            </p>
            {focus ? (
              <p className="mt-1 text-sm text-muted tabular-nums">{readoutDate(focus.at, LOCALE)}</p>
            ) : noMovements ? (
              <p className="mt-1 text-sm text-muted">{t("dashboard.chart.no_movements")}</p>
            ) : change && !hidden ? (
              <ChangeLine amount={change.amount} percent={change.percent} rangeName={rangeInfo.name} />
            ) : null}
          </>
        ) : null}
      </div>
      {/* Screen readers: a summary of the range. */}
      <p className="sr-only">
        {empty || !latest || !shown[0]
          ? t("dashboard.chart.no_history")
          : t("dashboard.chart.summary", {
              title,
              range: rangeInfo.name,
              first: money(shown[0].value),
              firstOn: readoutDate(shown[0].at, LOCALE),
              last: money(latest.value),
              lastOn: readoutDate(latest.at, LOCALE),
            })}
      </p>

      {/* The axis and the steps would give the balance away: no plot while discreet. */}
      {hidden ? (
        <p className="mt-4 border-y border-rule py-10 text-center text-sm text-muted" data-testid="chart-hidden">
          {t("shell.discreet_hidden")}
        </p>
      ) : (
      <TrendChart
        className="mt-4"
        points={nothingYet ? [] : shown}
        curve={curve}
        label={t("dashboard.chart.aria", { title })}
        active={active}
        onActiveChange={setActive}
        describe={(point) => `${formatMoney(point.value)} MXN, ${readoutDate(point.at, LOCALE)}`}
        emptyText={{ title: t("dashboard.chart.no_history_title"), body: t("dashboard.chart.first") }}
        lineTestId="portfolio-line"
        unit="MXN"
        legend={t("dashboard.chart.legend")}
        movement={movementNote}
      />
      )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------ */

const TREND: Record<Trend, { Icon: LucideIcon; className: string }> = {
  up: { Icon: ArrowUpRight, className: "text-gain" },
  down: { Icon: ArrowDownRight, className: "text-loss" },
  flat: { Icon: Minus, className: "text-muted" },
};

/**
 * "+$1,250.00 (+5.26%) net over the last month": what came in minus what went
 * out, that is, the last balance less the first. Sign, arrow and color agree.
 */
function ChangeLine({ amount, percent, rangeName }: { amount: string; percent: string | null; rangeName: string }) {
  // The trend follows the amount as displayed (to the cent), like the percentage's sign.
  const { text: signed, trend } = signedMoney(amount);
  const style = TREND[trend];
  return (
    <p className={cx("mt-1 inline-flex flex-wrap items-center gap-x-1.5 text-sm font-medium tabular-nums", style.className)}>
      <style.Icon className="size-4" aria-hidden />
      <span>{signed}</span>
      {percent !== null ? <span>({signedPercent(percent).text})</span> : null}
      <span className="font-normal text-muted">{t("dashboard.chart.over_range", { range: rangeName })}</span>
    </p>
  );
}
