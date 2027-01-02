"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type RefObject } from "react";
import { Check, CircleSlash, Clock, Delete, Loader2, Repeat, X } from "lucide-react";

import { SegmentedControl } from "@/components/ui/segmented-control";
import { cx } from "@/components/ui/primitives";
import { UnresolvedOperation, useUnresolved } from "@/components/ui/unresolved-operation";
import { describeError, messageForCode } from "@/lib/api/client";
import { newIdempotencyKey } from "@/lib/api/endpoints";
import { formatMoney, toUnits } from "@/lib/decimal";
import {
  LIVE_ORDER_TYPES,
  NUMPAD_KEYS,
  PLAN_FREQUENCIES,
  PRICE_DECIMALS,
  amountForApi,
  amountUnits,
  assessOrder,
  buildOrder,
  draftSignature,
  formatAmountInput,
  formatPrice,
  monthlyEquivalent,
  orderTypesFor,
  pressKey,
  priceEntry,
  sanitizeAmount,
  smallestUnit,
  type NumpadKey,
  type OrderAssessment,
  type OrderDraft,
} from "@/lib/market";
import { heldLabel, orderKind, triggerPhrase } from "@/lib/orders";
import {
  FREQUENCY_LABELS,
  FREQUENCY_PHRASES,
  formatPlanDate,
  formatPlanDay,
  skipReason,
} from "@/lib/savings-plans";
import { formatShares } from "@/lib/vault";
import type {
  MarketAsset,
  OrderReceipt,
  OrderRequest,
  OrderSide,
  OrderType,
  PendingOrder,
  PlacedOrder,
  PlanFrequency,
  SavingsPlan,
} from "@/types/market";
import type { DecimalString } from "@/types/vault";
import { closeWithMotion } from "@/lib/motion";

/*
 * Order Checkout Drawer: the order's type, its amount (and price, or
 * frequency), what it buys, and the confirmation, in the Sovereign Gold
 * identity: square, black and charcoal, one gold action.
 *
 * - The type comes first: Market, Limit, Stop and, to buy, Savings plan. A
 *   limit or stop adds its price, typed on the same numpad as the amount
 *   (the field it types into is underlined in gold). A savings plan asks how
 *   often instead, and shows what it adds up to in a month.
 * - `liveTypes` can be placed: every type by default (lib/market.ts). A
 *   limit or stop order holds what it would use (a buy, its amount from the
 *   cash; a sell, its units) until it fills or is cancelled, and the summary
 *   says so before it is placed. A savings plan holds nothing: each purchase
 *   is charged at its date, the first one right away, so the amount hint
 *   warns when today's cash would not cover it (it would be skipped, and the
 *   plan would carry on). A type left out of `liveTypes` can be set up and
 *   previewed, but its button stays disabled and a note says why.
 * - The receipt follows the answer: a fill (a market order, or a limit
 *   already reachable, which fills at once), an order waiting for its price
 *   (what it waits for and what it holds; it is listed in the Vault's Open
 *   orders), an order that could not be filled, or a savings plan created
 *   (its first purchase, made or skipped, and its next dates; it is listed
 *   in the Vault's Savings plans).
 * - A native <dialog> opened as a modal: focus stays inside, the page behind
 *   is inert, Escape closes, and closing returns focus to the button that
 *   opened it.
 * - On a phone it is a bottom sheet with a large numpad (the fields ask for
 *   no on-screen keyboard); on a desktop, a centered panel where the keyboard
 *   types into the focused field. Enter confirms. When the order is taller
 *   than the sheet, it scrolls under the gold button, which stays in view.
 * - Amounts are exact (lib/market): the estimate rounds the quantity down, so
 *   it never promises more than the money buys. The commission, $0.00, has
 *   its own row.
 * - One idempotency key per order: a retry after an error reuses it, so a
 *   network failure can never place the same order twice; changing anything
 *   about the order draws a new one.
 */

