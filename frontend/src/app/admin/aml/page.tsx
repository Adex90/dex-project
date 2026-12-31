"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { AlertDrawer } from "@/components/admin/aml/alert-drawer";
import { AlertFeed } from "@/components/admin/aml/alert-feed";
import { AlertFilterBar } from "@/components/admin/aml/alert-filters";
import { ApprovalsQueue } from "@/components/admin/aml/approvals-queue";
import { FreezeDrawer, FreezesTable } from "@/components/admin/aml/freezes-table";
import { useNow } from "@/components/admin/aml/parts";
import { SummaryBar } from "@/components/admin/aml/summary-bar";
import { PollBar } from "@/components/admin/poll-bar";
import { StaleProvider } from "@/components/admin/stale";
import { Alert, Badge, Button, Skeleton, cx } from "@/components/ui/primitives";
import { useAmlFeed, type ConsoleTab, type FreezeListState } from "@/hooks/use-aml-feed";
import { SlidingIndicator } from "@/components/ui/motion";
import { SplitLayout, SplitProvider } from "@/components/admin/split";
import { useHeldRows } from "@/hooks/use-held-rows";
import { useSession } from "@/hooks/use-session";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { AlertaAml, CongelamientoAml, ParametrosAml, Uuid } from "@/lib/api/types";
import {
  defaultFilters,
  filtersFromSearch,
  filtersToQuery,
  matchesFilters,
  matchesSearch,
  sortAlerts,
  thresholdsFromParams,
  type AlertFilters,
} from "@/lib/aml";
import { useAuthStore } from "@/store/auth";
import { t } from "@/lib/i18n";

const TABS: { id: ConsoleTab; label: string }[] = [
  { id: "alertas", label: t("aml.alerts") },
  { id: "aprobaciones", label: t("aml.approvals") },
  { id: "congelamientos", label: t("aml.frozen_clients") },
];

function parseTab(value: string | null): ConsoleTab {
  return TABS.some((entry) => entry.id === value) ? (value as ConsoleTab) : "alertas";
}

const rowId = (row: { id: string }) => row.id;

/** How long a page-level confirmation stays on screen. */
const NOTICE_MS = 8000;

