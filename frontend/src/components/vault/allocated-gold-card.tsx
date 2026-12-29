"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowDownToLine, ArrowUpFromLine, Gem, Send } from "lucide-react";

import { CompanySignInNotice } from "@/components/company/payment-approvals";
import { cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { formatMoney, isZero } from "@/lib/decimal";
import { POLL_INTERVAL_MS } from "@/lib/config";
import { documentTime } from "@/lib/documents";
import {
  custodyFeeLabel,
  formatGoldPrice,
  formatGrams,
  formatMg,
  goldPriceState,
  parseGoldAccount,
  usdEquivalent,
  withoutTrading,
  type GoldPriceState,
} from "@/lib/gold";
import type { GoldAccount } from "@/types/gold";
import type { VaultBalance } from "@/types/vault";

/*
 * Allocated Gold: the client's fine gold on the vault dashboard (migration
 * 0036), in grams and milligrams, with its value in pesos at the mid price
 * and in dollars at the mid rate.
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

const ACTION =
  "inline-flex h-10 items-center justify-center gap-2 border px-3 text-xs font-semibold tracking-[0.12em] uppercase transition-colors focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:bg-transparent disabled:text-muted";

export function AllocatedGoldCard({
  balance,
  gold,
  locked,
  onBuy,
  onSell,
  onPay,
  companySignIn = false,
  className,
}: {
  balance: VaultBalance;
  gold: GoldAccountRead;
  /** Identity not verified yet: nothing moves. */
  locked: boolean;
  onBuy: () => void;
  onSell: () => void;
  onPay: () => void;
  /** The company's own sign-in: it buys and sells, but sends no payments (migration 0038). */
  companySignIn?: boolean;
  className?: string;
}) {
  const none = isZero(balance.gold_mg);
  const { account } = gold;
  const price = account?.price ?? null;
  // Only a price on offer moves anything: not while it is being read, not a last-known one.
  const tradable = gold.price === "live";
  const disabled = locked || !tradable;
  // No gold is worth zero whatever the price; some gold needs one to have a value.
  const valued = none || gold.price === "live" || gold.price === "last-known";
  const usd = valued && gold.price !== "last-known" ? usdEquivalent(balance.gold_mxn, balance.usd_mxn_rate) : null;

  return (
    <section
      aria-label="Allocated gold"
      className={cx("border border-border bg-surface p-5 sm:p-6", className)}
      data-testid="gold-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-2 text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          <Gem className="size-3.5" aria-hidden /> Allocated gold
        </p>
        <p className="text-[11px] tracking-[0.14em] text-muted uppercase">Fine gold · 999.9</p>
      </header>

      <div className="mt-5 grid gap-5 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="min-w-0">
          <p
            className="text-[clamp(1.75rem,6vw,2.75rem)] leading-none font-light tracking-tight text-ink tabular-nums"
            data-testid="gold-grams"
          >
            {formatGrams(balance.gold_mg)}
          </p>
          <p className="mt-2 font-mono text-sm text-muted tabular-nums" data-testid="gold-mg">
            {formatMg(balance.gold_mg)}
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-px border border-border bg-border text-right sm:min-w-64">
          <div className="bg-surface-2 px-3.5 py-2.5">
            <dt className="text-[10px] tracking-[0.16em] text-muted uppercase">Value · MXN</dt>
            <dd className="mt-1 font-mono text-sm text-ink tabular-nums" data-testid="gold-value-mxn">
              {valued ? formatMoney(balance.gold_mxn) : "—"}
            </dd>
          </div>
          <div className="bg-surface-2 px-3.5 py-2.5">
            <dt className="text-[10px] tracking-[0.16em] text-muted uppercase">≈ USD</dt>
            <dd className="mt-1 font-mono text-sm text-ink tabular-nums" data-testid="gold-value-usd">
              {usd === null ? "—" : formatMoney(usd)}
            </dd>
          </div>
        </dl>
      </div>

      <p className="mt-4 text-xs text-muted tabular-nums" data-testid="gold-price">
        {gold.price === "loading" ? (
          "Reading the gold price…"
        ) : gold.price === "last-known" && price ? (
          `Last price ${formatGoldPrice(price.mid)} / g, ${documentTime(price.price_as_of)}. Not for trading.`
        ) : gold.price === "none" || balance.gold_price_per_gram === null ? (
          "No gold price right now."
        ) : (
          <>
            Mid {formatGoldPrice(balance.gold_price_per_gram)} / g
            {price ? (
              <>
                {" "}
                · buy {formatGoldPrice(price.ask)} · sell {formatGoldPrice(price.bid)}
              </>
            ) : null}
          </>
        )}
      </p>

      <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <button
          type="button"
          onClick={onBuy}
          disabled={disabled}
          className={cx(ACTION, "border-synthetic-yellow bg-synthetic-yellow text-black hover:bg-synthetic-yellow/90")}
          data-testid="gold-buy"
        >
          <ArrowDownToLine className="size-3.5" aria-hidden /> Buy gold
        </button>
        <button
          type="button"
          onClick={onSell}
          disabled={disabled || none}
          className={cx(
            ACTION,
            "border-synthetic-yellow/60 text-synthetic-yellow hover:bg-synthetic-yellow hover:text-black",
          )}
          data-testid="gold-sell"
        >
          <ArrowUpFromLine className="size-3.5" aria-hidden /> Sell gold
        </button>
        <button
          type="button"
          onClick={onPay}
          disabled={disabled || none || companySignIn}
          className={cx(
            ACTION,
            "border-synthetic-yellow/60 text-synthetic-yellow hover:bg-synthetic-yellow hover:text-black",
          )}
          data-testid="gold-pay"
        >
          <Send className="size-3.5" aria-hidden /> Pay MXN via SPEI
        </button>
      </div>
      {companySignIn && !locked ? (
        <div className="mt-3">
          <CompanySignInNotice />
        </div>
      ) : null}
      {!locked && (gold.price === "none" || gold.price === "last-known") ? (
        <p className="mt-2 text-xs text-muted" data-testid="gold-not-trading">
          Gold isn&apos;t trading right now. Your gold stays in custody.
        </p>
      ) : null}

      <p className="mt-5 border-t border-border pt-4 text-xs leading-relaxed text-muted">
        Held as segregated, numbered bars by an irrevocable custody trust (fideicomiso), outside our balance sheet.
        {account?.custody_fee ? (
          <>
            {" "}
            Custody fee (storage and insurance):{" "}
            <span className="text-ink-2" data-testid="gold-fee">
              {custodyFeeLabel(account.custody_fee)}
            </span>{" "}
            on the gold held each day, charged in gold at each month&apos;s close.
          </>
        ) : null}{" "}
        <Link
          href="/dashboard/reserve#gold"
          className="font-medium text-synthetic-yellow underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
        >
          Verify the bars
        </Link>
      </p>
    </section>
  );
}
