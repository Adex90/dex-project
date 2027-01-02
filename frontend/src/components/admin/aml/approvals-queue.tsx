"use client";

import { ActionButton } from "@/components/admin/stale";
import { useState } from "react";
import { Check, Users, X } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { DualKey } from "@/components/admin/aml/dual-key";
import { MxTime, NarrativeField, SlaText, personLabel, useNow } from "@/components/admin/aml/parts";
import { useSubmit } from "@/components/admin/aml/use-submit";
import { Money } from "@/components/ui/data";
import { Alert, Badge, Button, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { AlertaAml, CongelamientoAml, DecisionLevantamientoAml, Rol, SolicitudAml, TipoSolicitudAml, Uuid } from "@/lib/api/types";
import { addUnits, formatMoney } from "@/lib/decimal";
import {
  COMENTARIO_MAX,
  COMENTARIO_MIN,
  LEVEL_LABEL,
  REQUEST_TYPE_LABEL,
  canAct,
  canDecideRequest,
  compareInstants,
  isOpen,
  validateNarrative,
} from "@/lib/aml";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/** What approving each request type does, in one sentence. */
const APPROVE_EFFECT: Record<TipoSolicitudAml, string> = {
  LEVANTAR_Y_LIBERAR: t("aml.this_lifts_the_restriction_on_the"),
  LEVANTAR_CONSERVANDO_RETENCIONES:
    t("aml.this_lifts_the_restriction_on_the_2"),
  LIBERAR_RETENCIONES: t("aml.this_releases_the_funds_still_held"),
};
const REJECT_EFFECT = t("aml.this_rejects_the_request_the_restriction");

function decisionMessage(r: DecisionLevantamientoAml): string {
  const folio = `#${r.solicitud.folio}`;
  if (r.idempotente) return t("aml.the_decision_on_request_was_already", { folio });
  if (r.solicitud.estado === "RECHAZADA") return t("aml.request_rejected", { folio });
  const parts = [t("aml.request_approved", { folio })];
  if (r.congelamiento.estado === "LEVANTADO" && r.solicitud.tipo !== "LIBERAR_RETENCIONES") parts.push(t("aml.the_restriction_was_lifted"));
  if (r.liberaciones.length > 0) {
    const total = r.liberaciones.reduce((sum, l) => addUnits(sum, l.monto), "0");
    parts.push(t("aml.mxn_released", { total: formatMoney(total) }));
  }
  if (r.alertas_resueltas.length > 0) {
    parts.push(r.alertas_resueltas.length === 1 ? t("aml.closed_alerts_one") : t("aml.closed_alerts_many", { n: r.alertas_resueltas.length }));
  }
  return parts.join(" ");
}

/** Approve or reject a four-eyes request; a comment of 10–2000 characters is required either way. */
function DecisionDialog({
  solicitud,
  aprobar,
  token,
  onClose,
  onDone,
  onStale,
}: {
  solicitud: SolicitudAml;
  aprobar: boolean;
  token: string;
  onClose: () => void;
  onDone: (message: string, result: DecisionLevantamientoAml) => void;
  /** The request was decided or withdrawn meanwhile (409): the queue refreshes under the dialog. */
  onStale?: (message: string) => void;
}) {
  const [comentario, setComentario] = useState("");
  const [touched, setTouched] = useState(false);
  const { busy, error, run } = useSubmit({ onStale });
  const problem = validateNarrative(comentario, COMENTARIO_MIN, COMENTARIO_MAX);

  const submit = async () => {
    setTouched(true);
    if (problem) return;
    const result = await run((clave_idempotencia) =>
      api.amlDecideRequest(token, solicitud.id, { aprobar, comentario: comentario.trim(), clave_idempotencia }),
    );
    if (result) onDone(decisionMessage(result), result);
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("aml.request", { choice: aprobar ? t("aml.approve") : t("aml.reject"), folio: solicitud.folio })}
      description={aprobar ? APPROVE_EFFECT[solicitud.tipo] : REJECT_EFFECT}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("aml.cancel")}
          </Button>
          <ActionButton variant={aprobar ? "primary" : "danger"} onClick={() => void submit()} loading={busy}>
            {aprobar ? <Check className="size-4" aria-hidden /> : <X className="size-4" aria-hidden />}
            {aprobar ? t("aml.approve") : t("aml.reject")}
          </ActionButton>
        </>
      }
    >
      <form
        className="space-y-4 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="space-y-1 bg-surface-2 p-3 text-xs">
          <p className="text-ink">
            <span className="font-semibold">{solicitud.cliente.nombre_completo}</span> · {REQUEST_TYPE_LABEL[solicitud.tipo]}
          </p>
          <p className="whitespace-pre-wrap text-ink-2">{solicitud.justificacion}</p>
        </div>
        <NarrativeField
          id={`decision-comment-${solicitud.id}`}
          label={t("aml.comment")}
          value={comentario}
          onChange={setComentario}
          min={COMENTARIO_MIN}
          max={COMENTARIO_MAX}
          error={touched ? problem : null}
          hint={t("aml.why_you_agree_or_disagree_it")}
          disabled={busy}
        />
        {error ? <Alert tone="error">{error}</Alert> : null}
      </form>
    </Dialog>
  );
}

