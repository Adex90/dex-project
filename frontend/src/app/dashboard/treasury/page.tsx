"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { CompanyRoles, TreasuryUsers } from "@/components/company/treasury";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { Alert, Button, Skeleton } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { VistaUsuarios } from "@/lib/api/types";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";

/*
 * Treasury (migration 0036), GET /empresa/usuarios: for a company's session,
 * the people it authorizes in its treasury (components/company/treasury.tsx,
 * `TreasuryUsers`); for an individual's, the invitations and roles it has in
 * companies (`CompanyRoles`). A company reaches it from the navigation; an
 * individual from the notice of a waiting invitation.
 */
export default function TreasuryPage() {
  const router = useRouter();
  const { token, client, kycLocked } = useDashboard();
  const [view, setView] = useState<VistaUsuarios | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setView(await api.treasuryRoles(token, signal));
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          endSession();
          return;
        }
        setLoadError(describeError(error));
      }
    },
    [token, endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const retry = async () => {
    setRetrying(true);
    try {
      await load();
    } finally {
      setRetrying(false);
    }
  };

  const reload = useCallback(() => load(), [load]);

  if (!view || !client) {
    return (
      <div className="space-y-6" data-testid="treasury-page">
        {loadError ? (
          <Alert tone="error" title="Could not load your treasury">
            {loadError}{" "}
            <Button variant="ghost" size="sm" onClick={() => void retry()} loading={retrying}>
              Retry
            </Button>
          </Alert>
        ) : (
          <div className="grid gap-6 xl:grid-cols-3" aria-busy="true">
            <span className="sr-only">Loading your treasury…</span>
            <Skeleton className="h-96 xl:col-span-2" />
            <Skeleton className="h-64" />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="treasury-page">
      {loadError ? <Alert tone="warning">Could not refresh your treasury: {loadError}</Alert> : null}
      {client.tipo_persona === "MORAL" ? (
        <TreasuryUsers token={token} client={client} view={view} onChange={reload} onUnauthorized={endSession} />
      ) : (
        <CompanyRoles
          token={token}
          client={client}
          kycLocked={kycLocked}
          view={view}
          onChange={reload}
          onUnauthorized={endSession}
        />
      )}
    </div>
  );
}
