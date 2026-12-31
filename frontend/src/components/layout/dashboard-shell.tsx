"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

import { ActingForBanner } from "@/components/company/acting-for-banner";
import { ContextSwitcher } from "@/components/company/context-switcher";
import { TreasuryInvitations } from "@/components/company/treasury-invitations";
import { DashboardHeader } from "@/components/dashboard/dashboard-header";
import { KycBanner, isKycLocked } from "@/components/dashboard/kyc-status";
import { IdleWarning } from "@/components/layout/idle-warning";
import { SkipLink } from "@/components/skip-link";
import { AccountLinks, BackToAccount, Navigation, activeItem, navFor, resetNavOrigin, useNavOrigin } from "@/components/layout/navigation";
import { FollowingSync } from "@/components/markets/following-sync";
import { PriceTargetNotices } from "@/components/markets/price-target-notices";
import { StepUpProvider } from "@/components/security/step-up-provider";
import { Alert, Button } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { useDashboardData } from "@/hooks/use-dashboard-data";
import { useIdleSignOut } from "@/hooks/use-idle-sign-out";
import { useSession } from "@/hooks/use-session";
import { useVaultData } from "@/hooks/use-vault-data";
import { useVaultSocket } from "@/hooks/use-vault-socket";
import { actingFor } from "@/lib/acting-for";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { Cliente } from "@/lib/api/types";
import { TREASURY_PATH } from "@/lib/company";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { SECURITY_PATH, parseSecurityPreferences } from "@/lib/security";
import { EXPIRED_LOGIN_PATH, IDLE_LOGIN_PATH, LOCKED_LOGIN_PATH } from "@/lib/session";
import { useActivityStore } from "@/store/activity";
import { useAuthStore } from "@/store/auth";
import { useCardStore } from "@/store/card";
import { useDashboardStore } from "@/store/dashboard";
import { useLinkedAccountsStore } from "@/store/linked-accounts";
import { useMarketStore } from "@/store/market";
import { useOrderHistoryStore } from "@/store/order-history";
import { useTransfersStore } from "@/store/transfers";
import { useOrdersStore } from "@/store/orders";
import { usePriceAlertsStore } from "@/store/price-alerts";
import { useSavingsPlansStore } from "@/store/savings-plans";
import { useSecurityStore } from "@/store/security";
import { displayedRealtime, useVaultStore } from "@/store/vault";
import { useWatchlistStore } from "@/store/watchlist";
import { t } from "@/lib/i18n";

/*
 * The dashboard's frame, shared by every tab (Vault, Discover, Account,
 * Invest, Reserve), the asset pages and identity verification: the
 * navigation, the header, the load errors and the KYC banner.
 *
 * It owns the data: the summary, the ledger and the vault load once here and
 * stay in their stores while the client moves between tabs, so switching
 * tabs never reloads or flashes skeletons. The vault stays live over its
 * WebSocket; when the stream reports a newer version (a SPEI deposit, an
 * investment) the summary and the ledger reload too, so every tab, the chart
 * included, follows within a moment. Pages read the stores and get the
 * session, the KYC lock and `refresh` from `useDashboard()`.
 *
 * It also enforces the inactivity timeout the client chose on the Security
 * page: after that long without a click, key or touch in this tab, the
 * session ends here and on the server (see `useIdleSignOut`).
 *
 * And it holds the step-up gate (components/security/step-up-provider.tsx):
 * a withdrawal or a change of beneficiaries that the server refuses without a
 * fresh check opens "Confirm it's you" and goes on once confirmed. A lockout
 * there ends the session, and the sign-in page says why.
 *
 * The watchlist and the price alerts load here too, and reload when the
 * vault moves (components/markets/following-sync.tsx), so a target reached
 * shows "Price target reached" at the top of any page.
 */

const ACCOUNT_TAB_PATH = "/dashboard/account";

