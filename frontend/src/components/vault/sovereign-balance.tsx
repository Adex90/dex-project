"use client";

import { ArrowDownRight, ArrowLeftRight, ArrowUpRight, Minus, type LucideIcon } from "lucide-react";

import { placeholderRef } from "@/lib/motion";
import { Changing, DataTable, type Column } from "@/components/ui/data";
import { HIDDEN_MONEY, useBalanceText } from "@/components/ui/discreet";
import { cx } from "@/components/ui/primitives";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { allocation, formatShare } from "@/lib/allocation";
import { formatMoney, isZero } from "@/lib/decimal";
import { formatGoldPrice, type GoldPriceState } from "@/lib/gold";
import { formatMexicoCity } from "@/lib/time";
import { moneyParts, shortHash, signedMoney, signedPercent, unrealizedPnl, type Trend } from "@/lib/vault";
import type { ReserveProof, ReserveProofStatus, VaultBalance } from "@/types/vault";
import { t } from "@/lib/i18n";

/*
 * Sovereign Balance: the hero of the client's dashboard. One dominant figure,
 * the total, with when it was read; under it, what it is made of as a table:
 * pesos, allocated gold (grams, the bars it is a share of, value) and the
 * fixed term (and dollars, with the prototype modules).
 *
 * - Color appears only for profit and loss and, on the gold's own figure, for
 *   physical gold. The unrealized profit or loss is signed, in pesos and in
 *   percent, and says what it is measured against.
 * - Gold is never counted as invested. A client's gold is an undivided share
 *   of the bars in custody, never particular bars, so the bar count is the
 *   whole set's and says so.
 *
 * Presentational: feed it from `useVaultStore` (balance, reserveProof) and the
 * reserve's gold (the dashboard summary). Amounts are decimal strings,
 * formatted exactly.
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
  /** The bars all clients' gold is a share of (the reserve's gold); absent until read. */
  bars?: { count: number; demo: boolean } | null;
  /** An account not yet verified: a proof that verified reads in neutral, beside the card that asks to verify. */
  quietReserve?: boolean;
}

/** The section both the balance and its skeleton sit in. */
const CARD = "bg-surface p-5 sm:p-7";

