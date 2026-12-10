"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CandlestickData, IChartApi, ISeriesApi, MouseEventParams, Time, UTCTimestamp } from "lightweight-charts";
import { useSettings } from "@/components/settings/Settings";
import { IconCandles, IconLine } from "@/components/ui/icons";
import { Flash } from "@/components/ui/motion";
import { Loading, Segmented, Skeleton } from "@/components/ui/primitives";
import { crossfade } from "@/lib/motion";
import { changeOver, toCandles, type Candle, type HistoryStatus, type PricePoint } from "./priceHistory";

type Kind = "candles" | "line";
const TIMEFRAMES = [
  { value: "1m", label: "1m", sec: 60 },
  { value: "15m", label: "15m", sec: 900 },
  { value: "1h", label: "1H", sec: 3_600 },
  { value: "4h", label: "4H", sec: 14_400 },
  { value: "1d", label: "1D", sec: 86_400 },
] as const;
type Tf = (typeof TIMEFRAMES)[number]["value"];

// Flat chart theme: a solid well, neutral hairlines, the app's tabular sans on the axes (canvas text cannot switch on
// `tnum`, so the font's default digits are the tabular ones: scripts/build-tabular-font.py).
const BG = "#0f0520"; // plum-900, the well inside the card
const UP = "#00ff88";
const DOWN = "#ff1a53";
const FLAT = "rgba(185, 163, 217, 0.45)"; // a bucket where the pool price did not move
const GRID = "rgba(255, 255, 255, 0.04)";
const AXIS = "rgba(255, 255, 255, 0.08)";
const CROSS = "rgba(185, 163, 217, 0.45)";
const LINE = "#ff2e63";
const FONT = "'Inter Tabular', Inter, system-ui, sans-serif";
const VISIBLE_BARS = 60;

/** A price series the chart can draw: the pool's on-chain history, or a simulated index. */
export interface ChartFeed {
  /** Identifies the series: a new id reloads the chart's data. */
  id: string;
  title: string;
  /** What the price is quoted in (under the title). */
  unit?: string;
  /** Next to the title, e.g. a "Simulated" tag. */
  badge?: ReactNode;
  configured: boolean;
  status: HistoryStatus;
  points: PricePoint[];
  /** Decimals on the axis, the legend and the headline price. */
  precision: number;
  /** In place of the chart when the feed has no contract in this build. */
  notConfigured?: string;
  /** When the feed is configured and loaded but has no point yet. */
  empty?: string;
  /** Where the figures come from: under the chart, before the TradingView credit. */
  source: ReactNode;
  /** The exact 24 h change, when the feed knows it (a simulated index does); otherwise it is read off the points. */
  change?: { pct: number; full: boolean };
}

const grouped = (p: number, d: number) => p.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

type Lib = typeof import("lightweight-charts");

/**
 * TradingView-style chart (lightweight-charts, Apache-2.0, attribution kept on the chart and below it) of any feed:
 * candles or line, five timeframes, OHLC legend under the crosshair, live updates without resetting the user's zoom.
 * A feed without a contract in this build renders an explicit state instead of a chart.
 */
