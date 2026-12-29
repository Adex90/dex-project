"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftRight, CheckCircle2, ExternalLink, History, MessageSquareText, PlayCircle } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Choice, Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { EMPTY_NOTE, NoteField, noteBody, noteText, useNoteTemplates } from "@/components/admin/ops/note-field";
import { ClarificationStateBadge, ConfirmDialog, DueText } from "@/components/admin/ops/parts";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { CopyButton, TransferStatusBadge } from "@/components/transfers/transfer-parts";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { Uuid } from "@/lib/api/types";
import { formatMoney } from "@/lib/decimal";
import {
  CLARIFICATION_STATE_LABELS,
  MOTIVO_LABELS,
  NOTE_TEMPLATES,
  clarificationStepActor,
  isClosedClarification,
  nextStates,
  waitsForApproval,
} from "@/lib/operations";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import {
  KIND_LABELS,
  bankLabel,
  formatOperationDate,
  maskedAccount,
  returnReasonText,
  transferTimeline,
} from "@/lib/transfers";
import { useAuthStore } from "@/store/auth";
import type { CasoAclaracion } from "@/types/operations";
import type { TrackedTransfer } from "@/types/transfers";

type Outcome = "RESUELTA" | "RECHAZADA";

const OUTCOME_HINTS: Readonly<Record<Outcome, string>> = {
  RESUELTA: "The client's claim is settled: the money arrived, came back or was corrected.",
  RECHAZADA: "The transfer was processed as instructed: there is nothing to correct.",
};

function RequestSection({ caso, now }: { caso: CasoAclaracion; now: Date }) {
  const closed = isClosedClarification(caso.estado);
  return (
    <Section title="The client's request" icon={<MessageSquareText className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          ["Reason", MOTIVO_LABELS[caso.motivo]],
          [
            "What they wrote",
            caso.descripcion ? (
              <blockquote
                className="border-l-2 border-border pl-3 whitespace-pre-wrap text-ink"
                data-testid="ops-clarification-description"
              >
                {caso.descripcion}
              </blockquote>
            ) : null,
          ],
          ["Opened", <MxTime key="abierta" at={caso.creada_en} />],
          closed && caso.cerrada_en
            ? ["Closed", <MxTime key="cerrada" at={caso.cerrada_en} />]
            : [
                "Answer due",
                <span key="vence" className="inline-flex flex-wrap items-baseline gap-2">
                  <DueText venceEn={caso.vence_en} now={now} />
                  <span className="text-xs text-muted">
                    (<MxTime at={caso.vence_en} style="date" />, 45 days)
                  </span>
                </span>,
              ],
          ["Client", `${caso.cliente_nombre} · ${caso.cliente_email}`],
        ]}
      />
    </Section>
  );
}

