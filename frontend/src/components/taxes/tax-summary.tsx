import type { ReactNode } from "react";

import { PnL } from "@/components/documents/document-body";
import { Money, DataTable } from "@/components/ui/data";
import { cx } from "@/components/ui/primitives";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { formatMoney, formatMoneyExact, isZero } from "@/lib/decimal";
import { documentDate } from "@/lib/documents";
import { formatGrams } from "@/lib/gold";
import {
  ASSET_CLASS_LABELS,
  GOLD_EVENT_LABELS,
  GOLD_REASON_BASIS,
  GOLD_REASON_LABELS,
  formatRate,
  hasGold,
  treatmentLabel,
} from "@/lib/taxes";
import type { GoldTaxSummary, TaxYearSummary } from "@/types/taxes";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";
import { formatMexicoCity } from "@/lib/time";
import { tx } from "@/lib/i18n/rich";

/*
 * Realized gains and withholding for one fiscal year (the Mexico City
 * calendar year; the current one to date). Every figure is the server's,
 * derived from the ledgers: gross sales and the average cost they released,
 * the net result, fixed-term interest in the year it was paid, the ISR the
 * SOFOM withheld on it when it paid it (LISR art. 54, exact to 10^-8), and an
 * ISR preview from the year's published rates for what is not withheld.
 *
 * Allocated gold (GoldTaxSection) comes from its tax lots: what entered and
 * left the vault in the year, by reason, the weighted-average cost each
 * disposition (enajenación) released and its nominal result, and the gold
 * held at the end of the period with its cost.
 */