/**
 * The four-eyes queue: pending unfreeze and release requests, oldest first.
 * The requester, the restricted client and any officer holding a
 * false-positive proposal on that client cannot decide (`canDecideRequest`,
 * mirroring aml.decidir_levantamiento); auditors see the queue read-only.
 */
export function ApprovalsQueue({
  requests,
  freezes,
  alerts,
  role,
  me,
  token,
  onOpenAlert,
  onChanged,
  onStale,
}: {
  requests: SolicitudAml[] | null;
  /** ACTIVO restrictions, for the review deadline of each request. */
  freezes: CongelamientoAml[] | null;
  /** Loaded alerts (four-eyes needs the false-positive proposers of each client). */
  alerts: AlertaAml[];
  role: Rol | null;
  me: Uuid;
  token: string;
  onOpenAlert: (id: Uuid) => void;
  onChanged: (message: string, alerts: AlertaAml[]) => void;
  /** A decision found the request already decided or withdrawn (409): refresh the queue. */
  onStale?: () => void;
}) {
  const now = useNow();
  const [deciding, setDeciding] = useState<{ solicitud: SolicitudAml; aprobar: boolean } | null>(null);
  const officer = canAct(role);

  if (requests === null) {
    return (
      <div className="space-y-2 p-5" aria-busy="true">
        {Array.from({ length: 3 }, (_, i) => (
          <Skeleton key={i} className="h-24 w-full" />
        ))}
      </div>
    );
  }

  const pending = requests
    .filter((s) => s.estado === "PENDIENTE")
    .sort((x, y) => compareInstants(x.solicitada_en, y.solicitada_en) || x.folio - y.folio);
  if (pending.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted">
        <Users className="size-5" aria-hidden />
        {t("aml.no_requests_are_waiting_for_a")}
      </div>
    );
  }

  return (
    <div>
      <ul className="divide-y divide-rule">
        {pending.map((s) => {
          const freeze = freezes?.find((f) => f.id === s.congelamiento_id) ?? null;
          const check = canDecideRequest(role, me, s, alerts);
          const clientAlerts = alerts.filter((a) => a.cliente.id === s.cliente.id);
          const proposals = clientAlerts.filter((a) => a.resolucion_propuesta === "FALSO_POSITIVO");
          // Approving a lift is refused while an open high-risk alert of the client has no proposal.
          const blocking =
            s.tipo === "LIBERAR_RETENCIONES"
              ? []
              : clientAlerts.filter(
                  (a) => isOpen(a) && (a.nivel_riesgo === "ALTO" || a.nivel_riesgo === "CRITICO") && a.resolucion_propuesta === null,
                );
          return (
            <li key={s.id} className="space-y-3 px-4 py-4 sm:px-5" data-testid="aml-request">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-mono text-xs font-semibold text-ink">#{s.folio}</span>
                    <span className="font-semibold text-ink">{s.cliente.nombre_completo}</span>
                    <Badge tone={s.tipo === "LEVANTAR_Y_LIBERAR" ? "warning" : "info"}>{REQUEST_TYPE_LABEL[s.tipo]}</Badge>
                  </p>
                  <p className="text-xs text-muted">
                    {tx("aml.requested_by", { solicitada_por: personLabel(s.solicitada_por, me) })}{" "}<MxTime at={s.solicitada_en} relative now={now} />
                    {freeze ? (
                      <>
                        {" "}{tx("aml.restriction_review", { folio: freeze.folio })}{" "}<SlaText slaVenceEn={freeze.sla_vence_en} now={now} />
                        {" "}{t("aml.held")}{" "}<Money value={freeze.retenido_vigente} />
                      </>
                    ) : null}
                  </p>
                </div>
                {officer && check.allowed ? (
                  <div className="flex shrink-0 gap-2">
                    <ActionButton variant="secondary" size="sm" onClick={() => setDeciding({ solicitud: s, aprobar: false })}>
                      <X className="size-3.5" aria-hidden />
                      {t("aml.reject")}
                    </ActionButton>
                    <ActionButton size="sm" onClick={() => setDeciding({ solicitud: s, aprobar: true })}>
                      <Check className="size-3.5" aria-hidden />
                      {t("aml.approve")}
                    </ActionButton>
                  </div>
                ) : null}
              </div>
              {officer && !check.allowed && check.reason ? (
                <p className="border-l-2 border-warning pl-3 text-sm font-semibold text-ink" data-testid="aml-request-blocked">
                  {t("aml.you_cannot_decide")} {check.reason}
                </p>
              ) : null}
              <DualKey first={personLabel(s.solicitada_por, me)} yours={officer && check.allowed} />
              <p className="bg-surface-2 px-3 py-2 text-[13px] whitespace-pre-wrap text-ink">{s.justificacion}</p>
              {proposals.length > 0 ? (
                <p className="text-xs text-ink-2">
                  {t("aml.false_positive_proposed_on")}{" "}
                  {proposals.map((a, i) => (
                    <span key={a.id}>
                      {i > 0 ? ", " : ""}
                      <button type="button" className="font-medium text-accent hover:underline" onClick={() => onOpenAlert(a.id)}>
                        {tx("aml.alert_2", { folio: a.folio })}
                      </button>{" "}{tx("aml.by", { propuesta_por: personLabel(a.propuesta_por, me) })}
                    </span>
                  ))}
                  .
                </p>
              ) : null}
              {blocking.length > 0 ? (
                <Alert band tone="warning">
                  {t("aml.approval_will_be_refused_until_these")}{" "}
                  {blocking.map((a, i) => (
                    <span key={a.id}>
                      {i > 0 ? ", " : ""}
                      <button type="button" className="font-semibold underline" onClick={() => onOpenAlert(a.id)}>
                        #{a.folio} ({LEVEL_LABEL[a.nivel_riesgo]})
                      </button>
                    </span>
                  ))}
                  .
                </Alert>
              ) : null}
            </li>
          );
        })}
      </ul>

      {deciding ? (
        <DecisionDialog
          key={`${deciding.solicitud.id}:${deciding.aprobar}`}
          solicitud={deciding.solicitud}
          aprobar={deciding.aprobar}
          token={token}
          onClose={() => setDeciding(null)}
          onDone={(message, result) => {
            setDeciding(null);
            onChanged(message, result.alertas_resueltas);
          }}
          onStale={onStale ? () => onStale() : undefined}
        />
      ) : null}
    </div>
  );
}
