"use client";

import { ActionButton } from "@/components/admin/stale";
import { useState } from "react";
import { ClipboardCheck, Hand, Undo2 } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Checkbox, Choice, NarrativeField, Section, personLabel } from "@/components/admin/aml/parts";
import { useSubmit } from "@/components/admin/aml/use-submit";
import { Alert, Button } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type {
  AccionResolucionAml,
  AlertaAml,
  ResolucionAlertaAml,
  ResolverAlertaInput,
  Rol,
  SolicitudAml,
  TipoReporteAml,
  Uuid,
} from "@/lib/api/types";
import {
  DICTAMEN_MAX,
  DICTAMEN_MIN,
  REPORT_TYPE_LABEL,
  REQUEST_TYPE_LABEL,
  allowedActions,
  canAct,
  formatMexicoCity,
  validateNarrative,
  validateResolution,
} from "@/lib/aml";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

type Decision = "FALSO_POSITIVO" | "CONFIRMAR" | "ESCALAR";
type Lift = "LEVANTAR_Y_LIBERAR" | "LEVANTAR_CONSERVANDO_RETENCIONES";

const FOUR_EYES_NOTE = t("aml.lifting_the_restriction_requires_approval_by");

const DECISION_COPY: Record<Decision, { label: string; hint: string }> = {
  FALSO_POSITIVO: {
    label: t("aml.clear_as_false_positive"),
    hint: t("aml.the_activity_has_a_legitimate_explanation"),
  },
  CONFIRMAR: {
    label: t("aml.confirm_suspicious_activity_uif_report"),
    hint: t("aml.closes_the_alert_as_confirmed_raises"),
  },
  ESCALAR: {
    label: t("aml.escalate"),
    hint: t("aml.raises_the_alert_to_critical_for"),
  },
};

/** The one-sentence effect stated by the confirmation dialog. */
function confirmationText(input: ResolverAlertaInput, a: AlertaAml, restricted: boolean, pending: SolicitudAml | null): string[] {
  const lines: string[] = [];
  switch (input.accion) {
    case "CONFIRMAR":
      lines.push(
        input.urgente
          ? t("aml.this_confirms_the_suspicious_activity_the")
          : t("aml.this_confirms_the_suspicious_activity_the_2", { fecha_limite_reporte: formatMexicoCity(a.fecha_limite_reporte, "date") }),
      );
      if (restricted) lines.push(t("aml.the_restriction_stays_in_place_and"));
      break;
    case "FALSO_POSITIVO":
      if (!restricted) {
        lines.push(t("aml.this_closes_the_alert_as_a"));
      } else if (pending) {
        lines.push(t("aml.this_proposes_clearing_the_alert_as", { folio: pending.folio }));
        lines.push(FOUR_EYES_NOTE);
      } else {
        lines.push(
          input.tipo_levantamiento === "LEVANTAR_CONSERVANDO_RETENCIONES"
            ? t("aml.this_proposes_clearing_the_alert_as_2")
            : t("aml.this_proposes_clearing_the_alert_as_3"),
        );
        lines.push(t("aml.until_then_the_alert_stays_in", { FOUR_EYES_NOTE }));
      }
      break;
    case "ESCALAR":
      lines.push(t("aml.this_escalates_the_alert_to_critical"));
      break;
    default:
      break;
  }
  if (input.congelar) {
    lines.push(
      t("aml.the_client_s_account_is_restricted"),
    );
  }
  return lines;
}

