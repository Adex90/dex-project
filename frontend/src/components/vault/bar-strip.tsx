"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { InventarioCorte, LingoteCorteVista } from "@/lib/api/types";
import { formatGrams } from "@/lib/gold";
import { t } from "@/lib/i18n";

/** More bars than this are counted rather than drawn. */
const DRAWN = 16;

const describe = (bar: LingoteCorteVista) =>
  t("dashboard.bars.one", { serial: bar.numero_serie, refiner: bar.refinador, grams: formatGrams(bar.peso_fino_mg) });

/**
 * The bars the custody trust held at the latest published cut, drawn flat and
 * numbered. They are the trust's bars, not the client's own: the vault says
 * what share of them is theirs. Nothing is drawn before a cut with bars.
 */
export function BarStrip({ className }: { className?: string }) {
  const [inventory, setInventory] = useState<InventarioCorte | null>(null);
  const [shown, setShown] = useState<LingoteCorteVista | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .cuts(1, controller.signal)
      .then(([cut]) => (cut?.oro ? api.cutBars(cut.id, controller.signal) : null))
      .then(
        (next) => {
          if (!controller.signal.aborted) setInventory(next);
        },
        // The strip is an illustration: the Reserve page reports what cannot be read.
        () => undefined,
      );
    return () => controller.abort();
  }, []);

  if (!inventory || inventory.lingotes.length === 0) return null;
  const bars = inventory.lingotes.slice(0, DRAWN);
  const rest = inventory.num_lingotes - bars.length;

  return (
    <div className={className} data-testid="bar-strip">
      <p className="text-xs text-muted">{t("dashboard.bars.title")}</p>
      <ul className="mt-2 flex flex-wrap gap-1.5" onPointerLeave={() => setShown(null)}>
        {bars.map((bar) => (
          <li key={bar.indice}>
            <button
              type="button"
              aria-label={describe(bar)}
              onPointerEnter={() => setShown(bar)}
              onFocus={() => setShown(bar)}
              onClick={() => setShown(bar)}
              className={cx(
                "block h-5 w-10 border border-gold-data focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none",
                shown?.indice === bar.indice && "bg-gold-data",
              )}
            />
          </li>
        ))}
        {rest > 0 ? <li className="self-center text-xs text-muted tabular-nums">+{rest}</li> : null}
      </ul>
      <p className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
        <span className="min-h-4 font-mono text-ink-2" data-testid="bar-strip-serial">
          {shown ? describe(shown) : t("dashboard.bars.hint")}
        </span>
        <Link href="/dashboard/reserve#gold" className="font-medium text-ink underline underline-offset-2">
          {t("dashboard.bars.all")}
        </Link>
      </p>
    </div>
  );
}
