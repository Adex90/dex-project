"use client";

import { placeholderRef } from "@/lib/motion";

/**
 * The place of a figure still loading: a still block that keeps its height,
 * shown only when the wait passes 150 ms (`.skeleton`, globals.css). It never
 * pulses or shimmers. Put it inside a `LoadingRegion`, which says so to
 * assistive technology.
 */
export function Skeleton({ className }: { className?: string }) {
  return <div ref={placeholderRef} className={className ? `skeleton bg-rule ${className}` : "skeleton bg-rule"} aria-hidden />;
}
