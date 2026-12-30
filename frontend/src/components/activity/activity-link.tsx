import Link from "next/link";
import { Activity, ArrowRight } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { ACTIVITY_PATH } from "@/lib/activity";
import { t } from "@/lib/i18n";

/**
 * A card's last line to the activity ledger: from the Vault's assets and
 * from the Account page's transaction history.
 */
export function ActivityLink({ testId, className }: { testId: string; className?: string }) {
  return (
    <Link
      href={ACTIVITY_PATH}
      className={cx(
        "flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11px] font-semibold tracking-[0.18em] text-muted uppercase transition-colors hover:bg-surface-2 hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-inset focus-visible:outline-none sm:px-6",
        className,
      )}
      data-testid={testId}
    >
      <span className="inline-flex items-center gap-2">
        <Activity className="size-4" aria-hidden />
        {t("dashboard.activity.all")}
      </span>
      <ArrowRight className="size-4" aria-hidden />
    </Link>
  );
}
