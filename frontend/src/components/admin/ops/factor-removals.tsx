"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

import { Facts, MxTime, Section, Textarea } from "@/components/admin/aml/parts";
import { ConfirmDialog } from "@/components/admin/ops/parts";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Badge, Button, Field, Input, Skeleton, type Tone } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import {
  CLIENT_TEXT_MAX,
  CLIENT_TEXT_MIN,
  REMOVAL_SCOPE_LABELS,
  REMOVAL_STATE_LABELS,
  isOpenRemoval,
  textLength,
} from "@/lib/operations";
import { StepUpCancelled } from "@/lib/step-up";
import type { AlcanceRetiro, EstadoRetiro, RetiroFactor } from "@/types/operations";

const TONES: Readonly<Record<EstadoRetiro, Tone>> = {
  SOLICITADO: "warning",
  EN_ESPERA: "info",
  RECHAZADO: "neutral",
  CANCELADO: "neutral",
  EJECUTADO: "verified",
};

type Decision = { kind: "approve" | "reject" | "cancel"; removal: RetiroFactor };

const COPY: Readonly<Record<Decision["kind"], { title: string; label: string; body: string }>> = {
  approve: {
    title: "Approve this removal?",
    label: "Approve",
    body: "It happens 24 hours from now. Until then the client can cancel it, and they are told by email and in the app.",
  },
  reject: { title: "Do not approve this removal?", label: "Do not approve", body: "Nothing changes in the client's account. They are told." },
  cancel: { title: "Cancel this removal?", label: "Cancel the removal", body: "Nothing changes in the client's account. They are told." },
};

/**
 * A client who lost every passkey, authenticator app and recovery code
 * (risk 48, migration 0040): one operator checks who they are and asks, a
 * different one decides, and it happens 24 hours later. Only for clients:
 * staff go through the database administrator.
 */
