"use client";

import { placeholderRef } from "@/lib/motion";
import { useId } from "react";
import { ArrowLeftRight } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { formatMoney, isZero } from "@/lib/decimal";
import { formatFxRate } from "@/lib/fx";
import { t } from "@/lib/i18n";
import { useVaultStore } from "@/store/vault";

/*
 * Currencies: the account's pesos and dollars side by side (roadmap item 6,
 * migration 0030), live from the vault, with the dollars' value at the
 * USD/MXN mid rate and the action that converts between them. The page owns
 * the drawer (components/wealth/fx-converter-drawer.tsx).
 */

export interface CurrencyBalancesProps {
  onConvert: () => void;
  /** The identity is not verified yet: the action shows, disabled. */
  locked?: boolean;
  className?: string;
}

export function CurrencyBalances({ onConvert, locked = false, className }: CurrencyBalancesProps) {
  const titleId = useId();
  const balance = useVaultStore((s) => s.balance);

  return (
    <section
      aria-labelledby={titleId}
      className={cx("border border-border bg-surface", className)}
      data-testid="account-currencies"
    >
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border px-5 py-4">
        <div>
          <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("fx.currencies")}</p>
          <h2 id={titleId} className="mt-1 text-base font-semibold tracking-tight">
            {t("fx.pesos_and_dollars")}
          </h2>
        </div>
        <button
          type="button"
          onClick={onConvert}
          disabled={locked || balance === null}
          className="inline-flex h-10 items-center gap-2 border border-synthetic-yellow bg-synthetic-yellow px-4 text-xs font-semibold tracking-[0.14em] text-black uppercase transition-colors hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:bg-surface-2 disabled:text-muted"
          data-testid="account-fx-convert"
        >
          <ArrowLeftRight className="size-3.5" aria-hidden /> {t("fx.convert_mxn_usd")}
        </button>
      </header>
      {balance === null ? (
        <div ref={placeholderRef} className="h-24 skeleton" aria-busy="true" />
      ) : (
        <dl className="grid grid-cols-1 gap-px bg-border sm:grid-cols-3">
          <div className="bg-surface px-5 py-4" data-testid="account-mxn">
            <dt className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">{t("fx.mxn_available")}</dt>
            <dd className="mt-1.5 font-mono text-xl font-semibold text-ink tabular-nums">
              {formatMoney(balance.available_cash)}
              <span className="ml-1 text-xs font-normal text-muted">MXN</span>
            </dd>
          </div>
          <div className="bg-surface px-5 py-4" data-testid="account-usd">
            <dt className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">{t("fx.usd_available")}</dt>
            <dd className="mt-1.5 font-mono text-xl font-semibold text-synthetic-yellow tabular-nums">
              {formatMoney(balance.usd_cash)}
              <span className="ml-1 text-xs font-normal text-muted">USD</span>
            </dd>
            <dd className="mt-0.5 text-xs text-muted tabular-nums">
              {isZero(balance.usd_cash)
                ? t("fx.no_dollars")
                : t("fx.worth_at_mid", { amount: formatMoney(balance.usd_cash_mxn) })}
            </dd>
          </div>
          <div className="bg-surface px-5 py-4">
            <dt className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">{t("fx.usd_mxn_mid")}</dt>
            <dd className="mt-1.5 font-mono text-xl font-semibold text-ink tabular-nums" data-testid="account-fx-mid">
              {balance.usd_mxn_rate ? formatFxRate(balance.usd_mxn_rate) : "—"}
            </dd>
            <dd className="mt-0.5 text-xs text-muted">{t("fx.shows_first")}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}