/** The gold's value in pesos, as far as the price allows saying it. */
function goldHint(balance: VaultBalance, price: GoldPriceState, money: (value: string) => string): string | undefined {
  if (isZero(balance.gold_mg)) return t("dashboard.balance.no_gold");
  // The row's own value column already says what it is worth.
  if (price === "live") return undefined;
  if (price === "last-known") return t("dashboard.balance.last_price", { amount: money(balance.gold_mxn) });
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
  bars = null,
  quietReserve = false,
}: SovereignBalanceProps) {
  const { hidden, money, grams } = useBalanceText();
  const total = moneyParts(balance.total_mxn);
  const pnl = unrealizedPnl(balance, goldPrice === "live" || goldPrice === "last-known");
  const change = signedMoney(pnl?.amount ?? "0");
  const trend = TREND[change.trend];
  const gold = !isZero(balance.gold_mg);
  const rows: Holding[] = [
    { key: "cash", testId: "vault-cash", label: t("dashboard.balance.cash"), value: money(balance.available_cash) },
    {
      key: "gold",
      testId: "vault-gold",
      label: t("dashboard.gold.title"),
      grams: grams(balance.gold_mg).replace(/ g$/, ""),
      bars: gold && bars ? bars : null,
      // No gold is worth zero whatever the price; some gold needs one.
      value: !gold || goldPrice === "live" || goldPrice === "last-known" ? money(balance.gold_mxn) : null,
      note: goldHint(balance, goldPrice, money),
    },
    // A switched-off module is listed only if something is still in it.
    ...(MODULOS_PROTOTIPO || !isZero(balance.invested_assets)
      ? [
          {
            key: "fixed_term",
            testId: "vault-fixed-term",
            // With the markets on, what is invested is more than the fixed term.
            label: t(MODULOS_PROTOTIPO ? "dashboard.balance.invested" : "dashboard.balance.fixed_term"),
            value: money(balance.invested_assets),
          },
        ]
      : []),
    ...(MODULOS_PROTOTIPO
      ? [
          {
            key: "usd",
            testId: "vault-usd",
            label: "USD",
            value: money(balance.usd_cash_mxn),
            note: isZero(balance.usd_cash) ? t("dashboard.balance.no_usd") : `${money(balance.usd_cash)} USD`,
          },
        ]
      : []),
  ];
  const columns: Column<Holding>[] = [
    {
      key: "asset",
      header: t("dashboard.holdings.asset"),
      stack: "primary",
      cell: (row) => (
        <span className="block min-w-0">
          <span className="block font-medium text-ink">{row.label}</span>
          {row.note ? <span className="block text-xs text-muted">{row.note}</span> : null}
        </span>
      ),
    },
    {
      key: "grams",
      header: t("dashboard.holdings.fine_weight"),
      unit: "g",
      width: "9rem",
      numeric: true,
      live: true,
      cell: (row) =>
        row.grams === undefined ? null : (
          <span className="text-gold-data">
            {row.grams}
            <span className="sm:hidden"> g</span>
          </span>
        ),
    },
    {
      key: "bars",
      header: t("dashboard.holdings.bars"),
      width: "9rem",
      numeric: true,
      // On a phone: one sentence on a line of its own, under the weight.
      stack: "tail",
      cell: (row) =>
        row.bars ? (
          <span title={t("dashboard.holdings.bars_note")}>
            {t("dashboard.holdings.bars_of", { n: row.bars.count })}
            {/* A stacked row has no column header to name what is counted. */}
            {row.bars.demo ? null : <span className="sm:hidden"> {t("dashboard.holdings.bars_word")}</span>}
            {row.bars.demo ? <span className="block text-[11px] text-muted max-sm:inline max-sm:text-xs"> {t("dashboard.holdings.demo_bars")}</span> : null}
          </span>
        ) : null,
    },
    {
      key: "value",
      header: t("dashboard.holdings.value"),
      unit: "MXN",
      width: "10rem",
      numeric: true,
      stack: "amount",
      live: true,
      cell: (row) => (row.value === null ? null : <span className="font-medium text-ink">{row.value}</span>),
    },
  ];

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
          <ReserveBadge status={reserveProof.status} quiet={quietReserve} />
        </div>
      </header>

      <p className="mt-7 text-sm text-muted">{t("dashboard.balance.total")}</p>
      {/* Screen readers get one clean figure; the styled one below is visual only. */}
      <p className="sr-only">{hidden ? t("shell.discreet_hidden") : `${money(balance.total_mxn)} MXN`}</p>
      <p aria-hidden className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1" data-testid="vault-total">
        {/* Fluid size: large on desktop, never wider than a 360 px phone for 8-figure balances. */}
        <span className="text-[clamp(2rem,8.5vw,4.5rem)] leading-none font-light tracking-[-0.03em] text-ink tabular-nums lining-nums">
          <Changing inline>
            {hidden ? (
              HIDDEN_MONEY
            ) : (
              <>
                {total.negative ? "−" : null}
                <span className="mr-[0.06em] text-[0.5em] font-normal text-muted">$</span>
                {total.integer}
                <span>.{total.fraction}</span>
              </>
            )}
          </Changing>
        </span>
        <span className="text-sm font-medium tracking-[0.12em] text-muted">MXN</span>
      </p>
      <BalanceBar balance={balance} />

      {/* The sign and the arrow carry the direction too, so color is never the only cue. */}
      {/* The profit and its cost would give the balance away: left out while discreet. */}
      {pnl && !hidden ? (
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

      <div className="mt-7 border-t border-rule">
        <DataTable
          caption={t("dashboard.holdings.caption")}
          columns={columns}
          rows={rows}
          rowKey={(row) => row.key}
          rowProps={(row) => ({ "data-testid": row.testId, "data-holding": row.key })}
          testId="vault-holdings"
        />
      </div>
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
          {t("dashboard.balance.held_for", { amount: money(balance.held_cash) })}{" "}
          <a
            href="#open-orders"
            className="font-medium text-ink underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
          >
            {t("dashboard.balance.open_orders")}
          </a>
        </p>
      ) : null}

      <p className="mt-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted" data-testid="vault-reserve-root">
        <span>{t("dashboard.balance.zk")}</span>
        {/* All zeros until the first cut is published: there is no root to show yet. */}
        {/^(0x)?0+$/.test(reserveProof.zk_root_hash) ? (
          <span className="text-ink-2">{t("dashboard.balance.root_pending")}</span>
        ) : (
          <code className="font-mono text-ink-2" title={reserveProof.zk_root_hash}>
            {shortHash(reserveProof.zk_root_hash)}
          </code>
        )}
      </p>
    </section>
  );
}

