import { ArrowDownRight, ArrowLeftRight, ArrowUpRight, Minus, type LucideIcon } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { formatMoney, isZero } from "@/lib/decimal";
import { formatGoldPrice, formatGrams, type GoldPriceState } from "@/lib/gold";
import { formatMexicoCity } from "@/lib/time";
import { moneyParts, shortHash, signedMoney, signedPercent, unrealizedPnl, type Trend } from "@/lib/vault";
import type { DecimalString, ReserveProof, ReserveProofStatus, VaultBalance } from "@/types/vault";
import { t } from "@/lib/i18n";

/*
 * Sovereign Balance: the hero of the client's dashboard.
 *
 * Ink on paper: the total leads, and color appears only for profit and loss
 * and, on the gold's own figure, for physical gold.
 *
 * - The unrealized profit or loss is signed, in pesos and in percent, and says
 *   what it is measured against: the cost in the tax lots, since the
 *   purchase, valued at the mid price.
 * - "Fixed term / Mutuum" and "Allocated gold" are two figures, here and in the
 *   allocation (portfolio-analytics.tsx): gold is never counted as invested.
 *
 * Presentational and hook-free, so it renders as a Server Component or
 * inside a client tree alike. Feed it from `useVaultStore` (balance,
 * reserveProof). Amounts are decimal strings, formatted exactly.
 *
 * The dollars (migration 0030) sit beside the pesos and the investments, with
 * their value in pesos at the mid rate; `onConvert` adds the "Convert MXN /
 * USD" action (the page owns the drawer). The allocated gold (migration
 * 0036) closes the row, in grams with its value in pesos at the mid price.
 */

export interface SovereignBalanceProps {
  balance: VaultBalance;
  reserveProof: ReserveProof;
  /** What may be said about the gold price; its value in pesos depends on it. */
  goldPrice: GoldPriceState;
  /** When these figures were read (epoch ms). */
  updatedAt?: number | null;
  className?: string;
  /** Opens the currency converter; absent, no action is shown. */
  onConvert?: () => void;
  /** Shown disabled (identity not verified yet). */
  convertLocked?: boolean;
}

/** The card both the balance and its skeleton sit in. */
const CARD = "border border-rule bg-surface p-5 sm:p-7";

/** The gold's value in pesos, as far as the price allows saying it. */
function goldHint(balance: VaultBalance, price: GoldPriceState): string {
  if (isZero(balance.gold_mg)) return t("dashboard.balance.no_gold");
  if (price === "live") return `≈ ${formatMoney(balance.gold_mxn)} MXN`;
  if (price === "last-known") return t("dashboard.balance.last_price", { amount: formatMoney(balance.gold_mxn) });
  return price === "loading" ? t("dashboard.balance.reading") : t("dashboard.balance.no_price");
}

