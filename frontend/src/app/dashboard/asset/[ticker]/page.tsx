"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, CircleSlash, Clock } from "lucide-react";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { tabFor, useNavOrigin } from "@/components/layout/navigation";
import { AssetDetail, AssetDetailSkeleton } from "@/components/markets/asset-detail";
import { AssetEventsCard } from "@/components/markets/asset-events";
import { MarketNotice, NoticeLink } from "@/components/markets/market-notice";
import { PriceAlertsCard } from "@/components/markets/price-alerts";
import { WatchError, WatchToggle } from "@/components/markets/watch-toggle";
import { Alert, Button } from "@/components/ui/primitives";
import { UnreadableAnswer } from "@/lib/unresolved";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { toUnits } from "@/lib/decimal";
import {
  isTicker,
  parseMarketQuote,
  parseOrderReceipt,
  parsePendingOrder,
  positionFor,
  sellableFor,
} from "@/lib/market-data";
import { parseSavingsPlan } from "@/lib/savings-plans";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import { useOrdersStore } from "@/store/orders";
import { useSavingsPlansStore } from "@/store/savings-plans";
import { useVaultStore } from "@/store/vault";
import type { MarketQuote, OrderRequest, PlacedOrder } from "@/types/market";
import { t } from "@/lib/i18n";

/*
 * One asset, full page: /dashboard/asset/[ticker], inside the dashboard shell
 * (navigation, header and the vault's live WebSocket keep running). It opens
 * from the Vault's holdings and from Discover; that tab stays current and the
 * Back link returns to it (the Vault for a page opened by its address).
 *
 * - The quote (GET /api/v1/market/quote/{ticker}) is fetched on load and
 *   validated whole before anything renders it.
 * - The cash and the position come from the vault store, which the shell
 *   keeps current. After an order this page never touches the store: the
 *   order's commit raises the vault's `seq`, the WebSocket pushes the new
 *   snapshot, and the cash and the position on screen follow from it (the
 *   shell's REST polling covers a stream that is down).
 * - Orders go to POST /api/v1/market/order with the checkout drawer's
 *   idempotency key, which the drawer reuses on a retry, so a retry never
 *   places an order twice. A market order answers its fill; a limit or stop
 *   order answers the order as it stands (waiting with its cash or units
 *   held, or filled at once when a limit is already reachable); a savings
 *   plan answers the plan, its first purchase made (or skipped) and its next
 *   dates.
 * - A limit or stop order refreshes the open orders the Vault lists, and a
 *   savings plan its savings plans, so the new one is there when the client
 *   goes back.
 * - The header's star follows the asset (the Vault's Watchlist shows it while
 *   it is not held), and the Price alerts card sets and cancels price
 *   targets; both read the stores the dashboard keeps current.
 * - Upcoming dates (components/markets/asset-events.tsx): the asset's next
 *   corporate events, and the link to the Corporate calendar.
 */

type QuoteResult =
  | { status: "ready"; quote: MarketQuote }
  | { status: "missing" }
  | { status: "unavailable" }
  | { status: "error"; error: unknown };

type QuoteState = QuoteResult | { status: "loading" };

const UNREADABLE_QUOTE = "The quote could not be read. Please try again.";
const UNREADABLE_RECEIPT =
  "The order was sent, but its receipt could not be read. Check your vault before trying again: retrying this same order cannot fill it twice.";
const INVALID_AMOUNT = "Enter an amount in pesos, with at most two decimals.";
const INVALID_ORDER = "Check the amount (pesos, at most two decimals) and the price (at most four decimals).";
const UNREADABLE_PLAN =
  "The savings plan was created, but its confirmation could not be read. Check Savings plans on your Vault before trying again: retrying this same plan cannot create it twice.";

