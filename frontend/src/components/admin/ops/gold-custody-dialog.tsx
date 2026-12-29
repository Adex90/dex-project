"use client";

import { useRef, useState, type FormEvent } from "react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Checkbox, Facts, Textarea } from "@/components/admin/aml/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Button, Field, Input, fieldDescribedBy } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { writeToClipboard } from "@/lib/clipboard";
import { formatGrams } from "@/lib/gold";
import { BAR_COLUMNS, parseAttestation, parseBatch, type Parsed } from "@/lib/gold-custody";
import type { CustodyBar, CustodyChange, CustodyRequest, CustodyReview, CustodyTrustDetail } from "@/types/gold-custody";

export type CustodyCheck = { kind: "batch" } | { kind: "attestation" } | { kind: "withdrawal"; bars: CustodyBar[] };

const TITLES = {
  batch: "Check new bars",
  attestation: "Check an attestation",
  withdrawal: "Check taking bars out",
} as const;

const CONFIRM = {
  batch: "I compared every serial number and weight with the fiduciary's signed inventory. A registered bar cannot be edited.",
  attestation: "I compared these figures with the signed document. A registered attestation cannot be edited.",
  withdrawal: "I confirmed with the fiduciary that these bars leave the vault. A bar taken out never comes back.",
} as const;

const EMPTY = { text: "", count: "", weightMg: "", hash: "", date: "", documentHash: "", reference: "" };
type Form = typeof EMPTY;

/**
 * Checks a change to a trust's bars or attestations with the API, which
 * writes nothing, and then requests it once the operator confirms what cannot
 * be undone: another operator has to approve it (migration 0039). The
 * statement for the schema owner stays at hand for when the console cannot be
 * used.
 */
