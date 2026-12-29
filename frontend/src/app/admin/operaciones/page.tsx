"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { RefreshCw } from "lucide-react";

import { useNow } from "@/components/admin/aml/parts";
import { ClarificationDrawer } from "@/components/admin/ops/clarification-drawer";
import { ClaimsDesk } from "@/components/admin/ops/claims-desk";
import { ClarificationsDesk } from "@/components/admin/ops/clarifications-desk";
import { CompanyCaseDrawer } from "@/components/admin/ops/company-case-drawer";
import { CompanyQueue } from "@/components/admin/ops/company-queue";
import { FactorRemovals } from "@/components/admin/ops/factor-removals";
import { GoldCustodyDesk } from "@/components/admin/ops/gold-custody-desk";
import { KycCaseDrawer } from "@/components/admin/ops/kyc-case-drawer";
import { KycQueue } from "@/components/admin/ops/kyc-queue";
import { NotesDesk } from "@/components/admin/ops/notes-desk";
import { RepresentativeDesk } from "@/components/admin/ops/representative-desk";
import { opsMessage } from "@/components/admin/ops/use-ops-submit";
import { Alert, Button, Card, Skeleton, cx } from "@/components/ui/primitives";
import { useOpsQueues } from "@/hooks/use-ops-queues";
import { useSession } from "@/hooks/use-session";
import type { Uuid } from "@/lib/api/types";
import { formatMexicoCity } from "@/lib/aml";
import { deskSummary } from "@/lib/operations";

type OpsTab = "kyc" | "empresas" | "aclaraciones" | "oro" | "factores";

const TABS: { id: OpsTab; label: string }[] = [
  { id: "kyc", label: "KYC & PEP reviews" },
  { id: "empresas", label: "Corporate KYC (Personas Morales)" },
  { id: "aclaraciones", label: "SPEI clarifications" },
  { id: "oro", label: "Gold custody" },
  { id: "factores", label: "Lost sign-in factors" },
];

function parseTab(value: string | null): OpsTab {
  return TABS.some((t) => t.id === value) ? (value as OpsTab) : "kyc";
}

/** How long a page-level confirmation stays on screen. */
const NOTICE_MS = 8000;

