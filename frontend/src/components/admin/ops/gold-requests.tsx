"use client";

import { useState, type ReactNode } from "react";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { ConfirmDialog } from "@/components/admin/ops/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Badge, Button, Field, Input, type Tone } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { reasonProblem, timeLeft } from "@/lib/approvals";
import { formatGrams } from "@/lib/gold";
import { REQUEST_LABELS, REQUEST_STATE_LABELS, approveRequestCheck, requestCount, splitRequests } from "@/lib/gold-custody";
import { StepUpCancelled } from "@/lib/step-up";
import type { CustodyRequest, CustodyRequestState } from "@/types/gold-custody";

const TONES: Readonly<Record<CustodyRequestState, Tone>> = {
  PENDIENTE: "warning",
  EJECUTADA: "verified",
  RECHAZADA: "danger",
  CANCELADA: "neutral",
  VENCIDA: "neutral",
};

type Decision = { kind: "approve" | "reject" | "cancel"; request: CustodyRequest };

const DECISIONS = {
  approve: { title: "Approve and register?", label: "Approve and register" },
  reject: { title: "Reject this request?", label: "Reject" },
  cancel: { title: "Cancel your request?", label: "Cancel request" },
} as const;

function Digest({ value }: { value: string }) {
  return <code className="font-mono text-xs break-all">{value}</code>;
}