export interface OrderCheckoutDrawerProps {
  open: boolean;
  onClose: () => void;
  asset: Pick<MarketAsset, "ticker" | "name" | "price" | "quantity_decimals">;
  side: OrderSide;
  /** The vault's available cash, MXN: what a buy draws on. */
  cash: DecimalString;
  /** Units held ("0" for none): what a sale draws on, valued at the order's price. */
  held: DecimalString;
  /** The types that can be placed; the others can only be previewed. */
  liveTypes?: readonly OrderType[];
  /** Places a live order: resolves with the fill or the waiting order, or rejects with the error to show. */
  onConfirm: (order: OrderRequest) => Promise<PlacedOrder>;
}

export function OrderCheckoutDrawer(props: OrderCheckoutDrawerProps) {
  // Mounted only while open: every opening starts from a market order and an empty amount.
  return props.open ? <CheckoutDialog {...props} /> : null;
}

type Phase = "entry" | "submitting" | "done";
type Field = "amount" | "price";

const KEY_LABELS: Partial<Record<NumpadKey, string>> = { ".": "Decimal point", back: "Delete last digit" };

/** The amount's type: the input and the invisible copy that sizes it must match to the pixel. */
const AMOUNT_TYPE = "font-mono text-5xl font-semibold tracking-tight tabular-nums";

const TYPE_LABELS: Record<OrderType, string> = {
  market: "Market",
  limit: "Limit",
  stop: "Stop",
  savings_plan: "Savings plan",
};

/** In a sentence: "Savings plans are not live yet." */
const TYPE_PLURALS: Record<OrderType, string> = {
  market: "Market orders",
  limit: "Limit orders",
  stop: "Stop orders",
  savings_plan: "Savings plans",
};

/** When a plan's purchases after the first one run (9:00 a.m. in Mexico City). */
const THEN_LABELS: Record<PlanFrequency, string> = {
  weekly: "Every week · 9:00 AM",
  biweekly: "Every 2 weeks · 9:00 AM",
  monthly: "Every month · 9:00 AM",
};

const QUIET_ACTION =
  "font-semibold tracking-[0.16em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none";

