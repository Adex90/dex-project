"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { RefreshCw } from "lucide-react";

import { useNow } from "@/components/admin/aml/parts";
import { CapturedPaymentsDesk } from "@/components/admin/ops/captured-payments-desk";
import { ClarificationDrawer } from "@/components/admin/ops/clarification-drawer";
import { ClarificationsDesk } from "@/components/admin/ops/clarifications-desk";
import { CompanyCaseDrawer } from "@/components/admin/ops/company-case-drawer";
import { CompanyQueue } from "@/components/admin/ops/company-queue";
import { GoldCustodyDesk } from "@/components/admin/ops/gold-custody-desk";
import { KycCaseDrawer } from "@/components/admin/ops/kyc-case-drawer";
import { KycQueue } from "@/components/admin/ops/kyc-queue";
import { opsMessage } from "@/components/admin/ops/use-ops-submit";
import { Alert, Button, Card, Skeleton, cx } from "@/components/ui/primitives";
import { useOpsQueues } from "@/hooks/use-ops-queues";
import { useSession } from "@/hooks/use-session";
import type { Uuid } from "@/lib/api/types";
import { formatMexicoCity } from "@/lib/aml";
import { captureSummary } from "@/lib/captured-payments";
import { deskSummary } from "@/lib/operations";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

type OpsTab = "kyc" | "empresas" | "aclaraciones" | "pagos" | "oro";

const TABS: { id: OpsTab; label: string }[] = [
  { id: "kyc", label: t("ops.kyc_pep_reviews") },
  { id: "empresas", label: t("ops.corporate_kyc_personas_morales") },
  { id: "aclaraciones", label: t("ops.spei_clarifications") },
  { id: "pagos", label: t("ops.cap_tab") },
  { id: "oro", label: t("ops.gold_custody") },
];

