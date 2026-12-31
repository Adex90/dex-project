"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

/** The fade beside a chevron: 24 px of the card's ground in six steps, so no letter ends hard against the arrow. */
const FADE = ["bg-surface/95", "bg-surface/85", "bg-surface/70", "bg-surface/55", "bg-surface/35", "bg-surface/15"];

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
    // Sideways only: `scrollIntoView` would also move the page. In the middle, clear of both cues.
    const center = () => {
      const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]');
      if (tab) strip.scrollLeft = tab.offsetLeft - strip.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
    };
    const read = () =>
      setMore({ left: strip.scrollLeft > 4, right: strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4 });
    strip.addEventListener("scroll", read, { passive: true });
    // Also when a tab grows (a queue's count arrives): the one in use stays in the middle.
    const resize = new ResizeObserver(() => {
      center();
      read();
    });
    resize.observe(strip);
    for (const entry of strip.querySelectorAll('[role="tab"]')) resize.observe(entry);
    return () => {
      strip.removeEventListener("scroll", read);
      resize.disconnect();
    };
  }, [active]);

  return (
    <div ref={box} className="relative">
      {children}
      {more.left ? (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 flex" data-testid="tabs-more-left">
          <span className="flex items-center border-r border-control bg-surface px-1.5 text-muted max-[379px]:px-0.5">
            <ChevronLeft className="size-4" />
          </span>
          {FADE.map((step) => (
            <span key={step} className={`w-1 ${step}`} />
          ))}
        </span>
      ) : null}
      {more.right ? (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 flex" data-testid="tabs-more-right">
          {FADE.toReversed().map((step) => (
            <span key={step} className={`w-1 ${step}`} />
          ))}
          <span className="flex items-center border-l border-control bg-surface px-1.5 text-muted max-[379px]:px-0.5">
            <ChevronRight className="size-4" />
          </span>
        </span>
      ) : null}
    </div>
  );
}
