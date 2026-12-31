import type { ReactNode } from "react";

import { LoadingRegion, Skeleton, cx } from "@/components/ui/primitives";

/*
 * What a page shows while its own code and data arrive (each segment's
 * loading.tsx): the words it already knows, its headings and its cards'
 * titles, are there at once; each figure's place is a still block of the
 * height it will take, so nothing jumps when it lands. The blocks appear only
 * if the wait passes 150 ms (Skeleton, ui/primitives.tsx).
 */

/** A page's heading, as the page itself writes it. */
export function PageHeading({ eyebrow, title, body }: { eyebrow?: string; title: string; body?: ReactNode }) {
  return (
    <header className="space-y-1">
      {eyebrow ? <p className="text-[11px] font-semibold tracking-[0.24em] text-ink uppercase">{eyebrow}</p> : null}
      <h2 className="text-2xl font-semibold tracking-tight text-ink">{title}</h2>
      {body ? <p className="max-w-2xl text-sm text-muted">{body}</p> : null}
    </header>
  );
}

/** A card with its title in place and `rows` lines of figures to come. `height`: the room its body will take. */
export function CardSlot({
  title,
  rows = 0,
  height = "h-32",
  className,
}: {
  title?: string;
  rows?: number;
  height?: string;
  className?: string;
}) {
  return (
    <section className={cx("min-w-0 border border-rule bg-surface p-5 sm:p-6", className)}>
      {title ? <h3 className="mb-4 text-base font-semibold tracking-tight text-ink">{title}</h3> : null}
      {rows > 0 ? (
        <div className="space-y-3">
          {Array.from({ length: rows }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : (
        <Skeleton className={cx("w-full", height)} />
      )}
    </section>
  );
}

/** Labeled figures to come: the labels are known, the values keep their line. */
export function FigureSlots({ labels, className }: { labels: readonly string[]; className?: string }) {
  return (
    <dl className={cx("grid gap-px border border-rule bg-rule", className)}>
      {labels.map((label) => (
        <div key={label} className="bg-surface px-4 py-3">
          <dt className="text-[11px] font-medium tracking-[0.12em] text-muted uppercase">{label}</dt>
          <dd className="mt-2">
            <Skeleton className="h-6 w-20" />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The page's busy region. */
export function PageLoading({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <LoadingRegion label={label} className={cx("space-y-6", className)}>
      {children}
    </LoadingRegion>
  );
}
