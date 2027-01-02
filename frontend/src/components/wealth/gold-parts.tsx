"use client";

import { placeholderRef } from "@/lib/motion";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { formatSpread } from "@/lib/fx";
import { formatGoldPrice, quoteSecondsLeft } from "@/lib/gold";
import type { GoldQuote } from "@/types/gold";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";
import { closeWithMotion } from "@/lib/motion";

/*
 * What the gold drawers share (components/wealth/gold-trade-drawer.tsx and
 * gold-pay-drawer.tsx), in the Sovereign Gold identity: a native <dialog>
 * as a modal (a bottom sheet on a phone, a centered panel on a desktop), the
 * live quote with its countdown, and the summary rows.
 */

export const PRIMARY =
  "inline-flex h-12 w-full items-center justify-center gap-2 border border-synthetic-yellow bg-synthetic-yellow px-4 text-sm font-semibold text-black transition-colors hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:bg-surface-2 disabled:text-muted";

export const SECONDARY =
  "inline-flex h-12 w-full items-center justify-center gap-2 border border-border-strong px-4 text-sm font-semibold text-ink transition-colors hover:border-synthetic-yellow hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50";

export const FIELD_LABEL = "text-[11px] font-semibold tracking-[0.2em] text-muted uppercase";

/** Ask for the next quote this many seconds before the current one runs out. */
const REFRESH_AHEAD_S = 3;

export interface QuoteRounds {
  quote: GoldQuote | null;
  error: unknown;
  /** Whole seconds the quote has left. */
  left: number;
  /** Reads a new quote now (after a refusal, or on "Try again"). */
  next: () => void;
}

/**
 * The quote, read again each round: on opening, just before it runs out and
 * after a refusal. A quote holds for seconds; the same unused one comes back
 * while it has time left. Paused (a receipt on screen), nothing is read.
 */
export function useQuoteRounds(
  loadQuote: (signal: AbortSignal) => Promise<GoldQuote>,
  { paused, busy }: { paused: boolean; busy: boolean },
): QuoteRounds {
  const [quote, setQuote] = useState<GoldQuote | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    loadQuote(controller.signal).then(
      (q) => {
        setQuote(q);
        setError(null);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause);
      },
    );
    return () => controller.abort();
  }, [loadQuote, round, paused]);

  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [paused]);

  const left = quote ? quoteSecondsLeft(quote.expires_at, now) : 0;
  // Only the crossing matters: once the next quote lands, `left` jumps back up.
  const runningOut = quote !== null && left <= REFRESH_AHEAD_S;
  useEffect(() => {
    if (runningOut && !busy && !paused) setRound((n) => n + 1);
  }, [runningOut, busy, paused]);

  return { quote, error, left, next: () => setRound((n) => n + 1) };
}

/**
 * The dialog: a modal from the first frame (the page behind does not
 * scroll), Escape and the backdrop close it except while `busy`, and
 * closing returns focus to what opened it. `children` gets `close`.
 */
export function GoldDialog({
  eyebrow,
  title,
  busy,
  onClose,
  initialFocus,
  testId,
  step,
  children,
}: {
  eyebrow: string;
  title: string;
  busy: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  testId: string;
  step: string;
  children: (close: () => void) => ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    initialFocus?.current?.focus();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = overflow;
      if (dialog.open) dialog.close();
    };
    // Once, on opening: the focus target is read then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Plays the exit, then closes (not while a request is in flight). */
  function close() {
    if (!busy && dialogRef.current) closeWithMotion(dialogRef.current, () => dialogRef.current?.close());
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialogRef.current) close();
      }}
      className={cx(
        "inset-0 mx-0 mt-auto mb-0 h-fit max-h-[92dvh] w-full max-w-full overflow-y-auto p-0",
        "border-t border-border bg-surface text-ink sm:m-auto sm:max-w-md sm:border",
        "backdrop:bg-black/75",
      )}
      data-motion="sheet"
      data-testid={testId}
      data-step={step}
    >
      <header className="border-b border-border px-5 pt-4 pb-3.5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{eyebrow}</p>
            <h2 id={titleId} className="mt-1 truncate text-base font-semibold tracking-tight">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={close}
            disabled={busy}
            aria-label={t("gold.close")}
            className="grid size-10 shrink-0 place-items-center border border-border text-muted transition-colors hover:border-border-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </header>
      {children(close)}
    </dialog>
  );
}

/**
 * No quote to act on: none could be read, the last one ran out, or the server
 * says gold is not on offer. Its figures are then neither shown nor traded.
 */
