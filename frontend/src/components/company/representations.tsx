"use client";

import { useCallback, useEffect, useState } from "react";

import { useStepUp } from "@/components/security/step-up-provider";
import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { CHANGE_STATE_LABELS, acceptRepresentationCheck, isOpenChange } from "@/lib/representative";
import type { RepresentativeChange } from "@/types/representative";

/**
 * The companies that named the signed-in person as their new legal
 * representative (migration 0039): they accept, after a fresh check and with
 * their identity verified, or decline. Accepting does not put it in effect:
 * our KYC desk still checks it.
 */
export function Representations({
  token,
  kycLocked,
  onUnauthorized,
}: {
  token: string;
  kycLocked: boolean;
  onUnauthorized: () => void;
}) {
  const guard = useStepUp();
  const [rows, setRows] = useState<RepresentativeChange[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setRows(await api.representations(token, signal));
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) onUnauthorized();
        else setOutcome({ tone: "error", text: describeError(error) });
      }
    },
    [token, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const answer = async (change: RepresentativeChange, accept: boolean) => {
    setBusy(change.id);
    setOutcome(null);
    try {
      const send = () => api.answerRepresentation(token, change.id, accept);
      await (accept ? guard(send, acceptRepresentationCheck(change)) : send());
      setOutcome({
        tone: "success",
        text: accept
          ? `You accepted representing ${change.razon_social}. Our KYC desk checks it before it takes effect.`
          : `You declined representing ${change.razon_social}.`,
      });
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) onUnauthorized();
      else setOutcome({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(null);
    }
  };

  if (rows.length === 0 && !outcome) return null;
  return (
    <section aria-labelledby="representations-title" className="border border-border bg-surface" data-testid="representations">
      <header className="border-b border-border px-4 py-3 sm:px-5">
        <h3 id="representations-title" className="text-sm font-semibold text-ink">
          Legal representation
        </h3>
      </header>
      {outcome ? (
        <div className="p-4">
          <Alert tone={outcome.tone}>{outcome.text}</Alert>
        </div>
      ) : null}
      <ul className="divide-y divide-border">
        {rows.map((c) => {
          const waiting = isOpenChange(c) && c.aceptada_en === null;
          return (
            <li key={c.id} className="space-y-2 px-4 py-4 sm:px-5" data-testid="representation" data-status={c.estado}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="text-sm font-semibold text-ink">
                  {c.razon_social} <span className="font-mono text-xs font-normal text-muted">{c.rfc}</span>
                </p>
                <Badge tone={waiting ? "warning" : c.estado === "EJECUTADA" ? "verified" : "neutral"}>
                  {waiting ? "Waiting for you" : CHANGE_STATE_LABELS[c.estado]}
                </Badge>
              </div>
              <p className="text-sm text-ink-2">
                Named you its legal representative, with the power of attorney in deed {c.poder_numero_escritura}, {c.poder_fecha}.
                Requested {formatDateTime(c.solicitada_en)}.
              </p>
              {waiting ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={kycLocked || busy !== null}
                      loading={busy === c.id}
                      onClick={() => void answer(c, true)}
                      data-testid="representation-accept"
                    >
                      Accept
                    </Button>
                    <Button type="button" size="sm" variant="secondary" disabled={busy !== null} onClick={() => void answer(c, false)}>
                      Decline
                    </Button>
                  </div>
                  {kycLocked ? <p className="text-xs text-muted">Verify your identity first; then you can accept.</p> : null}
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
