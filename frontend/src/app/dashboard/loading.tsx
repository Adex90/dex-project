"use client";

import { usePathname } from "next/navigation";

import { CardSlot, FigureSlots, PageLoading } from "@/components/layout/page-loading";
import { Skeleton } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";

/**
 * The vault's home while it loads. Next.js also shows this for a page below
 * that has no loading.tsx of its own: those get the plain blocks, never the
 * vault's titles.
 */
export default function VaultLoading() {
  if (usePathname() !== "/dashboard") {
    return (
      <PageLoading label={t("ui.loading_page")}>
        <CardSlot height="h-40" />
        <CardSlot rows={4} />
      </PageLoading>
    );
  }
  return (
    <PageLoading label={t("dashboard.balance.loading")}>
      <div className="grid gap-4 sm:gap-6 xl:grid-cols-3">
        <section className="min-w-0 border border-rule bg-surface p-5 sm:p-7 xl:col-span-2">
          <p className="text-sm text-muted">{t("dashboard.balance.total")}</p>
          <Skeleton className="mt-3 h-14 w-4/5 max-w-md" />
          <FigureSlots
            labels={[t("dashboard.balance.cash"), t("dashboard.balance.fixed_term"), t("dashboard.gold.title")]}
            className="mt-7 grid-cols-2 sm:grid-cols-3"
          />
        </section>
        <CardSlot title={t("dashboard.spei.title")} height="h-44" />
        <CardSlot title={t("dashboard.gold.title")} height="h-40" className="xl:col-span-3" />
        <CardSlot title={t("dashboard.allocation.title")} height="h-32" className="xl:col-span-3" />
        <CardSlot title={t("dashboard.home.cash")} height="h-52" className="xl:col-span-3" />
      </div>
    </PageLoading>
  );
}
