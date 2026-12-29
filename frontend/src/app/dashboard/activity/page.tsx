"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";

import { ActivityLedger } from "@/components/activity/activity-ledger";
import { tabFor, useNavOrigin } from "@/components/layout/navigation";
import { t } from "@/lib/i18n";

/*
 * Activity: /dashboard/activity (roadmap item 23). Every money movement of
 * the vault in one chronological ledger: SPEI deposits and withdrawals,
 * payments and their refunds, transfers between clients, market, limit, stop
 * and savings-plan trades, and fixed-term investments with their maturities.
 *
 * It opens from the Vault and from the Account page, and belongs to the tab
 * that opened it (like Orders): its Back link returns there.
 */
export default function ActivityPage() {
  const back = tabFor(useNavOrigin());
  return (
    <div className="space-y-6" data-testid="activity-page">
      <Link
        href={back.href}
        className="inline-flex h-9 items-center gap-2 border border-border px-3 text-[11px] font-semibold tracking-[0.18em] text-ink-2 uppercase transition-colors hover:border-synthetic-yellow/60 hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none"
        data-testid="activity-back"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {t("shell.back_to", { section: back.label })}
      </Link>
      <header className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">Activity</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">Every movement of your money</h2>
        <p className="max-w-2xl text-sm text-muted">
          Deposits, withdrawals, trades and fixed-term investments in one ledger, newest first, to the cent. Each line
          opens its transfer, its trade confirmation or its asset.
        </p>
      </header>
      <ActivityLedger />
    </div>
  );
}
