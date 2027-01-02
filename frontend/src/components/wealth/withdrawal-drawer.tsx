"use client";

import { dropDraft, keepDraft, readDraft } from "@/lib/drafts";
import { placeholderRef } from "@/lib/motion";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type RefObject } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock,
  Delete,
  Info,
  Landmark,
  Loader2,
  Plus,
  ShieldCheck,
  Undo2,
  X,
} from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { LinkAccountForm } from "@/components/wealth/link-account-form";
import {
  BankMark,
  DemoTag,
  InYourNameSeal,
  VerificationRow,
  shortWhen,
} from "@/components/wealth/linked-account-parts";
import { UnresolvedOperation, useUnresolved } from "@/components/ui/unresolved-operation";
import { ApiError, describeError } from "@/lib/api/client";
import { newIdempotencyKey } from "@/lib/api/endpoints";
import { formatAmount, formatMoney, toUnits } from "@/lib/decimal";
import { accountLabel, bankName, linkingBlock, linkingBlockMessage, maskedClabe, nextAttemptAt, openVerifications, groupedClabe } from "@/lib/linked-accounts";
import { NUMPAD_KEYS, formatAmountInput, pressKey, sanitizeAmount, type NumpadKey } from "@/lib/market";
import { transfersPath } from "@/lib/transfers";
import {
  STATUS_LABELS,
  assessWithdrawal,
  receiptTitle,
  withdrawalRequest,
  withdrawalSignature,
} from "@/lib/withdrawal";
import type { LinkedAccountsStatus } from "@/store/linked-accounts";
import type { DecimalString } from "@/types/vault";
import type { ClabeVerification, LinkedAccount, LinkedAccounts, Withdrawal, WithdrawalRequest } from "@/types/wealth";
import { closeWithMotion } from "@/lib/motion";
import { PrintableReceipt } from "@/components/ui/printable-receipt";
import { formatMexicoCity } from "@/lib/time";
import { t } from "@/lib/i18n";
import { useAuthStore } from "@/store/auth";

/*
 * Withdrawal Drawer: the fiat off-ramp, a checkout like the trading one, in
 * the Sovereign Gold identity (square, black and charcoal, one gold action).
 *
 * 1. Account: where the money goes. Only linked bank accounts, all in the
 *    client's own name (the backend's whitelist, migration 0016); the holder
 *    is shown as the bank has it, with the mark that it is the client. With
 *    none yet, or to add one, "Link a bank account" (migration 0034): the
 *    CLABE, "Confirm it's you", 1 cent by SPEI and the receiving bank's
 *    holder, followed live here (components/wealth/link-account-form.tsx);
 *    once linked, the withdrawal goes on to it. Verifications in flight, or
 *    that did not link an account, show with their status.
 * 2. Amount: a numpad, against the available cash only. Cash held by open
 *    limit and stop orders stays put (the backend checks `saldo_disponible`,
 *    never `saldo_comprometido`), and the screen says so when there is some.
 *    Max is the available cash rounded down to the cent.
 * 3. Confirm: the summary and a stark gold button. The amount leaves the
 *    available cash at once and the withdrawal is "processing" until the
 *    SPEI network settles it; the receipt carries the SPEI tracking key.
 *
 * - One idempotency key per withdrawal: a retry of the same account and
 *   amount reuses it, so a lost answer can never send the money twice;
 *   changing either draws a new one.
 * - Confirm may first ask "Confirm it's you" (step-up, roadmap item 22): a
 *   dialog above this one; once confirmed, the same withdrawal goes on with
 *   the same key. Closing it leaves the withdrawal unsent, here, to retry.
 * - A native <dialog> opened as a modal: focus stays inside, the page behind
 *   is inert, Escape closes (not while sending), and closing returns focus to
 *   the button that opened it. Each step moves the focus to its title (the
 *   amount step, to the amount, so a keyboard types right away).
 * - On a phone, a bottom sheet with a large numpad (the amount field asks for
 *   no on-screen keyboard); on a desktop, a centered panel. Enter moves on.
 * - The words on screen are those of a bank transfer only: a refusal for any
 *   other reason is the API's neutral message (lib/api/client.ts).
 */

