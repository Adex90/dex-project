"use client";

import { placeholderRef } from "@/lib/motion";
import { useMemo } from "react";
import Link from "next/link";
import { ArrowRight, History } from "lucide-react";

import { ActivityLink } from "@/components/activity/activity-link";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { OpenOrdersList } from "@/components/markets/open-orders-list";
import { SavingsPlansList } from "@/components/markets/savings-plans-list";
import { WatchlistSection } from "@/components/markets/watchlist-section";
import { Alert, Button } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { AssetList, AssetListSkeleton } from "@/components/vault/asset-list";
import { PortfolioAnalytics, PortfolioAnalyticsSkeleton } from "@/components/vault/portfolio-analytics";
import { PortfolioChart } from "@/components/vault/portfolio-chart";
import { SovereignBalance, SovereignBalanceSkeleton } from "@/components/vault/sovereign-balance";
import { SpeiDepositCard, SpeiDepositCardSkeleton } from "@/components/vault/spei-deposit-card";
import { AllocatedGoldCard, useGoldAccount } from "@/components/vault/allocated-gold-card";
import { useFxConverter } from "@/components/wealth/fx-converter-drawer";
import { useGoldPayment } from "@/components/wealth/gold-pay-drawer";
import { useGoldTrade } from "@/components/wealth/gold-trade-drawer";
import { describeError } from "@/lib/api/client";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { addUnits } from "@/lib/decimal";
import { ordersPath } from "@/lib/order-history";
import { cashBalanceHistory } from "@/lib/portfolio";
import { useDashboardStore } from "@/store/dashboard";
import { useVaultStore } from "@/store/vault";
import { t } from "@/lib/i18n";

/*
 * Vault: the dashboard's home. The Sovereign Vault snapshot
 * (GET /api/v1/vault) feeds the balance, the reserve seal, the allocation,
 * the assets and the deposit details; the chart redraws the cash balance from
 * the IFPE ledger the shell already loads. The allocation
 * (components/vault/portfolio-analytics.tsx) splits the total between cash,
 * each holding and fixed term, live from the same store. Open limit and stop
 * orders sit at the top of the holdings, with what they hold
 * (components/markets/open-orders-list.tsx), and the savings plans after
 * them, with their next purchases and Pause, Resume and Cancel
 * (components/markets/savings-plans-list.tsx); each section is absent when
 * there is nothing in it. The assets close with a link to the Orders page's
 * history (as the open orders' header does), and the Watchlist follows them:
 * the assets the client follows and does not hold
 * (components/markets/watchlist-section.tsx), absent when there are none.
 *
 * Allocated gold (migration 0036) follows the balance
 * (components/vault/allocated-gold-card.tsx): grams and milligrams, their
 * value in pesos and dollars, the custody terms, and the drawers to buy or
 * sell it and to pay pesos by SPEI with it.
 *
 * Layout: one column on phones (balance, gold, allocation, trend, deposit,
 * open orders, savings plans, assets, watchlist); from xl, the balance (two
 * thirds) beside the deposit card, both the same height, then the gold, the
 * allocation, the trend, the open orders, the savings plans, the assets and
 * the watchlist across the full width.
 */
