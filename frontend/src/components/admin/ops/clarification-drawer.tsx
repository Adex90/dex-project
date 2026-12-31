"use client";

import { ActionButton } from "@/components/admin/stale";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftRight, CheckCircle2, ExternalLink, History, MessageSquareText, PlayCircle } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Choice, Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { ClarificationStateBadge, ClientTextField, ConfirmDialog, DueText } from "@/components/admin/ops/parts";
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
  checkClientText,
  clarificationStepActor,
  isClosedClarification,
  nextStates,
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
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

type Outcome = "RESUELTA" | "RECHAZADA";

const OUTCOME_HINTS: Readonly<Record<Outcome, string>> = {
  RESUELTA: t("ops.the_client_s_claim_is_settled"),
  RECHAZADA: t("ops.the_transfer_was_processed_as_instructed"),
};

function RequestSection({ caso, now }: { caso: CasoAclaracion; now: Date }) {
  const closed = isClosedClarification(caso.estado);
  return (
    <Section title={t("ops.the_client_s_request")} icon={<MessageSquareText className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          [t("ops.reason"), MOTIVO_LABELS[caso.motivo]],
          [
            t("ops.what_they_wrote"),
            caso.descripcion ? (
              <blockquote
                className="border-l-2 border-border pl-3 whitespace-pre-wrap text-ink"
                data-testid="ops-clarification-description"
              >
                {caso.descripcion}
              </blockquote>
            ) : null,
          ],
          [t("ops.opened"), <MxTime key="abierta" at={caso.creada_en} />],
          closed && caso.cerrada_en
            ? [t("ops.closed"), <MxTime key="cerrada" at={caso.cerrada_en} />]
            : [
                t("ops.answer_due"),
                <span key="vence" className="inline-flex flex-wrap items-baseline gap-2">
                  <DueText venceEn={caso.vence_en} now={now} />
                  <span className="text-xs text-muted">
                    (<MxTime at={caso.vence_en} style="date" />{t("ops.45_days")}
                  </span>
                </span>,
              ],
          [t("ops.client"), `${caso.cliente_nombre} · ${caso.cliente_email}`],
        ]}
      />
    </Section>
  );
}

function TransferSection({ caso }: { caso: CasoAclaracion }) {
  const entry: TrackedTransfer = caso.transferencia;
  const { name, bank, account_last4 } = entry.counterparty;
  const side = entry.direction === "incoming" ? t("ops.sender") : t("ops.beneficiary");
  const steps = transferTimeline(entry);
  return (
    <Section title={t("ops.transfer")} icon={<ArrowLeftRight className="size-3.5" aria-hidden />}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xl font-semibold text-ink tabular-nums" data-testid="ops-clarification-amount">
          {formatMoney(entry.amount)} <span className="text-xs font-medium text-muted">{t("ops.mxn")}</span>
        </span>
        <TransferStatusBadge transfer={entry} />
        <span className="text-xs text-muted">
          {KIND_LABELS[entry.kind]} · {entry.direction === "incoming" ? t("ops.received_by_the_client") : t("ops.sent_by_the_client")}
          {entry.simulated ? t("ops.demo_mark") : ""}
        </span>
      </div>
      <div className="flex items-center gap-3 border border-border bg-bg py-2 pr-2 pl-3">
        <p
          className="min-w-0 flex-1 font-mono text-sm tracking-[0.06em] break-all text-ink select-all"
          data-testid="ops-clarification-clave"
        >
          {entry.tracking_key}
        </p>
        <CopyButton value={entry.tracking_key} label={t("ops.copy")} />
      </div>
      <Facts
        rows={
          [
            [side, name],
            [t("ops.bank"), bankLabel(bank)],
            [
              t("ops.account"),
              account_last4 !== null ? <span className="font-mono">{maskedAccount(account_last4)}</span> : null,
            ],
            [t("ops.operation_date"), entry.operation_date ? formatOperationDate(entry.operation_date) : null],
            [t("ops.concept"), entry.concept],
            [t("ops.numeric_reference"), entry.numeric_reference !== null ? String(entry.numeric_reference) : null],
            [t("ops.returned_because"), entry.status === "returned" ? returnReasonText(entry.return_reason) : null],
            [
              t("ops.ledger_movement"),
              entry.transaction_id ? <span className="font-mono text-xs">{entry.transaction_id}</span> : null,
            ],
            [
              t("ops.refund_movement"),
              entry.refund_transaction_id ? <span className="font-mono text-xs">{entry.refund_transaction_id}</span> : null,
            ],
          ].filter(([, v]) => v !== null) as [string, ReactNode][]
        }
      />
      <ol className="grid gap-1.5 sm:grid-cols-2" aria-label={t("ops.settlement_steps")}>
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
                t("ops.in_progress")
              ) : (
                "—"
              )}
            </span>
          </li>
        ))}
      </ol>
      {entry.cep?.available ? (
        <a
          href={entry.cep.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent hover:underline"
        >
          {t("ops.banxico_cep_lookup")}
          <ExternalLink className="size-3.5" aria-hidden />
          <span className="sr-only">{t("ops.opens_banxico_s_site_in_a")}</span>
        </a>
      ) : null}
    </Section>
  );
}

