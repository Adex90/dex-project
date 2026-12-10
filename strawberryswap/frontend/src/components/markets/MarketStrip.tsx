"use client";

import { useMemo, useRef, useState, type DependencyList, type ReactNode } from "react";
import { MarketChart, type ChartFeed } from "./MarketChart";
import { changeOver, usePriceSeries, type PriceSeries } from "./priceHistory";
import { PAIR_FALLBACK } from "@/components/appStateContext";
import { useSettings } from "@/components/settings/Settings";
import { Flash, Tooltip } from "@/components/ui/motion";
import { Loading, Skeleton, Sparkline, StatusDot, Tag, TokenIcon } from "@/components/ui/primitives";
import { useNow, useOverflowX } from "@/hooks/useUi";
import { change24h, fmtIndex, indexHistory, indexPrice, indexTrail, INDEX_DECIMALS, synthMarket, type SynthMarket } from "@/lib/synthetic";

const fmt6 = (p: number) => p.toFixed(6);

// A selectable card: flat; the selected one is edged in solid strawberry (no glow).
const cardCls = (selected: boolean) =>
  `card lift focus-ring w-[16.5rem] shrink-0 snap-start !p-4 text-left ${selected ? "!border-strawberry" : ""}`;

/** The tag every simulated figure carries. */
export function SimulatedTag({ className = "" }: { className?: string }) {
  const { t } = useSettings();
  return (
    <Tooltip content={t("chart.synthSource")}>
      <Tag className={className}>{t("stocks.simulated")}</Tag>
    </Tooltip>
  );
}

/* ------------------------------------------------------------------------------------------------ feeds */

/** The pool's on-chain price history as a chart feed. */
export function poolFeed(series: PriceSeries): ChartFeed {
  return {
    id: "pool",
    title: series.symbol0 && series.symbol1 ? `${series.symbol0}/${series.symbol1}` : "Dark pool",
    unit: series.symbol1 ? `${series.symbol1} per ${series.symbol0}` : undefined,
    configured: series.configured,
    status: series.status,
    points: series.points,
    precision: 6,
    notConfigured: "The Dark Pool launches with Mainnet.",
    empty: "No reserve changes yet: the chart starts with the first trade.",
    source:
      series.status === "unavailable"
        ? "This RPC does not serve historical state, so the chart shows live prices since this page opened."
        : "Pool spot price after every reserve change, read from the chain at that block, then live every 12 s. Flat bars: the price did not move.",
  };
}

/** A synthetic market's simulated index as a chart feed, live every 2 s (loading until the page has mounted). */
export function useSyntheticFeed(market: SynthMarket | undefined): ChartFeed | undefined {
  const { t } = useSettings();
  const now = useNow(2_000);
  const points = useMemo(() => (market && now !== undefined ? indexHistory(market, now) : []), [market, now]);
  if (!market) return undefined;
  return {
    id: market.symbol,
    title: `${market.symbol} · ${market.name}`,
    unit: t("chart.synthUnit"),
    badge: <SimulatedTag />,
    configured: true,
    status: now === undefined ? "loading" : "ready",
    points,
    precision: INDEX_DECIMALS,
    source: t("chart.synthSource"),
    change: now === undefined ? undefined : { pct: change24h(market, now), full: true },
  };
}

/* ------------------------------------------------------------------------------------------------ cards */

function PoolTicker({ series, selected, onSelect }: { series: PriceSeries; selected: boolean; onSelect: () => void }) {
  const { t } = useSettings();
  const pts = series.points;
  const last = pts.at(-1);
  const change = changeOver(pts, 86_400, Math.floor(Date.now() / 1000));
  const up = (change?.pct ?? 0) >= 0;
  const pair = series.symbol0 && series.symbol1 ? `${series.symbol0}/${series.symbol1}` : "Dark pool";
  const loading = series.configured && pts.length === 0 && series.status === "loading";

  return (
    <button type="button" aria-pressed={selected} onClick={onSelect} className={cardCls(selected)}>
      <span className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <span className="flex -space-x-2">
            <TokenIcon symbol={series.symbol0 ?? PAIR_FALLBACK.symbol0} size={26} />
            <TokenIcon symbol={series.symbol1 ?? PAIR_FALLBACK.symbol1} size={26} />
          </span>
          <span className="font-semibold">{pair}</span>
        </span>
        {series.configured ? (
          <StatusDot tone="ok" className="!text-xs">{t("ticker.live")}</StatusDot>
        ) : (
          <Tag>{t("ticker.prelaunch")}</Tag>
        )}
      </span>
      {loading ? (
        <Loading label={t("chart.loadingHistory")} className="mt-3">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="mt-2 h-10 w-full" />
          <Skeleton className="mt-2 h-5 w-24" />
        </Loading>
      ) : (
        <span className="mt-3 block animate-fade-in">
          <span className="num block text-2xl font-semibold leading-7">{last ? <Flash value={last.price}>{fmt6(last.price)}</Flash> : "—"}</span>
          <Sparkline points={pts.slice(-60).map((p) => p.price)} pending={!last} className="mt-2 h-10 w-full" />
          <span className="mt-2 flex h-5 items-center justify-between text-xs">
            <span className="text-haze">{series.symbol1 ? t("pool.per", { s1: series.symbol1, s0: series.symbol0 ?? PAIR_FALLBACK.symbol0 }) : t("ticker.prelaunch")}</span>
            {change ? <span className={`num font-medium ${up ? "text-mint" : "text-berry-soft"}`}>{`${up ? "+" : ""}${change.pct.toFixed(2)}% ${change.full ? "24h" : t("chart.inRange")}`}</span> : null}
          </span>
        </span>
      )}
    </button>
  );
}