export default function VaultPage() {
  const { token, client, kycLocked, refresh, acting } = useDashboard();
  const balance = useVaultStore((s) => s.balance);
  const reserveProof = useVaultStore((s) => s.reserveProof);
  const holdings = useVaultStore((s) => s.holdings);
  const account = useVaultStore((s) => s.account);
  const status = useVaultStore((s) => s.status);
  const error = useVaultStore((s) => s.error);
  const vaultUpdated = useVaultStore((s) => s.updatedAt);
  const cashAccount = useDashboardStore((s) => s.summary?.boveda ?? null);
  const reserveGold = useDashboardStore((s) => s.summary?.reserva.oro ?? null);
  // Whoever the account on screen belongs to: the company while acting for one.
  const holder = useDashboardStore((s) => s.summary?.cliente ?? null);
  const holderName = holder ? [holder.nombre, holder.apellido_paterno, holder.apellido_materno].filter(Boolean).join(" ") : null;
  const movements = useDashboardStore((s) => s.movements);
  const lastUpdated = useDashboardStore((s) => s.lastUpdated);
  // Pesos <-> dollars (roadmap item 6): the drawer lives here, the action in the balance card.
  const fx = useFxConverter();
  // Allocated gold (0036): buying and selling it, and paying pesos by SPEI with it.
  const goldTrade = useGoldTrade();
  const goldPayment = useGoldPayment();
  const gold = useGoldAccount(token, balance?.gold_mg ?? null, balance?.gold_price_per_gram ?? null);

  // The cash balance and its movements come from the same refresh, so the
  // history rebuilt backwards from that balance is exact.
  const history = useMemo(() => {
    if (!cashAccount || lastUpdated === null) return null;
    // All the account's cash: available, on hold and held for open orders.
    const cash = addUnits(cashAccount.saldo_disponible, cashAccount.saldo_bloqueado, cashAccount.saldo_comprometido ?? "0");
    return cashBalanceHistory(movements, cashAccount.id, cash, lastUpdated);
  }, [cashAccount, movements, lastUpdated]);

  const loaded = balance !== null && reserveProof !== null;

  return (
    <div className="space-y-10 sm:space-y-14">
      {status === "error" && !loaded ? (
        <Alert tone="error" title={t("dashboard.home.load_failed")}>
          {describeError(error)}{" "}
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>
            {t("dashboard.home.retry")}
          </Button>
        </Alert>
      ) : null}
      {error && loaded ? (
        <Alert tone="warning">{t("dashboard.home.stale")} {describeError(error)}</Alert>
      ) : null}

      <div className="grid gap-4 sm:gap-6 xl:grid-cols-3">
        <div className="min-w-0 xl:col-span-2">
          {loaded ? (
            <SovereignBalance
              balance={balance}
              reserveProof={reserveProof}
              goldPrice={gold.price}
              updatedAt={vaultUpdated}
              bars={reserveGold ? { count: reserveGold.num_lingotes, demo: reserveGold.fideicomisos.some((f) => f.es_demostracion) } : null}
              className="h-full"
              onConvert={MODULOS_PROTOTIPO ? () => fx.open() : undefined}
              convertLocked={kycLocked}
              quietReserve={kycLocked}
            />
          ) : (
            <SovereignBalanceSkeleton className="h-full" />
          )}
        </div>

        <div className="min-w-0 xl:col-span-3 xl:row-start-2">
          {loaded ? (
            <AllocatedGoldCard
              balance={balance}
              gold={gold}
              locked={kycLocked}
              onBuy={() => goldTrade.open("MXN_TO_GOLD")}
              onSell={() => goldTrade.open("GOLD_TO_MXN")}
              onPay={goldPayment.open}
            />
          ) : (
            <div ref={placeholderRef} className="skeleton h-64 bg-surface" aria-busy="true" />
          )}
        </div>

        <div className="min-w-0 xl:col-span-3 xl:row-start-3">
          {loaded ? <PortfolioAnalytics
              balance={balance}
              holdings={holdings}
              goldAtLastPrice={gold.price === "last-known" || gold.price === "none"}
            /> : <PortfolioAnalyticsSkeleton />}
        </div>

        <div className="min-w-0 xl:col-span-3 xl:row-start-4">
          {history ? (
            <PortfolioChart
              points={history}
              now={lastUpdated ?? Date.now()}
              title={t("dashboard.home.cash")}
              caption={t("dashboard.home.cash_caption")}
            />
          ) : (
            <ChartSkeleton />
          )}
        </div>

        <div className="min-w-0 xl:col-start-3 xl:row-start-1">
          {/* Until the client is known, nothing invites a deposit the vault might return. */}
          {!account || !client ? (
            <SpeiDepositCardSkeleton className="h-full" />
          ) : kycLocked ? (
            <DepositLocked />
          ) : (
            <SpeiDepositCard clabe={account.clabe} beneficiary={holderName} bankName={account.bank_name} className="h-full" />
          )}
        </div>

        {/* Each its own grid item, or nothing: no empty row (and no extra gap) without orders or plans. */}
        {/* The markets are the person's own: a company's vault has no orders, plans or watchlist. */}
        {acting || !MODULOS_PROTOTIPO ? null : (
          <OpenOrdersList token={token} historyHref={ordersPath("history")} className="min-w-0 xl:col-span-3" />
        )}
        {acting || !MODULOS_PROTOTIPO ? null : <SavingsPlansList token={token} className="min-w-0 xl:col-span-3" />}

        {/* The holdings are market positions. Without the markets, only the way to the activity stays. */}
        {MODULOS_PROTOTIPO ? (
          <div className="min-w-0 xl:col-span-3">
            {loaded ? (
              <AssetList
                holdings={holdings}
                footer={
                  <>
                    <OrderHistoryLink />
                    <ActivityLink testId="vault-activity" />
                  </>
                }
              />
            ) : (
              <AssetListSkeleton />
            )}
          </div>
        ) : (
          <div className="min-w-0 bg-surface xl:col-span-3">
            <ActivityLink testId="vault-activity" />
          </div>
        )}

        {acting || !MODULOS_PROTOTIPO ? null : <WatchlistSection className="min-w-0 xl:col-span-3" />}
      </div>
      {MODULOS_PROTOTIPO ? fx.drawer : null}
      {goldTrade.drawer}
      {goldPayment.drawer}
    </div>
  );
}

