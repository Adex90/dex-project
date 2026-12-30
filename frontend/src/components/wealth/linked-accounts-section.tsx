"use client";

import { useId, useState } from "react";
import { Info, Loader2, Plus, Unlink } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { LinkAccountForm } from "@/components/wealth/link-account-form";
import {
  BankMark,
  DemoTag,
  InYourNameSeal,
  VerificationRow,
  shortWhen,
} from "@/components/wealth/linked-account-parts";
import { describeError } from "@/lib/api/client";
import {
  accountLabel,
  bankName,
  linkingBlock,
  linkingBlockMessage,
  maskedClabe,
  nextAttemptAt,
  openVerifications,
} from "@/lib/linked-accounts";
import type { LinkedAccountsStatus } from "@/store/linked-accounts";
import type { ClabeVerification, LinkedAccount, LinkedAccounts, RetiredAccount } from "@/types/wealth";
import { t } from "@/lib/i18n";
import { dateFormat } from "@/lib/i18n/format";

/*
 * Linked bank accounts (roadmap item 16, migrations 0016 and 0034): where a
 * withdrawal can go. Every account is in the client's own name, confirmed by
 * the receiving bank: 1 cent by SPEI, and the holder in the bank's answer
 * (the CEP) must be the client.
 *
 * - The accounts, with the "In your name" seal, and the verifications in
 *   flight or that did not link an account (not in your name, not verified),
 *   with their status, live.
 * - "Link a bank account" opens the form here (components/wealth/
 *   link-account-form.tsx). Unlink asks first, then "Confirm it's you"; it is
 *   for good (linking the account again takes a new verification), and
 *   withdrawals already on their way still arrive.
 * - The limits: 3 accounts, counting those being verified, and 5
 *   verifications in 24 hours.
 */

export interface LinkedAccountsSectionProps {
  data: LinkedAccounts | null;
  status: LinkedAccountsStatus;
  error: unknown;
  onRetry: () => void;
  onLink: (clabe: string) => Promise<ClabeVerification>;
  onRetire: (account: LinkedAccount) => Promise<RetiredAccount>;
  /** Identity not verified yet: the accounts show, linking does not start. */
  locked: boolean;
  /** The client's name as their verified identity has it. */
  holderName: string | null;
  className?: string;
}

const WHEN_LINKED = dateFormat({ month: "short", day: "numeric", year: "numeric" });

export function LinkedAccountsSection({
  data,
  status,
  error,
  onRetry,
  onLink,
  onRetire,
  locked,
  holderName,
  className,
}: LinkedAccountsSectionProps) {
  const titleId = useId();
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [retiring, setRetiring] = useState<string | null>(null);
  const [retireError, setRetireError] = useState<{ id: string; error: unknown } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const block = data ? linkingBlock(data) : null;
  const blockText =
    data && block
      ? linkingBlockMessage(block, data.limits, formatWhen(block === "no_attempts" ? nextAttemptAt(data) : null))
      : null;
  const open = data ? openVerifications(data) : [];
  // A form already following a verification stays until it is closed, whatever the limits say now.
  const canAdd = data !== null && !locked && block === null;

  async function retire(account: LinkedAccount) {
    if (retiring) return;
    setRetiring(account.id);
    setRetireError(null);
    try {
      await onRetire(account);
      setConfirming(null);
      setNotice(t("account.linked.unlinked", { account: accountLabel(account) }));
    } catch (cause) {
      setRetireError({ id: account.id, error: cause });
    } finally {
      setRetiring(null);
    }
  }

  return (
    <section
      id="linked-accounts"
      aria-labelledby={titleId}
      className={cx("scroll-mt-24 border border-border bg-surface", className)}
      data-testid="linked-accounts"
    >
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("account.linked.eyebrow")}</p>
          <h2 id={titleId} className="mt-1 text-base font-semibold tracking-tight">
            {t("account.linked.title")}
          </h2>
        </div>
        {adding ? null : (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
              setNotice(null);
            }}
            disabled={!canAdd}
            className="inline-flex h-10 items-center gap-2 border border-synthetic-yellow px-4 text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase transition-colors hover:bg-synthetic-yellow hover:text-black focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:text-muted disabled:hover:bg-transparent"
            data-testid="linked-add"
          >
            <Plus className="size-3.5" aria-hidden /> {t("account.linked.link")}
          </button>
        )}
      </header>

      {!adding && (locked || blockText) ? (
        <p
          className="flex items-start gap-2 border-b border-border px-5 py-3 text-xs leading-relaxed text-muted"
          data-testid="linked-block"
          data-block={locked ? "identity" : (block ?? undefined)}
        >
          <Info className="mt-0.5 size-3.5 shrink-0 text-synthetic-yellow" aria-hidden />
          <span>{locked ? t("account.linked.verify_first") : blockText}</span>
        </p>
      ) : null}

      {adding && data ? (
        <div className="border-b border-border bg-black/40 px-5 py-5" data-testid="linked-add-panel">
          <p className="mb-4 text-sm font-semibold">{t("account.linked.link_own")}</p>
          <LinkAccountForm
            onLink={onLink}
            verifications={data.verifications}
            limits={data.limits}
            holderName={holderName}
            onLinked={() => setAdding(false)}
            linkedLabel={t("account.linked.done")}
            onCancel={() => setAdding(false)}
            autoFocus
          />
        </div>
      ) : null}

      {notice ? (
        <p role="status" className="border-b border-border px-5 py-3 text-sm text-ink-2" data-testid="linked-notice">
          {notice}
        </p>
      ) : null}

      {data === null ? (
        status === "error" ? (
          <div role="alert" className="m-5 border border-danger/40 bg-danger-soft px-3 py-3 text-sm text-danger">
            <p>{describeError(error)}</p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 text-xs font-semibold tracking-[0.16em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            >
              {t("account.linked.retry")}
            </button>
          </div>
        ) : (
          <div className="h-28 motion-safe:animate-pulse" aria-busy="true" aria-label={t("account.linked.loading")} />
        )
      ) : (
        <>
          {data.accounts.length === 0 ? (
            <div className="px-5 py-6 text-center" data-testid="linked-empty">
              <p className="text-sm font-semibold">{t("account.linked.none")}</p>
              <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted">
                {t("account.linked.only_own")}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-border" aria-label={t("account.linked.title")}>
              {data.accounts.map((account) => (
                <AccountRow
                  key={account.id}
                  account={account}
                  confirming={confirming === account.id}
                  retiring={retiring === account.id}
                  error={retireError?.id === account.id ? retireError.error : null}
                  onAsk={() => {
                    setConfirming(account.id);
                    setRetireError(null);
                    setNotice(null);
                  }}
                  onKeep={() => {
                    setConfirming(null);
                    setRetireError(null);
                  }}
                  onRetire={() => void retire(account)}
                />
              ))}
            </ul>
          )}

          {open.length > 0 ? (
            <div className="border-t border-border" data-testid="linked-verifications">
              <p className="px-5 pt-4 text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
                {t("account.linked.verifications")}
              </p>
              <ul className="divide-y divide-border" aria-label={t("account.linked.verifications_aria")}>
                {open.map((verification) => (
                  <VerificationRow key={verification.id} verification={verification} />
                ))}
              </ul>
            </div>
          ) : null}

          <p
            className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-border px-5 py-3 text-[11px] text-muted tabular-nums"
            data-testid="linked-limits"
          >
            <span>
              {t("account.linked.count", { n: data.accounts.length, max: data.limits.max_accounts })}
            </span>
            <span>
              {t("account.linked.attempts", { left: data.limits.attempts_left, max: data.limits.attempts_per_day })}
            </span>
          </p>
        </>
      )}
    </section>
  );
}

