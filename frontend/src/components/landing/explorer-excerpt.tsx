"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight } from "lucide-react";

import { HexCode } from "@/components/ui/grouped";
import { Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { formatMoney } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import { barShare } from "@/lib/solvency";
import { formatMexicoCity } from "@/lib/time";

/**
 * The live audit slip: the latest published Proof of Reserve cut, its root,
 * when it was taken and what it holds against what is owed, on the page's one
 * dark anchor. Before the first cut, it says so; nothing here is made up.
 */
interface Slip {
  cut: {
    root: string;
    at: string;
    bars: number;
    assets: string;
    liabilities: string;
  } | null;
  demo: boolean;
}

export function ExplorerExcerpt({ title, body }: { title: string; body: string }) {
  const [slip, setSlip] = useState<Slip | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // The list, not the latest cut: before the first one it is empty rather than a 404.
    Promise.all([api.cuts(1, controller.signal), api.reserveStatus(controller.signal)]).then(
      ([[cut], status]) => {
        const demo = status.modo_demo === true || (status.oro?.fideicomisos.some((f) => f.es_demostracion) ?? false);
        setSlip({
          cut: cut
            ? {
                root: cut.merkle_root,
                at: cut.creado_en,
                bars: cut.oro?.num_lingotes ?? 0,
                assets: cut.total_reserva,
                liabilities: cut.total_pasivo,
              }
            : null,
          demo,
        });
      },
      () => {
        if (!controller.signal.aborted) setSlip({ cut: null, demo: false });
      },
    );
    return () => controller.abort();
  }, []);

  return (
    <aside data-theme="slab" aria-labelledby="explorer-title" className="self-start bg-surface p-6 text-ink sm:p-7" data-testid="explorer-excerpt">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="explorer-title" className="text-base font-semibold">
          {title}
        </h2>
        {slip?.demo ? (
          <span className="shrink-0 text-[11px] font-semibold tracking-[0.14em] text-warning uppercase" data-testid="explorer-demo">
            {t("shell.landing.demo")}
          </span>
        ) : null}
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted">{body}</p>
      <div className="mt-6">
        {slip === null ? (
          <div aria-busy="true">
            <Skeleton className="h-44 w-full" />
          </div>
        ) : slip.cut === null ? (
          <p className="border-y border-rule py-6 text-sm text-ink-2" data-testid="explorer-empty">
            {t("shell.landing.no_cut")}
          </p>
        ) : (
          <div className="space-y-5">
            <div>
              <p className="text-xs text-muted">{t("shell.landing.explorer_root")}</p>
              <p className="mt-1.5 text-xs leading-6 text-ink" data-testid="explorer-root">
                <HexCode value={slip.cut.root} />
              </p>
            </div>
            <Schematic assets={slip.cut.assets} liabilities={slip.cut.liabilities} />
            <dl className="divide-y divide-rule border-y border-rule text-sm">
              <Fact label={t("shell.landing.explorer_date")} value={formatMexicoCity(slip.cut.at, "datetime")} />
              <Fact label={t("shell.landing.explorer_bars")} value={String(slip.cut.bars)} />
            </dl>
          </div>
        )}
      </div>
      <Link
        href="/reserva"
        className="group mt-6 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
      >
        {t("shell.landing.verify_now")}
        <ArrowRight className="arrow-nudge size-4" aria-hidden />
      </Link>
    </aside>
  );
}

/** Custody against what is owed, as two bars on one scale: a hollow one for assets, a solid one for liabilities. */
function Schematic({ assets, liabilities }: { assets: string; liabilities: string }) {
  const rows = [
    { label: t("shell.landing.assets"), value: assets, share: barShare(assets, liabilities), bar: "border border-ink" },
    { label: t("shell.landing.liabilities"), value: liabilities, share: barShare(liabilities, assets), bar: "bg-ink" },
  ];
  return (
    <dl className="space-y-3">
      {rows.map((row) => (
        <div key={row.label}>
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-xs text-muted">{row.label}</dt>
            <dd className="text-sm font-semibold tabular-nums">{formatMoney(row.value)}</dd>
          </div>
          <div className="mt-1.5 h-2.5" aria-hidden>
            <div className={`h-full ${row.bar}`} style={{ width: `${row.share}%` }} />
          </div>
        </div>
      ))}
    </dl>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2">
      <dt className="text-muted">{label}</dt>
      <dd className="text-right tabular-nums">{value}</dd>
    </div>
  );
}
