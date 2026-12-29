"use client";

import { useId } from "react";
import { ArrowUpRight } from "lucide-react";

import { CompanySignInNotice } from "@/components/company/payment-approvals";
import { KycLockNote } from "@/components/dashboard/kyc-status";
import { cx } from "@/components/ui/primitives";
import { formatMoney } from "@/lib/decimal";
import { useVaultStore } from "@/store/vault";

/*
 * Withdraw: the off-ramp to a linked bank account in the client's own name
 * (components/wealth/withdrawal-drawer.tsx, opened by the page), and the cash
 * it can draw on. Until the identity is verified it is visibly disabled and
 * says why, like the deposit; so it is for the company's own sign-in, which
 * sends no payments (migration 0038).
 */
export function WithdrawSection({
  className,
  onWithdraw,
  locked = false,
  companySignIn = false,
}: {
  className?: string;
  onWithdraw: () => void;
  locked?: boolean;
  companySignIn?: boolean;
}) {
  const titleId = useId();
  const available = useVaultStore((s) => s.balance?.available_cash ?? null);
  return (
    <section
      aria-labelledby={titleId}
      className={cx("border border-border bg-surface p-5 sm:p-7", className)}
      data-testid="withdraw-section"
    >
      <h2 id={titleId} className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
        Available cash
      </h2>
      <p className="mt-3 text-3xl font-light tracking-tight text-ink tabular-nums" data-testid="withdraw-available">
        {available === null ? "…" : formatMoney(available)}
      </p>
      <div className="mt-5">
        <WithdrawAction onWithdraw={onWithdraw} locked={locked} companySignIn={companySignIn} />
      </div>
    </section>
  );
}

const WITHDRAW_BUTTON =
  "inline-flex h-12 w-full items-center justify-center gap-2 bg-synthetic-yellow px-7 text-sm font-bold tracking-[0.2em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none @2xl:w-auto";

/** The off-ramp's door: gold and square; disabled, but focusable, until the identity is verified or for the company's own sign-in. */
export function WithdrawAction({
  onWithdraw,
  locked,
  companySignIn = false,
}: {
  onWithdraw: () => void;
  locked: boolean;
  companySignIn?: boolean;
}) {
  const noteId = useId();
  if (locked || companySignIn) {
    return (
      <div className={cx("space-y-2", locked && "@2xl:max-w-60")}>
        <button
          type="button"
          aria-disabled="true"
          aria-describedby={noteId}
          className={cx(WITHDRAW_BUTTON, "cursor-not-allowed opacity-45 hover:bg-synthetic-yellow")}
          data-testid="withdraw-locked"
        >
          <ArrowUpRight className="size-4" aria-hidden />
          Withdraw
        </button>
        {locked ? (
          <KycLockNote id={noteId}>Withdrawals unlock once your identity is verified.</KycLockNote>
        ) : (
          <CompanySignInNotice id={noteId} />
        )}
      </div>
    );
  }
  return (
    <button type="button" onClick={onWithdraw} className={WITHDRAW_BUTTON} data-testid="withdraw-open">
      <ArrowUpRight className="size-4" aria-hidden />
      Withdraw
    </button>
  );
}
