"use client";

import { ActionButton } from "@/components/admin/stale";
import { useState, type FormEvent } from "react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Checkbox, Facts, Textarea } from "@/components/admin/aml/parts";
import { useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { Alert, Button, Field, Input, fieldDescribedBy } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { writeToClipboard } from "@/lib/clipboard";
import { formatGrams } from "@/lib/gold";
import { BAR_COLUMNS, parseAttestation, parseBatch, type Parsed } from "@/lib/gold-custody";
import type { CustodyBar, CustodyReview, CustodyTrustDetail } from "@/types/gold-custody";
import { t } from "@/lib/i18n";

export type CustodyCheck = { kind: "batch" } | { kind: "attestation" } | { kind: "withdrawal"; bars: CustodyBar[] };

const TITLES = {
  batch: t("ops.check_new_bars"),
  attestation: t("ops.check_an_attestation"),
  withdrawal: t("ops.check_taking_bars_out"),
} as const;

const CONFIRM = {
  batch: t("ops.i_compared_every_serial_number_and"),
  attestation: t("ops.i_compared_these_figures_with_the"),
  withdrawal: t("ops.i_confirmed_with_the_fiduciary_that"),
} as const;

const EMPTY = { text: "", count: "", weightMg: "", hash: "", date: "", documentHash: "", reference: "" };
type Form = typeof EMPTY;

/**
 * Checks a change to a trust's bars or attestations with the API, which
 * writes nothing, and then hands over the statement for the schema owner once
 * the operator confirms what cannot be undone.
 */
export function CustodyCheckDialog({
  trust,
  check,
  token,
  onClose,
}: {
  trust: CustodyTrustDetail;
  check: CustodyCheck;
  token: string;
  onClose: () => void;
}) {
  const { kind } = check;
  const [form, setForm] = useState<Form>(EMPTY);
  const [review, setReview] = useState<CustodyReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const { busy, error, setError, run } = useOpsSubmit();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const send = <T,>(parsed: Parsed<T>, action: (value: T) => Promise<CustodyReview>) => {
      if (!parsed.ok) {
        setError(parsed.error);
        return Promise.resolve(null);
      }
      return run(() => action(parsed.value));
    };
    const result =
      check.kind === "batch"
        ? await send(parseBatch(form), (body) => api.opsGoldCheckBars(token, trust.id, body))
        : check.kind === "attestation"
          ? await send(parseAttestation(form), (body) => api.opsGoldCheckAttestation(token, trust.id, body))
          : await run(() => api.opsGoldCheckWithdrawal(token, trust.id, { lingotes: check.bars.map((b) => b.id) }));
    if (result) setReview(result);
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
      description={`${trust.institucion_fiduciaria}, ${trust.folio_fideicomiso}${trust.es_demostracion ? t("ops.demo_its_bars_do_not_exist") : ""}`}
      className="max-w-2xl"
      footer={
        review ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setReview(null);
                setConfirmed(false);
                setCopied(null);
              }}
            >
              {t("ops.back")}
            </Button>
            <Button
              size="sm"
              disabled={!confirmed}
              onClick={() => void writeToClipboard(review.sentencia).then(setCopied)}
              data-testid="ops-gold-copy"
            >
              {t("ops.copy_the_statement")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>
              {t("ops.cancel")}
            </Button>
            <ActionButton size="sm" type="submit" form="gold-check" loading={busy} data-testid="ops-gold-submit">
              {t("ops.run_the_check")}
            </ActionButton>
          </>
        )
      }
    >
      {review ? (
        <div className="space-y-4 px-5 py-4" data-testid="ops-gold-review">
          <Alert tone="success" title={t("ops.the_check_passed_nothing_is_registered")}>
            {kind === "attestation"
              ? t("ops.the_attestation_states_what_is_in")
              : t("ops.once_this_is_registered_ask_the")}
          </Alert>
          <Facts
            rows={[
              [t("ops.bars_in_the_trust"), t("ops.bars_2", { num_lingotes: review.num_lingotes, lingotes_mg: formatGrams(review.lingotes_mg) })],
              [t("ops.clients_gold"), formatGrams(review.clientes_mg)],
              [t("ops.not_backing_clients"), formatGrams(review.libre_mg)],
              [t("ops.hash_of_its_bars"), <code key="t" className="font-mono text-xs break-all">{review.hash_fideicomiso}</code>],
              [t("ops.inventory_digest"), <code key="i" className="font-mono text-xs break-all">{review.hash_inventario}</code>],
            ]}
          />
          <Checkbox id="gold-confirm" checked={confirmed} onChange={setConfirmed} label={CONFIRM[kind]} />
          {confirmed ? (
            <>
              <p className="text-[13px] text-ink-2">
                {t("ops.attach_this_to_the_ticket_for")}
              </p>
              <pre
                className="max-h-64 overflow-auto border border-border bg-surface-2 p-3 font-mono text-xs text-ink"
                tabIndex={0}
                aria-label={t("ops.statement")}
                data-testid="ops-gold-statement"
              >
                {review.sentencia}
              </pre>
            </>
          ) : null}
          <p aria-live="polite" className="text-xs text-muted">
            {copied === true ? t("ops.copied") : copied === false ? t("ops.could_not_copy_it_select_the") : null}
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
            <Field label={t("ops.bars_one_per_line")} htmlFor="gold-text" hint={t("ops.separate_them_with_or_tabs", { BAR_COLUMNS })}>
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
          {kind === "attestation" ? input("date", t("ops.date_of_the_attestation"), t("ops.it_is_compared_with_the_bars"), "date") : null}
          {kind !== "withdrawal" ? (
            <>
              <p className="text-xs text-muted">
                {kind === "batch"
                  ? t("ops.totals_of_this_batch_as_the")
                  : t("ops.totals_of_the_trust_as_the")}
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                {input("count", t("ops.number_of_bars"))}
                {input("weightMg", t("ops.total_fine_weight_mg"))}
              </div>
              {input(
                "hash",
                t("ops.inventory_hash_optional"),
                kind === "batch"
                  ? t("ops.of_every_bar_in_the_trust")
                  : t("ops.only_if_the_document_states_it"),
              )}
            </>
          ) : null}
          {kind === "attestation" ? (
            <>
              {input("documentHash", t("ops.sha_256_of_the_signed_document"), t("ops.the_document_itself_stays_outside_this"))}
              {input("reference", t("ops.document_reference"))}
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
