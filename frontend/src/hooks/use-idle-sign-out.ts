"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { isIdle } from "@/lib/security";

/** What counts as activity in this tab. */
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;
/** How often the tab checks; the sign-out lands within this much of the timeout. */
const CHECK_EVERY_MS = 10_000;
/** How long before the sign-out the person is warned. */
export const WARN_BEFORE_MS = 120_000;

/**
 * Calls `onIdle` once after `minutes` without a click, key, touch, scroll or
 * pointer move in this tab. A hidden tab counts as idle: when it comes back
 * after the timeout, it signs out at once. Background polling does not count:
 * only the person does.
 *
 * The server keeps its own clock (requests count there), so a closed laptop
 * ends the session on the server too; this one covers an open, unattended
 * tab whose dashboard keeps polling.
 *
 * Two minutes before, `endsAt` is the instant of the sign-out: the page warns,
 * and from then only `stay` (or a key or a press, which answer the warning)
 * restarts the clock, so a brushed mouse does not dismiss it unread.
 */
export function useIdleSignOut(minutes: number, onIdle: () => void) {
  const [endsAt, setEndsAt] = useState<number | null>(null);
  const stayRef = useRef<() => void>(() => undefined);
  const stay = useCallback(() => stayRef.current(), []);
  const latest = useRef(onIdle);
  useEffect(() => {
    latest.current = onIdle;
  });

  useEffect(() => {
    let last = Date.now();
    let fired = false;
    let warned = false;
    const restart = () => {
      last = Date.now();
      warned = false;
      setEndsAt(null);
    };
    stayRef.current = restart;
    const bump = () => {
      if (!warned) last = Date.now();
    };
    const check = () => {
      if (fired) return;
      if (isIdle(last, minutes)) {
        fired = true;
        latest.current();
        return;
      }
      const end = last + minutes * 60_000;
      if (!warned && Date.now() >= end - WARN_BEFORE_MS) {
        warned = true;
        setEndsAt(end);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") check();
    };
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, bump, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => {
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, bump, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(timer);
    };
  }, [minutes]);

  return { endsAt, stay };
}
