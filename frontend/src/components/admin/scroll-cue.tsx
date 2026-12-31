"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

/**
 * A tab strip that scrolls sideways on a phone: the tab in use is brought into
 * view, and a hairline with a chevron marks each side that holds more.
 */
export function ScrollCue({ active, children }: { active: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });

  useEffect(() => {
    const strip = box.current?.querySelector<HTMLElement>('[role="tablist"]');
    if (!strip) return;
    const read = () =>
      setMore({ left: strip.scrollLeft > 4, right: strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4 });
    // Sideways only: `scrollIntoView` would also move the page.
    const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]');
    if (tab) {
      const from = tab.offsetLeft - strip.offsetLeft;
      if (from < strip.scrollLeft) strip.scrollLeft = from - 16;
      else if (from + tab.offsetWidth > strip.scrollLeft + strip.clientWidth) {
        strip.scrollLeft = from + tab.offsetWidth - strip.clientWidth + 16;
      }
    }
    read();
    strip.addEventListener("scroll", read, { passive: true });
    const resize = new ResizeObserver(read);
    resize.observe(strip);
    return () => {
      strip.removeEventListener("scroll", read);
      resize.disconnect();
    };
  }, [active]);

  return (
    <div ref={box} className="relative">
      {children}
      {more.left ? (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 flex items-center border-r border-control bg-surface px-0.5 text-muted" data-testid="tabs-more-left">
          <ChevronLeft className="size-4" />
        </span>
      ) : null}
      {more.right ? (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 flex items-center border-l border-control bg-surface px-0.5 text-muted" data-testid="tabs-more-right">
          <ChevronRight className="size-4" />
        </span>
      ) : null}
    </div>
  );
}