function TransferSection({ caso }: { caso: CasoAclaracion }) {
  const t: TrackedTransfer = caso.transferencia;
  const { name, bank, account_last4 } = t.counterparty;
  const side = t.direction === "incoming" ? "Sender" : "Beneficiary";
  const steps = transferTimeline(t);
  return (
    <Section title="Transfer" icon={<ArrowLeftRight className="size-3.5" aria-hidden />}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xl font-semibold text-ink tabular-nums" data-testid="ops-clarification-amount">
          {formatMoney(t.amount)} <span className="text-xs font-medium text-muted">MXN</span>
        </span>
        <TransferStatusBadge transfer={t} />
        <span className="text-xs text-muted">
          {KIND_LABELS[t.kind]} · {t.direction === "incoming" ? "received by the client" : "sent by the client"}
          {t.simulated ? " · demo" : ""}
        </span>
      </div>
      <div className="flex items-center gap-3 border border-border bg-bg py-2 pr-2 pl-3">
        <p
          className="min-w-0 flex-1 font-mono text-sm tracking-[0.06em] break-all text-ink select-all"
          data-testid="ops-clarification-clave"
        >
          {t.tracking_key}
        </p>
        <CopyButton value={t.tracking_key} label="Copy" />
      </div>
      <Facts
        rows={
          [
            [side, name],
            ["Bank", bankLabel(bank)],
            [
              "Account",
              account_last4 !== null ? <span className="font-mono">{maskedAccount(account_last4)}</span> : null,
            ],
            ["Operation date", t.operation_date ? formatOperationDate(t.operation_date) : null],
            ["Concept", t.concept],
            ["Numeric reference", t.numeric_reference !== null ? String(t.numeric_reference) : null],
            ["Returned because", t.status === "returned" ? returnReasonText(t.return_reason) : null],
            [
              "Ledger movement",
              t.transaction_id ? <span className="font-mono text-xs">{t.transaction_id}</span> : null,
            ],
            [
              "Refund movement",
              t.refund_transaction_id ? <span className="font-mono text-xs">{t.refund_transaction_id}</span> : null,
            ],
          ].filter(([, v]) => v !== null) as [string, ReactNode][]
        }
      />
      <ol className="grid gap-1.5 sm:grid-cols-2" aria-label="Settlement steps">
        {steps.map((s) => (
          <li
            key={s.key}
            className="flex items-baseline justify-between gap-3 border border-border px-3 py-1.5 text-xs"
          >
            <span
              className={cx(
                "font-medium",
                s.state === "done" ? "text-ink" : s.state === "returned" ? "text-warning" : "text-muted",
              )}
            >
              {s.title}
            </span>
            <span className="text-muted tabular-nums">
              {s.at ? (
                <MxTime at={s.at} />
              ) : s.date ? (
                formatOperationDate(s.date)
              ) : s.state === "current" ? (
                "In progress"
              ) : (
                "—"
              )}
            </span>
          </li>
        ))}
      </ol>
      {t.cep?.available ? (
        <a
          href={t.cep.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent hover:underline"
        >
          Banxico CEP lookup
          <ExternalLink className="size-3.5" aria-hidden />
          <span className="sr-only">(opens Banxico&apos;s site in a new tab)</span>
        </a>
      ) : null}
    </Section>
  );
}

function TrailSection({ caso }: { caso: CasoAclaracion }) {
  return (
    <Section title="Staff trail" icon={<History className="size-3.5" aria-hidden />}>
      <ol className="space-y-2.5" data-testid="ops-clarification-trail">
        {caso.pasos.map((paso, i) => (
          <li
            key={i}
            className="border-l-2 border-border pl-3 text-[13px]"
            data-testid="ops-clarification-step"
            data-estado={paso.estado_nuevo}
          >
            <p className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="font-medium text-ink">
                {paso.estado_anterior
                  ? `${CLARIFICATION_STATE_LABELS[paso.estado_anterior]} → ${CLARIFICATION_STATE_LABELS[paso.estado_nuevo]}`
                  : "Opened"}
              </span>
              <span className="text-xs text-muted">
                <MxTime at={paso.ocurrido_en} />
              </span>
            </p>
            <p className="text-xs text-muted">{clarificationStepActor(paso)}</p>
            {paso.nota ? <p className="mt-1 text-xs text-ink-2">“{paso.nota}”</p> : null}
          </li>
        ))}
      </ol>
    </Section>
  );
}

function ActionSection({
  caso,
  token,
  onChanged,
  onStale,
}: {
  caso: CasoAclaracion;
  token: string;
  onChanged: (message: string, close: boolean) => void;
  onStale: (message: string) => void;
}) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [note, setNote] = useState(EMPTY_NOTE);
  const templates = useNoteTemplates(token);
  const [confirming, setConfirming] = useState(false);
  const submit = useOpsSubmit({
    onStale: (message) => {
      setConfirming(false);
      onStale(message);
    },
  });
  const allowed = nextStates(caso.estado);
  const body = noteBody(note);

  const startReview = async () => {
    const ok = await submit.run(async () => {
      await api.opsChangeClarification(token, caso.id, { estado: "EN_REVISION" });
      return true;
    });
    if (ok) onChanged(`You are reviewing clarification #${caso.numero}.`, false);
  };

  const close = async () => {
    if (!outcome || !body) return;
    const answer = await submit.run(() => api.opsChangeClarification(token, caso.id, { estado: outcome, ...body }));
    if (answer === null) return;
    setConfirming(false);
    if (waitsForApproval(answer)) {
      onChanged(`Your note for clarification #${caso.numero} waits for another operator. Nothing changed yet.`, true);
      return;
    }
    onChanged(
      `Clarification #${caso.numero} is ${outcome === "RESUELTA" ? "resolved" : "declined"}. The client can read your note.`,
      true,
    );
  };

  return (
    <Section title="Answer" icon={<CheckCircle2 className="size-3.5" aria-hidden />} className="bg-surface-2/40">
      {allowed.includes("EN_REVISION") ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-surface px-4 py-3">
          <p className="max-w-md text-xs text-ink-2">
            Start the review to put your name on it, so other operators know it is taken. The client sees it as
            &ldquo;In review&rdquo;.
          </p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void startReview()}
            loading={submit.busy && !confirming}
            data-testid="ops-clarification-start"
          >
            <PlayCircle className="size-3.5" aria-hidden />
            Start review
          </Button>
        </div>
      ) : caso.revisada_por_email ? (
        <p className="text-xs text-muted">In review by {caso.revisada_por_email}.</p>
      ) : null}

      <fieldset className="space-y-2">
        <legend className="mb-2 text-xs font-medium text-ink-2">Close it as</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(["RESUELTA", "RECHAZADA"] as const).map((o) => (
            <Choice
              key={o}
              name={`outcome-${caso.id}`}
              value={o}
              checked={outcome === o}
              onChange={(v) => setOutcome(v as Outcome)}
              label={CLARIFICATION_STATE_LABELS[o]}
              hint={OUTCOME_HINTS[o]}
            />
          ))}
        </div>
      </fieldset>

      {outcome ? (
        <NoteField
          id={`note-${caso.id}`}
          templates={templates}
          note={note}
          onChange={setNote}
          suggestions={NOTE_TEMPLATES[outcome]}
          testId="ops-clarification-note"
        />
      ) : null}

      <div className="flex justify-end">
        <Button
          onClick={() => setConfirming(true)}
          disabled={!outcome || !body}
          variant={outcome === "RECHAZADA" ? "secondary" : "primary"}
          data-testid="ops-clarification-close"
        >
          {outcome === "RECHAZADA" ? "Decline clarification" : "Resolve clarification"}
        </Button>
      </div>

      {submit.error && !confirming ? <Alert tone="error">{submit.error}</Alert> : null}

      <ConfirmDialog
        open={confirming}
        title={`Close clarification #${caso.numero} as ${outcome ? CLARIFICATION_STATE_LABELS[outcome].toLowerCase() : ""}?`}
        confirmLabel={outcome === "RECHAZADA" ? "Decline" : "Resolve"}
        busy={submit.busy}
        error={submit.error}
        onConfirm={() => void close()}
        onCancel={() => {
          setConfirming(false);
          submit.setError(null);
        }}
        testId="ops-clarification-confirm"
      >
        <p>
          {note.plantilla
            ? "The client reads this note in their app. A closed clarification cannot be reopened."
            : "Another operator reads it first. Once approved, the client reads it and the clarification closes for good."}
        </p>
        <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-ink whitespace-pre-wrap">
          {noteText(note)}
        </blockquote>
      </ConfirmDialog>
    </Section>
  );
}

