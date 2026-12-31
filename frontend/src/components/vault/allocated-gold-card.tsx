"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowDownToLine, ArrowUpFromLine, Send } from "lucide-react";

import { Changing } from "@/components/ui/data";
import { BarStrip } from "@/components/vault/bar-strip";
import { cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { useBalanceText } from "@/components/ui/discreet";
import { isZero } from "@/lib/decimal";
import { unrealizedPnl } from "@/lib/vault";
import { POLL_INTERVAL_MS } from "@/lib/config";
import { documentTime } from "@/lib/documents";
import {
  custodyFeeLabel,
  formatGoldPrice,
  goldPriceState,
  parseGoldAccount,
  sellValue,
  withoutTrading,
  type GoldPriceState,
} from "@/lib/gold";
import type { GoldAccount } from "@/types/gold";
import type { VaultBalance } from "@/types/vault";
import { t } from "@/lib/i18n";

/*
 * Allocated Gold: the client's fine gold on the vault dashboard (migration
 * 0036), in grams and milligrams, with its value in pesos at the mid price,
 * what selling it now would pay at the bid, and the month's custody fee.
 *
 * The amounts come from the vault snapshot (`useVaultStore`, live over the
 * socket); the terms of custody (the fee in force, whether gold trades
 * today, bid and ask) from `GET /api/v1/ifpe/oro/cuenta`, read again when
 * the gold changes. The page owns the drawers: buying and selling
 * (components/wealth/gold-trade-drawer.tsx) and paying pesos by SPEI with
 * gold (components/wealth/gold-pay-drawer.tsx).
 */

/** The gold account's terms, and what may be said about the price (lib/gold.ts). */
export interface GoldAccountRead {
  account: GoldAccount | null;
  price: GoldPriceState;
}

/**
 * Read when the dashboard opens, when the client's gold or the vault's price
 * moves, and every POLL_INTERVAL_MS while the tab is visible: a price ages
 * without anything moving. A read that fails turns trading off.
 */
export function useGoldAccount(token: string, goldMg: string | null, pricePerGram: string | null): GoldAccountRead {
  const [account, setAccount] = useState<GoldAccount | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") setRound((n) => n + 1);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (goldMg === null) return;
    const controller = new AbortController();
    const fail = () => {
      if (controller.signal.aborted) return;
      setAccount(withoutTrading);
      setFailed(true);
    };
    api.goldAccount(token, controller.signal).then((body) => {
      const next = parseGoldAccount(body);
      if (!next) return fail();
      if (controller.signal.aborted) return;
      setAccount(next);
      setFailed(false);
    }, fail);
    return () => controller.abort();
  }, [token, goldMg, pricePerGram, round]);
  return { account, price: account ? goldPriceState(account.price) : failed ? "none" : "loading" };
}

// Colours fade on hover only: an action that becomes available is readable at once, never halfway out of its disabled look.
const ACTION =
  "inline-flex h-10 items-center justify-center gap-2 border px-3 text-xs font-semibold tracking-[0.12em] uppercase enabled:hover:transition-colors focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none disabled:cursor-not-allowed disabled:border-disabled-fill disabled:bg-disabled-fill disabled:text-disabled-ink";