function TabList({
  tab,
  onSelect,
  badges,
}: {
  tab: OpsTab;
  onSelect: (tab: OpsTab) => void;
  badges: Partial<Record<OpsTab, number>>;
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  // Arrow keys move between tabs (WAI-ARIA tabs pattern, automatic activation).
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(index + step + TABS.length) % TABS.length]!;
    onSelect(next.id);
    refs.current[next.id]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Operations queues"
      className="flex gap-1 overflow-x-auto border-b border-border px-3 sm:px-4"
    >
      {TABS.map((t, i) => {
        const selected = t.id === tab;
        const badge = badges[t.id];
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            type="button"
            role="tab"
            id={`ops-tab-${t.id}`}
            aria-selected={selected}
            aria-controls={`ops-panel-${t.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(t.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cx(
              "-mb-px inline-flex h-11 items-center gap-2 border-b-2 px-3 text-sm font-medium whitespace-nowrap transition",
              "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
              selected ? "border-accent text-ink" : "border-transparent text-ink-2 hover:text-ink",
            )}
            data-testid={`ops-tab-${t.id}`}
          >
            {t.label}
            {badge ? (
              <span className="bg-accent px-1.5 py-0.5 text-[10px] leading-none font-semibold text-accent-ink tabular-nums">
                {badge}
                <span className="sr-only"> waiting</span>
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function TabPanel({ id, tab, children }: { id: OpsTab; tab: OpsTab; children: ReactNode }) {
  if (id !== tab) return null;
  return (
    <div role="tabpanel" id={`ops-panel-${id}`} aria-labelledby={`ops-tab-${id}`}>
      {children}
    </div>
  );
}

function Tile({
  label,
  value,
  tone = "neutral",
  testId,
}: {
  label: string;
  value: number | null;
  tone?: "neutral" | "warning" | "danger";
  testId: string;
}) {
  return (
    <div className="min-w-0 border border-border bg-surface px-4 py-3">
      <dt className="text-[11px] font-semibold tracking-[0.12em] text-muted uppercase">{label}</dt>
      <dd
        className={cx(
          "mt-1 text-2xl font-semibold tabular-nums",
          value && tone === "danger" ? "text-danger" : value && tone === "warning" ? "text-warning" : "text-ink",
        )}
        data-testid={testId}
      >
        {value ?? "—"}
      </dd>
    </div>
  );
}

/**
 * The operations console (/admin/operaciones): the KYC review queue (files the
 * provider sent to human review, with the client's PEP declaration), the
 * corporate KYC queue (company records with their deed, legal representative
 * and beneficial owners, and the changes of legal representative, which two
 * operators approve), the SPEI clarifications desk (45-day answers) with the
 * claims for deposits that never arrived and the notes waiting for a second
 * operator, the gold in custody (trusts, bars and attestations, changed by two
 * operators) and the removal of the sign-in factors a client lost (two
 * operators and 24 hours).
 * The tab and the open record live in the URL
 * (`?tab=&expediente=&empresa=&aclaracion=&reclamo=&fideicomiso=`) so any view is deep-linkable.
 * Operators never see the compliance determination here: no risk level set by
 * compliance, no alerts, no restrictions.
 */
function OperationsConsole() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { token } = useSession();
  const now = useNow();
  const queues = useOpsQueues(token);
  const { refresh } = queues;
  const [notice, setNotice] = useState<string | null>(null);

  const tab = parseTab(params.get("tab"));
  const expediente = params.get("expediente");
  const aclaracion = params.get("aclaracion");
  const empresa = params.get("empresa");

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(id);
  }, [notice]);

  const updateQuery = useCallback(
    (changes: Record<string, string | null | undefined>) => {
      const next = new URLSearchParams(params.toString());
      for (const [key, value] of Object.entries(changes)) {
        if (value === null || value === undefined || value === "") next.delete(key);
        else next.set(key, value);
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [params, pathname, router],
  );

  const selectTab = (t: OpsTab) => updateQuery({ tab: t === "kyc" ? null : t });
  const openFile = (id: Uuid) => updateQuery({ expediente: id, aclaracion: null, empresa: null });
  const openClarification = (id: Uuid) => updateQuery({ aclaracion: id, expediente: null, empresa: null });
  const openCompany = (id: Uuid) => updateQuery({ empresa: id, expediente: null, aclaracion: null });

  const summary = useMemo(
    () => (queues.clarifications ? deskSummary(queues.clarifications, now) : null),
    [queues.clarifications, now],
  );
  const pepCount = queues.kyc ? queues.kyc.filter((r) => r.declara_pep === true).length : null;

  if (!token) return null;
  const nothingLoaded = queues.kyc === null && queues.clarifications === null && queues.companies === null;

  return (
    <main className="mx-auto max-w-[96rem] space-y-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-ink">Operations</h1>
          <p className="text-xs text-muted">
            KYC reviews of individuals and companies, SPEI clarifications and gold custody. Times are Mexico City.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted">
          {queues.lastUpdated ? (
            <span aria-live="polite">
              Updated {formatMexicoCity(new Date(queues.lastUpdated).toISOString(), "time")}
            </span>
          ) : null}
          <Button variant="secondary" size="sm" onClick={refresh} loading={queues.loading} data-testid="ops-refresh">
            {queues.loading ? null : <RefreshCw className="size-3.5" aria-hidden />}
            Refresh
          </Button>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7" aria-label="Queues at a glance">
        <Tile label="Files in review" value={queues.kyc?.length ?? null} testId="ops-stat-kyc" />
        <Tile label="Declared PEP" value={pepCount} tone="warning" testId="ops-stat-pep" />
        <Tile label="Company records" value={queues.companies?.length ?? null} testId="ops-stat-companies" />
        <Tile label="Clarifications open" value={summary?.open ?? null} testId="ops-stat-open" />
        <Tile label="In review" value={summary?.inReview ?? null} testId="ops-stat-in-review" />
        <Tile label="Due within 7 days" value={summary?.dueSoon ?? null} tone="warning" testId="ops-stat-due-soon" />
        <Tile label="Overdue" value={summary?.overdue ?? null} tone="danger" testId="ops-stat-overdue" />
      </dl>

      {notice ? (
        <Alert tone="success">
          <span data-testid="ops-notice">{notice}</span>
        </Alert>
      ) : null}
      {queues.error && nothingLoaded && !queues.loading ? (
        <Alert tone="error" title="Could not load the queues">
          {opsMessage(queues.error)}{" "}
          <Button variant="ghost" size="sm" onClick={refresh}>
            Retry
          </Button>
        </Alert>
      ) : null}
      {queues.error && !nothingLoaded ? (
        <Alert tone="warning">Showing the last data received. {opsMessage(queues.error)}</Alert>
      ) : null}

      <Card className="overflow-hidden">
        <TabList
          tab={tab}
          onSelect={selectTab}
          badges={{
            kyc: queues.kyc?.length,
            empresas: (queues.companies?.length ?? 0) + (queues.representatives?.length ?? 0),
            aclaraciones: summary
              ? summary.open + summary.inReview + (queues.claims?.length ?? 0) + (queues.notes?.length ?? 0)
              : undefined,
          }}
        />
        <TabPanel id="kyc" tab={tab}>
          <KycQueue rows={queues.kyc} selectedId={expediente} onOpen={openFile} now={now} />
        </TabPanel>
        <TabPanel id="empresas" tab={tab}>
          {queues.representatives ? (
            <RepresentativeDesk rows={queues.representatives} token={token} onChanged={refresh} />
          ) : null}
          <CompanyQueue rows={queues.companies} selectedId={empresa} onOpen={openCompany} now={now} />
        </TabPanel>
        <TabPanel id="aclaraciones" tab={tab}>
          {queues.notes ? <NotesDesk rows={queues.notes} token={token} onChanged={refresh} /> : null}
          <ClarificationsDesk
            rows={queues.clarifications}
            selectedId={aclaracion}
            onOpen={openClarification}
            now={now}
          />
          <ClaimsDesk
            rows={queues.claims}
            token={token}
            selectedId={params.get("reclamo")}
            onSelect={(id) => updateQuery({ reclamo: id })}
            onChanged={refresh}
          />
        </TabPanel>
        <TabPanel id="factores" tab={tab}>
          <FactorRemovals token={token} />
        </TabPanel>
        <TabPanel id="oro" tab={tab}>
          <GoldCustodyDesk
            token={token}
            version={queues.lastUpdated}
            selectedId={params.get("fideicomiso")}
            onSelect={(id) => updateQuery({ fideicomiso: id })}
          />
        </TabPanel>
      </Card>

      {expediente ? (
        <KycCaseDrawer
          key={expediente}
          clienteId={expediente}
          token={token}
          onClose={() => updateQuery({ expediente: null })}
          onDecided={(message) => {
            setNotice(message);
            refresh();
            updateQuery({ expediente: null });
          }}
          onQueueStale={refresh}
        />
      ) : null}

      {empresa ? (
        <CompanyCaseDrawer
          key={empresa}
          clienteId={empresa}
          token={token}
          onClose={() => updateQuery({ empresa: null })}
          onDecided={(message) => {
            setNotice(message);
            refresh();
            updateQuery({ empresa: null });
          }}
          onQueueStale={refresh}
        />
      ) : null}

      {aclaracion ? (
        <ClarificationDrawer
          key={aclaracion}
          id={aclaracion}
          token={token}
          now={now}
          onClose={() => updateQuery({ aclaracion: null })}
          onChanged={(message, close) => {
            refresh();
            // A change that keeps the drawer open (starting the review) is confirmed inside it.
            if (!close) return;
            setNotice(message);
            updateQuery({ aclaracion: null });
          }}
          onQueueStale={refresh}
        />
      ) : null}
    </main>
  );
}

export default function OperationsConsolePage() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto max-w-[96rem] space-y-5 px-4 py-6 sm:px-6" aria-busy="true">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-96 w-full" />
        </main>
      }
    >
      <OperationsConsole />
    </Suspense>
  );
}
