"use client";

import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { Hourglass, ShieldCheck } from "lucide-react";

import { useStepUp } from "@/components/security/step-up-provider";
import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button, Input, type Tone } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { EstadoPago, SolicitudPago } from "@/lib/api/types";
import {
  APPROVAL_STATE_LABELS,
  PAYMENT_LABELS,
  amountNote,
  approvalCheck,
  goldCapNote,
  goldCeiling,
  decisionBlock,
  formatClabe,
  paymentAmount,
  paymentRecipient,
  personName,
  reasonProblem,
  splitPayments,
  timeLeft,
} from "@/lib/approvals";
import { TREASURY_PATH } from "@/lib/company";

/*
 * Payments of a company that wait for a second person (migration 0038).
 *
 * - `PaymentApprovals`, on /dashboard/treasury: every waiting payment with its
 *   exact amount, recipient and CLABE, who submitted it and until when it can
 *   be approved; then the decided ones. A treasury admin other than whoever
 *   submitted it approves it (a fresh check, then it is paid at once) or
 *   rejects it with a reason; whoever submitted it can only cancel it. The
 *   buttons follow the backend's `puede_decidir` and `puede_cancelar`; the
 *   backend and the database refuse the rest whatever this page shows.
 * - `CompanySignInNotice`: the company's own sign-in never submits a payment;
 *   the pages that would send one say who does.
 * - `SubmittedForApproval`: what the withdrawal and gold payment drawers show
 *   instead of a receipt.
 */

const POLL_MS = 30_000;

const TONES: Readonly<Record<EstadoPago, Tone>> = {
  PENDIENTE: "warning",
  APROBADA: "verified",
  EJECUTADA: "verified",
  RECHAZADA: "danger",
  CANCELADA: "neutral",
  VENCIDA: "neutral",
  FALLIDA: "danger",
};

type Step = "approve" | "reject" | "cancel";

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] tracking-[0.12em] text-muted uppercase">{label}</dt>
      <dd className="mt-0.5 text-sm break-words text-ink" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

function PaymentFacts({ payment, now }: { payment: SolicitudPago; now: number }) {
  const note = amountNote(payment);
  const reference = "referencia_numerica" in payment.carga ? payment.carga.referencia_numerica : null;
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted">{PAYMENT_LABELS[payment.tipo]}</p>
          <p className="text-lg font-semibold text-ink tabular-nums" data-testid="approval-amount">
            {paymentAmount(payment)}
          </p>
          {note ? (
            <p className="text-xs text-ink-2" data-testid="approval-amount-note">
              {note}
            </p>
          ) : null}
        </div>
        <Badge tone={TONES[payment.estado]}>{APPROVAL_STATE_LABELS[payment.estado]}</Badge>
      </div>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Fact label="To" testId="approval-recipient">
          {paymentRecipient(payment)}
          <span className="block font-mono text-xs text-ink-2">CLABE {formatClabe(payment.carga.clabe)}</span>
        </Fact>
        <Fact label="Concept">
          {payment.carga.concepto || "None"}
          {reference !== null ? <span className="block text-xs text-ink-2">Reference {reference}</span> : null}
        </Fact>
        <Fact label="Submitted by" testId="approval-maker">
          {personName(payment.creada_por)}
          <span className="block text-xs text-ink-2">{formatDateTime(payment.creada_en)}</span>
        </Fact>
        {payment.estado === "PENDIENTE" ? (
          <Fact label="Approve before" testId="approval-expiry">
            {formatDateTime(payment.expira_en)}
            <span className="block text-xs text-ink-2">{timeLeft(payment.expira_en, now)}</span>
          </Fact>
        ) : payment.cerrada_en ? (
          <Fact label={payment.decidida_por ? "Decided by" : "Closed"}>
            {payment.decidida_por ? personName(payment.decidida_por) : APPROVAL_STATE_LABELS[payment.estado]}
            <span className="block text-xs text-ink-2">{formatDateTime(payment.cerrada_en)}</span>
          </Fact>
        ) : null}
      </dl>
      {payment.motivo ? <p className="text-xs text-ink-2">Reason: {payment.motivo}</p> : null}
      {payment.codigo_fallo ? (
        <p className="text-xs text-danger">
          {describeError(new ApiError(422, payment.codigo_fallo, "The payment could not be made."))}
          {payment.codigo_fallo === "ORO_MAXIMO_EXCEDIDO" ? null : " Submit it again if it is still needed."}
        </p>
      ) : null}
    </>
  );
}