function parseTab(value: string | null): OpsTab {
  return value === "aclaraciones" || value === "empresas" || value === "pagos" || value === "oro" ? value : "kyc";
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
      aria-label={t("ops.operations_queues")}
      className="flex gap-1 overflow-x-auto border-b border-border px-3 sm:px-4"
    >
      {TABS.map((entry, i) => {
        const selected = entry.id === tab;
        const badge = badges[entry.id];
        return (
          <button
            key={entry.id}
            ref={(el) => {
              refs.current[entry.id] = el;
            }}
            type="button"
            role="tab"
            id={`ops-tab-${entry.id}`}
            aria-selected={selected}
            aria-controls={`ops-panel-${entry.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(entry.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cx(
              "-mb-px inline-flex h-11 items-center gap-2 border-b-2 px-3 text-sm font-medium whitespace-nowrap transition",
              "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
              selected ? "border-accent text-ink" : "border-transparent text-ink-2 hover:text-ink",
            )}
            data-testid={`ops-tab-${entry.id}`}
          >
            {entry.label}
            {badge ? (
              <span className="bg-accent px-1.5 py-0.5 text-[10px] leading-none font-semibold text-accent-ink tabular-nums">
                {badge}
                <span className="sr-only">{" "}{t("ops.waiting")}</span>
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
 * and beneficial owners), the SPEI clarifications desk (45-day answers), the
 * SPEI payments entered by hand (another operator approves each one) and the
 * gold in custody (trusts, bars and attestations).
 * The tab and the open record live in the URL
 * (`?tab=&expediente=&empresa=&aclaracion=&fideicomiso=`) so any view is deep-linkable.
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

  const selectTab = (entry: OpsTab) => updateQuery({ tab: entry === "kyc" ? null : entry });
  const openFile = (id: Uuid) => updateQuery({ expediente: id, aclaracion: null, empresa: null });
  const openClarification = (id: Uuid) => updateQuery({ aclaracion: id, expediente: null, empresa: null });
  const openCompany = (id: Uuid) => updateQuery({ empresa: id, expediente: null, aclaracion: null });

  const summary = useMemo(
    () => (queues.clarifications ? deskSummary(queues.clarifications, now) : null),
    [queues.clarifications, now],
  );
  const pepCount = queues.kyc ? queues.kyc.filter((r) => r.declara_pep === true).length : null;

  if (!token) return null;
  const nothingLoaded = queues.kyc === null && queues.clarifications === null && queues.companies === null && queues.captures === null;

  return (
    <main className="mx-auto max-w-[96rem] space-y-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-ink">{t("ops.operations")}</h1>
          <p className="text-xs text-muted">
            {t("ops.kyc_reviews_of_individuals_and_companies")}
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted">
          {queues.lastUpdated ? (
            <span aria-live="polite">
              {tx("ops.updated", { toISOString: formatMexicoCity(new Date(queues.lastUpdated).toISOString(), "time") })}
            </span>
          ) : null}
          <Button variant="secondary" size="sm" onClick={refresh} loading={queues.loading} data-testid="ops-refresh">
            {queues.loading ? null : <RefreshCw className="size-3.5" aria-hidden />}
            {t("ops.refresh")}
          </Button>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7" aria-label={t("ops.queues_at_a_glance")}>
        <Tile label={t("ops.files_in_review")} value={queues.kyc?.length ?? null} testId="ops-stat-kyc" />
        <Tile label={t("ops.declared_pep")} value={pepCount} tone="warning" testId="ops-stat-pep" />
        <Tile label={t("ops.company_records")} value={queues.companies?.length ?? null} testId="ops-stat-companies" />
        <Tile label={t("ops.clarifications_open")} value={summary?.open ?? null} testId="ops-stat-open" />
        <Tile label={t("ops.in_review")} value={summary?.inReview ?? null} testId="ops-stat-in-review" />
        <Tile label={t("ops.due_within_7_days")} value={summary?.dueSoon ?? null} tone="warning" testId="ops-stat-due-soon" />
        <Tile label={t("ops.overdue")} value={summary?.overdue ?? null} tone="danger" testId="ops-stat-overdue" />
      </dl>

      {notice ? (
        <Alert tone="success">
          <span data-testid="ops-notice">{notice}</span>
        </Alert>
      ) : null}
      {queues.error && nothingLoaded && !queues.loading ? (
        <Alert tone="error" title={t("ops.could_not_load_the_queues")}>
          {opsMessage(queues.error)}{" "}
          <Button variant="ghost" size="sm" onClick={refresh}>
            {t("ops.retry")}
          </Button>
        </Alert>
      ) : null}
      {queues.error && !nothingLoaded ? (
        <Alert tone="warning">{tx("ops.showing_the_last_data_received", { error: opsMessage(queues.error) })}</Alert>
      ) : null}

      <Card className="overflow-hidden">
        <TabList
          tab={tab}
          onSelect={selectTab}
          badges={{
            kyc: queues.kyc?.length,
            empresas: queues.companies?.length,
            aclaraciones: summary ? summary.open + summary.inReview : undefined,
            pagos: queues.captures ? captureSummary(queues.captures).pending : undefined,
          }}
        />
        <TabPanel id="kyc" tab={tab}>
          <KycQueue rows={queues.kyc} selectedId={expediente} onOpen={openFile} now={now} />
        </TabPanel>
        <TabPanel id="empresas" tab={tab}>
          <CompanyQueue rows={queues.companies} selectedId={empresa} onOpen={openCompany} now={now} />
        </TabPanel>
        <TabPanel id="aclaraciones" tab={tab}>
          <ClarificationsDesk
            rows={queues.clarifications}
            selectedId={aclaracion}
            onOpen={openClarification}
            now={now}
          />
        </TabPanel>
        <TabPanel id="pagos" tab={tab}>
          <CapturedPaymentsDesk
            rows={queues.captures}
            token={token}
            onChanged={(message) => {
              setNotice(message);
              refresh();
            }}
            onStale={refresh}
          />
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
