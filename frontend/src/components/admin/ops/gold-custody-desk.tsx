"use client";

import { formatDate } from "@/components/ui/data";
import { ActionButton } from "@/components/admin/stale";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { CustodyCheckDialog, type CustodyCheck } from "@/components/admin/ops/gold-custody-dialog";
import { opsMessage } from "@/components/admin/ops/use-ops-submit";
import { DataTable, type Column } from "@/components/ui/data";
import { Alert, Badge, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { ConstanciaFiduciaria, Uuid } from "@/lib/api/types";
import { formatGrams } from "@/lib/gold";
import { inventoryFields, trustKind } from "@/lib/gold-custody";
import { inventoryHash } from "@/lib/gold-reserve";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { CustodyBar, CustodyConsole, CustodyTrust, CustodyTrustDetail } from "@/types/gold-custody";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";
import { tx } from "@/lib/i18n/rich";

type Loaded<T> = { data: T | null; error: unknown };

/** Loads `load(signal)` again whenever it or `version` changes, keeping the last data on screen. */
function useLoaded<T>(load: ((signal: AbortSignal) => Promise<T>) | null, version: unknown): Loaded<T> {
  const router = useRouter();
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null });
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, error: null });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        setState((s) => ({ ...s, error }));
      },
    );
    return () => controller.abort();
  }, [load, version, router]);
  return state;
}

function Hash({ value, testId }: { value: string; testId?: string }) {
  return (
    <code className="font-mono text-xs break-all text-ink" data-testid={testId}>
      {value}
    </code>
  );
}

function TrustBadge({ trust }: { trust: CustodyTrust }) {
  const kind = trustKind(trust);
  return (
    <Badge tone={kind.tone}>
      <span data-testid="ops-gold-trust-kind" data-demo={trust.es_demostracion}>
        {kind.label}
      </span>
    </Badge>
  );
}

function AttestationMatch({ trust }: { trust: CustodyTrust }) {
  if (trust.constancia === null) return <Badge tone="neutral">{t("ops.no_attestation")}</Badge>;
  return trust.constancia_coincide ? (
    <Badge tone="verified">{t("ops.attestation_matches")}</Badge>
  ) : (
    <Badge tone="warning">{t("ops.differs_from_the_latest_attestation")}</Badge>
  );
}


function BarsTable({
  bars,
  selected,
  onToggle,
}: {
  bars: CustodyBar[];
  selected: ReadonlySet<Uuid>;
  onToggle: (id: Uuid) => void;
}) {
  const held = (b: CustodyBar) => b.estado === "EN_CUSTODIA";
  const columns: Column<CustodyBar>[] = [
    {
      key: "select",
      header: t("ops.select_to_take_out"),
      quiet: true,
      width: "3rem",
      stack: "hidden",
      cell: (b) =>
        held(b) ? (
          <input
            type="checkbox"
            checked={selected.has(b.id)}
            onChange={() => onToggle(b.id)}
            aria-label={t("ops.select_of", { numero_serie: b.numero_serie, refinador: b.refinador })}
            className="size-4 accent-accent"
          />
        ) : null,
    },
    { key: "serial", header: t("ops.serial_number"), width: "10rem", mono: true, stack: "primary", cell: (b) => <span className="text-ink">{b.numero_serie}</span> },
    { key: "refiner", header: t("ops.refiner"), cell: (b) => <span className="block break-words whitespace-normal">{b.refinador}</span> },
    { key: "fineness", header: t("ops.fineness"), width: "4.5rem", numeric: true, stack: "hidden", cell: (b) => b.ley },
    {
      key: "weight",
      header: t("ops.fine_weight"),
      unit: "g",
      width: "8rem",
      numeric: true,
      stack: "amount",
      cell: (b) => <span className="text-gold-data">{formatGrams(b.peso_fino_mg).replace(/ g$/, "")}</span>,
      live: true,
    },
    { key: "location", header: t("ops.vault_location"), width: "14.5rem", stack: "hidden", cell: (b) => <span className="block break-words whitespace-normal">{b.ubicacion_boveda}</span> },
    {
      key: "status",
      header: t("ops.status"),
      width: "11rem",
      cell: (b) => (
        <span className="block">
          <Badge tone={held(b) ? "verified" : "neutral"}>{held(b) ? t("ops.in_custody") : t("ops.taken_out")}</Badge>
          <span className="mt-0.5 block text-xs text-muted max-sm:hidden">
            <MxTime at={held(b) || b.retirado_en === null ? b.ingresado_en : b.retirado_en} />
          </span>
        </span>
      ),
      live: true,
    },
    {
      key: "hash",
      header: t("ops.in_the_inventory_hash"),
      width: "11.5rem",
      cell: (b) => (
        <span className="block">
          {held(b) ? t("ops.yes") : t("ops.no_2")}
          <span className="block text-xs whitespace-normal text-muted max-sm:hidden">
            {b.en_ultimo_corte ? t("ops.published_in_the_latest_cut") : t("ops.not_in_the_latest_cut")}
          </span>
        </span>
      ),
    },
  ];
  return (
    <DataTable
      caption={t("ops.serial_number")}
      columns={columns}
      rows={bars}
      rowKey={(b) => b.id}
      rowProps={(b) => ({ "data-testid": "ops-gold-bar", "data-estado": b.estado })}
      fits="xl"
      minWidth="74rem"
      testId="ops-gold-bars"
    />
  );
}

