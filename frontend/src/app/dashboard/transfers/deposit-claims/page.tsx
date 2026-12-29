"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { Alert, Badge, Button, Card, CardHeader, Field, Input, Skeleton, fieldDescribedBy, type Tone } from "@/components/ui/primitives";
import { useSignOutOn401 } from "@/hooks/use-sign-out-on-401";
import { actingFor } from "@/lib/acting-for";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { institutions } from "@/lib/banks";
import { formatMoney } from "@/lib/decimal";
import {
  CLAIM_STATUS_LABELS,
  checkClaim,
  earliestClaimDate,
  parseDepositClaimResult,
  parseDepositClaims,
  type ClaimDraft,
  type ClaimField,
} from "@/lib/deposit-claims";
import { todayInMexicoCity } from "@/lib/kyc";
import { formatWhen } from "@/lib/security";
import { TRANSFERS_PATH, bankLabel, formatOperationDate, transfersPath } from "@/lib/transfers";
import type { ClaimStatus, DepositClaim, DepositClaimResult } from "@/types/deposit-claims";

const EMPTY: ClaimDraft = { trackingKey: "", sentOn: "", amount: "", bank: "" };
const UNREADABLE = "The answer could not be read. Reload the page before trying again.";
const TONES: Readonly<Record<ClaimStatus, Tone>> = { open: "accent", in_review: "info", found: "verified", not_found: "neutral" };

/*
 * A deposit the client expects and does not see (risk 46, migration 0040):
 * what the sender's bank gives to trace it, and the claims already open. The
 * API looks for it in the account first; a claim opens only when it is not
 * there. Every other answer is the same whatever the reason: this page never
 * hints at a review.
 */
