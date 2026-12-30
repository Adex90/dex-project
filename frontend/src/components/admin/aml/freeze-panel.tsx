"use client";

import { useState } from "react";
import { LockKeyhole, LockOpen, Snowflake } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Choice, Facts, MxTime, NarrativeField, Section, SlaText, personLabel, useNow } from "@/components/admin/aml/parts";
import { useSubmit } from "@/components/admin/aml/use-submit";
import { Money } from "@/components/ui/data";
import { Alert, Badge, Button } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { AlertaAml, CongelamientoAml, Rol, TipoSolicitudAml, Uuid } from "@/lib/api/types";
import {
  DICTAMEN_MAX,
  DICTAMEN_MIN,
  FREEZE_ORIGIN_LABEL,
  FREEZE_STATE_LABEL,
  HOLD_STATE_LABEL,
  REQUEST_TYPE_LABEL,
  canAct,
  validateNarrative,
} from "@/lib/aml";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

const FOUR_EYES_NOTE = t("aml.a_second_compliance_officer_must_approve");

/** Four-eyes request: lift the restriction (releasing or keeping the held funds) or release funds kept after a lift. */
export function UnfreezeRequestDialog({
  congelamiento,
  token,
  onClose,
  onDone,
  onStale,
}: {
  congelamiento: CongelamientoAml;
  token: string;
  onClose: () => void;
  onDone: (message: string) => void;
  /** The API refused because the restriction changed (409): the caller reloads it. */
  onStale?: (message: string) => void;
}) {
  const release = congelamiento.estado === "LEVANTADO";
  const [tipo, setTipo] = useState<TipoSolicitudAml>(release ? "LIBERAR_RETENCIONES" : "LEVANTAR_Y_LIBERAR");
  const [justificacion, setJustificacion] = useState("");
  const [touched, setTouched] = useState(false);
  const { busy, error, run } = useSubmit({ onStale });
  const problem = validateNarrative(justificacion, DICTAMEN_MIN, DICTAMEN_MAX);

  const submit = async () => {
    setTouched(true);
    if (problem) return;
    const result = await run((clave_idempotencia) =>
      api.amlRequestUnfreeze(token, congelamiento.id, { tipo, justificacion: justificacion.trim(), clave_idempotencia }),
    );
    if (result) onDone(t("aml.request_sent", { folio: result.solicitud.folio, FOUR_EYES_NOTE }));
  };

  const held = congelamiento.retenido_vigente;
  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={release ? t("aml.release_kept_funds") : t("aml.request_unfreeze")}
      description={
        release
          ? t("aml.requests_the_release_of_the_funds", { nombre_completo: congelamiento.cliente.nombre_completo })
          : t("aml.requests_lifting_the_restriction_on_s", { nombre_completo: congelamiento.cliente.nombre_completo })
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("aml.cancel")}
          </Button>
          <Button onClick={() => void submit()} loading={busy}>
            {t("aml.send_for_approval")}
          </Button>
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
        {release ? (
          <p className="text-sm text-ink-2">
            {t("aml.held_funds")}{" "}<Money value={held} className="font-semibold text-ink" />{t("aml.approval_moves_them_back_to_the")}
          </p>
        ) : (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-xs font-medium text-ink-2">
              {t("aml.held_funds_2")}<Money value={held} />)
            </legend>
            <Choice
              name="tipo-levantamiento"
              value="LEVANTAR_Y_LIBERAR"
              checked={tipo === "LEVANTAR_Y_LIBERAR"}
              onChange={() => setTipo("LEVANTAR_Y_LIBERAR")}
              label={t("aml.lift_and_release_held_funds")}
              hint={t("aml.the_account_works_normally_again_and")}
            />
            <Choice
              name="tipo-levantamiento"
              value="LEVANTAR_CONSERVANDO_RETENCIONES"
              checked={tipo === "LEVANTAR_CONSERVANDO_RETENCIONES"}
              onChange={() => setTipo("LEVANTAR_CONSERVANDO_RETENCIONES")}
              label={t("aml.lift_but_keep_funds_held")}
              hint={t("aml.the_account_works_normally_again_releasing")}
            />
          </fieldset>
        )}
        <NarrativeField
          id="unfreeze-justification"
          label={t("aml.justification")}
          value={justificacion}
          onChange={setJustificacion}
          min={DICTAMEN_MIN}
          max={DICTAMEN_MAX}
          error={touched ? problem : null}
          hint={t("aml.why_the_restriction_is_no_longer")}
          disabled={busy}
        />
        <Alert tone="info">{FOUR_EYES_NOTE}</Alert>
        {error ? <Alert tone="error">{error}</Alert> : null}
      </form>
    </Dialog>
  );
}

