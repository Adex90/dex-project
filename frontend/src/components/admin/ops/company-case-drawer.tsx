"use client";

import { useCallback, useEffect, useState } from "react";
import { Building2, ScrollText, ShieldCheck, Users } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { CheckItem, ClientTextField, ConfirmDialog } from "@/components/admin/ops/parts";
import { ChangeSteps, DocumentCheck } from "@/components/admin/ops/representative-desk";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Badge, Button, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { CasoEmpresa, Uuid } from "@/lib/api/types";
import { ownerSummary, registrantLabel } from "@/lib/beneficial-owners";
import { COMPANY_STATE_LABELS, ROLE_LABELS, ROLE_STATE_LABELS, companyWarningInEnglish, limitsText } from "@/lib/company";
import { checkClientText } from "@/lib/operations";
import { CHANGE_STATE_LABELS, DOCUMENT_KIND_LABELS } from "@/lib/representative";

/*
 * One company record for the KYC desk (personas morales): the razón social,
 * the company's RFC, the deed (acta constitutiva) and its commercial folio,
 * the legal representative (their own verified identity) and their power of
 * attorney, the treasury roles and the beneficial owners. The verdict is on
 * the submission the operator reviewed (`enviado_en`): VERIFICADA needs the
 * representative's acceptance and at least one beneficial owner; RECHAZADA
 * takes a reason the company reads, in neutral terms (`ifpe.nota_neutral`).
 */
