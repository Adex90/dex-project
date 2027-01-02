import { BRAND_DESCRIPTOR } from "@/components/brand";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { Hash, Row, Rows, Section, type Variant } from "@/components/documents/document-body";
import { Money } from "@/components/ui/data";
import { isZero } from "@/lib/decimal";
import { documentDate } from "@/lib/documents";
import { formatGrams } from "@/lib/gold";
import { GOLD_REASON_LABELS, constanciaFigures, countryName, formatRate, goldLines } from "@/lib/taxes";
import type { TaxCenter } from "@/types/taxes";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The Constancia de Retenciones, as a preview the client can print: the
 * year's interest, the ISR the SOFOM withheld when it paid it (exact to
 * 10^-8, as its ledger books it) and the net received, the result of selling
 * listed shares, the other results that go to the annual return and the
 * allocated gold disposed of (its proceeds, the weighted-average cost it
 * released and the nominal result), from the server's summary. The server's
 * PDF carries the same figures per contract and per disposition.
 *
 * It is not a CFDI: the real constancia is issued with the SAT's fiscal stamp
 * once the year closes, and it reports real interest, which needs the INPC.
 * The page says so. Estimates are shown apart from what was withheld.
 */

export function ConstanciaBody({ center, variant = "screen" }: { center: TaxCenter; variant?: Variant }) {
  const { profile, summary } = center;
  const { gold } = summary;
  const figures = constanciaFigures(summary);
  const estimate = summary.isr.estimated;
  const rates = summary.isr.rates;
  const period = `${documentDate(summary.period_start)} – ${documentDate(summary.period_end)}`;
  return (
    <article className="print-document space-y-6 bg-surface text-ink" data-testid={`constancia-${variant}`}>
      <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-synthetic-yellow pb-4">
        <div className="min-w-0 space-y-1">
          <p className="text-[11px] font-bold tracking-[0.3em] text-synthetic-yellow uppercase">Synthetic Capital</p>
          <p className="text-[10px] tracking-[0.16em] text-muted uppercase">{BRAND_DESCRIPTOR}</p>
          <h3 className="text-xl font-semibold tracking-tight text-ink">Constancia de Retenciones</h3>
          <p className="text-xs text-muted">{t("taxes.annual_withholding_and_income_summary_preview")}</p>
        </div>
        <dl className="grid shrink-0 grid-cols-[auto_auto] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted">{t("taxes.fiscal_year")}</dt>
          <dd className="text-right font-mono font-semibold text-ink" data-testid="constancia-year">
            {summary.year}
          </dd>
          <dt className="text-muted">{t("taxes.period")}</dt>
          <dd className="text-right text-ink">{period}</dd>
          <dt className="text-muted">{t("taxes.status")}</dt>
          <dd className="text-right font-semibold text-ink">
            {summary.in_progress ? t("taxes.year_in_progress") : t("taxes.year_closed")}
          </dd>
        </dl>
      </header>

      <Section title={t("taxes.recipient_receptor")}>
        <Rows>
          <Row label={t("taxes.name")}>{profile.name}</Row>
          <Row label={t("taxes.rfc")}>
            <span className="font-mono">{profile.rfc ?? "—"}</span>
          </Row>
          <Row label={t("taxes.curp")}>
            <span className="font-mono">{profile.curp ?? "—"}</span>
          </Row>
          <Row label={t("taxes.nationality")}>{countryName(profile.nationality)}</Row>
          <Row label={t("taxes.tax_residence")}>{countryName(profile.tax_residence)}</Row>
        </Rows>
      </Section>

      <Section title={t("taxes.interest_complemento_de_intereses")} testId="constancia-interest">
        <Rows>
          <Row label={t("taxes.paid_by_a_member_of_the")} wordy>
            {t("taxes.yes_sofom")}
          </Row>
          <Row label={t("taxes.nominal_interest_paid")}>
            <span data-testid="constancia-nominal-interest">
              <Money value={figures.nominalInterest} />
            </span>
          </Row>
          <Row label={t("taxes.real_interest")} wordy>
            <span className="text-ink-2">{t("taxes.determined_with_the_inpc_when_the")}</span>
          </Row>
          <Row label={t("taxes.isr_withheld_at_payment_lisr_art")} strong>
            <span data-testid="constancia-withheld">
              <Money value={figures.withheld} decimals="exact" />
            </span>
          </Row>
          <Row label={t("taxes.net_interest_received")}>
            <span data-testid="constancia-net-interest">
              <Money value={figures.netInterest} decimals="exact" />
            </span>
          </Row>
        </Rows>
      </Section>

      <Section title={t("taxes.sale_of_shares_complemento_de_enajenacion")} testId="constancia-shares">
        <Rows>
          <Row label={t("taxes.gain")}>
            <span data-testid="constancia-gain">
              <Money value={figures.listedGain} />
            </span>
          </Row>
          <Row label={t("taxes.loss")}>
            <span data-testid="constancia-loss">
              <Money value={figures.listedLoss} />
            </span>
          </Row>
        </Rows>
        {isZero(figures.listedLoss) ? null : (
          <p className="text-xs text-muted">{t("taxes.a_net_loss_can_be_applied")}</p>
        )}
      </Section>

      <Section title={t("taxes.other_results_for_the_annual_return")}>
        <Rows>
          <Row label={t("taxes.commodities_and_fixed_income_net")}>
            <Money
              value={figures.otherResult.replace(/^-/, "")}
              sign={figures.otherResult.startsWith("-") ? "-" : undefined}
            />
          </Row>
        </Rows>
      </Section>

      <Section title={t("taxes.allocated_gold_enajenacion_de_oro")} testId="constancia-gold">
        {gold.dispositions === 0 ? (
          <p className="text-sm text-ink-2">{tx("taxes.no_allocated_gold_was_disposed_of", { year: summary.year })}</p>
        ) : (
          <Rows>
            {goldLines(gold, "disposition").map((line) => (
              <Row key={line.reason} label={`${GOLD_REASON_LABELS[line.reason]} (${line.count})`} sub>
                <Money value={line.amount} />
              </Row>
            ))}
            <Row label={t("taxes.proceeds")}>
              <span data-testid="constancia-gold-proceeds">
                <Money value={gold.proceeds} />
              </span>
            </Row>
            <Row label={t("taxes.cost_basis_released_weighted_average")}>
              <span data-testid="constancia-gold-cost-basis">
                <Money value={gold.cost_basis} decimals="exact" />
              </span>
            </Row>
            <Row label={t("taxes.gains")}>
              <Money value={gold.gains} decimals="exact" />
            </Row>
            <Row label={t("taxes.losses")}>
              <Money value={gold.losses} decimals="exact" />
            </Row>
            <Row label={t("taxes.net_result_nominal")} strong>
              <span data-testid="constancia-gold-net">
                <Money
                  value={gold.net_result.replace(/^-/, "")}
                  sign={gold.net_result.startsWith("-") ? "-" : undefined}
                  decimals="exact"
                />
              </span>
            </Row>
          </Rows>
        )}
        <Rows>
          <Row label={t("taxes.gold_held_at_period_end")}>
            <span data-testid="constancia-gold-holding">
              {tx("taxes.cost", { holding_mg: formatGrams(gold.holding_mg) })}{" "}<Money value={gold.holding_cost} />
            </span>
          </Row>
        </Rows>
        <p className="text-[11px] text-muted">
          {t("taxes.nominal_figures_from_the_gold_tax")}
        </p>
      </Section>

      <Section title={t("taxes.estimated_isr_not_withheld")} testId="constancia-estimate">
        {estimate && rates ? (
          <Rows>
            {isZero(estimate.interest_withholding) ? null : (
              <Row
                label={t("taxes.fixed_term_interest_paid_without_withholding", { interest_withholding_annual: formatRate(rates.interest_withholding_annual) })}
              >
                <Money value={estimate.interest_withholding} />
              </Row>
            )}
            {!MODULOS_PROTOTIPO && isZero(estimate.listed_shares_tax) ? null : (
              <Row label={t("taxes.listed_shares_of_the_net_gain", { listed_shares: formatRate(rates.listed_shares) })}>
                <Money value={estimate.listed_shares_tax} />
              </Row>
            )}
            <Row label={t("taxes.estimated_total")} strong>
              <span data-testid="constancia-estimated-total">
                <Money value={estimate.total} />
              </span>
            </Row>
          </Rows>
        ) : (
          <p className="text-sm text-ink-2">{tx("taxes.no_rates_are_published_for_yet", { year: summary.year })}</p>
        )}
        {rates ? (
          <p className="text-[11px] text-muted">
            {rates.interest_basis}
            {MODULOS_PROTOTIPO ? <> · {rates.listed_shares_basis}</> : null}
          </p>
        ) : null}
      </Section>

      <Section title={t("taxes.reference")}>
        <Rows>
          <Row label={t("taxes.summary_hash")}>
            <Hash value={summary.reference} variant={variant} label={t("taxes.summary_hash_2")} testId="constancia-reference" />
          </Row>
        </Rows>
      </Section>

      <p className="border-t border-border pt-4 text-[11px] leading-relaxed text-muted">
        {t("taxes.preview_from_synthetic_capital_s_hash")}
      </p>
    </article>
  );
}
