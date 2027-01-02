import type { ReactNode } from "react";

import { FigureSlots } from "@/components/layout/page-loading";
import { LoadingRegion, Skeleton } from "@/components/ui/primitives";

/** A staff console while it loads: its title, its counters by name, and the room of its table. */
export function ConsoleLoading({
  label,
  title,
  body,
  figures,
  children,
}: {
  label: string;
  title: string;
  body: string;
  figures: readonly string[];
  children?: ReactNode;
}) {
  return (
    <main className="mx-auto max-w-[96rem] px-4 py-6 sm:px-6">
      <LoadingRegion label={label} className="space-y-5">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-ink">{title}</h1>
          <p className="text-xs text-muted">{body}</p>
        </div>
        <FigureSlots labels={figures} className="grid-cols-2 sm:grid-cols-4 lg:grid-cols-8" />
        {children ?? <Skeleton className="h-96 w-full" />}
      </LoadingRegion>
    </main>
  );
}
