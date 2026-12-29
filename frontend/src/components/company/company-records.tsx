"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { FileText, UserRoundCheck } from "lucide-react";

import { useStepUp } from "@/components/security/step-up-provider";
import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button, Field, Input, Skeleton, type Tone } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  CHANGE_STATE_LABELS,
  DOCUMENT_ACCEPT,
  DOCUMENT_KINDS,
  DOCUMENT_KIND_LABELS,
  EMPTY_CHANGE,
  cancelCheck,
  changeWaitsFor,
  describeFile,
  documentCheck,
  fileProblem,
  formatBytes,
  isOpenChange,
  parseChange,
  powerDocuments,
  requestCheck,
  stepLabel,
} from "@/lib/representative";
import type { CompanyDocument, DocumentKind, RepresentativeChange, RepresentativeChangeState } from "@/types/representative";

/*
 * A company's documents and its legal representative (migration 0039), a tab
 * of /dashboard/treasury. A document is registered by its name, format, size
 * and SHA-256, computed in this browser: the file is never uploaded, and the
 * page says so. A change of representative names the new one with their power
 * of attorney; they accept from their own account and two operators check it.
 * Earlier representatives stay listed. Every change needs a fresh check, and
 * the treasury admin's role when someone acts for the company.
 */

const SELECT =
  "h-10 w-full border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none";

const TONES: Readonly<Record<RepresentativeChangeState, Tone>> = {
  SOLICITADA: "warning",
  REVISADA: "warning",
  EJECUTADA: "verified",
  RECHAZADA: "danger",
  DECLINADA: "neutral",
  CANCELADA: "neutral",
  VENCIDA: "neutral",
};

type Outcome = { tone: "success" | "error"; text: string } | null;

