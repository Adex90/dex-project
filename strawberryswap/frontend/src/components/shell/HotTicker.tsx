"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useApp } from "@/components/AppState";
import { PAIR_FALLBACK } from "@/components/appStateContext";
import { sinceStartPct } from "@/components/earn/VaultCard";
import { useSettings } from "@/components/settings/Settings";
import { IconFlame, IconPause, IconPlay } from "@/components/ui/icons";
import { Flash } from "@/components/ui/motion";
import { Skeleton, StatusDot, TokenIcon } from "@/components/ui/primitives";
import { useNow, useReducedMotion } from "@/hooks/useUi";
import { bpsToPct, fmt } from "@/lib/format";
import { change24h, fmtIndex, indexPrice, SYNTH_MARKETS } from "@/lib/synthetic";

/** Marquee speed, px per second. */
const SPEED = 36;
/** After a touch, drag or wheel, the strip waits this long before it moves again. */
const RESUME_MS = 1_800;

function Item({ icon, label, children }: { icon?: ReactNode; label: string; children?: ReactNode }) {
  return (
    <li className="flex shrink-0 items-center gap-2 whitespace-nowrap">
      {icon}
      <span className="font-semibold text-ink">{label}</span>
      {children}
    </li>
  );
}

/** The ticker's items, rendered once per copy of the loop. */
function Items() {
  const { pool, vault } = useApp();
  const { t } = useSettings();
  const now = useNow(2_000);
  const ps = pool.state;
  const vs = vault.state;
  const vaultPct = vs ? sinceStartPct(vs.sharePrice) : undefined;
  const pair = `${ps?.symbol0 ?? PAIR_FALLBACK.symbol0}/${ps?.symbol1 ?? PAIR_FALLBACK.symbol1}`;

  return (
    <>
      <Item
        icon={
          <span className="flex -space-x-1.5">
            <TokenIcon symbol={ps?.symbol0 ?? PAIR_FALLBACK.symbol0} size={18} />
            <TokenIcon symbol={ps?.symbol1 ?? PAIR_FALLBACK.symbol1} size={18} />
          </span>
        }
        label={pair}
      >
        {ps ? (
          <>
            <Flash value={Number(ps.spot) / 1e18} className="num text-ink">
              {fmt(ps.spot, 18, 4)}
            </Flash>
            <StatusDot tone="ok">{t("ticker.live")}</StatusDot>
          </>
        ) : pool.configured && !pool.error ? (
          <Skeleton className="h-4 w-20" />
        ) : (
          <span className="text-haze">{pool.configured ? "—" : t("ticker.prelaunch")}</span>
        )}
      </Item>
      {ps ? (
        <Item label={t("ticker.fee")}>
          <span className="num text-lavender">{bpsToPct(ps.feeBps)}</span>
        </Item>
      ) : null}
      {vault.configured ? (
        <Item icon={vs ? <TokenIcon symbol={vs.symbol} size={18} /> : undefined} label={t("ticker.vault")}>
          {vaultPct !== undefined ? (
            <>
              <span className={`num ${vaultPct > 0 ? "text-mint" : vaultPct < 0 ? "text-berry-soft" : "text-lavender"}`}>
                {`${vaultPct > 0 ? "+" : ""}${vaultPct.toFixed(2)}%`}
              </span>
              <span className="text-haze">{t("ticker.sinceStart")}</span>
            </>
          ) : vault.error ? (
            <span className="text-haze">—</span>
          ) : (
            <Skeleton className="h-4 w-24" />
          )}
        </Item>
      ) : null}
      {SYNTH_MARKETS.map((m) => {
        const change = now === undefined ? undefined : change24h(m, now);
        return (
          <Item key={m.symbol} icon={<TokenIcon symbol={m.symbol} size={18} />} label={m.symbol}>
            {now === undefined || change === undefined ? (
              <Skeleton className="h-4 w-24" />
            ) : (
              <>
                <Flash value={indexPrice(m, now)} className="num text-ink">
                  {fmtIndex(indexPrice(m, now))}
                </Flash>
                <span className={`num ${change >= 0 ? "text-mint" : "text-berry-soft"}`}>{`${change >= 0 ? "+" : ""}${change.toFixed(2)}%`}</span>
                <span className="text-[11px] text-haze" title="Simulated testnet oracle, not market data">
                  {t("ticker.simulated")}
                </span>
              </>
            )}
          </Item>
        );
      })}
    </>
  );
}