/** A synthetic market: simulated index, 24 h change and trail. Skeletons until the page has mounted. */
export function SyntheticTicker({ market, now, selected, onSelect }: { market: SynthMarket; now: number | undefined; selected: boolean; onSelect: () => void }) {
  const price = now === undefined ? undefined : indexPrice(market, now);
  const change = now === undefined ? undefined : change24h(market, now);
  const up = (change ?? 0) >= 0;
  return (
    <button type="button" aria-pressed={selected} onClick={onSelect} className={cardCls(selected)} aria-label={`${market.symbol}, ${market.name}: simulated index${price !== undefined ? ` ${fmtIndex(price)}` : ""}`}>
      <span className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <TokenIcon symbol={market.symbol} size={26} />
          <span className="min-w-0">
            <span className="block font-semibold leading-tight">{market.symbol}</span>
            <span className="block truncate text-xs text-haze">{market.name}</span>
          </span>
        </span>
        <SimulatedTag />
      </span>
      {price === undefined ? (
        <Loading label={`Loading ${market.symbol} index`} className="mt-3">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="mt-2 h-10 w-full" />
          <Skeleton className="mt-2 h-5 w-24" />
        </Loading>
      ) : (
        <span className="mt-3 block animate-fade-in">
          <span className="num block text-2xl font-semibold leading-7">
            <Flash value={price}>{fmtIndex(price)}</Flash>
          </span>
          <Sparkline points={indexTrail(market, now!)} className="mt-2 h-10 w-full" />
          <span className="mt-2 flex h-5 items-center justify-between text-xs">
            <span className="text-haze">index, USD</span>
            <span className={`num font-medium ${up ? "text-mint" : "text-berry-soft"}`}>{`${up ? "+" : ""}${change!.toFixed(2)}% 24h`}</span>
          </span>
        </span>
      )}
    </button>
  );
}

/* ------------------------------------------------------------------------------------------------ rail */

/**
 * A titled, horizontally scrollable row of market cards (snap scrolling). The "scroll →" hint shows only while the cards
 * are wider than the row; when they all fit, the hint is just "select to chart".
 */
export function MarketRail({ title, titleId, right, deps = [], children }: { title: string; titleId: string; right?: ReactNode; deps?: DependencyList; children: ReactNode }) {
  const { t } = useSettings();
  const rail = useRef<HTMLDivElement>(null);
  const overflowing = useOverflowX(rail, deps);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h2 id={titleId} className="text-base font-semibold">{title}</h2>
          {right}
        </div>
        <span className="text-xs text-haze">
          {t("stocks.selectToChart")}{overflowing ? <span aria-hidden> · {t("stocks.scrollRight")}</span> : null}
        </span>
      </div>
      <div ref={rail} className="no-scrollbar -mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 pt-1 sm:-mx-6 sm:px-6">
        {children}
      </div>
    </>
  );
}

/**
 * Markets on Trade: the pool (on-chain) and a few synthetic markets (simulated testnet oracle), each selectable into the
 * interactive chart below.
 */
export function MarketsSection({ title, className = "", synthetic = ["SPY", "NVDA"] }: { title?: string; className?: string; synthetic?: readonly string[] }) {
  const { t } = useSettings();
  const series = usePriceSeries();
  const now = useNow(2_000);
  const [market, setMarket] = useState<string>("pool");
  const markets = synthetic.map(synthMarket).filter((m): m is SynthMarket => !!m);
  const synthFeed = useSyntheticFeed(synthMarket(market));
  const rawPool = poolFeed(series);
  const translatedPool: ChartFeed = {
    ...rawPool,
    unit: series.symbol1 ? t("pool.per", { s1: series.symbol1, s0: series.symbol0 ?? PAIR_FALLBACK.symbol0 }) : undefined,
    notConfigured: t("chart.poolNotConfigured"),
    empty: t("chart.poolEmpty"),
    source: series.status === "unavailable" ? t("chart.poolSourceUnavailable") : t("chart.poolSourceLive"),
  };
  const feed = market === "pool" || !synthFeed ? translatedPool : synthFeed;
  return (
    <section className={className} aria-labelledby="markets-title">
      <MarketRail title={title ?? t("stocks.markets")} titleId="markets-title" deps={[markets.length]}>
        <PoolTicker series={series} selected={market === "pool"} onSelect={() => setMarket("pool")} />
        {markets.map((m) => (
          <SyntheticTicker key={m.symbol} market={m} now={now} selected={market === m.symbol} onSelect={() => setMarket(m.symbol)} />
        ))}
      </MarketRail>
      <MarketChart feed={feed} />
    </section>
  );
}
