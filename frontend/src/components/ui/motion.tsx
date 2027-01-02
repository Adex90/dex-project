"use client";

import { useLayoutEffect, useRef, useState } from "react";

import { cx } from "@/components/ui/primitives";

/**
 * The underline (or block) that slides under the chosen one of a row of
 * choices. Put it inside the row (which is `relative`), with `active` the
 * selector of the chosen element. It moves with `transform` only.
 */
export function SlidingIndicator({ active, className }: { active: string; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState<{ left: number; width: number; moved: boolean } | null>(null);

  useLayoutEffect(() => {
    const row = ref.current?.parentElement;
    if (!row) return;
    const measure = () => {
      const chosen = row.querySelector<HTMLElement>(active);
      if (!chosen) return setBox(null);
      const next = { left: chosen.offsetLeft, width: chosen.offsetWidth };
      // A strip that scrolls sideways keeps the chosen one in sight.
      if (next.left < row.scrollLeft) row.scrollLeft = next.left;
      else if (next.left + next.width > row.scrollLeft + row.clientWidth) row.scrollLeft = next.left + next.width - row.clientWidth;
      setBox((current) =>
        current && current.left === next.left && current.width === next.width ? current : { ...next, moved: current !== null },
      );
    };
    measure();
    // The row reflows with its width and its labels (a badge appearing).
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    for (const child of row.children) if (child !== ref.current) observer.observe(child);
    return () => observer.disconnect();
  });

  return (
    <span
      ref={ref}
      aria-hidden
      data-still={box?.moved ? undefined : ""}
      className={cx("slider pointer-events-none absolute left-0 w-px", !box && "invisible", className)}
      style={box ? { transform: `translateX(${box.left}px) scaleX(${box.width})` } : undefined}
    />
  );
}