function Attestations({ rows }: { rows: ConstanciaFiduciaria[] }) {
  if (rows.length === 0) {
    return <p className="text-[13px] text-muted">{t("ops.the_fiduciary_has_not_attested_to")}</p>;
  }
  return (
    <ul className="divide-y divide-rule border-y border-rule" data-testid="ops-gold-attestations">
      {rows.map((a) => (
        <li key={a.fecha_constancia} className="px-4 py-3">
          <Facts
            rows={[
              [t("ops.date"), formatDate(a.fecha_constancia)],
              [t("ops.states"), t(isOne(a.num_lingotes) ? "ops.one_bar" : "ops.bars", { num_lingotes: a.num_lingotes, peso_fino_total_mg: formatGrams(a.peso_fino_total_mg) })],
              [t("ops.inventory_hash"), a.hash_inventario ? <Hash key="i" value={a.hash_inventario} /> : t("ops.not_stated")],
              [t("ops.signed_document"), a.referencia_documento],
              [t("ops.document_sha_256"), <Hash key="d" value={a.documento_sha256} />],
              [t("ops.registered"), <MxTime key="r" at={a.registrada_en} />],
            ]}
          />
        </li>
      ))}
    </ul>
  );
}

/** The trust's hash recomputed from its bars, here, against the API's. */
function TrustHash({ detail }: { detail: CustodyTrustDetail }) {
  const [result, setResult] = useState<{ of: CustodyTrustDetail; ok: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    inventoryHash(inventoryFields(detail, detail.lingotes)).then(
      (hash) => alive && setResult({ of: detail, ok: hash === detail.hash_inventario }),
      () => alive && setResult({ of: detail, ok: false }),
    );
    return () => {
      alive = false;
    };
  }, [detail]);
  const checked = result?.of === detail ? result.ok : null;
  return (
    <span className="space-y-1">
      <Hash value={detail.hash_inventario} testId="ops-gold-trust-hash" />
      <span className="block text-xs" data-testid="ops-gold-hash-check" data-ok={checked ?? undefined}>
        {checked === null ? (
          <span className="text-muted">{t("ops.recomputing_it_in_this_browser")}</span>
        ) : checked ? (
          <span className="text-verified">{t("ops.recomputed_in_this_browser_from_the")}</span>
        ) : (
          <span className="text-danger">{t("ops.recomputed_in_this_browser_from_the_2")}</span>
        )}
      </span>
    </span>
  );
}

