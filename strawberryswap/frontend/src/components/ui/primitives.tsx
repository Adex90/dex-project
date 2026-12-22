"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useGlider, usePresence } from "@/hooks/useMotion";
import { isUsdSymbol, shortAddr } from "@/lib/format";
import { IconCheck, IconChevron, IconClock } from "./icons";
import { StatusNote, Tooltip } from "./motion";

/* ------------------------------------------------------------------------------------------------ surfaces */

/** Card: a solid plum surface with a 1px hairline (globals.css `.card`). Flat: one colour, no shadow. */
export function Card({ children, className = "", as: Tag = "section", ...rest }: { children: ReactNode; className?: string; as?: "section" | "div" | "article" | "aside" } & Record<string, unknown>) {
  return (
    <Tag className={`card ${className}`} {...rest}>
      {children}
    </Tag>
  );
}

export function CardHeader({ icon, title, subtitle, right }: { icon?: ReactNode; title: ReactNode; subtitle?: ReactNode; right?: ReactNode }) {
  return (
    <header className="mb-4 flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        {icon ? <span className="icon-tile h-9 w-9 [&>svg]:h-[18px] [&>svg]:w-[18px]">{icon}</span> : null}
        <div className="min-w-0">
          <h2 className="card-title truncate">{title}</h2>
          {subtitle ? <p className="text-sm text-lavender">{subtitle}</p> : null}
        </div>
      </div>
      {right ? <div className="flex shrink-0 items-center gap-2">{right}</div> : null}
    </header>
  );
}

