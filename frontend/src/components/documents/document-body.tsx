import type { ReactNode } from "react";
import { HexCode } from "@/components/ui/grouped";
import { formatClabe } from "@/lib/clabe";
import Link from "next/link";
import { Clock, ShieldCheck } from "lucide-react";

import { BRAND_DESCRIPTOR } from "@/components/brand";
import { HashText, Money, truncateHash } from "@/components/ui/data";
import { cx } from "@/components/ui/primitives";
import { addUnits, compareAmounts, formatMoney, isZero } from "@/lib/decimal";
import { formatGrams } from "@/lib/gold";
import {
  ENTRY_LABELS,
  ORDER_TYPE_LABELS,
  PRICE_SOURCE_LABELS,
  SIDE_LABELS,
  STATEMENT_HOLD_LABEL,
  documentDate,
  documentTime,
  periodLabel,
} from "@/lib/documents";
import { formatPrice } from "@/lib/market";
import { formatUnits } from "@/lib/solvency";
import type { AccountStatement, FinancialDocument, ReserveSeal, TradeConfirmation } from "@/types/documents";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";
import { tx } from "@/lib/i18n/rich";

/*
 * A financial document as the client reads it, on screen and on paper.
 *
 * - "screen": inside the viewer, hashes truncated with a copy button.
 * - "print": the copy the browser prints (see `DocumentViewer`), every hash
 *   in full so the paper can be checked against the ledgers by hand.
 *
 * Every figure is the server's, formatted exactly (BigInt decimals): nothing
 * here computes money. The words are a custodian's paperwork only: funds on hold
 * appear in the statement's closing breakdown with the neutral copy.
 */

export type Variant = "screen" | "print";

export function DocumentBody({ doc, variant = "screen" }: { doc: FinancialDocument; variant?: Variant }) {
  return (
    <article className="print-document space-y-6 bg-surface text-ink" data-testid={`document-${variant}`}>
      <Letterhead doc={doc} />
      {doc.kind === "trade_confirmation" ? (
        <ConfirmationBody doc={doc} variant={variant} />
      ) : (
        <StatementBody doc={doc} variant={variant} />
      )}
      <SealPanel seal={doc.reserve_seal} variant={variant} />
      <p className="border-t border-border pt-4 text-[11px] leading-relaxed text-muted">
        {t("documents.derived_from_synthetic_capital_s_append")}
      </p>
    </article>
  );
}

function Letterhead({ doc }: { doc: FinancialDocument }) {
  const confirmation = doc.kind === "trade_confirmation";
  return (
    <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-synthetic-yellow pb-4">
      <div className="min-w-0 space-y-1">
        <p className="text-[11px] font-bold tracking-[0.3em] text-synthetic-yellow uppercase">Synthetic Capital</p>
        <p className="text-[10px] tracking-[0.16em] text-muted uppercase">{BRAND_DESCRIPTOR}</p>
        <h3 className="text-xl font-semibold tracking-tight text-ink">
          {confirmation ? t("documents.trade_confirmation") : t("documents.account_statement")}
        </h3>
      </div>
      <dl className="grid shrink-0 grid-cols-[auto_auto] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted">{t("documents.folio")}</dt>
        <dd className="text-right font-mono font-semibold text-ink" data-testid="document-folio">
          {doc.folio}
        </dd>
        <dt className="text-muted">{t("documents.holder")}</dt>
        <dd className="max-w-56 truncate text-right font-medium text-ink">{doc.holder.name}</dd>
        {doc.holder.rfc ? (
          <>
            <dt className="text-muted">{t("documents.rfc")}</dt>
            <dd className="text-right font-mono text-ink">{doc.holder.rfc}</dd>
          </>
        ) : null}
        <dt className="text-muted">{t("documents.account")}</dt>
        <dd className="text-right font-mono text-ink">
          {doc.kind === "account_statement"
            ? formatClabe(doc.account_clabe)
            : doc.account_clabe_last4
              ? `CLABE ···${doc.account_clabe_last4}`
              : "—"}
        </dd>
      </dl>
    </header>
  );
}

/* ------------------------------------------------------------------------ */
/* Trade confirmation                                                        */
/* ------------------------------------------------------------------------ */

