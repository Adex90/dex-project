"use client";

import { useStepUp } from "@/components/security/step-up-provider";
import { PrintableReceipt } from "@/components/ui/printable-receipt";
import { goldSaleCheck } from "@/lib/step-up";
import { formatMexicoCity } from "@/lib/time";
import { useCallback, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { cx } from "@/components/ui/primitives";
import { UnresolvedOperation, useUnresolved } from "@/components/ui/unresolved-operation";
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
import { formatMoney, fromUnits, toUnits } from "@/lib/decimal";
import {
  GOLD_NEEDS_NEW_QUOTE,
  formatGoldPrice,
  formatGrams,
  formatMg,
  formatPesos,
  goldConvertRequest,
  maxAmount,
  parseGoldQuote,
  parseGoldReceipt,
  previewGoldTrade,
} from "@/lib/gold";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import { useVaultStore } from "@/store/vault";
import type { GoldConvertRequest, GoldDirection, GoldQuote, GoldReceipt } from "@/types/gold";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Gold Trade Drawer: buying allocated gold with pesos, or selling it for
 * pesos (migration 0036), at a quote held for seconds.
 *
 * - The live quote: what a gram costs (ask), what it yields (bid), the mid
 *   and the spread per side, with a countdown; the next quote is read as it
 *   runs out.
 * - Buying takes pesos and gives milligrams; selling takes milligrams (to the
 *   microgram) and gives pesos. The exact figures, the price applied and the
 *   spread cost against the mid are computed here with the backend's integer
 *   arithmetic (lib/gold.ts); the request carries the credit shown, and the
 *   backend trades only if its own figure is exactly that.
 * - One idempotency key per attempt (the same quote, direction and amount
 *   keep it): a lost answer can never trade twice. An expired or spent
 *   quote, or a moved figure, reads a new quote and asks again.
 * - The receipt: what left and arrived, the price, the spread cost and the
 *   balances now. The vault's socket brings the new balance to the page.
 */

export interface GoldTradeDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Available pesos and gold (milligrams). */
  balances: { mxn: string; goldMg: string };
  loadQuote: (signal: AbortSignal) => Promise<GoldQuote>;
  onTrade: (request: GoldConvertRequest) => Promise<GoldReceipt>;
  initialDirection?: GoldDirection;
}

export function GoldTradeDrawer({ open, ...rest }: GoldTradeDrawerProps) {
  return open ? <TradeDialog {...rest} /> : null;
}

const DIRECTION_LABEL: Record<GoldDirection, string> = { MXN_TO_GOLD: t("gold.buy_gold"), GOLD_TO_MXN: t("gold.sell_gold") };