export function quoteUnusable({ quote, error, left }: QuoteRounds): boolean {
  if (error === null) return false;
  return !quote || left === 0 || (error instanceof ApiError && error.code === "ORO_NO_DISPONIBLE");
}

/** The live quote: mid, what the client pays (ask) and receives (bid) per gram, the spread and the countdown. */
export function GoldQuotePanel({
  quote,
  error,
  left,
  onRetry,
  emphasis = "both",
}: QuoteRounds & { onRetry: () => void; emphasis?: "ask" | "bid" | "both" }) {
  if (quoteUnusable({ quote, error, left, next: onRetry })) {
    return (
      <div
        role="alert"
        className="border border-danger bg-danger-soft px-3 py-3 text-sm text-danger"
        data-testid="gold-quote-error"
      >
        <p>{describeError(error)}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 text-xs font-semibold text-synthetic-yellow uppercase underline-offset-4 hover:underline"
        >
          {t("gold.try_again")}
        </button>
      </div>
    );
  }
  if (!quote) {
    return <div ref={placeholderRef} className="h-[104px] bg-surface-2 skeleton" aria-busy="true" />;
  }
  const share = Math.min(1, left / quote.valid_for_seconds);
  return (
    <section aria-label={t("gold.live_gold_price")} className="border border-border bg-bg" data-testid="gold-quote">
      <div className="flex items-baseline justify-between gap-3 px-3.5 pt-3">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
          {t("gold.xau_mxn_per_gram_999_9")}
        </p>
        <p className="font-mono text-xs text-muted tabular-nums" data-testid="gold-quote-left" aria-live="off">
          {tx("gold.s", { left })}
        </p>
      </div>
      <dl className="grid grid-cols-3 gap-px px-3.5 pt-2 pb-3 text-center">
        <QuoteFigure label={t("gold.you_buy_at")} value={quote.ask} strong={emphasis !== "bid"} testId="gold-ask" />
        <QuoteFigure label={t("gold.mid")} value={quote.mid} testId="gold-mid" />
        <QuoteFigure label={t("gold.you_sell_at")} value={quote.bid} strong={emphasis !== "ask"} testId="gold-bid" />
      </dl>
      <p className="border-t border-border px-3.5 py-2 text-[11px] text-muted">
        {tx("gold.spread_per_side", { spread_bps: formatSpread(quote.spread_bps), choice: quote.source === "simulated" ? t("gold.simulated_price_feed_demo") : t("gold.price_oracle") })}
      </p>
      <div className="h-0.5 bg-border" aria-hidden>
        <div
          className="h-full origin-left bg-action transition-transform duration-500 ease-linear motion-reduce:transition-none"
          style={{ transform: `scaleX(${share})` }}
        />
      </div>
    </section>
  );
}

function QuoteFigure({
  label,
  value,
  strong = false,
  testId,
}: {
  label: string;
  value: string;
  strong?: boolean;
  testId: string;
}) {
  return (
    <div>
      <dt className="text-[10px] tracking-[0.14em] text-muted uppercase">{label}</dt>
      <dd
        className={cx(
          "mt-1 font-mono text-sm tabular-nums",
          strong ? "font-semibold text-synthetic-yellow" : "text-ink",
        )}
        data-testid={testId}
      >
        {formatGoldPrice(value)}
      </dd>
    </div>
  );
}

/** One label and its figure, in a summary list. */
export function Row({
  label,
  value,
  strong = false,
  tone,
  testId,
}: {
  label: string;
  value: ReactNode;
  strong?: boolean;
  tone?: "gain" | "loss";
  testId?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-3.5 py-2.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd
        className={cx(
          "text-right font-mono text-sm tabular-nums",
          strong ? "font-semibold text-synthetic-yellow" : "text-ink",
          tone === "gain" && "text-gain",
          tone === "loss" && "text-loss",
        )}
        data-testid={testId}
      >
        {value}
      </dd>
    </div>
  );
}

/** A notice that a fresh quote replaced a refused one, or an error, above the action. */
export function FormMessage({ notice, error }: { notice: string | null; error: unknown }) {
  if (error) {
    return (
      <p
        role="alert"
        className="border border-danger bg-danger-soft px-3 py-2.5 text-sm text-danger"
        data-testid="gold-error"
      >
        {describeError(error)}
      </p>
    );
  }
  if (notice) {
    return (
      <p
        role="status"
        className="border border-warning bg-warning-soft px-3 py-2.5 text-sm text-warning"
        data-testid="gold-notice"
      >
        {notice}
      </p>
    );
  }
  return null;
}
