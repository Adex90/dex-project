"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { BeneficialOwners } from "@/components/company/beneficial-owners";
import { CompanyRecords } from "@/components/company/company-records";
import { PaymentApprovals } from "@/components/company/payment-approvals";
import { Representations } from "@/components/company/representations";
import { CompanyRoles, DelegatedActivity, TreasuryUsers } from "@/components/company/treasury";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { actingFor, startActingFor } from "@/lib/acting-for";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { OperacionDelegada, PapelPropio, VistaActuacion, VistaUsuarios } from "@/lib/api/types";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";

/*
 * Treasury (migrations 0036 and 0037), GET /empresa/usuarios:
 *
 * - a company's session, which neither submits nor approves payments: its
 *   payments that wait for a second person
 *   (`PaymentApprovals`, migration 0038), the people it authorizes in its treasury, each with
 *   their role's badge and a payments operator's limits (`TreasuryUsers`), its
 *   beneficial owners (`BeneficialOwners`) and the log of what each person did
 *   for it from their own sign-in (`DelegatedActivity`). A second tab
 *   (`?tab=records`) has its documents and the change of its legal
 *   representative (`CompanyRecords`, migration 0039);
 * - an individual acting for a company (lib/acting-for.ts): the same views of
 *   that company, editable only with the treasury admin's role;
 * - an individual's own session: the invitations and roles they have in
 *   companies, with "Operate as this company" for an active one
 *   (`CompanyRoles`), and the companies that named them their new legal
 *   representative (`Representations`).
 */
const TABS = [
  { id: "treasury", label: "Treasury" },
  { id: "records", label: "Documents & representative" },
] as const;
type Tab = (typeof TABS)[number]["id"];

function Tabs({ tab }: { tab: Tab }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <nav aria-label="Treasury sections" className="flex gap-1 overflow-x-auto border-b border-border">
      {TABS.map((t) => (
        <button
          key={t.id}
          type="button"
          aria-current={t.id === tab ? "page" : undefined}
          onClick={() => router.replace(t.id === "treasury" ? pathname : `${pathname}?tab=${t.id}`, { scroll: false })}
          className={cx(
            "-mb-px h-11 border-b-2 px-3 text-sm font-medium whitespace-nowrap transition",
            "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
            t.id === tab ? "border-accent text-ink" : "border-transparent text-ink-2 hover:text-ink",
          )}
          data-testid={`treasury-tab-${t.id}`}
        >
          {t.label}
        </button>
      ))}
    </nav>
  );
}

function TreasuryPage() {
  const tab: Tab = useSearchParams().get("tab") === "records" ? "records" : "treasury";
  const router = useRouter();
  const { token, client, kycLocked } = useDashboard();
  const personId = useAuthStore((s) => s.clientId);
  // One object per person: `load` depends on it, and a new one each render would reload without end.
  const acting = useMemo(() => actingFor(personId), [personId]);
  const [view, setView] = useState<VistaUsuarios | null>(null);
  const [role, setRole] = useState<VistaActuacion | null>(null);
  const [operations, setOperations] = useState<OperacionDelegada[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const company = client?.tipo_persona === "MORAL" || acting !== null;

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const roles = await api.treasuryRoles(token, signal);
        setView(roles);
        if (acting) setRole(await api.companyActing(token, signal));
        if (company && roles.empresa) setOperations(await api.companyOperations(token, signal));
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
    [token, endSession, acting, company],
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

  const actAs = (papel: PapelPropio) => {
    if (!personId) return;
    startActingFor({ personId, companyId: papel.empresa.cliente_id, companyName: papel.empresa.razon_social });
    // Every store loads the company's data from scratch.
    window.location.assign("/dashboard");
  };

  if (!view || !client || (acting && !role)) {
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

  const canAdminister = acting ? (role?.permisos.administracion ?? false) : true;

  return (
    <div className="space-y-6" data-testid="treasury-page">
      {loadError ? <Alert tone="warning">Could not refresh your treasury: {loadError}</Alert> : null}
      {company && view.empresa ? <Tabs tab={tab} /> : null}
      {company && view.empresa && tab === "records" ? (
        <CompanyRecords
          token={token}
          verified={view.empresa.estado === "VERIFICADA"}
          canEdit={canAdminister}
          onUnauthorized={endSession}
        />
      ) : company ? (
        <>
          {view.empresa ? (
            <PaymentApprovals
              token={token}
              acting={acting !== null}
              onChange={reload}
              onUnauthorized={endSession}
            />
          ) : null}
          <TreasuryUsers
            token={token}
            client={client}
            view={view}
            onChange={reload}
            onUnauthorized={endSession}
            canAdminister={canAdminister}
          />
          {view.empresa ? (
            <BeneficialOwners token={token} canEdit={canAdminister} onUnauthorized={endSession} />
          ) : null}
          {view.empresa ? <DelegatedActivity operations={operations} /> : null}
        </>
      ) : (
        <>
          <Representations token={token} kycLocked={kycLocked} onUnauthorized={endSession} />
          <CompanyRoles
            token={token}
            client={client}
            kycLocked={kycLocked}
            view={view}
            onChange={reload}
            onUnauthorized={endSession}
            onActAs={actAs}
          />
        </>
      )}
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <TreasuryPage />
    </Suspense>
  );
}