export default function DepositClaimsPage() {
  const { token } = useDashboard();
  const signOutOn401 = useSignOutOn401();
  // A company's claims are opened from its own sign-in, like its clarifications.
  const acting = actingFor() !== null;
  const banks = useId();
  const today = useMemo(() => todayInMexicoCity(), []);
  const [claims, setClaims] = useState<DepositClaim[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<ClaimDraft>(EMPTY);
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DepositClaimResult | null>(null);
  // The same data keeps its key: sending it twice cannot open two claims.
  const sent = useRef<{ data: string; key: string } | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const parsed = parseDepositClaims(await api.depositClaims(token, signal).catch(signOutOn401));
        if (!parsed) throw new Error(UNREADABLE);
        setClaims(parsed);
        setLoadError(null);
      } catch (e) {
        if (!signal?.aborted) setLoadError(describeError(e));
      }
    },
    [token, signOutOn401],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const { request, errors } = checkClaim(draft, today);
  const shown = (field: ClaimField) => (showErrors ? errors[field] : undefined);
  const described = (id: string, field: ClaimField) => ({
    invalid: shown(field) !== undefined,
    "aria-describedby": fieldDescribedBy(id, shown(field)),
  });
  const set = (field: ClaimField) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [field]: e.target.value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setShowErrors(true);
    setResult(null);
    setError(null);
    if (!request) return;
    const data = JSON.stringify(request);
    if (sent.current?.data !== data) sent.current = { data, key: crypto.randomUUID() };
    setBusy(true);
    try {
      const body = { ...request, idempotency_key: sent.current.key };
      const parsed = parseDepositClaimResult(await api.openDepositClaim(token, body).catch(signOutOn401));
      if (!parsed) throw new Error(UNREADABLE);
      setResult(parsed);
      setDraft(EMPTY);
      setShowErrors(false);
      void load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-6" data-testid="deposit-claims-page">
      <header className="space-y-2">
        <Link href={TRANSFERS_PATH} className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline">
          <ArrowLeft className="size-3.5" aria-hidden />
          Transfers
        </Link>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">A deposit is missing</h2>
        <p className="max-w-2xl text-sm text-muted">
          Ask whoever sent it for the SPEI receipt: it has everything we need to trace the money. We look in your account
          first and open a claim if it is not there.
        </p>
      </header>

      {result?.transfer_id ? (
        <Alert tone="success" title={result.status === "credited" ? "It is in your account" : "It went back to the sender"}>
          <span data-testid="deposit-claim-found">
            <Link href={transfersPath({ transfer: result.transfer_id })} className="font-medium underline">
              See the deposit
            </Link>
          </span>
        </Alert>
      ) : result?.claim ? (
        <Alert tone="success" title={`Claim #${result.claim.number} is open`}>
          <span data-testid="deposit-claim-opened">We are looking for it. The answer appears below.</span>
        </Alert>
      ) : null}

      {acting ? (
        <Alert tone="info">To claim a deposit of this company, use the company&apos;s own sign-in.</Alert>
      ) : (
        <Card>
          <CardHeader eyebrow="New claim" title="What the receipt says" />
          <form onSubmit={(e) => void submit(e)} className="grid gap-4 px-5 py-4 sm:grid-cols-2" noValidate>
            <Field label="Tracking key (clave de rastreo)" htmlFor="claim-key" error={shown("trackingKey")}>
              <Input id="claim-key" {...described("claim-key", "trackingKey")} value={draft.trackingKey} maxLength={40} autoComplete="off" onChange={set("trackingKey")} className="font-mono uppercase" />
            </Field>
            <Field label="Amount (MXN)" htmlFor="claim-amount" error={shown("amount")}>
              <Input id="claim-amount" {...described("claim-amount", "amount")} value={draft.amount} inputMode="decimal" autoComplete="off" onChange={set("amount")} placeholder="1,500.00" />
            </Field>
            <Field label="Sent on" htmlFor="claim-date" error={shown("sentOn")}>
              <Input id="claim-date" {...described("claim-date", "sentOn")} type="date" value={draft.sentOn} min={earliestClaimDate(today)} max={today} onChange={set("sentOn")} />
            </Field>
            <Field label="Sending bank" htmlFor="claim-bank" error={shown("bank")}>
              <Input id="claim-bank" {...described("claim-bank", "bank")} value={draft.bank} list={banks} autoComplete="off" onChange={set("bank")} placeholder="012 · BBVA México" />
            </Field>
            <datalist id={banks}>
              {institutions().map((b) => (
                <option key={b.code} value={`${b.code} · ${b.name}`} />
              ))}
            </datalist>
            {error ? (
              <div className="sm:col-span-2">
                <Alert tone="error">{error}</Alert>
              </div>
            ) : null}
            <div className="sm:col-span-2">
              <Button type="submit" loading={busy} data-testid="deposit-claim-submit">
                Look for it
              </Button>
            </div>
          </form>
        </Card>
      )}

      <Card data-testid="deposit-claims">
        <CardHeader eyebrow="Claims" title="Your claims" />
        {loadError ? (
          <div className="px-5 py-4">
            <Alert tone="error">{loadError}</Alert>
          </div>
        ) : claims === null ? (
          <div className="p-5">
            <Skeleton className="h-16 w-full" />
          </div>
        ) : claims.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted">You have no claims.</p>
        ) : (
          <ul className="divide-y divide-border">
            {claims.map((c) => (
              <li key={c.claim_id} className="space-y-1 px-5 py-4 text-sm" data-testid="deposit-claim" data-status={c.status}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium text-ink">
                    #{c.number} · {formatMoney(c.amount)} MXN
                  </p>
                  <Badge tone={TONES[c.status]}>{CLAIM_STATUS_LABELS[c.status]}</Badge>
                </div>
                <p className="text-xs text-muted">
                  Sent {formatOperationDate(c.sent_on)} from{" "}
                  {bankLabel({ code: c.sender_bank, name: c.sender_bank_name }) ?? c.sender_bank} ·{" "}
                  <span className="font-mono">{c.tracking_key}</span> · opened {formatWhen(c.opened_at)}
                </p>
                {c.resolution_note ? <p className="whitespace-pre-wrap text-ink-2">{c.resolution_note}</p> : null}
                {c.transfer_id ? (
                  <Link href={transfersPath({ transfer: c.transfer_id })} className="text-xs font-medium text-accent hover:underline">
                    See the deposit
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
