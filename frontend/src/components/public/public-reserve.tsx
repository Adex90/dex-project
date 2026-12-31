"use client";

import { useEffect, useState } from "react";

import { GoldCustody } from "@/components/reserve/gold-custody";
import { ProofLimits } from "@/components/reserve/proof-limits";
import { SolvencyHeader } from "@/components/reserve/solvency-header";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { CorteReserva } from "@/lib/api/types";

/** The latest published cut and its bars, read-only and without a session. */
export function PublicReserve() {
  const [cut, setCut] = useState<CorteReserva | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    api.cuts(1, controller.signal).then(
      ([latest]) => {
        setCut(latest ?? null);
        setMissing(!latest);
      },
      (cause) => {
        if (!controller.signal.aborted) setError(describeError(cause));
      },
    );
    return () => controller.abort();
  }, [attempt]);

  return (
    <div className="space-y-10">
      <SolvencyHeader cut={cut} missing={missing} error={error} onRetry={() => setAttempt((n) => n + 1)} />
      <ProofLimits />
      {cut ? <GoldCustody cut={cut} /> : null}
    </div>
  );
}