function WaitingPayment({
  payment,
  now,
  acting,
  busy,
  onApprove,
  onReject,
  onCancel,
}: {
  payment: SolicitudPago;
  now: number;
  acting: boolean;
  busy: boolean;
  onApprove: () => Promise<void>;
  onReject: (reason: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [step, setStep] = useState<Step | null>(null);
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const blockId = useId();
  const reasonId = useId();
  const block = decisionBlock(payment, acting);
  const reasonIssue = reasonProblem(reason);
  const amount = paymentAmount(payment);

  const back = (
    <Button type="button" size="sm" variant="ghost" onClick={() => setStep(null)} disabled={busy}>
      Go back
    </Button>
  );
  return (
    <li
      className="space-y-3 px-4 py-4 sm:px-5"
      data-testid="payment-approval"
      data-id={payment.id}
      data-own={payment.es_propia}
    >
      <PaymentFacts payment={payment} now={now} />
      {step === "approve" ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Confirm approving">
          <p className="w-full text-sm text-ink">
            Pay {amount} to {paymentRecipient(payment)} now? It leaves the vault as soon as you approve it.
          </p>
          <Button type="button" size="sm" loading={busy} onClick={() => void onApprove()} data-testid="approval-approve-confirm">
            Approve and pay
          </Button>
          {back}
        </div>
      ) : step === "reject" ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            setTried(true);
            if (!reasonIssue) void onReject(reason.trim());
          }}
        >
          <label htmlFor={reasonId} className="text-xs font-medium text-ink-2">
            Why are you rejecting it?
          </label>
          <Input
            id={reasonId}
            value={reason}
            maxLength={300}
            onChange={(e) => setReason(e.target.value)}
            aria-invalid={tried && reasonIssue !== null}
            data-testid="approval-reason"
          />
          {tried && reasonIssue ? <p className="text-xs text-danger">{reasonIssue}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" variant="danger" loading={busy} data-testid="approval-reject-confirm">
              Reject payment
            </Button>
            {back}
          </div>
        </form>
      ) : step === "cancel" ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Confirm cancelling">
          <p className="w-full text-sm text-ink">Cancel this payment of {amount}? Nothing has been paid.</p>
          <Button
            type="button"
            size="sm"
            variant="danger"
            loading={busy}
            onClick={() => void onCancel()}
            data-testid="approval-cancel-confirm"
          >
            Cancel payment
          </Button>
          {back}
        </div>
      ) : (
        <div className="space-y-2">
          {payment.puede_decidir || payment.puede_cancelar ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                disabled={!payment.puede_decidir}
                aria-describedby={block ? blockId : undefined}
                onClick={() => setStep("approve")}
                data-testid="approval-approve"
              >
                Approve
              </Button>
              {payment.puede_decidir ? (
                <Button type="button" size="sm" variant="secondary" onClick={() => setStep("reject")} data-testid="approval-reject">
                  Reject
                </Button>
              ) : null}
              {payment.puede_cancelar ? (
                <Button type="button" size="sm" variant="secondary" onClick={() => setStep("cancel")} data-testid="approval-cancel">
                  Cancel payment
                </Button>
              ) : null}
            </div>
          ) : null}
          {block ? (
            <p id={blockId} className="text-xs text-muted" data-testid="approval-block">
              {block}
            </p>
          ) : null}
        </div>
      )}
    </li>
  );
}

