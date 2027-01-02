"use client";

import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

import { cx } from "@/components/ui/primitives";

/*
 * The consoles on a wide screen (1280 px up): the list on the left, the open
 * case on the right, both live. A drawer inside `SplitProvider` draws itself
 * into the right column instead of over the page (admin/aml/dialog.tsx); one
 * opened from inside it (a confirmation, a second file) stays a modal.
 */

export interface Split {
  /** The right column, once it is on the page. */
  slot: HTMLElement | null;
  setSlot: (node: HTMLElement | null) => void;
}

export const SplitContext = createContext<Split | null>(null);

export function SplitProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <SplitContext value={{ slot, setSlot }}>{children}</SplitContext>;
}

const WIDE = "(min-width: 1280px)";

export function useWideScreen(): boolean {
  const subscribe = useCallback((changed: () => void) => {
    const query = window.matchMedia(WIDE);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return useSyncExternalStore(subscribe, () => window.matchMedia(WIDE).matches, () => false);
}

/**
 * The list, and beside it the column the open case goes into. With nothing
 * open (or on a narrow screen) the list has the whole width.
 */
export function SplitLayout({ open, children }: { open: boolean; children: ReactNode }) {
  const split = useContext(SplitContext);
  return (
    // With a case open the layout takes back the page's bottom padding, so the sticky column has no gap under it.
    <div className={cx("grid min-w-0 grid-cols-1 items-start", open && "xl:-mb-6 xl:grid-cols-[28rem_minmax(0,1fr)]")}>
      <div className="min-w-0">{children}</div>
      {/* Always here, so a case opened by the URL finds its place on the first render. */}
      <div
        ref={split?.setSlot}
        className={cx("min-w-0 overflow-clip", open ? "hidden xl:sticky xl:top-14 xl:block xl:h-[calc(100dvh-3.5rem)]" : "hidden")}
        data-testid="split-panel"
      />
    </div>
  );
}
