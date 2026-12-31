"use client";

import { useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";

import { cx } from "@/components/ui/primitives";
import { formatMoney } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import {
  axisDate,
  axisMoney,
  linePath,
  nearestIndex,
  niceTicks,
  scale,
  timeDomain,
  valueDomain,
  type BalancePoint,
} from "@/lib/portfolio";

/*
 * Trend Chart: the line chart the vault's balance and every asset's price are
 * drawn with. Only the plot: the section around it, the title and the readout
 * belong to the caller, which owns the point being read.
 *
 * - The line is ink on dashed hairlines, with nothing filled under it. The
 *   value axis names its unit, and says when it does not start at zero; the
 *   time axis carries real dates between its ends.
 * - A balance marks each movement with a square and, at the point being
 *   read, says when it was, what moved and what was left.
 * - The SVG stretches to its container; strokes keep their width
 *   (non-scaling-stroke), and the marker and axis labels are HTML on top, so
 *   nothing distorts at any size.
 * - Pointer (mouse, pen, a finger dragging across) or keyboard (arrows, Home,
 *   End, Escape once focused) chooses the point being read; the keyboard's
 *   point is announced to screen readers.
 * - Values arrive as exact decimal strings; only pixel positions and the axis
 *   labels go through floating point.
 */

/** Drawing size in SVG units. */
const W = 600;
const H = 200;
/** Headroom above the highest value and room above the bottom edge, in SVG units. */
const TOP = 14;
const BOTTOM = 6;

export interface TrendChartProps {
  /** What to draw, oldest first: `drawable(pointsInRange(...))`. */
  points: readonly BalancePoint[];
  /** "step" holds each value until the next point (a balance); "linear" joins points (a price). */
  curve?: "step" | "linear";
  /** Accessible name of the plot, with how to use it. */
  label: string;
  /** Index (into `points`) of the point being read; null marks the latest. */
  active: number | null;
  onActiveChange: (index: number | null) => void;
  /** A point in words, announced as the keyboard reaches it. */
  describe: (point: BalancePoint) => string;
  /** Shown in place of the line when there are no points. */
  emptyText: { title: string; body: string };
  /** Height of the plot. */
  heightClassName?: string;
  /** data-testid of the line's path. */
  lineTestId?: string;
  /** The value axis's unit, written on it ("MXN"). */
  unit?: string;
  /** What the line is, under the plot. */
  legend?: string;
  /**
   * For a balance: marks every movement and shows these words beside the
   * point being read, given the point before it.
   */
  movement?: (point: BalancePoint, previous: BalancePoint | null) => string;
  className?: string;
}

export function TrendChart({
  points,
  curve = "step",
  label,
  active,
  onActiveChange,
  describe,
  emptyText,
  heightClassName = "h-44 sm:h-52",
  lineTestId,
  unit,
  legend,
  movement,
  className,
}: TrendChartProps) {
  const [announcement, setAnnouncement] = useState("");
  const empty = points.length === 0;

  const chart = useMemo(() => {
    const time = timeDomain(points);
    const values = valueDomain(points);
    const x = scale(time, 0, W);
    const y = scale(values, H - BOTTOM, TOP);
    const line = linePath(points, x, y, curve);
    const first = points[0];
    // A flat line gets one label, its own level: round ticks around it would invent a scale.
    const level =
      first && points.every((p) => Number(p.value) === Number(first.value)) ? Number(first.value) : null;
    const ticks =
      level !== null ? [level] : niceTicks(values.min, values.max, 3).filter((t) => t >= values.min && t <= values.max);
    const labels = axisMoney(ticks);
    // The value gutter fits its longest label (the labels are monospace, so `ch` is exact), 3rem at least.
    const gutter = `max(3rem, ${Math.max(0, ...labels.map((l) => l.length))}ch)`;
    // The lowest value the axis reaches, when it is not zero: said under the plot.
    const floor = points.length > 0 && values.min > 0 ? values.min : null;
    return { time, x, y, line, ticks, labels, gutter, floor };
  }, [points, curve]);

  function onPointer(event: PointerEvent<HTMLDivElement>) {
    if (empty) return;
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1);
    onActiveChange(nearestIndex(points, chart.time.min + fraction * (chart.time.max - chart.time.min)));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (empty) return;
    if (event.key === "Escape") {
      onActiveChange(null);
      setAnnouncement("");
      return;
    }
    const last = points.length - 1;
    const current = active ?? last;
    const next =
      event.key === "ArrowLeft"
        ? Math.max(current - 1, 0)
        : event.key === "ArrowRight"
          ? Math.min(current + 1, last)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    onActiveChange(next);
    setAnnouncement(describe(points[next]!));
  }

  const focus = active !== null ? (points[active] ?? null) : null;
  const marker = focus ?? points.at(-1) ?? null;
  const markerLeft = marker ? (chart.x(marker.at) / W) * 100 : 0;
  const markerTop = marker ? (chart.y(Number(marker.value)) / H) * 100 : 0;
  const span = chart.time.max - chart.time.min;
  const first = points[0];
  const last = points.at(-1);
  // Up to four dates, evenly spaced in time: the ends and two between, repeats left out.
  const dates = !first || !last ? [] : [0, 1, 2, 3].map((i) => axisDate(first.at + ((last.at - first.at) * i) / 3, span));
  const from = dates[0] ?? "";
  const to = dates.at(-1) ?? "";
  // Where the balance changed; a very busy history is read from the line and the pointer instead.
  const moved = movement ? points.filter((p, i) => i > 0 && p.value !== points[i - 1]!.value) : [];
  const note = movement && active !== null && focus ? movement(focus, points[active - 1] ?? null) : null;

  return (
    <div className={className}>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <div className="flex gap-2">
        <div
          role="group"
          aria-label={label}
          tabIndex={empty ? -1 : 0}
          onPointerDown={onPointer}
          onPointerMove={onPointer}
          onPointerLeave={() => onActiveChange(null)}
          onKeyDown={onKeyDown}
          onBlur={() => {
            onActiveChange(null);
            setAnnouncement("");
          }}
          className={cx(
            "relative min-w-0 flex-1 touch-pan-y outline-none select-none",
            "focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-4 focus-visible:ring-offset-surface",
            heightClassName,
            !empty && "cursor-crosshair",
          )}
        >
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="size-full overflow-visible" aria-hidden>
            {chart.ticks.map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={W}
                y1={chart.y(tick)}
                y2={chart.y(tick)}
                stroke="var(--border)"
                strokeDasharray="2 5"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {empty ? (
              <line
                x1={0}
                x2={W}
                y1={H - BOTTOM}
                y2={H - BOTTOM}
                stroke="var(--action)"
                strokeOpacity="0.5"
                strokeDasharray="6 6"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <>
                <path
                  d={chart.line}
                  fill="none"
                  stroke="var(--action)"
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                  data-testid={lineTestId}
                />
              </>
            )}
          </svg>

          {empty ? (
            <div className="absolute inset-0 grid place-items-center text-center">
              <div>
                <p className="text-sm font-medium text-ink">{emptyText.title}</p>
                <p className="mt-1 text-xs text-muted">{emptyText.body}</p>
              </div>
            </div>
          ) : null}

          {moved.length <= 60
            ? moved.map((p) => (
                <span
                  key={`${p.at}-${p.value}`}
                  aria-hidden
                  className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 bg-ink"
                  style={{ left: `${(chart.x(p.at) / W) * 100}%`, top: `${(chart.y(Number(p.value)) / H) * 100}%` }}
                  data-testid="chart-movement"
                />
              ))
            : null}

          {note !== null ? (
            <span
              aria-hidden
              className={cx(
                "pointer-events-none absolute top-0 z-10 max-w-full border border-control bg-slip px-2 py-1 text-xs text-ink tabular-nums",
                markerLeft > 50 ? "mr-2" : "ml-2",
              )}
              style={markerLeft > 50 ? { right: `${100 - markerLeft}%` } : { left: `${markerLeft}%` }}
              data-testid="chart-tooltip"
            >
              {note}
            </span>
          ) : null}

          {marker && !empty ? (
            <>
              {focus ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-px -translate-x-1/2 bg-control"
                  style={{ left: `${markerLeft}%` }}
                />
              ) : null}
              {/* The latest point, or the one being read: a still marker (the card says when it was read). */}
              <span
                aria-hidden
                className={cx(
                  "pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 bg-action ring-2 ring-bg",
                  movement ? null : "size-3 rounded-full",
                )}
                style={{ left: `${markerLeft}%`, top: `${markerTop}%` }}
              />
            </>
          ) : null}
        </div>

        {/* Value axis: its own gutter, so labels never sit on the line. */}
        <div
          aria-hidden
          className="relative shrink-0 font-mono text-[10px] text-muted tabular-nums"
          style={{ width: chart.gutter }}
        >
          {unit && !empty ? <span className="absolute -top-4 right-0 font-semibold">{unit}</span> : null}
          {empty
            ? null
            : chart.ticks.map((tick, i) => (
                <span key={tick} className="absolute right-0 -translate-y-1/2" style={{ top: `${(chart.y(tick) / H) * 100}%` }}>
                  {chart.labels[i]}
                </span>
              ))}
        </div>
      </div>

      {/*
        Time axis: dates across the span shown. A lone balance (drawn flat from
        a twin 1 ms earlier) would read the same at both ends: it gets one
        label, on the right, where its marker is.
      */}
      <div
        aria-hidden
        className="mt-2 flex justify-between font-mono text-[10px] text-muted tabular-nums"
        // Ends where the plot ends: the gutter plus the gap-2 between them.
        style={{ marginRight: `calc(${chart.gutter} + 0.5rem)` }}
        data-testid="chart-dates"
      >
        {empty || !to ? (
          <span>&nbsp;</span>
        ) : from === to && movement ? (
          // Everything inside one minute: the start still has to be told from the end.
          <>
            <span>{from}</span>
            <span>{t("dashboard.chart.now")}</span>
          </>
        ) : from === to ? (
          <span className="ml-auto">{to}</span>
        ) : (
          dates.map((date, i) => <span key={i}>{date === dates[i - 1] ? "" : date}</span>)
        )}
      </div>
      {/* The axis shows times of day when everything happened within two days. */}
      {!empty && span <= 2 * 86_400_000 ? <p className="mt-1 text-xs text-muted">{t("dashboard.chart.times_cdmx")}</p> : null}
      {legend && !empty ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-muted">
          <span aria-hidden className="h-0.5 w-4 bg-action" />
          {legend}
        </p>
      ) : null}
      {chart.floor !== null && !empty ? (
        <p className="mt-1 text-xs text-muted" data-testid="chart-not-zero">
          {t("dashboard.chart.not_from_zero", { value: formatMoney(chart.floor.toFixed(2)) })}
        </p>
      ) : null}
    </div>
  );
}