function ResolutionSection({ caso }: { caso: CasoAclaracion }) {
  return (
    <Section title="Answer" icon={<CheckCircle2 className="size-3.5" aria-hidden />}>
      <div className="space-y-2" data-testid="ops-clarification-closed">
        <p className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
          <ClarificationStateBadge estado={caso.estado} />
          {caso.cerrada_en ? (
            <span className="text-xs text-muted">
              <MxTime at={caso.cerrada_en} />
            </span>
          ) : null}
        </p>
        {caso.nota_resolucion ? (
          <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-sm text-ink whitespace-pre-wrap">
            {caso.nota_resolucion}
          </blockquote>
        ) : null}
        <p className="text-xs text-muted">Closed clarifications cannot be reopened.</p>
      </div>
    </Section>
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * One SPEI clarification in a drawer: the client's request and its 45-day
 * target, the transfer exactly as the client sees it (from the same tracker),
 * the staff trail (who moved it, when) and the answer: start the review, then
 * resolve or decline it with a note the client reads: a text compliance
 * approved, or the operator's own words, checked live against tipping-off terms
 * and approved by a second operator (migration 0040).
 */
export function ClarificationDrawer({
  id,
  token,
  now,
  onClose,
  onChanged,
  onQueueStale,
}: {
  id: Uuid;
  token: string;
  now: Date;
  onClose: () => void;
  /** After a change: the page's notice and a queue reload; `close` closes the drawer. */
  onChanged: (message: string, close: boolean) => void;
  /** The clarification changed under the operator: the queue reloads too. */
  onQueueStale: () => void;
}) {
  const router = useRouter();
  const [caso, setCaso] = useState<CasoAclaracion | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reloads, setReloads] = useState(0);
  const [notice, setNotice] = useState<{ tone: "info" | "success"; text: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    api.opsClarification(token, id, controller.signal).then(
      (c) => {
        if (!controller.signal.aborted) setCaso(c);
      },
      (e) => {
        if (isAbort(e) || controller.signal.aborted) return;
        if (e instanceof ApiError && e.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        setLoadError(e);
      },
    );
    return () => controller.abort();
  }, [token, id, reloads, router]);

  const onStale = useCallback(
    (message: string) => {
      setNotice({ tone: "info", text: message });
      setReloads((n) => n + 1);
      onQueueStale();
    },
    [onQueueStale],
  );

  const changed = useCallback(
    (message: string, close: boolean) => {
      if (!close) {
        setNotice({ tone: "success", text: message });
        setReloads((n) => n + 1);
      }
      onChanged(message, close);
    },
    [onChanged],
  );

  const shown = caso?.id === id ? caso : null;
  const notFound = loadError instanceof ApiError && loadError.status === 404;

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={shown ? `Clarification #${shown.numero}` : "Clarification"}
      description={
        shown ? (
          <span className="flex flex-wrap items-center gap-2">
            <span>{shown.cliente_nombre}</span>
            <ClarificationStateBadge estado={shown.estado} />
            <span className="text-xs text-muted">{MOTIVO_LABELS[shown.motivo]}</span>
          </span>
        ) : undefined
      }
    >
      <div data-testid="ops-clarification-case" data-id={id} data-estado={shown?.estado}>
        {notice ? (
          <div className="px-5 pt-4">
            <Alert tone={notice.tone}>{notice.text}</Alert>
          </div>
        ) : null}
        {loadError && !shown ? (
          <div className="p-5">
            <Alert tone="error" title={notFound ? "Clarification not found" : "Could not load the clarification"}>
              {notFound ? "There is no clarification with this id." : opsMessage(loadError)}{" "}
              {notFound ? null : (
                <Button variant="ghost" size="sm" onClick={() => setReloads((n) => n + 1)}>
                  Retry
                </Button>
              )}
            </Alert>
          </div>
        ) : !shown ? (
          <div className="space-y-3 p-5" aria-busy="true">
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        ) : (
          <>
            <RequestSection caso={shown} now={now} />
            <TransferSection caso={shown} />
            <TrailSection caso={shown} />
            {isClosedClarification(shown.estado) ? (
              <ResolutionSection caso={shown} />
            ) : (
              <ActionSection key={shown.estado} caso={shown} token={token} onChanged={changed} onStale={onStale} />
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