/**
 * "HOT" ticker under the app header: a continuous marquee of the venue's figures. The pool and the vault come from the
 * chain through the shared app state; the synthetic markets come from the simulated testnet oracle and say so.
 *
 * The strip is a real horizontal scroller with the items repeated end to end, so the loop has no gap, and it moves by
 * advancing its scroll position: touch, trackpad, shift + wheel and the arrow keys still scroll it by hand. The motion
 * eases to a stop under the pointer, while the strip has focus and for a moment after a manual scroll, and the pause
 * button stops it for good. With "reduce motion" set, it is a still strip that scrolls by hand only.
 */
export function HotTicker() {
  const { t } = useSettings();
  const reduced = useReducedMotion();
  const [stopped, setStopped] = useState(false);
  const strip = useRef<HTMLElement>(null);
  const first = useRef<HTMLUListElement>(null);
  const [copies, setCopies] = useState(2);
  const hold = useRef({ hover: false, focus: false, until: 0, stopped: false });
  useEffect(() => {
    hold.current.stopped = stopped;
  }, [stopped]);

  // Enough copies that the visible window never runs past the last one: one period (a copy's width) plus the strip.
  useEffect(() => {
    const el = strip.current;
    const one = first.current;
    if (!el || !one) return;
    const fit = () => {
      const period = one.offsetWidth;
      if (period > 0) setCopies(Math.max(2, Math.ceil(el.clientWidth / period) + 1));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    ro.observe(one);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = strip.current;
    const one = first.current;
    if (!el || !one || reduced) return;
    let raf = 0;
    let last = performance.now();
    let speed = 0;
    let pos = el.scrollLeft;
    const frame = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const h = hold.current;
      const manual = now < h.until;
      const target = h.hover || h.focus || h.stopped || manual || document.hidden ? 0 : SPEED;
      speed += (target - speed) * Math.min(1, dt * 5); // ~200 ms ease in and out
      const period = one.offsetWidth;
      if (manual) {
        pos = el.scrollLeft; // follow the hand, never fight it
      } else if (period > 0) {
        if (Math.abs(el.scrollLeft - pos) > 2) pos = el.scrollLeft; // a scroll we did not make
        pos += speed * dt;
        if (pos >= period) pos -= period; // the next copy is identical: the wrap is invisible
        if (pos < 0) pos += period;
        if (Math.abs(el.scrollLeft - pos) >= 0.5) el.scrollLeft = pos;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [reduced]);

  const handOn = () => {
    hold.current.until = performance.now() + RESUME_MS;
  };

  return (
    <div className="border-b border-line bg-plum-950">
      <div className="mx-auto flex max-w-[90rem] items-center gap-3 py-2 pl-4 sm:pl-6 lg:pr-6">
        <span className="tag-strawberry shrink-0 py-1 text-[11px] font-semibold uppercase tracking-wider">
          <IconFlame className="h-3.5 w-3.5" />
          {t("ticker.hot")}
        </span>
        {!reduced ? (
          <button
            type="button"
            className="icon-btn h-6 w-6 shrink-0"
            aria-label={stopped ? t("ticker.play") : t("ticker.pause")}
            aria-pressed={stopped}
            title={stopped ? t("ticker.play") : t("ticker.pause")}
            onClick={() => setStopped((s) => !s)}
          >
            {stopped ? <IconPlay className="h-3.5 w-3.5" /> : <IconPause className="h-3.5 w-3.5" />}
          </button>
        ) : null}
        <section
          ref={strip}
          aria-label={t("ticker.label")}
          tabIndex={0}
          className="no-scrollbar focus-ring min-w-0 flex-1 overflow-x-auto overscroll-x-contain border-l border-line"
          onPointerEnter={(e) => {
            if (e.pointerType === "mouse") hold.current.hover = true;
          }}
          onPointerLeave={() => {
            hold.current.hover = false;
          }}
          onFocus={() => {
            hold.current.focus = true;
          }}
          onBlur={() => {
            hold.current.focus = false;
          }}
          onPointerDown={handOn}
          onTouchStart={handOn}
          onTouchMove={handOn}
          onWheel={handOn}
          onKeyDown={handOn}
        >
          <div className="flex w-max text-sm">
            <ul ref={first} className="flex items-center gap-6 pl-3 pr-3">
              <Items />
            </ul>
            {reduced
              ? null
              : Array.from({ length: copies - 1 }, (_, i) => (
                  <ul key={i} aria-hidden className="flex items-center gap-6 pl-3 pr-3">
                    <Items />
                  </ul>
                ))}
          </div>
        </section>
      </div>
    </div>
  );
}
