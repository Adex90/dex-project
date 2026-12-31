"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Gem, XCircle } from "lucide-react";

import { HashText, formatDate } from "@/components/ui/data";
import { Time } from "@/components/ui/time";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { ConstanciaFiduciaria, CorteReserva, InventarioCorte } from "@/lib/api/types";
import { formatGrams } from "@/lib/gold";
import { INVENTORY_MESSAGES, auditInventory, type InventoryAudit, type TrustAudit } from "@/lib/gold-reserve";
import { defaultEngine } from "@/lib/merkle-verifier";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";
import { LOCALE } from "@/lib/i18n/format";

/*
 * The bars behind the allocated gold (migration 0036), for everyone: the
 * snapshot's public list of the numbered bars each custody trust holds,
 * rehashed in the browser and checked against the snapshot
 * (lib/gold-reserve.ts), each trust with its fiduciary's latest attestation.
 * The gold card on the vault links here (#gold).
 */

/** Bars listed before "Show all". */
const FIRST_BARS = 50;

type Load =
  | { status: "none" }
  | { status: "loading" }
  | { status: "ready"; inventory: InventarioCorte; audit: InventoryAudit }
  | { status: "error"; message: string };

/** Whether the published list of bars matches what the snapshot committed to. */
export type InventoryStatus = "loading" | "none" | "error" | "verified" | "failed";

export function GoldCustody({ cut, onStatus }: { cut: CorteReserva | null; onStatus?: (status: InventoryStatus) => void }) {
  const sectionRef = useRef<HTMLElement>(null);
  const scrolled = useRef(false);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const cutId = cut?.id ?? null;
  const gold = cut?.oro ?? null;

  useEffect(() => {
    if (cutId === null) return;
    if (gold === null) {
      setLoad({ status: "none" });
      return;
    }
    const controller = new AbortController();
    setLoad({ status: "loading" });
    void (async () => {
      try {
        const inventory = await api.cutBars(cutId, controller.signal);
        const audit = await auditInventory(inventory, cutId, gold, defaultEngine());
        if (!controller.signal.aborted) setLoad({ status: "ready", inventory, audit });
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoad({
          status: "error",
          message:
            error instanceof ApiError
              ? describeError(error)
              : t("reserve.the_list_of_bars_cannot_be", { choice: error instanceof Error ? error.message : t("reserve.it_is_malformed") }),
        });
      }
    })();
    return () => controller.abort();
  }, [cutId, gold, attempt]);

  // Arriving from the vault's "Verify the bars" link: show this section once its list is in.
  useEffect(() => {
    if (load.status !== "ready" || scrolled.current) return;
    scrolled.current = true;
    if (window.location.hash === "#gold") sectionRef.current?.scrollIntoView({ block: "start" });
  }, [load.status]);

  const status: InventoryStatus =
    load.status === "ready" ? (load.audit.ok ? "verified" : "failed") : cut === null ? "loading" : load.status;
  useEffect(() => onStatus?.(status), [onStatus, status]);
  return (
    <section
      id="gold"
      ref={sectionRef}
      aria-labelledby="gold-custody-title"
      className="scroll-mt-20 bg-surface"
      data-testid="gold-custody"
      data-status={status}
    >
      <div className="space-y-6 p-5 sm:p-7">
        <header className="space-y-2">
          <p className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
            <Gem className="size-3.5" aria-hidden />{" "}{t("reserve.allocated_gold_custody_trust")}
          </p>
          <h2 id="gold-custody-title" className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            {t("reserve.the_bars_behind_the_gold")}
          </h2>
          <p className="max-w-3xl text-sm leading-relaxed text-ink-2">
            {t("reserve.the_gold_clients_hold_is_fine")}
          </p>
        </header>

        {status === "loading" && load.status !== "error" ? (
          <div className="space-y-3" role="status" aria-busy="true">
            <span className="sr-only">{t("reserve.loading_the_list_of_bars")}</span>
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : null}
        {load.status === "none" ? (
          <Alert tone="info" title={t("reserve.no_gold_in_this_snapshot")}>
            {t("reserve.this_snapshot_was_published_before_gold")}
          </Alert>
        ) : null}
        {load.status === "error" ? (
          <Alert tone="error" title={t("reserve.could_not_verify_the_list_of")}>
            <p>{load.message}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => setAttempt((n) => n + 1)}
            >
              {t("reserve.retry")}
            </Button>
          </Alert>
        ) : null}
        {load.status === "ready" && gold ? (
          <Inventory
            inventory={load.inventory}
            audit={load.audit}
            owedMg={gold.total_pasivo_mg}
            heldMg={gold.total_reserva_mg}
          />
        ) : null}
      </div>
    </section>
  );
}

