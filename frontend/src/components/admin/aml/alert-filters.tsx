"use client";

import { Search, X } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import type { EstadoAlertaAml, NivelRiesgoAml } from "@/lib/api/types";
import { ALERT_STATES, LEVELS, LEVEL_LABEL, STATE_LABEL, type AlertFilters } from "@/lib/aml";
import { t } from "@/lib/i18n";

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cx(
        "h-7 border px-2.5 text-xs font-medium whitespace-nowrap transition max-sm:px-1 max-sm:text-[11px]",
        "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
        // An unpressed filter keeps an edge that reads against graphite.
        pressed ? "border-accent bg-accent-soft text-accent" : "border-control bg-surface text-ink-2 hover:bg-surface-2",
      )}
    >
      {children}
    </button>
  );
}

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

const selectClass =
  "h-8 border border-border-strong bg-surface px-2 text-xs text-ink focus:border-accent focus:ring-1 focus:ring-action focus:outline-none";

/**
 * Feed filters. State, level, rule and assignee live in the URL (deep links);
 * the search box filters the loaded rows by folio or client name/id.
 */
export function AlertFilterBar({
  filters,
  onChange,
  rules,
  search,
  onSearch,
}: {
  filters: AlertFilters;
  onChange: (next: AlertFilters) => void;
  /** Rule codes present in the loaded rows. */
  rules: { codigo: string; nombre: string }[];
  search: string;
  onSearch: (text: string) => void;
}) {
  const noState = filters.estados.length === 0;
  return (
    <div className="@container flex flex-col gap-3 border-b border-border px-4 py-3 sm:px-5">
      {/* The search has the whole width. */}
      <div className="relative w-full">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
        <input
          id="aml-search"
          type="search"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          placeholder={t("aml.folio_client_name_or_id")}
          aria-label={t("aml.search_loaded_alerts_by_folio_client")}
          className="h-9 w-full border border-border-strong bg-surface pr-8 pl-8 text-xs text-ink placeholder:text-muted focus:border-accent focus:ring-1 focus:ring-action focus:outline-none max-sm:text-base"
        />
        {search ? (
          <button
            type="button"
            onClick={() => onSearch("")}
            className="absolute top-1/2 right-1.5 -translate-y-1/2 p-1 text-muted hover:text-ink"
            aria-label={t("aml.clear_search")}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-3 @3xl:flex-row @3xl:flex-wrap @3xl:items-center @3xl:gap-x-5 @3xl:gap-y-2">
        {/* In a narrow bar (a phone, the split view) the four share a line, like the levels. */}
        <div role="group" aria-label={t("aml.alert_state")} className="grid grid-cols-[repeat(4,auto)] gap-1.5 @xl:flex @xl:flex-wrap @xl:items-center">
          <span className="col-span-4 text-[11px] font-semibold tracking-wide text-muted uppercase @xl:mr-1">{t("aml.state")}</span>
          {ALERT_STATES.map((s: EstadoAlertaAml) => (
            <Chip key={s} pressed={filters.estados.includes(s)} onClick={() => onChange({ ...filters, estados: toggle(filters.estados, s) })}>
              {STATE_LABEL[s]}
            </Chip>
          ))}
          {noState ? <span className="col-span-4 text-[11px] text-muted">{t("aml.all_states")}</span> : null}
        </div>
        <div role="group" aria-label={t("aml.risk_level")} className="grid grid-cols-4 gap-1.5 @xl:flex @xl:flex-wrap @xl:items-center">
          <span className="col-span-4 text-[11px] font-semibold tracking-wide text-muted uppercase @xl:mr-1">{t("aml.level")}</span>
          {LEVELS.map((l: NivelRiesgoAml) => (
            <Chip key={l} pressed={filters.niveles.includes(l)} onClick={() => onChange({ ...filters, niveles: toggle(filters.niveles, l) })}>
              {LEVEL_LABEL[l]}
            </Chip>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor="aml-rule">
          {t("aml.rule")}
        </label>
        <select
          id="aml-rule"
          className={cx(selectClass, "max-w-64")}
          value={filters.regla ?? ""}
          onChange={(e) => onChange({ ...filters, regla: e.target.value || null })}
        >
          <option value="">{t("aml.all_rules")}</option>
          {filters.regla && !rules.some((r) => r.codigo === filters.regla) ? <option value={filters.regla}>{filters.regla}</option> : null}
          {rules.map((r) => (
            <option key={r.codigo} value={r.codigo}>
              {r.codigo} · {r.nombre}
            </option>
          ))}
        </select>
        <div role="group" aria-label={t("aml.assignee")} className="inline-flex overflow-hidden border border-border-strong">
          {(
            [
              [null, t("aml.anyone")],
              ["yo", t("aml.assigned_to_me")],
              ["nadie", t("aml.unassigned")],
            ] as const
          ).map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={filters.asignada === value}
              onClick={() => onChange({ ...filters, asignada: value })}
              className={cx(
                "h-8 border-r border-border-strong px-2.5 text-xs font-medium transition last:border-r-0",
                "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                filters.asignada === value ? "bg-accent-soft text-accent" : "bg-surface text-ink-2 hover:bg-surface-2",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