export function PaymentApprovals({
  token,
  acting,
  onChange,
  onUnauthorized,
}: {
  token: string;
  /** An individual acting for the company; otherwise, the company's own sign-in, which never approves. */
  acting: boolean;
  /** A payment was made or closed: the rest of the page may show it. */
  onChange: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const guard = useStepUp();
  const [payments, setPayments] = useState<SolicitudPago[] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ tone: "success" | "error" | "info"; text: string } | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setPayments(await api.paymentApprovals(token, signal));
        setNow(Date.now());
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) onUnauthorized();
        else setLoadError(describeError(error));
      }
    },
    [token, onUnauthorized],
  );

  // Someone else submits and decides: keep it current while the page is open.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = window.setInterval(() => void load(controller.signal), POLL_MS);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [load]);

  const decide = async (payment: SolicitudPago, run: () => Promise<SolicitudPago>, done: string) => {
    setBusy(payment.id);
    setOutcome(null);
    try {
      await run();
      setOutcome({ tone: "success", text: done });
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setOutcome({ tone: "error", text: describeError(error) });
    } finally {
      // Also after a refusal: it may have been decided by someone else, or failed for good.
      await load();
      setBusy(null);
    }
    await onChange();
  };

  const { waiting, decided } = splitPayments(payments ?? []);
  return (
    <section
      aria-labelledby="payment-approvals-title"
      className="border border-border bg-surface"
      data-testid="payment-approvals"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-synthetic-yellow" aria-hidden />
          <h3 id="payment-approvals-title" className="text-sm font-semibold text-ink">
            Payments waiting for approval
          </h3>
        </div>
        <span className="text-xs text-muted tabular-nums" data-testid="payment-approvals-count">
          {waiting.length} waiting
        </span>
      </header>
      <p className="border-b border-border px-4 py-3 text-xs text-ink-2 sm:px-5">
        Every payment out of the company&apos;s vault needs two people: one submits it and another treasury admin
        approves it within 24 hours. Each treasury admin gets a notification when a payment waits for them.
      </p>
      {acting ? null : (
        <div className="px-4 pt-4 sm:px-5">
          <CompanySignInNotice />
        </div>
      )}
      {outcome ? (
        <div className="px-4 pt-4 sm:px-5" data-testid="approval-outcome">
          <Alert tone={outcome.tone}>{outcome.text}</Alert>
        </div>
      ) : null}
      {loadError ? (
        <div className="px-4 pt-4 sm:px-5">
          <Alert tone="warning">Could not refresh the payments: {loadError}</Alert>
        </div>
      ) : null}
      {payments === null ? (
        loadError ? null : <p className="px-4 py-8 text-center text-sm text-muted sm:px-5">Loading payments…</p>
      ) : waiting.length === 0 ? (
        <p className="px-4 py-8 text-center text-sm text-muted sm:px-5">No payments are waiting.</p>
      ) : (
        <ul className="divide-y divide-border">
          {waiting.map((p) => (
            <WaitingPayment
              key={p.id}
              payment={p}
              now={now}
              acting={acting}
              busy={busy === p.id}
              onApprove={() =>
                decide(
                  p,
                  () => guard(() => api.approvePayment(token, p.id, p.huella), approvalCheck(p)),
                  `Approved and paid: ${paymentAmount(p)} to ${paymentRecipient(p)}.`,
                )
              }
              onReject={(reason) =>
                decide(p, () => api.rejectPayment(token, p.id, reason), `Rejected: ${paymentAmount(p)} was not paid.`)
              }
              onCancel={() => decide(p, () => api.cancelPayment(token, p.id), `Cancelled: ${paymentAmount(p)} was not paid.`)}
            />
          ))}
        </ul>
      )}
      {decided.length > 0 ? (
        <details className="border-t border-border" data-testid="payment-approvals-history">
          <summary className="cursor-pointer px-4 py-3 text-xs font-medium text-ink-2 sm:px-5">
            Decided payments ({decided.length})
          </summary>
          <ul className="divide-y divide-border border-t border-border">
            {decided.map((p) => (
              <li
                key={p.id}
                className="space-y-3 px-4 py-4 sm:px-5"
                data-testid="payment-decided"
                data-id={p.id}
                data-status={p.estado}
              >
                <PaymentFacts payment={p} now={now} />
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

/** The company's own sign-in sends no payments: who does, and from where. */
export function CompanySignInNotice({ id }: { id?: string }) {
  return (
    <div id={id} data-testid="company-sign-in-notice">
      <Alert tone="info" title="This sign-in cannot send payments">
        You are signed in as the company itself. Someone with a treasury role submits each payment from their own sign-in,
        with “Operate as this company” in Treasury, and another treasury admin approves it.
      </Alert>
    </div>
  );
}

/** Before submitting, in a company's drawer: what the button will do and, for a payment with gold, its cap. */
export function SecondApprovalNote({ expectedGoldMg = null }: { expectedGoldMg?: string | null }) {
  const max = expectedGoldMg === null ? null : goldCeiling(expectedGoldMg);
  return (
    <div className="space-y-1.5 border border-border bg-surface-2 px-3 py-2.5 text-xs text-ink-2" data-testid="second-approval-note">
      <p>This is a company payment: nothing leaves until another treasury admin approves it.</p>
      {expectedGoldMg !== null && max !== null ? (
        <p data-testid="gold-cap-note">{goldCapNote(expectedGoldMg, max)}</p>
      ) : null}
    </div>
  );
}

/** After submitting: it waits, nothing left the vault. */
export function SubmittedForApproval({ payment, onDone }: { payment: SolicitudPago; onDone: () => void }) {
  const note = amountNote(payment);
  return (
    <div className="space-y-5 px-5 pt-6 pb-[calc(1.25rem+env(safe-area-inset-bottom))]" data-testid="approval-submitted">
      <div className="flex items-start gap-3" role="status">
        <Hourglass className="mt-0.5 size-5 shrink-0 text-synthetic-yellow" aria-hidden />
        <div className="space-y-1">
          <p className="text-base font-semibold text-ink">Submitted for second approval</p>
          <p className="text-sm text-ink-2">
            Nothing has left the vault yet. Another treasury admin has to approve it.
          </p>
        </div>
      </div>
      <dl className="grid gap-3 border-y border-border py-4">
        <Fact label="Amount">
          <span className="font-semibold tabular-nums">{paymentAmount(payment)}</span>
          {note ? <span className="block text-xs text-ink-2">{note}</span> : null}
        </Fact>
        <Fact label="To">
          {paymentRecipient(payment)}
          <span className="block font-mono text-xs text-ink-2">CLABE {formatClabe(payment.carga.clabe)}</span>
        </Fact>
        <Fact label="Approve before">{formatDateTime(payment.expira_en)}</Fact>
      </dl>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={onDone} data-testid="approval-submitted-done">
          Done
        </Button>
        <Link href={TREASURY_PATH} onClick={onDone} className="text-sm font-medium text-ink underline underline-offset-4">
          See it in Treasury
        </Link>
      </div>
    </div>
  );
}