function CheckoutDialog({
  onClose,
  asset,
  side,
  cash,
  held,
  liveTypes = LIVE_ORDER_TYPES,
  onConfirm,
}: Omit<OrderCheckoutDrawerProps, "open">) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const unsettled = useUnresolved<OrderRequest>("order", "/api/v1/market/order");
  const titleId = useId();
  const amountId = useId();
  const amountHintId = useId();
  const priceId = useId();
  const priceHintId = useId();
  const notLiveId = useId();
  const [type, setType] = useState<OrderType>("market");
  const [amount, setAmount] = useState("");
  const [price, setPrice] = useState("");
  const [frequency, setFrequency] = useState<PlanFrequency>("monthly");
  const [active, setActive] = useState<Field>("amount");
  const [phase, setPhase] = useState<Phase>("entry");
  const [error, setError] = useState<unknown>(null);
  const [receipt, setReceipt] = useState<PlacedOrder | null>(null);

  const buying = side === "buy";
  const verb = buying ? "Buy" : "Sell";
  const busy = phase === "submitting";
  const priced = type === "limit" || type === "stop";
  const plan = type === "savings_plan";
  const live = liveTypes.includes(type);
  const draft: OrderDraft = { type, side, amount, price, frequency };
  const order = assessOrder(draft, { current: asset.price, decimals: asset.quantity_decimals, cash, held });
  // With a price to type too, the numpad types into the field underlined in gold.
  const target: Field = priced ? active : "amount";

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

  useEffect(() => {
    if (phase === "done") doneRef.current?.focus();
  }, [phase]);

  /** Closing goes through the dialog, which hands focus back; its "close" event unmounts us. */
  /** Plays the exit, then closes (not while a request is in flight). */
  function requestClose() {
    if (!busy && dialogRef.current) closeWithMotion(dialogRef.current, () => dialogRef.current?.close());
  }

  function editAmount(next: string) {
    if (busy || next === amount) return;
    setAmount(next);
    setError(null);
  }

  function editPrice(next: string) {
    if (busy || next === price) return;
    setPrice(next);
    setError(null);
  }

  /** A limit or a stop needs its price next: the numpad moves to it (the focus stays on the type). */
  function chooseType(next: OrderType) {
    if (busy) return;
    setType(next);
    setActive(next === "limit" || next === "stop" ? "price" : "amount");
    setError(null);
  }

  function press(key: NumpadKey) {
    if (target === "price") editPrice(pressKey(price, key, PRICE_DECIMALS));
    else editAmount(pressKey(amount, key));
  }

  function onTypeAmount(event: ChangeEvent<HTMLInputElement>) {
    const next = sanitizeAmount(event.target.value);
    if (next !== null) editAmount(next);
  }

  function onTypePrice(event: ChangeEvent<HTMLInputElement>) {
    const next = sanitizeAmount(event.target.value, PRICE_DECIMALS);
    if (next !== null) editPrice(next);
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!live || !order.ready || busy) return;
    // The same order retried keeps its key; anything changed is a new order.
    const signature = draftSignature(draft);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() };
    const request = buildOrder(draft, asset.ticker, attempt.current.key);
    await send(request, `${verb} ${asset.ticker} · ${formatMoney(request.amount)} MXN`);
  }

  async function send(request: OrderRequest, summary: string) {
    setPhase("submitting");
    setError(null);
    try {
      const done = await onConfirm(request);
      unsettled.release();
      setReceipt(done);
      setPhase("done");
    } catch (cause) {
      unsettled.failed(cause, { request, summary });
      setError(cause);
      setPhase("entry");
    }
  }

  const quantity =
    order.quantity === null ? "—" : `${formatShares(order.quantity, asset.quantity_decimals)} ${asset.ticker}`;
  const amountProblem = amountHint(order, buying, priced, asset.ticker, asset.quantity_decimals);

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
      data-testid="order-checkout"
    >
      <header className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
            {verb} · {asset.ticker}
          </p>
          <h2 id={titleId} className="mt-1 truncate text-base font-semibold tracking-tight">
            {asset.name}
          </h2>
        </div>
        <button
          type="button"
          onClick={requestClose}
          disabled={busy}
          aria-label="Close"
          className="grid size-10 shrink-0 place-items-center border border-border text-muted transition-colors hover:border-border-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40"
        >
          <X className="size-4" aria-hidden />
        </button>
      </header>

      {phase !== "done" && unsettled.pending ? (
        <UnresolvedOperation
          summary={unsettled.pending.summary}
          busy={phase === "submitting"}
          message={error !== null ? describeError(error) : null}
          onRetry={() => unsettled.pending && void send(unsettled.pending.request, unsettled.pending.summary)}
          onStartOver={() => {
            attempt.current = null;
            unsettled.release();
            setAmount("");
            setError(null);
          }}
        />
      ) : phase === "done" && receipt ? (
        <Receipt
          placed={receipt}
          ticker={asset.ticker}
          buying={buying}
          decimals={asset.quantity_decimals}
          doneRef={doneRef}
          onDone={requestClose}
        />
      ) : (
        <form onSubmit={confirm} noValidate>
          <div className="border-b border-border px-5 py-3">
            <SegmentedControl
              legend="Order type"
              options={orderTypesFor(side).map((value) => ({ value, label: TYPE_LABELS[value] }))}
              value={type}
              onChange={chooseType}
              disabled={busy}
              testId="order-type"
            />
          </div>

          <div className={cx("px-5 text-center", priced || plan ? "pt-5 pb-4" : "pt-6 pb-5")}>
            <label htmlFor={amountId} className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
              {plan ? "Each purchase" : buying ? "Amount to invest" : "Amount to sell"}
            </label>
            <div
              className={cx(
                "mx-auto mt-3 flex w-fit max-w-full items-baseline justify-center gap-1.5 border-b-2 px-2 pb-1 transition-colors",
                priced && target === "amount" ? "border-synthetic-yellow" : "border-transparent",
              )}
            >
              <span aria-hidden className="text-3xl font-semibold text-synthetic-yellow">
                $
              </span>
              {/*
                The field is exactly as wide as its text, so "MXN" sits right after
                the number: an invisible copy of the text sizes the grid cell and the
                input fills it. With no width of its own (w-0 min-w-full), the input
                never widens the cell, even for a single "0".
              */}
              <span className="grid min-w-0">
                <span aria-hidden className={cx(AMOUNT_TYPE, "invisible col-start-1 row-start-1 pr-1 whitespace-pre")}>
                  {formatAmountInput(amount)}
                </span>
                <input
                  ref={amountRef}
                  id={amountId}
                  value={amount === "" ? "" : formatAmountInput(amount)}
                  onChange={onTypeAmount}
                  onFocus={() => setActive("amount")}
                  placeholder="0"
                  // The numpad below is the keyboard on touch screens; a physical keyboard still types here.
                  inputMode="none"
                  autoComplete="off"
                  spellCheck={false}
                  size={1}
                  aria-describedby={amountHintId}
                  aria-invalid={(order.amountProblem !== null && order.amountProblem !== "empty") || undefined}
                  readOnly={busy}
                  className={cx(
                    AMOUNT_TYPE,
                    "col-start-1 row-start-1 w-0 min-w-full bg-transparent p-0 text-ink caret-synthetic-yellow outline-none placeholder:text-muted",
                  )}
                  data-testid="order-amount"
                />
              </span>
              <span className="text-xs font-semibold tracking-[0.16em] text-muted">MXN</span>
            </div>
            <p id={amountHintId} className="mt-3 flex flex-wrap items-center justify-center gap-x-2 text-xs">
              {amountProblem !== null ? (
                <span className="font-medium text-danger">{amountProblem}</span>
              ) : plan && amountUnits(amount) > toUnits(cash) ? (
                <span className="text-ink-2" data-testid="order-plan-cash">
                  The first purchase is due now: with {formatMoney(cash)} available, it would be skipped.
                </span>
              ) : plan ? (
                <span className="text-muted">Taken from your vault&apos;s cash at each purchase.</span>
              ) : (
                <span className="text-muted">
                  {buying ? "Available" : priced && order.price !== null ? `Position at ${formatPrice(order.price)}` : "Position"}:{" "}
                  {formatMoney(order.available ?? "0")}
                </span>
              )}
              {order.max !== "" ? (
                <button
                  type="button"
                  onClick={() => {
                    editAmount(order.max);
                    setActive("amount");
                  }}
                  disabled={busy}
                  className={QUIET_ACTION}
                >
                  Max
                </button>
              ) : null}
            </p>
          </div>

          {priced ? (
            <div className="border-t border-border px-5 py-4" data-testid="order-price-field">
              <div className="flex items-baseline justify-between gap-3">
                <label htmlFor={priceId} className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
                  {type === "limit" ? "Limit price" : "Stop price"}
                </label>
                <span className="text-xs text-muted tabular-nums">Now {formatPrice(asset.price)}</span>
              </div>
              <div
                className={cx(
                  "mt-2 flex items-baseline gap-1.5 border-b-2 pb-1 transition-colors",
                  target === "price" ? "border-synthetic-yellow" : "border-border",
                )}
              >
                <span aria-hidden className="text-xl font-semibold text-synthetic-yellow">
                  $
                </span>
                <input
                  id={priceId}
                  value={price === "" ? "" : formatAmountInput(price)}
                  onChange={onTypePrice}
                  onFocus={() => setActive("price")}
                  placeholder={formatAmountInput(priceEntry(asset.price))}
                  inputMode="none"
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={priceHintId}
                  aria-invalid={order.priceProblem === "wrong_side" || undefined}
                  readOnly={busy}
                  className="min-w-0 flex-1 bg-transparent p-0 font-mono text-2xl font-semibold tracking-tight text-ink tabular-nums caret-synthetic-yellow outline-none placeholder:text-muted"
                  data-testid="order-price"
                />
                <span className="text-xs font-semibold tracking-[0.16em] text-muted">MXN</span>
              </div>
              <p id={priceHintId} className="mt-2 flex flex-wrap items-center gap-x-2 text-xs">
                {order.priceProblem === "wrong_side" ? (
                  <span className="font-medium text-danger">
                    {buying ? "To buy, a stop must be above the current price." : "To sell, a stop must be below the current price."}
                  </span>
                ) : (
                  <span className="text-muted">{priceHint(type, buying)}</span>
                )}
                {type === "limit" ? (
                  <button
                    type="button"
                    onClick={() => {
                      editPrice(priceEntry(asset.price));
                      setActive("price");
                    }}
                    disabled={busy}
                    className={QUIET_ACTION}
                  >
                    Use current
                  </button>
                ) : null}
              </p>
            </div>
          ) : null}

          {plan ? (
            <div className="border-t border-border px-5 py-4">
              <p aria-hidden className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
                How often
              </p>
              <SegmentedControl
                legend="How often"
                options={PLAN_FREQUENCIES.map((value) => ({ value, label: FREQUENCY_LABELS[value] }))}
                value={frequency}
                onChange={(next) => {
                  setFrequency(next);
                  setError(null);
                }}
                disabled={busy}
                className="mt-2"
                testId="order-frequency"
              />
            </div>
          ) : null}

          {/* Hairline grid: a 1 px gap over the border color draws the keys' edges. */}
          <div
            className="grid grid-cols-3 gap-px border-y border-border bg-border"
            role="group"
            aria-label={priced ? `Numpad, typing the ${target === "price" ? "price" : "amount"}` : "Numpad"}
          >
            {NUMPAD_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => press(key)}
                disabled={busy}
                aria-label={KEY_LABELS[key]}
                className={cx(
                  "grid h-12 place-items-center bg-surface font-mono text-2xl font-medium text-ink transition-colors",
                  "hover:bg-surface-2 active:bg-synthetic-yellow active:text-black",
                  "focus-visible:relative focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none focus-visible:ring-inset",
                  "disabled:opacity-40",
                )}
              >
                {key === "back" ? <Delete className="size-6" aria-hidden /> : key}
              </button>
            ))}
          </div>

          <dl className="space-y-2.5 px-5 py-5 text-sm" data-testid="order-summary">
            {plan ? (
              <>
                <SummaryRow label="Each purchase" value={formatMoney(amountForApi(amount))} />
                <SummaryRow label="Frequency" value={FREQUENCY_LABELS[frequency]} />
                <SummaryRow label="First purchase" value="Now" />
                <SummaryRow label="Then" value={THEN_LABELS[frequency]} />
                <SummaryRow label="Quantity (today's price)" value={quantity} />
                <SummaryRow label="Commission" value="$0.00" strong />
                <div className="border-t border-border pt-2.5">
                  <SummaryRow label="About a month" value={formatMoney(monthlyEquivalent(amount, frequency))} strong />
                </div>
              </>
            ) : (
              <>
                <SummaryRow
                  label={type === "limit" ? "Limit price" : type === "stop" ? "Stop price" : "Price (estimate)"}
                  value={order.price === null ? "—" : formatPrice(order.price)}
                />
                <SummaryRow label={type === "limit" ? "Quantity (at the limit)" : "Quantity (estimate)"} value={quantity} />
                {priced ? (
                  <SummaryRow
                    label="Held until it fills"
                    value={buying ? formatMoney(amountForApi(amount)) : quantity}
                    testId="order-held"
                  />
                ) : null}
                <SummaryRow label="Commission" value="$0.00" strong />
                <div className="border-t border-border pt-2.5">
                  <SummaryRow label="Total" value={formatMoney(amountForApi(amount))} strong />
                </div>
              </>
            )}
          </dl>

          {error ? (
            <p role="alert" className="mx-5 mb-4 border border-danger bg-danger-soft px-3 py-2.5 text-sm text-danger">
              {describeError(error)}
            </p>
          ) : null}

          <p className="mx-5 mb-4 text-center text-xs leading-relaxed text-muted" data-testid="order-footnote">
            {footnote(draft, order, asset)}
          </p>

          {/*
            The gold action stays in view while a long order scrolls beneath it,
            and so does the reason it is disabled for a type that is not live.
          */}
          <div className="sticky bottom-0 border-t border-border bg-surface px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            {!live ? (
              <p
                id={notLiveId}
                className="mb-2.5 flex items-start justify-center gap-2 text-center text-xs leading-relaxed text-ink-2"
                data-testid="order-not-live"
              >
                <Clock className="mt-0.5 size-3.5 shrink-0 text-synthetic-yellow" aria-hidden />
                <span>
                  {TYPE_PLURALS[type]} are not live yet: nothing is {plan ? "scheduled" : "placed"}.
                </span>
              </p>
            ) : null}
            <button
              type="submit"
              disabled={!live || !order.ready || busy}
              aria-describedby={live ? undefined : notLiveId}
              className={cx(
                "inline-flex h-14 w-full items-center justify-center gap-2 bg-synthetic-yellow text-base font-bold tracking-[0.18em] text-black uppercase transition-colors",
                "hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed",
                "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none",
                "disabled:cursor-not-allowed disabled:opacity-40",
              )}
              data-testid="order-confirm"
            >
              {busy ? <Loader2 className="size-5 animate-spin" aria-hidden /> : null}
              {busy ? (plan ? "Creating plan…" : "Placing order…") : confirmLabel(type, buying)}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/* ------------------------------------------------------------------------ */

