"use client";

import { useCallback, useEffect, useState } from "react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Choice, Facts, MxTime, Section } from "@/components/admin/aml/parts";
import { EMPTY_NOTE, NoteField, noteBody, useNoteTemplates, type NoteDraft } from "@/components/admin/ops/note-field";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Badge, Button, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { Uuid } from "@/lib/api/types";
import { institutionName } from "@/lib/banks";
import { formatMoney } from "@/lib/decimal";
import { CLAIM_STATE_LABELS, waitsForApproval } from "@/lib/operations";
import { formatOperationDate } from "@/lib/transfers";
import type { CambioReclamoInput, CasoReclamo, ReclamoDeposito } from "@/types/operations";

type Outcome = "LOCALIZADO" | "NO_LOCALIZADO";

/** The claims for deposits that never arrived (migration 0040), oldest first; one opens in a drawer. */
export function ClaimsDesk({
  rows,
  token,
  selectedId,
  onSelect,
  onChanged,
}: {
  rows: readonly ReclamoDeposito[] | null;
  token: string;
  selectedId: Uuid | null;
  onSelect: (id: Uuid | null) => void;
  onChanged: () => void;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <Section title="Deposits that never arrived">
      <div className="space-y-3" data-testid="ops-claims">
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        {rows === null ? (
          <Skeleton className="h-24 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted">No open claims.</p>
        ) : (
          <ul className="divide-y divide-border border border-border">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3" data-testid="ops-claim">
                <div className="min-w-0 text-sm">
                  <p className="font-medium text-ink">
                    #{r.numero} · {formatMoney(r.monto)} MXN · {r.cliente_nombre}
                  </p>
                  <p className="text-xs text-muted">
                    <span className="font-mono">{r.clave_rastreo}</span> · opened <MxTime at={r.creado_en} />
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge tone={r.estado === "ABIERTO" ? "accent" : "info"}>{CLAIM_STATE_LABELS[r.estado]}</Badge>
                  <Button variant="secondary" size="sm" onClick={() => onSelect(r.id)}>
                    Open
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selectedId ? (
        <ClaimDrawer
          key={selectedId}
          id={selectedId}
          token={token}
          onClose={() => onSelect(null)}
          onChanged={(message) => {
            setNotice(message);
            onChanged();
            onSelect(null);
          }}
          onStale={onChanged}
        />
      ) : null}
    </Section>
  );
}

function ClaimDrawer({
  id,
  token,
  onClose,
  onChanged,
  onStale,
}: {
  id: Uuid;
  token: string;
  onClose: () => void;
  onChanged: (message: string) => void;
  onStale: () => void;
}) {
  const [caso, setCaso] = useState<CasoReclamo | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reloads, setReloads] = useState(0);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [deposit, setDeposit] = useState<Uuid | null>(null);
  const [note, setNote] = useState<NoteDraft>(EMPTY_NOTE);
  const templates = useNoteTemplates(token);
  const stale = useCallback(() => {
    setReloads((n) => n + 1);
    onStale();
  }, [onStale]);
  const { busy, error, run } = useOpsSubmit({ onStale: stale });

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    api.opsDepositClaim(token, id, controller.signal).then(setCaso, (e) => {
      if (!controller.signal.aborted) setLoadError(e);
    });
    return () => controller.abort();
  }, [token, id, reloads]);

  const change = async (body: CambioReclamoInput, done: string) => {
    const answer = await run(() => api.opsChangeDepositClaim(token, id, body));
    if (answer === null) return;
    onChanged(waitsForApproval(answer) ? "Your note waits for another operator. The claim stays as it is until then." : done);
  };

  const body = noteBody(note);
  const open = caso !== null && (caso.estado === "ABIERTO" || caso.estado === "EN_REVISION");
  const ready = outcome !== null && body !== null && (outcome === "NO_LOCALIZADO" || deposit !== null);

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={caso ? `Deposit claim #${caso.numero}` : "Deposit claim"}
      description={caso ? `${caso.cliente_nombre} · ${CLAIM_STATE_LABELS[caso.estado]}` : undefined}
    >
      <div data-testid="ops-claim-case">
        {loadError ? (
          <div className="p-5">
            <Alert tone="error" title="Could not load the claim">
              {opsMessage(loadError)}
            </Alert>
          </div>
        ) : caso === null ? (
          <div className="p-5">
            <Skeleton className="h-48 w-full" />
          </div>
        ) : (
          <>
            <Section title="What the client expects">
              <Facts
                rows={[
                  ["Amount", `${formatMoney(caso.monto)} MXN`],
                  ["Tracking key", <span key="t" className="font-mono">{caso.clave_rastreo}</span>],
                  ["Sent on", formatOperationDate(caso.enviado_el)],
                  ["Sending bank", `${caso.banco_emisor} · ${institutionName(caso.banco_emisor) ?? "Other institution"}`],
                  ["Client", caso.cliente_email],
                ]}
              />
              {caso.en_cola_de_revision ? (
                <Alert tone="warning">
                  A SPEI notice with this tracking key is in the review queue. Resolve it there first. The client is not told.
                </Alert>
              ) : null}
            </Section>
            <Section title="Steps">
              <ol className="space-y-1 text-xs text-ink-2">
                {caso.pasos.map((p, i) => (
                  <li key={i}>
                    {CLAIM_STATE_LABELS[p.estado_nuevo]} · {p.operador_email ?? "Client"} · <MxTime at={p.ocurrido_en} />
                    {p.nota ? <span className="block">“{p.nota}”</span> : null}
                  </li>
                ))}
              </ol>
            </Section>
            {open ? (
              <Section title="Answer" className="bg-surface-2/40">
                {caso.estado === "ABIERTO" ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={busy}
                    onClick={() => void change({ estado: "EN_REVISION" }, `Claim #${caso.numero} is in review.`)}
                    data-testid="ops-claim-start"
                  >
                    Start review
                  </Button>
                ) : null}
                <fieldset className="grid gap-2 sm:grid-cols-2">
                  <legend className="mb-2 text-xs font-medium text-ink-2">Close it as</legend>
                  {(["LOCALIZADO", "NO_LOCALIZADO"] as const).map((o) => (
                    <Choice
                      key={o}
                      name={`claim-${caso.id}`}
                      value={o}
                      checked={outcome === o}
                      onChange={(v) => setOutcome(v as Outcome)}
                      label={CLAIM_STATE_LABELS[o]}
                      hint={o === "LOCALIZADO" ? "It is in the client's account, or went back to the sender." : "No deposit matches what the client gave us."}
                    />
                  ))}
                </fieldset>
                {outcome === "LOCALIZADO" ? (
                  caso.coincidencias.length === 0 ? (
                    <Alert tone="info">None of the client&apos;s deposits has this tracking key and amount.</Alert>
                  ) : (
                    <fieldset className="space-y-2">
                      <legend className="mb-2 text-xs font-medium text-ink-2">The deposit</legend>
                      {caso.coincidencias.map((c) => (
                        <Choice
                          key={c.id}
                          name={`deposit-${caso.id}`}
                          value={c.id}
                          checked={deposit === c.id}
                          onChange={setDeposit}
                          label={`${formatMoney(c.monto)} MXN · ${c.estado === "ABONADO" ? "credited" : "returned"}`}
                          hint={`Received ${new Date(c.recibido_en).toLocaleString("en-US", { timeZone: "America/Mexico_City" })}`}
                        />
                      ))}
                    </fieldset>
                  )
                ) : null}
                {outcome ? (
                  <NoteField id={`claim-note-${caso.id}`} templates={templates} note={note} onChange={setNote} testId="ops-claim-note" />
                ) : null}
                {error ? <Alert tone="error">{error}</Alert> : null}
                <div className="flex justify-end">
                  <Button
                    disabled={!ready}
                    loading={busy}
                    onClick={() => {
                      if (!outcome || !body) return;
                      const found = outcome === "LOCALIZADO" && deposit ? { spei_inbound_id: deposit } : {};
                      void change({ estado: outcome, ...found, ...body }, `Claim #${caso.numero} is closed. The client can read your note.`);
                    }}
                    data-testid="ops-claim-close"
                  >
                    {note.plantilla ? "Close the claim" : "Send for approval"}
                  </Button>
                </div>
              </Section>
            ) : (
              <Section title="Answer">
                <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-sm whitespace-pre-wrap text-ink">
                  {caso.nota_resolucion}
                </blockquote>
              </Section>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
