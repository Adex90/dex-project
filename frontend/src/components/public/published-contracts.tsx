"use client";

import { useEffect, useState } from "react";

import { ComplianceContact } from "@/components/compliance-contact";
import { ContractText } from "@/components/legal/contract-text";
import { Button, LoadingRegion, Skeleton } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import type { CodigoContrato, ContratoLegal } from "@/lib/api/types";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";
import { CONTRACT_ORDER } from "@/lib/legal";

/**
 * The published versions of `codes`, in full, as GET /legal/contratos gives
 * them. Nothing is written here: an agreement not published yet says so.
 */
export function PublishedContracts({ codes }: { codes: readonly CodigoContrato[] }) {
  const [contracts, setContracts] = useState<ContratoLegal[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    api.legalContracts(controller.signal).then(setContracts, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [attempt]);

  if (failed) {
    return (
      <div className="space-y-3 border-l-2 border-danger pl-4" role="alert">
        <p className="text-sm text-ink">{t("public.legal.load_error")}</p>
        <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
          {t("public.retry")}
        </Button>
      </div>
    );
  }
  if (contracts === null) {
    return (
      <LoadingRegion label={t("public.loading")} className="space-y-3">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-64 w-full" />
      </LoadingRegion>
    );
  }
  const shown = CONTRACT_ORDER.filter((code) => codes.includes(code))
    .map((code) => contracts.find((c) => c.codigo === code))
    .filter((c): c is ContratoLegal => c !== undefined);
  if (shown.length === 0) {
    return (
      <div className="space-y-2 border-y border-rule py-6 text-sm text-ink-2" data-testid="legal-unpublished">
        <p className="font-medium text-ink">{t("public.legal.unpublished")}</p>
        <p>{tx("public.help.contact", { mark: <ComplianceContact className="text-ink underline underline-offset-2" /> })}</p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {shown.map((contract, i) => (
        <ContractText key={contract.codigo} contract={contract} defaultOpen={i === 0} />
      ))}
    </div>
  );
}