function confirmLabel(type: OrderType, buying: boolean): string {
  switch (type) {
    case "market":
      return "Confirm Order";
    case "limit":
      return "Place Limit Order";
    case "stop":
      return buying ? "Place Stop Order" : "Place Stop-Loss";
    case "savings_plan":
      return "Create Savings Plan";
  }
}

/** Why the amount cannot be placed, in a sentence; null when it can (or is still empty). */
function amountHint(
  order: OrderAssessment,
  buying: boolean,
  priced: boolean,
  ticker: string,
  decimals: number,
): string | null {
  switch (order.amountProblem) {
    case "exceeds":
      if (buying) return "More than your available cash.";
      return priced ? "More than your position is worth at this price." : "More than your position is worth.";
    case "too_small":
      return `Less than the smallest unit (${smallestUnit(decimals)} ${ticker}) at this price.`;
    default:
      return null;
  }
}

function priceHint(type: OrderType, buying: boolean): string {
  if (type === "limit") return buying ? "Buys only at this price or lower." : "Sells only at this price or higher.";
  return buying ? "Triggers when the price rises to it." : "Triggers when the price falls to it.";
}

/** What a limit or stop order holds while it waits. */
function holdSentence(buying: boolean): string {
  return buying
    ? "Its amount is held from your cash until it fills or you cancel it."
    : "The units it sells are held until it fills or you cancel it.";
}

