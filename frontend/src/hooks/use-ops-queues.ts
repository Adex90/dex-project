"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { EmpresaEnRevision } from "@/lib/api/types";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { AclaracionEnCola, ExpedienteEnRevision, NotaPorAprobar, ReclamoDeposito } from "@/types/operations";
import type { RepresentativeChange } from "@/types/representative";

/** How often the console reloads its queues while its tab is visible. */
export const OPS_POLL_MS = 30_000;
/** The longest wait between attempts while the API keeps failing. */
const OPS_MAX_BACKOFF_MS = 120_000;

export interface OpsQueues {
  /** KYC files in review, oldest submission first; null until the first answer. */
  kyc: ExpedienteEnRevision[] | null;
  /** Open and in-review SPEI clarifications, oldest first; null until the first answer. */
  clarifications: AclaracionEnCola[] | null;
  /** Company records in review (personas morales), oldest submission first; null until the first answer. */
  companies: EmpresaEnRevision[] | null;
  /** Changes of legal representative to review or approve, oldest first; null until the first answer. */
  representatives: RepresentativeChange[] | null;
  /** Claims for deposits that never arrived, oldest first; null until the first answer. */
  claims: ReclamoDeposito[] | null;
  /** Notes in an operator's own words that wait for another one; null until the first answer. */
  notes: NotaPorAprobar[] | null;
  /** Date.now() of the last load where all queues answered. */
  lastUpdated: number | null;
  loading: boolean;
  /** The last failure (null once every queue answers again). */
  error: unknown;
  /** Loads the queues now (after an action, or the Refresh button). */
  refresh: () => void;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * The queues of the operations console, loaded together and reloaded
 * every OPS_POLL_MS (doubling up to two minutes while the API fails; paused
 * while the tab is hidden). A refused session (401, or a staff session
 * without two-step verification) ends it and goes to the sign-in page.
 */
export function useOpsQueues(token: string | null): OpsQueues {
  const router = useRouter();
  const [kyc, setKyc] = useState<ExpedienteEnRevision[] | null>(null);
  const [clarifications, setClarifications] = useState<AclaracionEnCola[] | null>(null);
  const [companies, setCompanies] = useState<EmpresaEnRevision[] | null>(null);
  const [representatives, setRepresentatives] = useState<RepresentativeChange[] | null>(null);
  const [claims, setClaims] = useState<ReclamoDeposito[] | null>(null);
  const [notes, setNotes] = useState<NotaPorAprobar[] | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const refreshRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!token) return;
    const auth: string = token;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let failures = 0;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      clearTimer();
      timer = setTimeout(() => void load(), Math.min(OPS_POLL_MS * 2 ** failures, OPS_MAX_BACKOFF_MS));
    };

    async function load() {
      if (!alive) return;
      clearTimer();
      // Hidden tab: wait for it to be visible again (onVisibility loads at once).
      if (document.hidden) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      setLoading(true);
      const [files, cases, records, changes, deposits, drafts] = await Promise.allSettled([
        api.opsKycQueue(auth, current.signal),
        api.opsClarifications(auth, current.signal),
        api.opsCompanyQueue(auth, current.signal),
        api.opsRepresentatives(auth, current.signal),
        api.opsDepositClaims(auth, current.signal),
        api.opsPendingNotes(auth, current.signal),
      ]);
      // A newer load (or the unmount) took over.
      if (!alive || controller !== current) return;
      controller = null;
      if (files.status === "fulfilled") setKyc(files.value);
      if (cases.status === "fulfilled") setClarifications(cases.value);
      if (records.status === "fulfilled") setCompanies(records.value);
      if (changes.status === "fulfilled") setRepresentatives(changes.value);
      if (deposits.status === "fulfilled") setClaims(deposits.value);
      if (drafts.status === "fulfilled") setNotes(drafts.value);
      const failure = [files, cases, records, changes, deposits, drafts].find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      if (failure && !isAbort(failure.reason)) {
        if (failure.reason instanceof ApiError && failure.reason.isUnauthorized) {
          alive = false;
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        failures += 1;
        setError(failure.reason);
      } else if (!failure) {
        failures = 0;
        setError(null);
        setLastUpdated(Date.now());
      }
      setLoading(false);
      schedule();
    }

    const onVisibility = () => {
      if (!document.hidden && alive && controller === null) void load();
    };

    refreshRef.current = () => void load();
    document.addEventListener("visibilitychange", onVisibility);
    void load();

    return () => {
      alive = false;
      controller?.abort();
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
      refreshRef.current = () => undefined;
    };
  }, [token, router]);

  const refresh = useCallback(() => refreshRef.current(), []);

  return { kyc, clarifications, companies, representatives, claims, notes, lastUpdated, loading, error, refresh };
}
