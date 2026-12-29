"use client";

import { useState } from "react";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { ConfirmDialog } from "@/components/admin/ops/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Button } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { CLAIM_STATE_LABELS, CLARIFICATION_STATE_LABELS } from "@/lib/operations";
import type { NotaPorAprobar } from "@/types/operations";

function caseLabel(n: NotaPorAprobar): string {
  return n.aclaracion_id ? `Clarification #${n.numero}` : `Deposit claim #${n.numero}`;
}

function outcomeLabel(n: NotaPorAprobar): string {
  return { ...CLARIFICATION_STATE_LABELS, ...CLAIM_STATE_LABELS }[n.estado_final];
}

/**
 * Notes in an operator's own words, waiting for a different operator
 * (migration 0040). Approving one moves its case and the client reads it;
 * whoever wrote it can only withdraw it.
 */
export function NotesDesk({
  rows,
  token,
  onChanged,
}: {
  rows: readonly NotaPorAprobar[];
  token: string;
  onChanged: () => void;
}) {
  const [decision, setDecision] = useState<{ approve: boolean; note: NotaPorAprobar } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, setError, run } = useOpsSubmit({ onStale: onChanged });

  const decide = async () => {
    if (!decision) return;
    const { approve, note } = decision;
    const ok = await run(async () => {
      if (approve) await api.opsApproveNote(token, note.id, note.huella);
      else await api.opsRejectNote(token, note.id);
      return true;
    });
    if (!ok) return;
    setNotice(
      approve
        ? `${caseLabel(note)}: approved. The client can read the note.`
        : `${caseLabel(note)}: the note was not sent. The case is as it was.`,
    );
    setDecision(null);
    onChanged();
  };

  if (rows.length === 0 && !notice) return null;
  return (
    <Section title="Notes to approve">
      <div className="space-y-3" data-testid="ops-notes">
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        <ul className="space-y-3">
          {rows.map((n) => (
            <li key={n.id} className="space-y-3 border border-border p-4" data-testid="ops-note" data-id={n.id}>
              <p className="text-sm font-semibold text-ink">
                {caseLabel(n)} <span className="font-normal text-muted">to {outcomeLabel(n).toLowerCase()}</span>
              </p>
              <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-sm whitespace-pre-wrap text-ink">
                {n.nota}
              </blockquote>
              <Facts
                rows={[
                  [
                    "Written by",
                    <span key="p">
                      {n.propuesta_por} · <MxTime at={n.propuesta_en} />
                    </span>,
                  ],
                ]}
              />
              <div className="flex flex-wrap items-center gap-2">
                {n.puede_aprobar ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      setError(null);
                      setDecision({ approve: true, note: n });
                    }}
                    data-testid="ops-note-approve"
                  >
                    Approve
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setError(null);
                    setDecision({ approve: false, note: n });
                  }}
                  data-testid="ops-note-reject"
                >
                  {n.puede_aprobar ? "Do not send" : "Withdraw"}
                </Button>
                {n.puede_aprobar ? null : (
                  <p className="text-xs text-muted">You wrote it: another operator approves it.</p>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
      {decision ? (
        <ConfirmDialog
          open
          title={decision.approve ? "Send this note to the client?" : "Leave this note out?"}
          confirmLabel={decision.approve ? "Approve and send" : "Leave it out"}
          danger={!decision.approve}
          busy={busy}
          error={error}
          onConfirm={() => void decide()}
          onCancel={() => setDecision(null)}
          testId="ops-note-decision"
        >
          <p>
            {decision.approve
              ? `The client reads it word for word, and ${caseLabel(decision.note).toLowerCase()} becomes “${outcomeLabel(decision.note).toLowerCase()}”.`
              : "The client never sees it, and the case stays as it is."}
          </p>
          <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 whitespace-pre-wrap text-ink">
            {decision.note.nota}
          </blockquote>
        </ConfirmDialog>
      ) : null}
    </Section>
  );
}