function formatWhen(iso: string | null): string | null {
  return iso ? shortWhen(iso) : null;
}

function AccountRow({
  account,
  confirming,
  retiring,
  error,
  onAsk,
  onKeep,
  onRetire,
}: {
  account: LinkedAccount;
  confirming: boolean;
  retiring: boolean;
  error: unknown;
  onAsk: () => void;
  onKeep: () => void;
  onRetire: () => void;
}) {
  return (
    <li className="px-5 py-4" data-testid="linked-account" data-source={account.source}>
      <div className="flex items-start gap-3.5">
        <BankMark />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <p className="flex min-w-0 items-center gap-2">
              <span className="truncate font-semibold">{bankName(account)}</span>
              {account.source === "demo" ? <DemoTag /> : null}
            </p>
            <span className="font-mono text-sm text-ink-2 tabular-nums" data-testid="linked-account-clabe">
              {maskedClabe(account)}
            </span>
          </div>
          <p className="mt-1 truncate text-sm text-ink-2" data-testid="linked-account-holder">
            {account.holder_name}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <InYourNameSeal />
              <span className="text-[11px] text-muted">{t("account.linked.on", { when: WHEN_LINKED.format(new Date(account.linked_at)) })}</span>
            </span>
            {confirming ? null : (
              <button
                type="button"
                onClick={onAsk}
                className="inline-flex min-h-9 items-center gap-1.5 text-[11px] font-semibold tracking-[0.16em] text-muted uppercase transition-colors hover:text-danger focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                data-testid="linked-unlink"
              >
                <Unlink className="size-3.5" aria-hidden />
                {t("account.linked.unlink")}
              </button>
            )}
          </div>
        </div>
      </div>
      {confirming ? (
        <div className="mt-4 border border-danger/40 bg-danger-soft/40 p-4" data-testid="linked-unlink-confirm">
          <p className="text-sm font-semibold">{t("account.linked.unlink_q", { account: accountLabel(account) })}</p>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            {t("account.linked.permanent")}
          </p>
          {error !== null ? (
            <p role="alert" className="mt-3 text-sm text-danger" data-testid="linked-unlink-error">
              {describeError(error)}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onKeep}
              disabled={retiring}
              className="inline-flex h-10 items-center border border-border-strong px-4 text-xs font-semibold tracking-[0.14em] text-ink uppercase hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
            >
              {t("account.linked.keep")}
            </button>
            <button
              type="button"
              onClick={onRetire}
              disabled={retiring}
              className="inline-flex h-10 items-center gap-2 border border-danger bg-danger px-4 text-xs font-semibold tracking-[0.14em] text-black uppercase hover:bg-danger/90 focus-visible:ring-2 focus-visible:ring-danger focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:opacity-60"
              data-testid="linked-unlink-confirm-button"
            >
              {retiring ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
              {retiring ? t("account.linked.unlinking") : t("account.linked.unlink_account")}
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