export function SovereignBalance({
  balance,
  reserveProof,
  goldPrice,
  updatedAt = null,
  className,
  onConvert,
  convertLocked = false,
}: SovereignBalanceProps) {
  const total = moneyParts(balance.total_mxn);
  const pnl = unrealizedPnl(balance, goldPrice === "live" || goldPrice === "last-known");
  const change = signedMoney(pnl?.amount ?? "0");
  const trend = TREND[change.trend];

  return (
    <section aria-label={t("dashboard.balance.aria")} className={cx(CARD, className)}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-2 text-[11px] font-semibold tracking-[0.24em] text-ink uppercase">
          {t("dashboard.balance.name")}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          {updatedAt !== null ? (
            <span className="text-xs text-muted tabular-nums" data-testid="vault-updated-at">
              {t("dashboard.balance.updated", { time: formatMexicoCity(updatedAt, "time") })}
            </span>
          ) : null}
          <ReserveBadge status={reserveProof.status} />
        </div>
      </header>

      <p className="mt-7 text-sm text-muted">{t("dashboard.balance.total")}</p>
      {/* Screen readers get one clean figure; the styled one below is visual only. */}
      <p className="sr-only">{formatMoney(balance.total_mxn)} MXN</p>
      <p aria-hidden className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1" data-testid="vault-total">
        {/* Fluid size: large on desktop, never wider than a 360 px phone for 8-figure balances. */}
        <span className="text-[clamp(2.5rem,10vw,5rem)] leading-none font-light tracking-tighter text-ink tabular-nums">
          {total.negative ? "−" : null}
          <span className="mr-[0.06em] text-[0.5em] font-normal text-muted">$</span>
          {total.integer}
          <span className="text-[0.5em] text-muted">.{total.fraction}</span>
        </span>
        <span className="text-sm font-medium tracking-[0.12em] text-muted">MXN</span>
      </p>

      {/* The sign and the arrow carry the direction too, so color is never the only cue. */}
      {pnl ? (
        <div className="mt-4 text-sm tabular-nums" data-testid="vault-pnl" data-trend={change.trend}>
          <p className={cx("flex flex-wrap items-center gap-x-1.5 font-medium", trend.className)}>
            <trend.Icon className="size-4" aria-hidden />
            <span data-testid="vault-pnl-amount">{change.text} MXN</span>
            <span>({signedPercent(pnl.onCost).text})</span>
            <span className="font-normal text-muted">{t("dashboard.balance.pnl")}</span>
          </p>
          <p className="mt-1 max-w-prose text-xs leading-relaxed text-muted" data-testid="vault-pnl-basis">
            {t(pnl.goldOnly ? "dashboard.balance.pnl_on_gold" : "dashboard.balance.pnl_on_all", { cost: formatMoney(pnl.cost) })}
            {balance.gold_price_per_gram !== null && !isZero(balance.gold_mg)
              ? ` ${t("dashboard.balance.pnl_mid", { price: formatGoldPrice(balance.gold_price_per_gram) })}`
              : null}
            {pnl.onTotal !== null ? ` ${t("dashboard.balance.pnl_of_total", { percent: signedPercent(pnl.onTotal).text })}` : null}
          </p>
        </div>
      ) : null}

      {!isZero(balance.gold_mg) && (goldPrice === "last-known" || goldPrice === "none") ? (
        <p className="mt-2 text-xs text-muted" data-testid="vault-gold-price-note">
          {t("dashboard.balance.stale_gold")}
        </p>
      ) : null}

      {/* Hairline grid: a 1 px gap over the border color draws the dividers. */}
      <dl
        className={cx(
          "mt-7 grid grid-cols-2 gap-px overflow-hidden border border-rule bg-rule",
          MODULOS_PROTOTIPO ? "sm:grid-cols-4" : "sm:grid-cols-3",
        )}
      >
        <BalanceStat label={t("dashboard.balance.cash")} value={balance.available_cash} />
        {/* With the markets on, what is invested is more than the fixed term. */}
        <BalanceStat
          label={t(MODULOS_PROTOTIPO ? "dashboard.balance.invested" : "dashboard.balance.fixed_term")}
          value={balance.invested_assets}
          testId="vault-fixed-term"
        />
        {MODULOS_PROTOTIPO ? (
          <BalanceStat
            label="USD"
            value={balance.usd_cash}
            suffix="USD"
            hint={isZero(balance.usd_cash) ? t("dashboard.balance.no_usd") : `≈ ${formatMoney(balance.usd_cash_mxn)} MXN`}
            testId="vault-usd"
          />
        ) : null}
        <BalanceStat
          label={t("dashboard.gold.title")}
          value={balance.gold_mg}
          gold={!isZero(balance.gold_mg)}
          display={formatGrams(balance.gold_mg)}
          hint={goldHint(balance, goldPrice)}
          testId="vault-gold"
          // Without the dollars, three cells: on two columns the gold takes the second row whole.
          className={MODULOS_PROTOTIPO ? undefined : "col-span-2 sm:col-span-1"}
        />
      </dl>
      {onConvert ? (
        <button
          type="button"
          onClick={onConvert}
          disabled={convertLocked}
          className="mt-3 inline-flex h-10 w-full items-center justify-center gap-2 border border-control px-4 text-xs font-semibold tracking-[0.14em] text-ink uppercase transition-colors hover:bg-action hover:text-action-ink focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none disabled:cursor-not-allowed disabled:border-rule disabled:text-muted disabled:hover:bg-transparent sm:w-auto"
          data-testid="vault-fx-convert"
        >
          <ArrowLeftRight className="size-3.5" aria-hidden /> {t("dashboard.balance.convert")}
        </button>
      ) : null}
      {/* Still the client's and in custody: counted in the total, not in Cash. The link jumps to the orders. */}
      {!isZero(balance.held_cash) ? (
        <p className="mt-3 text-xs text-muted tabular-nums" data-testid="vault-held-cash">
          {t("dashboard.balance.held_for", { amount: formatMoney(balance.held_cash) })}{" "}
          <a
            href="#open-orders"
            className="font-medium text-ink underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
          >
            {t("dashboard.balance.open_orders")}
          </a>
        </p>
      ) : null}

      <p className="mt-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span className="font-medium tracking-[0.14em] uppercase">{t("dashboard.balance.zk")}</span>
        <code className="font-mono text-ink-2" title={reserveProof.zk_root_hash}>
          {shortHash(reserveProof.zk_root_hash)}
        </code>
      </p>
    </section>
  );
}