/** Everything the second operator compares with the fiduciary's document. */
function RequestFacts({ request }: { request: CustodyRequest }) {
  const { constancia } = request;
  return (
    <>
      <Facts
        rows={[
          ["Trust", `${request.institucion_fiduciaria}, ${request.folio_fideicomiso}`],
          [constancia ? "It states" : "Total", `${requestCount(request)}, ${formatGrams(request.peso_fino_total_mg)}`],
          ...(constancia
            ? ([
                ["Date", constancia.fecha_constancia],
                ["Signed document", constancia.referencia_documento],
                ["Document SHA-256", <Digest key="d" value={constancia.documento_sha256} />],
              ] as [string, ReactNode][])
            : []),
          ["Inventory digest once registered", <Digest key="h" value={request.hash_inventario} />],
          ["Requested by", <span key="p">{request.creada_por.email} · <MxTime at={request.creada_en} /></span>],
          ...(request.cerrada_en
            ? ([
                [
                  REQUEST_STATE_LABELS[request.estado],
                  <span key="c">
                    {request.cerrada_por?.email} · <MxTime at={request.cerrada_en} />
                  </span>,
                ],
              ] as [string, ReactNode][])
            : []),
          ...(request.motivo ? ([["Reason", request.motivo]] as [string, ReactNode][]) : []),
        ]}
      />
      {request.lingotes.length > 0 ? (
        <ul className="max-h-64 divide-y divide-border overflow-auto border border-border text-[13px]">
          {request.lingotes.map((b) => (
            <li key={`${b.refinador}|${b.numero_serie}`} className="flex flex-wrap justify-between gap-x-4 px-3 py-2">
              <span>
                <span className="font-mono text-ink">{b.numero_serie}</span>{" "}
                <span className="text-muted">
                  {b.refinador} · {b.ubicacion_boveda}
                </span>
              </span>
              <span className="tabular-nums">{formatGrams(b.peso_fino_mg)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * The changes to the gold in custody that wait for a second operator
 * (migration 0039), and the latest decided ones. Whoever requested one can
 * only cancel it; another operator approves it after a fresh check, which
 * registers it at once, or rejects it. The API and the database refuse the
 * rest whatever this list shows.
 */
export function GoldRequests({
  rows,
  token,
  onChanged,
}: {
  rows: CustodyRequest[];
  token: string;
  /** Something was decided, or changed under the operator: load everything again. */
  onChanged: () => void;
}) {
  const guard = useStepUp();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, setError, run } = useOpsSubmit({ onStale: onChanged });
  const { waiting, decided } = splitRequests(rows);

  const open = (kind: Decision["kind"], request: CustodyRequest) => {
    setError(null);
    setNotice(null);
    setReason("");
    setDecision({ kind, request });
  };

  const decide = async () => {
    if (!decision) return;
    const { kind, request } = decision;
    if (kind === "reject") {
      const problem = reasonProblem(reason);
      if (problem) {
        setError(problem);
        return;
      }
    }
    const done = await run(async () => {
      if (kind === "reject") return api.opsGoldReject(token, request.id, reason.trim());
      if (kind === "cancel") return api.opsGoldCancel(token, request.id);
      try {
        return await guard(() => api.opsGoldApprove(token, request.id, request.huella), approveRequestCheck(request));
      } catch (e) {
        if (e instanceof StepUpCancelled) return null;
        throw e;
      }
    });
    if (!done) return;
    setNotice(`${REQUEST_LABELS[done.tipo]}: ${REQUEST_STATE_LABELS[done.estado].toLowerCase()}.`);
    setDecision(null);
    onChanged();
  };

  return (
    <Section title="Requests">
      <div className="space-y-3" data-testid="ops-gold-requests">
        {notice ? (
          <Alert tone="success">
            <span data-testid="ops-gold-request-notice">{notice}</span>
          </Alert>
        ) : null}
        {waiting.length === 0 ? <p className="text-[13px] text-muted">Nothing waits for a second operator.</p> : null}
        <ul className="space-y-3">
          {waiting.map((r) => (
            <li key={r.id} className="space-y-3 border border-border p-4" data-testid="ops-gold-request" data-id={r.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-ink">{REQUEST_LABELS[r.tipo]}</p>
                <span className="flex items-center gap-2 text-xs text-muted">
                  {timeLeft(r.expira_en, Date.now())}
                  <Badge tone={TONES[r.estado]}>{REQUEST_STATE_LABELS[r.estado]}</Badge>
                </span>
              </div>
              <RequestFacts request={r} />
              <div className="flex flex-wrap items-center gap-2">
                {r.puede_decidir ? (
                  <>
                    <Button size="sm" onClick={() => open("approve", r)} data-testid="ops-gold-request-approve">
                      Approve
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => open("reject", r)} data-testid="ops-gold-request-reject">
                      Reject
                    </Button>
                  </>
                ) : null}
                {r.puede_cancelar ? (
                  <>
                    <Button variant="secondary" size="sm" onClick={() => open("cancel", r)} data-testid="ops-gold-request-cancel">
                      Cancel request
                    </Button>
                    <p className="text-xs text-muted">You requested it: another operator has to approve it.</p>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
        {decided.length > 0 ? (
          <details className="border border-border">
            <summary className="cursor-pointer px-4 py-3 text-[13px] text-ink-2">Decided ({decided.length})</summary>
            <ul className="divide-y divide-border border-t border-border" data-testid="ops-gold-decided">
              {decided.map((r) => (
                <li key={r.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[13px] font-medium text-ink">{REQUEST_LABELS[r.tipo]}</p>
                    <Badge tone={TONES[r.estado]}>{REQUEST_STATE_LABELS[r.estado]}</Badge>
                  </div>
                  <RequestFacts request={r} />
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
      {decision ? (
        <ConfirmDialog
          open
          title={DECISIONS[decision.kind].title}
          confirmLabel={DECISIONS[decision.kind].label}
          danger={decision.kind !== "approve"}
          busy={busy}
          error={error}
          onConfirm={() => void decide()}
          onCancel={() => setDecision(null)}
          testId="ops-gold-decision"
        >
          {decision.kind === "approve" ? (
            <p className="text-sm text-ink-2">
              {REQUEST_LABELS[decision.request.tipo]}, {requestCount(decision.request)}. Compare it with the fiduciary&apos;s
              signed document first: once registered, it cannot be edited.
            </p>
          ) : decision.kind === "reject" ? (
            <Field label="Why are you rejecting it?" htmlFor="gold-reject-reason">
              <Input
                id="gold-reject-reason"
                value={reason}
                maxLength={300}
                onChange={(e) => setReason(e.target.value)}
                disabled={busy}
              />
            </Field>
          ) : (
            <p className="text-sm text-ink-2">Nothing was registered. You can check the change and request it again.</p>
          )}
        </ConfirmDialog>
      ) : null}
    </Section>
  );
}