export interface WithdrawalDrawerProps {
  open: boolean;
  onClose: () => void;
  /** The vault's available cash, MXN: all a withdrawal can take. */
  cash: DecimalString;
  /** Cash held by open limit and stop orders: it cannot be withdrawn. */
  held: DecimalString;
  /** The linked accounts and their verifications, live (store/linked-accounts.ts); null until loaded. */
  linked: LinkedAccounts | null;
  linkedStatus: LinkedAccountsStatus;
  /** Why they could not be loaded, when there is nothing to show. */
  linkedError: unknown;
  /** Loads them again: on opening, and on "Try again". */
  onReload: () => void;
  /** Starts verifying a CLABE (it may first ask the person to confirm it's them); rejects with the error to show. */
  onLink: (clabe: string) => Promise<ClabeVerification>;
  /** The client's name as their verified identity has it: an account to link must be in it. */
  holderName: string | null;
  /**
   * Sends the withdrawal to `account`: resolves with it, or rejects with the
   * error to show. It may first ask the person to confirm it's them (step-up).
   */
  onConfirm: (request: WithdrawalRequest, account: LinkedAccount) => Promise<Withdrawal>;
}

export function WithdrawalDrawer(props: WithdrawalDrawerProps) {
  // Mounted only while open: every opening starts at the first step, with an empty amount.
  return props.open ? <WithdrawalDialog {...props} /> : null;
}

type Step = "account" | "link" | "amount" | "review" | "done";
type EntryStep = Exclude<Step, "done" | "link">;

const STEPS: readonly { step: EntryStep; label: string; title: string }[] = [
  { step: "account", label: t("account.drawer.account"), title: t("account.drawer.where") },
  { step: "amount", label: t("account.drawer.amount"), title: t("account.drawer.how_much") },
  { step: "review", label: t("account.drawer.confirm"), title: t("account.drawer.review") },
];

const KEY_LABELS: Partial<Record<NumpadKey, string>> = { ".": t("account.drawer.decimal"), back: t("account.drawer.delete") };

/** The amount's type: the input and the invisible copy that sizes it must match to the pixel. */
const AMOUNT_TYPE = "font-mono text-5xl font-semibold tracking-tight tabular-nums";

const QUIET_ACTION =
  "font-semibold tracking-[0.16em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40";

const PRIMARY =
  "inline-flex h-14 min-w-0 flex-1 items-center justify-center gap-2 bg-synthetic-yellow text-base font-bold tracking-[0.18em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40";

const NOT_LINKED_ANYMORE = t("account.drawer.gone");

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.code === "NO_ENCONTRADO") return NOT_LINKED_ANYMORE;
  return describeError(error);
}