function TabList({ tab, onSelect, badges }: { tab: ConsoleTab; onSelect: (tab: ConsoleTab) => void; badges: Partial<Record<ConsoleTab, number>> }) {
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
    <div role="tablist" aria-label={t("aml.console_sections")} className="relative flex gap-1 overflow-x-auto border-b border-rule px-3 sm:px-4">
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
            id={`aml-tab-${entry.id}`}
            aria-selected={selected}
            aria-controls={`aml-panel-${entry.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(entry.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cx(
              "inline-flex h-11 items-center gap-2 px-3 text-sm font-medium whitespace-nowrap transition max-sm:px-1.5",
              "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
              selected ? "text-ink" : "text-ink-2 hover:text-ink",
            )}
          >
            {entry.label}
            {badge ? (
              <span className="bg-accent px-1.5 py-0.5 text-[10px] leading-none font-semibold text-accent-ink tabular-nums">
                {badge}
                <span className="sr-only">{" "}{t("aml.pending")}</span>
              </span>
            ) : null}
          </button>
        );
      })}
      <SlidingIndicator active='[aria-selected="true"]' className="bottom-0 h-0.5 bg-action" />
    </div>
  );
}

function TabPanel({ id, tab, children }: { id: ConsoleTab; tab: ConsoleTab; children: ReactNode }) {
  if (id !== tab) return null;
  return (
    <div role="tabpanel" id={`aml-panel-${id}`} aria-labelledby={`aml-tab-${id}`}>
      {children}
    </div>
  );
}

/**
 * The compliance console (/admin/aml): summary bar, then the Alerts,
 * Approvals and Frozen clients tabs. The tab, the feed filters and the open
 * case file live in the URL (`?tab=&estado=&nivel=&regla=&asignada=&alerta=`)
 * so any view is deep-linkable. Auditors see everything without the actions.
 */
function AmlConsole() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { token, role } = useSession();
  const me: Uuid = useAuthStore((s) => s.clientId) ?? "";
  const now = useNow();

  const tab = parseTab(params.get("tab"));
  const alertId = params.get("alerta");
  const estado = params.get("estado");
  const nivel = params.get("nivel");
  const regla = params.get("regla");
  const asignada = params.get("asignada");
  const filters = useMemo(() => {
    const p = new URLSearchParams();
    if (estado !== null) p.set("estado", estado);
    if (nivel !== null) p.set("nivel", nivel);
    if (regla !== null) p.set("regla", regla);
    if (asignada !== null) p.set("asignada", asignada);
    return filtersFromSearch(p);
  }, [estado, nivel, regla, asignada]);

  const [search, setSearch] = useState("");
  const [freezeState, setFreezeState] = useState<FreezeListState>("ACTIVO");
  const [freezeOpen, setFreezeOpen] = useState<CongelamientoAml | null>(null);
  const [freezeNotice, setFreezeNotice] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [parametros, setParametros] = useState<ParametrosAml | null>(null);

  const feed = useAmlFeed({ token, filters, tab, freezeState });
  const { refresh, upsert } = feed;
  // Only a refresh the officer asked for shows as under way; a scheduled poll shows nothing.
  const [asked, setAsked] = useState<number | null | false>(false);
  const refreshing = asked !== false && asked === feed.lastUpdated && !feed.error;
  const manualRefresh = () => {
    setAsked(feed.lastUpdated);
    refresh();
  };

  // Thresholds for the score meters and the UIF notice window. GET /aml/reglas
  // may be unavailable (it is optional); the seeded defaults are used then.
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    api.amlRules(token, {}, controller.signal).then(
      (r) => setParametros(r.parametros),
      () => undefined,
    );
    return () => controller.abort();
  }, [token]);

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

  const setFilters = (f: AlertFilters) => updateQuery({ ...filtersToQuery(f) });
  const selectTab = (entry: ConsoleTab) => updateQuery({ tab: entry === "alertas" ? null : entry });
  const openAlert = (id: Uuid) => updateQuery({ alerta: id });
  const closeAlert = () => updateQuery({ alerta: null });

  const afterPost = useCallback(
    (alerts: AlertaAml[]) => {
      if (alerts.length > 0) upsert(alerts);
      refresh();
    },
    [refresh, upsert],
  );

  const thresholds = thresholdsFromParams(parametros);
  const visible = useMemo(
    () => sortAlerts(feed.rows.filter((a) => matchesFilters(a, filters, me) && matchesSearch(a, search))),
    [feed.rows, filters, me, search],
  );
  const pendingCount = feed.pending.filter((a) => matchesFilters(a, filters, me)).length;
  // Four-eyes checks need every loaded alert, including new ones still behind the pill.
  const knownAlerts = useMemo(() => [...feed.rows, ...feed.pending], [feed.rows, feed.pending]);
  const rules = useMemo(() => {
    const byCode = new Map<string, string>();
    for (const a of [...feed.rows, ...feed.pending]) if (!byCode.has(a.regla.codigo)) byCode.set(a.regla.codigo, a.regla.nombre);
    return [...byCode.entries()].map(([codigo, nombre]) => ({ codigo, nombre })).sort((x, y) => x.codigo.localeCompare(y.codigo));
  }, [feed.rows, feed.pending]);
  const narrowed =
    search.trim() !== "" || filters.niveles.length > 0 || filters.regla !== null || filters.asignada !== null ||
    filters.estados.length !== 2 || !filters.estados.includes("PENDIENTE") || !filters.estados.includes("EN_REVISION");

  // The open restriction follows the polled list; the last copy stays while it is out of the list.
  const shownFreeze = freezeOpen ? (feed.freezes?.find((f) => f.id === freezeOpen.id) ?? freezeOpen) : null;

  // New requests and restrictions wait for "Show", as new alerts do.
  const requests = useHeldRows(feed.requests, rowId);
  const freezes = useHeldRows(feed.freezes, rowId, freezeState);
  const held = tab === "aprobaciones" ? requests.held : tab === "congelamientos" ? freezes.held : 0;

  // The last poll failed and there is something on screen: keep it, say since when, and stop decisions.
  const failed = Boolean(feed.error) && feed.lastUpdated !== null;

  useAlertKeys(tab === "alertas");

  if (!token) return null;
  const auditor = role === "AUDITOR";

  return (
    <StaleProvider since={failed ? feed.lastUpdated : null} onRetry={refresh}>
    <SplitProvider>
    <main id="contenido" tabIndex={-1} className="mx-auto max-w-[96rem] min-w-0 space-y-5 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-ink">{t("aml.aml_pld_monitoring")}</h1>
          <p className="text-xs text-muted">{t("aml.alerts_restrictions_and_four_eyes_approvals")}</p>
        </div>
        {auditor ? <Badge tone="info">{t("aml.read_only_auditor")}</Badge> : null}
      </div>

      <SummaryBar summary={feed.summary} daysNotice={parametros?.dias_aviso_plazo ?? 7} />

      <PollBar
        lastUpdated={feed.lastUpdated}
        failed={failed}
        refreshing={refreshing}
        onRefresh={manualRefresh}
        newLabel={
          tab === "alertas"
            ? pendingCount === 0 ? null : pendingCount === 1 ? t("aml.new_alerts_one") : t("aml.new_alerts_many", { n: pendingCount })
            : held === 0 ? null : held === 1 ? t("ui.new_cases_one") : t("ui.new_cases_many", { n: held })
        }
        onShowNew={tab === "alertas" ? feed.mergePending : tab === "aprobaciones" ? requests.show : freezes.show}
        testId="aml-poll"
      />

      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {feed.error && feed.rows.length === 0 && !feed.loading ? (
        feed.error instanceof ApiError && feed.error.status === 400 ? (
          // The API's validation text is Spanish and this request would fail the same way again.
          <Alert tone="error" title={t("aml.could_not_load_the_console")}>
            {t("aml.this_link_has_filters_the_console")}{" "}
            <Button variant="ghost" size="sm" onClick={() => setFilters(defaultFilters())}>
              {t("aml.clear_filters")}
            </Button>
          </Alert>
        ) : (
          <Alert tone="error" title={t("aml.could_not_load_the_console")}>
            {describeError(feed.error)}{" "}
            <Button variant="ghost" size="sm" onClick={refresh}>
              {t("aml.retry")}
            </Button>
          </Alert>
        )
      ) : null}
      <SplitLayout open={Boolean(alertId || shownFreeze)}>
      <section className="min-w-0 bg-surface">
        <TabList tab={tab} onSelect={selectTab} badges={{ aprobaciones: feed.summary?.solicitudes_pendientes }} />

        <TabPanel id="alertas" tab={tab}>
          <AlertFilterBar filters={filters} onChange={setFilters} rules={rules} search={search} onSearch={setSearch} />
          <AlertFeed
            rows={visible}
            highlighted={feed.highlighted}
            me={me}
            now={now}
            selectedId={alertId}
            onOpen={openAlert}
            loading={feed.loading}
            hasMore={feed.nextBeforeFolio !== null}
            loadingMore={feed.loadingMore}
            onLoadMore={feed.loadMore}
            filtered={narrowed}
            onClearFilters={() => {
              setFilters(defaultFilters());
              setSearch("");
            }}
          />
        </TabPanel>

        <TabPanel id="aprobaciones" tab={tab}>
          <ApprovalsQueue
            requests={requests.visible}
            freezes={feed.freezes}
            alerts={knownAlerts}
            role={role}
            me={me}
            token={token}
            onOpenAlert={openAlert}
            onChanged={(message, alerts) => {
              setNotice(message);
              afterPost(alerts);
            }}
            onStale={refresh}
          />
        </TabPanel>

        <TabPanel id="congelamientos" tab={tab}>
          <FreezesTable
            freezes={freezes.visible}
            state={freezeState}
            onStateChange={setFreezeState}
            onOpen={(id) => {
              setFreezeNotice(null);
              setFreezeOpen(feed.freezes?.find((f) => f.id === id) ?? null);
            }}
          />
        </TabPanel>
      </section>
      </SplitLayout>

      {shownFreeze ? (
        <FreezeDrawer
          congelamiento={shownFreeze}
          role={role}
          me={me}
          token={token}
          notice={freezeNotice}
          onClose={() => setFreezeOpen(null)}
          onOpenAlert={(id) => {
            setFreezeOpen(null);
            openAlert(id);
          }}
          onChanged={(message) => {
            setFreezeNotice(message);
            afterPost([]);
          }}
          onStale={() => refresh()}
        />
      ) : null}

      {alertId ? (
        <AlertDrawer
          alertId={alertId}
          token={token}
          role={role}
          me={me}
          thresholds={thresholds}
          onClose={closeAlert}
          onOpenAlert={openAlert}
          onChanged={afterPost}
        />
      ) : null}
    </main>
    </SplitProvider>
    </StaleProvider>
  );
}

/**
 * The list's keys: J and K step through the alerts (Enter, on the row, opens
 * it), "/" goes to the search. Not while typing, nor under a modal; Esc is the
 * dialog's own.
 */
function useAlertKeys(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      if (document.querySelector("dialog:modal")) return;
      if (event.key === "/") {
        event.preventDefault();
        document.getElementById("aml-search")?.focus();
        return;
      }
      const key = event.key.toLowerCase();
      const step = key === "j" ? 1 : key === "k" ? -1 : 0;
      if (step === 0) return;
      const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="aml-alert-row"]')];
      if (rows.length === 0) return;
      // From the row in focus, or else the one whose case file is open.
      let at = rows.indexOf(document.activeElement as HTMLElement);
      if (at < 0) at = rows.findIndex((row) => row.dataset.selected === "true");
      const next = at < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + step));
      event.preventDefault();
      rows[next]!.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
}

export default function AmlConsolePage() {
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
      <AmlConsole />
    </Suspense>
  );
}
