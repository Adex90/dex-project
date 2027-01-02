"use client";

import { HexCode } from "@/components/ui/grouped";
import { CheckCircle2, Clock, Download, Fingerprint, Loader2, Server, ShieldCheck, XCircle } from "lucide-react";

import { type InventoryStatus } from "@/components/reserve/gold-custody";
import { HashText, Money } from "@/components/ui/data";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import type { PruebaReserva, ResultadoVerificacionPrueba } from "@/lib/api/types";
import { compareAmounts } from "@/lib/decimal";
import { formatMg } from "@/lib/gold";
import type { Engine, VerificationResult } from "@/lib/merkle-verifier";
import { ISSUE_MESSAGES, type Verdict } from "@/lib/proof-verdict";
import { formatUnits, includedBalances, positionRows } from "@/lib/solvency";
import type { Holding } from "@/types/vault";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";
import { tx } from "@/lib/i18n/rich";
import { LOCALE } from "@/lib/i18n/format";

export type ProofLoad =
  | { status: "loading" }
  | { status: "ready"; proof: PruebaReserva }
  | { status: "pending"; message: string }
  | { status: "error"; message: string };

/** What the browser established, once the customer asked. */
export interface AuditOutcome {
  proof: PruebaReserva;
  cash: VerificationResult;
  verdict: Verdict;
  engine: Engine;
  publicCopy: "matches" | "differs" | "unavailable";
}

/**
 * The customer's own leaf: its hash, the balances it commits to (cash, line
 * by line, each asset position in its own tree, the dollars and the allocated
 * gold in theirs), and the gold button that checks it all in the browser. Funds on hold appear with the neutral copy
 * every client screen uses.
 */