function TrustDetail({
  trustId,
  token,
  version,
}: {
  trustId: Uuid;
  token: string;
  version: unknown;
}) {
  const load = useCallback((signal: AbortSignal) => api.opsGoldTrust(token, trustId, signal), [token, trustId]);
  const { data, error } = useLoaded(load, version);
  const [selected, setSelected] = useState<ReadonlySet<Uuid>>(new Set());
  const [check, setCheck] = useState<CustodyCheck | null>(null);

  if (data === null) {
    return error ? (
      <div className="p-4">
        <Alert tone="error">{opsMessage(error)}</Alert>
      </div>
    ) : (
      <div className="p-4" aria-busy="true">
        <Skeleton className="h-48" />
      </div>
    );
  }
  const chosen = data.lingotes.filter((b) => b.estado === "EN_CUSTODIA" && selected.has(b.id));
  // A demo trust takes nothing outside demo mode, nor does an inactive one; its bars can still leave.
  const accepts = data.activo && data.en_uso;
  return (
    <div data-testid="ops-gold-detail" data-id={data.id}>
      {data.es_demostracion ? (
        <div className="px-5 pt-4">
          <Alert band tone="warning" title={t("ops.demo_trust")}>
            {t("ops.neither_this_trust_nor_its_bars")}
          </Alert>
        </div>
      ) : null}
      <Section title={t("ops.trust")}>
        <Facts
          rows={[
            [t("ops.fiduciary"), data.institucion_fiduciaria],
            [t("ops.folio"), data.folio_fideicomiso],
            [t("ops.contract"), data.irrevocable ? t("ops.administration_and_custody_irrevocable") : data.tipo_contrato],
            [t("ops.clients_gold"), formatGrams(data.clientes_mg)],
            [t("ops.bars_in_custody"), isOne(data.num_lingotes) ? t("ops.one_bar", { peso_fino_total_mg: formatGrams(data.lingotes_mg) }) : t("ops.bars_2", { num_lingotes: data.num_lingotes, lingotes_mg: formatGrams(data.lingotes_mg) })],
            [t("ops.not_backing_clients"), formatGrams(data.libre_mg)],
            [t("ops.hash_of_its_bars"), <TrustHash key="h" detail={data} />],
          ]}
        />
      </Section>
      <Section
        title={t("ops.bars_3")}
        action={
          <span className="flex flex-wrap justify-end gap-2">
            <ActionButton
              variant="secondary"
              size="sm"
              disabled={chosen.length === 0}
              onClick={() => setCheck({ kind: "withdrawal", bars: chosen })}
              data-testid="ops-gold-check-withdrawal"
            >
              {tx("ops.check_taking_out", { choice: chosen.length > 0 ? ` (${chosen.length})` : "" })}
            </ActionButton>
            <ActionButton
              size="sm"
              disabled={!accepts}
              onClick={() => setCheck({ kind: "batch" })}
              data-testid="ops-gold-check-batch"
            >
              {t("ops.check_new_bars")}
            </ActionButton>
          </span>
        }
      >
        {data.lingotes.length === 0 ? (
          <p className="text-[13px] text-muted">{t("ops.no_bars_are_registered_in_this")}</p>
        ) : (
          <BarsTable
            bars={data.lingotes}
            selected={selected}
            onToggle={(id) =>
              setSelected((s) => {
                const next = new Set(s);
                if (!next.delete(id)) next.add(id);
                return next;
              })
            }
          />
        )}
      </Section>
      <Section
        title={t("ops.fiduciary_attestations")}
        action={
          <ActionButton
            size="sm"
            disabled={!accepts}
            onClick={() => setCheck({ kind: "attestation" })}
            data-testid="ops-gold-check-attestation"
          >
            {t("ops.check_an_attestation")}
          </ActionButton>
        }
      >
        <Attestations rows={data.constancias} />
      </Section>
      {check ? <CustodyCheckDialog trust={data} check={check} token={token} onClose={() => setCheck(null)} /> : null}
    </div>
  );
}