export function AllocatedGoldCard({
  balance,
  gold,
  locked,
  onBuy,
  onSell,
  onPay,
  className,
}: {
  balance: VaultBalance;
  gold: GoldAccountRead;
  /** Identity not verified yet: nothing moves. */
  locked: boolean;
  onBuy: () => void;
  onSell: () => void;
  onPay: () => void;
  className?: string;
}) {
  const { money, grams, mg } = useBalanceText();
  const none = isZero(balance.gold_mg);
  const { account } = gold;
  const price = account?.price ?? null;
  // Only a price on offer moves anything: not while it is being read, not a last-known one.
  const tradable = gold.price === "live";
  const disabled = locked || !tradable;
  // No gold is worth zero whatever the price; some gold needs one to have a value.
  const valued = none || gold.price === "live" || gold.price === "last-known";
  // Selling is paid at the bid, not at the mid price the value uses.
  const liquidation = !none && tradable && price ? sellValue(balance.gold_mg, price.bid) : null;
  const pnl = unrealizedPnl(balance, gold.price === "live" || gold.price === "last-known");
  const cost = !none && pnl?.goldOnly ? pnl.cost : null;
  const monthFee = account?.month_fee ?? null;

  return (
    <section
      aria-label={t("dashboard.gold.title")}
      className={cx("bg-surface p-5 sm:p-6", className)}
      data-testid="gold-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm font-semibold text-ink">{t("dashboard.gold.title")}</p>
        <p className="text-xs text-muted">{t("dashboard.gold.fine")}</p>
      </header>

      <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="min-w-0">
          <p className="text-2xl leading-none font-medium tracking-tight text-gold-data tabular-nums" data-testid="gold-grams">
            <Changing inline>{grams(balance.gold_mg)}</Changing>
          </p>
          <p className="mt-1 font-mono text-xs text-muted tabular-nums" data-testid="gold-mg">
            {mg(balance.gold_mg)}
          </p>
        </div>
        <dl className="flex flex-wrap gap-x-6 gap-y-3 sm:justify-end sm:text-right">
          <div>
            <dt className="text-xs text-muted">{t("dashboard.gold.value")}</dt>
            <dd className="mt-1 font-mono text-sm text-ink tabular-nums" data-testid="gold-value-mxn">
              {valued ? money(balance.gold_mxn) : "—"}
            </dd>
          </div>
          {cost === null ? null : (
            <div>
              <dt className="text-xs text-muted">{t("dashboard.gold.cost")}</dt>
              <dd className="mt-1 font-mono text-sm text-ink tabular-nums" data-testid="gold-cost-mxn">
                {money(cost)}
              </dd>
            </div>
          )}
        </dl>
      </div>

      <p className="mt-4 text-xs text-muted tabular-nums" data-testid="gold-price">
        {gold.price === "loading" ? (
          t("dashboard.gold.reading")
        ) : gold.price === "last-known" && price ? (
          t("dashboard.gold.last_price", { price: formatGoldPrice(price.mid), when: documentTime(price.price_as_of) })
        ) : gold.price === "none" || balance.gold_price_per_gram === null ? (
          t("dashboard.gold.none")
        ) : (
          <>
            {t("dashboard.gold.mid", { price: formatGoldPrice(balance.gold_price_per_gram) })}
            {price ? (
              <>
                {" "}
                · {t("dashboard.gold.quote", { ask: formatGoldPrice(price.ask), bid: formatGoldPrice(price.bid) })}
              </>
            ) : null}
          </>
        )}
      </p>

      {price && gold.price !== "none" ? (
        <p className="mt-1 text-xs text-muted tabular-nums" data-testid="gold-quote-meta">
          {t("dashboard.gold.spread", { rate: (price.spread_bps / 100).toFixed(2) })}
          {" · "}
          {t(price.source === "oracle" ? "dashboard.gold.source_oracle" : "dashboard.gold.source_simulated")}
          {" · "}
          {documentTime(price.price_as_of)}
        </p>
      ) : null}
      {liquidation !== null && price ? (
        <p className="mt-2 text-xs text-ink-2 tabular-nums" data-testid="gold-liquidation">
          {t("dashboard.gold.sell_now", { amount: money(liquidation), price: formatGoldPrice(price.bid) })}
        </p>
      ) : null}
      {!locked && (gold.price === "none" || gold.price === "last-known") ? (
        <p role="status" className="mt-4 border-l-4 border-warning bg-warning-soft px-3 py-2 text-sm text-ink" data-testid="gold-not-trading">
          {t("dashboard.gold.not_trading")}
        </p>
      ) : null}

      <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <button
          type="button"
          onClick={onBuy}
          disabled={disabled}
          className={cx(ACTION, "border-action bg-action text-action-ink hover:bg-action-hover")}
          data-testid="gold-buy"
        >
          <ArrowDownToLine className="size-3.5" aria-hidden /> {t("dashboard.gold.buy")}
        </button>
        <button
          type="button"
          onClick={onSell}
          disabled={disabled || none}
          className={cx(ACTION, "border-control text-ink hover:bg-surface-2")}
          data-testid="gold-sell"
        >
          <ArrowUpFromLine className="size-3.5" aria-hidden /> {t("dashboard.gold.sell")}
        </button>
        <button
          type="button"
          onClick={onPay}
          disabled={disabled || none}
          className={cx(ACTION, "border-control text-ink hover:bg-surface-2")}
          data-testid="gold-pay"
        >
          <Send className="size-3.5" aria-hidden /> {t("dashboard.gold.pay")}
        </button>
      </div>

      {none ? null : <BarStrip className="mt-5 border-t border-rule pt-4" />}

      {monthFee && !none ? (
        <p className="mt-5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-rule pt-4 text-xs" data-testid="gold-month-fee">
          <span className="text-muted">{t("dashboard.gold.month_fee")}</span>
          <span className="font-mono text-ink tabular-nums">{mg(monthFee.fee_mg)}</span>
        </p>
      ) : null}

      <p className={cx("border-rule text-xs leading-relaxed text-muted", monthFee && !none ? "mt-2" : "mt-5 border-t pt-4")}>
        {t("dashboard.gold.held")}
        {account?.custody_fee ? (
          <>
            {" "}
            {t("dashboard.gold.fee")}{" "}
            <span className="text-ink-2" data-testid="gold-fee">
              {custodyFeeLabel(account.custody_fee)}
            </span>{" "}
            {t("dashboard.gold.on_gold")}
          </>
        ) : null}{" "}
        <Link
          href="/dashboard/reserve#gold"
          className="font-medium text-ink underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
        >
          {t("dashboard.gold.verify")}
        </Link>
      </p>
    </section>
  );
}