function successMessage(r: ResolucionAlertaAml, accion: AccionResolucionAml): string {
  const folio = `#${r.alerta.folio}`;
  if (r.idempotente) return t("aml.this_action_on_alert_was_already", { folio });
  const restricted = r.congelamiento && r.congelamiento.estado === "ACTIVO" ? t("aml.the_client_is_restricted_restriction", { folio: r.congelamiento.folio }) : "";
  switch (accion) {
    case "TOMAR":
      return t("aml.alert_is_assigned_to_you", { folio });
    case "LIBERAR":
      return t("aml.alert_is_back_in_the_pending", { folio });
    case "ESCALAR":
      return t("aml.alert_escalated_to_critical", { folio, restricted });
    case "CONFIRMAR":
      return t("aml.suspicious_activity_confirmed_on_alert_record", { folio, restricted });
    case "FALSO_POSITIVO":
      if (r.alerta.estado === "FALSO_POSITIVO") return t("aml.alert_cleared_as_a_false_positive", { folio });
      return r.solicitud
        ? t("aml.false_positive_proposed_on_alert_request", { folio, folio2: r.solicitud.folio })
        : t("aml.false_positive_proposed_on_alert", { folio });
  }
}

/**
 * Take / Release / Escalate / Confirm suspicious activity / Clear as false
 * positive (CUMPLIMIENTO only). The actions offered come from
 * `allowedActions`, which mirrors the database rules; the database decides.
 * Confirming, clearing and every restriction ask for confirmation first.
 */
