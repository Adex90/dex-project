"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";

import { LedgerFeed } from "@/components/dashboard/ledger-feed";
import { VaultCard } from "@/components/dashboard/vault-card";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { useStepUp } from "@/components/security/step-up-provider";
import { CardManagement } from "@/components/wealth/card-management";
import { CashYieldSection } from "@/components/wealth/cash-yield-section";
import { CurrencyBalances } from "@/components/wealth/currency-balances";
import { useFxConverter } from "@/components/wealth/fx-converter-drawer";
import { LinkedAccountsSection } from "@/components/wealth/linked-accounts-section";
import { WithdrawSection } from "@/components/wealth/withdraw-section";
import { WithdrawalDrawer, type WithdrawalOutcome } from "@/components/wealth/withdrawal-drawer";
import { useLinkedAccounts } from "@/hooks/use-linked-accounts";
import { actingFor } from "@/lib/acting-for";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { paymentDesk, submittedPayment } from "@/lib/approvals";
import { MODULOS_PROTOTIPO, SHOW_MOCK_PRODUCTS } from "@/lib/config";
import { accountLabel, legalName } from "@/lib/linked-accounts";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { withdrawalCheck } from "@/lib/step-up";
import { parseWithdrawalReceipt } from "@/lib/withdrawal";
import { useAuthStore } from "@/store/auth";
import { useDashboardStore } from "@/store/dashboard";
import { useLinkedAccountsStore } from "@/store/linked-accounts";
import { useVaultStore } from "@/store/vault";
import type { LinkedAccount, WithdrawalRequest } from "@/types/wealth";

const UNREADABLE_RECEIPT =
  "The withdrawal was sent, but its receipt could not be read. Check your account before trying again: retrying this same withdrawal cannot send it twice.";
const INVALID_AMOUNT = "Enter an amount in pesos, with at most two decimals.";

/*
 * Account: the wealth and treasury dashboard, around the IFPE sight account.
 *
 * - Withdraw (components/wealth/withdraw-section.tsx): the fiat off-ramp
 *   (components/wealth/withdrawal-drawer.tsx), by SPEI to a linked bank
 *   account in the client's own name, from the available cash only. Money
 *   leaving needs a fresh "Confirm it's you" (step-up, roadmap item 22).
 * - Linked bank accounts (components/wealth/linked-accounts-section.tsx,
 *   migration 0034): link one by its CLABE (1 cent by SPEI, and the
 *   receiving bank must name the client as its holder), follow the
 *   verification live, unlink one for good. The drawer links too; both read
 *   the same store (hooks/use-linked-accounts.ts keeps it current).
 * - Currencies (components/wealth/currency-balances.tsx): the pesos and the
 *   dollars side by side, the USD/MXN mid rate, and "Convert MXN / USD"
 *   (components/wealth/fx-converter-drawer.tsx, roadmap item 6). Only with
 *   the prototype modules (lib/prototype.ts).
 * - Off (SHOW_MOCK_PRODUCTS, lib/config.ts): the Sovereign Yield counter
 *   (cash-yield-section.tsx, which then holds Withdraw instead) and the debit
 *   card (card-management.tsx). Both are mocks.
 * - The account itself (balance, CLABE, deposits) and its ledger, as before.
 *
 * Layout: one column on phones (withdraw, currencies, account, linked
 * accounts, ledger); from xl, the currencies, the account and the linked
 * accounts in two thirds, withdraw in the third beside them, and the ledger
 * across the full width (a wide table, 760 px at least).
 */