/* ------------------------------------------------------------------------ */

/** A line of what the total is made of. */
interface Holding {
  key: string;
  testId: string;
  label: string;
  grams?: string;
  bars?: { count: number; demo: boolean } | null;
  /** Null: held, but no price to value it with. */
  value: string | null;
  note?: string;
}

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

function ReserveBadge({ status, quiet }: { status: ReserveProofStatus; quiet: boolean }) {
  const badge = quiet && status === "verified" ? { ...RESERVE_BADGE.pending, label: RESERVE_BADGE.verified.label } : RESERVE_BADGE[status];
  return (
    <span
      className={cx("inline-flex items-center gap-2 border px-3 py-1 text-xs font-semibold tracking-wide uppercase", badge.pill)}
      data-testid="reserve-badge"
      data-status={status}
    >
      <span className={cx("inline-flex size-2 rounded-full", badge.dot)} aria-hidden />
      {badge.label}
    </span>
  );
}

/**
 * How the total is made up, on one thin bar: cash in ink, gold in bronze and
 * anything else muted, with a tick at each quarter.
 */
function BalanceBar({ balance }: { balance: VaultBalance }) {
  const split = allocation(balance, []);
  if (split.parts.length === 0) return null;
  const segments = [
    { key: "cash", label: t("dashboard.allocation.cash"), share: split.cashBasisPoints, fill: "bg-ink" },
    { key: "gold", label: t("dashboard.allocation.gold"), share: split.goldBasisPoints, fill: "bg-gold-data" },
    { key: "other", label: t("dashboard.allocation.other"), share: split.investedBasisPoints, fill: "bg-muted" },
  ].filter((segment) => segment.share > 0);
  return (
    <div className="mt-5 max-w-2xl" data-testid="vault-balance-bar">
      <div
        role="img"
        aria-label={t("dashboard.allocation.summary", {
          parts: segments.map((segment) => `${segment.label} ${formatShare(segment.share)}`).join(", "),
        })}
        className="flex h-1.5 gap-px"
      >
        {segments.map((segment) => (
          <span key={segment.key} className={cx("h-full min-w-px basis-0", segment.fill)} style={{ flexGrow: segment.share }} />
        ))}
      </div>
      <div aria-hidden className="flex justify-between">
        {[0, 25, 50, 75, 100].map((tick) => (
          <span key={tick} className="h-1.5 w-px bg-rule" />
        ))}
      </div>
      <p aria-hidden className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
        {segments.map((segment) => (
          <span key={segment.key} className="inline-flex items-center gap-1.5">
            <span className={cx("size-2", segment.fill)} />
            {segment.label} {formatShare(segment.share)}
          </span>
        ))}
      </p>
    </div>
  );
}

/** Placeholder with the same footprint, for the store's `loading` state. */
export function SovereignBalanceSkeleton({ className }: { className?: string }) {
  return (
    <div className={cx(CARD, className)} role="status" aria-busy="true">
      <span className="sr-only">{t("dashboard.balance.loading")}</span>
      <div ref={placeholderRef} aria-hidden className="skeleton">
        <div className="flex items-center justify-between gap-3">
          <div className="h-3 w-28 bg-surface-2" />
          <div className="h-6 w-40 bg-surface-2" />
        </div>
        <div className="mt-7 h-3 w-24 bg-surface-2" />
        <div className="mt-3 h-14 w-4/5 max-w-md bg-surface-2" />
        <div className="mt-5 h-4 w-44 bg-surface-2" />
        <div className="mt-7 h-44 bg-surface-2" />
      </div>
    </div>
  );
}