function ConfirmationBody({ doc, variant }: { doc: TradeConfirmation; variant: Variant }) {
  const sell = doc.side === "sell";
  return (
    <>
      <section className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">{t("documents.executed")}</p>
        <p className="text-lg font-semibold text-ink" data-testid="confirmation-headline">
          {sell ? t("documents.sold") : t("documents.bought")} {formatUnits(doc.quantity)} {doc.ticker}{" "}
          <span className="font-normal text-muted">{t("documents.at")}</span> {formatPrice(doc.price)}{" "}
          <span className="text-xs font-medium text-muted">MXN</span>
        </p>
        <p className="text-sm text-ink-2">
          {doc.asset_name} · {documentTime(doc.executed_at)}
        </p>
      </section>

      <Section title={t("documents.execution")}>
        <Rows>
          <Row label={t("documents.side")}>{SIDE_LABELS[doc.side]}</Row>
          <Row label={t("documents.order_type")}>
            {ORDER_TYPE_LABELS[doc.order_type]}
            {doc.limit_price ? t("documents.limit", { limit_price: formatPrice(doc.limit_price) }) : ""}
            {doc.stop_price ? t("documents.stop", { stop_price: formatPrice(doc.stop_price) }) : ""}
          </Row>
          <Row label={t("documents.amount_requested")}>
            <Money value={doc.requested_amount} />
          </Row>
          <Row label={t("documents.quantity")}>
            <span className="tabular-nums" data-testid="confirmation-quantity">
              {formatUnits(doc.quantity)} {doc.ticker}
            </span>
          </Row>
          <Row label={t("documents.execution_price")}>
            <span className="tabular-nums">{formatPrice(doc.price)}</span>{" "}
            <span className="text-[0.7em] font-medium text-muted">MXN</span>
          </Row>
          <Row label={t("documents.price_source")}>{PRICE_SOURCE_LABELS[doc.price_source]}</Row>
        </Rows>
      </Section>

      <Section title={t("documents.settlement")} testId="commission-breakdown">
        <Rows>
          <Row label={t("documents.gross_amount")}>
            <Money value={doc.gross_amount} />
          </Row>
          <Row
            label={t("documents.commission")}
            badge={
              isZero(doc.commission) ? (
                <span className="border border-synthetic-yellow px-1.5 py-px text-[10px] font-bold tracking-[0.14em] text-synthetic-yellow uppercase">
                  {t("documents.zero_commission")}
                </span>
              ) : null
            }
          >
            <span data-testid="confirmation-commission">
              <Money value={doc.commission} />
            </span>
          </Row>
          <Row label={sell ? t("documents.net_credited_to_your_account") : t("documents.net_debited_from_your_account")} strong>
            <span data-testid="confirmation-net">
              <Money value={doc.net_amount} />
            </span>
          </Row>
          {doc.cost_basis ? (
            <Row label={t("documents.cost_basis_of_the_units_sold")}>
              <Money value={doc.cost_basis} />
            </Row>
          ) : null}
          {doc.realized_pnl ? (
            <Row label={t("documents.realized_gain_or_loss")}>
              <PnL value={doc.realized_pnl} />
            </Row>
          ) : null}
        </Rows>
      </Section>

      <Section title={t("documents.ledger_references")}>
        <Rows>
          <Row label={t("documents.market_ledger_entry")}>#{doc.market_sequence}</Row>
          <Row label={t("documents.reference_hash")}>
            <Hash value={doc.reference} variant={variant} label={t("documents.reference_hash_2")} testId="document-reference" />
          </Row>
          <Row label={t("documents.previous_hash")}>
            <Hash value={doc.previous_hash} variant={variant} label={t("documents.previous_hash_2")} />
          </Row>
          {doc.settlement_sequence !== null ? <Row label={t("documents.cash_ledger_entry")}>#{doc.settlement_sequence}</Row> : null}
          {doc.settlement_hash ? (
            <Row label={t("documents.cash_ledger_hash")}>
              <Hash value={doc.settlement_hash} variant={variant} label={t("documents.cash_ledger_hash_2")} />
            </Row>
          ) : null}
        </Rows>
      </Section>
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* Account statement                                                         */
/* ------------------------------------------------------------------------ */

/** How many times pesos went to gold (or back), and the pesos that moved, as the entries record them. */
function goldTotal(doc: AccountStatement, kind: "gold_buy" | "gold_sell"): { count: number; total: string } {
  const moves = doc.entries.filter((entry) => entry.kind === kind);
  return { count: moves.length, total: addUnits("0", ...moves.map((entry) => entry.amount.replace(/^-/, ""))) };
}

function StatementBody({ doc, variant }: { doc: AccountStatement; variant: Variant }) {
  const { available, on_hold: onHold, held_for_orders: heldForOrders } = doc.closing_breakdown;
  const goldBuys = goldTotal(doc, "gold_buy");
  const goldSells = goldTotal(doc, "gold_sell");
  const goldAtClose = doc.gold_mg_at_close && !isZero(doc.gold_mg_at_close) ? doc.gold_mg_at_close : null;
  return (
    <>
      <section className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">{t("documents.period")}</p>
        <p className="text-lg font-semibold text-ink">
          {periodLabel(doc.period)}
          {doc.provisional ? (
            <span className="ml-2 border border-border-strong px-1.5 py-px align-middle text-[10px] font-bold tracking-[0.14em] text-ink-2 uppercase">
              {t("documents.in_progress")}
            </span>
          ) : null}
        </p>
        <p className="text-sm text-ink-2">
          {documentDate(doc.period_start)} – {documentDate(doc.period_end)}
          {doc.provisional ? t("documents.figures_update_until_the_month_closes") : ""}
        </p>
      </section>

      <Section title={t("documents.summary")}>
        <Rows>
          <Row label={t("documents.opening_balance")}>
            <Money value={doc.opening_balance} />
          </Row>
          <Row label={t("documents.credits")}>
            <Money value={doc.credits} sign="+" />
          </Row>
          <Row label={t("documents.debits")}>
            <Money value={doc.debits} sign="-" />
          </Row>
          <Row label={t("documents.closing_balance")} strong>
            <span data-testid="statement-closing">
              <Money value={doc.closing_balance} />
            </span>
          </Row>
          <Row label={t("documents.available")} sub>
            <Money value={available} />
          </Row>
          {isZero(onHold) ? null : (
            <Row label={STATEMENT_HOLD_LABEL} sub>
              <Money value={onHold} />
            </Row>
          )}
          {isZero(heldForOrders) ? null : (
            <Row label={t("documents.held_for_open_orders")} sub>
              <Money value={heldForOrders} />
            </Row>
          )}
        </Rows>
      </Section>

      {/*
        `trades` counts securities orders only; physical gold bought with pesos is
        a movement of its own. Each has its section, so neither reads as missing.
      */}
      {doc.trades.buys + doc.trades.sells > 0 ? (
        <Section title={t("documents.trading")} testId="commission-breakdown">
          <Rows>
            <Row label={t("documents.buys", { buys: doc.trades.buys })}>
              <Money value={doc.trades.bought} />
            </Row>
            <Row label={t("documents.sells", { sells: doc.trades.sells })}>
              <Money value={doc.trades.sold} />
            </Row>
            <Row
              label={t("documents.commissions")}
              badge={
                isZero(doc.trades.commission) ? (
                  <span className="border border-synthetic-yellow px-1.5 py-px text-[10px] font-bold tracking-[0.14em] text-synthetic-yellow uppercase">
                    {t("documents.zero_commission")}
                  </span>
                ) : null
              }
            >
              <span data-testid="statement-commission">
                <Money value={doc.trades.commission} />
              </span>
            </Row>
          </Rows>
        </Section>
      ) : null}

      {goldBuys.count + goldSells.count > 0 ? (
        <Section title={t("documents.gold_operations")} testId="statement-gold">
          <Rows>
            <Row label={t("documents.gold_buys", { n: goldBuys.count })}>
              <Money value={goldBuys.total} />
            </Row>
            <Row label={t("documents.gold_sells", { n: goldSells.count })}>
              <Money value={goldSells.total} />
            </Row>
          </Rows>
        </Section>
      ) : null}

      <Section title={t("documents.movements", { length: doc.entries.length })}>
        {doc.entries.length === 0 ? (
          <p className="text-sm text-muted">{t("documents.no_movements_this_month")}</p>
        ) : (
          <div className="-mx-1 overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-xs" data-testid="statement-entries">
              <thead>
                <tr className="border-b border-border text-[10px] tracking-[0.12em] text-muted uppercase">
                  <th scope="col" className="px-1 py-2 font-semibold">
                    {t("documents.date")}
                  </th>
                  <th scope="col" className="px-1 py-2 font-semibold">
                    {t("documents.description")}
                  </th>
                  <th scope="col" className="px-1 py-2 text-right font-semibold">
                    {t("documents.amount")}
                  </th>
                  <th scope="col" className="px-1 py-2 text-right font-semibold">
                    {t("documents.balance")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {doc.entries.map((entry) => {
                  const negative = entry.amount.startsWith("-");
                  return (
                    <tr key={entry.sequence} className="border-b border-rule align-top">
                      <td className="px-1 py-2 whitespace-nowrap text-ink-2">{documentDate(entry.date)}</td>
                      <td className="px-1 py-2 text-ink">
                        {ENTRY_LABELS[entry.kind]}
                        {entry.ticker ? ` · ${entry.ticker}` : ""}
                        <span className="block font-mono text-[10px] text-muted">
                          #{entry.sequence} · {variant === "print" ? entry.hash : truncateHash(entry.hash, 8, 4)}
                          {/* The key alone, as on the PDF: the ledger keeps it behind the bank and the date. */}
                          {entry.tracking_key ? ` · ${entry.tracking_key.split(":").at(-1)}` : ""}
                        </span>
                      </td>
                      <td
                        className={cx(
                          "px-1 py-2 text-right whitespace-nowrap tabular-nums",
                          negative ? "text-ink" : "text-gain",
                        )}
                      >
                        {negative ? "−" : "+"}
                        {formatMoney(entry.amount.replace(/^-/, ""))}
                      </td>
                      <td className="px-1 py-2 text-right whitespace-nowrap text-ink-2 tabular-nums">
                        {formatMoney(entry.balance)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title={t("documents.positions_at_the_end_of_the")}>
        {doc.positions.length === 0 && !goldAtClose ? (
          <p className="text-sm text-muted">{t("documents.no_positions")}</p>
        ) : (
          <Rows>
            {doc.positions.map((p) => (
              <Row key={p.ticker} label={`${p.ticker} · ${p.asset_name}`}>
                <span className="tabular-nums">{tx(isOne(p.quantity) ? "documents.one_unit" : "documents.units", { quantity: formatUnits(p.quantity) })}</span>
              </Row>
            ))}
            {/* The gold is not a securities position, but it is still there at the period's end. */}
            {goldAtClose ? (
              <Row label={t("documents.allocated_gold_in_custody")}>
                <span className="tabular-nums" data-testid="statement-gold-held">
                  {formatGrams(goldAtClose)}
                </span>
              </Row>
            ) : null}
          </Rows>
        )}
      </Section>

      <Section title={t("documents.reference")}>
        <Rows>
          <Row label={t("documents.statement_hash")}>
            <Hash value={doc.reference} variant={variant} label={t("documents.statement_hash_2")} testId="document-reference" />
          </Row>
        </Rows>
      </Section>
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* Reserve verification seal                                                 */
/* ------------------------------------------------------------------------ */

function SealPanel({ seal, variant }: { seal: ReserveSeal; variant: Variant }) {
  const sealed = seal.status === "sealed";
  const covers = t("documents.cash_ledger_entry_2", { covers_ledger_sequence: seal.covers_ledger_sequence, choice: seal.covers_market_sequence > 0 ? t("documents.and_market_ledger_entry", { covers_market_sequence: seal.covers_market_sequence }) : "" });
  return (
    <section
      className={cx("print-seal border-2 p-4", sealed ? "border-synthetic-yellow" : "border-border-strong")}
      data-testid="reserve-seal"
      data-status={seal.status}
    >
      <div className="flex items-start gap-3">
        <span
          className={cx(
            "grid size-10 shrink-0 place-items-center",
            sealed ? "bg-synthetic-yellow text-black" : "bg-surface-2 text-muted",
          )}
          aria-hidden
        >
          {sealed ? <ShieldCheck className="size-5" strokeWidth={2.25} /> : <Clock className="size-5" />}
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <p
            className={cx(
              "text-[11px] font-bold tracking-[0.2em] uppercase",
              sealed ? "text-synthetic-yellow" : "text-ink-2",
            )}
          >
            {sealed ? t("documents.reserve_verified_backed", { reserve_ratio: seal.reserve_ratio ?? "" }) : t("documents.reserve_seal_pending")}
          </p>
          {sealed && seal.root && seal.taken_at && seal.snapshot_id ? (
            <>
              <p className="text-sm text-ink-2">
                {tx("documents.covered_by_the_proof_of_reserve", { taken_at: documentTime(seal.taken_at), covers })}
              </p>
              <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
                <dt className="text-muted">{t("documents.snapshot")}</dt>
                <dd className="min-w-0 font-mono text-ink break-all">{seal.snapshot_id}</dd>
                <dt className="text-muted">{t("documents.merkle_root")}</dt>
                <dd className="min-w-0 text-ink">
                  <Hash value={seal.root} variant={variant} label={t("documents.merkle_root")} testId="seal-root" />
                </dd>
                <dt className="text-muted">{t("documents.anchors")}</dt>
                <dd className="text-ink">
                  {tx("documents.cash_ledger", { ledger_anchor: seal.ledger_anchor, choice: seal.market_anchor !== null ? t("documents.market_ledger", { market_anchor: seal.market_anchor }) : "" })}
                </dd>
              </dl>
              {variant === "screen" ? (
                <Link
                  href="/dashboard/reserve"
                  className="inline-flex text-xs font-semibold text-synthetic-yellow underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                >
                  {t("documents.verify_it_on_the_reserve_tab")}
                </Link>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-ink-2">
              {tx("documents.the_next_proof_of_reserve_snapshot", { covers })}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------ */

/** A gain in green with "+", a loss in red with "−", nothing in plain ink. */
export function PnL({ value }: { value: string }) {
  const sign = compareAmounts(value, "0");
  return (
    <span className={sign < 0 ? "text-loss" : sign > 0 ? "text-gain" : "text-ink"}>
      <Money value={value.replace(/^-/, "")} sign={sign < 0 ? "-" : sign > 0 ? "+" : undefined} />
    </span>
  );
}

export function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <h4 className="border-b border-border pb-1.5 text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
        {title}
      </h4>
      {children}
    </section>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  return <dl className="divide-y divide-rule">{children}</dl>;
}

export function Row({
  label,
  children,
  badge,
  strong = false,
  sub = false,
  wordy = false,
}: {
  label: string;
  children: ReactNode;
  badge?: ReactNode;
  strong?: boolean;
  sub?: boolean;
  /** A sentence on either side: on a phone the value goes under its label. */
  wordy?: boolean;
}) {
  return (
    <div
      className={cx(
        "flex items-baseline justify-between gap-4 py-1.5 text-sm",
        sub && "pl-4 text-xs",
        wordy && "max-sm:flex-col max-sm:items-start max-sm:gap-0.5 max-sm:[&>dd]:text-left",
      )}
    >
      <dt className={cx("flex min-w-0 items-center gap-2", strong ? "font-semibold text-ink" : "text-ink-2")}>
        <span className="min-w-0">{label}</span>
        {badge}
      </dt>
      <dd className={cx("min-w-0 text-right", strong ? "font-semibold text-ink" : "text-ink")}>{children}</dd>
    </div>
  );
}

export function Hash({
  value,
  variant,
  label,
  testId,
}: {
  value: string;
  variant: Variant;
  label: string;
  testId?: string;
}) {
  if (variant === "print") {
    return (
      <span className="text-[10px]" data-testid={testId}>
        <HexCode value={value} />
      </span>
    );
  }
  return (
    <span data-testid={testId} data-value={value} className="inline-flex max-w-full justify-end">
      <HashText value={value} label={label} />
    </span>
  );
}
