"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconClose, IconCopy } from "./icons";
import { useIsoLayoutEffect, usePresence } from "@/hooks/useMotion";
import { DURATION, EASE_OUT, reducedMotion, SPRING } from "@/lib/motion";

/* ------------------------------------------------------------------------------------------------ press + ripple */

/** What counts as a control: every element a click acts on. */
const CONTROL = 'button:not(:disabled), a[href], [role="button"]:not([aria-disabled="true"]), [role="tab"], [role="option"], summary';

function pressScale(el: HTMLElement): number {
  // Large surfaces (a market card, a list row) give less: 4 % of a 1,000 px row would lurch.
  return el.offsetWidth > 360 || el.classList.contains("card") ? 0.985 : 0.96;
}

function ripple(el: HTMLElement, clientX: number, clientY: number): void {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  let host = el.querySelector<HTMLElement>(":scope > .ripple-host");
  if (!host) {
    host = document.createElement("span");
    host.className = "ripple-host";
    host.setAttribute("aria-hidden", "true");
    if (getComputedStyle(el).position === "static") el.style.position = "relative";
    el.appendChild(host);
  }
  const size = Math.max(rect.width, rect.height);
  const dot = document.createElement("span");
  dot.className = "ripple-dot";
  dot.style.width = dot.style.height = `${size}px`;
  dot.style.left = `${clientX - rect.left - size / 2}px`;
  dot.style.top = `${clientY - rect.top - size / 2}px`;
  host.appendChild(dot);
  const a = dot.animate(
    [
      { transform: "scale(0)", opacity: 0.18 },
      { transform: "scale(2.4)", opacity: 0 },
    ],
    { duration: DURATION.ripple, easing: "ease-out" },
  );
  a.onfinish = a.oncancel = () => dot.remove();
}

/**
 * Tactile feedback for every control in the app, installed once at the root: a spring press (scale 0.96, eased back
 * with a small overshoot on release) and a flat translucent ripple from the exact point of contact (the control's own
 * text colour at 18 %, scale 0 → 2.4, 380 ms). Keyboard activation gets the same press and a centred ripple. It uses
 * the individual `scale` property and opacity only, and does nothing under reduced motion.
 */
export function MotionRoot() {
  useEffect(() => {
    let pressed: { el: HTMLElement; anim: Animation } | null = null;

    const pressIn = (el: HTMLElement) => {
      const anim = el.animate([{ scale: "1" }, { scale: String(pressScale(el)) }], { duration: DURATION.press, easing: "ease-out", fill: "forwards" });
      pressed = { el, anim };
    };
    const release = () => {
      const p = pressed;
      pressed = null;
      if (!p) return;
      const from = String(pressScale(p.el));
      p.anim.cancel();
      p.el.animate([{ scale: from }, { scale: "1" }], { duration: DURATION.release, easing: SPRING });
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || reducedMotion()) return;
      const el = (e.target as Element | null)?.closest?.<HTMLElement>(CONTROL);
      if (!el || el.closest("[data-no-press]") || typeof el.animate !== "function") return;
      release();
      pressIn(el);
      ripple(el, e.clientX, e.clientY);
    };
    const onOut = (e: PointerEvent) => {
      if (pressed && !(e.relatedTarget instanceof Node && pressed.el.contains(e.relatedTarget))) release();
    };
    const onClick = (e: MouseEvent) => {
      // detail 0: a click made with the keyboard (Enter / Space).
      if (e.detail !== 0 || reducedMotion()) return;
      const el = (e.target as Element | null)?.closest?.<HTMLElement>(CONTROL);
      if (!el || el.closest("[data-no-press]") || typeof el.animate !== "function") return;
      const r = el.getBoundingClientRect();
      ripple(el, r.left + r.width / 2, r.top + r.height / 2);
      el.animate([{ scale: "1" }, { scale: String(pressScale(el)), offset: 0.35 }, { scale: "1" }], { duration: 260, easing: EASE_OUT });
    };

    document.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    document.addEventListener("pointerup", release, { capture: true, passive: true });
    document.addEventListener("pointercancel", release, { capture: true, passive: true });
    document.addEventListener("pointerout", onOut, { capture: true, passive: true });
    document.addEventListener("dragstart", release, { capture: true, passive: true });
    document.addEventListener("click", onClick, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointerdown", onDown, { capture: true });
      document.removeEventListener("pointerup", release, { capture: true });
      document.removeEventListener("pointercancel", release, { capture: true });
      document.removeEventListener("pointerout", onOut, { capture: true });
      document.removeEventListener("dragstart", release, { capture: true });
      document.removeEventListener("click", onClick, { capture: true });
    };
  }, []);
  return null;
}

/* ------------------------------------------------------------------------------------------------ live figures */

/**
 * Wraps a live figure (a price, a value, a P&L) and flashes a flat tint behind it for 400 ms whenever `value` ticks:
 * mint when it rose, red when it fell. The tint is a separate layer whose opacity animates, so it composites.
 */
