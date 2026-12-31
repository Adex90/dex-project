"use client";

import { ActionButton } from "@/components/admin/stale";
import { useCallback, useEffect, useState } from "react";
import { Building2, ScrollText, ShieldCheck, Users } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { CheckItem, ClientTextField, ConfirmDialog } from "@/components/admin/ops/parts";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Badge, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { CasoEmpresa, Uuid } from "@/lib/api/types";
import { ownerSummary } from "@/lib/beneficial-owners";
import { COMPANY_STATE_LABELS, ROLE_LABELS, ROLE_STATE_LABELS, companyWarningInEnglish, limitsText } from "@/lib/company";
import { checkClientText } from "@/lib/operations";
import { t } from "@/lib/i18n";
import { isOne } from "@/lib/i18n/format";
import { tx } from "@/lib/i18n/rich";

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
        ? t("ops.is_verified_its_account_can_operate", { razon_social: caso.expediente.razon_social })
        : t("ops.was_asked_to_correct_its_record", { razon_social: caso.expediente.razon_social }),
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
      title={e?.razon_social ?? t("ops.company_record")}
      description={e ? t("ops.rfc", { rfc: e.rfc, COMPANY_STATE_LABELS: COMPANY_STATE_LABELS[e.estado] }) : undefined}
      footer={
        caso && inReview ? (
          <>
            <ActionButton variant="secondary" size="sm" onClick={() => setVerdict("RECHAZADA")} data-testid="ops-company-reject">
              {t("ops.ask_for_corrections")}
            </ActionButton>
            <ActionButton
              size="sm"
              onClick={() => setVerdict("VERIFICADA")}
              disabled={!accepted || !hasOwners}
              data-testid="ops-company-verify"
            >
              {t("ops.verify_the_company")}
            </ActionButton>
          </>
        ) : null
      }
    >
      <div className="space-y-5" data-testid="ops-company-case">
        {loadError ? <Alert tone="error">{loadError}</Alert> : null}
        {!caso || !e ? (
          <div aria-busy="true"><Skeleton className="h-96" /></div>
        ) : (
          <>
            <Section title={t("ops.company")} icon={<Building2 className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  ["Razón social", e.razon_social],
                  ["RFC", <span key="rfc" className="font-mono">{e.rfc}</span>],
                  [t("ops.incorporated"), e.fecha_constitucion],
                  [t("ops.account_email"), caso.email],
                  [t("ops.submitted"), <MxTime key="enviado" at={e.enviado_en} />],
                ]}
              />
              {caso.advertencias.map((w) => (
                <Alert band key={w} tone="warning">
                  {companyWarningInEnglish(w)}
                </Alert>
              ))}
            </Section>

            <Section title={t("ops.acta_constitutiva")} icon={<ScrollText className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  [t("ops.deed_number"), e.acta.numero_escritura],
                  [t("ops.notary"), t("ops.no", { fedatario_nombre: e.acta.fedatario_nombre, fedatario_numero: e.acta.fedatario_numero, entidad: e.acta.entidad })],
                  [t("ops.commercial_folio"), e.folio_mercantil],
                ]}
              />
            </Section>

            <Section title={t("ops.legal_representative")} icon={<Users className="size-4" aria-hidden />}>
              <Facts
                rows={[
                  [t("ops.name"), caso.representante.nombre],
                  [t("ops.email"), caso.representante.email],
                  ["RFC", caso.representante.rfc],
                  [t("ops.power_of_attorney"), t("ops.deed", { poder_numero_escritura: e.representante.poder_numero_escritura, poder_fecha: e.representante.poder_fecha })],
                ]}
              />
              <div className="mt-2 space-y-1">
                <CheckItem ok={caso.representante.identidad_verificada} label={t("ops.their_own_identity_is_verified")} />
                <CheckItem ok={accepted} label={t("ops.they_accepted_the_representation")} />
              </div>
            </Section>

            <Section
              title={t("ops.beneficial_owners")}
              icon={<ShieldCheck className="size-4" aria-hidden />}
              action={<Badge tone={hasOwners ? "verified" : "warning"}>{tx("ops.declared", { value: owners?.participacion_vigente ?? "0.00" })}</Badge>}
            >
              {owners && owners.vigentes.length > 0 ? (
                <ul className="space-y-2" data-testid="ops-company-owners">
                  {owners.vigentes.map((o) => (
                    <li key={o.id} className="border-l-2 border-rule pl-3 py-1 text-[13px]" data-testid="ops-company-owner">
                      <p className="font-medium text-ink">{o.nombre_completo}</p>
                      <p className="text-muted">{ownerSummary(o)}</p>
                      <p className="text-muted">
                        {o.nacionalidad} · {o.documento_tipo} {o.documento_numero}
                        {o.curp ? t("ops.curp", { curp: o.curp }) : ""}
                        {o.rfc ? t("ops.rfc_2", { rfc: o.rfc }) : ""}
                      </p>
                      {o.descripcion_control ? <p className="text-ink-2">{o.descripcion_control}</p> : null}
                      <p className="text-[11px] text-muted">{o.registrado_por.tipo === "EMPRESA"
                          ? t("ops.registered_by_the_company")
                          : o.registrado_por.tipo === "MESA"
                            ? t("ops.registered_by_our_kyc_desk")
                            : t("ops.registered_by", { value: o.registrado_por.email ?? t("ops.a_treasury_admin") })}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <CheckItem ok={false} label={t("ops.no_beneficial_owners_registered_the_company")} />
              )}
              {owners && owners.bajas.length > 0 ? (
                <p className="mt-2 text-[11px] text-muted">{isOne(owners.bajas.length) ? t("ops.one_removed_kept_on_record") : tx("ops.removed_kept_on_record", { length: owners.bajas.length })}</p>
              ) : null}
            </Section>

            <Section title={t("ops.treasury_roles")} icon={<Users className="size-4" aria-hidden />}>
              {caso.usuarios.length === 0 ? (
                <p className="text-[13px] text-muted">{t("ops.no_roles")}</p>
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

            {!inReview ? (
              <Alert band tone="info">{t("ops.this_record_already_has_its_verdict")}</Alert>
            ) : null}
          </>
        )}
      </div>

      <ConfirmDialog
        open={verdict === "VERIFICADA"}
        title={t("ops.verify_this_company")}
        confirmLabel={t("ops.verify")}
        busy={submit.busy}
        error={submit.error}
        onConfirm={() => void decide()}
        onCancel={() => setVerdict(null)}
        testId="ops-company-verify-confirm"
      >
        <p className="text-sm text-ink-2">
          {t("ops.its_account_becomes_verified_with_this")}
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={verdict === "RECHAZADA"}
        title={t("ops.ask_the_company_for_corrections")}
        confirmLabel={t("ops.send")}
        danger
        busy={submit.busy}
        error={submit.error ?? (reason && !reasonOk ? t("ops.write_a_neutral_reason_the_company") : null)}
        onConfirm={() => {
          if (reasonOk) void decide();
        }}
        onCancel={() => setVerdict(null)}
        testId="ops-company-reject-confirm"
      >
        <ClientTextField
          id="ops-company-reason"
          label={t("ops.what_to_correct_the_company_reads")}
          value={reason}
          onChange={setReason}
          testId="ops-company-reason"
        />
      </ConfirmDialog>
      {submit.error && !verdict ? <Alert tone="error">{submit.error}</Alert> : null}
    </Dialog>
  );
}