export function FactorRemovals({ token }: { token: string }) {
  const guard = useStepUp();
  const [rows, setRows] = useState<RetiroFactor[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [scope, setScope] = useState<AlcanceRetiro>("TODOS");
  const [evidence, setEvidence] = useState("");
  const [decision, setDecision] = useState<Decision | null>(null);

  const load = useCallback(
    (signal?: AbortSignal) =>
      api.opsFactorRemovals(token, signal).then(
        (list) => {
          setRows(list);
          setLoadError(null);
        },
        (e) => {
          if (!signal?.aborted) setLoadError(e);
        },
      ),
    [token],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const { busy, error, setError, run } = useOpsSubmit({ onStale: () => void load() });

  /** Runs a write that needs a fresh check; null when it was refused or not confirmed. */
  const checked = <T,>(write: () => Promise<T>, action: string, detail: string) =>
    run(async () => {
      try {
        return await guard(write, { action, detail, cancelled: "Not confirmed: nothing changed." });
      } catch (e) {
        if (e instanceof StepUpCancelled) return null;
        throw e;
      }
    });

  const length = textLength(evidence);
  const ready = email.includes("@") && length >= CLIENT_TEXT_MIN && length <= CLIENT_TEXT_MAX;

  const request = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    const body = { email: email.trim(), alcance: scope, evidencia: evidence.trim() };
    const done = await checked(() => api.opsRequestFactorRemoval(token, body), "Ask to remove lost sign-in factors", body.email);
    if (!done) return;
    setNotice(`Requested for ${done.cliente_email}. Another operator has to decide it.`);
    setEmail("");
    setEvidence("");
    void load();
  };

  const decide = async () => {
    if (!decision) return;
    const { kind, removal } = decision;
    const done =
      kind === "cancel"
        ? await run(() => api.opsCancelFactorRemoval(token, removal.id))
        : await checked(
            () => api.opsDecideFactorRemoval(token, removal.id, kind === "approve", removal.huella),
            COPY[kind].label,
            removal.cliente_email,
          );
    if (!done) return;
    setNotice(`${done.cliente_email}: ${REMOVAL_STATE_LABELS[done.estado].toLowerCase()}.`);
    setDecision(null);
    void load();
  };

  return (
    <div data-testid="ops-factors">
      <Section title="Ask to remove lost sign-in factors">
        <p className="max-w-2xl text-xs text-muted">
          For a client who can no longer use their passkeys, authenticator app and recovery codes. Check who they are first.
          Another operator decides, and it happens 24 hours later.
        </p>
        {notice ? (
          <Alert tone="success">
            <span data-testid="ops-factors-notice">{notice}</span>
          </Alert>
        ) : null}
        <form onSubmit={(e) => void request(e)} className="grid gap-4 sm:grid-cols-2" noValidate>
          <Field label="Client's email" htmlFor="removal-email">
            <Input id="removal-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label="What they lost" htmlFor="removal-scope">
            <select
              id="removal-scope"
              value={scope}
              onChange={(e) => setScope(e.target.value as AlcanceRetiro)}
              className="h-11 w-full border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              {(Object.keys(REMOVAL_SCOPE_LABELS) as AlcanceRetiro[]).map((s) => (
                <option key={s} value={s}>
                  {REMOVAL_SCOPE_LABELS[s]}
                </option>
              ))}
            </select>
          </Field>
          <div className="space-y-1.5 sm:col-span-2">
            <label htmlFor="removal-evidence" className="block text-xs font-medium text-ink-2">
              How you checked who they are ({length} / {CLIENT_TEXT_MAX})
            </label>
            <Textarea
              id="removal-evidence"
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="For example: video call with their INE, compared with the photo on file."
            />
            <p className="text-xs text-muted">Kept for the record. The client does not read it.</p>
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" size="sm" disabled={!ready} loading={busy && !decision} data-testid="ops-factors-request">
              Request the removal
            </Button>
          </div>
        </form>
        {error && !decision ? <Alert tone="error">{error}</Alert> : null}
      </Section>
      <Section title="Requests">
        {loadError ? <Alert tone="error">{opsMessage(loadError)}</Alert> : null}
        {rows === null ? (
          loadError ? null : <Skeleton className="h-24 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted">No requests yet.</p>
        ) : (
          <ul className="space-y-3">
            {rows.map((r) => (
              <li key={r.id} className="space-y-3 border border-border p-4" data-testid="ops-factor-removal" data-estado={r.estado}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-ink">{r.cliente_email}</p>
                  <Badge tone={TONES[r.estado]}>{REMOVAL_STATE_LABELS[r.estado]}</Badge>
                </div>
                <Facts
                  rows={[
                    ["Remove", REMOVAL_SCOPE_LABELS[r.alcance]],
                    ["Identity check", r.evidencia],
                    ["Requested by", <span key="s">{r.solicitado_por} · <MxTime at={r.solicitado_en} /></span>],
                    ...(r.decidido_en
                      ? [["Decided by", <span key="d">{r.decidido_por} · <MxTime at={r.decidido_en} /></span>] as [string, ReactNode]]
                      : []),
                    ...(r.estado === "EN_ESPERA" && r.efectivo_desde
                      ? [["Happens", <MxTime key="e" at={r.efectivo_desde} />] as [string, ReactNode]]
                      : []),
                    ...(r.cancelado_en
                      ? [["Cancelled by", <span key="c">{r.cancelado_por ?? "The system: an operator involved no longer has the role"} · <MxTime at={r.cancelado_en} /></span>] as [string, ReactNode]]
                      : []),
                  ]}
                />
                {isOpenRemoval(r.estado) ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {r.puede_decidir
                      ? (["approve", "reject"] as const).map((kind) => (
                          <Button
                            key={kind}
                            size="sm"
                            variant={kind === "approve" ? "primary" : "secondary"}
                            onClick={() => {
                              setError(null);
                              setDecision({ kind, removal: r });
                            }}
                            data-testid={`ops-factor-${kind}`}
                          >
                            {COPY[kind].label}
                          </Button>
                        ))
                      : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setError(null);
                        setDecision({ kind: "cancel", removal: r });
                      }}
                    >
                      Cancel the removal
                    </Button>
                    {r.estado === "SOLICITADO" && !r.puede_decidir ? (
                      <p className="text-xs text-muted">You asked for it: another operator decides.</p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Section>
      {decision ? (
        <ConfirmDialog
          open
          title={COPY[decision.kind].title}
          confirmLabel={COPY[decision.kind].label}
          danger={decision.kind !== "approve"}
          busy={busy}
          error={error}
          onConfirm={() => void decide()}
          onCancel={() => setDecision(null)}
          testId="ops-factor-decision"
        >
          <p>{COPY[decision.kind].body}</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