/** Manual freeze: one officer may tighten. Creates a manual alert when no open alert is given. */
export function ManualFreezeDialog({
  token,
  cliente,
  alerta,
  onClose,
  onDone,
  onStale,
}: {
  token: string;
  cliente: { id: Uuid; nombre_completo: string };
  /** The open alert this restriction belongs to, if any. */
  alerta: Pick<AlertaAml, "id" | "folio"> | null;
  onClose: () => void;
  onDone: (message: string, alerts: AlertaAml[]) => void;
  /** The API refused because the alert changed (409): the caller reloads it. */
  onStale?: (message: string) => void;
}) {
  const [motivo, setMotivo] = useState("");
  const [touched, setTouched] = useState(false);
  const { busy, error, run } = useSubmit({ onStale });
  const problem = validateNarrative(motivo, DICTAMEN_MIN, DICTAMEN_MAX);

  const submit = async () => {
    setTouched(true);
    if (problem) return;
    const result = await run((clave_idempotencia) =>
      api.amlFreezeClient(token, cliente.id, { motivo: motivo.trim(), alerta_id: alerta?.id ?? null, clave_idempotencia }),
    );
    if (!result) return;
    onDone(
      result.ya_congelado
        ? t("aml.was_already_restricted_restriction_nothing_changed", { nombre_completo: cliente.nombre_completo, folio: result.congelamiento.folio })
        : t("aml.restriction_applied_to", { folio: result.congelamiento.folio, nombre_completo: cliente.nombre_completo }),
      result.alerta ? [result.alerta] : [],
    );
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("aml.freeze_client")}
      description={t("aml.this_places_a_preventive_restriction_on", { nombre_completo: cliente.nombre_completo })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("aml.cancel")}
          </Button>
          <Button variant="danger" onClick={() => void submit()} loading={busy}>
            <LockKeyhole className="size-3.5" aria-hidden />
            {t("aml.restrict_client")}
          </Button>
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
        <p className="text-sm text-ink-2">
          {tx("aml.the_client_is_not_told_why", { choice: alerta
            ? t("aml.the_restriction_is_linked_to_alert", { folio: alerta.folio })
            : t("aml.no_open_alert_is_linked_a") })}
        </p>
        <NarrativeField
          id="freeze-reason"
          label={t("aml.reason")}
          value={motivo}
          onChange={setMotivo}
          min={DICTAMEN_MIN}
          max={DICTAMEN_MAX}
          error={touched ? problem : null}
          hint={t("aml.the_facts_that_justify_restricting_the")}
          disabled={busy}
        />
        {error ? <Alert tone="error">{error}</Alert> : null}
      </form>
    </Dialog>
  );
}

/**
 * A restriction (CongelamientoAml): state, origin, SLA countdown, blocked
 * attempts, holds and the pending four-eyes request, with "Request unfreeze"
 * (ACTIVO, nothing pending) and "Release kept funds" (LEVANTADO with holds).
 */
