"use client";

import { useEffect, useState, type DependencyList, type RefObject } from "react";

/**
 * Unix seconds, refreshed every `ms`. Undefined until the component has mounted: the static export is prerendered at
 * build time, so time-dependent figures render as skeletons first instead of build-time values that would not hydrate.
 */
export function useNow(ms = 2_000): number | undefined {
  const [now, setNow] = useState<number>();
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Whether a horizontal scroller's content is wider than the scroller itself (re-checked on any resize of either). */
export function useOverflowX<T extends HTMLElement>(ref: RefObject<T | null>, deps: DependencyList = []): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setOver(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callers pass what changes the scroller's content
  }, [ref, ...deps]);
  return over;
}

/** The OS "reduce motion" setting, live. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduced;
}