function Summary({ data }: { data: CustodyConsole }) {
  const cut = data.ultimo_corte;
  return (
    <Section title={t("ops.gold_in_custody")}>
      <Facts
        rows={[
          [
            t("ops.clients_gold"),
            `${formatGrams(data.clientes_mg)} ${data.reserva_100 ? t("ops.100_held_in_trust") : t("ops.does_not_match_the_reserve")}`,
          ],
          [t("ops.bars_in_custody"), isOne(data.num_lingotes) ? t("ops.one_bar", { peso_fino_total_mg: formatGrams(data.lingotes_mg) }) : t("ops.bars_2", { num_lingotes: data.num_lingotes, lingotes_mg: formatGrams(data.lingotes_mg) })],
          [
            t("ops.inventory_digest_sc_por_v1_lingotes"),
            <Hash key="h" value={data.hash_inventario} testId="ops-gold-inventory-hash" />,
          ],
          [
            t("ops.latest_reserve_cut"),
            cut ? (
              <span key="c">
                <MxTime at={cut.creado_en} />
                {cut.coincide ? t("ops.same_inventory") : t("ops.the_inventory_has_changed_since")}
              </span>
            ) : (
              t("ops.none_with_gold_yet")
            ),
          ],
          [
            t("ops.custody_fee_read_only"),
            <ul key="f" data-testid="ops-gold-fees">
              {data.tarifas.map((entry) => (
                <li key={entry.vigente_desde}>
                  {tx("ops.basis_points_a_year_from", { tasa_anual_pb: entry.tasa_anual_pb, vigente_desde: formatDate(entry.vigente_desde), choice: entry.vigente ? t("ops.in_force") : "" })}
                </li>
              ))}
            </ul>,
          ],
        ]}
      />
    </Section>
  );
}

/**
 * The gold custody tab of the operations console (risk 62): the trusts with
 * their bars, their fiduciary's attestations and the fee, all read-only, and
 * the check of a change before it is registered. The console registers
 * nothing: no role of the application may write these tables, so a check
 * that passes ends in the statement the schema owner runs.
 */
export function GoldCustodyDesk({
  token,
  version,
  selectedId,
  onSelect,
}: {
  token: string;
  /** Changes when the console refreshes: the tab loads again with it. */
  version: unknown;
  selectedId: string | null;
  onSelect: (id: Uuid) => void;
}) {
  const load = useCallback((signal: AbortSignal) => api.opsGoldCustody(token, signal), [token]);
  const { data, error } = useLoaded(load, version);

  if (data === null) {
    return error ? (
      <div className="p-4">
        <Alert tone="error" title={t("ops.could_not_load_the_gold_in")}>
          {opsMessage(error)}
        </Alert>
      </div>
    ) : (
      <div className="space-y-2 p-4" aria-busy="true">
        <Skeleton className="h-28" />
        <Skeleton className="h-48" />
      </div>
    );
  }
  const current = data.fideicomisos.find((entry) => entry.id === selectedId) ?? data.fideicomisos[0] ?? null;
  return (
    <div data-testid="ops-gold-custody">
      {/* The tab's name, for the heading order: the sections below are one level further in. */}
      <h2 className="sr-only">{t("ops.gold_custody")}</h2>
      <div className="space-y-2 px-5 pt-4">
        {error ? <Alert band tone="warning">{tx("ops.showing_the_last_data_received", { error: opsMessage(error) })}</Alert> : null}
        <Alert band tone="info" title={t("ops.this_console_checks_changes_it_does")}>
          {t("ops.bars_and_attestations_are_registered_by")}
        </Alert>
      </div>
      <Summary data={data} />
      {current === null ? (
        <p className="px-5 py-10 text-center text-sm text-muted">{t("ops.no_trust_is_registered")}</p>
      ) : (
        <>
          <ul className="divide-y divide-border border-b border-border" aria-label={t("ops.trusts")}>
            {data.fideicomisos.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  aria-pressed={entry.id === current.id}
                  onClick={() => onSelect(entry.id)}
                  className={cx(
                    "flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-left transition hover:bg-surface-2",
                    "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                    entry.id === current.id && "bg-surface-2",
                  )}
                  data-testid="ops-gold-trust"
                  data-id={entry.id}
                >
                  {/* On a phone the trust's name and folio take the first line whole. */}
                  <span className="min-w-0 basis-full sm:basis-0 sm:grow">
                    <span className="block text-sm font-semibold break-words text-ink">{entry.institucion_fiduciaria}</span>
                    <span className="block font-mono text-xs text-muted">{entry.folio_fideicomiso}</span>
                  </span>
                  <span className="text-xs text-ink-2 tabular-nums">
                    {tx("ops.bars_2", { num_lingotes: entry.num_lingotes, lingotes_mg: formatGrams(entry.lingotes_mg) })}
                  </span>
                  <AttestationMatch trust={entry} />
                  <TrustBadge trust={entry} />
                </button>
              </li>
            ))}
          </ul>
          <TrustDetail
            key={current.id}
            trustId={current.id}
            token={token}
            version={version}
          />
        </>
      )}
    </div>
  );
}
