"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";

import { useStepUp } from "@/components/security/step-up-provider";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { clabeInstitution } from "@/lib/clabe";
import { accountLabel, isInFlight, parseLinkReceipt, parseRetiredAccount } from "@/lib/linked-accounts";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { linkAccountCheck, unlinkAccountCheck } from "@/lib/step-up";
import { useAuthStore } from "@/store/auth";
import { POLL_MS, useLinkedAccountsStore } from "@/store/linked-accounts";
import { useVaultStore } from "@/store/vault";
import type { ClabeVerification, LinkedAccount, RetiredAccount } from "@/types/wealth";

const INVALID_CLABE = "Check the CLABE: it must be the 18 digits of a bank account in your name.";
const UNREADABLE_LINK =
  "The verification started, but its answer could not be read. It shows in your linked accounts as the bank answers.";
const UNREADABLE_RETIRE = "The account was unlinked, but the answer could not be read. Your accounts were refreshed.";

export interface LinkedAccountsControls {
  /** Loads the accounts again; a failure keeps what is on screen. */
  refresh: () => Promise<void>;
  /**
   * Starts verifying `clabe` (18 digits, already checked): it may first ask
   * the person to confirm it's them (step-up). Resolves with the verification,
   * or rejects with the error to show.
   */
  link: (clabe: string) => Promise<ClabeVerification>;
  /** Unlinks `account` for good, after the same check. */
  retire: (account: LinkedAccount) => Promise<RetiredAccount>;
}

/**
 * The Account page's linked bank accounts (store/linked-accounts.ts), kept
 * current: loaded on arrival, again whenever the vault's version rises (each
 * step of a verification moves it), and every few seconds while a
 * verification is in flight and the tab is in view, in case the WebSocket is
 * down. One per page: the section and the Withdrawal Drawer read the store.
 */
export function useLinkedAccounts(token: string): LinkedAccountsControls {
  const router = useRouter();
  const guard = useStepUp();
  const inFlight = useLinkedAccountsStore((s) => s.data?.verifications.some(isInFlight) ?? false);
  // The vault's version (the WebSocket's `seq`): it rises only when the account changes.
  const vaultSeq = useVaultStore((s) => s.lastSeq);
  const seenSeq = useRef(vaultSeq);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const refresh = useCallback(async () => {
    try {
      await useLinkedAccountsStore.getState().load((signal) => api.linkedAccounts(token, signal));
    } catch (error) {
      // Anything else stays on screen, or shows as the section's error.
      if (error instanceof ApiError && error.isUnauthorized) endSession();
    }
  }, [token, endSession]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The first version the socket delivers is only the baseline, and a resync repeats it.
  useEffect(() => {
    if (vaultSeq === null) return;
    const before = seenSeq.current;
    seenSeq.current = vaultSeq;
    if (before !== null && vaultSeq > before) void refresh();
  }, [vaultSeq, refresh]);

  useEffect(() => {
    if (!inFlight) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [inFlight, refresh]);

  const link = useCallback(
    async (clabe: string): Promise<ClabeVerification> => {
      const institution = clabeInstitution(clabe);
      const label = accountLabel({
        bank_code: institution?.code ?? clabe.slice(0, 3),
        bank_name: institution?.name ?? null,
        clabe_last4: clabe.slice(-4),
      });
      let body: unknown;
      try {
        // Without a fresh check the server sends nothing (403): confirm, then the same request again.
        body = await guard(() => api.linkAccount(token, { clabe }), linkAccountCheck(label));
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        // The form checks the CLABE first: a 400 means it did not travel as one.
        if (error instanceof ApiError && error.code === "VALIDACION") throw new Error(INVALID_CLABE);
        throw error;
      }
      const parsed = parseLinkReceipt(body);
      if (!parsed) {
        void refresh();
        throw new Error(UNREADABLE_LINK);
      }
      useLinkedAccountsStore.getState().applyVerification(parsed.verification);
      void refresh();
      return parsed.verification;
    },
    [token, guard, endSession, refresh],
  );

  const retire = useCallback(
    async (account: LinkedAccount): Promise<RetiredAccount> => {
      let body: unknown;
      try {
        body = await guard(() => api.retireLinkedAccount(token, account.id), unlinkAccountCheck(accountLabel(account)));
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        // Already gone (unlinked elsewhere): the list catches up.
        if (error instanceof ApiError && error.status === 404) void refresh();
        throw error;
      }
      const parsed = parseRetiredAccount(body);
      if (!parsed || parsed.account.id !== account.id) {
        void refresh();
        throw new Error(UNREADABLE_RETIRE);
      }
      useLinkedAccountsStore.getState().applyRetired(parsed);
      void refresh();
      return parsed;
    },
    [token, guard, endSession, refresh],
  );

  return useMemo(() => ({ refresh, link, retire }), [refresh, link, retire]);
}