function Inventory({
  inventory,
  audit,
  owedMg,
  heldMg,
}: {
  inventory: InventarioCorte;
  audit: InventoryAudit;
  owedMg: string;
  heldMg: string;
}) {
  return (
    <div className="space-y-6">
      <div
        className={cx(
          "flex gap-3 border-2 p-4",
          audit.ok ? "border-synthetic-yellow bg-surface-2" : "border-danger bg-danger-soft",
        )}
        data-testid="gold-inventory-verdict"
        data-status={audit.ok ? "verified" : "failed"}
        aria-live="polite"
      >
        {audit.ok ? (
          <CheckCircle2 className="size-6 shrink-0 text-synthetic-yellow" aria-hidden />
        ) : (
          <XCircle className="size-6 shrink-0 text-danger" aria-hidden />
        )}
        <div className="min-w-0 space-y-1.5 text-sm">
          <p className={cx("font-semibold", audit.ok ? "text-synthetic-yellow" : "text-danger")}>
            {audit.ok ? t("reserve.the_list_of_bars_checks_out") : t("reserve.the_list_of_bars_does_not")}
          </p>
          {audit.ok ? (
            <p className="text-ink-2">
              {tx("reserve.of_fine_gold_hash_to_the", { value: audit.bars.toLocaleString(LOCALE), choice: audit.bars === 1 ? t("reserve.bar") : t("reserve.bars_word"), weightMg: formatGrams(audit.weightMg), creado_en: <Time key="at" at={inventory.creado_en} />, heldMg: formatGrams(heldMg), owedMg: formatGrams(owedMg) })}
            </p>
          ) : (
            <ul className="list-disc space-y-0.5 pl-4 text-ink-2" data-testid="gold-inventory-issues">
              {audit.issues.map((issue) => (
                <li key={issue}>{INVENTORY_MESSAGES[issue]}</li>
              ))}
            </ul>
          )}
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
            {t("reserve.inventory_hash_recomputed")}
            <HashText value={audit.hash} head={10} tail={6} label={t("reserve.recomputed_inventory_hash")} />
          </p>
        </div>
      </div>

      {audit.demo ? (
        <Alert tone="warning" title={t("reserve.demo_trust")}>
          {t("reserve.these_bars_are_simulated_for_the")}
        </Alert>
      ) : null}

      <Trusts trusts={audit.trusts} inventory={inventory} />
      <Bars inventory={inventory} />
    </div>
  );
}

const CONTRACTS: Record<string, string> = { ADMINISTRACION_Y_CUSTODIA: t("reserve.administration_and_custody_trust") };