export function FreezePanel({
  congelamiento: c,
  role,
  me,
  token,
  onChanged,
  onStale,
  onOpenAlert,
}: {
  congelamiento: CongelamientoAml;
  role: Rol | null;
  me: Uuid;
  token: string;
  /** After a request was created: refetch the case file, the queue and the summary. */
  onChanged: (message: string) => void;
  /** The API refused because the restriction changed (409): refetch it. */
  onStale?: (message: string) => void;
  /** Opens the alert that caused the restriction (Frozen clients tab). */
  onOpenAlert?: (id: Uuid) => void;
}) {
  const now = useNow();
  const [dialog, setDialog] = useState(false);
  const active = c.estado === "ACTIVO";
  const heldNow = c.retenciones.some((r) => r.estado === "VIGENTE");
  const ownRecord = c.cliente.id === me;
  const mayAct = canAct(role) && !ownRecord && !c.solicitud_pendiente;
  const canRequestUnfreeze = mayAct && active;
  const canReleaseKept = mayAct && !active && heldNow;
  const pending = c.solicitud_pendiente;

  return (
    <Section
      title={t("aml.restriction_number", { folio: c.folio })}
      icon={<Snowflake className="size-3.5" aria-hidden />}
      action={
        canRequestUnfreeze ? (
          <Button variant="secondary" size="sm" onClick={() => setDialog(true)}>
            <LockOpen className="size-3.5" aria-hidden />
            {t("aml.request_unfreeze")}
          </Button>
        ) : canReleaseKept ? (
          <Button variant="secondary" size="sm" onClick={() => setDialog(true)}>
            <LockOpen className="size-3.5" aria-hidden />
            {t("aml.release_kept_funds")}
          </Button>
        ) : null
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={active ? "danger" : "neutral"}>{active ? t("aml.preventive_restriction") : FREEZE_STATE_LABEL[c.estado]}</Badge>
        <Badge tone="neutral">{FREEZE_ORIGIN_LABEL[c.origen]}</Badge>
        {c.confirmado ? <Badge tone="danger">{t("aml.confirmed_by_a_suspicious_activity_report")}</Badge> : null}
        {active ? (
          <span className="text-xs">
            {t("aml.review")}{" "}<SlaText slaVenceEn={c.sla_vence_en} now={now} />
          </span>
        ) : null}
      </div>
      <Facts
        rows={[
          [t("aml.client"), c.cliente.nombre_completo],
          [t("aml.since_2"), <MxTime key="s" at={c.congelado_en} />],
          [t("aml.restricted_by"), personLabel(c.congelado_por, me, t("aml.system_automatic"))],
          [t("aml.reason"), <span key="m" className="whitespace-pre-wrap">{c.motivo}</span>],
          [
            t("aml.blocked_attempts"),
            <span key="b">
              {c.intentos_bloqueados}
              {c.ultimo_intento_en ? (
                <span className="text-muted">
                  {" "}{t("aml.last_attempt")}{" "}<MxTime at={c.ultimo_intento_en} />
                </span>
              ) : null}
            </span>,
          ],
          [t("aml.held_now"), <Money key="h" value={c.retenido_vigente} />],
          ...(c.estado === "LEVANTADO"
            ? ([
                [t("aml.lifted_by"), personLabel(c.levantado_por, me)],
                [t("aml.lifted"), c.levantado_en ? <MxTime key="l" at={c.levantado_en} /> : null],
              ] as [string, React.ReactNode][])
            : []),
          [
            t("aml.alert"),
            c.alerta_id ? (
              onOpenAlert ? (
                <button key="a" type="button" className="font-medium text-accent hover:underline" onClick={() => onOpenAlert(c.alerta_id!)}>
                  {t("aml.open_the_alert")}
                </button>
              ) : (
                <span key="a" className="font-mono text-xs">
                  {c.alerta_id}
                </span>
              )
            ) : null,
          ],
        ]}
      />

      {c.retenciones.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-[480px] text-left text-xs">
            <caption className="sr-only">{t("aml.held_funds_of_this_restriction")}</caption>
            <thead>
              <tr className="border-b border-border bg-surface-2/60 text-[11px] text-muted">
                <th scope="col" className="py-1.5 pr-3 pl-3 font-medium">{t("aml.held_3")}</th>
                <th scope="col" className="py-1.5 pr-3 text-right font-medium">{t("aml.amount")}</th>
                <th scope="col" className="py-1.5 pr-3 font-medium">{t("aml.state")}</th>
                <th scope="col" className="py-1.5 pr-3 font-medium">{t("aml.released")}</th>
              </tr>
            </thead>
            <tbody>
              {c.retenciones.map((r) => (
                <tr key={r.id} className="border-b border-border/60 last:border-b-0">
                  <td className="py-1.5 pr-3 pl-3 text-ink-2">
                    <MxTime at={r.creado_en} />
                  </td>
                  <td className="py-1.5 pr-3 text-right font-semibold">
                    <Money value={r.monto} />
                  </td>
                  <td className="py-1.5 pr-3">
                    <Badge tone={r.estado === "VIGENTE" ? "warning" : "verified"}>{HOLD_STATE_LABEL[r.estado]}</Badge>
                  </td>
                  <td className="py-1.5 pr-3 text-ink-2">{r.liberada_en ? <MxTime at={r.liberada_en} /> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-xs text-muted">{t("aml.no_funds_have_been_held_under")}</p>
      )}

      {pending ? (
        <div className="space-y-1.5 rounded-lg border border-info/30 bg-info-soft p-3 text-sm">
          <p className="font-semibold text-info">
            {tx("aml.pending_request", { folio: pending.folio, REQUEST_TYPE_LABEL: REQUEST_TYPE_LABEL[pending.tipo] })}
          </p>
          <p className="text-xs text-ink-2">
            {tx("aml.requested_by", { solicitada_por: personLabel(pending.solicitada_por, me) })}{" "}<MxTime at={pending.solicitada_en} />{t("aml.awaiting_a_second_compliance_officer")}
          </p>
          <p className="text-[13px] whitespace-pre-wrap text-ink">{pending.justificacion}</p>
        </div>
      ) : null}

      {ownRecord && canAct(role) ? (
        <p className="text-xs text-muted">{t("aml.you_cannot_act_on_restrictions_that")}</p>
      ) : null}

      {dialog ? (
        <UnfreezeRequestDialog
          congelamiento={c}
          token={token}
          onClose={() => setDialog(false)}
          onDone={(message) => {
            setDialog(false);
            onChanged(message);
          }}
          onStale={onStale}
        />
      ) : null}
    </Section>
  );
}