function TradeDialog({
  onClose,
  balances,
  loadQuote,
  onTrade,
  initialDirection = "MXN_TO_GOLD",
}: Omit<GoldTradeDrawerProps, "open">) {
  const amountRef = useRef<HTMLInputElement>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const amountId = useId();
  const hintId = useId();
  const [direction, setDirection] = useState<GoldDirection>(initialDirection);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<GoldReceipt | null>(null);
  const held = useUnresolved<GoldConvertRequest>("gold-trade", "/api/v1/ifpe/oro/convertir");
  const rounds = useQuoteRounds(loadQuote, { paused: receipt !== null, busy });
  // A quote that can no longer be acted on leaves no figures behind.
  const quote = quoteUnusable(rounds) ? null : rounds.quote;
  const { left } = rounds;

  const buying = direction === "MXN_TO_GOLD";
  const available = buying ? balances.mxn : balances.goldMg;
  const preview = quote && amount.trim() !== "" ? previewGoldTrade(direction, amount, quote, available) : null;
  const ready = Boolean(quote && preview?.ok && left > 0 && !busy);

  function choose(d: GoldDirection) {
    if (busy || d === direction) return;
    setDirection(d);
    setAmount("");
    setError(null);
    setNotice(null);
    amountRef.current?.focus();
  }

  function fillMax() {
    if (busy) return;
    // Whole cents of the available pesos (rounded down), or all the gold, to the microgram.
    setAmount(maxAmount(direction, available));
    setError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!quote || !preview?.ok || busy) return;
    const body = goldConvertRequest(preview.preview, amount, quote.quote_id, "");
    // The same trade retried keeps its key; another quote, direction or amount is a new one.
    const signature = JSON.stringify([body.quote_id, body.direction, body.amount, body.expected_credit]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() };
    const pesos = `${formatMoney(preview.preview.mxn)} MXN`;
    const gold = `${preview.preview.mg} mg XAU`;
    const summary = body.direction === "MXN_TO_GOLD" ? `${pesos} → ${gold}` : `${gold} → ${pesos}`;
    await send({ ...body, idempotency_key: attempt.current.key }, summary);
  }

  async function send(request: GoldConvertRequest, summary: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const done = await onTrade(request);
      held.release();
      setReceipt(done);
    } catch (cause) {
      if (held.failed(cause, { request, summary })) {
        setError(cause);
      } else if (cause instanceof ApiError && GOLD_NEEDS_NEW_QUOTE.has(cause.code)) {
        setNotice(t("gold.the_price_moved_review_the_new_2"));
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
      eyebrow={t("gold.allocated_gold_999_9")}
      title={receipt ? (receipt.direction === "MXN_TO_GOLD" ? t("gold.gold_bought") : t("gold.gold_sold")) : t("gold.buy_or_sell_gold")}
      busy={busy}
      onClose={onClose}
      initialFocus={amountRef}
      testId="gold-trade-drawer"
      step={receipt ? "done" : "trade"}
    >
      {(close) =>
        receipt ? (
          <TradeReceipt receipt={receipt} onDone={close} />
        ) : held.pending ? (
          <UnresolvedOperation
            summary={held.pending.summary}
            busy={busy}
            message={error !== null ? describeError(error) : null}
            onRetry={() => held.pending && void send(held.pending.request, held.pending.summary)}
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
            <div
              className="grid grid-cols-2 gap-px border border-border bg-border"
              role="group"
              aria-label={t("gold.buy_or_sell")}
            >
              {(["MXN_TO_GOLD", "GOLD_TO_MXN"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={direction === d}
                  disabled={busy}
                  onClick={() => choose(d)}
                  data-testid="gold-direction"
                  data-direction={d}
                  className={cx(
                    "h-10 text-xs font-semibold tracking-[0.14em] uppercase transition-colors focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
                    direction === d ? "bg-synthetic-yellow text-black" : "bg-surface text-ink-2 hover:text-ink",
                  )}
                >
                  {DIRECTION_LABEL[d]}
                </button>
              ))}
            </div>

            <GoldQuotePanel {...rounds} onRetry={rounds.next} emphasis={buying ? "ask" : "bid"} />

            <div>
              <div className="flex items-baseline justify-between gap-3">
                <label htmlFor={amountId} className={FIELD_LABEL}>
                  {buying ? t("gold.you_pay_mxn") : t("gold.you_sell_milligrams")}
                </label>
                <button
                  type="button"
                  onClick={fillMax}
                  disabled={busy}
                  className="text-[11px] font-semibold tracking-wide text-synthetic-yellow uppercase underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                  data-testid="gold-max"
                >
                  {t("gold.max")}
                </button>
              </div>
              <div className="mt-2 flex items-center border border-border-strong bg-bg focus-within:border-synthetic-yellow">
                {buying ? (
                  <span aria-hidden className="pl-3 font-mono text-lg text-synthetic-yellow">
                    $
                  </span>
                ) : null}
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
                  aria-describedby={hintId}
                  aria-invalid={preview !== null && !preview.ok}
                  className="h-14 min-w-0 flex-1 bg-transparent px-3 font-mono text-3xl font-semibold tabular-nums outline-none"
                  placeholder={buying ? "0.00" : "0.000"}
                  data-testid="gold-amount"
                />
                <span className="pr-3 text-sm font-medium tracking-[0.12em] text-muted">{buying ? "MXN" : "mg"}</span>
              </div>
              <p id={hintId} className="mt-1.5 text-xs text-muted tabular-nums">
                {preview && !preview.ok ? (
                  <span className="text-danger" data-testid="gold-amount-error">
                    {preview.error}
                  </span>
                ) : buying ? (
                  <>{tx("gold.available_mxn", { available: formatMoney(available) })}</>
                ) : (
                  <>
                    {tx("gold.your_gold_2", { available: formatMg(available), available2: formatGrams(available) })}
                  </>
                )}
              </p>
            </div>

            {preview?.ok ? (
              <dl className="divide-y divide-border border border-border" data-testid="gold-preview">
                <Row
                  label={buying ? t("gold.you_receive") : t("gold.you_receive_mxn")}
                  value={buying ? formatMg(preview.preview.mg) : `${formatMoney(preview.preview.mxn)} MXN`}
                  strong
                  testId="gold-credit"
                />
                {buying ? <Row label={t("gold.in_grams")} value={formatGrams(preview.preview.mg)} /> : null}
                <Row
                  label={buying ? t("gold.price_ask") : t("gold.price_bid")}
                  value={`${formatGoldPrice(preview.preview.price)} / g`}
                />
                <Row
                  label={t("gold.spread_cost_vs_mid")}
                  value={`${formatMoney(preview.preview.spread_cost_mxn)} MXN`}
                  testId="gold-spread-cost"
                />
                {buying ? null : (
                  <>
                    <Row label={t("gold.gold_after")} value={formatMg(goldAfter(balances.goldMg, preview.preview.mg))} testId="gold-after" />
                    <Row label={t("gold.paid_when")} value={t("gold.at_once_into_your_vault")} />
                  </>
                )}
              </dl>
            ) : null}

            <FormMessage notice={notice} error={error} />

            <button type="submit" disabled={!ready} className={PRIMARY} data-testid="gold-confirm">
              {busy ? t("gold.confirming") : buying ? t("gold.buy_gold") : t("gold.sell_gold")}
            </button>
            <p className="text-center text-[11px] leading-relaxed text-muted">
              {buying
                ? t("gold.bought_gold_is_allocated_metal_in")
                : t("gold.a_sale_is_a_disposition_for")}
            </p>
          </form>
        )
      }
    </GoldDialog>
  );
}

