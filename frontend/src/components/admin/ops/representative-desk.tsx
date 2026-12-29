"use client";

import { useState, type ReactNode } from "react";

import { Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { CheckItem, ClientTextField, ConfirmDialog } from "@/components/admin/ops/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Badge, Button } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { checkClientText, clientTextError } from "@/lib/operations";
import { CHANGE_STATE_LABELS, deskBlock, fileSha256, formatBytes, stepLabel } from "@/lib/representative";
import { StepUpCancelled } from "@/lib/step-up";
import type { CompanyDocument, RepresentativeChange } from "@/types/representative";

/** The steps of a change, with who took each one. */
export function ChangeSteps({ change }: { change: RepresentativeChange }) {
  return (
    <ol className="space-y-1 text-xs text-ink-2">
      {change.pasos.map((p) => (
        <li key={`${p.paso}-${p.ocurrido_en}`}>
          {stepLabel(p.paso)}
          {p.persona ? ` · ${p.persona}` : ""} · <MxTime at={p.ocurrido_en} />
        </li>
      ))}
    </ol>
  );
}

/** Compares a file on the operator's computer with the digest the company registered. Nothing is uploaded. */
export function DocumentCheck({ document }: { document: CompanyDocument }) {
  const [matches, setMatches] = useState<boolean | null>(null);
  return (
    <div className="space-y-1 text-xs">
      <p className="text-ink">
        {document.nombre_archivo} <span className="text-muted">({formatBytes(document.tamano_bytes)})</span>
      </p>
      <code className="block font-mono break-all text-ink-2">{document.sha256}</code>
      <label className="block text-muted">
        Compare with the file you received:{" "}
        <input
          type="file"
          className="max-w-full"
          onChange={(e) => {
            const file = e.target.files?.[0];
            setMatches(null);
            if (file) void fileSha256(file).then((hash) => setMatches(hash === document.sha256), () => setMatches(false));
          }}
        />
      </label>
      <p aria-live="polite">
        {matches === null ? null : matches ? (
          <span className="text-verified">It is the same file.</span>
        ) : (
          <span className="text-danger">It is not the file the company registered.</span>
        )}
      </p>
    </div>
  );
}

type Decision = { kind: "revisar" | "aprobar" | "rechazar"; change: RepresentativeChange };

const COPY: Readonly<Record<Decision["kind"], { title: string; label: string; body: ReactNode; done: string }>> = {
  revisar: {
    title: "Send it on for approval?",
    label: "Mark as reviewed",
    body: "You checked the person's identity and the power of attorney. Another operator then approves it.",
    done: "Reviewed. Another operator has to approve it.",
  },
  aprobar: {
    title: "Put this change in effect?",
    label: "Approve the change",
    body: "The new representative takes over at once, and the previous one can no longer act for the company. Both stay on record.",
    done: "Approved: the new legal representative is in effect.",
  },
  rechazar: {
    title: "Reject this change?",
    label: "Reject",
    body: null,
    done: "Rejected. The company reads the reason.",
  },
};

/**
 * The changes of legal representative that wait for the KYC desk (migration
 * 0039): one operator reviews, a different one approves.
 */
export function RepresentativeDesk({
  rows,
  token,
  onChanged,
}: {
  rows: RepresentativeChange[];
  token: string;
  onChanged: () => void;
}) {
  const guard = useStepUp();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, setError, run } = useOpsSubmit({ onStale: onChanged });

  const open = (kind: Decision["kind"], change: RepresentativeChange) => {
    setError(null);
    setNotice(null);
    setReason("");
    setDecision({ kind, change });
  };

  const decide = async () => {
    if (!decision) return;
    const { kind, change } = decision;
    if (kind === "rechazar") {
      const problem = clientTextError(checkClientText(reason));
      if (problem) {
        setError(problem);
        return;
      }
    }
    const done = await run(async () => {
      if (kind === "rechazar") return api.opsRepresentativeReject(token, change.id, reason.trim());
      try {
        return await guard(() => api.opsRepresentativeDecide(token, change.id, kind, change.huella), {
          action: `${COPY[kind].label}: ${change.razon_social}`,
          detail: change.nuevo.email,
          cancelled: "Not confirmed: nothing changed.",
        });
      } catch (e) {
        if (e instanceof StepUpCancelled) return null;
        throw e;
      }
    });
    if (!done) return;
    setNotice(COPY[kind].done);
    setDecision(null);
    onChanged();
  };

  if (rows.length === 0 && !notice) return null;
  return (
    <Section title="Changes of legal representative">
      <div className="space-y-3" data-testid="ops-representatives">
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        <ul className="space-y-3">
          {rows.map((c) => {
            const block = deskBlock(c);
            return (
              <li key={c.id} className="space-y-3 border border-border p-4" data-testid="ops-representative" data-id={c.id}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-ink">
                    {c.razon_social} <span className="font-mono text-xs text-muted">{c.rfc}</span>
                  </p>
                  <Badge tone="warning">{CHANGE_STATE_LABELS[c.estado]}</Badge>
                </div>
                <Facts
                  rows={[
                    ["New representative", `${c.nuevo.nombre} (${c.nuevo.email})`],
                    ["New power of attorney", `Deed ${c.poder_numero_escritura}, ${c.poder_fecha}`],
                    ["Current representative", `${c.anterior.nombre} (${c.anterior.email})`],
                    ["Current power of attorney", `Deed ${c.poder_anterior_numero}, ${c.poder_anterior_fecha}`],
                    ["Registered document", <DocumentCheck key="d" document={c.documento} />],
                    ["Steps", <ChangeSteps key="s" change={c} />],
                  ]}
                />
                <CheckItem ok={c.nuevo_verificado} label="Their own identity is verified" />
                <div className="flex flex-wrap items-center gap-2">
                  {c.puede_revisar ? (
                    <Button size="sm" onClick={() => open("revisar", c)} data-testid="ops-representative-review">
                      Mark as reviewed
                    </Button>
                  ) : null}
                  {c.puede_aprobar ? (
                    <Button size="sm" onClick={() => open("aprobar", c)} data-testid="ops-representative-approve">
                      Approve the change
                    </Button>
                  ) : null}
                  <Button variant="secondary" size="sm" onClick={() => open("rechazar", c)}>
                    Reject
                  </Button>
                  {block ? <p className="text-xs text-muted">{block}</p> : null}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      {decision ? (
        <ConfirmDialog
          open
          title={COPY[decision.kind].title}
          confirmLabel={COPY[decision.kind].label}
          danger={decision.kind === "rechazar"}
          busy={busy}
          error={error}
          onConfirm={() => void decide()}
          onCancel={() => setDecision(null)}
          testId="ops-representative-decision"
        >
          {decision.kind === "rechazar" ? (
            <ClientTextField
              id="ops-representative-reason"
              label="Why it is not approved (the company reads this)"
              value={reason}
              onChange={setReason}
              testId="ops-representative-reason"
            />
          ) : (
            <p className="text-sm text-ink-2">{COPY[decision.kind].body}</p>
          )}
        </ConfirmDialog>
      ) : null}
    </Section>
  );
}
