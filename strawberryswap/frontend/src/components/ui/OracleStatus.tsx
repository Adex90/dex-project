"use client";

import { useSettings } from "@/components/settings/Settings";
import { StatusDot } from "@/components/ui/primitives";
import type { PoolState } from "@/hooks/useDarkPool";
import { fmt } from "@/lib/format";

/** Whether the oracle's price is one that the pool takes. If it is not because of the quote asset, it says so. */
export function OracleStatus({ pool, className }: { pool: PoolState; className?: string }) {
  const { t } = useSettings();
  if (!pool.oracle) return null;
  const { fresh, quoteOff } = pool.oracle;
  const label = fresh
    ? t("ticker.fresh")
    : quoteOff === undefined
      ? t("ticker.stale")
      : quoteOff === "unknown"
        ? t("ticker.quoteUnknown", { sym: pool.symbol1 })
        : t("ticker.quoteOff", { sym: pool.symbol1, usd: fmt(quoteOff, 8) });
  return (
    <StatusDot tone={fresh ? "ok" : "warn"} className={className}>
      {label}
    </StatusDot>
  );
}