export function LeafAuditor({
  load,
  holdings,
  accountId,
  audit,
  server,
  verifying,
  verifyError,
  inventory,
  onVerify,
  onRetry,
}: {
  load: ProofLoad;
  holdings: readonly Holding[];
  accountId: string | null;
  audit: AuditOutcome | null;
  server: ResultadoVerificacionPrueba | null;
  verifying: boolean;
  verifyError: string | null;
  inventory: InventoryStatus;
  onVerify: () => void;
  onRetry: () => void;
}) {
  const proof = audit?.proof ?? (load.status === "ready" ? load.proof : null);
  return (
    <section aria-labelledby="leaf-title" className="min-w-0 bg-surface" data-testid="leaf-auditor">
      <div className="space-y-6 p-5 sm:p-7">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <p className="text-sm font-semibold text-ink">{t("reserve.your_leaf")}</p>
            <h3 id="leaf-title" className="text-lg font-semibold text-ink">
              {t("reserve.leaf_node_auditor")}
            </h3>
            <p className="text-xs leading-relaxed text-muted">
              {t("reserve.what_the_snapshot_committed_for_your")}
            </p>
          </div>
          {proof ? <DownloadProof proof={proof} /> : null}
        </div>

        {load.status === "loading" && !proof ? (
          <div className="space-y-3" role="status" aria-busy="true">
            <span className="sr-only">{t("reserve.loading_your_leaf")}</span>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : null}
        {load.status === "pending" && !proof ? (
          <Alert tone="info" title={t("reserve.your_account_joins_the_next_snapshot")}>
            {load.message}
          </Alert>
        ) : null}
        {load.status === "error" && !proof ? (
          <Alert tone="error" title={t("reserve.could_not_load_your_leaf")}>
            <p>{load.message}</p>
            <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={onRetry}>
              {t("reserve.retry")}
            </Button>
          </Alert>
        ) : null}

        {proof ? <Leaf proof={proof} accountId={accountId} audit={audit} holdings={holdings} /> : null}

        <button
          type="button"
          onClick={onVerify}
          disabled={verifying || load.status === "loading"}
          className={cx(
            "inline-flex h-14 w-full items-center justify-center gap-2 bg-synthetic-yellow text-sm font-bold tracking-[0.18em] text-black uppercase transition-colors",
            "hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed",
            "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none",
            "disabled:cursor-not-allowed disabled:opacity-50",
          )}
          data-testid="verify-inclusion"
        >
          {verifying ? (
            <Loader2 className="size-5 animate-spin" aria-hidden />
          ) : (
            <ShieldCheck className="size-5" aria-hidden />
          )}
          {verifying ? t("reserve.verifying") : audit || verifyError ? t("reserve.verify_again") : t("reserve.verify_my_inclusion")}
        </button>

        {verifyError ? <Alert tone="error">{verifyError}</Alert> : null}
        {audit ? <Outcome audit={audit} server={server} /> : null}
        {audit && inventory !== "loading" ? (
          <p className="border-t border-rule pt-3 text-sm text-ink-2" data-testid="inventory-verdict" data-status={inventory}>
            <span className="font-semibold text-ink">{t("reserve.bar_inventory_separately")}</span>{" "}
            {t(
              inventory === "verified"
                ? "reserve.inventory_matches"
                : inventory === "failed"
                  ? "reserve.inventory_does_not_match"
                  : inventory === "none"
                    ? "reserve.inventory_none"
                    : "reserve.inventory_unread",
            )}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function Leaf({
  proof,
  accountId,
  audit,
  holdings,
}: {
  proof: PruebaReserva;
  accountId: string | null;
  audit: AuditOutcome | null;
  holdings: readonly Holding[];
}) {
  const lines = includedBalances(proof.desglose ?? null);
  const changed = compareAmounts(proof.saldo_actual, proof.hoja.saldo) !== 0;
  const yours = accountId !== null && proof.hoja.cuenta_id.toLowerCase() === accountId.toLowerCase();
  const rows = positionRows(proof.posiciones ?? [], holdings);
  const leafHash = audit?.cash.leafHash ?? proof.hoja.hash ?? "—";
  const recomputed = audit !== null && audit.cash.leafHashMatches !== false;

  return (
    <div className="space-y-6">
      <div className="space-y-2 border-l-2 border-synthetic-yellow pl-4">
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <Fingerprint className="size-3.5 text-synthetic-yellow" aria-hidden />
          {tx("reserve.leaf_hash", { mark: <span
            className={cx(
              "border px-1.5 py-px text-[10px] tracking-[0.14em]",
              audit === null
                ? "border-border-strong text-muted"
                : recomputed
                  ? "border-synthetic-yellow text-synthetic-yellow"
                  : "border-danger text-danger",
            )}
            data-testid="leaf-hash-source"
          >
            {audit === null ? t("reserve.as_published") : recomputed ? t("reserve.recomputed_in_your_browser") : t("reserve.does_not_match")}
          </span> })}
        </p>
        <p className="text-xs leading-relaxed text-ink sm:text-sm">
          <HexCode value={leafHash} testId="leaf-hash" />
        </p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
          <span>
            {tx(isOne(proof.corte.num_hojas) ? "reserve.leaf_index_one_leaf" : "reserve.leaf_index_leaves", { indice: <span className="font-mono text-ink-2">{proof.indice}</span>, value: proof.corte.num_hojas.toLocaleString(LOCALE) })}
          </span>
          <span>
            {tx("reserve.account", { mark: <span className="font-mono text-ink-2">{proof.hoja.cuenta_id.slice(0, 8)}…</span> })}
            {yours ? (
              <span className="text-ink-2">{" "}{t("reserve.yours")}</span>
            ) : (
              <span className="text-danger">{" "}{t("reserve.not_your_account")}</span>
            )}
          </span>
          <span className="inline-flex items-center gap-1">
            {t("reserve.salt")}{" "}<HashText value={proof.hoja.sal} head={6} tail={4} label={t("reserve.salt_2")} />
          </span>
        </p>
      </div>

      <section aria-labelledby="balances-title" className="space-y-2" data-testid="included-balances">
        <h4 id="balances-title" className="text-[11px] font-semibold tracking-[0.2em] text-ink-2 uppercase">
          {t("reserve.included_balances_cash")}
        </h4>
        <dl className="divide-y divide-border border border-border">
          {lines.map((line) => (
            <div
              key={line.key}
              className="flex items-baseline justify-between gap-4 px-4 py-2.5 text-sm"
              data-testid="balance-line"
              data-key={line.key}
            >
              <dt className="text-ink-2">{line.label}</dt>
              <dd>
                <Money value={line.amount} className="text-ink" />
              </dd>
            </div>
          ))}
          <div className="flex items-baseline justify-between gap-4 border-t-2 border-action px-4 py-3 text-sm">
            <dt className="font-semibold text-ink">{t("reserve.committed_in_your_leaf")}</dt>
            <dd data-testid="leaf-total">
              <Money value={proof.hoja.saldo} className="font-semibold text-ink" />
            </dd>
          </div>
        </dl>
        {lines.length === 0 ? (
          <p className="text-xs text-muted">{t("reserve.this_snapshot_predates_the_breakdown_your")}</p>
        ) : null}
        {changed ? (
          <p className="flex items-start gap-1.5 text-xs text-muted" data-testid="balance-changed">
            <Clock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              {t("reserve.your_cash_has_changed_since_this")}{" "}<Money value={proof.saldo_actual} />
              {t("reserve.the_next_snapshot_includes_it")}
            </span>
          </p>
        ) : null}
      </section>

      <section aria-labelledby="positions-title" className="space-y-2" data-testid="included-positions">
        <h4 id="positions-title" className="text-[11px] font-semibold tracking-[0.2em] text-ink-2 uppercase">
          {t("reserve.included_balances_asset_positions")}
        </h4>
        {rows.length === 0 ? (
          <p className="text-xs text-muted">
            {proof.divisas?.length || proof.oro
              ? t("reserve.no_asset_positions")
              : t("reserve.no_asset_positions_nothing_else_in")}
          </p>
        ) : (
          // Rows that stack on a phone and line up as columns from sm up.
          <ul className="divide-y divide-border border border-border">
            <li
              aria-hidden
              className="hidden grid-cols-[minmax(0,1fr)_6rem_6rem_7.5rem] gap-3 bg-surface-2 px-3 py-2 text-[10px] font-semibold tracking-[0.14em] text-muted uppercase sm:grid"
            >
              <span>{t("reserve.asset")}</span>
              <span className="text-right">{t("reserve.in_snapshot")}</span>
              <span className="text-right">{t("reserve.now")}</span>
              <span>{t("reserve.status")}</span>
            </li>
            {rows.map((row) => {
              const checked = audit?.verdict.positions.find((p) => p.ticker === row.ticker);
              return (
                <li
                  key={row.ticker}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-3 py-2.5 text-sm sm:grid-cols-[minmax(0,1fr)_6rem_6rem_7.5rem] sm:items-center"
                  data-testid="position-row"
                  data-ticker={row.ticker}
                  data-status={row.status}
                >
                  <span className="min-w-0">
                    <span className="block font-mono font-semibold text-ink">{row.ticker}</span>
                    {row.name ? <span className="block truncate text-xs text-muted">{row.name}</span> : null}
                  </span>
                  <span className="text-right text-xs sm:order-last sm:text-left">
                    <PositionStatus status={row.status} checked={checked?.ok ?? null} />
                  </span>
                  <span className="font-mono text-xs text-ink-2 tabular-nums sm:text-right sm:text-sm">
                    <span className="font-sans text-muted sm:sr-only">{t("reserve.in_snapshot")}{" "}</span>
                    {row.atSnapshot === null ? "—" : formatUnits(row.atSnapshot)}
                  </span>
                  <span className="text-right font-mono text-xs text-ink-2 tabular-nums sm:text-sm">
                    <span className="font-sans text-muted sm:sr-only">{t("reserve.now")}{" "}</span>
                    {row.now === null ? "—" : formatUnits(row.now)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {rows.length > 0 ? (
          <p className="text-xs leading-relaxed text-muted">
            {t("reserve.each_position_is_a_leaf_in")}
          </p>
        ) : null}
        {proof.divisas?.length ? (
          <p className="border-t border-border pt-3 text-xs leading-relaxed text-ink-2" data-testid="auditor-usd">
            {t("reserve.dollars")}{" "}<Money value={proof.divisas[0]!.hoja.saldo} />{" "}{t("reserve.usd_at_the_snapshot")}
            {proof.saldo_actual_usd !== undefined ? (
              <>
                {" "}
                · <Money value={proof.saldo_actual_usd} />{" "}{t("reserve.usd_now")}
              </>
            ) : null}
            {t("reserve.a_leaf_in_the_usd_tree")}
          </p>
        ) : null}
        {proof.oro ? (
          <p className="border-t border-border pt-3 text-xs leading-relaxed text-ink-2" data-testid="auditor-gold">
            {tx("reserve.gold_at_the_snapshot", { saldo_mg: formatMg(proof.oro.hoja.saldo_mg) })}
            {proof.saldo_actual_oro_mg !== undefined ? <>{" "}{tx("reserve.now_2", { saldo_actual_oro_mg: formatMg(proof.saldo_actual_oro_mg) })}</> : null}{tx("reserve.a_leaf_in_the_gold_tree", { mark: <a
              href="#gold"
              className="font-medium text-synthetic-yellow underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            >
              {t("reserve.fragment_see_the_bars")}
            </a> })}
          </p>
        ) : null}
      </section>
    </div>
  );
}

function PositionStatus({ status, checked }: { status: "included" | "changed" | "after"; checked: boolean | null }) {
  if (status === "after") {
    return <span className="text-muted">{t("reserve.next_snapshot")}</span>;
  }
  if (checked === true) {
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-synthetic-yellow">
        <CheckCircle2 className="size-3.5" aria-hidden />{" "}{t("reserve.verified")}
      </span>
    );
  }
  if (checked === false) {
    return (
      <span className="inline-flex items-center gap-1 font-semibold text-danger">
        <XCircle className="size-3.5" aria-hidden />{" "}{t("reserve.failed")}
      </span>
    );
  }
  return <span className="text-ink-2">{status === "changed" ? t("reserve.included_changed_since") : t("reserve.included")}</span>;
}

function Outcome({ audit, server }: { audit: AuditOutcome; server: ResultadoVerificacionPrueba | null }) {
  const { verdict, proof } = audit;
  const ok = verdict.ok;
  const failedPositions = verdict.positions.filter((p) => !p.ok);
  const failedCurrencies = verdict.currencies.filter((c) => !c.ok);
  const count = proof.posiciones?.length ?? 0;
  const dollars = (proof.divisas ?? []).find((d) => d.hoja.moneda === "USD") ?? null;
  const gold = proof.oro ?? null;
  return (
    <div className="space-y-3" aria-live="polite">
      <div
        className={cx(
          "flex gap-3 border-2 p-4",
          ok ? "border-synthetic-yellow bg-surface-2" : "border-danger bg-danger-soft",
        )}
        data-testid="proof-verdict"
        data-status={ok ? "verified" : "failed"}
      >
        {ok ? (
          <CheckCircle2 className="size-6 shrink-0 text-synthetic-yellow" aria-hidden />
        ) : (
          <XCircle className="size-6 shrink-0 text-danger" aria-hidden />
        )}
        <div className="min-w-0 space-y-1 text-sm">
          <p className={cx("font-semibold", ok ? "text-synthetic-yellow" : "text-danger")}>
            {ok ? t("reserve.verified_you_are_included_in_the") : t("reserve.verification_failed")}
          </p>
          {ok ? (
            <p className="text-ink-2">
              {t("reserve.your_cash_of")}{" "}<Money value={proof.hoja.saldo} />
              {dollars ? (
                <>
                  {t("reserve.your")}{" "}<Money value={dollars.hoja.saldo} />{" "}{t("reserve.usd")}
                </>
              ) : null}
              {gold ? <>{tx("reserve.your_of_gold", { saldo_mg: formatMg(gold.hoja.saldo_mg) })}</> : null}
              {tx("reserve.synthetic_capital_published_identical_to_its", { choice: count > 0
                ? count === 1
                  ? t("reserve.fragment_one_position")
                  : t("reserve.fragment_positions", { count })
                : dollars || gold
                  ? t("reserve.fragment_roots")
                  : t("reserve.fragment_root"), choice2: gold ? t("reserve.fragment_gold_in_trust") : "" })}
            </p>
          ) : (
            <>
              <ul className="list-disc space-y-0.5 pl-4 text-ink-2" data-testid="proof-issues">
                {verdict.issues.map((issue) => (
                  <li key={issue}>{ISSUE_MESSAGES[issue]}</li>
                ))}
                {failedPositions.flatMap((p) =>
                  p.issues.map((issue) => (
                    <li key={`${p.ticker}-${issue}`}>
                      {p.ticker}: {ISSUE_MESSAGES[issue]}
                    </li>
                  )),
                )}
                {failedCurrencies.flatMap((c) =>
                  c.issues.map((issue) => (
                    <li key={`${c.moneda}-${issue}`}>
                      {c.moneda}: {ISSUE_MESSAGES[issue]}
                    </li>
                  )),
                )}
                {verdict.gold && !verdict.gold.ok
                  ? verdict.gold.issues.map((issue) => <li key={`gold-${issue}`}>{tx("reserve.gold", { ISSUE_MESSAGES: ISSUE_MESSAGES[issue] })}</li>)
                  : null}
              </ul>
              <p className="text-ink-2">{t("reserve.download_the_proof_and_contact_synthetic")}</p>
            </>
          )}
        </div>
      </div>
      <ul className="flex flex-wrap gap-2 text-[11px]" aria-label={t("reserve.how_the_check_ran")}>
        <Chip>{tx("reserve.hashed_in_your_browser", { choice: audit.engine === "webcrypto" ? "WebCrypto SHA-256" : "JS SHA-256" })}</Chip>
        <Chip tone={audit.publicCopy === "matches" ? "ok" : "bad"}>
          {tx("reserve.public_snapshot_copy", { choice: audit.publicCopy === "matches" ? t("reserve.copy_matches") : audit.publicCopy === "differs" ? t("reserve.copy_differs") : t("reserve.copy_unavailable") })}
        </Chip>
        {server ? (
          <Chip tone={server.valida ? "ok" : "bad"} icon={<Server className="size-3" aria-hidden />}>
            {tx("reserve.server_check", { choice: server.valida ? t("reserve.server_agrees") : t("reserve.server_disagrees") })}
          </Chip>
        ) : null}
      </ul>
    </div>
  );
}

function Chip({
  children,
  tone = "neutral",
  icon,
}: {
  children: React.ReactNode;
  tone?: "neutral" | "ok" | "bad";
  icon?: React.ReactNode;
}) {
  return (
    <li
      className={cx(
        "inline-flex items-center gap-1.5 border px-2 py-1 font-medium",
        tone === "ok"
          ? "border-control text-synthetic-yellow"
          : tone === "bad"
            ? "border-danger text-danger"
            : "border-border-strong text-ink-2",
      )}
    >
      {icon}
      {children}
    </li>
  );
}

function DownloadProof({ proof }: { proof: PruebaReserva }) {
  const download = () => {
    const blob = new Blob([JSON.stringify(proof, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `proof-of-reserve-${proof.corte.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <button
      type="button"
      onClick={download}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 border border-border-strong px-3 text-[11px] font-semibold tracking-[0.14em] text-ink-2 uppercase hover:border-synthetic-yellow hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
      aria-label={t("reserve.download_your_proof_as_json")}
    >
      <Download className="size-3.5" aria-hidden />
      JSON
    </button>
  );
}
