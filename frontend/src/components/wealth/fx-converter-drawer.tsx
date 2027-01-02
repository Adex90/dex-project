"use client";

import { formatMexicoCity } from "@/lib/time";
import { placeholderRef } from "@/lib/motion";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownUp, CheckCircle2, RefreshCw, X } from "lucide-react";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { cx } from "@/components/ui/primitives";
import { UnresolvedOperation, useUnresolved } from "@/components/ui/unresolved-operation";
import { ApiError, describeError } from "@/lib/api/client";
import { UnreadableAnswer } from "@/lib/unresolved";
import { api, newIdempotencyKey } from "@/lib/api/endpoints";
import { formatAmount } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import {
  buys,
  formatFxRate,
  formatSpread,
  parseFxQuote,
  parseFxReceipt,
  previewConversion,
  requestAmount,
  requestCredit,
  secondsLeft,
  sells,
} from "@/lib/fx";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import { useVaultStore } from "@/store/vault";
import type { FxConvertRequest, FxDirection, FxQuote, FxReceipt } from "@/types/fx";
import { closeWithMotion } from "@/lib/motion";

/*
 * FX Converter Drawer: pesos to dollars and back (roadmap item 6, migration
 * 0030), in the Sovereign Gold identity (square, black and charcoal, one gold
 * action).
 *
 * - The live quote: the mid rate, what the client pays per dollar (ask) and
 *   receives (bid), the spread per side, and a countdown. A quote holds for
 *   seconds; the drawer asks for the next one as it runs out, and the same
 *   unused quote comes back while it has time left.
 * - The amount, in what the client sells, against their available balance of
 *   it (Max fills it). The exact debit and credit, the rate applied and the
 *   spread cost against the mid are computed here with the backend's integer
 *   arithmetic (lib/fx.ts): what is shown is what converts. The request
 *   carries the credit shown; the backend converts only if it is exactly
 *   that, so a different figure is never executed.
 * - Convert: one idempotency key per attempt (the same quote, direction and
 *   amount keep it), so a lost answer can never convert twice. An expired or
 *   used quote, or a changed amount, fetches a new quote and asks again.
 * - The receipt, instantly: what left and arrived, the rate, the spread
 *   cost, the two ledger entries (MXN and USD) and the balances now. The
 *   vault's socket brings the new balance to the page behind.
 * - A native <dialog> as a modal: focus stays inside, Escape closes (not while
 *   converting), closing returns focus to the button that opened it. On a
 *   phone, a bottom sheet; on a desktop, a centered panel.
 */

export interface FxConverterDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Available pesos and dollars. */
  balances: { mxn: string; usd: string };
  loadQuote: (signal: AbortSignal) => Promise<FxQuote>;
  onConvert: (request: FxConvertRequest) => Promise<FxReceipt>;
  initialDirection?: FxDirection;
}

export function FxConverterDrawer({ open, ...rest }: FxConverterDrawerProps) {
  return open ? <FxDialog {...rest} /> : null;
}

/** Ask for the next quote this many seconds before the current one runs out. */
const REFRESH_AHEAD_S = 3;

const DIRECTION_LABEL: Record<FxDirection, string> = { MXN_TO_USD: "MXN → USD", USD_TO_MXN: "USD → MXN" };

const PRIMARY =
  "inline-flex h-12 w-full items-center justify-center gap-2 border border-synthetic-yellow bg-synthetic-yellow px-4 text-sm font-semibold text-black transition-colors hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:bg-surface-2 disabled:text-muted";

/** Codes after which the quote must be read again before converting. */
const NEEDS_NEW_QUOTE = new Set(["FX_COTIZACION_VENCIDA", "FX_COTIZACION_USADA", "FX_IMPORTE_DISTINTO"]);

