"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { CustodyCheckDialog, type CustodyCheck } from "@/components/admin/ops/gold-custody-dialog";
import { GoldRequests } from "@/components/admin/ops/gold-requests";
import { opsMessage } from "@/components/admin/ops/use-ops-submit";
import { Alert, Badge, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { ConstanciaFiduciaria, Uuid } from "@/lib/api/types";
import { formatGrams } from "@/lib/gold";
import { inventoryFields, trustKind } from "@/lib/gold-custody";
import { inventoryHash } from "@/lib/gold-reserve";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { CustodyBar, CustodyConsole, CustodyTrust, CustodyTrustDetail } from "@/types/gold-custody";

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
  if (trust.constancia === null) return <Badge tone="neutral">No attestation</Badge>;
  return trust.constancia_coincide ? (
    <Badge tone="verified">Attestation matches</Badge>
  ) : (
    <Badge tone="warning">Differs from the latest attestation</Badge>
  );
}

const TH = "px-3 py-2 text-left text-[11px] font-semibold tracking-[0.08em] text-muted uppercase";
const TD = "px-3 py-2 align-top text-[13px] text-ink-2";

function BarsTable({
  bars,
  selected,
  onToggle,
}: {
  bars: CustodyBar[];
  selected: ReadonlySet<Uuid>;
  onToggle: (id: Uuid) => void;
}) {
  return (
    <div className="overflow-x-auto border border-border">
      <table className="w-full min-w-[52rem]" data-testid="ops-gold-bars">
        <thead className="border-b border-border bg-surface-2">
          <tr>
            <th className={TH}>
              <span className="sr-only">Select to take out</span>
            </th>
            <th className={TH}>Serial number</th>
            <th className={TH}>Refiner</th>
            <th className={TH}>Fineness</th>
            <th className={cx(TH, "text-right")}>Fine weight</th>
            <th className={TH}>Vault location</th>
            <th className={TH}>Status</th>
            <th className={TH}>In the inventory hash</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {bars.map((b) => {
            const held = b.estado === "EN_CUSTODIA";
            return (
              <tr key={b.id} data-testid="ops-gold-bar" data-estado={b.estado}>
                <td className={TD}>
                  {held ? (
                    <input
                      type="checkbox"
                      checked={selected.has(b.id)}
                      onChange={() => onToggle(b.id)}
                      aria-label={`Select ${b.numero_serie} of ${b.refinador}`}
                      className="size-4 accent-accent"
                    />
                  ) : null}
                </td>
                <td className={cx(TD, "font-mono text-ink")}>{b.numero_serie}</td>
                <td className={TD}>{b.refinador}</td>
                <td className={cx(TD, "tabular-nums")}>{b.ley}</td>
                <td className={cx(TD, "text-right text-ink tabular-nums")}>{formatGrams(b.peso_fino_mg)}</td>
                <td className={TD}>{b.ubicacion_boveda}</td>
                <td className={TD}>
                  <Badge tone={held ? "verified" : "neutral"}>{held ? "In custody" : "Taken out"}</Badge>
                  <span className="mt-1 block text-xs text-muted">
                    <MxTime at={held || b.retirado_en === null ? b.ingresado_en : b.retirado_en} />
                  </span>
                </td>
                <td className={TD}>
                  {held ? "Yes" : "No"}
                  <span className="block text-xs text-muted">
                    {b.en_ultimo_corte ? "Published in the latest cut" : "Not in the latest cut"}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Attestations({ rows }: { rows: ConstanciaFiduciaria[] }) {
  if (rows.length === 0) {
    return <p className="text-[13px] text-muted">The fiduciary has not attested to this trust&apos;s bars yet.</p>;
  }
  return (
    <ul className="divide-y divide-border border border-border" data-testid="ops-gold-attestations">
      {rows.map((a) => (
        <li key={a.fecha_constancia} className="px-4 py-3">
          <Facts
            rows={[
              ["Date", a.fecha_constancia],
              ["States", `${a.num_lingotes} bars, ${formatGrams(a.peso_fino_total_mg)}`],
              ["Inventory hash", a.hash_inventario ? <Hash key="i" value={a.hash_inventario} /> : "Not stated"],
              ["Signed document", a.referencia_documento],
              ["Document SHA-256", <Hash key="d" value={a.documento_sha256} />],
              ["Registered", <MxTime key="r" at={a.registrada_en} />],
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
          <span className="text-muted">Recomputing it in this browser…</span>
        ) : checked ? (
          <span className="text-verified">Recomputed in this browser from the bars below: it matches.</span>
        ) : (
          <span className="text-danger">Recomputed in this browser from the bars below: it does not match.</span>
        )}
      </span>
    </span>
  );
}

function TrustDetail({
  trustId,
  token,
  version,
  onRequested,
}: {
  trustId: Uuid;
  token: string;
  version: unknown;
  onRequested: () => void;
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
          <Alert tone="warning" title="Demo trust">
            Neither this trust nor its bars exist. It is never used outside demo mode.
          </Alert>
        </div>
      ) : null}
      <Section title="Trust">
        <Facts
          rows={[
            ["Fiduciary", data.institucion_fiduciaria],
            ["Folio", data.folio_fideicomiso],
            ["Contract", data.irrevocable ? "Administration and custody, irrevocable" : data.tipo_contrato],
            ["Clients' gold", formatGrams(data.clientes_mg)],
            ["Bars in custody", `${data.num_lingotes} bars, ${formatGrams(data.lingotes_mg)}`],
            ["Not backing clients", formatGrams(data.libre_mg)],
            ["Hash of its bars", <TrustHash key="h" detail={data} />],
          ]}
        />
      </Section>
      <Section
        title="Bars"
        action={
          <span className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={chosen.length === 0}
              onClick={() => setCheck({ kind: "withdrawal", bars: chosen })}
              data-testid="ops-gold-check-withdrawal"
            >
              Check taking out{chosen.length > 0 ? ` (${chosen.length})` : ""}
            </Button>
            <Button
              size="sm"
              disabled={!accepts}
              onClick={() => setCheck({ kind: "batch" })}
              data-testid="ops-gold-check-batch"
            >
              Check new bars
            </Button>
          </span>
        }
      >
        {data.lingotes.length === 0 ? (
          <p className="text-[13px] text-muted">No bars are registered in this trust.</p>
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
        title="Fiduciary attestations"
        action={
          <Button
            size="sm"
            disabled={!accepts}
            onClick={() => setCheck({ kind: "attestation" })}
            data-testid="ops-gold-check-attestation"
          >
            Check an attestation
          </Button>
        }
      >
        <Attestations rows={data.constancias} />
      </Section>
      {check ? (
        <CustodyCheckDialog
          trust={data}
          check={check}
          token={token}
          onClose={() => setCheck(null)}
          onRequested={() => {
            setCheck(null);
            setSelected(new Set());
            onRequested();
          }}
        />
      ) : null}
    </div>
  );
}

function Summary({ data }: { data: CustodyConsole }) {
  const cut = data.ultimo_corte;
  return (
    <Section title="Gold in custody">
      <Facts
        rows={[
          [
            "Clients' gold",
            `${formatGrams(data.clientes_mg)} ${data.reserva_100 ? "(100% held in trust)" : "(does not match the reserve)"}`,
          ],
          ["Bars in custody", `${data.num_lingotes} bars, ${formatGrams(data.lingotes_mg)}`],
          [
            "Inventory digest (SC-POR-v1:lingotes)",
            <Hash key="h" value={data.hash_inventario} testId="ops-gold-inventory-hash" />,
          ],
          [
            "Latest reserve cut",
            cut ? (
              <span key="c">
                <MxTime at={cut.creado_en} />
                {cut.coincide ? ", same inventory" : ", the inventory has changed since"}
              </span>
            ) : (
              "None with gold yet"
            ),
          ],
          [
            "Custody fee (read-only)",
            <ul key="f" data-testid="ops-gold-fees">
              {data.tarifas.map((t) => (
                <li key={t.vigente_desde}>
                  {t.tasa_anual_pb} basis points a year from {t.vigente_desde}
                  {t.vigente ? " (in force)" : ""}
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
 * their bars, their fiduciary's attestations and the fee, and the changes to
 * them. A change is checked, then requested by one operator and approved by
 * another one (migration 0039): only the database's own functions write these
 * tables, and only with two different people and sessions.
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
  // A request or a decision reloads the tab without waiting for the console's next refresh.
  const [changes, setChanges] = useState(0);
  const [requested, setRequested] = useState(false);
  const reload = useCallback(() => {
    setRequested(false);
    setChanges((n) => n + 1);
  }, []);
  const loadVersion = `${String(version)}:${changes}`;
  const load = useCallback((signal: AbortSignal) => api.opsGoldCustody(token, signal), [token]);
  const { data, error } = useLoaded(load, loadVersion);
  const loadRequests = useCallback((signal: AbortSignal) => api.opsGoldRequests(token, signal), [token]);
  const requests = useLoaded(loadRequests, loadVersion);

  if (data === null) {
    return error ? (
      <div className="p-4">
        <Alert tone="error" title="Could not load the gold in custody">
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
  const current = data.fideicomisos.find((t) => t.id === selectedId) ?? data.fideicomisos[0] ?? null;
  return (
    <div data-testid="ops-gold-custody">
      <div className="space-y-2 px-5 pt-4">
        {error ? <Alert tone="warning">Showing the last data received. {opsMessage(error)}</Alert> : null}
        <Alert tone="info" title="Every change needs two operators">
          One operator checks and requests a change to the bars or attestations; another one approves it from their own
          sign-in, and only then is it registered.
        </Alert>
        {requested ? (
          <Alert tone="success">
            <span data-testid="ops-gold-requested">Requested. Another operator has to approve it before anything is registered.</span>
          </Alert>
        ) : null}
        {requests.error ? <Alert tone="warning">Could not load the requests. {opsMessage(requests.error)}</Alert> : null}
      </div>
      {requests.data ? <GoldRequests rows={requests.data} token={token} onChanged={reload} /> : null}
      <Summary data={data} />
      {current === null ? (
        <p className="px-5 py-10 text-center text-sm text-muted">No trust is registered.</p>
      ) : (
        <>
          <ul className="divide-y divide-border border-b border-border" aria-label="Trusts">
            {data.fideicomisos.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  aria-pressed={t.id === current.id}
                  onClick={() => onSelect(t.id)}
                  className={cx(
                    "flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-left transition hover:bg-surface-2",
                    "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none focus-visible:ring-inset",
                    t.id === current.id && "bg-surface-2",
                  )}
                  data-testid="ops-gold-trust"
                  data-id={t.id}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-ink">{t.institucion_fiduciaria}</span>
                    <span className="block font-mono text-xs text-muted">{t.folio_fideicomiso}</span>
                  </span>
                  <span className="text-xs text-ink-2 tabular-nums">
                    {t.num_lingotes} bars, {formatGrams(t.lingotes_mg)}
                  </span>
                  <AttestationMatch trust={t} />
                  <TrustBadge trust={t} />
                </button>
              </li>
            ))}
          </ul>
          <TrustDetail
            key={current.id}
            trustId={current.id}
            token={token}
            version={loadVersion}
            onRequested={() => {
              reload();
              setRequested(true);
            }}
          />
        </>
      )}
    </div>
  );
}
