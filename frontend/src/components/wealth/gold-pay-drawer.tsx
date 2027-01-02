"use client";

import { PrintableReceipt } from "@/components/ui/printable-receipt";
import { placeholderRef } from "@/lib/motion";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Copy } from "lucide-react";

import { UnresolvedOperation, useUnresolved } from "@/components/ui/unresolved-operation";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { useStepUp } from "@/components/security/step-up-provider";
import { cx } from "@/components/ui/primitives";
import {
  FIELD_LABEL,
  FormMessage,
  GoldDialog,
  GoldQuotePanel,
  quoteUnusable,
  PRIMARY,
  Row,
  useQuoteRounds,
} from "@/components/wealth/gold-parts";
import { ApiError, describeError } from "@/lib/api/client";
import { UnreadableAnswer } from "@/lib/unresolved";
import { api, newIdempotencyKey } from "@/lib/api/endpoints";
import { writeToClipboard } from "@/lib/clipboard";
import { formatMoney } from "@/lib/decimal";
import {
  GOLD_NEEDS_NEW_QUOTE,
  destinationProblem,
  formatGain,
  formatGoldPrice,
  formatGrams,
  formatMg,
  formatPesos,
  goldForPayment,
  goldPaymentRequest,
  parseGoldPaymentPreview,
  parseGoldPaymentReceipt,
  parseGoldQuote,
  previewMatches,
  scaled,
  speiTextProblem,
  typedAmount,
} from "@/lib/gold";
import { accountLabel } from "@/lib/linked-accounts";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { goldPaymentCheck, isStepUpRequired, StepUpCancelled } from "@/lib/step-up";
import { useAuthStore } from "@/store/auth";
import { useLinkedAccountsStore } from "@/store/linked-accounts";
import { useVaultStore } from "@/store/vault";
import type {
  GoldPaymentDestination,
  GoldPaymentPreview,
  GoldPaymentReceipt,
  GoldPaymentRequest,
  GoldQuote,
} from "@/types/gold";
import type { LinkedAccount } from "@/types/wealth";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Pay MXN via SPEI using Gold (migration 0036): one atomic operation sells
 * exactly the allocated gold that yields the amount at the live bid, records
 * the disposition (enajenación) in the client's tax lots at the weighted
 * average cost, credits the pesos and sends them by SPEI.
 *
 * - Where: one of the client's linked accounts (in their own name), or a
 *   third party's CLABE where the platform allows payments to others.
 * - How much: pesos, to the cent, and an optional concept.
 * - The live quote (bid, spread, countdown) and the server's preview of the
 *   payment at it: the gold sold, the cent of excess that stays in the vault
 *   if any, the gold left, and the SAT preview: proceeds, the cost basis it
 *   releases and the nominal gain or loss. The drawer recomputes the gold
 *   sold with the backend's integer arithmetic (lib/gold.ts) and pays only
 *   when both agree; the request carries that gold, and the server sells
 *   only exactly that.
 * - Pay asks to confirm it's you first (step-up), keeps one idempotency key
 *   per attempt, and on an expired, spent or moved quote reads a new one.
 * - The receipt: the transfer's tracking key and status, the gold sold, the
 *   disposition recorded and the balances now.
 */

export interface GoldPayDrawerProps {
  open: boolean;
  onClose: () => void;
  /** The client's gold, in milligrams. */
  goldMg: string;
  accounts: LinkedAccount[];
  loadQuote: (signal: AbortSignal) => Promise<GoldQuote>;
  loadPreview: (quoteId: string, amount: string, signal: AbortSignal) => Promise<GoldPaymentPreview>;
  onPay: (request: GoldPaymentRequest, destination: string) => Promise<GoldPaymentReceipt>;
}

export function GoldPayDrawer({ open, ...rest }: GoldPayDrawerProps) {
  return open ? <PayDialog {...rest} /> : null;
}

/** Wait this long after typing before asking the server for a preview. */
const PREVIEW_DELAY_MS = 300;

const INPUT =
  "h-11 w-full border border-border-strong bg-bg px-3 text-sm text-ink outline-none focus:border-synthetic-yellow disabled:opacity-60";

type PreviewState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "ready"; preview: GoldPaymentPreview }
  | { state: "error"; error: unknown };

