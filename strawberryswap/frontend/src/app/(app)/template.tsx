"use client";

import { useRef, type ReactNode } from "react";
import { useIsoLayoutEffect } from "@/hooks/useMotion";
import { staggerIn } from "@/lib/motion";

// The first page of a visit is already painted from the static HTML when this runs, so only later navigations stagger.
let firstPage = true;

/**
 * Route entrance inside the app shell: the page fades and rises (220 ms), and after a client-side navigation its cards
 * and marked rows follow one after another (40 ms apart, capped), before the first paint so nothing flickers.
 */
export default function AppTemplate({ children }: { children: ReactNode }) {
  const page = useRef<HTMLDivElement>(null);
  useIsoLayoutEffect(() => {
    if (firstPage) {
      firstPage = false;
      return;
    }
    if (page.current) staggerIn(page.current.querySelectorAll(".card, [data-stagger]"));
  }, []);
  return (
    <div ref={page} className="route-enter">
      {children}
    </div>
  );
}
