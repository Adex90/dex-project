"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Plus, ShieldCheck, UserMinus } from "lucide-react";

import { useStepUp } from "@/components/security/step-up-provider";
import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { BeneficiarioControlador, VistaBeneficiariosControladores } from "@/lib/api/types";
import {
  DOCUMENTS,
  DOCUMENT_LABELS,
  EMPTY_OWNER,
  MECHANISMS,
  MECHANISM_LABELS,
  PARTICIPATION_LABELS,
  addOwnerCheck,
  checkOwner,
  checkReason,
  ownerSummary,
  registrantLabel,
  removeOwnerCheck,
  type OwnerDraft,
} from "@/lib/beneficial-owners";

/*
 * A company's beneficial owners (beneficiarios controladores, migration
 * 0037): who owns or controls it. Our KYC desk does not verify a company
 * without at least one, and the ownership declared never adds up to more than
 * 100%. Registering and removing need a fresh check (step-up); nothing is
 * deleted: a removal is recorded with its reason. On /dashboard/verify (the
 * company's record) and /dashboard/treasury; `canEdit` is false for someone
 * acting for the company without the treasury admin's role.
 */

const SELECT =
  "h-10 w-full border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none";

function errorMessage(error: unknown): string {
  return describeError(error);
}

export function BeneficialOwners({
  token,
  canEdit,
  recordStage,
  onUnauthorized,
}: {
  token: string;
  /** The company's own sign-in, or its treasury admin acting for it. */
  canEdit: boolean;
  /**
   * On the verify page, where the company's record stands: the list reloads when it changes, so
   * filing the record opens the form here without a page reload.
   */
  recordStage?: string | null;
  onUnauthorized: () => void;
}) {
  const guard = useStepUp();
  const [view, setView] = useState<VistaBeneficiariosControladores | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<OwnerDraft>(EMPTY_OWNER);
  const [tried, setTried] = useState(false);
  const [adding, setAdding] = useState(false);
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [rowError, setRowError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setView(await api.beneficialOwners(token, signal));
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          onUnauthorized();
          return;
        }
        setLoadError(errorMessage(error));
      }
    },
    [token, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, recordStage]);

  if (!view) {
    return loadError ? (
      <Alert tone="error" title="Could not load the beneficial owners">
        {loadError}
      </Alert>
    ) : (
      <Skeleton className="h-48" />
    );
  }

  const check = checkOwner(draft, view.participacion_vigente);
  const show = (field: keyof typeof check.errors) => (tried ? (check.errors[field] ?? null) : null);
  const set = (patch: Partial<OwnerDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const filed = view.estado_empresa !== null;
  const verified = view.estado_empresa === "VERIFICADA";

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    setFormError(null);
    setNotice(null);
    if (!check.input) return;
    const input = check.input;
    setSending(true);
    try {
      await guard(() => api.addBeneficialOwner(token, input), addOwnerCheck(input.nombre_completo, input.porcentaje_participacion));
      setDraft(EMPTY_OWNER);
      setTried(false);
      setAdding(false);
      setNotice(`${input.nombre_completo} is registered as a beneficial owner.`);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setFormError(errorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const remove = async (owner: BeneficiarioControlador) => {
    const problem = checkReason(reason);
    if (problem) {
      setRowError(problem);
      return;
    }
    setRowError(null);
    setSending(true);
    try {
      await guard(() => api.removeBeneficialOwner(token, owner.id, reason.trim()), removeOwnerCheck(owner.nombre_completo));
      setRemoving(null);
      setReason("");
      setNotice(`${owner.nombre_completo} is no longer a current beneficial owner; the removal is on record.`);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setRowError(errorMessage(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <Card data-testid="beneficial-owners">
      <CardHeader
        icon={<ShieldCheck className="size-4" aria-hidden />}
        eyebrow="Beneficiarios controladores"
        title="Beneficial owners"
        action={
          // Badge renders no extra props: the test id goes on a wrapper.
          <span data-testid="beneficial-owners-total">
            <Badge tone={view.vigentes.length > 0 ? "verified" : "warning"}>{view.participacion_vigente}% declared</Badge>
          </span>
        }
      />
      <div className="space-y-4 px-5 py-4 text-sm">
        <p className="text-ink-2">
          The individuals who own the company, directly or indirectly, or control it by other means. Our KYC desk
          verifies the company with at least one of them; the ownership declared adds up to 100% at most.
          {verified ? " Once verified, the company keeps at least one: register the new one before removing the last." : null}
        </p>
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        {!filed ? (
          <Alert tone="info">File the company&apos;s record first; then register its beneficial owners here.</Alert>
        ) : null}

        {view.vigentes.length === 0 ? (
          <p className="text-muted" data-testid="beneficial-owners-empty">
            No beneficial owners registered yet.
          </p>
        ) : (
          <ul className="divide-y divide-border border border-border" data-testid="beneficial-owners-list">
            {view.vigentes.map((owner) => (
              <li key={owner.id} className="space-y-2 px-4 py-3" data-testid="beneficial-owner">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-ink">{owner.nombre_completo}</p>
                    <p className="text-xs text-muted">{ownerSummary(owner)}</p>
                    <p className="text-xs text-muted">
                      {owner.nacionalidad} · {DOCUMENT_LABELS[owner.documento_tipo]} {owner.documento_numero}
                      {owner.curp ? ` · CURP ${owner.curp}` : ""}
                      {owner.rfc ? ` · RFC ${owner.rfc}` : ""}
                    </p>
                    {owner.descripcion_control ? <p className="text-xs text-ink-2">{owner.descripcion_control}</p> : null}
                    <p className="text-xs text-muted">
                      Registered by {registrantLabel(owner.registrado_por)} on {formatDateTime(owner.registrado_en)}
                    </p>
                  </div>
                  {canEdit && removing !== owner.id ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setRemoving(owner.id);
                        setReason("");
                        setRowError(null);
                      }}
                    >
                      <UserMinus className="size-4" aria-hidden /> Remove
                    </Button>
                  ) : null}
                </div>
                {removing === owner.id ? (
                  <div className="space-y-2 border border-border bg-surface-2 p-3">
                    <Field label="Why they no longer qualify" htmlFor={`baja-${owner.id}`} error={rowError}>
                      <Input
                        id={`baja-${owner.id}`}
                        value={reason}
                        maxLength={300}
                        onChange={(e) => setReason(e.target.value)}
                        invalid={Boolean(rowError)}
                      />
                    </Field>
                    <div className="flex gap-2">
                      <Button variant="danger" size="sm" loading={sending} onClick={() => void remove(owner)}>
                        Confirm removal
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setRemoving(null)}>
                        Keep
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {view.bajas.length > 0 ? (
          <details className="text-xs text-muted">
            <summary className="cursor-pointer">Removed ({view.bajas.length})</summary>
            <ul className="mt-2 space-y-1">
              {view.bajas.map((owner) => (
                <li key={owner.id}>
                  {owner.nombre_completo}: {owner.baja?.motivo} ({owner.baja ? formatDateTime(owner.baja.registrado_en) : ""})
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        {canEdit && filed ? (
          adding ? (
            <form className="space-y-3 border border-border p-4" onSubmit={(e) => void add(e)} noValidate data-testid="beneficial-owner-form">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Full name" htmlFor="ubo-nombre" error={show("fullName")}>
                  <Input id="ubo-nombre" value={draft.fullName} onChange={(e) => set({ fullName: e.target.value })} invalid={Boolean(show("fullName"))} />
                </Field>
                <Field label="Nationality (ISO code)" htmlFor="ubo-nacionalidad" error={show("nationality")}>
                  <Input
                    id="ubo-nacionalidad"
                    value={draft.nationality}
                    maxLength={2}
                    onChange={(e) => set({ nationality: e.target.value.toUpperCase() })}
                    invalid={Boolean(show("nationality"))}
                  />
                </Field>
                <Field label="CURP (required for Mexican nationals)" htmlFor="ubo-curp" error={show("curp")}>
                  <Input id="ubo-curp" value={draft.curp} maxLength={18} onChange={(e) => set({ curp: e.target.value.toUpperCase() })} invalid={Boolean(show("curp"))} />
                </Field>
                <Field label="RFC (optional)" htmlFor="ubo-rfc" error={show("rfc")}>
                  <Input id="ubo-rfc" value={draft.rfc} maxLength={13} onChange={(e) => set({ rfc: e.target.value.toUpperCase() })} invalid={Boolean(show("rfc"))} />
                </Field>
                <div className="space-y-1.5">
                  <label htmlFor="ubo-mecanismo" className="block text-xs font-medium text-ink-2">
                    Control mechanism
                  </label>
                  <select id="ubo-mecanismo" className={SELECT} value={draft.mechanism} onChange={(e) => set({ mechanism: e.target.value as OwnerDraft["mechanism"] })}>
                    {MECHANISMS.map((m) => (
                      <option key={m} value={m}>
                        {MECHANISM_LABELS[m]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="ubo-tipo" className="block text-xs font-medium text-ink-2">
                    Participation
                  </label>
                  <select
                    id="ubo-tipo"
                    className={SELECT}
                    value={draft.participation}
                    onChange={(e) => set({ participation: e.target.value as OwnerDraft["participation"] })}
                  >
                    {(["DIRECTA", "INDIRECTA"] as const).map((p) => (
                      <option key={p} value={p}>
                        {PARTICIPATION_LABELS[p]}
                      </option>
                    ))}
                  </select>
                </div>
                <Field label="Ownership (%)" htmlFor="ubo-porcentaje" error={show("percent")} hint={`${view.participacion_vigente}% already declared`}>
                  <Input id="ubo-porcentaje" inputMode="decimal" value={draft.percent} onChange={(e) => set({ percent: e.target.value })} invalid={Boolean(show("percent"))} />
                </Field>
                <Field label="How they control it (for other means)" htmlFor="ubo-descripcion" error={show("description")}>
                  <Input id="ubo-descripcion" value={draft.description} maxLength={300} onChange={(e) => set({ description: e.target.value })} invalid={Boolean(show("description"))} />
                </Field>
                <div className="space-y-1.5">
                  <label htmlFor="ubo-documento" className="block text-xs font-medium text-ink-2">
                    ID document
                  </label>
                  <select
                    id="ubo-documento"
                    className={SELECT}
                    value={draft.documentType}
                    onChange={(e) => set({ documentType: e.target.value as OwnerDraft["documentType"] })}
                  >
                    {DOCUMENTS.map((d) => (
                      <option key={d} value={d}>
                        {DOCUMENT_LABELS[d]}
                      </option>
                    ))}
                  </select>
                </div>
                <Field label="Document number" htmlFor="ubo-numero" error={show("documentNumber")}>
                  <Input
                    id="ubo-numero"
                    value={draft.documentNumber}
                    maxLength={40}
                    onChange={(e) => set({ documentNumber: e.target.value.toUpperCase() })}
                    invalid={Boolean(show("documentNumber"))}
                  />
                </Field>
              </div>
              {formError ? <Alert tone="error">{formError}</Alert> : null}
              <div className="flex gap-2">
                <Button type="submit" loading={sending} data-testid="beneficial-owner-submit">
                  Register
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setAdding(false);
                    setTried(false);
                    setFormError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <Button variant="secondary" onClick={() => setAdding(true)} data-testid="beneficial-owner-add">
              <Plus className="size-4" aria-hidden /> Add a beneficial owner
            </Button>
          )
        ) : null}
        {!canEdit ? (
          <p className={cx("text-xs text-muted")}>
            Only the company or its treasury admin registers and removes beneficial owners.
          </p>
        ) : null}
      </div>
    </Card>
  );
}