function WithdrawalDialog({
  onClose,
  cash,
  held,
  linked,
  linkedStatus,
  linkedError,
  onReload,
  onLink,
  holderName,
  onConfirm,
}: Omit<WithdrawalDrawerProps, "open">) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const titleId = useId();
  const amountId = useId();
  const amountHintId = useId();
  const [step, setStep] = useState<Step>("account");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Survives an idle sign-out (lib/drafts.ts); closing the drawer forgets it.
  const draftKey = `withdraw:${useAuthStore((s) => s.clientId)}`;
  const [amount, setAmount] = useState(() => readDraft<string>(draftKey) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [receipt, setReceipt] = useState<Withdrawal | null>(null);
  const unsettled = useUnresolved<{ body: WithdrawalRequest; account: LinkedAccount }>("withdrawal", "/api/v1/wealth/withdraw");

  const accounts = linked?.accounts ?? null;
  // The chosen account, else the first: an account that was unlinked meanwhile is never kept.
  const selected = accounts?.find((account) => account.id === selectedId) ?? accounts?.[0] ?? null;
  const assessment = assessWithdrawal(amount, cash);
  const heldSome = toUnits(held) > 0n;
  const block = linked ? linkingBlock(linked) : null;
  const pending = linked ? openVerifications(linked) : [];
  const title =
    step === "done"
      ? t("account.drawer.title")
      : step === "link"
        ? t("account.drawer.link_title")
        : (STEPS.find((s) => s.step === step)?.title ?? "");

  // A modal from the first frame; the page behind does not scroll meanwhile.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = overflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  // Fresh accounts on every opening; the page keeps them current while it is open.
  useEffect(() => {
    onReload();
  }, [onReload]);

  useEffect(() => {
    if (step === "amount") amountRef.current?.focus();
    else if (step === "done") doneRef.current?.focus();
    // The link form focuses its own field.
    else if (step !== "link") headingRef.current?.focus();
  }, [step]);

  /** Closing goes through the dialog, which hands focus back; its "close" event unmounts us. */
  /** Plays the exit, then closes (not while a request is in flight). */
  function requestClose() {
    if (!busy && dialogRef.current) closeWithMotion(dialogRef.current, () => dialogRef.current?.close());
  }

  /** Linked: the withdrawal goes on to the new account. */
  function onLinked(verification: ClabeVerification) {
    const id = verification.linked_account_id;
    if (id !== null && accounts?.some((a) => a.id === id)) {
      setSelectedId(id);
      setStep("amount");
    } else {
      setStep("account");
    }
  }

  function editAmount(next: string) {
    if (busy || next === amount) return;
    setAmount(next);
    keepDraft(draftKey, next);
    setError(null);
  }

  function onTypeAmount(event: ChangeEvent<HTMLInputElement>) {
    const next = sanitizeAmount(event.target.value);
    if (next !== null) editAmount(next);
  }

  function back() {
    if (busy) return;
    setError(null);
    setStep(step === "review" ? "amount" : "account");
  }

  function startLinking() {
    setError(null);
    setStep("link");
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (step === "account") {
      if (selected) setStep("amount");
      return;
    }
    if (step === "amount") {
      if (assessment.ready) setStep("review");
      return;
    }
    if (step !== "review" || !selected || !assessment.ready) return;
    // The same withdrawal retried keeps its key; another account or amount is a new one.
    const signature = withdrawalSignature(selected.id, amount);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() };
    const body = withdrawalRequest(selected.id, amount, attempt.current.key);
    await send({ body, account: selected });
  }

  async function send(request: { body: WithdrawalRequest; account: LinkedAccount }) {
    const summary = `${formatMoney(request.body.amount)} MXN → ${accountLabel(request.account)}`;
    setBusy(true);
    setError(null);
    try {
      const done = await onConfirm(request.body, request.account);
      unsettled.release();
      setReceipt(done);
      dropDraft(draftKey);
      setStep("done");
    } catch (cause) {
      unsettled.failed(cause, { request, summary });
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const canContinue = step === "account" ? selected !== null : step === "amount" ? assessment.ready : assessment.ready;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClose={() => {
        dropDraft(draftKey);
        onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop lands on the dialog element itself.
        if (event.target === dialogRef.current) requestClose();
      }}
      className={cx(
        // Phone: a sheet along the bottom edge. Wider: a panel in the middle.
        "inset-0 mx-0 mt-auto mb-0 h-fit max-h-[92dvh] w-full max-w-full overflow-y-auto p-0",
        "border-t border-border bg-surface text-ink sm:m-auto sm:max-w-md sm:border",
        "backdrop:bg-black/75",
      )}
      data-motion="sheet"
      data-testid="withdrawal-drawer"
      data-step={step}
    >
      <header className="border-b border-border px-5 pt-4 pb-3.5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
              {t("account.drawer.withdraw_spei")}
            </p>
            <h2
              id={titleId}
              ref={headingRef}
              tabIndex={-1}
              className="mt-1 truncate text-base font-semibold tracking-tight outline-none"
            >
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={busy}
            aria-label={t("account.drawer.close")}
            className="grid size-10 shrink-0 place-items-center border border-border text-muted transition-colors hover:border-border-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        {step === "done" || unsettled.pending ? null : <Progress step={step === "link" ? "account" : step} />}
      </header>

      {step === "done" && receipt ? (
        <Receipt withdrawal={receipt} doneRef={doneRef} onDone={requestClose} />
      ) : unsettled.pending ? (
        <UnresolvedOperation
          summary={unsettled.pending.summary}
          busy={busy}
          message={error !== null ? errorMessage(error) : null}
          onRetry={() => unsettled.pending && void send(unsettled.pending.request)}
          onStartOver={() => {
            attempt.current = null;
            unsettled.release();
            setAmount("");
            dropDraft(draftKey);
            setStep("account");
            setError(null);
          }}
        />
      ) : step === "link" && linked ? (
        // Its own form: never inside the withdrawal's.
        <div className="px-5 pt-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))]" data-testid="withdraw-step-link">
          <LinkAccountForm
            onLink={onLink}
            verifications={linked.verifications}
            limits={linked.limits}
            holderName={holderName}
            onLinked={onLinked}
            linkedLabel={t("account.drawer.to_it")}
            onCancel={back}
            autoFocus
          />
        </div>
      ) : (
        <form onSubmit={onSubmit} noValidate>
          {step === "account" || step === "link" ? (
            <div className="px-5 py-5" data-testid="withdraw-step-account">
              {linked === null && linkedStatus === "error" ? (
                <div role="alert" className="border border-danger bg-danger-soft px-3 py-3 text-sm text-danger">
                  <p>{errorMessage(linkedError)}</p>
                  <button type="button" onClick={onReload} className={cx(QUIET_ACTION, "mt-2 text-xs")}>
                    {t("account.drawer.retry")}
                  </button>
                </div>
              ) : accounts === null || linked === null ? (
                <AccountsSkeleton />
              ) : accounts.length === 0 ? (
                <div
                  className="border-y border-rule py-6 text-center"
                  data-testid="withdraw-no-accounts"
                >
                  <Landmark className="mx-auto size-6 text-muted" aria-hidden />
                  <p className="mt-3 text-sm font-semibold">{t("account.drawer.none")}</p>
                  <p className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-muted">
                    {t("account.drawer.only_own")}
                  </p>
                  {block === null ? (
                    <button
                      type="button"
                      onClick={startLinking}
                      className="mt-4 inline-flex h-11 items-center gap-2 border border-synthetic-yellow px-4 text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase transition-colors hover:bg-synthetic-yellow hover:text-black focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                      data-testid="withdraw-link-account"
                    >
                      <Plus className="size-3.5" aria-hidden /> {t("account.drawer.link_title")}
                    </button>
                  ) : (
                    <LinkingBlockNote linked={linked} />
                  )}
                </div>
              ) : (
                <>
                  <fieldset>
                    <legend className="sr-only">{t("account.drawer.send_to")}</legend>
                    <div className="space-y-2">
                      {accounts.map((account) => (
                        <AccountOption
                          key={account.id}
                          account={account}
                          checked={account.id === selected?.id}
                          onSelect={(id) => {
                            setSelectedId(id);
                            setError(null);
                          }}
                          disabled={busy}
                        />
                      ))}
                    </div>
                  </fieldset>
                  {block === null ? (
                    <button
                      type="button"
                      onClick={startLinking}
                      disabled={busy}
                      className={cx(QUIET_ACTION, "mt-3 inline-flex min-h-10 items-center gap-1.5 text-[11px]")}
                      data-testid="withdraw-link-another"
                    >
                      <Plus className="size-3.5" aria-hidden /> {t("account.drawer.another")}
                    </button>
                  ) : null}
                </>
              )}
              {linked !== null && pending.length > 0 ? (
                <div className="mt-4" data-testid="withdraw-verifications">
                  <p className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">{t("account.drawer.verifications")}</p>
                  <ul className="mt-2 divide-y divide-border border border-border">
                    {pending.map((verification) => (
                      <VerificationRow key={verification.id} verification={verification} />
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="mt-4 flex items-start gap-2 text-xs leading-relaxed text-muted">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-synthetic-yellow" aria-hidden />
                <span>{t("account.drawer.own_names")}</span>
              </p>
            </div>
          ) : null}

          {step === "amount" ? (
            <div data-testid="withdraw-step-amount">
              {selected ? (
                <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3 text-sm">
                  <span className="min-w-0 truncate text-muted">
                    {t("account.drawer.to")} <span className="font-medium text-ink">{accountLabel(selected)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={back}
                    disabled={busy}
                    className={cx(QUIET_ACTION, "shrink-0 text-[11px]")}
                  >
                    {t("account.drawer.change")}
                  </button>
                </div>
              ) : null}
              <div className="px-5 pt-6 pb-5 text-center">
                <label htmlFor={amountId} className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
                  {t("account.drawer.to_withdraw")}
                </label>
                <div className="mx-auto mt-3 flex w-fit max-w-full items-baseline justify-center gap-1.5 px-2 pb-1">
                  <span aria-hidden className="text-3xl font-semibold text-synthetic-yellow">
                    $
                  </span>
                  {/* As in the trading checkout: the field is exactly as wide as its text. */}
                  <span className="grid min-w-0">
                    <span
                      aria-hidden
                      className={cx(AMOUNT_TYPE, "invisible col-start-1 row-start-1 pr-1 whitespace-pre")}
                    >
                      {formatAmountInput(amount)}
                    </span>
                    <input
                      ref={amountRef}
                      id={amountId}
                      value={amount === "" ? "" : formatAmountInput(amount)}
                      onChange={onTypeAmount}
                      placeholder="0"
                      // The numpad below is the keyboard on touch screens; a physical keyboard still types here.
                      inputMode="none"
                      autoComplete="off"
                      spellCheck={false}
                      size={1}
                      aria-describedby={amountHintId}
                      aria-invalid={assessment.problem === "exceeds" || undefined}
                      readOnly={busy}
                      className={cx(
                        AMOUNT_TYPE,
                        "col-start-1 row-start-1 w-0 min-w-full bg-transparent p-0 text-ink caret-synthetic-yellow outline-none placeholder:text-muted",
                      )}
                      data-testid="withdraw-amount"
                    />
                  </span>
                  <span className="text-xs font-semibold tracking-[0.16em] text-muted">MXN</span>
                </div>
                <p
                  id={amountHintId}
                  className="mt-3 flex flex-wrap items-center justify-center gap-x-2 text-xs"
                  data-testid="withdraw-amount-hint"
                >
                  {assessment.problem === "exceeds" ? (
                    <span className="font-medium text-danger">{t("account.drawer.more")}</span>
                  ) : (
                    <span className="text-muted">
                      {t("account.drawer.available_label")} <span data-testid="withdraw-available">{formatMoney(cash)}</span>
                    </span>
                  )}
                  {assessment.max !== "" ? (
                    <button
                      type="button"
                      onClick={() => editAmount(assessment.max)}
                      disabled={busy}
                      className={QUIET_ACTION}
                      data-testid="withdraw-max"
                    >
                      {t("account.drawer.max")}
                    </button>
                  ) : null}
                </p>
                {heldSome ? (
                  <p className="mx-auto mt-2 max-w-xs text-xs leading-relaxed text-muted" data-testid="withdraw-held">
                    {t("account.drawer.held", { amount: formatMoney(held) })}
                  </p>
                ) : null}
              </div>

              {/* Hairline grid: a 1 px gap over the border color draws the keys' edges. */}
              <div
                className="grid grid-cols-3 gap-px border-y border-border bg-border"
                role="group"
                aria-label={t("account.drawer.numpad")}
              >
                {NUMPAD_KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => editAmount(pressKey(amount, key))}
                    disabled={busy}
                    aria-label={KEY_LABELS[key]}
                    className={cx(
                      "grid h-14 place-items-center bg-surface font-mono text-2xl font-medium text-ink transition-colors sm:h-12",
                      "hover:bg-surface-2 active:bg-synthetic-yellow active:text-black",
                      "focus-visible:relative focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none focus-visible:ring-inset",
                      "disabled:opacity-40",
                    )}
                  >
                    {key === "back" ? <Delete className="size-6" aria-hidden /> : key}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {step === "review" && selected ? (
            <div className="px-5 pt-6" data-testid="withdraw-step-review">
              <p className="text-center text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
                {t("account.drawer.you_withdraw")}
              </p>
              <p className="mt-2 flex items-baseline justify-center gap-1.5" data-testid="withdraw-review-amount">
                <span aria-hidden className="text-3xl font-semibold text-synthetic-yellow">
                  $
                </span>
                <span className={AMOUNT_TYPE}>{formatAmount(assessment.amount, 2)}</span>
                <span className="text-xs font-semibold tracking-[0.16em] text-muted">MXN</span>
              </p>
              {/* Everything that is about to happen, open: nothing to unfold before confirming. */}
              <dl className="mt-6 space-y-2.5 border-y border-rule py-4 text-sm" data-testid="withdraw-summary">
                <SummaryRow label={t("account.drawer.beneficiary")} value={selected.holder_name} />
                <SummaryRow label={t("account.drawer.to")} value={accountLabel(selected)} />
                <SummaryRow label={t("account.drawer.bank")} value={bankName(selected)} />
                <SummaryRow label="CLABE" value={groupedClabe(selected)} mono />
                <SummaryRow label={t("account.drawer.transfer")} value="SPEI" />
                <SummaryRow label={t("account.drawer.amount")} value={formatMoney(assessment.amount)} />
                <SummaryRow label={t("account.drawer.fee")} value="$0.00" />
                <SummaryRow label={t("account.drawer.total")} value={formatMoney(assessment.amount)} strong />
                <SummaryRow label={t("account.drawer.after")} value={formatMoney(assessment.remaining)} testId="withdraw-after" />
                <SummaryRow label={t("account.drawer.hours")} value={t("account.drawer.spei_hours")} testId="withdraw-hours" />
              </dl>
              <p className="mt-4 text-center text-xs leading-relaxed text-muted">
                {t("account.drawer.leaves")}
              </p>
            </div>
          ) : null}

          {error !== null ? (
            <p
              role="alert"
              className="mx-5 mt-4 border border-danger bg-danger-soft px-3 py-2.5 text-sm text-danger"
            >
              {errorMessage(error)}
            </p>
          ) : null}

          {/* The actions stay in view while a long step scrolls beneath them. */}
          <div className="sticky bottom-0 mt-4 flex gap-2 border-t border-border bg-surface px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            {step === "account" ? null : (
              <button
                type="button"
                onClick={back}
                disabled={busy}
                aria-label={t("account.drawer.back")}
                className="grid size-14 shrink-0 place-items-center border border-border-strong text-ink transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
                data-testid="withdraw-back"
              >
                <ArrowLeft className="size-5" aria-hidden />
              </button>
            )}
            {step === "review" ? (
              <button type="submit" disabled={!canContinue || busy} className={PRIMARY} data-testid="withdraw-confirm">
                {busy ? <Loader2 className="size-5 animate-spin" aria-hidden /> : null}
                {busy ? t("account.drawer.sending") : t("account.drawer.confirm_w")}
              </button>
            ) : (
              <button type="submit" disabled={!canContinue} className={PRIMARY} data-testid="withdraw-continue">
                {t("account.drawer.continue")}
              </button>
            )}
          </div>
        </form>
      )}
    </dialog>
  );
}

/* ------------------------------------------------------------------------ */

function Progress({ step }: { step: EntryStep }) {
  const index = STEPS.findIndex((s) => s.step === step);
  return (
    <ol className="mt-3.5 grid grid-cols-3 gap-1.5" aria-label={t("account.drawer.steps")}>
      {STEPS.map((s, i) => (
        <li key={s.step} aria-current={i === index ? "step" : undefined} className="min-w-0">
          <span aria-hidden className={cx("block h-0.5", i <= index ? "bg-synthetic-yellow" : "bg-surface-2")} />
          <span
            className={cx(
              "mt-1.5 block truncate text-[10px] font-semibold tracking-[0.18em] uppercase",
              i === index ? "text-ink" : i < index ? "text-synthetic-yellow" : "text-muted",
            )}
          >
            <span className="sr-only">{t("account.drawer.step_of", { n: i + 1, total: STEPS.length })}</span>
            {s.label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function AccountOption({
  account,
  checked,
  onSelect,
  disabled,
}: {
  account: LinkedAccount;
  checked: boolean;
  onSelect: (id: string) => void;
  disabled: boolean;
}) {
  return (
    <label
      className={cx(
        "flex cursor-pointer items-start gap-3.5 border p-4 transition-colors",
        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-synthetic-yellow",
        checked ? "border-synthetic-yellow bg-surface-2" : "border-border hover:border-border-strong",
      )}
      data-testid="withdraw-account"
      data-checked={checked}
    >
      <input
        type="radio"
        name="linked-account"
        value={account.id}
        checked={checked}
        onChange={() => onSelect(account.id)}
        disabled={disabled}
        className="sr-only"
      />
      <BankMark />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-3">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate font-semibold">{bankName(account)}</span>
            {account.source === "demo" ? <DemoTag /> : null}
          </span>
          <span className="shrink-0 font-mono text-sm text-ink-2 tabular-nums" data-testid="withdraw-account-clabe">
            {maskedClabe(account)}
          </span>
        </span>
        <span className="mt-1 block truncate text-sm text-ink-2" data-testid="withdraw-account-holder">
          {account.holder_name}
        </span>
        <span className="mt-2.5 block">
          <InYourNameSeal />
        </span>
      </span>
      <span
        aria-hidden
        className={cx(
          "mt-0.5 grid size-5 shrink-0 place-items-center border",
          checked ? "border-synthetic-yellow bg-synthetic-yellow text-black" : "border-border-strong",
        )}
      >
        {checked ? <Check className="size-3.5" strokeWidth={3} /> : null}
      </span>
    </label>
  );
}

/** Why another account cannot be linked now, in a line. */
function LinkingBlockNote({ linked }: { linked: LinkedAccounts }) {
  const block = linkingBlock(linked);
  if (block === null) return null;
  const when = block === "no_attempts" ? nextAttemptAt(linked) : null;
  return (
    <p
      className="mx-auto mt-4 flex max-w-xs items-start gap-2 text-left text-xs leading-relaxed text-muted"
      data-testid="withdraw-link-blocked"
    >
      <Info className="mt-0.5 size-3.5 shrink-0 text-synthetic-yellow" aria-hidden />
      <span>{linkingBlockMessage(block, linked.limits, when ? shortWhen(when) : null)}</span>
    </p>
  );
}

function AccountsSkeleton() {
  return (
    <div role="status" aria-busy="true">
      <span className="sr-only">{t("account.drawer.loading")}</span>
      <div ref={placeholderRef} aria-hidden className="flex items-start gap-3.5 border border-border p-4 skeleton">
        <div className="size-10 bg-surface-2" />
        <div className="flex-1 space-y-2">
          <div className="h-4 w-40 bg-surface-2" />
          <div className="h-3.5 w-28 bg-surface-2" />
          <div className="h-3 w-20 bg-surface-2" />
        </div>
      </div>
    </div>
  );
}

function SummaryRow({
  label,
  value,
  strong = false,
  mono = false,
  testId,
}: {
  label: string;
  value: string;
  strong?: boolean;
  mono?: boolean;
  testId?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4" data-testid={testId}>
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd
        className={cx(
          "min-w-0 text-right tabular-nums",
          mono && "font-mono text-xs break-all",
          strong ? "font-semibold text-ink" : "text-ink-2",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function Receipt({
  withdrawal,
  doneRef,
  onDone,
}: {
  withdrawal: Withdrawal;
  doneRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  const { status, amount, linked_account } = withdrawal;
  const to = accountLabel(linked_account);
  const sentence =
    status === "processing"
      ? t("account.drawer.on_way", { amount: formatMoney(amount), to })
      : status === "settled"
        ? t("account.drawer.reached", { amount: formatMoney(amount), to })
        : t("account.drawer.came_back", { amount: formatMoney(amount) });
  return (
    <div
      className="px-5 pt-8 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-center"
      data-testid="withdraw-receipt"
      data-status={status}
    >
      {status === "settled" ? (
        <Check className="mx-auto size-8 text-verified" strokeWidth={2.5} aria-hidden />
      ) : status === "processing" ? (
        <Clock className="mx-auto size-8 text-ink-2" aria-hidden />
      ) : (
        <Undo2 className="mx-auto size-8 text-muted" aria-hidden />
      )}
      <p role="status" className="mt-4 text-lg font-semibold tracking-tight">
        {receiptTitle(withdrawal)}
      </p>
      <p className="mt-1 text-sm text-muted">{sentence}</p>
      <dl className="mt-6 space-y-2.5 border-y border-rule py-4 text-left text-sm">
        <SummaryRow label={t("account.drawer.amount")} value={formatMoney(amount)} />
        <SummaryRow label={t("account.drawer.fee")} value="$0.00" />
        <SummaryRow label={t("account.drawer.total")} value={formatMoney(amount)} strong />
        <SummaryRow label={t("account.drawer.beneficiary")} value={linked_account.holder_name} />
        <SummaryRow label={t("account.drawer.to")} value={to} />
        <SummaryRow label="CLABE" value={groupedClabe(linked_account)} mono />
        <SummaryRow label={t("account.drawer.requested")} value={formatMexicoCity(Date.parse(withdrawal.requested_at), "datetime")} />
        <SummaryRow label={t("account.drawer.status")} value={STATUS_LABELS[status]} testId="withdraw-status" />
        <SummaryRow label={t("account.drawer.key")} value={withdrawal.tracking_key} mono testId="withdraw-tracking-key" />
      </dl>
      <div className="mt-4">
        <PrintableReceipt
          title={t("account.drawer.receipt_title")}
          rows={[
            [t("account.drawer.amount"), formatMoney(amount)],
            [t("account.drawer.fee"), "$0.00"],
            [t("account.drawer.total"), formatMoney(amount)],
            [t("account.drawer.beneficiary"), linked_account.holder_name],
            [t("account.drawer.to"), to],
            ["CLABE", groupedClabe(linked_account)],
            [t("account.drawer.requested"), formatMexicoCity(Date.parse(withdrawal.requested_at), "datetime")],
            [t("account.drawer.status"), STATUS_LABELS[status]],
            [t("account.drawer.key"), withdrawal.tracking_key],
          ]}
        />
      </div>
      <p className="mt-4 text-xs leading-relaxed text-muted">
        {status === "processing"
          ? t("account.drawer.find")
          : t("account.drawer.identifies")}
      </p>
      <Link
        href={transfersPath({ transfer: withdrawal.id })}
        className="mt-3 inline-flex min-h-10 items-center gap-1.5 text-[11px] font-semibold tracking-[0.16em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
        data-testid="withdraw-track"
      >
        {t("account.drawer.track")}
        <ArrowRight className="size-3.5" aria-hidden />
      </Link>
      <button
        ref={doneRef}
        type="button"
        onClick={onDone}
        className="mt-6 h-14 w-full bg-synthetic-yellow text-base font-bold tracking-[0.18em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none"
        data-testid="withdraw-done"
      >
        {t("account.drawer.done")}
      </button>
    </div>
  );
}
