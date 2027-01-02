"use client";

import { useId } from "react";
import { ArrowUpRight } from "lucide-react";

import { KycLockNote } from "@/components/dashboard/kyc-status";
import { cx } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";

/*
 * Withdraw: the off-ramp to a linked bank account in the client's own name
 * (components/wealth/withdrawal-drawer.tsx, opened by the page). Until the
 * identity is verified it is visibly disabled and says why, like the deposit.
 */

const WITHDRAW_BUTTON =
  "inline-flex h-10 items-center justify-center gap-2 bg-action px-5 text-xs font-bold tracking-[0.16em] text-action-ink uppercase transition-colors hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none";

/** The off-ramp's door; disabled, but focusable, until the identity is verified. */
export function WithdrawAction({ onWithdraw, locked }: { onWithdraw: () => void; locked: boolean }) {
  const noteId = useId();
  if (locked) {
    return (
      <div className="max-w-60 space-y-2">
        <button
          type="button"
          aria-disabled="true"
          aria-describedby={noteId}
          className={cx(WITHDRAW_BUTTON, "cursor-not-allowed opacity-45 hover:bg-action")}
          data-testid="withdraw-locked"
        >
          <ArrowUpRight className="size-4" aria-hidden />
          {t("account.withdraw.button")}
        </button>
        <KycLockNote id={noteId}>{t("account.withdraw.unlock")}</KycLockNote>
      </div>
    );
  }
  return (
    <button type="button" onClick={onWithdraw} className={WITHDRAW_BUTTON} data-testid="withdraw-open">
      <ArrowUpRight className="size-4" aria-hidden />
      {t("account.withdraw.button")}
    </button>
  );
}
