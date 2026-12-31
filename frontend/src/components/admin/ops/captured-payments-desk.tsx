"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Inbox, Plus } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Checkbox, Facts, MxTime, Textarea } from "@/components/admin/aml/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Badge, Button, Field, Input, Skeleton, cx, fieldDescribedBy, type Tone } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  EMPTY_CAPTURE,
  captureActions,
  duplicateOf,
  parseCapture,
  reasonProblem,
  type CaptureForm,
} from "@/lib/captured-payments";
import { formatClabe } from "@/lib/clabe";
import { formatMoney } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import { formatOperationDate } from "@/lib/transfers";
import type { EstadoCaptura, PagoCapturado } from "@/types/operations";

const STATES: Readonly<Record<EstadoCaptura, { label: string; tone: Tone }>> = {
  PENDIENTE: { label: t("ops.cap_state_pending"), tone: "warning" },
  APROBADA: { label: t("ops.cap_state_approved"), tone: "verified" },
  RECHAZADA: { label: t("ops.cap_state_rejected"), tone: "danger" },
  CANCELADA: { label: t("ops.cap_state_canceled"), tone: "neutral" },
};

function StateBadge({ estado }: { estado: EstadoCaptura }) {
  return (
    <Badge tone={STATES[estado].tone} className="tracking-[0.08em] uppercase">
      {STATES[estado].label}
    </Badge>
  );
}

function enteredBy(row: PagoCapturado): string {
  return row.propia ? t("ops.cap_you", { email: row.solicitada_por_email }) : row.solicitada_por_email;
}

/** Enters a SPEI payment for another operator to approve. Nothing changes in the client's balance. */
function CaptureDialog({
  token,
  onClose,
  onSent,
}: {
  token: string;
  onClose: () => void;
  onSent: (message: string) => void;
}) {
  const [form, setForm] = useState<CaptureForm>(EMPTY_CAPTURE);
  // The earlier payment the API took this one for: it asks why it is a different one.
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const { busy, error, setError, run } = useOpsSubmit();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseCapture(form, duplicate);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const result = await run(async () => {
      try {
        return await api.opsCapture(token, parsed.value);
      } catch (e) {
        if (e instanceof ApiError && e.code === "SPEI_POSIBLE_DUPLICADO") setDuplicate(duplicateOf(e.message));
        throw e;
      }
    });
    if (result) onSent(result.idempotente ? t("ops.cap_already") : t("ops.cap_sent"));
  };

  const input = (name: keyof CaptureForm, label: string, extra: { hint?: string; type?: string; numeric?: boolean } = {}) => (
    <Field label={label} htmlFor={`cap-${name}`} hint={extra.hint}>
      <Input
        id={`cap-${name}`}
        type={extra.type ?? "text"}
        inputMode={extra.numeric ? "decimal" : undefined}
        value={form[name]}
        onChange={(e) => {
          setForm({ ...form, [name]: e.target.value });
          // Another payment now: the earlier answer about a duplicate no longer applies.
          setDuplicate(null);
        }}
        aria-describedby={fieldDescribedBy(`cap-${name}`, null, extra.hint)}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
      />
    </Field>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("ops.cap_enter_title")}
      description={t("ops.cap_enter_hint")}
      className="max-w-2xl"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>
            {t("ops.cancel")}
          </Button>
          <Button size="sm" type="submit" form="capture-payment" loading={busy} data-testid="ops-capture-send">
            {t("ops.cap_send")}
          </Button>
        </>
      }
    >
      <form id="capture-payment" onSubmit={(e) => void submit(e)} className="space-y-4 px-5 py-4" noValidate>
        {input("clabe", t("ops.cap_clabe"), { numeric: true })}
        <div className="grid gap-4 sm:grid-cols-2">
          {input("amount", t("ops.cap_amount"), { numeric: true })}
          {input("date", t("ops.cap_date"), { type: "date" })}
          {input("bank", t("ops.cap_bank"), { hint: t("ops.cap_bank_hint"), numeric: true })}
          {input("trackingKey", t("ops.clave_de_rastreo"))}
        </div>
        {input("concept", t("ops.cap_concept"))}
        {error ? (
          <div data-testid="ops-capture-error">
            <Alert tone="error">{error}</Alert>
          </div>
        ) : null}
        {duplicate ? (
          <Field label={t("ops.cap_different")} htmlFor="cap-reason" hint={t("ops.cap_different_hint")}>
            <Textarea
              id="cap-reason"
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
              aria-describedby="cap-reason-hint"
              rows={2}
              disabled={busy}
            />
          </Field>
        ) : null}
      </form>
    </Dialog>
  );
}