export function Flash({ value, children, className = "" }: { value: number | undefined; children: ReactNode; className?: string }) {
  const prev = useRef(value);
  const [tick, setTick] = useState<{ n: number; dir: "up" | "down" } | null>(null);
  useEffect(() => {
    const p = prev.current;
    prev.current = value;
    if (p === undefined || value === undefined || p === value || !Number.isFinite(p) || !Number.isFinite(value)) return;
    setTick((t) => ({ n: (t?.n ?? 0) + 1, dir: value > p ? "up" : "down" }));
  }, [value]);
  return (
    <span className={`flash-host ${className}`}>
      {tick ? <span key={tick.n} aria-hidden className={`flash-tint ${tick.dir === "up" ? "flash-up" : "flash-down"}`} /> : null}
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------------------------------------ tooltip */

/**
 * A hover/focus tooltip that fades in with a 4 px rise. It is drawn in a portal at fixed coordinates, so no truncating
 * or clipping container cuts it, clamped to the viewport, and closed on scroll. Screen readers get `content` in place
 * (visually hidden); the floating copy is decorative.
 */
export function Tooltip({ content, children, side = "top", className = "" }: { content: ReactNode; children: ReactNode; side?: "top" | "bottom"; className?: string }) {
  const host = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const [open, setOpen] = useState(false);
  const { mounted, state } = usePresence(open, 160);

  const show = () => {
    const r = host.current?.getBoundingClientRect();
    if (!r) return;
    setAnchor({ x: r.left + r.width / 2, y: side === "top" ? r.top : r.bottom });
    setOpen(true);
  };
  const hide = () => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    // Only a scroll that moves the trigger closes the bubble (the page, or a scroller around it): the ticker's marquee
    // scrolls all the time and must not.
    const onScroll = (e: Event) => {
      const t = e.target;
      if (t === document || (t instanceof Node && host.current && t.contains(host.current))) close();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  // Keep the bubble inside the viewport (8 px margin).
  useIsoLayoutEffect(() => {
    const t = tip.current;
    if (!t || !anchor) return;
    const half = t.offsetWidth / 2;
    const x = Math.min(Math.max(anchor.x, half + 8), window.innerWidth - half - 8);
    t.style.left = `${x}px`;
  }, [anchor, mounted]);

  return (
    <span ref={host} className={`inline-flex min-w-0 ${className}`} onPointerEnter={show} onPointerLeave={hide} onFocus={show} onBlur={hide}>
      {children}
      <span className="sr-only">{content}</span>
      {mounted && anchor
        ? createPortal(
            <span ref={tip} aria-hidden className={side === "top" ? "tip tip-top" : "tip tip-bottom"} data-state={state} style={{ left: anchor.x, top: anchor.y }}>
              {content}
            </span>,
            document.body,
          )
        : null}
    </span>
  );
}

/* ------------------------------------------------------------------------------------------------ copy */

/**
 * Copy to clipboard with feedback: the copy icon gives way to a check that springs in, and the label cross-fades to
 * "Copied" (both labels share one grid cell, so the button never changes width). Reverts after 1.6 s.
 */
export function CopyButton({
  value,
  label,
  copiedLabel = "Copied",
  className = "btn-secondary",
  iconOnly = false,
}: {
  value: string;
  label: string;
  copiedLabel?: string;
  className?: string;
  iconOnly?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1_600);
    } catch {
      /* clipboard blocked: the value stays selectable where it is shown */
    }
  };
  return (
    <button type="button" onClick={() => void copy()} className={className} aria-label={iconOnly ? label : undefined} data-copied={copied ? "" : undefined}>
      <span aria-hidden className="relative inline-grid h-4 w-4 shrink-0">
        <IconCopy className="swap-icon h-4 w-4" data-on={!copied} />
        <IconCheck className="swap-icon h-4 w-4 text-emerald-400" data-on={copied} />
      </span>
      {iconOnly ? null : (
        <span aria-hidden className="inline-grid">
          <span className="swap-label" data-on={!copied}>
            {label}
          </span>
          <span className="swap-label" data-on={copied}>
            {copiedLabel}
          </span>
        </span>
      )}
      {iconOnly ? null : <span className="sr-only">{label}</span>}
      <span className="sr-only" aria-live="polite">
        {copied ? copiedLabel : ""}
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------------------------------------ notes */

/**
 * A confirmation: a flat, low-contrast surface (3 % white fill, 6 % hairline, zinc-200 text) marked only by a 6 px
 * emerald dot. It rises in when it mounts; `onDismiss` adds a quiet close button.
 */
export function StatusNote({ children, onDismiss, className = "" }: { children: ReactNode; onDismiss?: () => void; className?: string }) {
  return (
    <div role="status" className={`note-surface note-in ${className}`}>
      <span aria-hidden className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
      <span className="min-w-0 flex-1">{children}</span>
      {onDismiss ? (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="icon-btn -my-0.5 -mr-1.5 h-6 w-6 text-zinc-500 hover:text-zinc-300">
          <IconClose className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * A confirmation that comes and goes: it opens (height and opacity) when `message` is set, dismisses itself after
 * `autoHideMs` or on its close button, and collapses smoothly when it leaves (the text stays during the exit).
 */
export function TransientNote({ message, onClear, autoHideMs = 6_000, className = "" }: { message: string | undefined; onClear: () => void; autoHideMs?: number; className?: string }) {
  const [text, setText] = useState(message);
  const clear = useRef(onClear);
  clear.current = onClear;
  useEffect(() => {
    if (message) setText(message);
  }, [message]);
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => clear.current(), autoHideMs);
    return () => clearTimeout(t);
  }, [message, autoHideMs]);
  const { mounted, state } = usePresence(!!message, DURATION.row);
  if (!mounted || !text) return null;
  return (
    <div className="collapse-y" data-state={state}>
      <div>
        <div className={className}>
          <StatusNote onDismiss={() => clear.current()}>{text}</StatusNote>
        </div>
      </div>
    </div>
  );
}