function PayDialog({ onClose, goldMg, accounts, loadQuote, loadPreview, onPay }: Omit<GoldPayDrawerProps, "open">) {
  const amountRef = useRef<HTMLInputElement>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const amountId = useId();
  const conceptId = useId();
  const [linkedId, setLinkedId] = useState<string | "other">(accounts[0]?.id ?? "other");
  const [third, setThird] = useState({ clabe: "", name: "", rfcCurp: "" });
  const [amount, setAmount] = useState("");
  const [concept, setConcept] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<GoldPaymentReceipt | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const held = useUnresolved<{ body: GoldPaymentRequest; destination: string }>("gold-pay", "/api/v1/wealth/gold/pay-spei");
  const [server, setServer] = useState<PreviewState>({ state: "idle" });
  const rounds = useQuoteRounds(loadQuote, { paused: receipt !== null, busy });
  // A quote that can no longer be acted on leaves no figures behind.
  const quote = quoteUnusable(rounds) ? null : rounds.quote;
  const { left } = rounds;

  const destination: GoldPaymentDestination =
    linkedId === "other" ? { kind: "beneficiary", ...third } : { kind: "linked", linkedAccountId: linkedId };
  const destinationIssue = destinationProblem(destination);
  const conceptIssue = speiTextProblem(concept, 40);
  const typed = typedAmount(amount);
  const amountIssue =
    typed === ""
      ? null
      : !/^\d{1,12}(\.\d{1,2})?$/.test(typed)
        ? t("gold.use_digits_and_at_most_two")
        : (scaled(typed, 2) ?? 0n) <= 0n
          ? t("gold.the_amount_must_be_greater_than")
          : null;
  // This side's figure: the gold the amount needs at the live bid, before asking the server.
  const local = quote && typed !== "" && amountIssue === null ? goldForPayment(typed, quote.bid) : null;
  const enoughGold = local === null || (scaled(local.mg, 3) ?? 0n) <= (scaled(goldMg, 3) ?? 0n);

  // The server's preview at this quote, shortly after the amount settles.
  const quoteId = quote?.quote_id ?? null;
  const previewable = quoteId !== null && local !== null && enoughGold && receipt === null;
  useEffect(() => {
    if (!previewable || quoteId === null) {
      setServer({ state: "idle" });
      return;
    }
    const controller = new AbortController();
    setServer({ state: "loading" });
    const timer = window.setTimeout(() => {
      loadPreview(quoteId, typed, controller.signal).then(
        (preview) => setServer({ state: "ready", preview }),
        (cause: unknown) => {
          if (!controller.signal.aborted) setServer({ state: "error", error: cause });
        },
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [previewable, quoteId, typed, loadPreview]);

  const preview = server.state === "ready" ? server.preview : null;
  // The server's figures must be this side's, at the same quote and amount.
  const agreed =
    preview !== null &&
    preview.quote_id === quoteId &&
    scaled(preview.amount, 2) === scaled(typed, 2) &&
    previewMatches(preview, typed);
  const ready = agreed && left > 0 && !busy && destinationIssue === null && conceptIssue === null;

  const destinationLabel =
    destination.kind === "linked"
      ? accountLabel(
          accounts.find((a) => a.id === destination.linkedAccountId) ?? {
            bank_code: "",
            bank_name: null,
            clabe_last4: "",
          },
        )
      : `${third.name.trim() || t("gold.the_account")} •••• ${third.clabe.trim().slice(-4)}`;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!ready || !preview) return;
    const body = goldPaymentRequest(preview, destination, concept, "");
    // The same payment retried keeps its key; another quote, amount or destination is a new one.
    const signature = JSON.stringify({ ...body, idempotency_key: null });
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() };
    await send({ body: { ...body, idempotency_key: attempt.current.key }, destination: destinationLabel });
  }

  async function send(request: { body: GoldPaymentRequest; destination: string }) {
    const summary = `${formatMoney(request.body.amount)} MXN → ${request.destination}`;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const done = await onPay(request.body, request.destination);
      held.release();
      setSentTo(request.destination);
      setReceipt(done);
    } catch (cause) {
      if (held.failed(cause, { request, summary })) {
        setError(cause);
      } else if (cause instanceof ApiError && GOLD_NEEDS_NEW_QUOTE.has(cause.code)) {
        setNotice(t("gold.the_price_moved_review_the_new"));
        rounds.next();
      } else {
        setError(cause);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <GoldDialog
      eyebrow={t("gold.pay_via_spei_with_gold")}
      title={receipt ? t("gold.payment_sent") : t("gold.pay_mxn_with_your_gold")}
      busy={busy}
      onClose={onClose}
      initialFocus={amountRef}
      testId="gold-pay-drawer"
      step={receipt ? "done" : "pay"}
    >
      {(close) =>
        receipt ? (
          <PaymentReceipt receipt={receipt} destination={sentTo ?? destinationLabel} onDone={close} />
        ) : held.pending ? (
          <UnresolvedOperation
            summary={held.pending.summary}
            busy={busy}
            message={error !== null ? describeError(error) : null}
            onRetry={() => held.pending && void send(held.pending.request)}
            onStartOver={() => {
              attempt.current = null;
              held.release();
              setAmount("");
              setError(null);
              setNotice(null);
              // The quote on screen may be the one the held request used.
              rounds.next();
            }}
          />
        ) : (
          <form onSubmit={onSubmit} noValidate className="space-y-4 px-5 py-5">
            <fieldset className="space-y-2" disabled={busy}>
              <legend className={FIELD_LABEL}>{t("gold.pay_to")}</legend>
              <div className="divide-y divide-border border border-border" data-testid="gold-pay-destinations">
                {accounts.map((a) => (
                  <label
                    key={a.id}
                    className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-sm hover:bg-surface-2"
                  >
                    <input
                      type="radio"
                      name="gold-pay-destination"
                      checked={linkedId === a.id}
                      onChange={() => setLinkedId(a.id)}
                      className="accent-synthetic-yellow"
                    />
                    <span className="min-w-0 flex-1 truncate">{accountLabel(a)}</span>
                    <span className="text-[11px] text-muted">{t("gold.your_account")}</span>
                  </label>
                ))}
                <label className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-sm hover:bg-surface-2">
                  <input
                    type="radio"
                    name="gold-pay-destination"
                    checked={linkedId === "other"}
                    onChange={() => setLinkedId("other")}
                    className="accent-synthetic-yellow"
                    data-testid="gold-pay-other"
                  />
                  <span className="flex-1">{t("gold.someone_else_s_account_clabe")}</span>
                </label>
              </div>
              {linkedId === "other" ? (
                <div className="space-y-2" data-testid="gold-pay-beneficiary">
                  <input
                    className={INPUT}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder={t("gold.clabe_18_digits")}
                    aria-label={t("gold.beneficiary_clabe")}
                    value={third.clabe}
                    onChange={(e) => setThird((t) => ({ ...t, clabe: e.target.value.replace(/\D/g, "").slice(0, 18) }))}
                    data-testid="gold-pay-clabe"
                  />
                  <input
                    className={INPUT}
                    autoComplete="off"
                    placeholder={t("gold.account_holder_s_name")}
                    aria-label={t("gold.account_holder_s_name")}
                    value={third.name}
                    onChange={(e) => setThird((t) => ({ ...t, name: e.target.value }))}
                    data-testid="gold-pay-name"
                  />
                  <input
                    className={INPUT}
                    autoComplete="off"
                    placeholder={t("gold.rfc_or_curp_optional")}
                    aria-label={t("gold.account_holder_s_rfc_or_curp")}
                    value={third.rfcCurp}
                    onChange={(e) => setThird((t) => ({ ...t, rfcCurp: e.target.value.toUpperCase() }))}
                  />
                  {destinationIssue && (third.clabe || third.name) ? (
                    <p className="text-xs text-danger" data-testid="gold-pay-destination-error">
                      {destinationIssue.message}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </fieldset>

            <div>
              <label htmlFor={amountId} className={FIELD_LABEL}>
                {t("gold.amount_to_pay_mxn")}
              </label>
              <div className="mt-2 flex items-center border border-border-strong bg-bg focus-within:border-synthetic-yellow">
                <span aria-hidden className="pl-3 font-mono text-lg text-synthetic-yellow">
                  $
                </span>
                <input
                  ref={amountRef}
                  id={amountId}
                  inputMode="decimal"
                  autoComplete="off"
                  value={amount}
                  disabled={busy}
                  onChange={(event) => {
                    setAmount(event.target.value.replace(/[^\d.]/g, ""));
                    setError(null);
                    setNotice(null);
                  }}
                  aria-invalid={amountIssue !== null || !enoughGold}
                  className="h-14 min-w-0 flex-1 bg-transparent px-2 font-mono text-3xl font-semibold tabular-nums outline-none"
                  placeholder="0.00"
                  data-testid="gold-pay-amount"
                />
                <span className="pr-3 text-sm font-medium tracking-[0.12em] text-muted">MXN</span>
              </div>
              <p className="mt-1.5 text-xs text-muted tabular-nums">
                {amountIssue ? (
                  <span className="text-danger">{amountIssue}</span>
                ) : !enoughGold ? (
                  <span className="text-danger" data-testid="gold-pay-not-enough">
                    {tx("gold.that_needs_you_hold", { choice: local ? formatMg(local.mg) : t("gold.more_gold"), goldMg: formatMg(goldMg) })}
                  </span>
                ) : (
                  <>
                    {tx("gold.your_gold", { goldMg: formatMg(goldMg), goldMg2: formatGrams(goldMg) })}
                  </>
                )}
              </p>
            </div>

            <div>
              <label htmlFor={conceptId} className={FIELD_LABEL}>
                {t("gold.concept_optional")}
              </label>
              <input
                id={conceptId}
                className={cx(INPUT, "mt-2")}
                autoComplete="off"
                maxLength={40}
                placeholder="PAGO CON ORO"
                value={concept}
                disabled={busy}
                onChange={(e) => setConcept(e.target.value)}
              />
              {conceptIssue ? <p className="mt-1 text-xs text-danger">{conceptIssue}</p> : null}
            </div>

            <GoldQuotePanel {...rounds} onRetry={rounds.next} emphasis="bid" />

            <PreviewPanel server={server} preview={preview} agreed={agreed} />

            <FormMessage notice={notice} error={error} />

            <button type="submit" disabled={!ready} className={PRIMARY} data-testid="gold-pay-confirm">
              {busy ? t("gold.paying") : preview && agreed ? t("gold.pay_with_gold", { amount: formatMoney(preview.amount) }) : t("gold.pay_with_gold_2")}
            </button>
            <p className="text-center text-[11px] leading-relaxed text-muted">
              {t("gold.one_operation_the_gold_is_sold")}
            </p>
          </form>
        )
      }
    </GoldDialog>
  );
}

function PreviewPanel({
  server,
  preview,
  agreed,
}: {
  server: PreviewState;
  preview: GoldPaymentPreview | null;
  agreed: boolean;
}) {
  if (server.state === "idle") return null;
  if (server.state === "loading") {
    return <div ref={placeholderRef} className="h-[220px] bg-surface-2 skeleton" aria-busy="true" />;
  }
  if (server.state === "error") {
    return (
      <p
        role="alert"
        className="border border-danger bg-danger-soft px-3 py-2.5 text-sm text-danger"
        data-testid="gold-pay-preview-error"
      >
        {describeError(server.error)}
      </p>
    );
  }
  if (!preview || !agreed) {
    return (
      <p role="alert" className="border border-danger bg-danger-soft px-3 py-2.5 text-sm text-danger">
        {t("gold.the_payment_s_figures_could_not")}
      </p>
    );
  }
  const d = preview.disposition;
  const gain = scaled(d.gain_mxn, 8, true) ?? 0n;
  return (
    <div className="space-y-3" data-testid="gold-pay-preview">
      <dl className="divide-y divide-border border border-border">
        <Row label={t("gold.gold_sold")} value={formatMg(preview.gold.mg)} strong testId="gold-pay-mg" />
        <Row label={t("gold.price_bid")} value={`${formatGoldPrice(preview.gold.price_per_gram)} / g`} />
        <Row
          label={t("gold.spread_cost_vs_mid")}
          value={`${formatPesos(preview.gold.spread_cost_mxn)} MXN`}
          testId="gold-pay-spread"
        />
        {(scaled(preview.excess_mxn, 2) ?? 0n) > 0n ? (
          <Row label={t("gold.stays_in_your_vault")} value={`${formatMoney(preview.excess_mxn)} MXN`} testId="gold-pay-excess" />
        ) : null}
        <Row label={t("gold.gold_left")} value={formatMg(preview.balance_after_mg)} />
      </dl>
      <section aria-label={t("gold.tax_preview")} className="border border-border bg-bg" data-testid="gold-pay-tax">
        <p className="border-b border-border px-3.5 py-2 text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
          {t("gold.sat_preview_disposition_enajenacion")}
        </p>
        <dl className="divide-y divide-border">
          <Row label={t("gold.proceeds")} value={`${formatMoney(d.proceeds_mxn)} MXN`} />
          <Row
            label={t("gold.cost_basis_weighted_average")}
            value={`${formatPesos(d.cost_basis_mxn)} MXN`}
            testId="gold-pay-basis"
          />
          <Row
            label={gain < 0n ? t("gold.capital_loss") : t("gold.capital_gain")}
            value={formatGain(d.gain_mxn)}
            tone={gain > 0n ? "gain" : gain < 0n ? "loss" : undefined}
            testId="gold-pay-gain"
          />
          <Row label={t("gold.your_average_cost")} value={`${formatGoldPrice(d.average_cost_per_gram)} / g`} />
        </dl>
        <p className="border-t border-border px-3.5 py-2 text-[11px] leading-relaxed text-muted">
          {t("gold.nominal_before_any_inflation_adjustment_it")}
        </p>
      </section>
    </div>
  );
}

function PaymentReceipt({
  receipt,
  destination,
  onDone,
}: {
  receipt: GoldPaymentReceipt;
  destination: string;
  onDone: () => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const transfer = receipt.transfer;
  return (
    <div className="space-y-4 px-5 py-5" data-testid="gold-pay-receipt">
      <p className="flex items-center gap-2 text-sm text-verified">
        <CheckCircle2 className="size-4" aria-hidden />{" "}{t("gold.sold_credited_and_sent_by_spei")}
      </p>
      <dl className="divide-y divide-border border border-border">
        <Row label={t("gold.sent")} value={`${formatMoney(receipt.amount)} MXN`} strong testId="gold-pay-receipt-amount" />
        <Row label={t("gold.to")} value={destination} />
        <Row
          label={t("gold.status")}
          value={transfer.status === "processing" ? t("gold.processing") : transfer.status === "settled" ? t("gold.settled") : t("gold.returned")}
        />
        <div className="flex items-baseline justify-between gap-3 px-3.5 py-2.5">
          <dt className="text-xs text-muted">{t("gold.tracking_key")}</dt>
          <dd className="flex items-center gap-2 font-mono text-xs break-all" data-testid="gold-pay-tracking">
            {transfer.tracking_key}
            <button
              type="button"
              onClick={() => void writeToClipboard(transfer.tracking_key).then((ok) => setCopied(ok))}
              aria-label={t("gold.copy_the_tracking_key")}
              className="text-synthetic-yellow"
            >
              <Copy className="size-3.5" aria-hidden />
            </button>
          </dd>
        </div>
        {copied ? <p className="px-3.5 py-1 text-[11px] text-muted">{t("gold.copied")}</p> : null}
        <Row label={t("gold.gold_sold")} value={formatMg(receipt.gold.mg)} testId="gold-pay-receipt-mg" />
        <Row label={t("gold.price_bid")} value={`${formatGoldPrice(receipt.gold.price_per_gram)} / g`} />
        <Row label={t("gold.capital_gain_sat")} value={formatGain(receipt.disposition.gain_mxn)} />
        <Row label={t("gold.gold_now")} value={formatMg(receipt.balances.gold_mg)} />
      </dl>
      <PrintableReceipt
        title={t("gold.pay_receipt")}
        rows={[
          [t("gold.sent"), `${formatMoney(receipt.amount)} MXN`],
          [t("gold.to"), destination],
          [t("gold.tracking_key"), transfer.tracking_key],
          [t("gold.gold_sold"), formatMg(receipt.gold.mg)],
          [t("gold.price_bid"), `${formatGoldPrice(receipt.gold.price_per_gram)} / g`],
          [t("gold.capital_gain_sat"), formatGain(receipt.disposition.gain_mxn)],
        ]}
      />
      <button type="button" onClick={onDone} className={PRIMARY} data-testid="gold-pay-done">
        {t("gold.done")}
      </button>
    </div>
  );
}

const UNREADABLE_QUOTE = t("gold.the_gold_price_could_not_be");
const UNREADABLE_PREVIEW = t("gold.the_payment_s_preview_could_not");
const UNREADABLE_RECEIPT =
  t("gold.the_payment_went_through_but_its");

/** The drawer, wired to the API, the step-up check and the stores: `open()` shows it. */
export function useGoldPayment(): { open: () => void; drawer: ReactNode } {
  const router = useRouter();
  const guard = useStepUp();
  const { token, refresh } = useDashboard();
  const balance = useVaultStore((s) => s.balance);
  const loaded = useLinkedAccountsStore((s) => s.data?.accounts ?? null);
  const [opened, setOpened] = useState(0);
  // The opening whose linked accounts were read (or could not be): without them, someone else's CLABE still works.
  const [settled, setSettled] = useState(0);
  const accounts = loaded ?? (opened > 0 && settled === opened ? [] : null);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const unauthorized = useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.isUnauthorized) endSession();
      return error;
    },
    [endSession],
  );

  const loadQuote = useCallback(
    async (signal: AbortSignal): Promise<GoldQuote> => {
      try {
        const q = parseGoldQuote(await api.goldQuote(token, signal));
        if (!q) throw new Error(UNREADABLE_QUOTE);
        return q;
      } catch (error) {
        throw unauthorized(error);
      }
    },
    [token, unauthorized],
  );

  const loadPreview = useCallback(
    async (quoteId: string, amount: string, signal: AbortSignal): Promise<GoldPaymentPreview> => {
      try {
        const p = parseGoldPaymentPreview(await api.goldPaymentPreview(token, quoteId, amount, signal));
        if (!p) throw new Error(UNREADABLE_PREVIEW);
        return p;
      } catch (error) {
        throw unauthorized(error);
      }
    },
    [token, unauthorized],
  );

  const pay = useCallback(
    async (request: GoldPaymentRequest, destination: string): Promise<GoldPaymentReceipt> => {
      let body: unknown;
      try {
        body = await guard(
          () => api.goldPay(token, request),
          goldPaymentCheck(request.amount, destination, formatMg(request.expected_gold_mg)),
        );
      } catch (error) {
        if (error instanceof StepUpCancelled || isStepUpRequired(error)) throw error;
        throw unauthorized(error);
      }
      // A 2xx means it paid: never claim a failure that may be false.
      const receipt = parseGoldPaymentReceipt(body);
      if (!receipt || receipt.gold.quote_id !== request.quote_id) throw new UnreadableAnswer(UNREADABLE_RECEIPT);
      void refresh();
      return receipt;
    },
    [guard, token, unauthorized, refresh],
  );

  // The linked accounts, read again each time the drawer opens.
  useEffect(() => {
    if (opened === 0) return;
    const controller = new AbortController();
    useLinkedAccountsStore
      .getState()
      .load((signal) => api.linkedAccounts(token, signal), controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setSettled(opened);
      });
    return () => controller.abort();
  }, [opened, token]);

  const [open, setOpen] = useState(false);
  const show = useCallback(() => {
    setOpen(true);
    setOpened((n) => n + 1);
  }, []);

  const drawer = (
    <GoldPayDrawer
      // A fresh drawer each opening, once the linked accounts are known. Its own prefix: the Vault renders
      // the gold and FX drawers side by side, and siblings keyed alike would be duplicated or dropped.
      key={open && accounts !== null ? `gold-pay-open-${opened}` : "gold-pay-closed"}
      open={open && balance !== null && accounts !== null}
      onClose={() => setOpen(false)}
      goldMg={balance?.gold_mg ?? "0"}
      accounts={accounts ?? []}
      loadQuote={loadQuote}
      loadPreview={loadPreview}
      onPay={pay}
    />
  );
  return { open: show, drawer };
}