export function CustodyCheckDialog({
  trust,
  check,
  token,
  onClose,
  onRequested,
}: {
  trust: CustodyTrustDetail;
  check: CustodyCheck;
  token: string;
  onClose: () => void;
  onRequested: (request: CustodyRequest) => void;
}) {
  const { kind } = check;
  const [form, setForm] = useState<Form>(EMPTY);
  const [review, setReview] = useState<CustodyReview | null>(null);
  const [change, setChange] = useState<CustodyChange | null>(null);
  // One key per checked change: a repeated click or a lost answer never requests it twice.
  const key = useRef("");
  const [confirmed, setConfirmed] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const { busy, error, setError, run } = useOpsSubmit();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const send = async <T,>(
      parsed: Parsed<T>,
      action: (value: T) => Promise<CustodyReview>,
      asChange: (datos: T) => CustodyChange,
    ) => {
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      const result = await run(() => action(parsed.value));
      if (!result) return;
      key.current = crypto.randomUUID();
      setChange(asChange(parsed.value));
      setReview(result);
    };
    if (check.kind === "batch") {
      await send(parseBatch(form), (b) => api.opsGoldCheckBars(token, trust.id, b), (datos) => ({ tipo: "ALTA_LINGOTES", datos }));
    } else if (check.kind === "attestation") {
      await send(parseAttestation(form), (b) => api.opsGoldCheckAttestation(token, trust.id, b), (datos) => ({ tipo: "CONSTANCIA", datos }));
    } else {
      const bars = { ok: true as const, value: { lingotes: check.bars.map((b) => b.id) } };
      await send(bars, (b) => api.opsGoldCheckWithdrawal(token, trust.id, b), (datos) => ({ tipo: "RETIRO_LINGOTES", datos }));
    }
  };

  const request = async () => {
    if (!review || !change) return;
    const done = await run(() =>
      api.opsGoldRequest(token, trust.id, {
        cambio: change,
        hash_inventario: review.hash_inventario,
        clave_idempotencia: key.current,
      }),
    );
    if (done) onRequested(done);
  };

  const input = (name: keyof Form, label: string, hint?: string, type = "text") => (
    <Field label={label} htmlFor={`gold-${name}`} hint={hint}>
      <Input
        id={`gold-${name}`}
        type={type}
        value={form[name]}
        onChange={(e) => setForm({ ...form, [name]: e.target.value })}
        aria-describedby={fieldDescribedBy(`gold-${name}`, null, hint)}
        autoComplete="off"
        disabled={busy}
      />
    </Field>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={TITLES[kind]}
      description={`${trust.institucion_fiduciaria}, ${trust.folio_fideicomiso}${trust.es_demostracion ? " (demo: its bars do not exist)" : ""}`}
      className="max-w-2xl"
      footer={
        review ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                setError(null);
                setReview(null);
                setConfirmed(false);
                setCopied(null);
              }}
            >
              Back
            </Button>
            <Button
              size="sm"
              disabled={!confirmed}
              loading={busy}
              onClick={() => void request()}
              data-testid="ops-gold-request-submit"
            >
              Request approval
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button size="sm" type="submit" form="gold-check" loading={busy} data-testid="ops-gold-submit">
              Run the check
            </Button>
          </>
        )
      }
    >
      {review ? (
        <div className="space-y-4 px-5 py-4" data-testid="ops-gold-review">
          <Alert tone="success" title="The check passed. Nothing is registered yet.">
            {kind === "attestation"
              ? "The attestation states what is in custody."
              : "Once this is registered, ask the fiduciary for a new attestation: the latest one will no longer match."}
          </Alert>
          <Facts
            rows={[
              ["Bars in the trust", `${review.num_lingotes} bars, ${formatGrams(review.lingotes_mg)}`],
              ["Clients' gold", formatGrams(review.clientes_mg)],
              ["Not backing clients", formatGrams(review.libre_mg)],
              ["Hash of its bars", <code key="t" className="font-mono text-xs break-all">{review.hash_fideicomiso}</code>],
              ["Inventory digest", <code key="i" className="font-mono text-xs break-all">{review.hash_inventario}</code>],
            ]}
          />
          <Checkbox id="gold-confirm" checked={confirmed} onChange={setConfirmed} label={CONFIRM[kind]} />
          <p className="text-[13px] text-ink-2">
            Another operator has to approve it within 72 hours. If the inventory changes before then, it has to be checked
            and requested again.
          </p>
          {error ? (
            <div data-testid="ops-gold-error">
              <Alert tone="error">{error}</Alert>
            </div>
          ) : null}
          {confirmed ? (
            <details className="space-y-2 text-[13px]">
              <summary className="cursor-pointer text-muted">If the console cannot be used</summary>
              <p className="text-ink-2">
                Attach this statement to the ticket for the database owner, with its second approver. It registers nothing if
                the inventory has changed since this check.
              </p>
              <pre
                className="max-h-64 overflow-auto border border-border bg-surface-2 p-3 font-mono text-xs text-ink"
                tabIndex={0}
                aria-label="Statement"
                data-testid="ops-gold-statement"
              >
                {review.sentencia}
              </pre>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void writeToClipboard(review.sentencia).then(setCopied)}
                data-testid="ops-gold-copy"
              >
                Copy the statement
              </Button>
            </details>
          ) : null}
          <p aria-live="polite" className="text-xs text-muted">
            {copied === true ? "Copied." : copied === false ? "Could not copy it: select the text instead." : null}
          </p>
        </div>
      ) : (
        <form id="gold-check" onSubmit={(e) => void submit(e)} className="space-y-4 px-5 py-4" noValidate>
          {check.kind === "withdrawal" ? (
            <ul className="divide-y divide-border border border-border text-[13px]">
              {check.bars.map((b) => (
                <li key={b.id} className="flex justify-between gap-4 px-3 py-2">
                  <span>
                    <span className="font-mono text-ink">{b.numero_serie}</span>{" "}
                    <span className="text-muted">{b.refinador}</span>
                  </span>
                  <span className="tabular-nums">{formatGrams(b.peso_fino_mg)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {kind === "batch" ? (
            <Field label="Bars, one per line" htmlFor="gold-text" hint={`${BAR_COLUMNS}. Separate them with ; or tabs.`}>
              <Textarea
                id="gold-text"
                value={form.text}
                onChange={(e) => setForm({ ...form, text: e.target.value })}
                aria-describedby="gold-text-hint"
                className="font-mono"
                rows={6}
                spellCheck={false}
                disabled={busy}
              />
            </Field>
          ) : null}
          {kind === "attestation" ? input("date", "Date of the attestation", "It is compared with the bars in custody now, not on that date.", "date") : null}
          {kind !== "withdrawal" ? (
            <>
              <p className="text-xs text-muted">
                {kind === "batch"
                  ? "Totals of this batch, as the fiduciary's document states them."
                  : "Totals of the trust, as the signed document states them."}
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                {input("count", "Number of bars")}
                {input("weightMg", "Total fine weight (mg)")}
              </div>
              {input(
                "hash",
                "Inventory hash (optional)",
                kind === "batch"
                  ? "Of every bar in the trust once this batch is in, if the fiduciary states it."
                  : "Only if the document states it.",
              )}
            </>
          ) : null}
          {kind === "attestation" ? (
            <>
              {input("documentHash", "SHA-256 of the signed document", "The document itself stays outside this system.")}
              {input("reference", "Document reference")}
            </>
          ) : null}
          {error ? (
            <div data-testid="ops-gold-error">
              <Alert tone="error">{error}</Alert>
            </div>
          ) : null}
        </form>
      )}
    </Dialog>
  );
}
