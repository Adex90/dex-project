"use client";

import { useEffect, useLayoutEffect, useRef, useState, type DependencyList, type RefObject } from "react";
import { DURATION, EASE_OUT, reducedMotion } from "@/lib/motion";

// useLayoutEffect warns during the static prerender; it only matters in the browser.
export const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export type PresenceState = "open" | "closed";

/**
 * Keeps an element mounted while it animates out. `state` starts "closed" on mount and turns "open" on the next
 * frame (so CSS transitions run in), turns "closed" when `open` goes false, and `mounted` drops `exitMs` later.
 */
export function usePresence(open: boolean, exitMs: number = DURATION.panel): { mounted: boolean; state: PresenceState } {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<PresenceState>("closed");
  useEffect(() => {
    if (open) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setState("open"));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setState("closed");
    const t = setTimeout(() => setMounted(false), reducedMotion() ? 0 : exitMs);
    return () => clearTimeout(t);
  }, [open, exitMs]);
  return { mounted, state };
}

/**
 * The sliding active indicator of a tab group. `host` contains the tabs and `glider` (a span rendered first, styled by
 * `.glider`); the active tab carries `.glide-on`. The glider is sized and placed on the active tab, and slides to the
 * next one with a FLIP transform (translate + scaleX from the old box), so only `transform` animates. It re-measures on
 * resize (fonts, language, layout) without animating, and marks the host `data-glide="ready"` so the active tab can
 * drop its own fill.
 */
export function useGlider(host: RefObject<HTMLElement | null>, glider: RefObject<HTMLElement | null>, deps: DependencyList): void {
  const last = useRef<{ x: number; y: number; w: number } | null>(null);
  useIsoLayoutEffect(() => {
    const h = host.current;
    const g = glider.current;
    if (!h || !g) return;
    const place = (animate: boolean) => {
      const on = h.querySelector<HTMLElement>(":scope > .glide-on");
      if (!on) {
        delete h.dataset.glide;
        last.current = null;
        return;
      }
      const x = on.offsetLeft;
      const y = on.offsetTop;
      const w = on.offsetWidth;
      g.style.width = `${w}px`;
      g.style.height = `${on.offsetHeight}px`;
      g.style.transform = `translate(${x}px, ${y}px)`;
      const prev = last.current;
      if (animate && prev && (prev.x !== x || prev.w !== w) && w > 0 && typeof g.animate === "function" && !reducedMotion()) {
        g.animate(
          [{ transform: `translate(${prev.x}px, ${prev.y}px) scaleX(${prev.w / w})` }, { transform: `translate(${x}px, ${y}px) scaleX(1)` }],
          { duration: DURATION.glide, easing: EASE_OUT },
        );
      }
      last.current = { x, y, w };
      h.dataset.glide = "ready";
    };
    place(true);
    const ro = new ResizeObserver(() => place(false));
    ro.observe(h);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callers pass what moves the active tab
  }, deps);
}

export interface PresentItem<T> {
  key: string;
  item: T;
  state: PresenceState;
}

/**
 * A list whose rows animate in and out. A new key enters "closed" and opens on the next frame; a removed key stays,
 * "closed", for `exitMs` before it is dropped (and keeps its last data meanwhile). Rows present at first render start
 * "open": they arrive with the page. Membership is tracked by key, so callers may pass a fresh array on every render.
 */
export function useListPresence<T>(items: readonly T[], keyOf: (item: T) => string, exitMs: number = DURATION.row): PresentItem<T>[] {
  const [rows, setRows] = useState<PresentItem<T>[]>(() => items.map((item) => ({ key: keyOf(item), item, state: "open" })));
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const latest = new Map(items.map((item) => [keyOf(item), item]));
  const signature = Array.from(latest.keys()).join("\u0000");

  useEffect(() => {
    const incoming = new Map(items.map((item) => [keyOf(item), item]));
    const current = rowsRef.current;
    const known = new Set(current.map((r) => r.key));
    const next: PresentItem<T>[] = current.map((r) => {
      const fresh = incoming.get(r.key);
      return fresh !== undefined ? { key: r.key, item: fresh, state: "open" } : { ...r, state: "closed" };
    });
    let entered = false;
    items.forEach((item, i) => {
      const k = keyOf(item);
      if (known.has(k)) return;
      entered = true;
      next.splice(Math.min(i, next.length), 0, { key: k, item, state: "closed" });
    });
    for (const [k, id] of Array.from(timers.current.entries())) {
      if (!incoming.has(k)) continue;
      clearTimeout(id);
      timers.current.delete(k);
    }
    for (const r of next) {
      if (incoming.has(r.key) || timers.current.has(r.key)) continue;
      const k = r.key;
      timers.current.set(
        k,
        setTimeout(
          () => {
            timers.current.delete(k);
            setRows((rs) => rs.filter((x) => x.key !== k));
          },
          reducedMotion() ? 0 : exitMs,
        ),
      );
    }
    setRows(next);
    if (!entered) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setRows((rs) => rs.map((r) => (incoming.has(r.key) ? { ...r, state: "open" } : r))));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- membership is what matters; data is read fresh below
  }, [signature, exitMs]);

  useEffect(() => {
    const t = timers.current;
    return () => {
      for (const id of t.values()) clearTimeout(id);
      t.clear();
    };
  }, []);

  // Present rows always show their latest data; leaving rows keep what they had.
  return rows.map((r) => {
    const fresh = latest.get(r.key);
    return fresh !== undefined && r.state === "open" ? { ...r, item: fresh } : r;
  });
}