export default function AssetPage() {
  const params = useParams<{ ticker: string }>();
  const ticker = params.ticker ?? "";
  const router = useRouter();
  const { token, refresh } = useDashboard();
  const balance = useVaultStore((s) => s.balance);
  const holdings = useVaultStore((s) => s.holdings);
  const vaultStatus = useVaultStore((s) => s.status);
  const vaultError = useVaultStore((s) => s.error);
  const back = tabFor(useNavOrigin());

  // A request per (ticker, attempt): until its result arrives the page is loading.
  const [attempt, setAttempt] = useState(0);
  const key = `${ticker}#${attempt}`;
  const [result, setResult] = useState<{ key: string; value: QuoteResult } | null>(null);
  const quote: QuoteState = !isTicker(ticker)
    ? { status: "missing" }
    : result?.key === key
      ? result.value
      : { status: "loading" };

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  useEffect(() => {
    if (!isTicker(ticker)) return;
    const controller = new AbortController();
    const settle = (value: QuoteResult) => {
      if (!controller.signal.aborted) setResult({ key, value });
    };
    api.marketQuote(token, ticker, controller.signal).then(
      (body) => {
        const parsed = parseMarketQuote(body);
        settle(
          parsed && parsed.asset.ticker === ticker
            ? { status: "ready", quote: parsed }
            : { status: "error", error: new Error(UNREADABLE_QUOTE) },
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError) {
          if (error.isUnauthorized) return endSession();
          if (error.status === 404) return settle({ status: "missing" });
          if (error.code === "MERCADO_NO_DISPONIBLE") return settle({ status: "unavailable" });
        }
        settle({ status: "error", error });
      },
    );
    return () => controller.abort();
  }, [token, ticker, key, endSession]);

  const placeOrder = useCallback(
    async (order: OrderRequest): Promise<PlacedOrder> => {
      let body: unknown;
      try {
        body = await api.placeOrder(token, order);
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        // The drawer validates the amount (and the price) before sending: a 400
        // means they did not travel in the API's format. Say so in English.
        if (error instanceof ApiError && error.code === "VALIDACION") {
          const limitOrStop = order.order_type === "limit" || order.order_type === "stop";
          throw new Error(limitOrStop ? INVALID_ORDER : INVALID_AMOUNT);
        }
        throw error;
      }
      // A 2xx means the order went through: never claim a failure that may be false.
      if (order.order_type === "savings_plan") {
        const plan = parseSavingsPlan(body);
        void useSavingsPlansStore.getState().load((signal) => api.savingsPlans(token, signal));
        if (
          !plan ||
          plan.ticker !== order.ticker ||
          toUnits(plan.amount) !== toUnits(order.amount) ||
          plan.frequency !== order.frequency
        ) {
          throw new UnreadableAnswer(UNREADABLE_PLAN);
        }
        return plan;
      }
      const placed: PlacedOrder | null = order.order_type === "market" ? parseOrderReceipt(body) : parsePendingOrder(body);
      if (
        !placed ||
        placed.ticker !== order.ticker ||
        placed.side !== order.side ||
        placed.order_type !== order.order_type
      ) {
        throw new UnreadableAnswer(UNREADABLE_RECEIPT);
      }
      if (placed.order_type !== "market") {
        void useOrdersStore.getState().load((signal) => api.pendingOrders(token, signal));
      }
      return placed;
    },
    [token, endSession],
  );

  const vaultLoaded = balance !== null;

  return (
    <div className="space-y-4" data-testid="asset-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href={back.href}
          className="inline-flex h-9 items-center gap-2 border border-border px-3 text-[11px] font-semibold tracking-[0.18em] text-ink-2 uppercase transition-colors hover:border-control hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none"
          data-testid="asset-back"
        >
          <ArrowLeft className="size-4" aria-hidden />
          {t("shell.back_to", { section: back.label })}
        </Link>
        {quote.status === "ready" && quote.quote.price_source === "simulated" ? (
          <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase" data-testid="asset-simulated">
            Demo · simulated prices
          </p>
        ) : null}
        {isTicker(ticker) ? <WatchError ticker={ticker} className="w-full" /> : null}
      </div>

      {quote.status === "missing" ? (
        <MarketNotice
          icon={CircleSlash}
          title="No such asset"
          body={isTicker(ticker) ? `There is no asset with the ticker ${ticker}.` : "This address does not name an asset."}
          testId="asset-notice"
        >
          <NoticeLink href="/dashboard/discover">Discover assets</NoticeLink>
        </MarketNotice>
      ) : quote.status === "unavailable" ? (
        <MarketNotice
          icon={Clock}
          title="The market is not open yet"
          body="Trading opens once live prices are connected. Your vault is unchanged."
          testId="asset-notice"
        >
          <NoticeLink href="/dashboard">Go to your vault</NoticeLink>
        </MarketNotice>
      ) : quote.status === "error" ? (
        <Alert tone="error" title="Could not load this asset">
          {describeError(quote.error)}{" "}
          <Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        </Alert>
      ) : vaultStatus === "error" && !vaultLoaded ? (
        <Alert tone="error" title="Could not load your vault">
          {describeError(vaultError)}{" "}
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>
            Retry
          </Button>
        </Alert>
      ) : quote.status === "loading" || !vaultLoaded ? (
        <AssetDetailSkeleton />
      ) : (
        <AssetDetail
          asset={quote.quote.asset}
          history={quote.quote.history}
          now={Date.parse(quote.quote.as_of)}
          availableCash={balance.available_cash}
          position={positionFor(holdings, quote.quote.asset.ticker)}
          sellable={sellableFor(holdings, quote.quote.asset.ticker)}
          priceSource={quote.quote.price_source}
          onPlaceOrder={placeOrder}
          headerAction={
            <WatchToggle
              ticker={quote.quote.asset.ticker}
              asset={{ ...quote.quote.asset, price_source: quote.quote.price_source }}
              variant="labelled"
            />
          }
        >
          <PriceAlertsCard ticker={quote.quote.asset.ticker} price={quote.quote.asset.price} token={token} />
          <AssetEventsCard ticker={quote.quote.asset.ticker} token={token} />
        </AssetDetail>
      )}
    </div>
  );
}