function Documents({
  documents,
  canEdit,
  busy,
  onRegister,
}: {
  documents: CompanyDocument[];
  canEdit: boolean;
  busy: boolean;
  onRegister: (file: File, kind: DocumentKind) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<DocumentKind>("PODER_NOTARIAL");
  const [file, setFile] = useState<File | null>(null);
  const [round, setRound] = useState(0);
  const problem = file ? fileProblem(file) : null;
  return (
    <section aria-labelledby="company-documents-title" className="border border-border bg-surface" data-testid="company-documents">
      <header className="flex items-center gap-2 border-b border-border px-4 py-3 sm:px-5">
        <FileText className="size-4 text-synthetic-yellow" aria-hidden />
        <h3 id="company-documents-title" className="text-sm font-semibold text-ink">
          Company documents
        </h3>
      </header>
      <div className="space-y-4 p-4 sm:p-5">
        <p className="text-sm text-muted">
          Registering a document records its name, size and SHA-256 fingerprint, computed in this browser. The file itself is
          not uploaded: send it to our KYC desk, who check that it is the same one. A registered document is never changed or
          deleted.
        </p>
        {documents.length === 0 ? (
          <p className="text-sm text-muted">No documents registered yet.</p>
        ) : (
          <ul className="divide-y divide-border border border-border">
            {documents.map((d) => (
              <li key={d.id} className="space-y-1 px-4 py-3" data-testid="company-document">
                <p className="text-sm text-ink">
                  {DOCUMENT_KIND_LABELS[d.tipo]} · <span className="break-all">{d.nombre_archivo}</span>
                </p>
                <p className="text-xs text-muted">
                  {formatBytes(d.tamano_bytes)} · registered {formatDateTime(d.registrado_en)} by {d.registrado_por_email}
                </p>
                <code className="block font-mono text-xs break-all text-ink-2">{d.sha256}</code>
              </li>
            ))}
          </ul>
        )}
        {canEdit ? (
          <form
            className="grid gap-4 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!file || problem) return;
              void onRegister(file, kind).then((ok) => {
                if (!ok) return;
                setFile(null);
                setRound((n) => n + 1);
              });
            }}
          >
            <Field label="Type" htmlFor="document-kind">
              <select
                id="document-kind"
                className={SELECT}
                value={kind}
                onChange={(e) => setKind(e.target.value as DocumentKind)}
                disabled={busy}
              >
                {DOCUMENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {DOCUMENT_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="File (PDF, JPEG or PNG, up to 20 MB)" htmlFor="document-file" error={problem}>
              <input
                key={round}
                id="document-file"
                type="file"
                accept={DOCUMENT_ACCEPT}
                className="block w-full text-sm text-ink-2"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                disabled={busy}
              />
            </Field>
            <div className="sm:col-span-2">
              <Button type="submit" size="sm" disabled={!file || problem !== null} loading={busy} data-testid="company-document-register">
                Register document
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </section>
  );
}

function Change({ change, canEdit, busy, onCancel }: { change: RepresentativeChange; canEdit: boolean; busy: boolean; onCancel: () => void }) {
  const waits = changeWaitsFor(change);
  return (
    <li className="space-y-2 px-4 py-3" data-testid="representative-change" data-status={change.estado}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-sm break-words text-ink">
          {change.anterior.email} → {change.nuevo.nombre || change.nuevo.email}
        </p>
        <Badge tone={TONES[change.estado]}>{CHANGE_STATE_LABELS[change.estado]}</Badge>
      </div>
      <p className="text-xs text-muted">
        Power of attorney: deed {change.poder_numero_escritura}, {change.poder_fecha} ({change.documento.nombre_archivo}). Before:
        deed {change.poder_anterior_numero}, {change.poder_anterior_fecha}.
      </p>
      {waits ? <p className="text-sm text-ink-2">{waits}</p> : null}
      {change.motivo ? <p className="text-sm text-ink-2">Reason: {change.motivo}</p> : null}
      <ol className="space-y-0.5 text-xs text-muted">
        {change.pasos.map((p) => (
          <li key={`${p.paso}-${p.ocurrido_en}`}>
            {stepLabel(p.paso)} · {formatDateTime(p.ocurrido_en)}
          </li>
        ))}
      </ol>
      {isOpenChange(change) && canEdit ? (
        <Button type="button" size="sm" variant="secondary" onClick={onCancel} loading={busy} data-testid="representative-cancel">
          Cancel request
        </Button>
      ) : null}
    </li>
  );
}

export function CompanyRecords({
  token,
  verified,
  canEdit,
  onUnauthorized,
}: {
  token: string;
  /** Before it is verified, the representative changes with the company's record. */
  verified: boolean;
  canEdit: boolean;
  onUnauthorized: () => void;
}) {
  const guard = useStepUp();
  const [data, setData] = useState<{ documents: CompanyDocument[]; changes: RepresentativeChange[]; current: string | null } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [form, setForm] = useState(EMPTY_CHANGE);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [documents, changes, roles] = await Promise.all([
          api.companyDocuments(token, signal),
          api.representativeChanges(token, signal),
          api.treasuryRoles(token, signal),
        ]);
        const current = roles.usuarios.find((u) => u.es_representante && u.estado === "ACTIVO")?.persona.email ?? null;
        setData({ documents, changes, current });
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) onUnauthorized();
        else setLoadError(describeError(error));
      }
    },
    [token, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const run = async (action: () => Promise<unknown>, done: string): Promise<boolean> => {
    setBusy(true);
    setOutcome(null);
    try {
      await action();
      setOutcome({ tone: "success", text: done });
      await load();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) onUnauthorized();
      else setOutcome({ tone: "error", text: describeError(error) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return loadError ? (
      <Alert tone="error" title="Could not load the company's documents">
        {loadError}
      </Alert>
    ) : (
      <Skeleton className="h-64" />
    );
  }

  const register = (file: File, kind: DocumentKind) =>
    run(async () => {
      const document = await describeFile(file, kind);
      await guard(() => api.registerCompanyDocument(token, document), documentCheck(document));
    }, `${file.name} is registered.`);

  const powers = powerDocuments(data.documents);
  const waiting = data.changes.some(isOpenChange);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseChange(form, data.current);
    setFormError(parsed.ok ? null : parsed.error);
    if (!parsed.ok) return;
    const { value } = parsed;
    const ok = await run(
      () => guard(() => api.requestRepresentative(token, value), requestCheck(value.email)),
      `Requested. ${value.email} has to accept it from their own account.`,
    );
    if (ok) setForm(EMPTY_CHANGE);
  };

  return (
    <div className="space-y-6" data-testid="company-records">
      {loadError ? <Alert tone="warning">Could not refresh: {loadError}</Alert> : null}
      {outcome ? (
        <div data-testid="company-records-outcome">
          <Alert tone={outcome.tone}>{outcome.text}</Alert>
        </div>
      ) : null}
      <Documents documents={data.documents} canEdit={canEdit} busy={busy} onRegister={register} />

      <section aria-labelledby="representative-title" className="border border-border bg-surface" data-testid="company-representative">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3 sm:px-5">
          <UserRoundCheck className="size-4 text-synthetic-yellow" aria-hidden />
          <h3 id="representative-title" className="text-sm font-semibold text-ink">
            Legal representative
          </h3>
        </header>
        <div className="space-y-4 p-4 sm:p-5">
          <p className="text-sm text-ink">
            Current: <span className="break-all" data-testid="representative-current">{data.current ?? "none in effect"}</span>
          </p>
          {data.changes.length > 0 ? (
            <ul className="divide-y divide-border border border-border">
              {data.changes.map((c) => (
                <Change
                  key={c.id}
                  change={c}
                  canEdit={canEdit}
                  busy={busy}
                  onCancel={() =>
                    void run(() => guard(() => api.cancelRepresentative(token, c.id), cancelCheck(c)), "The request was cancelled.")
                  }
                />
              ))}
            </ul>
          ) : null}
          {!verified ? (
            <p className="text-sm text-muted">Until the company is verified, its representative changes with its record.</p>
          ) : canEdit && !waiting ? (
            powers.length === 0 ? (
              <p className="text-sm text-muted">
                To name a new representative, first register their notarial power of attorney above.
              </p>
            ) : (
              <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => void submit(e)} noValidate data-testid="representative-form">
                <Field label="New representative's email" htmlFor="representative-email" hint="Of their own individual account.">
                  <Input
                    id="representative-email"
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    aria-describedby="representative-email-hint"
                    autoComplete="off"
                    disabled={busy}
                  />
                </Field>
                <Field label="Power of attorney document" htmlFor="representative-document">
                  <select
                    id="representative-document"
                    className={SELECT}
                    value={form.documentId}
                    onChange={(e) => setForm({ ...form, documentId: e.target.value })}
                    disabled={busy}
                  >
                    <option value="">Choose a registered document</option>
                    {powers.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.nombre_archivo}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Deed number" htmlFor="representative-deed">
                  <Input
                    id="representative-deed"
                    value={form.deed}
                    onChange={(e) => setForm({ ...form, deed: e.target.value })}
                    autoComplete="off"
                    disabled={busy}
                  />
                </Field>
                <Field label="Deed date" htmlFor="representative-date">
                  <Input
                    id="representative-date"
                    type="date"
                    value={form.date}
                    onChange={(e) => setForm({ ...form, date: e.target.value })}
                    disabled={busy}
                  />
                </Field>
                <div className="space-y-3 sm:col-span-2">
                  <p className="text-xs text-muted">
                    The current representative keeps acting for the company until the change is approved, and stays on record
                    after it.
                  </p>
                  {formError ? <Alert tone="error">{formError}</Alert> : null}
                  <Button type="submit" size="sm" loading={busy} data-testid="representative-request">
                    Request the change
                  </Button>
                </div>
              </form>
            )
          ) : null}
        </div>
      </section>
    </div>
  );
}