function TrailSection({ caso }: { caso: CasoAclaracion }) {
  return (
    <Section title={t("ops.staff_trail")} icon={<History className="size-3.5" aria-hidden />}>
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
                  : t("ops.opened")}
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
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const submit = useOpsSubmit({
    onStale: (message) => {
      setConfirming(false);
      onStale(message);
    },
  });
  const allowed = nextStates(caso.estado);
  const noteCheck = checkClientText(note);

  const startReview = async () => {
    const ok = await submit.run(async () => {
      await api.opsChangeClarification(token, caso.id, { estado: "EN_REVISION" });
      return true;
    });
    if (ok) onChanged(t("ops.you_are_reviewing_clarification", { numero: caso.numero }), false);
  };

  const close = async () => {
    if (!outcome) return;
    const ok = await submit.run(async () => {
      await api.opsChangeClarification(token, caso.id, { estado: outcome, nota: note.trim() });
      return true;
    });
    if (!ok) return;
    setConfirming(false);
    onChanged(
      t("ops.clarification_is_the_client_can_read", { numero: caso.numero, choice: outcome === "RESUELTA" ? t("ops.resolved_word") : t("ops.declined_word") }),
      true,
    );
  };

  return (
    <Section title={t("ops.answer")} icon={<CheckCircle2 className="size-3.5" aria-hidden />} className="bg-surface-2/40">
      {allowed.includes("EN_REVISION") ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-border bg-surface px-4 py-3">
          <p className="max-w-md text-xs text-ink-2">
            {t("ops.start_the_review_to_put_your")}
          </p>
          <ActionButton
            variant="secondary"
            size="sm"
            onClick={() => void startReview()}
            loading={submit.busy && !confirming}
            data-testid="ops-clarification-start"
          >
            <PlayCircle className="size-3.5" aria-hidden />
            {t("ops.start_review")}
          </ActionButton>
        </div>
      ) : caso.revisada_por_email ? (
        <p className="text-xs text-muted">{tx("ops.in_review_by", { revisada_por_email: caso.revisada_por_email })}</p>
      ) : null}

      <fieldset className="space-y-2">
        <legend className="mb-2 text-xs font-medium text-ink-2">{t("ops.close_it_as")}</legend>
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
        <ClientTextField
          id={`note-${caso.id}`}
          label={t("ops.note_the_client_reads")}
          value={note}
          onChange={setNote}
          templates={NOTE_TEMPLATES[outcome]}
          placeholder={t("ops.what_you_found_and_what_happens")}
          testId="ops-clarification-note"
        />
      ) : null}

      <div className="flex justify-end">
        <ActionButton
          onClick={() => setConfirming(true)}
          disabled={!outcome || !noteCheck.ok}
          variant={outcome === "RECHAZADA" ? "secondary" : "primary"}
          data-testid="ops-clarification-close"
        >
          {outcome === "RECHAZADA" ? t("ops.decline_clarification") : t("ops.resolve_clarification")}
        </ActionButton>
      </div>

      {submit.error && !confirming ? <Alert tone="error">{submit.error}</Alert> : null}

      <ConfirmDialog
        open={confirming}
        title={t("ops.close_clarification_as", { numero: caso.numero, choice: outcome ? CLARIFICATION_STATE_LABELS[outcome].toLowerCase() : "" })}
        confirmLabel={outcome === "RECHAZADA" ? t("ops.decline") : t("ops.resolve")}
        busy={submit.busy}
        error={submit.error}
        onConfirm={() => void close()}
        onCancel={() => {
          setConfirming(false);
          submit.setError(null);
        }}
        testId="ops-clarification-confirm"
      >
        <p>{t("ops.the_client_reads_this_note_in")}</p>
        <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-ink whitespace-pre-wrap">
          {note.trim()}
        </blockquote>
      </ConfirmDialog>
    </Section>
  );
}

function ResolutionSection({ caso }: { caso: CasoAclaracion }) {
  return (
    <Section title={t("ops.answer")} icon={<CheckCircle2 className="size-3.5" aria-hidden />}>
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
        <p className="text-xs text-muted">{t("ops.closed_clarifications_cannot_be_reopened")}</p>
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
 * resolve or decline it with a note the client reads, checked live against
 * tipping-off terms (the database refuses them too, ACLARACION_NOTA).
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
      title={shown ? t("ops.clarification_number", { n: shown.numero }) : t("ops.clarification")}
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
            <Alert tone="error" title={notFound ? t("ops.clarification_not_found") : t("ops.could_not_load_the_clarification")}>
              {notFound ? t("ops.there_is_no_clarification_with_this") : opsMessage(loadError)}{" "}
              {notFound ? null : (
                <Button variant="ghost" size="sm" onClick={() => setReloads((n) => n + 1)}>
                  {t("ops.retry")}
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
