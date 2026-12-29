import { ArrowDownRight, ArrowLeftRight, ArrowUpRight, Minus, type LucideIcon } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { formatMoney, isZero } from "@/lib/decimal";
import { formatGrams, type GoldPriceState } from "@/lib/gold";
import { moneyParts, shortHash, signedPercent, type Trend } from "@/lib/vault";
import type { DecimalString, ReserveProof, ReserveProofStatus, VaultBalance } from "@/types/vault";
import { t } from "@/lib/i18n";

/*
 * Sovereign Balance: the hero of the Bóveda Soberana dashboard, in the
 * "Sovereign Gold" identity (globals.css).
 *
 * A charcoal card on the black ground with a gold hairline on top. The brand
 * yellow marks what is ours: the eyebrow, the peso sign and the reserve seal.
 * The figures are white; green and red appear only for profit and loss.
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
  className?: string;
  /** Opens the currency converter; absent, no action is shown. */
  onConvert?: () => void;
  /** Shown disabled (identity not verified yet). */
  convertLocked?: boolean;
}

/** The card both the balance and its skeleton sit in. */
const CARD =
  "relative overflow-hidden rounded-2xl border border-border bg-surface p-5 sm:p-7 " +
  // A gold hairline along the top edge: the vault's seal.
  "before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-px " +
  "before:bg-gradient-to-r before:from-transparent before:via-synthetic-yellow/70 before:to-transparent";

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
  className,
  onConvert,
  convertLocked = false,
}: SovereignBalanceProps) {
  const total = moneyParts(balance.total_mxn);
  const pnl = signedPercent(balance.unrealized_pnl_percentage);
  const trend = TREND[pnl.trend];

  return (
    <section aria-label={t("dashboard.balance.aria")} className={cx(CARD, className)}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-2 text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          {/* A gold bar, square-cut: the mark of the eyebrow. */}
          <span aria-hidden className="size-1.5 bg-synthetic-yellow" />
          {t("dashboard.balance.name")}
        </p>
        <ReserveBadge status={reserveProof.status} />
      </header>

      <p className="mt-7 text-sm text-muted">{t("dashboard.balance.total")}</p>
      {/* Screen readers get one clean figure; the styled one below is visual only. */}
      <p className="sr-only">{formatMoney(balance.total_mxn)} MXN</p>
      <p aria-hidden className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1" data-testid="vault-total">
        {/* Fluid size: large on desktop, never wider than a 360 px phone for 8-figure balances. */}
        <span className="text-[clamp(2.5rem,10vw,5rem)] leading-none font-light tracking-tighter text-ink tabular-nums">
          {total.negative ? "−" : null}
          <span className="mr-[0.06em] text-[0.5em] font-normal text-synthetic-yellow">$</span>
          {total.integer}
          <span className="text-[0.5em] text-muted">.{total.fraction}</span>
        </span>
        <span className="text-sm font-medium tracking-[0.12em] text-muted">MXN</span>
      </p>

      {/* The sign and the arrow carry the direction too, so color is never the only cue. */}
      <p
        className={cx("mt-4 inline-flex items-center gap-1.5 text-sm font-medium tabular-nums", trend.className)}
        data-testid="vault-pnl"
        data-trend={pnl.trend}
      >
        <trend.Icon className="size-4" aria-hidden />
        <span>{pnl.text}</span>
        <span className="font-normal text-muted">{t("dashboard.balance.pnl")}</span>
      </p>

      {!isZero(balance.gold_mg) && (goldPrice === "last-known" || goldPrice === "none") ? (
        <p className="mt-2 text-xs text-muted" data-testid="vault-gold-price-note">
          {t("dashboard.balance.stale_gold")}
        </p>
      ) : null}

      {/* Hairline grid: a 1 px gap over the border color draws the dividers. */}
      <dl
        className={cx(
          "mt-7 grid grid-cols-2 gap-px overflow-hidden rounded-xl bg-border ring-1 ring-border",
          MODULOS_PROTOTIPO ? "sm:grid-cols-4" : "sm:grid-cols-3",
        )}
      >
        <BalanceStat label={t("dashboard.balance.cash")} value={balance.available_cash} />
        <BalanceStat label={t("dashboard.balance.invested")} value={balance.invested_assets} />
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
          label={t("dashboard.balance.gold")}
          value={balance.gold_mg}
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
          className="mt-3 inline-flex h-10 w-full items-center justify-center gap-2 border border-synthetic-yellow/60 px-4 text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase transition-colors hover:bg-synthetic-yellow hover:text-black focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:text-muted disabled:hover:bg-transparent sm:w-auto"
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
            className="font-medium text-synthetic-yellow underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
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
 * The badge follows `reserveProof.status`: t("dashboard.balance.reserve_ok") appears
 * only for a proof that verified, as a gold seal. A pending epoch is neutral
 * and pulses; a failed proof is red and never pulses.
 */
const RESERVE_BADGE: Record<ReserveProofStatus, { label: string; pill: string; dot: string; pulse: boolean }> = {
  verified: {
    label: t("dashboard.balance.reserve_ok"),
    pill: "border-synthetic-yellow/40 bg-synthetic-yellow/10 text-synthetic-yellow",
    dot: "bg-synthetic-yellow",
    pulse: true,
  },
  pending: {
    label: t("dashboard.balance.reserve_checking"),
    pill: "border-border-strong/60 bg-surface-2 text-ink-2",
    dot: "bg-ink-2",
    pulse: true,
  },
  failed: {
    label: t("dashboard.balance.reserve_bad"),
    pill: "border-loss/40 bg-loss/10 text-loss",
    dot: "bg-loss",
    pulse: false,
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
      <span className="relative flex size-2" aria-hidden>
        {/* A slow ping, and none at all for people who prefer reduced motion. */}
        {badge.pulse ? (
          <span
            className={cx(
              "absolute inline-flex size-full rounded-full opacity-60 motion-safe:animate-ping motion-safe:[animation-duration:2.4s]",
              badge.dot,
            )}
          />
        ) : null}
        <span className={cx("relative inline-flex size-2 rounded-full", badge.dot)} />
      </span>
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
  className,
}: {
  label: string;
  value: DecimalString;
  /** The figure as shown, when it is not money ("0.423414 g"). */
  display?: string;
  suffix?: string;
  hint?: string;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={cx("bg-surface-2 px-4 py-3.5", className)} data-testid={testId}>
      <dt className="text-[11px] font-medium tracking-[0.18em] text-muted uppercase">{label}</dt>
      <dd className="mt-1.5 text-lg font-medium tracking-tight text-ink tabular-nums">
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
    <div className={cx(CARD, className)} role="status">
      <span className="sr-only">{t("dashboard.balance.loading")}</span>
      <div aria-hidden className="motion-safe:animate-pulse">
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