export function TaxSummary({
  summary,
  years,
  onYear,
  loading,
  computedAt = null,
}: {
  summary: TaxYearSummary;
  years: number[];
  onYear: (year: number) => void;
  loading: boolean;
  /** When the server computed these figures (epoch ms). */
  computedAt?: number | null;
}) {
  const { market, fixed_term: fixedTerm, isr } = summary;
  const rates = isr.rates;
  const options = years.includes(summary.year) ? years : [summary.year, ...years].sort((a, b) => b - a);
  return (
    <section className="min-w-0 bg-surface" aria-labelledby="tax-summary-title" data-testid="tax-summary">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h3 id="tax-summary-title" className="text-sm font-semibold text-ink">
            {t("taxes.realized_gains_withholding")}
          </h3>
          <p className="text-xs text-muted" data-testid="tax-period">
            {documentDate(summary.period_start)} – {documentDate(summary.period_end)}
            {summary.in_progress ? t("taxes.year_in_progress_figures_to_date") : t("taxes.year_closed_2")}
          </p>
          {computedAt !== null ? (
            <p className="text-xs text-muted tabular-nums" data-testid="tax-computed-at">
              {t("taxes.computed_at", { time: formatMexicoCity(computedAt, "exact") })}
            </p>
          ) : null}
        </div>
        <label className="flex items-center gap-2 text-xs text-muted">
          {t("taxes.fiscal_year")}
          <select
            value={summary.year}
            onChange={(e) => onYear(Number(e.target.value))}
            disabled={loading}
            className="h-10 border border-border-strong bg-bg px-3 text-sm font-semibold text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            data-testid="tax-year"
          >
            {options.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      </header>

      {/* Securities and fixed-term figures, and the SOFOM's rates: prototype modules. */}
      {MODULOS_PROTOTIPO ? (
        <>
          <dl
            className={cx("grid grid-cols-2 border-b border-rule lg:grid-cols-3", loading && "opacity-60")}
            aria-busy={loading}
          >
            <Tile label={t("taxes.gross_sales")} hint={t("taxes.sale", { sells: market.sells, choice: market.sells === 1 ? "" : "s" })} testId="tax-proceeds">
              <Money value={market.proceeds} />
            </Tile>
            <Tile label={t("taxes.cost_basis")} hint={t("taxes.average_cost_of_the_units_sold")} testId="tax-cost-basis">
              <Money value={market.cost_basis} />
            </Tile>
            <Tile
              label={t("taxes.net_realized_result")}
              hint={t("taxes.commissions", { commissions: formatMoney(market.commissions) })}
              testId="tax-net-result"
            >
              <PnL value={market.net_result} />
            </Tile>
            <Tile
              label={t("taxes.fixed_term_interest")}
              hint={`${isOne(fixedTerm.contracts_paid) ? t("taxes.one_paid") : t("taxes.many_paid", { n: fixedTerm.contracts_paid })} · ${
                isOne(fixedTerm.contracts_open) ? t("taxes.one_open") : t("taxes.many_open", { n: fixedTerm.contracts_open })
              }`}
              testId="tax-interest"
            >
              <Money value={fixedTerm.interest_paid} />
            </Tile>
            <Tile
              label={t("taxes.isr_withheld")}
              hint={t("taxes.at_payment_net_interest", { interest_net: formatMoneyExact(fixedTerm.interest_net) })}
              testId="tax-withheld"
            >
              <Money value={isr.withheld} decimals="exact" />
            </Tile>
            <Tile label={t("taxes.estimated_isr")} hint={t("taxes.preview_not_withheld")} testId="tax-estimated" accent>
              {isr.estimated ? (
                <Money value={isr.estimated.total} />
              ) : (
                <span className="text-sm text-muted">{t("taxes.no_rates_yet")}</span>
              )}
            </Tile>
          </dl>

          <div className="space-y-2 border-t border-border px-4 py-4 sm:px-5" data-testid="isr-preview">
            <p className="text-sm font-semibold text-ink">{t("taxes.isr_preview")}</p>
            {isr.estimated && rates ? (
              <dl className="divide-y divide-rule text-sm">
                {isZero(isr.estimated.interest_withholding) ? null : (
                  <PreviewRow
                    label={t("taxes.fixed_term_interest_paid_without_withholding_2", { interest_withholding_annual: formatRate(rates.interest_withholding_annual) })}
                    basis={rates.interest_basis}
                  >
                    <Money value={isr.estimated.interest_withholding} />
                  </PreviewRow>
                )}
                {/* Listed shares belong to the markets, which are off unless enabled. */}
                {!MODULOS_PROTOTIPO && isZero(isr.estimated.listed_shares_tax) ? null : (
                  <PreviewRow
                    label={t("taxes.listed_shares_of_the_year_s", { listed_shares: formatRate(rates.listed_shares) })}
                    basis={rates.listed_shares_basis}
                  >
                    <Money value={isr.estimated.listed_shares_tax} />
                  </PreviewRow>
                )}
              </dl>
            ) : (
              <p className="text-sm text-ink-2">
                {tx("taxes.the_rates_for_are_not_published", { year: summary.year })}
              </p>
            )}
            <p className="text-xs text-muted" data-testid="isr-withholding-note">
              {tx("taxes.fixed_term_interest_the_sofom_withholds", { choice: rates ? t("taxes.a_year_on_the_capital_by", { interest_withholding_annual: formatRate(rates.interest_withholding_annual) }) : "" })}
            </p>
            <p className="text-xs text-muted">
              {t("taxes.commodities_and_fixed_income")}{" "}
              <span className="font-semibold text-ink-2">
                <PnL value={isr.annual_return_result} />
              </span>{" "}{t("taxes.net_added_to_your_annual_return")}
            </p>
          </div>

          <div className="border-t border-rule">
            <DataTable
              caption={t("taxes.realized_gains_withholding")}
              rows={market.by_asset}
              rowKey={(a) => a.ticker}
              rowProps={() => ({ "data-testid": "tax-asset-row" })}
              testId="tax-assets"
              minWidth="40rem"
              empty={<p className="px-4 py-4 text-sm text-muted sm:px-5">{tx("taxes.no_sales_in", { year: summary.year })}</p>}
              columns={[
                {
                  key: "asset",
                  header: t("taxes.asset"),
                  stack: "primary",
                  cell: (a) => (
                    <span className="block min-w-0">
                      <span className="font-semibold text-ink">{a.ticker}</span>
                      <span className="block text-[11px] text-muted">
                        {a.asset_name} · {ASSET_CLASS_LABELS[a.asset_class]}
                      </span>
                      <span className="block text-[11px] text-muted">{treatmentLabel(a.treatment, rates)}</span>
                    </span>
                  ),
                },
                { key: "sales", header: t("taxes.sales"), width: "4.5rem", numeric: true, stack: "hidden", cell: (a) => a.sells },
                { key: "gross", header: t("taxes.gross_sales"), width: "7.5rem", numeric: true, stack: "hidden", cell: (a) => <Money value={a.proceeds} /> },
                { key: "basis", header: t("taxes.cost_basis"), width: "7.5rem", numeric: true, cell: (a) => <Money value={a.cost_basis} /> },
                { key: "net", header: t("taxes.net_result"), width: "7.5rem", numeric: true, stack: "amount", cell: (a) => <PnL value={a.net_result} /> },
              ]}
            />
          </div>
        </>
      ) : null}

      <GoldTaxSection gold={summary.gold} year={summary.year} loading={loading} />

      <p className="border-t border-border px-4 py-3 text-[11px] leading-relaxed text-muted sm:px-5">
        {tx("taxes.a_tax_determination_your_annual_return", { choice: MODULOS_PROTOTIPO ? t("taxes.an_estimate_from_the_year_s") : t("taxes.this_is_not") })}
      </p>
    </section>
  );
}

/**
 * Allocated gold in the year, from its tax lots: purchases, sales and SPEI
 * payments at their agreed price; transfers, physical deposits and the
 * custody fee paid in gold at the reference (mid) price of the moment. Each
 * disposition releases the weighted-average cost of the grams it takes,
 * exact to 10^-8 as the database books it. Its result is reported for the
 * annual return, like a commodity's: nothing is estimated on it here.
 */
function GoldTaxSection({ gold, year, loading }: { gold: GoldTaxSummary; year: number; loading: boolean }) {
  const held = !isZero(gold.holding_mg);
  return (
    <div className="border-t border-border" data-testid="tax-gold" aria-labelledby="tax-gold-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 pt-4 sm:px-5">
        <p id="tax-gold-title" className="text-sm font-semibold text-ink">
          {t("taxes.allocated_gold")}
        </p>
        <p className="text-[11px] text-muted">{t("taxes.weighted_average_cost_nominal_pesos")}</p>
      </div>
      {hasGold(gold) ? (
        <>
          <dl
            className={cx(
              "mt-3 grid grid-cols-1 border-y border-rule sm:grid-cols-3",
              loading && "opacity-60",
            )}
            aria-busy={loading}
          >
            <Tile
              label={t("taxes.gold_disposed_of")}
              hint={t("taxes.disposition", { dispositions: gold.dispositions, choice: gold.dispositions === 1 ? "" : "s", disposed_mg: formatGrams(gold.disposed_mg) })}
              testId="tax-gold-proceeds"
            >
              <Money value={gold.proceeds} />
            </Tile>
            <Tile label={t("taxes.cost_basis")} hint={t("taxes.weighted_average_cost_released")} testId="tax-gold-cost-basis">
              <Money value={gold.cost_basis} />
            </Tile>
            <Tile
              label={t("taxes.net_result")}
              hint={t("taxes.gains_losses", { gains: formatMoney(gold.gains), losses: formatMoney(gold.losses) })}
              testId="tax-gold-net"
            >
              <PnL value={gold.net_result} />
            </Tile>
          </dl>
          <DataTable
            caption={t("taxes.allocated_gold")}
            rows={gold.by_reason}
            rowKey={(line) => line.reason}
            rowProps={(line) => ({ "data-testid": "tax-gold-reason", "data-reason": line.reason })}
            testId="tax-gold-reasons"
            minWidth="40rem"
            empty={<p className="px-4 pt-3 text-sm text-muted sm:px-5">{tx("taxes.no_gold_entered_or_left_your", { year })}</p>}
            columns={[
              {
                key: "movement",
                header: t("taxes.movement"),
                stack: "primary",
                cell: (line) => (
                  <span className="block min-w-0">
                    <span className="font-semibold text-ink">{GOLD_REASON_LABELS[line.reason]}</span>
                    <span className="block text-[11px] text-muted">
                      {line.count} · {GOLD_EVENT_LABELS[line.event]} · {GOLD_REASON_BASIS[line.reason]}
                    </span>
                  </span>
                ),
              },
              { key: "gold", header: t("taxes.gold"), width: "7.5rem", numeric: true, cell: (line) => formatGrams(line.mg) },
              {
                key: "value",
                header: t("taxes.value"),
                width: "7.5rem",
                numeric: true,
                cell: (line) => (line.event === "outflow" ? null : <Money value={line.amount} />),
              },
              {
                key: "basis",
                header: t("taxes.cost_basis"),
                width: "7.5rem",
                numeric: true,
                cell: (line) => (line.event === "acquisition" ? null : <Money value={line.cost_basis} />),
              },
              {
                key: "result",
                header: t("taxes.result"),
                width: "7.5rem",
                numeric: true,
                stack: "amount",
                cell: (line) => (line.event === "disposition" ? <PnL value={line.net_result} /> : null),
              },
            ]}
          />
          <p className="border-t border-border px-4 py-3 text-xs text-ink-2 sm:px-5" data-testid="tax-gold-holding">
            {held ? (
              <>
                {tx("taxes.held_at_the_end_of_the", { holding_mg: <span className="font-semibold text-ink tabular-nums">{formatGrams(gold.holding_mg)}</span> })}{" "}
                <Money value={gold.holding_cost} />{tx("taxes.a_gram_on_average_carried_into", { average_cost_per_gram: formatMoney(gold.average_cost_per_gram) })}
              </>
            ) : (
              t("taxes.no_gold_held_at_the_end")
            )}
          </p>
        </>
      ) : (
        <p className="px-4 pt-2 pb-4 text-sm text-muted sm:px-5" data-testid="tax-gold-empty">
          {tx("taxes.no_allocated_gold_in", { year })}
        </p>
      )}
      <p className="px-4 pb-4 text-xs text-muted sm:px-5">
        {t("taxes.its_net_result_is_reported_for")}
      </p>
    </div>
  );
}

function Tile({
  label,
  hint,
  testId,
  accent = false,
  children,
}: {
  label: string;
  hint?: string;
  testId: string;
  accent?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cx("px-4 py-4 sm:px-5", accent && "border-l-2 border-action")}>
      <dt className="text-[11px] font-semibold tracking-[0.14em] text-muted uppercase">{label}</dt>
      <dd className="mt-1.5 text-lg font-semibold text-ink tabular-nums" data-testid={testId}>
        {children}
      </dd>
      {hint ? <dd className="mt-0.5 text-[11px] text-muted">{hint}</dd> : null}
    </div>
  );
}

function PreviewRow({ label, basis, children }: { label: string; basis: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="min-w-0 text-ink-2">
        {label}
        <span className="block text-[11px] text-muted">{basis}</span>
      </dt>
      <dd className="shrink-0 font-semibold text-ink">{children}</dd>
    </div>
  );
}