export default function AccountPage() {
  const router = useRouter();
  const { token, client, kycLocked, refresh } = useDashboard();
  const guard = useStepUp();
  const { refresh: refreshAccounts, link: linkAccount, retire: retireAccount } = useLinkedAccounts(token);
  const linked = useLinkedAccountsStore((s) => s.data);
  const linkedStatus = useLinkedAccountsStore((s) => s.status);
  const linkedError = useLinkedAccountsStore((s) => s.error);
  const personId = useAuthStore((s) => s.clientId);
  const desk = paymentDesk(client?.tipo_persona, actingFor(personId) !== null);
  const companySignIn = desk === "company-sign-in";
  const holderName = client ? legalName(client) : null;
  const [withdrawing, setWithdrawing] = useState(false);
  const fx = useFxConverter();
  const cash = useVaultStore((s) => s.balance?.available_cash ?? null);
  const held = useVaultStore((s) => s.balance?.held_cash ?? "0");
  const summary = useDashboardStore((s) => s.summary);
  const movements = useDashboardStore((s) => s.movements);
  const hasMore = useDashboardStore((s) => s.hasMoreMovements);
  const loading = useDashboardStore((s) => s.loading);
  const loadingMore = useDashboardStore((s) => s.loadingMore);
  const loadMore = useDashboardStore((s) => s.loadMoreMovements);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const reloadAccounts = useCallback(() => void refreshAccounts(), [refreshAccounts]);

  const withdraw = useCallback(
    async (request: WithdrawalRequest, account: LinkedAccount): Promise<WithdrawalOutcome> => {
      let body: unknown;
      try {
        // Without a fresh check the server sends nothing (403): confirm, then the same request again.
        body = await guard(() => api.withdraw(token, request), withdrawalCheck(request.amount, accountLabel(account)));
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        // The drawer validates the amount before sending: a 400 means it did not travel in the API's format.
        if (error instanceof ApiError && error.code === "VALIDACION") throw new Error(INVALID_AMOUNT);
        throw error;
      }
      // A company's withdrawal waits for a second person (202): nothing left yet.
      const approval = submittedPayment(body);
      if (approval) return { approval };
      // Any other 2xx means the money left: never claim a failure that may be false.
      const parsed = parseWithdrawalReceipt(body);
      if (!parsed || parsed.withdrawal.linked_account.id !== request.linked_account_id) {
        throw new Error(UNREADABLE_RECEIPT);
      }
      // The vault's socket brings the new balance; the ledger and the summary follow.
      void refresh();
      return { withdrawal: parsed.withdrawal };
    },
    [token, endSession, refresh, guard],
  );

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:gap-6 xl:grid-cols-3">
        {SHOW_MOCK_PRODUCTS ? (
          <>
            <CashYieldSection
              className="min-w-0 xl:col-span-2"
              onWithdraw={() => setWithdrawing(true)}
              withdrawLocked={kycLocked}
              companySignIn={companySignIn}
            />
            {/* self-start: as tall as its content, not stretched beside the two sections it spans. */}
            <CardManagement className="min-w-0 xl:col-start-3 xl:row-span-2 xl:row-start-1 xl:self-start" />
          </>
        ) : (
          <WithdrawSection
            className="min-w-0 xl:col-start-3 xl:row-start-1 xl:self-start"
            onWithdraw={() => setWithdrawing(true)}
            locked={kycLocked}
            companySignIn={companySignIn}
          />
        )}
        {MODULOS_PROTOTIPO ? (
          <CurrencyBalances className="min-w-0 xl:col-span-2" onConvert={() => fx.open()} locked={kycLocked} />
        ) : null}
        <div className="min-w-0 xl:col-span-2">
          <VaultCard
            account={summary?.boveda ?? null}
            reserve={summary?.reserva ?? null}
            token={token}
            kycLocked={kycLocked}
            onChanged={refresh}
          />
        </div>
        <LinkedAccountsSection
          className="min-w-0 xl:col-span-2"
          data={linked}
          status={linkedStatus}
          error={linkedError}
          onRetry={reloadAccounts}
          onLink={linkAccount}
          onRetire={retireAccount}
          locked={kycLocked}
          holderName={holderName}
        />
      </div>
      <div className="min-w-0">
        <LedgerFeed
          movements={movements}
          accountId={summary?.boveda?.id ?? null}
          loading={loading}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={() => void loadMore(token)}
        />
      </div>
      <WithdrawalDrawer
        open={withdrawing && cash !== null && !companySignIn}
        onClose={() => setWithdrawing(false)}
        cash={cash ?? "0"}
        held={held}
        linked={linked}
        linkedStatus={linkedStatus}
        linkedError={linkedError}
        onReload={reloadAccounts}
        onLink={linkAccount}
        holderName={holderName}
        onConfirm={withdraw}
        needsApproval={desk === "company"}
      />
      {MODULOS_PROTOTIPO ? fx.drawer : null}
    </div>
  );
}
