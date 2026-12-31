"use client";

import { useEffect, useState } from "react";

import { Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { t } from "@/lib/i18n";
import { formatMexicoCity } from "@/lib/time";

/**
 * Three facts of the latest Proof of Reserve cut: its root, its date and the
 * bars it counts. Without publishable live data (no cut yet, the API not
 * answering, or a demo server's figures) the excerpt says "Ejemplo".
 */
interface Excerpt {
  root: string;
  date: string;
  bars: number;
  live: boolean;
}

/** Plainly illustrative: shown only, under "Ejemplo", when there is nothing to publish. */
const EXAMPLE: Excerpt = { root: "a1b2c3d4…e5f6a7b8", date: "1 ene 2000", bars: 0, live: false };

export function ExplorerExcerpt({ title, body }: { title: string; body: string }) {
  const [excerpt, setExcerpt] = useState<Excerpt | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // The list, not the latest cut: before the first one it is empty rather than a 404.
    Promise.all([api.cuts(1, controller.signal), api.reserveStatus(controller.signal)]).then(
      ([[cut], status]) => {
        if (!cut) return setExcerpt(EXAMPLE);
        const demo = status.modo_demo !== false || (status.oro?.fideicomisos.some((f) => f.es_demostracion) ?? false);
        setExcerpt({
          root: `${cut.merkle_root.slice(0, 8)}…${cut.merkle_root.slice(-8)}`,
          date: formatMexicoCity(cut.creado_en, "datetime"),
          bars: cut.oro?.num_lingotes ?? 0,
          live: !demo,
        });
      },
      () => {
        if (!controller.signal.aborted) setExcerpt(EXAMPLE);
      },
    );
    return () => controller.abort();
  }, []);

  return (
    <aside aria-labelledby="explorer-title" className="self-start border-t-2 border-action pt-4" data-testid="explorer-excerpt">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="explorer-title" className="text-sm font-semibold text-ink">
          {title}
        </h2>
        {excerpt && !excerpt.live ? (
          <span className="shrink-0 text-[11px] font-semibold tracking-[0.14em] text-warning uppercase" data-testid="explorer-example">
            {t("shell.landing.example")}
          </span>
        ) : null}
      </div>
      <p className="mt-2 text-sm leading-relaxed text-ink-2">{body}</p>
      <div className="mt-4">
        {excerpt ? (
          <dl className="divide-y divide-rule border-y border-rule text-sm">
            <Fact label={t("shell.landing.explorer_root")} value={excerpt.root} mono />
            <Fact label={t("shell.landing.explorer_date")} value={excerpt.date} />
            <Fact label={t("shell.landing.explorer_bars")} value={String(excerpt.bars)} />
          </dl>
        ) : (
          <div aria-busy="true">
            <Skeleton className="h-28 w-full" />
          </div>
        )}
      </div>
    </aside>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <dt className="text-muted">{label}</dt>
      <dd className={mono ? "font-mono text-xs text-ink" : "text-ink tabular-nums"}>{value}</dd>
    </div>
  );
}