export interface DashboardContextValue {
  /** The session's access token. */
  token: string;
  /** The account holder, once the summary has loaded. */
  client: Cliente | null;
  /** Identity not verified yet: the vault (and its database) refuses money movements. */
  kycLocked: boolean;
  /** Reloads the summary, the ledger and the vault, e.g. after a deposit or an investment. */
  refresh: () => Promise<void>;
  /** This tab acts for a company (lib/acting-for.ts): the markets and the person's own pages stay out. */
  acting: boolean;
}

const DashboardContext = createContext<DashboardContextValue | null>(null);

export function useDashboard(): DashboardContextValue {
  const value = useContext(DashboardContext);
  if (!value) throw new Error("useDashboard() must be used inside <DashboardShell>.");
  return value;
}

export function DashboardShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { token, logout } = useSession();
  const { refresh: refreshDashboard } = useDashboardData(token);
  const { refresh: refreshVault } = useVaultData(token);
  // Acting for a company (lib/acting-for.ts): the vault's WebSocket cannot
  // carry X-Empresa-Id and would stream the person's own vault, so the
  // company's vault refreshes by request instead.
  const personId = useAuthStore((s) => s.clientId);
  const acting = actingFor(personId);
  const isActing = acting !== null;
  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);
  useVaultSocket(acting ? null : token, {
    onAdvance: () => void refreshDashboard(),
    onSessionEnded: endSession,
  });
  const endStepUpSession = useCallback(
    (reason: "locked" | "expired") => {
      if (reason === "expired") {
        endSession();
        return;
      }
      // The server already closed the session: nothing to end there.
      useAuthStore.getState().expireLocked();
      router.replace(LOCKED_LOGIN_PATH);
    },
    [endSession, router],
  );
  const signOutIdle = useCallback(() => {
    useAuthStore.getState().expireIdle();
    router.replace(IDLE_LOGIN_PATH);
  }, [router]);
  const inactivityMinutes = useSecurityStore((s) => s.inactivityMinutes);
  const idle = useIdleSignOut(inactivityMinutes, signOutIdle);
  // The timeout the client chose, once per session (the server enforces it too).
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    api.securityPreferences(token, controller.signal).then(
      (body) => {
        const preferences = parseSecurityPreferences(body);
        if (preferences) useSecurityStore.getState().setInactivityMinutes(preferences.inactivityMinutes);
      },
      () => undefined, // the default (30 minutes) applies; the server keeps the real one
    );
    return () => controller.abort();
  }, [token]);
  const realtime = useVaultStore(displayedRealtime);
  const summary = useDashboardStore((s) => s.summary);
  const loading = useDashboardStore((s) => s.loading);
  const error = useDashboardStore((s) => s.error);
  const lastUpdated = useDashboardStore((s) => s.lastUpdated);
  // A company's session adds its Treasury to the navigation.
  const nav = navFor(summary?.cliente.tipo_persona, isActing);
  const origin = useNavOrigin(nav);

  // Sign-out unmounts the dashboard: the next person in this tab starts from
  // an empty search, the card's defaults and no one's watchlist, price alerts,
  // order history, transfers, clarifications or linked bank accounts, and an
  // asset page opened by address belongs to the Vault.
  useEffect(
    () => () => {
      useMarketStore.getState().reset();
      useOrdersStore.getState().reset();
      useSavingsPlansStore.getState().reset();
      useWatchlistStore.getState().reset();
      usePriceAlertsStore.getState().reset();
      useOrderHistoryStore.getState().reset();
      useTransfersStore.getState().reset();
      useCardStore.getState().reset();
      useSecurityStore.getState().reset();
      useActivityStore.getState().reset();
      useLinkedAccountsStore.getState().reset();
      resetNavOrigin();
    },
    [],
  );

  const refresh = useCallback(async () => {
    await Promise.all([refreshDashboard(), refreshVault()]);
  }, [refreshDashboard, refreshVault]);

  const signOut = useCallback(() => {
    logout();
    router.replace("/auth/login");
  }, [logout, router]);

  const client = summary?.cliente ?? null;
  // Until the identity is VERIFICADO the database refuses deposits, transfers,
  // withdrawals and investments: lock those controls rather than let a 422 explain it.
  const kycLocked = isKycLocked(client);
  const context = useMemo<DashboardContextValue | null>(
    () => (token ? { token, client, kycLocked, refresh, acting: isActing } : null),
    [token, client, kycLocked, refresh, isActing],
  );

  if (!context) return null;
  const section = activeItem(pathname, origin, nav);
  // The verification wizard is the banner's destination: it does not repeat it.
  const verifying = pathname === ONBOARDING_PATH;
  const company = client?.tipo_persona === "MORAL";
  // Not in an individual's navigation: the page of their roles in companies.
  const title = verifying
    ? company
      ? t("shell.verify_company")
      : t("shell.verify_identity")
    : (section?.label ?? (pathname === TREASURY_PATH ? t("shell.company_roles") : t("shell.title")));
  // Phones reach the account pages from the Account tab, and go back to it from each.
  const accountHub = pathname === ACCOUNT_TAB_PATH;
  const accountPage = section?.settings === true;

  return (
    <DashboardContext value={context}>
      <StepUpProvider token={context.token} onSessionEnded={endStepUpSession}>
        <SkipLink />
        <Navigation items={nav} />
        {idle.endsAt === null ? null : (
          <IdleWarning
            endsAt={idle.endsAt}
            onStay={() => {
              idle.stay();
              // A request of the person's: the server's own clock restarts too.
              void api.securityPreferences(context.token).catch(() => undefined);
            }}
            onSignOut={signOut}
          />
        )}
        {/* The watchlist and price alerts are the person's: never loaded for a company. */}
        {acting || !MODULOS_PROTOTIPO ? null : <FollowingSync token={context.token} />}
        <div className="lg:pl-60 print:pl-0">
          <DashboardHeader
            title={title}
            client={client}
            realtime={realtime}
            lastUpdated={lastUpdated}
            refreshing={loading}
            onRefresh={() => void refresh()}
            onLogout={signOut}
            securityActive={pathname === SECURITY_PATH}
          />
          {/* Bottom padding below lg: the tab bar (and the phone's home indicator) never covers content. */}
          <main id="contenido" tabIndex={-1} className="mx-auto max-w-7xl space-y-6 px-4 pt-6 pb-[calc(6rem+env(safe-area-inset-bottom))] sm:px-6 lg:pb-10">
            {error && !summary ? (
              <Alert tone="error" title={t("shell.load_failed")}>
                {describeError(error)}{" "}
                <Button variant="ghost" size="sm" onClick={() => void refresh()}>
                  {t("shell.retry")}
                </Button>
              </Alert>
            ) : null}
            {error && summary ? (
              <Alert tone="warning">{t("shell.stale_data")} {describeError(error)}</Alert>
            ) : null}
            {/* While acting, the client on screen is the company's: the person is still the one signed in. */}
            {personId && (acting || (client && !company)) ? (
              <ContextSwitcher token={context.token} personId={personId} acting={acting} />
            ) : null}
            {acting ? <ActingForBanner token={context.token} acting={acting} /> : null}
            {client && kycLocked && !verifying && !acting ? <KycBanner client={client} token={context.token} /> : null}
            {client && !acting && MODULOS_PROTOTIPO ? <PriceTargetNotices key={client.id} clientId={client.id} /> : null}
            {/* Its own key: siblings keyed alike (the notices above) would be duplicated or dropped. */}
            {client && !company && !acting ? (
              <TreasuryInvitations key={`invitations:${client.id}`} token={context.token} />
            ) : null}
            {accountHub ? <AccountLinks items={nav} /> : null}
            {accountPage ? <BackToAccount /> : null}
            {children}
          </main>
        </div>
      </StepUpProvider>
    </DashboardContext>
  );
}