function FxDialog({
  onClose,
  balances,
  loadQuote,
  onConvert,
  initialDirection = "MXN_TO_USD",
}: Omit<FxConverterDrawerProps, "open">) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const titleId = useId();
  const amountId = useId();
  const hintId = useId();
  const [direction, setDirection] = useState<FxDirection>(initialDirection);
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<FxQuote | null>(null);
  const [quoteError, setQuoteError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<FxReceipt | null>(null);
  const held = useUnresolved<FxConvertRequest>("fx", "/api/v1/wealth/fx/convert");

  // A modal from the first frame; the page behind does not scroll meanwhile.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    amountRef.current?.focus();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = overflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  // The quote, again each round (on opening, as it runs out, after a refusal).
  useEffect(() => {
    if (receipt) return;
    const controller = new AbortController();
    loadQuote(controller.signal).then(
      (q) => {
        setQuote(q);
        setQuoteError(null);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setQuoteError(cause);
      },
    );
    return () => controller.abort();
  }, [loadQuote, round, receipt]);

  // The countdown, and the next quote just before this one runs out.
  useEffect(() => {
    if (receipt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [receipt]);
  const left = quote ? secondsLeft(quote, now) : 0;
  // Only the crossing matters: once the next quote lands, `left` jumps back up.
  const runningOut = quote !== null && left <= REFRESH_AHEAD_S;
  useEffect(() => {
    if (runningOut && !busy && !receipt) setRound((n) => n + 1);
  }, [runningOut, busy, receipt]);

  useEffect(() => {
    if (receipt) doneRef.current?.focus();
  }, [receipt]);

  const available = direction === "MXN_TO_USD" ? balances.mxn : balances.usd;
  const preview = quote && amount.trim() !== "" ? previewConversion(direction, amount, quote, available) : null;
  const ready = Boolean(quote && preview?.ok && left > 0 && !busy);

  /** Plays the exit, then closes (not while a request is in flight). */
  function requestClose() {
    if (!busy && dialogRef.current) closeWithMotion(dialogRef.current, () => dialogRef.current?.close());
  }

  function flip() {
    if (busy) return;
    setDirection((d) => (d === "MXN_TO_USD" ? "USD_TO_MXN" : "MXN_TO_USD"));
    setAmount("");
    setError(null);
    setNotice(null);
    amountRef.current?.focus();
  }

  function fillMax() {
    if (busy) return;
    // Whole cents of what is available, rounded down.
    setAmount(requestCredit({ currency: sells(direction), amount: available }));
    setError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!quote || !preview?.ok || busy) return;
    const body: Omit<FxConvertRequest, "idempotency_key"> = {
      quote_id: quote.quote_id,
      direction,
      amount: requestAmount(amount),
      expected_credit: requestCredit(preview.preview.credit),
    };
    // The same conversion retried keeps its key; another quote, direction or amount is a new one.
    const signature = JSON.stringify(body);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() };
    const summary = `${money(preview.preview.debit.amount, preview.preview.debit.currency)} → ${buys(direction)}`;
    await send({ ...body, idempotency_key: attempt.current.key }, summary);
  }

  async function send(request: FxConvertRequest, summary: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const done = await onConvert(request);
      held.release();
      setReceipt(done);
    } catch (cause) {
      if (held.failed(cause, { request, summary })) {
        setError(cause);
      } else if (cause instanceof ApiError && NEEDS_NEW_QUOTE.has(cause.code)) {
        setNotice(t("fx.rate_moved"));
        setRound((n) => n + 1);
      } else {
        setError(cause);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) requestClose();
      }}
      className={cx(
        "inset-0 mx-0 mt-auto mb-0 h-fit max-h-[92dvh] w-full max-w-full overflow-y-auto p-0",
        "border-t border-border bg-surface text-ink sm:m-auto sm:max-w-md sm:border",
        "backdrop:bg-black/75",
      )}
      data-motion="sheet"
      data-testid="fx-drawer"
      data-step={receipt ? "done" : "convert"}
    >
      <header className="border-b border-border px-5 pt-4 pb-3.5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
              {t("fx.eyebrow")}
            </p>
            <h2 id={titleId} className="mt-1 truncate text-base font-semibold tracking-tight">
              {t(receipt ? "fx.converted" : "fx.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={busy}
            aria-label={t("fx.close")}
            className="grid size-10 shrink-0 place-items-center border border-border text-muted transition-colors hover:border-border-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </header>

      {receipt ? (
        <Receipt receipt={receipt} doneRef={doneRef} onDone={requestClose} />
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
            setRound((n) => n + 1);
          }}
        />
      ) : (
        <form onSubmit={onSubmit} noValidate className="space-y-4 px-5 py-5">
          <div className="grid grid-cols-[1fr_auto] items-center gap-2">
            <div className="grid grid-cols-2 gap-px border border-border bg-border" role="group" aria-label={t("fx.direction")}>
              {(["MXN_TO_USD", "USD_TO_MXN"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={direction === d}
                  disabled={busy}
                  onClick={() => (direction === d ? undefined : flip())}
                  data-testid="fx-direction"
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
            <button
              type="button"
              onClick={flip}
              disabled={busy}
              aria-label={t("fx.swap")}
              className="grid size-10 place-items-center border border-border text-ink-2 transition-colors hover:border-synthetic-yellow hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            >
              <ArrowDownUp className="size-4" aria-hidden />
            </button>
          </div>

          <QuotePanel quote={quote} error={quoteError} left={left} onRetry={() => setRound((n) => n + 1)} />

          <div>
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor={amountId} className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
                {t("fx.you_sell", { currency: sells(direction) })}
              </label>
              <button
                type="button"
                onClick={fillMax}
                disabled={busy}
                className="text-[11px] font-semibold tracking-wide text-synthetic-yellow uppercase underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                data-testid="fx-max"
              >
                {t("fx.max")}
              </button>
            </div>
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
                aria-describedby={hintId}
                aria-invalid={preview !== null && !preview.ok}
                className="h-14 min-w-0 flex-1 bg-transparent px-2 font-mono text-3xl font-semibold tabular-nums outline-none"
                placeholder="0.00"
                data-testid="fx-amount"
              />
              <span className="pr-3 text-sm font-medium tracking-[0.12em] text-muted">{sells(direction)}</span>
            </div>
            <p id={hintId} className="mt-1.5 text-xs text-muted tabular-nums">
              {preview && !preview.ok ? (
                <span className="text-danger" data-testid="fx-amount-error">
                  {preview.error}
                </span>
              ) : (
                <>
                  {t("fx.available", { amount: formatAmount(available, 2), currency: sells(direction) })}
                </>
              )}
            </p>
          </div>

          <dl className="divide-y divide-border border border-border bg-surface-2" data-testid="fx-preview">
            <Row
              label={t("fx.you_pay")}
              value={preview?.ok ? money(preview.preview.debit.amount, preview.preview.debit.currency) : "—"}
              testId="fx-debit"
            />
            <Row
              label={t("fx.you_receive")}
              value={preview?.ok ? money(preview.preview.credit.amount, preview.preview.credit.currency) : "—"}
              strong
              testId="fx-credit"
            />
            <Row
              label={t("fx.rate")}
              value={quote ? t("fx.mxn_per_usd", { rate: formatFxRate(direction === "MXN_TO_USD" ? quote.ask : quote.bid) }) : "—"}
              testId="fx-rate"
            />
            <Row
              label={t("fx.spread_cost")}
              value={preview?.ok ? money(preview.preview.spread_cost_mxn, "MXN", 4) : "—"}
              testId="fx-spread-cost"
            />
          </dl>
          <p className="text-[11px] leading-relaxed text-muted">
            {t("fx.how_it_is_charged")}
          </p>

          {notice ? (
            <p
              role="status"
              className="border border-control bg-surface-2 px-3 py-2 text-xs text-ink"
              data-testid="fx-notice"
            >
              {notice}
            </p>
          ) : null}
          {error !== null ? (
            <p
              role="alert"
              className="border border-danger bg-danger-soft px-3 py-2 text-sm text-danger"
              data-testid="fx-error"
            >
              {describeError(error)}
            </p>
          ) : null}

          <button type="submit" disabled={!ready} className={PRIMARY} data-testid="fx-confirm">
            {busy ? (
              <>
                <RefreshCw className="size-4 motion-safe:animate-spin" aria-hidden /> {t("fx.converting")}
              </>
            ) : preview?.ok ? (
              t("fx.convert_amount", { amount: money(preview.preview.debit.amount, preview.preview.debit.currency), currency: buys(direction) })
            ) : (
              t("fx.convert")
            )}
          </button>
        </form>
      )}
    </dialog>
  );
}

function money(amount: string, currency: string, places = 2): string {
  return `$${formatAmount(amount, places)} ${currency}`;
}

function Row({
  label,
  value,
  strong = false,
  testId,
}: {
  label: string;
  value: string;
  strong?: boolean;
  testId?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-3.5 py-2.5 max-[379px]:px-2.5">
      <dt className="text-xs text-muted max-[379px]:text-[11px]">{label}</dt>
      <dd
        className={cx(
          "text-right font-mono text-sm whitespace-nowrap tabular-nums",
          strong ? "font-semibold text-synthetic-yellow" : "text-ink",
        )}
        data-testid={testId}
      >
        {value}
      </dd>
    </div>
  );
}

function QuotePanel({
  quote,
  error,
  left,
  onRetry,
}: {
  quote: FxQuote | null;
  error: unknown;
  left: number;
  onRetry: () => void;
}) {
  // No quote, or the last one ran out and the next could not be read.
  if (error !== null && (!quote || left === 0)) {
    return (
      <div
        role="alert"
        className="border border-danger bg-danger-soft px-3 py-3 text-sm text-danger"
        data-testid="fx-quote-error"
      >
        <p>{describeError(error)}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 text-xs font-semibold text-synthetic-yellow uppercase underline-offset-4 hover:underline"
        >
          {t("fx.try_again")}
        </button>
      </div>
    );
  }
  if (!quote) {
    return <div ref={placeholderRef} className="h-[92px] border border-border bg-surface-2 skeleton" aria-busy="true" />;
  }
  const share = Math.min(1, left / quote.valid_for_seconds);
  return (
    <section
      aria-label={t("fx.live_rate")}
      className="border border-border bg-bg"
      data-testid="fx-quote"
      data-quote={quote.quote_id}
    >
      <div className="flex items-baseline justify-between gap-3 px-3.5 pt-3">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">{t("fx.usd_mxn_mid")}</p>
        <p className="font-mono text-lg font-semibold text-ink tabular-nums" data-testid="fx-mid">
          {formatFxRate(quote.mid)}
        </p>
      </div>
      <dl className="mt-1 grid grid-cols-3 gap-px bg-border text-center">
        <div className="bg-bg px-2 py-2">
          <dt className="text-[10px] tracking-[0.14em] text-muted uppercase">{t("fx.you_buy_usd")}</dt>
          <dd className="font-mono text-sm whitespace-nowrap text-ink tabular-nums max-[379px]:text-xs" data-testid="fx-ask">
            {formatFxRate(quote.ask)}
          </dd>
        </div>
        <div className="bg-bg px-2 py-2">
          <dt className="text-[10px] tracking-[0.14em] text-muted uppercase">{t("fx.you_sell_usd")}</dt>
          <dd className="font-mono text-sm whitespace-nowrap text-ink tabular-nums max-[379px]:text-xs" data-testid="fx-bid">
            {formatFxRate(quote.bid)}
          </dd>
        </div>
        <div className="bg-bg px-2 py-2">
          <dt className="text-[10px] tracking-[0.14em] text-muted uppercase">{t("fx.spread")}</dt>
          <dd className="font-mono text-sm whitespace-nowrap text-ink tabular-nums max-[379px]:text-xs" data-testid="fx-spread">
            {t("fx.per_side", { spread: formatSpread(quote.spread_bps) })}
          </dd>
        </div>
      </dl>
      <div className="flex items-center justify-between gap-3 px-3.5 py-2 text-[11px] text-muted">
        <span data-testid="fx-countdown" aria-live="off">
          {left > 0 ? t("fx.quote_holds", { left }) : t("fx.new_quote")}
        </span>
        <span>{t(quote.source === "simulated" ? "fx.simulated_rate" : "fx.live_rate")}</span>
      </div>
      <div className="h-0.5 bg-border" aria-hidden>
        <div
          className="h-full origin-left bg-action transition-transform duration-500 ease-linear"
          style={{ transform: `scaleX(${share})` }}
        />
      </div>
    </section>
  );
}

function Receipt({
  receipt,
  doneRef,
  onDone,
}: {
  receipt: FxReceipt;
  doneRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  return (
    <div className="space-y-4 px-5 py-5" data-testid="fx-receipt" data-conversion={receipt.conversion_id}>
      <p className="flex items-center gap-2 text-sm font-semibold text-synthetic-yellow">
        <CheckCircle2 className="size-4" aria-hidden /> {t("fx.done_updated")}
      </p>
      <dl className="divide-y divide-border border border-border bg-surface-2">
        <Row label={t("fx.you_paid")} value={money(receipt.debit.amount, receipt.debit.currency)} testId="fx-receipt-debit" />
        <Row
          label={t("fx.you_received")}
          value={money(receipt.credit.amount, receipt.credit.currency)}
          strong
          testId="fx-receipt-credit"
        />
        <Row label={t("fx.rate")} value={t("fx.mxn_per_usd", { rate: formatFxRate(receipt.rate) })} testId="fx-receipt-rate" />
        <Row label={t("fx.mid_rate")} value={formatFxRate(receipt.mid)} />
        <Row
          label={t("fx.spread_cost")}
          value={money(receipt.spread_cost_mxn, "MXN", 4)}
          testId="fx-receipt-spread"
        />
        <Row label={t("fx.executed")} value={formatMexicoCity(receipt.executed_at, "exact")} />
        <Row label={t("fx.mxn_ledger")} value={`#${receipt.ledger.mxn.sequence} · ${receipt.ledger.mxn.hash.slice(0, 10)}…`} />
        <Row label={t("fx.usd_ledger")} value={`#${receipt.ledger.usd.sequence} · ${receipt.ledger.usd.hash.slice(0, 10)}…`} />
        <Row label={t("fx.mxn_available")} value={money(receipt.balances.mxn_available, "MXN")} testId="fx-receipt-mxn" />
        <Row label={t("fx.usd_available")} value={money(receipt.balances.usd_available, "USD")} testId="fx-receipt-usd" />
      </dl>
      <button ref={doneRef} type="button" onClick={onDone} className={PRIMARY} data-testid="fx-done">
        {t("fx.done")}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------------ */

const UNREADABLE_QUOTE = t("fx.unreadable_quote");
const UNREADABLE_RECEIPT = t("fx.unreadable_receipt");

/**
 * The drawer wired to the API for a dashboard page: the session's token, the
 * vault's balances, session expiry and a refresh after converting. Returns
 * `open` (optionally in a direction) and the drawer to render.
 */
export function useFxConverter(): { open: (direction?: FxDirection) => void; drawer: ReactNode } {
  const router = useRouter();
  const { token, refresh } = useDashboard();
  const balance = useVaultStore((s) => s.balance);
  const [state, setState] = useState<{ open: boolean; direction: FxDirection }>({
    open: false,
    direction: "MXN_TO_USD",
  });

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const loadQuote = useCallback(
    async (signal: AbortSignal): Promise<FxQuote> => {
      try {
        const q = parseFxQuote(await api.fxQuote(token, signal));
        if (!q) throw new Error(UNREADABLE_QUOTE);
        return q;
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
    },
    [token, endSession],
  );

  const convert = useCallback(
    async (request: FxConvertRequest): Promise<FxReceipt> => {
      let body: unknown;
      try {
        body = await api.fxConvert(token, request);
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw error;
      }
      // A 2xx means it converted: never claim a failure that may be false.
      const receipt = parseFxReceipt(body);
      if (!receipt || receipt.quote_id !== request.quote_id || receipt.direction !== request.direction) {
        throw new UnreadableAnswer(UNREADABLE_RECEIPT);
      }
      // The vault's socket brings the new balance; the ledger and the summary follow.
      void refresh();
      return receipt;
    },
    [token, endSession, refresh],
  );

  const open = useCallback((direction: FxDirection = "MXN_TO_USD") => setState({ open: true, direction }), []);

  const drawer = (
    <FxConverterDrawer
      // A fresh drawer each opening.
      key={state.open ? `open-${state.direction}` : "closed"}
      open={state.open && balance !== null}
      onClose={() => setState((s) => ({ ...s, open: false }))}
      balances={{ mxn: balance?.available_cash ?? "0", usd: balance?.usd_cash ?? "0" }}
      loadQuote={loadQuote}
      onConvert={convert}
      initialDirection={state.direction}
    />
  );
  return { open, drawer };
}