/* ------------------------------------------------------------------------ */

const TREND: Record<Trend, { Icon: LucideIcon; className: string }> = {
  up: { Icon: ArrowUpRight, className: "text-gain" },
  down: { Icon: ArrowDownRight, className: "text-loss" },
  flat: { Icon: Minus, className: "text-muted" },
};

/**
 * The badge follows `reserveProof.status`: "100% Reserve Verified" appears
 * only for a proof that verified. A pending epoch is neutral, a failed proof
 * red. The dot never moves: when it was read is written beside it.
 */
const RESERVE_BADGE: Record<ReserveProofStatus, { label: string; pill: string; dot: string }> = {
  verified: {
    label: t("dashboard.balance.reserve_ok"),
    pill: "border-verified bg-verified-soft text-verified",
    dot: "bg-verified",
  },
  pending: {
    label: t("dashboard.balance.reserve_checking"),
    pill: "border-control bg-surface-2 text-ink-2",
    dot: "bg-ink-2",
  },
  failed: {
    label: t("dashboard.balance.reserve_bad"),
    pill: "border-danger bg-danger-soft text-danger",
    dot: "bg-danger",
  },
};

function ReserveBadge({ status }: { status: ReserveProofStatus }) {
  const badge = RESERVE_BADGE[status];
  return (
    <span
      className={cx("inline-flex items-center gap-2 rounded-sm border px-3 py-1 text-xs font-semibold tracking-wide uppercase", badge.pill)}
      data-testid="reserve-badge"
      data-status={status}
    >
      <span className={cx("inline-flex size-2 rounded-full", badge.dot)} aria-hidden />
      {badge.label}
    </span>
  );
}

function BalanceStat({
  label,
  value,
  display,
  suffix,
  hint,
  testId,
  gold = false,
  className,
}: {
  label: string;
  value: DecimalString;
  /** The figure as shown, when it is not money ("0.423414 g"). */
  display?: string;
  suffix?: string;
  hint?: string;
  testId?: string;
  /** A figure of physical gold. */
  gold?: boolean;
  className?: string;
}) {
  return (
    <div className={cx("bg-surface-2 px-4 py-3.5", className)} data-testid={testId}>
      <dt className="text-[11px] font-medium tracking-[0.18em] text-muted uppercase">{label}</dt>
      <dd className={cx("mt-1.5 text-lg font-medium tracking-tight tabular-nums", gold ? "text-gold-data" : "text-ink")}>
        {display ?? formatMoney(value)}
        {suffix ? <span className="ml-1 text-xs font-normal text-muted">{suffix}</span> : null}
      </dd>
      {hint ? <dd className="mt-0.5 text-[11px] text-muted tabular-nums">{hint}</dd> : null}
    </div>
  );
}

/** Placeholder with the same footprint, for the store's `loading` state. */
export function SovereignBalanceSkeleton({ className }: { className?: string }) {
  return (
    <div className={cx(CARD, className)} role="status" aria-busy="true">
      <span className="sr-only">{t("dashboard.balance.loading")}</span>
      <div aria-hidden className="skeleton">
        <div className="flex items-center justify-between gap-3">
          <div className="h-3 w-28 rounded-sm bg-surface-2" />
          <div className="h-6 w-40 rounded-sm bg-surface-2" />
        </div>
        <div className="mt-7 h-3 w-24 rounded-sm bg-surface-2" />
        <div className="mt-3 h-14 w-4/5 max-w-md rounded-2xl bg-surface-2" />
        <div className="mt-5 h-4 w-44 rounded-sm bg-surface-2" />
        <div className="mt-7 h-[74px] rounded-xl bg-surface-2" />
      </div>
    </div>
  );
}
