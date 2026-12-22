"use client";

import { MarketChart, type ChartFeed } from "./MarketChart";
import { changeOver, usePriceSeries, type PriceSeries } from "./priceHistory";
import { useApp } from "@/components/AppState";
import { PAIR_FALLBACK } from "@/components/appStateContext";
import { useSettings } from "@/components/settings/Settings";
import { IconShield } from "@/components/ui/icons";
import { Flash } from "@/components/ui/motion";
import { Loading, Row, Skeleton, Sparkline, StatusDot, Tag, TokenIcon } from "@/components/ui/primitives";
import { duration } from "@/lib/format";
import { signedEdgePct, spotGap } from "@/lib/oracleCheck";

const fmt6 = (p: number) => p.toFixed(6);

/** The pool's on-chain price history as a chart feed. */
function usePoolFeed(series: PriceSeries): ChartFeed {
  const { t } = useSettings();
  return {
    id: "pool",
    title: series.symbol0 && series.symbol1 ? `${series.symbol0}/${series.symbol1}` : "Dark pool",
    unit: series.symbol1 ? t("pool.per", { s1: series.symbol1, s0: series.symbol0 ?? PAIR_FALLBACK.symbol0 }) : undefined,
    configured: series.configured,
    status: series.status,
    points: series.points,
    precision: 6,
    notConfigured: t("chart.poolNotConfigured"),
    empty: t("chart.poolEmpty"),
    source: series.status === "unavailable" ? t("chart.poolSourceUnavailable") : t("chart.poolSourceLive"),
  };
}

/** The pool: its spot price, trail and 24 h change, all read from the chain. */
function PoolCard({ series }: { series: PriceSeries }) {
  const { t } = useSettings();
  const pts = series.points;
  const last = pts.at(-1);
  const change = changeOver(pts, 86_400, Math.floor(Date.now() / 1000));
  const up = (change?.pct ?? 0) >= 0;
  const pair = series.symbol0 && series.symbol1 ? `${series.symbol0}/${series.symbol1}` : "Dark pool";
  const loading = series.configured && pts.length === 0 && series.status === "loading";

  return (
    <div className="card !p-4" data-testid="market-pool">
      <div className="flex items-center justify-between gap-2">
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
      </div>
      {loading ? (
        <Loading label={t("chart.loadingHistory")} className="mt-3">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="mt-2 h-10 w-full" />
          <Skeleton className="mt-2 h-5 w-24" />
        </Loading>
      ) : (
        <div className="mt-3 animate-fade-in">
          <span className="num block text-2xl font-semibold leading-7">{last ? <Flash value={last.price}>{fmt6(last.price)}</Flash> : "—"}</span>
          <Sparkline points={pts.slice(-60).map((p) => p.price)} pending={!last} className="mt-2 h-10 w-full" />
          <span className="mt-2 flex h-5 items-center justify-between text-xs">
            <span className="text-haze">{series.symbol1 ? t("pool.per", { s1: series.symbol1, s0: series.symbol0 ?? PAIR_FALLBACK.symbol0 }) : t("ticker.prelaunch")}</span>
            {change ? <span className={`num font-medium ${up ? "text-mint" : "text-berry-soft"}`}>{`${up ? "+" : ""}${change.pct.toFixed(2)}% ${change.full ? "24h" : t("chart.inRange")}`}</span> : null}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * The price oracle every batch that moves value is checked against: its price, how long ago it was observed, and how far
 * the pool's spot price stands from it.
 */
function OracleCard() {
  const { pool } = useApp();
  const { t } = useSettings();
  const s = pool.state;
  const o = s?.oracle;
  const published = !!o && o.price > 0n;
  const gap = s && o ? spotGap(s.spot, o.price) : undefined;
  const loading = pool.configured && !s && !pool.error;

  return (
    <div className="card !p-4" data-testid="market-oracle">
      <div className="flex min-h-[26px] items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <IconShield className="h-5 w-5 text-lavender" />
          <span className="font-semibold">{t("markets.oracle")}</span>
        </span>
        {o ? (
          <StatusDot tone={o.fresh ? "ok" : "warn"} className="!text-xs">{t(o.fresh ? "ticker.fresh" : "ticker.stale")}</StatusDot>
        ) : !pool.configured ? (
          <Tag>{t("ticker.prelaunch")}</Tag>
        ) : null}
      </div>
      {loading ? (
        <Loading label={t("markets.loadingOracle")} className="mt-3">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="mt-2 h-10 w-full" />
          <Skeleton className="mt-2 h-5 w-24" />
        </Loading>
      ) : (
        <div className="mt-3 animate-fade-in">
          <span className="num block text-2xl font-semibold leading-7">
            {published ? <Flash value={Number(o.price) / 1e18}>{fmt6(Number(o.price) / 1e18)}</Flash> : "—"}
          </span>
          <div className="mt-1">
            <Row label={t("markets.observed")}>{published ? t("markets.ago", { age: duration(o.age) }) : t("markets.never")}</Row>
            <Row label={t("ticker.gap")}>{gap ? signedEdgePct(gap) : "—"}</Row>
          </div>
        </div>
      )}
    </div>
  );
}

/** The market on Trade: the pool next to the oracle its batches answer to, above the pool's price chart. */
export function MarketsSection({ className = "" }: { className?: string }) {
  const { t } = useSettings();
  const series = usePriceSeries();
  const feed = usePoolFeed(series);
  return (
    <section className={className} aria-labelledby="markets-title">
      <h2 id="markets-title" className="mb-3 text-base font-semibold">{t("markets.title")}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <PoolCard series={series} />
        <OracleCard />
      </div>
      <MarketChart feed={feed} />
    </section>
  );
}