export function ResolutionForm({
  alerta,
  role,
  me,
  token,
  restricted,
  pendingRequest,
  onDone,
  onStale,
}: {
  alerta: AlertaAml;
  role: Rol | null;
  me: Uuid;
  token: string;
  /** The client has an ACTIVO restriction (the case file's `congelamiento`). */
  restricted: boolean;
  /** Its pending four-eyes request, if any (a false-positive proposal joins it). */
  pendingRequest: SolicitudAml | null;
  onDone: (message: string, result: ResolucionAlertaAml) => void;
  /** The API refused because the alert changed (409): the case file reloads and shows this message. */
  onStale?: (message: string) => void;
}) {
  const quick = useSubmit({ onStale });
  const decide = useSubmit({ onStale });
  const [decision, setDecision] = useState<Decision | null>(null);
  const [dictamen, setDictamen] = useState("");
  const [tipoReporte, setTipoReporte] = useState<TipoReporteAml>(alerta.tipo_reporte);
  const [urgente, setUrgente] = useState(false);
  const [congelar, setCongelar] = useState(false);
  const [lift, setLift] = useState<Lift>("LEVANTAR_Y_LIBERAR");
  const [touched, setTouched] = useState(false);
  const [confirming, setConfirming] = useState<ResolverAlertaInput | null>(null);

  if (!canAct(role)) return null;
  const actions = allowedActions(role, me, alerta);

  let note: string | null = null;
  if (alerta.cliente.id === me) note = t("aml.you_cannot_act_on_alerts_or");
  else if (alerta.estado === "EN_REVISION" && alerta.asignada_a?.id !== me) {
    note = t("aml.in_review_by_only_the_assigned", { asignada_a: personLabel(alerta.asignada_a, me, t("aml.another_officer")) });
  }
  if (actions.length === 0) {
    return note ? (
      <Section title={t("aml.resolution")} icon={<ClipboardCheck className="size-3.5" aria-hidden />}>
        <p className="text-sm text-ink-2">{note}</p>
      </Section>
    ) : null;
  }

  const decisions = (["FALSO_POSITIVO", "CONFIRMAR", "ESCALAR"] as const).filter((d) => actions.includes(d));
  const busy = quick.busy || decide.busy;

  const runQuick = async (accion: "TOMAR" | "LIBERAR") => {
    const result = await quick.run((clave_idempotencia) => api.amlResolve(token, alerta.id, { accion, clave_idempotencia }));
    if (result) onDone(successMessage(result, accion), result);
  };

  const buildInput = (d: Decision): ResolverAlertaInput => {
    const base = { accion: d, dictamen: dictamen.trim(), clave_idempotencia: "" };
    if (d === "ESCALAR") return { ...base, congelar: !restricted && congelar };
    if (d === "CONFIRMAR") return { ...base, tipo_reporte: tipoReporte, urgente, congelar: !restricted && congelar };
    // A false-positive proposal on a restricted client creates the unfreeze request (unless one is pending).
    return restricted && !pendingRequest ? { ...base, tipo_levantamiento: lift } : base;
  };

  const input = decision ? buildInput(decision) : null;
  const errors = input ? validateResolution(input, alerta, restricted) : [];
  const dictamenProblem = validateNarrative(dictamen, DICTAMEN_MIN, DICTAMEN_MAX);
  const otherErrors = errors.filter((e) => !e.startsWith("Dictamen:"));

  const send = async (body: ResolverAlertaInput) => {
    const result = await decide.run((clave_idempotencia) => api.amlResolve(token, alerta.id, { ...body, clave_idempotencia }));
    setConfirming(null);
    if (!result) return;
    setDecision(null);
    setDictamen("");
    setUrgente(false);
    setCongelar(false);
    setTouched(false);
    onDone(successMessage(result, body.accion), result);
  };

  const submit = () => {
    setTouched(true);
    if (!input || errors.length > 0) return;
    const needsConfirmation = input.accion === "CONFIRMAR" || input.accion === "FALSO_POSITIVO" || input.congelar === true;
    if (needsConfirmation) setConfirming(input);
    else void send(input);
  };

  return (
    <Section title={t("aml.resolution")} icon={<ClipboardCheck className="size-3.5" aria-hidden />}>
      {actions.includes("TOMAR") ? (
        <div className="flex flex-wrap items-center gap-3">
          <ActionButton onClick={() => void runQuick("TOMAR")} loading={quick.busy} disabled={busy}>
            <Hand className="size-4" aria-hidden />
            {t("aml.take_for_review")}
          </ActionButton>
          <p className="text-xs text-muted">{t("aml.assigns_the_alert_to_you_so")}</p>
        </div>
      ) : null}
      {quick.error ? <Alert tone="error">{quick.error}</Alert> : null}

      {decisions.length > 0 ? (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {alerta.resolucion_propuesta === "FALSO_POSITIVO" ? (
            <Alert tone="info">
              {t("aml.a_false_positive_proposal_is_awaiting")}
            </Alert>
          ) : null}
          <fieldset className="space-y-2">
            <legend className="mb-1 text-xs font-medium text-ink-2">{t("aml.decision")}</legend>
            {decisions.map((d) => (
              <Choice
                key={d}
                name={`decision-${alerta.id}`}
                value={d}
                checked={decision === d}
                onChange={() => setDecision(d)}
                label={DECISION_COPY[d].label}
                hint={DECISION_COPY[d].hint}
                disabled={busy}
              />
            ))}
          </fieldset>

          {decision === "CONFIRMAR" ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <fieldset className="space-y-2">
                <legend className="mb-1 text-xs font-medium text-ink-2">{t("aml.report_type")}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(["INUSUAL", "INTERNA_PREOCUPANTE"] as const).map((t) => (
                    <Choice
                      key={t}
                      name={`report-type-${alerta.id}`}
                      value={t}
                      checked={tipoReporte === t}
                      onChange={() => setTipoReporte(t)}
                      label={REPORT_TYPE_LABEL[t]}
                      disabled={busy}
                    />
                  ))}
                </div>
              </fieldset>
              <Checkbox
                id={`urgent-${alerta.id}`}
                checked={urgente}
                onChange={setUrgente}
                label={t("aml.urgent_24_hour_report")}
                hint={t("aml.for_cases_that_require_reporting_to")}
              />
              {!restricted ? (
                <Checkbox
                  id={`restrict-confirm-${alerta.id}`}
                  checked={congelar}
                  onChange={setCongelar}
                  label={t("aml.restrict_client")}
                  hint={t("aml.refuses_the_client_s_outgoing_operations")}
                />
              ) : null}
            </div>
          ) : null}

          {decision === "ESCALAR" && !restricted ? (
            <div className="rounded-lg border border-border p-3">
              <Checkbox
                id={`restrict-escalate-${alerta.id}`}
                checked={congelar}
                onChange={setCongelar}
                label={t("aml.restrict_client")}
                hint={t("aml.refuses_the_client_s_outgoing_operations")}
              />
            </div>
          ) : null}

          {decision === "FALSO_POSITIVO" && restricted ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <p className="text-sm text-ink-2">{FOUR_EYES_NOTE}</p>
              {pendingRequest ? (
                <p className="text-xs text-muted">
                  {tx("aml.request_is_already_pending_this_proposal", { folio: pendingRequest.folio, REQUEST_TYPE_LABEL: REQUEST_TYPE_LABEL[pendingRequest.tipo] })}
                </p>
              ) : (
                <fieldset className="space-y-2">
                  <legend className="mb-1 text-xs font-medium text-ink-2">{t("aml.held_funds_3")}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Choice
                      name={`lift-${alerta.id}`}
                      value="LEVANTAR_Y_LIBERAR"
                      checked={lift === "LEVANTAR_Y_LIBERAR"}
                      onChange={() => setLift("LEVANTAR_Y_LIBERAR")}
                      label={t("aml.release_held_funds")}
                      disabled={busy}
                    />
                    <Choice
                      name={`lift-${alerta.id}`}
                      value="LEVANTAR_CONSERVANDO_RETENCIONES"
                      checked={lift === "LEVANTAR_CONSERVANDO_RETENCIONES"}
                      onChange={() => setLift("LEVANTAR_CONSERVANDO_RETENCIONES")}
                      label={t("aml.keep_funds_held")}
                      disabled={busy}
                    />
                  </div>
                </fieldset>
              )}
            </div>
          ) : null}

          {decision ? (
            <NarrativeField
              id={`dictamen-${alerta.id}`}
              label={t("aml.dictamen")}
              value={dictamen}
              onChange={setDictamen}
              min={DICTAMEN_MIN}
              max={DICTAMEN_MAX}
              error={touched ? dictamenProblem : null}
              hint={t("aml.your_assessment_of_the_facts_it")}
              disabled={busy}
            />
          ) : null}

          {touched && otherErrors.length > 0 ? (
            <Alert tone="error">
              <ul className="list-disc pl-4">
                {otherErrors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          {decide.error && !confirming ? <Alert tone="error">{decide.error}</Alert> : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            {actions.includes("LIBERAR") ? (
              <ActionButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void runQuick("LIBERAR")}
                loading={quick.busy}
                disabled={busy}
                title={t("aml.unassign_the_alert_and_return_it")}
              >
                <Undo2 className="size-3.5" aria-hidden />
                {t("aml.release")}
              </ActionButton>
            ) : (
              <span />
            )}
            <ActionButton type="submit" disabled={!decision || busy} loading={decide.busy && !confirming}>
              {decision ? `${DECISION_COPY[decision].label.replace(/ \(UIF report\)$/, "")}` : t("aml.choose_a_decision")}
            </ActionButton>
          </div>
        </form>
      ) : null}

      {confirming ? (
        <Dialog
          open
          onClose={() => setConfirming(null)}
          busy={decide.busy}
          title={confirming.accion === "FALSO_POSITIVO" ? t("aml.clear_as_false_positive_2") : confirming.accion === "CONFIRMAR" ? t("aml.confirm_suspicious_activity") : t("aml.escalate_and_restrict")}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirming(null)} disabled={decide.busy} data-autofocus>
                {t("aml.cancel")}
              </Button>
              <ActionButton
                variant={confirming.accion === "FALSO_POSITIVO" ? "primary" : "danger"}
                onClick={() => void send(confirming)}
                loading={decide.busy}
              >
                {confirming.accion === "FALSO_POSITIVO" ? t("aml.clear_alert") : confirming.accion === "CONFIRMAR" ? t("aml.confirm") : t("aml.escalate")}
              </ActionButton>
            </>
          }
        >
          <div className="space-y-2 px-5 py-4 text-sm leading-relaxed text-ink-2">
            {confirmationText(confirming, alerta, restricted, pendingRequest).map((line) => (
              <p key={line}>{line}</p>
            ))}
            {decide.error ? <Alert tone="error">{decide.error}</Alert> : null}
          </div>
        </Dialog>
      ) : null}
    </Section>
  );
}
