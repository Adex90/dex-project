"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { EmpresaEnRevision } from "@/lib/api/types";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { AclaracionEnCola, ExpedienteEnRevision, PagoCapturado } from "@/types/operations";

/** How often the console reloads the queues while its tab is visible. */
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
  /** SPEI payments entered by hand, the ones waiting for another operator first; null until the first answer. */
  captures: PagoCapturado[] | null;
  /** Date.now() of the last load where every queue answered. */
  lastUpdated: number | null;
  loading: boolean;
  /** The last failure (null once every queue answers again). */
  error: unknown;
  /** A read the person asked for is under way; scheduled polls show nothing. */
  refreshing: boolean;
  /** Loads the queues now (after an action, or the Refresh button). */
  refresh: () => void;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * The four queues of the operations console, loaded together and reloaded
 * every OPS_POLL_MS (doubling up to two minutes while the API fails; paused
 * while the tab is hidden). A refused session (401, or a staff session
 * without two-step verification) ends it and goes to the sign-in page.
 */
export function useOpsQueues(token: string | null): OpsQueues {
  const router = useRouter();
  const [kyc, setKyc] = useState<ExpedienteEnRevision[] | null>(null);
  const [clarifications, setClarifications] = useState<AclaracionEnCola[] | null>(null);
  const [companies, setCompanies] = useState<EmpresaEnRevision[] | null>(null);
  const [captures, setCaptures] = useState<PagoCapturado[] | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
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
      const [files, cases, records, entered] = await Promise.allSettled([
        api.opsKycQueue(auth, current.signal),
        api.opsClarifications(auth, current.signal),
        api.opsCompanyQueue(auth, current.signal),
        api.opsCaptures(auth, current.signal),
      ]);
      // A newer load (or the unmount) took over.
      if (!alive || controller !== current) return;
      controller = null;
      if (files.status === "fulfilled") setKyc(files.value);
      if (cases.status === "fulfilled") setClarifications(cases.value);
      if (records.status === "fulfilled") setCompanies(records.value);
      if (entered.status === "fulfilled") setCaptures(entered.value);
      const failure = [files, cases, records, entered].find(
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
      setRefreshing(false);
      schedule();
    }

    const onVisibility = () => {
      if (!document.hidden && alive && controller === null) void load();
    };

    refreshRef.current = () => {
      setRefreshing(true);
      void load();
    };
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

  return { kyc, clarifications, companies, captures, lastUpdated, loading, refreshing, error, refresh };
}