function Trusts({ trusts, inventory }: { trusts: TrustAudit[]; inventory: InventarioCorte }) {
  return (
    <section aria-labelledby="gold-trusts-title" className="space-y-3">
      <h3 id="gold-trusts-title" className="text-sm font-semibold text-ink">
        {trusts.length === 1 ? t("reserve.the_trust") : t("reserve.the_trusts", { length: trusts.length })}
      </h3>
      <ul className="divide-y divide-border border border-border">
        {trusts.map((trust, i) => (
          <li
            key={`${trust.institution}-${trust.folio}`}
            className="space-y-3 px-4 py-4"
            data-testid="gold-trust"
            data-folio={trust.folio}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p className="font-semibold text-ink">{trust.institution}</p>
              <p className="font-mono text-xs text-ink-2">{tx("reserve.folio", { folio: trust.folio })}</p>
            </div>
            <p className="text-xs text-muted">
              {CONTRACTS[trust.contract] ?? trust.contract}
              {trust.irrevocable ? " · irrevocable" : ""}
              {trust.demo ? t("reserve.demo_mark") : ""}
            </p>
            <dl className="grid gap-px border-y border-rule bg-border sm:grid-cols-3">
              <Figure label={t("reserve.bars")} value={trust.bars.toLocaleString(LOCALE)} />
              <Figure label={t("reserve.fine_gold")} value={formatGrams(trust.weightMg)} />
              <div className="min-w-0 bg-surface-2 px-3.5 py-2.5">
                <dt className="text-[10px] tracking-[0.16em] text-muted uppercase">{t("reserve.its_bars_hash")}</dt>
                <dd className="mt-1 text-xs text-ink-2">
                  <HashText value={trust.hash} head={8} tail={4} label={t("reserve.trust_hash", { folio: trust.folio })} />
                </dd>
              </div>
            </dl>
            <Attestation attestation={inventory.fideicomisos[i]?.constancia ?? null} state={trust.attestation} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-surface-2 px-3.5 py-2.5">
      <dt className="text-[10px] tracking-[0.16em] text-muted uppercase">{label}</dt>
      <dd className="mt-1 font-mono text-sm text-ink tabular-nums">{value}</dd>
    </div>
  );
}

function Attestation({
  attestation,
  state,
}: {
  attestation: ConstanciaFiduciaria | null;
  state: TrustAudit["attestation"];
}) {
  if (attestation === null || state === "none") {
    return (
      <p className="text-xs text-muted" data-testid="gold-attestation" data-status="none">
        {t("reserve.no_attestation_from_the_fiduciary_yet")}
      </p>
    );
  }
  return (
    <div
      className="space-y-1.5 border-l-2 border-border-strong pl-3 text-xs"
      data-testid="gold-attestation"
      data-status={state}
    >
      <p className="text-ink-2">
        {tx("reserve.fiduciary_s_attestation_of", { fecha_constancia: formatDate(attestation.fecha_constancia), value: attestation.num_lingotes.toLocaleString(LOCALE), choice: attestation.num_lingotes === 1 ? t("reserve.bar") : t("reserve.bars_word"), peso_fino_total_mg: formatGrams(attestation.peso_fino_total_mg), mark: <span className={state === "matches" ? "font-semibold text-synthetic-yellow" : "font-semibold text-ink"}>
          {state === "matches" ? t("reserve.the_same_as_these_bars") : t("reserve.not_the_same_as_these_bars")}
        </span> })}
      </p>
      {state === "differs" ? (
        <p className="text-muted">
          {t("reserve.an_attestation_is_dated_before_the")}
        </p>
      ) : null}
      <p className="flex flex-wrap items-center gap-x-2 text-muted">
        {t("reserve.signed_document_sha_256")}
        <HashText value={attestation.documento_sha256} head={8} tail={4} label={t("reserve.attestation_document_hash")} />
        <span className="break-all">· {attestation.referencia_documento}</span>
      </p>
    </div>
  );
}

function Bars({ inventory }: { inventory: InventarioCorte }) {
  const [all, setAll] = useState(false);
  const bars = inventory.lingotes;
  const shown = all ? bars : bars.slice(0, FIRST_BARS);

  const download = () => {
    const blob = new Blob([JSON.stringify(inventory, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `gold-bars-${inventory.corte_id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-labelledby="gold-bars-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="gold-bars-title" className="text-sm font-semibold text-ink">
          {t("reserve.bars_in_custody")}
        </h3>
        <button
          type="button"
          onClick={download}
          className="inline-flex h-9 items-center gap-1.5 border border-border-strong px-3 text-[11px] font-semibold tracking-[0.14em] text-ink-2 uppercase hover:border-synthetic-yellow hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          aria-label={t("reserve.download_the_list_of_bars_as")}
        >
          <Download className="size-3.5" aria-hidden />
          JSON
        </button>
      </div>
      <table className="w-full table-fixed border border-border text-sm" data-testid="gold-bars">
        <thead className="bg-surface-2 text-left text-[10px] font-semibold tracking-[0.14em] text-muted uppercase">
          <tr>
            <th scope="col" className="hidden w-12 px-3 py-2 sm:table-cell">
              #
            </th>
            <th scope="col" className="px-3 py-2">
              {t("reserve.serial_number")}
            </th>
            <th scope="col" className="hidden px-3 py-2 sm:table-cell">
              {t("reserve.refiner")}
            </th>
            <th scope="col" className="hidden w-16 px-3 py-2 text-right md:table-cell">
              {t("reserve.fineness")}
            </th>
            <th scope="col" className="w-28 px-3 py-2 text-right">
              {t("reserve.fine_gold")}
            </th>
            <th scope="col" className="hidden w-32 px-3 py-2 lg:table-cell">
              {t("reserve.trust_folio")}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {shown.map((b) => (
            <tr key={b.indice} data-testid="gold-bar" data-serial={b.numero_serie}>
              <td className="hidden px-3 py-2.5 font-mono text-xs text-muted tabular-nums sm:table-cell">{b.indice}</td>
              <td className="min-w-0 px-3 py-2.5">
                <span className="block truncate font-mono font-semibold text-ink">{b.numero_serie}</span>
                <span className="block truncate text-xs text-muted sm:hidden">{b.refinador}</span>
              </td>
              <td className="hidden truncate px-3 py-2.5 text-ink-2 sm:table-cell">{b.refinador}</td>
              <td className="hidden px-3 py-2.5 text-right font-mono text-xs text-ink-2 md:table-cell">{b.ley}</td>
              <td className="px-3 py-2.5 text-right font-mono text-ink tabular-nums">{formatGrams(b.peso_fino_mg)}</td>
              <td className="hidden truncate px-3 py-2.5 font-mono text-xs text-ink-2 lg:table-cell">
                {b.folio_fideicomiso}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {bars.length > shown.length ? (
        <Button type="button" variant="secondary" size="sm" onClick={() => setAll(true)}>
          {tx("reserve.show_all_bars", { value: bars.length.toLocaleString(LOCALE) })}
        </Button>
      ) : null}
      <p className="text-xs leading-relaxed text-muted">
        {t("reserve.to_check_it_yourself_write_sc")}
      </p>
    </section>
  );
}
