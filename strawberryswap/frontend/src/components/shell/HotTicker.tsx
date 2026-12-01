"use client";

import type { ReactNode } from "react";
import { useApp } from "@/components/AppState";
import { PAIR_FALLBACK } from "@/components/appStateContext";
import { sinceStartPct } from "@/components/earn/VaultCard";
import { useSettings } from "@/components/settings/Settings";
import { IconFlame } from "@/components/ui/icons";
import { StatusDot, TokenIcon } from "@/components/ui/primitives";
import { bpsToPct, fmt } from "@/lib/format";

/** Listed on the RWA desk; they read "feed pending" until a zk-DECO-attested price feed exists (as in Markets). */
const SYNTHETICS = [
  { ticker: "SPY", name: "SPY" },
  { ticker: "NVDA", name: "NVIDIA" },
] as const;

function Item({ icon, label, children }: { icon?: ReactNode; label: string; children?: ReactNode }) {
  return (
    <li className="flex shrink-0 snap-start items-center gap-2 whitespace-nowrap">
      {icon}
      <span className="font-semibold text-ink">{label}</span>
      {children}
    </li>
  );
}

/**
 * "HOT" ticker under the app header: a static strip of the venue's live figures that scrolls sideways by touch,
 * trackpad, shift + wheel or the arrow keys (it takes focus). No item is ever cut short: each stays on one line at its
 * full width. Every value comes from the chain through the shared app state (the pool's spot price and fee, the vault's
 * share price), so the bar adds no requests and never shows a figure the contracts did not report.
 */
export function HotTicker() {
  const { pool, vault } = useApp();
  const { t } = useSettings();
  const ps = pool.state;
  const vs = vault.state;
  const vaultPct = vs ? sinceStartPct(vs.sharePrice) : undefined;

  return (
    <div className="border-b border-line bg-plum-950">
      {/* Below lg the strip runs to the screen edge (the cut-off item says "swipe"); from lg it stops at the content
          edge, in line with the header and the cards. A hairline divides it from the HOT tag. */}
      <div className="mx-auto flex max-w-6xl items-center gap-3 py-2 pl-4 sm:pl-6 lg:pr-6">
        <span className="tag-strawberry shrink-0 py-1 text-[11px] font-semibold uppercase tracking-wider">
          <IconFlame className="h-3.5 w-3.5" />
          {t("ticker.hot")}
        </span>
        <section
          aria-label={t("ticker.label")}
          tabIndex={0}
          className="no-scrollbar focus-ring min-w-0 flex-1 snap-x scroll-pl-3 overflow-x-auto overscroll-x-contain border-l border-line pl-3"
        >
          <ul className="flex w-max items-center gap-6 pr-4 text-sm sm:pr-6 lg:pr-0">
            <Item
              icon={
                <span className="flex -space-x-1.5">
                  <TokenIcon symbol={ps?.symbol0 ?? PAIR_FALLBACK.symbol0} size={18} />
                  <TokenIcon symbol={ps?.symbol1 ?? PAIR_FALLBACK.symbol1} size={18} />
                </span>
              }
              label={`${ps?.symbol0 ?? PAIR_FALLBACK.symbol0}/${ps?.symbol1 ?? PAIR_FALLBACK.symbol1}`}
            >
              {ps ? (
                <>
                  <span className="num text-ink">{fmt(ps.spot, 18, 4)}</span>
                  <StatusDot tone="ok">{t("ticker.live")}</StatusDot>
                </>
              ) : (
                <span className="text-haze">{pool.configured ? "—" : t("ticker.prelaunch")}</span>
              )}
            </Item>
            {ps ? (
              <Item label={t("ticker.fee")}>
                <span className="num text-lavender">{bpsToPct(ps.feeBps)}</span>
              </Item>
            ) : null}
            {vs && vaultPct !== undefined ? (
              <Item icon={<TokenIcon symbol={vs.symbol} size={18} />} label={t("ticker.vault")}>
                <span className={`num ${vaultPct > 0 ? "text-mint" : vaultPct < 0 ? "text-berry-soft" : "text-lavender"}`}>
                  {`${vaultPct > 0 ? "+" : ""}${vaultPct.toFixed(2)}%`}
                </span>
                <span className="text-haze">{t("ticker.sinceStart")}</span>
              </Item>
            ) : null}
            {SYNTHETICS.map((s) => (
              <Item key={s.ticker} icon={<TokenIcon symbol={s.ticker} size={18} />} label={`${s.name} (${t("ticker.synthetic")})`}>
                <span className="text-haze">{t("ticker.feedPending")}</span>
              </Item>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