export function PageHeader({ title, subtitle, right }: { title: string; subtitle: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
        <p className="mt-1 max-w-2xl text-lavender">{subtitle}</p>
      </div>
      {right}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ async states */

/**
 * A flat plum placeholder shaped like the content it stands in for, breathing between two card surfaces (no shimmer
 * gradient; still under reduced motion). Purely decorative: wrap regions in <Loading> for screen readers.
 */
export function Skeleton({ className = "h-5 w-24", style }: { className?: string; style?: CSSProperties }) {
  return <span aria-hidden className={`skeleton ${className}`} style={style} />;
}

/** Marks a region as loading for assistive tech while its skeletons render. */
export function Loading({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div aria-busy="true" className={className}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

/** Content arriving after a skeleton fades in instead of popping. Size the skeleton like the content to avoid layout shift. */
export function Reveal({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`animate-fade-in ${className}`}>{children}</div>;
}

/* ------------------------------------------------------------------------------------------------ figures */

type Tone = "default" | "mint" | "berry" | "blush";
const toneText: Record<Tone, string> = { default: "text-ink", mint: "text-mint", berry: "text-berry-soft", blush: "text-blush" };

/**
 * One figure in a mini-card. `value === undefined` while loading draws a skeleton of the same height (no layout shift).
 */
export function StatTile({ label, value, sub, tone = "default", loading = false }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: Tone; loading?: boolean }) {
  return (
    <div className="card-inset min-w-0">
      <div className="eyebrow">{label}</div>
      <div className="mt-1 h-8">
        {loading ? (
          <Skeleton className="mt-1 h-6 w-28" />
        ) : (
          <Reveal>
            <span className={`num block truncate text-xl font-semibold leading-8 ${toneText[tone]}`}>{value}</span>
          </Reveal>
        )}
      </div>
      <div className="mt-0.5 h-4 truncate text-xs text-haze">{loading ? null : sub}</div>
    </div>
  );
}

/** Label-left / value-right row. */
export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5 text-sm">
      <span className="shrink-0 whitespace-nowrap text-lavender">{label}</span>
      <span className="num min-w-0 truncate text-right text-ink">{children}</span>
    </div>
  );
}

/**
 * A hex address, hash or other technical identifier: Inter with tabular digits and a plain zero, like every figure,
 * shortened (0x7099…79C8) unless `full`, with the whole value on hover.
 */
export function Addr({ value, full = false, className = "" }: { value: string | undefined; full?: boolean; className?: string }) {
  if (!value) return <span className={className}>—</span>;
  if (full) return <span className={`num ${className}`}>{value}</span>;
  return (
    <Tooltip content={<span className="num">{value}</span>} className={className}>
      <span aria-hidden className="num">
        {shortAddr(value)}
      </span>
    </Tooltip>
  );
}

/* ------------------------------------------------------------------------------------------------ status */

export type StatusTone = "ok" | "warn" | "err" | "idle";
const DOT: Record<StatusTone, string> = { ok: "bg-mint", warn: "bg-blush", err: "bg-berry", idle: "bg-haze" };

/** A live state (ready, live, active, verified…): a solid 6px dot and plain text. No container, no border. */
export function StatusDot({ tone, children, className = "" }: { tone: StatusTone; children: ReactNode; className?: string }) {
  return (
    <span className={`status text-lavender ${className}`}>
      <span aria-hidden className={`dot ${DOT[tone]}`} />
      {children}
    </span>
  );
}

/** The shielded wallet's phases as status dots. */
export const PHASE_TONE: Record<"locked" | "unlocking" | "syncing" | "ready" | "error", StatusTone> = {
  locked: "idle",
  unlocking: "warn",
  syncing: "warn",
  ready: "ok",
  error: "err",
};

export type TagTone = "mint" | "blush" | "berry" | "strawberry" | "neutral";
const TAG: Record<TagTone, string> = { mint: "tag-mint", blush: "tag-blush", berry: "tag-berry", strawberry: "tag-strawberry", neutral: "tag-neutral" };

/** A list, order or market state (settled, pending, queued, expired…): a soft rectangular tag, no border. */
export function Tag({ tone = "neutral", children, className = "", title }: { tone?: TagTone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span className={`${TAG[tone]} ${className}`} title={title}>
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------------------------------------ notices */

/** Pre-launch state for a contract that is not deployed yet: a calm status line, no developer instructions. */
export function PreLaunch({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return (
    <div role="status" className={`card-inset flex items-start gap-3 ${className}`}>
      <span className="icon-tile h-9 w-9">
        <IconClock className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0">
        <span className="block font-semibold text-ink">{title}</span>
        <span className="mt-1 block text-sm text-lavender">{children}</span>
      </span>
    </div>
  );
}

export function Notice({ tone, children, className = "" }: { tone: "warn" | "err" | "ok" | "info"; children: ReactNode; className?: string }) {
  if (tone === "ok") return <StatusNote className={className}>{children}</StatusNote>;
  const style = {
    warn: "border-blush/25 bg-blush/[0.08] text-blush",
    err: "border-berry/30 bg-berry/[0.08] text-berry-soft",
    ok: "border-mint/25 bg-mint/[0.08] text-mint",
    info: "border-line bg-plum-900 text-lavender",
  }[tone];
  return (
    <p role={tone === "err" ? "alert" : "status"} className={`note-in break-words rounded-xl border px-4 py-3 text-sm leading-snug ${style} ${className}`}>
      {children}
    </p>
  );
}

/**
 * A standing disclosure or aside that is not an alert: a flat, low-contrast surface (3 % white fill, 6 % white
 * hairline) in muted neutral text, so it informs without competing with the card's figures and actions.
 */
export function SurfaceNote({ icon, children, className = "" }: { icon?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <p role="note" className={`flex items-start gap-2.5 rounded-xl border border-white/[0.06] bg-white/[0.03] px-4 py-3 text-sm leading-snug text-zinc-400 ${className}`}>
      {icon ? <span aria-hidden className="mt-0.5 shrink-0 text-zinc-500 [&>svg]:h-4 [&>svg]:w-4">{icon}</span> : null}
      <span className="min-w-0">{children}</span>
    </p>
  );
}

/* ------------------------------------------------------------------------------------------------ tabs / segmented */

/**
 * Tabs and segmented filters. The active option is solid strawberry with its glow; the rest are plain text. With
 * `idPrefix` it is an ARIA tablist (arrow keys move between tabs); without, a plain button group.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  idPrefix,
  className = "",
}: {
  options: readonly { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
  idPrefix?: string;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const host = useRef<HTMLDivElement>(null);
  const glider = useRef<HTMLSpanElement>(null);
  useGlider(host, glider, [value, options.length]);
  const onKey = (e: KeyboardEvent, i: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = (i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length;
    const opt = options.at(next);
    if (!opt) return;
    onChange(opt.value);
    refs.current.at(next)?.focus();
  };
  return (
    <div ref={host} role={idPrefix ? "tablist" : "group"} aria-label={label} className={`tabs glide-host ${className}`}>
      <span ref={glider} aria-hidden className="glider glider-strawberry" />
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role={idPrefix ? "tab" : undefined}
            id={idPrefix ? `${idPrefix}-tab-${o.value}` : undefined}
            aria-controls={idPrefix ? `${idPrefix}-panel-${o.value}` : undefined}
            aria-selected={idPrefix ? on : undefined}
            aria-pressed={idPrefix ? undefined : on}
            tabIndex={idPrefix && !on ? -1 : 0}
            onKeyDown={idPrefix ? (e) => onKey(e, i) : undefined}
            onClick={() => onChange(o.value)}
            className={`tab text-xs sm:text-sm ${on ? "tab-on glide-on" : "tab-off"}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idPrefix, value, active, children }: { idPrefix: string; value: string; active: boolean; children: ReactNode }) {
  if (!active) return null;
  return (
    <div role="tabpanel" id={`${idPrefix}-panel-${value}`} aria-labelledby={`${idPrefix}-tab-${value}`} className="animate-fade-in">
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ tokens */

const PALETTE = ["#6b33ad", "#c8006a", "#00875a", "#4a1f80"] as const;

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

/** Flat circular token icon drawn from the on-chain symbol (no logo files, no third-party image hosts). */
export function TokenIcon({ symbol, size = 28 }: { symbol: string | undefined; size?: number }) {
  const s = (symbol ?? "?").toUpperCase();
  const isBerry = s.includes("BERRY");
  const isUsd = isUsdSymbol(s);
  const fill = isBerry ? "#ff2e63" : isUsd ? "#00c46a" : (PALETTE.at(hash(s) % PALETTE.length) ?? "#6b33ad");
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden focusable={false} className="shrink-0 rounded-full">
      <circle cx="16" cy="16" r="16" fill={fill} />
      {isBerry ? (
        <g>
          <path d="M16 11.5c4.4-1.2 8 1 8 5.2 0 4.6-4.2 8.6-8 10.3-3.8-1.7-8-5.7-8-10.3 0-4.2 3.6-6.4 8-5.2Z" fill="#ffe1ea" />
          <path d="M16 12c-1.6-2.6-4.4-3.2-6-2 2 .8 3.8 1.6 6 2Zm0 0c1.6-2.6 4.4-3.2 6-2-2 .8-3.8 1.6-6 2Zm0 0c-.6-2.6 0-4.6 1.2-5.6" stroke="#00c46a" strokeWidth="1.4" fill="#00c46a" strokeLinecap="round" />
          <g fill="#ff2e63">
            <circle cx="13.5" cy="16" r="0.9" />
            <circle cx="18.5" cy="16" r="0.9" />
            <circle cx="16" cy="19.5" r="0.9" />
            <circle cx="12.8" cy="20.5" r="0.8" />
            <circle cx="19.2" cy="20.5" r="0.8" />
          </g>
        </g>
      ) : (
        <text x="16" y="20.5" textAnchor="middle" fontSize={isUsd ? 14 : 11} fontWeight="700" fill={isUsd ? "#080214" : "#f7eefe"} fontFamily="inherit">
          {isUsd ? "$" : s.slice(0, 2)}
        </text>
      )}
    </svg>
  );
}

/**
 * Token picker: a flat dropdown on the card surface (not the browser's select element, so no OS highlight). A button opens a listbox
 * of the pool's tokens; arrow keys, Home/End, Enter/Space and Escape work as in a native select, and a click outside
 * closes it. Options always show the tokens' symbols.
 */
export function TokenSelect<V extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled,
}: {
  value: V;
  options: readonly { value: V; symbol: string }[];
  onChange: (v: V) => void;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { mounted, state } = usePresence(open, 160);
  const selected = Math.max(0, options.findIndex((o) => o.value === value));
  const [active, setActive] = useState(selected);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const current = options.at(selected);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => list.current?.focus());
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const show = () => {
    setActive(selected);
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  const pick = (i: number) => {
    const o = options.at(i);
    if (o && o.value !== value) onChange(o.value);
    close(true);
  };
  const onButtonKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      show();
    }
  };
  const onListKey = (e: KeyboardEvent) => {
    const last = options.length - 1;
    if (e.key === "ArrowDown") setActive((i) => (i >= last ? 0 : i + 1));
    else if (e.key === "ArrowUp") setActive((i) => (i <= 0 ? last : i - 1));
    else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(last);
    else if (e.key === "Enter" || e.key === " ") pick(active);
    else if (e.key === "Escape") close(true);
    else if (e.key === "Tab") close(false);
    else return;
    if (e.key !== "Tab") e.preventDefault();
  };

  return (
    <span ref={wrap} className="relative inline-flex shrink-0">
      <button
        ref={button}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={mounted ? listId : undefined}
        aria-label={`${ariaLabel}: ${current?.symbol ?? ""}`}
        disabled={disabled}
        onClick={() => (open ? close(false) : show())}
        onKeyDown={onButtonKey}
        className={`focus-ring lift inline-flex h-10 items-center gap-2 rounded-xl border bg-plum-800 py-1 pl-1.5 pr-3 text-base font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-60 ${
          open ? "border-white/[0.16]" : "border-line"
        }`}
      >
        <TokenIcon symbol={current?.symbol} size={30} />
        <span>{current?.symbol}</span>
        <IconChevron className={`h-4 w-4 text-lavender transition-transform duration-200 ease-out ${open ? "rotate-180" : ""}`} />
      </button>
      {mounted ? (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          data-state={state}
          tabIndex={-1}
          aria-label={ariaLabel}
          aria-activedescendant={`${listId}-${active}`}
          onKeyDown={onListKey}
          className="pop absolute left-0 top-full z-50 mt-1.5 min-w-[11rem] origin-top-left rounded-xl border border-line-strong bg-plum-900 p-1 outline-none"
        >
          {options.map((o, i) => {
            const isSel = i === selected;
            return (
              <li
                key={String(o.value)}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={isSel}
                onPointerEnter={() => setActive(i)}
                onClick={() => pick(i)}
                style={{ animationDelay: `${40 + i * 35}ms` }}
                className={`opt-in flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-semibold transition-colors duration-100 ${i === active ? "bg-white/[0.06] text-ink" : "text-lavender"}`}
              >
                <TokenIcon symbol={o.symbol} size={22} />
                <span className="flex-1">{o.symbol}</span>
                {isSel ? <IconCheck className="h-4 w-4 text-strawberry" /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </span>
  );
}

/* ------------------------------------------------------------------------------------------------ sparkline */

/**
 * Tiny line chart: a single flat line, mint when the series ends at or above its start, red below. `pending` draws a
 * dashed baseline: used when there is no feed, so the card never shows invented numbers.
 */
export function Sparkline({ points, pending = false, className = "h-10 w-full" }: { points: number[]; pending?: boolean; className?: string }) {
  const W = 120;
  const H = 40;
  if (pending || points.length === 0) {
    return (
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} aria-hidden focusable={false}>
        <path d={`M2 ${H / 2}H${W - 2}`} stroke="#8f78b3" strokeOpacity="0.5" strokeWidth="1.5" strokeDasharray="4 5" fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
    );
  }
  const series = points.length === 1 ? [points[0]!, points[0]!] : points;
  const lo = Math.min(...series);
  const hi = Math.max(...series);
  const span = hi - lo || 1;
  const x = (i: number) => 2 + (i / (series.length - 1)) * (W - 4);
  const y = (v: number) => (hi === lo ? H / 2 : 4 + (1 - (v - lo) / span) * (H - 8));
  const line = series.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)} ${y(v).toFixed(2)}`).join("");
  const up = (series.at(-1) ?? 0) >= (series.at(0) ?? 0);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} aria-hidden focusable={false}>
      <path d={line} stroke={up ? "#00ff88" : "#ff1a53"} strokeWidth="1.75" fill="none" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