/** What the order will do, under the button. */
function footnote(
  draft: OrderDraft,
  order: OrderAssessment,
  asset: Pick<MarketAsset, "ticker" | "price">,
): string {
  const buying = draft.side === "buy";
  const at = order.price === null ? null : formatPrice(order.price);
  switch (draft.type) {
    case "market":
      return "Market order: it fills at the next available price, which may differ slightly from the estimate.";
    case "limit":
      if (order.marketable) {
        return `The price is already at your limit: it fills at once, at ${formatPrice(asset.price)} or better.`;
      }
      return `Limit order: it fills only at ${at ?? "your price"} or ${buying ? "lower" : "higher"}, and may never fill. ${holdSentence(buying)}`;
    case "stop":
      return buying
        ? `Stop order: when the price rises to ${at ?? "your stop"}, it becomes a market order and fills at the next available price. ${holdSentence(buying)}`
        : `Stop-loss: when the price falls to ${at ?? "your stop"}, it becomes a market order and fills at the next available price, which may be lower. ${holdSentence(buying)}`;
    case "savings_plan": {
      const each = order.amountProblem === "empty" ? "your amount" : formatMoney(amountForApi(draft.amount));
      return `Savings plan: buys ${each} of ${asset.ticker} now, then ${FREQUENCY_PHRASES[draft.frequency]} at 9:00 a.m. Mexico City time, at the price of the day, from your vault's cash, with no commission. A purchase your cash cannot cover is skipped; pause or cancel the plan anytime from your Vault.`;
    }
  }
}

