"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Gem, XCircle } from "lucide-react";

import { HashText, formatDate, formatDateTime } from "@/components/ui/data";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { ConstanciaFiduciaria, CorteReserva, InventarioCorte } from "@/lib/api/types";
import { formatGrams } from "@/lib/gold";
import { INVENTORY_MESSAGES, auditInventory, type InventoryAudit, type TrustAudit } from "@/lib/gold-reserve";
import { defaultEngine } from "@/lib/merkle-verifier";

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

export function GoldCustody({ cut }: { cut: CorteReserva | null }) {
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
              : `The list of bars cannot be verified: ${error instanceof Error ? error.message : "it is malformed"}.`,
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

  const status =
    load.status === "ready" ? (load.audit.ok ? "verified" : "failed") : cut === null ? "loading" : load.status;
  return (
    <section
      id="gold"
      ref={sectionRef}
      aria-labelledby="gold-custody-title"
      className="scroll-mt-20 border border-border bg-surface"
      data-testid="gold-custody"
      data-status={status}
    >
      <div className="space-y-6 p-5 sm:p-7">
        <header className="space-y-2">
          <p className="inline-flex items-center gap-2 text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
            <Gem className="size-3.5" aria-hidden /> Allocated gold · custody trust
          </p>
          <h2 id="gold-custody-title" className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            The bars behind the gold
          </h2>
          <p className="max-w-3xl text-sm leading-relaxed text-ink-2">
            The gold clients hold is fine gold (999.9) in numbered bars, held by an irrevocable administration and
            custody trust (fideicomiso de administración y custodia) outside our balance sheet. Each snapshot publishes
            the list of the bars in custody, never where they sit in the vault. Your browser rehashes the list and
            checks it against the snapshot.
          </p>
        </header>

        {status === "loading" && load.status !== "error" ? (
          <div className="space-y-3" role="status" aria-busy="true">
            <span className="sr-only">Loading the list of bars…</span>
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : null}
        {load.status === "none" ? (
          <Alert tone="info" title="No gold in this snapshot">
            This snapshot was published before gold custody began. The next one includes the gold and its bars.
          </Alert>
        ) : null}
        {load.status === "error" ? (
          <Alert tone="error" title="Could not verify the list of bars">
            <p>{load.message}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Retry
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
          audit.ok ? "border-synthetic-yellow bg-synthetic-yellow/[0.06]" : "border-danger bg-danger-soft",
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
            {audit.ok ? "The list of bars checks out in your browser" : "The list of bars does not check out"}
          </p>
          {audit.ok ? (
            <p className="text-ink-2">
              {audit.bars.toLocaleString("en-US")} {audit.bars === 1 ? "bar" : "bars"} of {formatGrams(audit.weightMg)}{" "}
              fine gold hash to the inventory the snapshot of {formatDateTime(inventory.creado_en)} published. They
              weigh at least the {formatGrams(heldMg)} held for clients, which covers the {formatGrams(owedMg)} owed to
              them.
            </p>
          ) : (
            <ul className="list-disc space-y-0.5 pl-4 text-ink-2" data-testid="gold-inventory-issues">
              {audit.issues.map((issue) => (
                <li key={issue}>{INVENTORY_MESSAGES[issue]}</li>
              ))}
            </ul>
          )}
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
            Inventory hash, recomputed:
            <HashText value={audit.hash} head={10} tail={6} label="recomputed inventory hash" />
          </p>
        </div>
      </div>

      {audit.demo ? (
        <Alert tone="warning" title="Demo trust">
          These bars are simulated for the demo: they do not exist, and no fiduciary holds them.
        </Alert>
      ) : null}

      <Trusts trusts={audit.trusts} inventory={inventory} />
      <Bars inventory={inventory} />
    </div>
  );
}

const CONTRACTS: Record<string, string> = { ADMINISTRACION_Y_CUSTODIA: "Administration and custody trust" };

function Trusts({ trusts, inventory }: { trusts: TrustAudit[]; inventory: InventarioCorte }) {
  return (
    <section aria-labelledby="gold-trusts-title" className="space-y-3">
      <h3 id="gold-trusts-title" className="text-sm font-semibold text-ink">
        {trusts.length === 1 ? "The trust" : `The ${trusts.length} trusts`}
      </h3>
      <ul className="divide-y divide-border border border-border">
        {trusts.map((t, i) => (
          <li
            key={`${t.institution}-${t.folio}`}
            className="space-y-3 px-4 py-4"
            data-testid="gold-trust"
            data-folio={t.folio}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <p className="font-semibold text-ink">{t.institution}</p>
              <p className="font-mono text-xs text-ink-2">Folio {t.folio}</p>
            </div>
            <p className="text-xs text-muted">
              {CONTRACTS[t.contract] ?? t.contract}
              {t.irrevocable ? " · irrevocable" : ""}
              {t.demo ? " · demo" : ""}
            </p>
            <dl className="grid gap-px bg-border ring-1 ring-border sm:grid-cols-3">
              <Figure label="Bars" value={t.bars.toLocaleString("en-US")} />
              <Figure label="Fine gold" value={formatGrams(t.weightMg)} />
              <div className="min-w-0 bg-surface-2 px-3.5 py-2.5">
                <dt className="text-[10px] tracking-[0.16em] text-muted uppercase">Its bars&apos; hash</dt>
                <dd className="mt-1 text-xs text-ink-2">
                  <HashText value={t.hash} head={8} tail={4} label={`trust ${t.folio} hash`} />
                </dd>
              </div>
            </dl>
            <Attestation attestation={inventory.fideicomisos[i]?.constancia ?? null} state={t.attestation} />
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
        No attestation from the fiduciary yet.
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
        Fiduciary&apos;s attestation of {formatDate(attestation.fecha_constancia)}:{" "}
        {attestation.num_lingotes.toLocaleString("en-US")} {attestation.num_lingotes === 1 ? "bar" : "bars"},{" "}
        {formatGrams(attestation.peso_fino_total_mg)} ·{" "}
        <span className={state === "matches" ? "font-semibold text-synthetic-yellow" : "font-semibold text-ink"}>
          {state === "matches" ? "the same as these bars" : "not the same as these bars"}
        </span>
      </p>
      {state === "differs" ? (
        <p className="text-muted">
          An attestation is dated before the snapshot: bars deposited or withdrawn since then make the two differ.
        </p>
      ) : null}
      <p className="flex flex-wrap items-center gap-x-2 text-muted">
        Signed document (SHA-256):
        <HashText value={attestation.documento_sha256} head={8} tail={4} label="attestation document hash" />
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
          Bars in custody
        </h3>
        <button
          type="button"
          onClick={download}
          className="inline-flex h-9 items-center gap-1.5 border border-border-strong px-3 text-[11px] font-semibold tracking-[0.14em] text-ink-2 uppercase hover:border-synthetic-yellow hover:text-synthetic-yellow focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
          aria-label="Download the list of bars as JSON"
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
              Serial number
            </th>
            <th scope="col" className="hidden px-3 py-2 sm:table-cell">
              Refiner
            </th>
            <th scope="col" className="hidden w-16 px-3 py-2 text-right md:table-cell">
              Fineness
            </th>
            <th scope="col" className="w-28 px-3 py-2 text-right">
              Fine gold
            </th>
            <th scope="col" className="hidden w-32 px-3 py-2 lg:table-cell">
              Trust folio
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
          Show all {bars.length.toLocaleString("en-US")} bars
        </Button>
      ) : null}
      <p className="text-xs leading-relaxed text-muted">
        To check it yourself: write “SC-POR-v1:lingotes”, the number of bars and, for each bar in the order listed, its
        fiduciary, folio, refiner, serial number, fineness (one decimal), fine gold in milligrams (eight decimals) and
        CUSTODIA (DEMOSTRACION for a demo bar). Each field is its length in UTF-8 bytes, a colon and the value; join
        them with “|”. The SHA-256 of that text is the inventory hash.
      </p>
    </section>
  );
}