export function CompanyCaseDrawer({
  clienteId,
  token,
  onClose,
  onDecided,
  onQueueStale,
}: {
  clienteId: Uuid;
  token: string;
  onClose: () => void;
  onDecided: (message: string) => void;
  onQueueStale: () => void;
}) {
  const [caso, setCaso] = useState<CasoEmpresa | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<"VERIFICADA" | "RECHAZADA" | null>(null);
  const [reason, setReason] = useState("");

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setCaso(await api.opsCompanyCase(token, clienteId, signal));
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setLoadError(opsMessage(error));
      }
    },
    [token, clienteId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const onStale = useCallback(() => {
    onQueueStale();
    void load();
  }, [onQueueStale, load]);
  const submit = useOpsSubmit({ onStale });

  const decide = async () => {
    if (!caso || !verdict) return;
    const body =
      verdict === "VERIFICADA"
        ? { estado: verdict, enviado_en: caso.expediente.enviado_en }
        : { estado: verdict, motivo: reason.trim(), enviado_en: caso.expediente.enviado_en };
    const done = await submit.run(() => api.opsCompanyDecide(token, clienteId, body));
    if (!done) return;
    onDecided(
      verdict === "VERIFICADA"
        ? `${caso.expediente.razon_social} is verified: its account can operate.`
        : `${caso.expediente.razon_social} was asked to correct its record.`,
    );
  };

  const e = caso?.expediente;
  const owners = caso?.beneficiarios_controladores;
  const inReview = e?.estado === "EN_REVISION";
  const accepted = caso?.representante.aceptacion === "ACTIVO";
  const hasOwners = (owners?.vigentes.length ?? 0) > 0;
  const reasonCheck = checkClientText(reason);
  const reasonOk = reasonCheck.terms.length === 0 && !reasonCheck.tooShort && !reasonCheck.tooLong;

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      busy={submit.busy}
      title={e?.razon_social ?? "Company record"}
      description={e ? `RFC ${e.rfc} · ${COMPANY_STATE_LABELS[e.estado]}` : undefined}
      footer={
        caso && inReview ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => setVerdict("RECHAZADA")} data-testid="ops-company-reject">
              Ask for corrections
            </Button>
            <Button
              size="sm"
              onClick={() => setVerdict("VERIFICADA")}
              disabled={!accepted || !hasOwners}
              data-testid="ops-company-verify"
            >
              Verify the company
            </Button>
          </>
        ) : null
      }
    >
      <div className="space-y-5" data-testid="ops-company-case">
        {loadError ? <Alert tone="error">{loadError}</Alert> : null}
        {!caso || !e ? (
          <Skeleton className="h-96" />
        ) : (
          <>
            <Section title="Company" icon={<Building2 className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  ["Razón social", e.razon_social],
                  ["RFC", <span key="rfc" className="font-mono">{e.rfc}</span>],
                  ["Incorporated", e.fecha_constitucion],
                  ["Account email", caso.email],
                  ["Submitted", <MxTime key="enviado" at={e.enviado_en} />],
                ]}
              />
              {caso.advertencias.map((w) => (
                <Alert key={w} tone="warning">
                  {companyWarningInEnglish(w)}
                </Alert>
              ))}
            </Section>

            <Section title="Acta constitutiva" icon={<ScrollText className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  ["Deed number", e.acta.numero_escritura],
                  ["Notary", `${e.acta.fedatario_nombre} (no. ${e.acta.fedatario_numero}, ${e.acta.entidad})`],
                  ["Commercial folio", e.folio_mercantil],
                ]}
              />
            </Section>

            <Section title="Legal representative" icon={<Users className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  ["Name", caso.representante.nombre],
                  ["Email", caso.representante.email],
                  ["RFC", caso.representante.rfc],
                  ["Power of attorney", `Deed ${e.representante.poder_numero_escritura}, ${e.representante.poder_fecha}`],
                ]}
              />
              <div className="mt-2 space-y-1">
                <CheckItem ok={caso.representante.identidad_verificada} label="Their own identity is verified" />
                <CheckItem ok={accepted} label="They accepted the representation" />
              </div>
            </Section>

            <Section
              title="Beneficial owners"
              icon={<ShieldCheck className="size-4" aria-hidden />}
              action={<Badge tone={hasOwners ? "verified" : "warning"}>{owners?.participacion_vigente ?? "0.00"}% declared</Badge>}
            >
              {owners && owners.vigentes.length > 0 ? (
                <ul className="space-y-2" data-testid="ops-company-owners">
                  {owners.vigentes.map((o) => (
                    <li key={o.id} className="border border-border px-3 py-2 text-[13px]" data-testid="ops-company-owner">
                      <p className="font-medium text-ink">{o.nombre_completo}</p>
                      <p className="text-muted">{ownerSummary(o)}</p>
                      <p className="text-muted">
                        {o.nacionalidad} · {o.documento_tipo} {o.documento_numero}
                        {o.curp ? ` · CURP ${o.curp}` : ""}
                        {o.rfc ? ` · RFC ${o.rfc}` : ""}
                      </p>
                      {o.descripcion_control ? <p className="text-ink-2">{o.descripcion_control}</p> : null}
                      <p className="text-[11px] text-muted">Registered by {registrantLabel(o.registrado_por)}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <CheckItem ok={false} label="No beneficial owners registered: the company cannot be verified yet" />
              )}
              {owners && owners.bajas.length > 0 ? (
                <p className="mt-2 text-[11px] text-muted">{owners.bajas.length} removed, kept on record.</p>
              ) : null}
            </Section>

            <Section title="Treasury roles" icon={<Users className="size-4" aria-hidden />}>
              {caso.usuarios.length === 0 ? (
                <p className="text-[13px] text-muted">No roles.</p>
              ) : (
                <ul className="space-y-1 text-[13px]">
                  {caso.usuarios.map((u) => (
                    <li key={u.id} className="flex flex-wrap justify-between gap-2">
                      <span className="text-ink">
                        {u.persona.nombre ?? u.persona.email} · {ROLE_LABELS[u.rol]}
                        {limitsText(u) ? ` · ${limitsText(u)}` : ""}
                      </span>
                      <span className="text-muted">{ROLE_STATE_LABELS[u.estado]}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            {caso.documentos.length > 0 ? (
              <Section title="Registered documents" icon={<ScrollText className="size-4" aria-hidden />}>
                <ul className="space-y-3" data-testid="ops-company-documents">
                  {caso.documentos.map((d) => (
                    <li key={d.id} className="border border-border px-3 py-2">
                      <p className="mb-1 text-[13px] font-medium text-ink">{DOCUMENT_KIND_LABELS[d.tipo]}</p>
                      <DocumentCheck document={d} />
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}

            {caso.cambios_representante.length > 0 ? (
              <Section title="Changes of legal representative" icon={<Users className="size-4" aria-hidden />}>
                <ul className="space-y-3" data-testid="ops-company-changes">
                  {caso.cambios_representante.map((c) => (
                    <li key={c.id} className="space-y-1 border border-border px-3 py-2 text-[13px]">
                      <p className="text-ink">
                        {c.anterior.email} → {c.nuevo.email} · {CHANGE_STATE_LABELS[c.estado]}
                      </p>
                      {c.motivo ? <p className="text-ink-2">{c.motivo}</p> : null}
                      <ChangeSteps change={c} />
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}

            {!inReview ? (
              <Alert tone="info">This record already has its verdict: {COMPANY_STATE_LABELS[e.estado]}.</Alert>
            ) : null}
          </>
        )}
      </div>

      <ConfirmDialog
        open={verdict === "VERIFICADA"}
        title="Verify this company?"
        confirmLabel="Verify"
        busy={submit.busy}
        error={submit.error}
        onConfirm={() => void decide()}
        onCancel={() => setVerdict(null)}
        testId="ops-company-verify-confirm"
      >
        <p className="text-sm text-ink-2">
          Its account becomes verified with this razón social, RFC and deed, and can operate while its legal
          representative can. A verified record no longer changes.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={verdict === "RECHAZADA"}
        title="Ask the company for corrections?"
        confirmLabel="Send"
        danger
        busy={submit.busy}
        error={submit.error ?? (reason && !reasonOk ? "Write a neutral reason the company can act on." : null)}
        onConfirm={() => {
          if (reasonOk) void decide();
        }}
        onCancel={() => setVerdict(null)}
        testId="ops-company-reject-confirm"
      >
        <ClientTextField
          id="ops-company-reason"
          label="What to correct (the company reads this)"
          value={reason}
          onChange={setReason}
          testId="ops-company-reason"
        />
      </ConfirmDialog>
      {submit.error && !verdict ? <Alert tone="error">{submit.error}</Alert> : null}
    </Dialog>
  );
}