function SummaryRow({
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
    <div className="flex items-baseline justify-between gap-4" data-testid={testId}>
      <dt className="text-muted">{label}</dt>
      <dd className={cx("text-right tabular-nums", strong ? "font-semibold text-ink" : "text-ink-2")}>{value}</dd>
    </div>
  );
}

function Receipt(props: {
  placed: PlacedOrder;
  ticker: string;
  buying: boolean;
  decimals: number;
  doneRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  const { placed } = props;
  return placed.order_type === "savings_plan" ? (
    <PlanReceipt {...props} plan={placed} />
  ) : (
    <OrderReceiptView {...props} placed={placed} />
  );
}

function OrderReceiptView({
  placed,
  ticker,
  buying,
  decimals,
  doneRef,
  onDone,
}: {
  placed: OrderReceipt | PendingOrder;
  ticker: string;
  buying: boolean;
  decimals: number;
  doneRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  // A market order fills at once, and so does a limit already reachable.
  const fill = placed.order_type === "market" ? placed : placed.execution;
  const waiting = placed.order_type !== "market" && placed.status === "pending" ? placed : null;
  const notFilled = placed.order_type !== "market" && fill === null && waiting === null ? placed : null;
  return (
    <div
      className="px-5 pt-8 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-center"
      data-testid="order-receipt"
      data-outcome={fill ? "filled" : waiting ? "pending" : "not-filled"}
    >
      <span
        aria-hidden
        className={cx(
          "mx-auto grid size-12 place-items-center",
          fill
            ? "bg-synthetic-yellow text-black"
            : waiting
              ? "border border-control text-synthetic-yellow"
              : "border border-border-strong text-muted",
        )}
      >
        {fill ? <Check className="size-6" strokeWidth={2.5} /> : waiting ? <Clock className="size-6" /> : <CircleSlash className="size-6" />}
      </span>
      {fill ? (
        <>
          <p role="status" className="mt-4 text-lg font-semibold tracking-tight">
            Order filled
          </p>
          <p className="mt-1 text-sm text-muted">
            {`${buying ? "Bought" : "Sold"} ${formatShares(fill.quantity, decimals)} ${ticker} at ${formatMoney(fill.price)}.`}
          </p>
          <dl className="mt-6 space-y-2.5 border-y border-border py-4 text-left text-sm">
            <SummaryRow label="Amount" value={formatMoney(fill.amount)} />
            <SummaryRow label="Commission" value={formatMoney(fill.commission)} strong />
            <SummaryRow label="Order" value={placed.order_id} />
          </dl>
        </>
      ) : null}
      {waiting ? (
        <>
          <p role="status" className="mt-4 text-lg font-semibold tracking-tight">
            {orderKind(waiting)} placed
          </p>
          <p className="mt-1 text-sm text-muted">{`${buying ? "Buys" : "Sells"} ${ticker} ${triggerPhrase(waiting)}.`}</p>
          <dl className="mt-6 space-y-2.5 border-y border-border py-4 text-left text-sm">
            <SummaryRow label="Amount" value={formatMoney(waiting.amount)} />
            <SummaryRow label="Held until it fills" value={heldLabel(waiting)} strong testId="receipt-held" />
            <SummaryRow label="Order" value={waiting.order_id} />
          </dl>
          <p className="mt-4 text-xs leading-relaxed text-muted">
            It stays open until it fills or you cancel it, in Open orders on your Vault.
          </p>
        </>
      ) : null}
      {notFilled ? (
        <>
          <p role="status" className="mt-4 text-lg font-semibold tracking-tight">
            Order not filled
          </p>
          <p className="mt-1 text-sm text-muted">
            {(notFilled.reject_reason ? messageForCode(notFilled.reject_reason) : undefined) ?? "It could not be filled."}
          </p>
          <dl className="mt-6 space-y-2.5 border-y border-border py-4 text-left text-sm">
            <SummaryRow label="Amount" value={formatMoney(notFilled.amount)} />
            <SummaryRow label="Order" value={notFilled.order_id} />
          </dl>
          <p className="mt-4 text-xs leading-relaxed text-muted">Nothing was charged, and nothing stays held.</p>
        </>
      ) : null}
      <DoneButton doneRef={doneRef} onDone={onDone} />
    </div>
  );
}

/**
 * A savings plan created: what it buys and how often, its first purchase
 * (made, skipped and why, or about to run) and its next dates, in Mexico City
 * time like the plan's calendar.
 */
function PlanReceipt({
  plan,
  decimals,
  doneRef,
  onDone,
}: {
  plan: SavingsPlan;
  decimals: number;
  doneRef: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  const [now] = useState(() => Date.now());
  const fill = plan.last_purchase;
  // A repeated request answers the plan as it stands, maybe after more purchases.
  const label = plan.purchases + plan.skipped > 1 ? "Last purchase" : "First purchase";
  const first =
    plan.last_result === "skipped"
      ? `Skipped: ${skipReason(plan.failure_reason)}`
      : plan.last_result === "executed" && fill !== null
        ? `${formatShares(fill.quantity, decimals)} ${plan.ticker} at ${formatMoney(fill.price)}`
        : "In a moment";
  const next = plan.next_execution_at;
  const then = plan.upcoming.slice(1).map(formatPlanDay);
  return (
    <div
      className="px-5 pt-8 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-center"
      data-testid="order-receipt"
      data-outcome="plan"
    >
      <span aria-hidden className="mx-auto grid size-12 place-items-center bg-synthetic-yellow text-black">
        <Repeat className="size-6" strokeWidth={2.5} />
      </span>
      <p role="status" className="mt-4 text-lg font-semibold tracking-tight">
        Savings plan created
      </p>
      <p className="mt-1 text-sm text-muted">{`Buys ${formatMoney(plan.amount)} of ${plan.ticker} ${FREQUENCY_PHRASES[plan.frequency]}.`}</p>
      <dl className="mt-6 space-y-2.5 border-y border-border py-4 text-left text-sm">
        <SummaryRow label="Each purchase" value={formatMoney(plan.amount)} />
        <SummaryRow label="Frequency" value={FREQUENCY_LABELS[plan.frequency]} />
        <SummaryRow label={label} value={first} testId="receipt-first-purchase" />
        {fill !== null && plan.last_result === "executed" ? (
          <SummaryRow label="Charged" value={formatMoney(fill.amount)} />
        ) : null}
        <SummaryRow
          label="Next purchase"
          value={next === null ? "—" : formatPlanDate(next, now)}
          strong
          testId="receipt-next-purchase"
        />
        {then.length > 0 ? <SummaryRow label="Then" value={then.join(" · ")} /> : null}
        <SummaryRow label="Plan" value={plan.plan_id} />
      </dl>
      <p className="mt-4 text-xs leading-relaxed text-muted">
        Purchases run at 9:00 a.m. Mexico City time, from your vault&apos;s cash at the price of the day. Pause or
        cancel the plan anytime in Savings plans on your Vault.
      </p>
      <DoneButton doneRef={doneRef} onDone={onDone} />
    </div>
  );
}

function DoneButton({ doneRef, onDone }: { doneRef: RefObject<HTMLButtonElement | null>; onDone: () => void }) {
  return (
    <button
      ref={doneRef}
      type="button"
      onClick={onDone}
      className="mt-6 h-14 w-full bg-synthetic-yellow text-base font-bold tracking-[0.18em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none"
    >
      Done
    </button>
  );
}
