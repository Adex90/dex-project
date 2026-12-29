"use client";

import { bpsToPct, fmt } from "@/lib/format";
import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconZap } from "@/components/ui/icons";
import { Flash } from "@/components/ui/motion";
import { Card, CardHeader, Notice, PreLaunch, Skeleton, StatTile } from "@/components/ui/primitives";

export function PoolCard({ className = "" }: { className?: string }) {
  const { pool } = useApp();
  const { t } = useSettings();
  const s = pool.state;
  const loading = pool.configured && !s && !pool.error;
  const how = <p className="mt-4 text-sm text-lavender">{t("pool.how")}</p>;

  return (
    <Card className={className} aria-labelledby="pool-title">
      <CardHeader
        icon={<IconZap />}
        title={<span id="pool-title">{t("pool.title")}</span>}
        subtitle={pool.configured ? t("pool.subLive") : t("pool.subStatic")}
        right={
          loading ? (
            <Skeleton className="h-4 w-28" />
          ) : s?.rules ? (
            <span className="num text-sm text-haze">{t("pool.netFee", { fee: bpsToPct(s.rules.feeBps) })}</span>
          ) : null
        }
      />
      {!pool.configured ? (
        <>
          <PreLaunch title={t("pool.prelaunchTitle")}>{t("pool.prelaunchBody")}</PreLaunch>
          {how}
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <StatTile label={t("pool.reserve", { sym: s?.symbol0 ?? "" })} value={fmt(s?.reserve0)} loading={loading} />
            <StatTile label={t("pool.reserve", { sym: s?.symbol1 ?? "" })} value={fmt(s?.reserve1)} loading={loading} />
            <StatTile
              label={t("pool.spot")}
              value={<Flash value={s ? Number(s.spot) / 1e18 : undefined}>{fmt(s?.spot, 18, 6)}</Flash>}
              sub={s ? t("pool.per", { s1: s.symbol1, s0: s.symbol0 }) : undefined}
              loading={loading}
            />
            <StatTile
              label={t("pool.mevBounty")}
              value={!s ? "—" : s.extractable === undefined ? t("pool.oracleStale") : fmt(s.extractable)}
              sub={s ? t("pool.mevSplit", { lps: String(Number(s.extractionBps - s.treasuryHarvestBps) / 100), pct: String(Number(s.treasuryHarvestBps) / 100) }) : undefined}
              tone="mint"
              loading={loading}
            />
          </div>
          {how}
          {pool.error ? <Notice tone="err" className="mt-3">{t("pool.readFailed", { err: pool.error })}</Notice> : null}
        </>
      )}
    </Card>
  );
}