/** What is left after selling `sold` milligrams of `held`, to the microgram. */
function goldAfter(held: string, sold: string): string {
  return fromUnits(toUnits(held) - toUnits(sold));
}

function TradeReceipt({ receipt, onDone }: { receipt: GoldReceipt; onDone: () => void }): ReactNode {
  const buying = receipt.direction === "MXN_TO_GOLD";
  const { gold } = receipt;
  return (
    <div className="space-y-4 px-5 py-5" data-testid="gold-receipt">
      <p className="flex items-center gap-2 text-sm text-verified">
        <CheckCircle2 className="size-4" aria-hidden /> {buying ? t("gold.allocated_to_your_vault") : t("gold.paid_into_your_vault")}
      </p>
      <dl className="divide-y divide-border border border-border">
        <Row label={t("gold.gold")} value={`${buying ? "+" : "−"}${formatMg(gold.mg)}`} strong testId="gold-receipt-mg" />
        <Row label={t("gold.pesos")} value={`${buying ? "−" : "+"}${formatMoney(gold.mxn)} MXN`} testId="gold-receipt-mxn" />
        <Row label={t("gold.price")} value={`${formatGoldPrice(gold.price_per_gram)} / g`} />
        <Row label={t("gold.mid")} value={`${formatGoldPrice(gold.mid_per_gram)} / g`} />
        <Row label={t("gold.spread_cost")} value={`${formatPesos(gold.spread_cost_mxn)} MXN`} />
        <Row label={t("gold.gold_now")} value={formatMg(receipt.balances.gold_mg)} testId="gold-receipt-balance" />
        <Row label={t("gold.available_mxn_now")} value={`${formatMoney(receipt.balances.mxn_available)} MXN`} />
      </dl>
      {buying ? null : (
        <PrintableReceipt
          title={t("gold.sale_receipt")}
          rows={[
            [t("gold.gold"), `−${formatMg(gold.mg)}`],
            [t("gold.pesos"), `+${formatMoney(gold.mxn)} MXN`],
            [t("gold.price"), `${formatGoldPrice(gold.price_per_gram)} / g`],
            [t("gold.mid"), `${formatGoldPrice(gold.mid_per_gram)} / g`],
            [t("gold.spread_cost"), `${formatPesos(gold.spread_cost_mxn)} MXN`],
            [t("gold.executed"), formatMexicoCity(receipt.executed_at, "exact")],
            [t("gold.operation_id"), receipt.conversion_id],
          ]}
        />
      )}
      <button type="button" onClick={onDone} className={PRIMARY} data-testid="gold-done">
        {t("gold.done")}
      </button>
    </div>
  );
}

