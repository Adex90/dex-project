"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useApp } from "@/components/AppState";
import { PAIR_FALLBACK } from "@/components/appStateContext";
import { useSettings } from "@/components/settings/Settings";
import { IconPause, IconPlay, IconZap } from "@/components/ui/icons";
import { Flash } from "@/components/ui/motion";
import { Skeleton, StatusDot, TokenIcon } from "@/components/ui/primitives";
import { useReducedMotion } from "@/hooks/useUi";
import { bpsToPct, fmt } from "@/lib/format";
import { signedEdgePct, spotGap } from "@/lib/oracleCheck";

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
  const { pool } = useApp();
  const { t } = useSettings();
  const ps = pool.state;
  const oracle = ps?.oracle;
  const gap = ps && oracle ? spotGap(ps.spot, oracle.price) : undefined;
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
        <>
          <Item label={t("ticker.oracle")}>
            {oracle && oracle.price > 0n ? (
              <Flash value={Number(oracle.price) / 1e18} className="num text-ink">
                {fmt(oracle.price, 18, 4)}
              </Flash>
            ) : (
              <span className="text-haze">—</span>
            )}
            {oracle ? <StatusDot tone={oracle.fresh ? "ok" : "warn"}>{t(oracle.fresh ? "ticker.fresh" : "ticker.stale")}</StatusDot> : null}
          </Item>
          {gap ? (
            <Item label={t("ticker.gap")}>
              <span className="num text-lavender">{signedEdgePct(gap)}</span>
            </Item>
          ) : null}
          <Item label={t("ticker.reserves")}>
            <span className="num text-lavender">
              {fmt(ps.reserve0, 18, 0)} {ps.symbol0} · {fmt(ps.reserve1, 18, 0)} {ps.symbol1}
            </span>
          </Item>
          {ps.rules ? (
            <Item label={t("ticker.fee")}>
              <span className="num text-lavender">{bpsToPct(ps.rules.feeBps)}</span>
            </Item>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * The pool's ticker under the app header: a continuous marquee of its price, the oracle it is checked against, its
 * reserves and its fee, all read from the chain through the shared app state.
 *
 * The strip is a real horizontal scroller with the items repeated end to end, so the loop has no gap, and it moves by
 * advancing its scroll position: touch, trackpad, shift + wheel and the arrow keys still scroll it by hand. The motion
 * eases to a stop under the pointer, while the strip has focus and for a moment after a manual scroll, and the pause
 * button stops it for good. With "reduce motion" set, it is a still strip that scrolls by hand only.
 */
export function PoolTicker() {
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
          <IconZap className="h-3.5 w-3.5" />
          {t("ticker.pool")}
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