export function MarketChart({ feed: series, className = "mt-4" }: { feed: ChartFeed; className?: string }) {
  const { t } = useSettings();
  const box = useRef<HTMLDivElement>(null);
  const well = useRef<HTMLDivElement>(null);
  const lib = useRef<Lib | undefined>(undefined);
  const chart = useRef<IChartApi | undefined>(undefined);
  const main = useRef<ISeriesApi<"Candlestick"> | ISeriesApi<"Line"> | undefined>(undefined);
  const shown = useRef<{ key: string; first: number; count: number } | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [kind, setKind] = useState<Kind>("candles");
  const [tf, setTfState] = useState<Tf>("15m");
  const [tfChosen, setTfChosen] = useState(false);
  const [hover, setHover] = useState<Candle | undefined>();
  const live = series.configured;
  const precision = series.precision;
  const fmtPrice = (p: number) => grouped(p, precision);
  const setTf = (v: Tf) => {
    setTfChosen(true);
    setTfState(v);
  };

  // Until the user picks one, use the largest timeframe that still gives ~30 bars over the history we actually have.
  const firstTime = series.points.at(0)?.time;
  const lastTime = series.points.at(-1)?.time;
  useEffect(() => {
    if (tfChosen || firstTime === undefined || lastTime === undefined) return;
    const span = Math.max(lastTime, Math.floor(Date.now() / 1000)) - firstTime;
    const auto = [...TIMEFRAMES].reverse().find((x) => span / x.sec >= 30) ?? TIMEFRAMES[0];
    setTfState(auto.value);
  }, [tfChosen, firstTime, lastTime]);

  const bucket = TIMEFRAMES.find((x) => x.value === tf)?.sec ?? 900;
  const candles = useMemo(() => toCandles(series.points, bucket, Math.floor(Date.now() / 1000)), [series.points, bucket]);
  const lastPoint = series.points.at(-1);
  const measured = useMemo(() => changeOver(series.points, 86_400, Math.floor(Date.now() / 1000)), [series.points]);
  const change = series.change ?? measured;

  // 1. create the chart once (client only; the library is code-split and never runs during prerender)
  useEffect(() => {
    if (!live) return;
    let disposed = false;
    // The axes are drawn on a canvas: load the face first so the first frame already uses it (a failed load falls back).
    const font = typeof document !== "undefined" && document.fonts ? document.fonts.load(`11px ${FONT}`).catch(() => undefined) : Promise.resolve();
    void Promise.all([import("lightweight-charts"), font]).then(([lc]) => {
      if (disposed || !box.current) return;
      lib.current = lc;
      chart.current = lc.createChart(box.current, {
        autoSize: true,
        layout: {
          background: { type: lc.ColorType.Solid, color: BG },
          textColor: "#b9a3d9",
          fontFamily: FONT,
          fontSize: 11,
          attributionLogo: true, // the link to tradingview.com the library's licence asks for
        },
        grid: { vertLines: { color: GRID }, horzLines: { color: GRID } },
        crosshair: {
          mode: lc.CrosshairMode.Normal,
          vertLine: { color: CROSS, labelBackgroundColor: "#35165f" },
          horzLine: { color: CROSS, labelBackgroundColor: "#35165f" },
        },
        rightPriceScale: { borderColor: AXIS },
        timeScale: { borderColor: AXIS, timeVisible: true, secondsVisible: false },
      });
      setReady(true);
    });
    return () => {
      disposed = true;
      chart.current?.remove();
      chart.current = undefined;
      main.current = undefined;
      shown.current = undefined;
      setReady(false);
    };
  }, [live]);

  // The axis and crosshair labels follow the feed's precision (a pool price has 6 decimals, an index 2).
  useEffect(() => {
    if (!ready || !chart.current) return;
    chart.current.applyOptions({ localization: { priceFormatter: (p: number) => grouped(p, precision) } });
  }, [ready, precision]);

  // 2. (re)create the series when the chart type changes
  useEffect(() => {
    const c = chart.current;
    const lc = lib.current;
    if (!ready || !c || !lc) return;
    if (main.current) c.removeSeries(main.current);
    shown.current = undefined;
    main.current =
      kind === "candles"
        ? c.addSeries(lc.CandlestickSeries, {
            upColor: UP,
            downColor: DOWN,
            borderUpColor: UP,
            borderDownColor: DOWN,
            wickUpColor: UP,
            wickDownColor: DOWN,
            priceLineColor: LINE,
            priceFormat: { type: "price", precision, minMove: 10 ** -precision },
          })
        : c.addSeries(lc.LineSeries, {
            color: LINE,
            lineWidth: 2,
            priceLineColor: LINE,
            priceFormat: { type: "price", precision, minMove: 10 ** -precision },
          });
  }, [ready, kind, precision]);

  // 3. data: full reload on a new timeframe/type/history, in-place update for live ticks (keeps the user's zoom)
  useEffect(() => {
    const s = main.current;
    const c = chart.current;
    if (!ready || !s || !c || candles.length === 0) return;
    const bar = (k: Candle) =>
      kind === "candles"
        ? ({ time: k.time as UTCTimestamp, open: k.open, high: k.high, low: k.low, close: k.close, ...(k.moved ? {} : { color: FLAT, borderColor: FLAT, wickColor: FLAT }) } satisfies CandlestickData<Time>)
        : { time: k.time as UTCTimestamp, value: k.close };
    const key = `${series.id}|${kind}|${tf}|${precision}`;
    const first = candles[0]!.time;
    const prev = shown.current;
    if (prev && prev.key === key && prev.first === first && candles.length >= prev.count && candles.length <= prev.count + 1) {
      for (const k of candles.slice(prev.count - 1)) (s as ISeriesApi<"Candlestick">).update(bar(k) as CandlestickData<Time>);
    } else {
      (s as ISeriesApi<"Candlestick">).setData(candles.map(bar) as CandlestickData<Time>[]);
      // Show the newest ~60 bars; a young market keeps empty space on the left instead of a few stretched candles.
      const n = candles.length;
      c.timeScale().setVisibleLogicalRange({ from: n - VISIBLE_BARS, to: n + 1 });
    }
    shown.current = { key, first, count: candles.length };
  }, [ready, kind, tf, candles, series.id, precision]);

  // A new asset or chart type cross-fades in instead of popping.
  const swapped = useRef(false);
  useEffect(() => {
    if (!swapped.current) {
      swapped.current = true;
      return;
    }
    crossfade(well.current);
  }, [series.id, kind]);

  // 4. OHLC legend under the crosshair
  useEffect(() => {
    const c = chart.current;
    if (!ready || !c) return;
    const onMove = (p: MouseEventParams<Time>) => {
      if (p.time === undefined) return setHover(undefined);
      setHover(candles.find((k) => k.time === p.time));
    };
    c.subscribeCrosshairMove(onMove);
    return () => c.unsubscribeCrosshairMove(onMove);
  }, [ready, candles]);

  const legend = hover ?? candles.at(-1);
  const pair = series.title;
  const up = (change?.pct ?? 0) >= 0;
  const loadingFirst = live && series.status === "loading" && series.points.length === 0;

  return (
    <div className={`card !p-4 sm:!p-5 ${className}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-semibold">{pair}</span>
            {series.badge}
          </div>
          {live ? (
            <div className="flex min-h-8 flex-wrap items-baseline gap-2">
              {lastPoint ? (
                <span className="num text-2xl font-semibold">
                  <Flash value={lastPoint.price}>{fmtPrice(lastPoint.price)}</Flash>
                </span>
              ) : (
                <Skeleton className="mt-1 h-6 w-32" />
              )}
              {series.unit ? <span className="text-xs text-haze">{series.unit}</span> : null}
              {change ? <span className={`num text-sm font-medium ${up ? "text-mint" : "text-berry-soft"}`}>{`${up ? "+" : ""}${change.pct.toFixed(2)}% ${change.full ? "24h" : t("chart.inRange")}`}</span> : null}
            </div>
          ) : null}
        </div>
        {live ? (
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              label={t("chart.type")}
              value={kind}
              onChange={setKind}
              options={[
                { value: "candles", label: <span className="flex items-center gap-1.5"><IconCandles className="h-4 w-4" />{t("chart.candles")}</span> },
                { value: "line", label: <span className="flex items-center gap-1.5"><IconLine className="h-4 w-4" />{t("chart.line")}</span> },
              ]}
            />
            <Segmented label={t("chart.timeframe")} value={tf} onChange={setTf} options={TIMEFRAMES} />
          </div>
        ) : null}
      </div>

      {live ? (
        <>
          <div className="num mt-3 flex min-h-5 flex-wrap gap-x-3 text-xs text-lavender" aria-live="off">
            {legend ? (
              <>
                <span>O <span className="text-ink">{fmtPrice(legend.open)}</span></span>
                <span>H <span className="text-mint">{fmtPrice(legend.high)}</span></span>
                <span>L <span className="text-berry-soft">{fmtPrice(legend.low)}</span></span>
                <span>C <span className="text-ink">{fmtPrice(legend.close)}</span></span>
              </>
            ) : loadingFirst ? (
              <Skeleton className="h-4 w-64" />
            ) : null}
          </div>
          <div ref={well} className="relative mt-2 h-80 overflow-hidden rounded-xl border border-line" style={{ background: BG }}>
            <div
              ref={box}
              className="absolute inset-0"
              role="img"
              aria-label={lastPoint ? `${pair} price chart, ${candles.length} ${tf} bars, last ${fmtPrice(lastPoint.price)}` : `${pair} price chart`}
            />
            {/* overlays sit above the chart's canvases (z-10), which otherwise paint over them */}
            {loadingFirst ? (
              <Loading label={t("chart.loadingHistory")} className="absolute inset-0 z-10 flex flex-col gap-3 p-4" >
                <div className="flex flex-1 items-end gap-1.5">
                  {CHART_SKELETON.map((h, i) => (
                    <Skeleton key={i} className="w-full !rounded-sm" style={{ height: `${h}%` }} />
                  ))}
                </div>
                <Skeleton className="h-3 w-full" />
              </Loading>
            ) : series.points.length === 0 ? (
              <p className="absolute inset-0 z-10 grid place-items-center px-6 text-center text-sm text-haze">{series.empty ?? t("chart.noPrice")}</p>
            ) : null}
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-haze">
            {series.source}{" "}
            {t("chart.by")}{" "}
            <a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer" className="underline decoration-dotted hover:text-lavender">
              TradingView Lightweight Charts™
            </a>
            , © 2023 TradingView, Inc.
          </p>
        </>
      ) : (
        <div className="mt-4 grid h-80 place-items-center rounded-xl border border-line" style={{ background: BG }}>
          <p className="max-w-sm px-6 text-center text-sm text-haze">{series.notConfigured ?? t("chart.noFeed")}</p>
        </div>
      )}
    </div>
  );
}

/** Bar heights of the loading chart: a flat silhouette of candles, so the well keeps its shape while history loads. */
const CHART_SKELETON = [38, 46, 41, 55, 50, 62, 58, 66, 61, 72, 64, 70, 59, 63, 54, 60, 52, 57, 49, 55, 47, 52, 44, 50];
