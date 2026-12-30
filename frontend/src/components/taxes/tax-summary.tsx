import type { ReactNode } from "react";

import { PnL } from "@/components/documents/document-body";
import { Money } from "@/components/ui/data";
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
}: {
  summary: TaxYearSummary;
  years: number[];
  onYear: (year: number) => void;
  loading: boolean;
}) {
  const { market, fixed_term: fixedTerm, isr } = summary;
  const rates = isr.rates;
  const options = years.includes(summary.year) ? years : [summary.year, ...years].sort((a, b) => b - a);
  return (
    <section className="border border-border bg-surface" aria-labelledby="tax-summary-title" data-testid="tax-summary">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h3 id="tax-summary-title" className="text-sm font-semibold text-ink">
            {t("taxes.realized_gains_withholding")}
          </h3>
          <p className="text-xs text-muted" data-testid="tax-period">
            {documentDate(summary.period_start)} – {documentDate(summary.period_end)}
            {summary.in_progress ? t("taxes.year_in_progress_figures_to_date") : t("taxes.year_closed_2")}
          </p>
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
            className={cx("grid grid-cols-2 gap-px bg-border lg:grid-cols-3", loading && "opacity-60")}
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
              hint={t("taxes.paid_open", { contracts_paid: fixedTerm.contracts_paid, contracts_open: fixedTerm.contracts_open })}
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
            <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">{t("taxes.isr_preview")}</p>
            {isr.estimated && rates ? (
              <dl className="divide-y divide-border/60 text-sm">
                {isZero(isr.estimated.interest_withholding) ? null : (
                  <PreviewRow
                    label={t("taxes.fixed_term_interest_paid_without_withholding_2", { interest_withholding_annual: formatRate(rates.interest_withholding_annual) })}
                    basis={rates.interest_basis}
                  >
                    <Money value={isr.estimated.interest_withholding} />
                  </PreviewRow>
                )}
                <PreviewRow
                  label={t("taxes.listed_shares_of_the_year_s", { listed_shares: formatRate(rates.listed_shares) })}
                  basis={rates.listed_shares_basis}
                >
                  <Money value={isr.estimated.listed_shares_tax} />
                </PreviewRow>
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

          {market.by_asset.length > 0 ? (
            <div className="overflow-x-auto border-t border-border">
              <table className="w-full min-w-[640px] text-left text-xs" data-testid="tax-assets">
                <thead>
                  <tr className="border-b border-border text-[10px] tracking-[0.12em] text-muted uppercase">
                    <th scope="col" className="px-4 py-2 font-semibold sm:px-5">
                      {t("taxes.asset")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.sales")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.gross_sales")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.cost_basis")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.net_result")}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold sm:px-5">
                      {t("taxes.treatment")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {market.by_asset.map((a) => (
                    <tr
                      key={a.ticker}
                      className="border-b border-border/60 align-top last:border-b-0"
                      data-testid="tax-asset-row"
                    >
                      <td className="px-4 py-2.5 sm:px-5">
                        <span className="font-semibold text-ink">{a.ticker}</span>
                        <span className="block text-[11px] text-muted">
                          {a.asset_name} · {ASSET_CLASS_LABELS[a.asset_class]}
                        </span>
                      </td>
                      <td className="px-2 py-2.5 text-right text-ink-2 tabular-nums">{a.sells}</td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">
                        <Money value={a.proceeds} />
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">
                        <Money value={a.cost_basis} />
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">
                        <PnL value={a.net_result} />
                      </td>
                      <td className="px-4 py-2.5 text-ink-2 sm:px-5">{treatmentLabel(a.treatment, rates)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="border-t border-border px-4 py-4 text-sm text-muted sm:px-5">{tx("taxes.no_sales_in", { year: summary.year })}</p>
          )}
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
        <p id="tax-gold-title" className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
          {t("taxes.allocated_gold")}
        </p>
        <p className="text-[11px] text-muted">{t("taxes.weighted_average_cost_nominal_pesos")}</p>
      </div>
      {hasGold(gold) ? (
        <>
          <dl
            className={cx(
              "mt-3 grid grid-cols-1 gap-px border-y border-border bg-border sm:grid-cols-3",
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
          {gold.by_reason.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-xs" data-testid="tax-gold-reasons">
                <thead>
                  <tr className="border-b border-border text-[10px] tracking-[0.12em] text-muted uppercase">
                    <th scope="col" className="px-4 py-2 font-semibold sm:px-5">
                      {t("taxes.movement")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.gold")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.value")}
                    </th>
                    <th scope="col" className="px-2 py-2 text-right font-semibold">
                      {t("taxes.cost_basis")}
                    </th>
                    <th scope="col" className="px-4 py-2 text-right font-semibold sm:px-5">
                      {t("taxes.result")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {gold.by_reason.map((line) => (
                    <tr
                      key={line.reason}
                      className="border-b border-border/60 align-top last:border-b-0"
                      data-testid="tax-gold-reason"
                      data-reason={line.reason}
                    >
                      <td className="px-4 py-2.5 sm:px-5">
                        <span className="font-semibold text-ink">{GOLD_REASON_LABELS[line.reason]}</span>
                        <span className="block text-[11px] text-muted">
                          {line.count} · {GOLD_EVENT_LABELS[line.event]} · {GOLD_REASON_BASIS[line.reason]}
                        </span>
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap text-ink-2 tabular-nums">
                        {formatGrams(line.mg)}
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">
                        {line.event === "outflow" ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <Money value={line.amount} />
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">
                        {line.event === "acquisition" ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <Money value={line.cost_basis} />
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap sm:px-5">
                        {line.event === "disposition" ? (
                          <PnL value={line.net_result} />
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-4 pt-3 text-sm text-muted sm:px-5">{tx("taxes.no_gold_entered_or_left_your", { year })}</p>
          )}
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
    <div
      className={cx("bg-surface px-4 py-4 sm:px-5", accent && "outline-2 -outline-offset-2 outline-synthetic-yellow")}
    >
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