/** One payment entered by hand, with what this operator may do about it. */
function ReviewDialog({
  row,
  token,
  onClose,
  onDecided,
  onStale,
}: {
  row: PagoCapturado;
  token: string;
  onClose: () => void;
  onDecided: (message: string) => void;
  onStale: () => void;
}) {
  const [compared, setCompared] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const { busy, error, setError, run } = useOpsSubmit({ onStale });
  const may = captureActions(row);

  const decide = async (action: "APROBAR" | "CANCELAR") => {
    const done = await run(() => api.opsDecideCapture(token, row.id, { decision: action }));
    if (done) onDecided(action === "APROBAR" ? t("ops.cap_approved") : t("ops.cap_canceled"));
  };
  const reject = async () => {
    const problem = reasonProblem(reason);
    if (problem) {
      setError(problem);
      return;
    }
    const done = await run(() => api.opsDecideCapture(token, row.id, { decision: "RECHAZAR", motivo: reason.trim() }));
    if (done) onDecided(t("ops.cap_rejected"));
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("ops.cap_review_title", { amount: formatMoney(row.monto) })}
      description={row.cliente_nombre}
      className="max-w-2xl"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={rejecting ? () => setRejecting(false) : onClose} disabled={busy}>
            {t("ops.back")}
          </Button>
          {may.cancel ? (
            <Button variant="danger" size="sm" onClick={() => void decide("CANCELAR")} loading={busy} data-testid="ops-capture-cancel">
              {t("ops.cap_cancel_it")}
            </Button>
          ) : null}
          {may.reject ? (
            <Button
              variant="danger"
              size="sm"
              onClick={() => (rejecting ? void reject() : setRejecting(true))}
              loading={busy && rejecting}
              disabled={busy}
              data-testid="ops-capture-reject"
            >
              {t("ops.cap_reject")}
            </Button>
          ) : null}
          {may.approve && !rejecting ? (
            <Button
              size="sm"
              onClick={() => void decide("APROBAR")}
              loading={busy}
              disabled={!compared}
              data-testid="ops-capture-approve"
            >
              {t("ops.cap_approve")}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-4 px-5 py-4" data-testid="ops-capture-review">
        <Facts
          rows={[
            [t("ops.cap_clabe"), <span key="c" className="font-mono">{formatClabe(row.receptor_clabe)}</span>],
            [t("ops.clave_de_rastreo"), <span key="k" className="font-mono">{row.clave_rastreo}</span>],
            [t("ops.cap_bank"), row.institucion_emisora],
            [t("ops.cap_date"), formatOperationDate(row.fecha_operacion)],
            [t("ops.cap_concept_shown"), row.concepto],
            [t("ops.cap_entered_by"), enteredBy(row)],
            [t("ops.cap_entered"), <MxTime key="t" at={row.solicitada_en} />],
            ...(row.distinto_de_tx
              ? ([
                  [t("ops.cap_different_from"), <span key="d" className="font-mono text-xs">{row.distinto_de_tx}</span>],
                  [t("ops.cap_different"), row.motivo_distinto],
                ] as [string, ReactNode][])
              : []),
            ...(row.decidida_por_email ? ([[t("ops.cap_decided_by"), row.decidida_por_email]] as [string, string][]) : []),
            ...(row.motivo_rechazo ? ([[t("ops.cap_rejected_because"), row.motivo_rechazo]] as [string, string][]) : []),
          ]}
        />
        {may.cancel ? <Alert tone="info">{t("ops.cap_own_waits")}</Alert> : null}
        {may.reject && row.ya_registrado ? <Alert tone="warning">{t("ops.cap_already_reported")}</Alert> : null}
        {may.approve && !rejecting ? (
          <Checkbox id="cap-compared" checked={compared} onChange={setCompared} label={t("ops.cap_compared")} />
        ) : null}
        {rejecting ? (
          <Field label={t("ops.cap_reject_reason")} htmlFor="cap-reject-reason">
            <Textarea
              id="cap-reject-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              disabled={busy}
              data-autofocus
            />
          </Field>
        ) : null}
        {error ? (
          <div data-testid="ops-capture-error">
            <Alert tone="error">{error}</Alert>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

const TH = "px-3 py-2.5 font-semibold";

/**
 * SPEI payments entered by hand (migration 0041). Whoever enters one can only
 * cancel it: another operator compares it with the bank statement and approves
 * it, and only then does the client's balance change. The database refuses
 * anything else.
 */
export function CapturedPaymentsDesk({
  rows,
  token,
  onChanged,
  onStale,
}: {
  rows: PagoCapturado[] | null;
  token: string;
  onChanged: (message: string) => void;
  onStale: () => void;
}) {
  const [entering, setEntering] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = rows?.find((r) => r.id === openId) ?? null;

  return (
    <div data-testid="ops-captures-desk">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <p className="max-w-2xl text-xs text-muted">{t("ops.cap_intro")}</p>
        <Button size="sm" onClick={() => setEntering(true)} data-testid="ops-capture-open">
          <Plus className="size-3.5" aria-hidden />
          {t("ops.cap_enter")}
        </Button>
      </div>

      {rows === null ? (
        <div className="space-y-2 p-4" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center" data-testid="ops-captures-empty">
          <Inbox className="size-6 text-accent" aria-hidden />
          <p className="text-sm font-medium text-ink">{t("ops.cap_none")}</p>
          <p className="max-w-md text-xs text-muted">{t("ops.cap_none_hint")}</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[56rem] text-left text-[13px]">
            <caption className="sr-only">{t("ops.cap_caption")}</caption>
            <thead className="border-b border-border text-[11px] tracking-[0.12em] text-muted uppercase">
              <tr>
                <th scope="col" className={cx(TH, "pl-4")}>
                  {t("ops.client")}
                </th>
                <th scope="col" className={cx(TH, "text-right")}>
                  {t("ops.amount")}
                </th>
                <th scope="col" className={TH}>
                  {t("ops.clave_de_rastreo")}
                </th>
                <th scope="col" className={TH}>
                  {t("ops.cap_entered_by")}
                </th>
                <th scope="col" className={TH}>
                  {t("ops.cap_entered")}
                </th>
                <th scope="col" className={TH}>
                  {t("ops.status")}
                </th>
                <th scope="col" className={cx(TH, "pr-4")}>
                  <span className="sr-only">{t("ops.open_action")}</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.id} data-testid="ops-capture" data-estado={row.estado} data-key={row.clave_rastreo}>
                  <td className="px-3 py-3 pl-4 text-ink">{row.cliente_nombre}</td>
                  <td className="px-3 py-3 text-right font-medium text-ink tabular-nums">{formatMoney(row.monto)}</td>
                  <td className="px-3 py-3 font-mono text-xs text-ink-2">{row.clave_rastreo}</td>
                  <td className="px-3 py-3 text-ink-2">{enteredBy(row)}</td>
                  <td className="px-3 py-3 text-ink-2">
                    <MxTime at={row.solicitada_en} />
                  </td>
                  <td className="px-3 py-3">
                    <StateBadge estado={row.estado} />
                  </td>
                  <td className="px-3 py-3 pr-4 text-right">
                    <Button variant="secondary" size="sm" onClick={() => setOpenId(row.id)} data-testid="ops-capture-review-open">
                      {row.estado === "PENDIENTE" && !row.propia ? t("ops.cap_review") : t("ops.open_action")}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {entering ? (
        <CaptureDialog
          token={token}
          onClose={() => setEntering(false)}
          onSent={(message) => {
            setEntering(false);
            onChanged(message);
          }}
        />
      ) : null}
      {open ? (
        <ReviewDialog
          key={open.id}
          row={open}
          token={token}
          onClose={() => setOpenId(null)}
          onDecided={(message) => {
            setOpenId(null);
            onChanged(message);
          }}
          onStale={onStale}
        />
      ) : null}
    </div>
  );
}
