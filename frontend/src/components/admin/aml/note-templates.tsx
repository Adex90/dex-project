"use client";

import { useEffect, useState, type FormEvent } from "react";

import { MxTime, Section } from "@/components/admin/aml/parts";
import { ClientTextField } from "@/components/admin/ops/parts";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Button, Field, Input, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { checkClientText } from "@/lib/operations";
import { StepUpCancelled } from "@/lib/step-up";
import type { PlantillaNota } from "@/types/operations";

/** As the database takes it: 3 to 40 capital letters and underscores. */
const CODE = /^[A-Z_]{3,40}$/;

/**
 * The texts operators may send a client without a second operator (risk 44,
 * migration 0040). A compliance officer approves and withdraws them after a
 * fresh check; a text never changes: withdraw it and approve another.
 */
export function NoteTemplates({ token, readOnly }: { token: string; readOnly: boolean }) {
  const guard = useStepUp();
  const [rows, setRows] = useState<PlantillaNota[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [code, setCode] = useState("");
  const [text, setText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, run } = useOpsSubmit();

  useEffect(() => {
    const controller = new AbortController();
    api.amlNoteTemplates(token, controller.signal).then(setRows, (e) => {
      if (!controller.signal.aborted) setLoadError(e);
    });
    return () => controller.abort();
  }, [token]);

  const save = async (write: () => Promise<PlantillaNota[]>, action: string, detail: string, done: string) => {
    setNotice(null);
    const list = await run(async () => {
      try {
        return await guard(write, { action, detail, cancelled: "Not confirmed: nothing changed." });
      } catch (e) {
        if (e instanceof StepUpCancelled) return null;
        throw e;
      }
    });
    if (!list) return false;
    setRows(list);
    setNotice(done);
    return true;
  };

  const approve = async (event: FormEvent) => {
    event.preventDefault();
    const body = { codigo: code, texto: text.trim() };
    const ok = await save(() => api.amlApproveNoteTemplate(token, body), "Approve a text for clients", code, `${code} is approved.`);
    if (!ok) return;
    setCode("");
    setText("");
  };

  return (
    <div data-testid="aml-note-templates">
      <Section title="Approved texts">
        <p className="max-w-2xl text-xs text-muted">
          Operators can send these to a client as they are. Anything else they write waits for a second operator.
        </p>
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        {loadError ? <Alert tone="error">{opsMessage(loadError)}</Alert> : null}
        {rows === null ? (
          loadError ? null : <Skeleton className="h-20 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted">None yet: every note needs two operators.</p>
        ) : (
          <ul className="divide-y divide-border border border-border">
            {rows.map((t) => (
              <li key={t.codigo} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3" data-testid="aml-note-template">
                <div className="min-w-0 flex-1 text-sm">
                  <p className="font-mono text-xs text-muted">
                    {t.codigo} · <MxTime at={t.aprobada_en} />
                  </p>
                  <p className="whitespace-pre-wrap text-ink">{t.texto}</p>
                </div>
                {readOnly ? null : (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void save(
                        () => api.amlWithdrawNoteTemplate(token, t.codigo),
                        "Withdraw a text for clients",
                        t.codigo,
                        `${t.codigo} can no longer be used.`,
                      )
                    }
                  >
                    Withdraw
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
      {readOnly ? null : (
        <Section title="Approve a new text">
          <form onSubmit={(e) => void approve(e)} className="space-y-4" noValidate>
            <Field label="Code" htmlFor="template-code" hint="3 to 40 capital letters and underscores. It is never reused.">
              <Input
                id="template-code"
                value={code}
                maxLength={40}
                autoComplete="off"
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[\s-]/g, "_"))}
                placeholder="DEPOSIT_FOUND"
                aria-describedby="template-code-hint"
              />
            </Field>
            <ClientTextField id="template-text" label="What the client reads" value={text} onChange={setText} testId="aml-template-text" />
            {error ? <Alert tone="error">{error}</Alert> : null}
            <Button type="submit" size="sm" loading={busy} disabled={!CODE.test(code) || !checkClientText(text).ok} data-testid="aml-template-approve">
              Approve the text
            </Button>
          </form>
        </Section>
      )}
    </div>
  );
}