const UNREADABLE_QUOTE = t("gold.the_gold_price_could_not_be");
const UNREADABLE_RECEIPT =
  t("gold.the_trade_went_through_but_its");

/** The drawer, wired to the API and the vault store: `open("MXN_TO_GOLD")` shows it. */
export function useGoldTrade(): { open: (direction?: GoldDirection) => void; drawer: ReactNode } {
  const router = useRouter();
  const { token, refresh } = useDashboard();
  const guard = useStepUp();
  const balance = useVaultStore((s) => s.balance);
  const [state, setState] = useState<{ open: boolean; direction: GoldDirection }>({
    open: false,
    direction: "MXN_TO_GOLD",
  });

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const loadQuote = useCallback(
    async (signal: AbortSignal): Promise<GoldQuote> => {
      try {
        const q = parseGoldQuote(await api.goldQuote(token, signal));
        if (!q) throw new Error(UNREADABLE_QUOTE);
        return q;
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
    },
    [token, endSession],
  );

  const trade = useCallback(
    async (request: GoldConvertRequest): Promise<GoldReceipt> => {
      let body: unknown;
      try {
        // A sale asks who you are again when the server says so; a purchase never does.
        body =
          request.direction === "GOLD_TO_MXN"
            ? await guard(() => api.goldConvert(token, request), goldSaleCheck(request.amount, request.expected_credit))
            : await api.goldConvert(token, request);
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
      // A 2xx means it traded: never claim a failure that may be false.
      const receipt = parseGoldReceipt(body);
      if (!receipt || receipt.gold.quote_id !== request.quote_id || receipt.direction !== request.direction) {
        throw new UnreadableAnswer(UNREADABLE_RECEIPT);
      }
      void refresh();
      return receipt;
    },
    [token, endSession, refresh, guard],
  );

  const open = useCallback((direction: GoldDirection = "MXN_TO_GOLD") => setState({ open: true, direction }), []);

  const drawer = (
    <GoldTradeDrawer
      // A fresh drawer each opening. Its own prefix: the Vault renders the gold and FX drawers side by side,
      // and siblings keyed alike would be duplicated or dropped.
      key={state.open ? `gold-trade-open-${state.direction}` : "gold-trade-closed"}
      open={state.open && balance !== null}
      onClose={() => setState((s) => ({ ...s, open: false }))}
      balances={{ mxn: balance?.available_cash ?? "0", goldMg: balance?.gold_mg ?? "0" }}
      loadQuote={loadQuote}
      onTrade={trade}
      initialDirection={state.direction}
    />
  );
  return { open, drawer };
}