/** The assets' last line: every order placed, on the Orders page. */
function OrderHistoryLink() {
  return (
    <Link
      href={ordersPath("history")}
      className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-[11px] font-semibold tracking-[0.18em] text-muted uppercase transition-colors hover:bg-surface-2 hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-inset focus-visible:outline-none sm:px-6"
      data-testid="vault-order-history"
    >
      <span className="inline-flex items-center gap-2">
        <History className="size-4" aria-hidden />
        {t("dashboard.home.orders")}
      </span>
      <ArrowRight className="size-4" aria-hidden />
    </Link>
  );
}

/** In place of the deposit card while the identity is not verified: SPEI deposits would be returned. */
function DepositLocked() {
  return (
    <section
      aria-labelledby="deposit-locked-title"
      className="h-full bg-surface p-5 sm:p-6"
      data-testid="vault-deposit-locked"
    >
      <h2 id="deposit-locked-title" className="text-base font-semibold tracking-tight">
        {t("dashboard.home.open_after")}
      </h2>
      <p className="mt-1 text-sm text-muted">
        {t("dashboard.home.returned")}
      </p>
      <Link
        href={ONBOARDING_PATH}
        className="mt-6 inline-flex min-h-11 w-full items-center justify-center bg-action px-4 text-sm font-semibold text-action-ink transition hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none"
      >
        {t("dashboard.home.continue")}
      </Link>
    </section>
  );
}

function ChartSkeleton() {
  return (
    <div className="bg-surface p-5 sm:p-6" role="status" aria-busy="true">
      <span className="sr-only">{t("dashboard.home.loading")}</span>
      <div ref={placeholderRef} aria-hidden className="skeleton">
        <div className="flex items-center justify-between gap-3">
          <div className="h-4 w-32 bg-surface-2" />
          <div className="h-8 w-48 bg-surface-2" />
        </div>
        <div className="mt-5 h-8 w-44 bg-surface-2" />
        <div className="mt-6 h-44 bg-surface-2 sm:h-52" />
      </div>
    </div>
  );
}
