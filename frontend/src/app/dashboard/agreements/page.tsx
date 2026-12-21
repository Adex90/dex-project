"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FileSignature } from "lucide-react";

import { PdfDownloadButton, type SavedPdf } from "@/components/documents/pdf-download-button";
import { ContractText } from "@/components/legal/contract-text";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { useStepUp } from "@/components/security/step-up-provider";
import { formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button, Skeleton } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { ContratoLegal, SignedAgreement } from "@/lib/api/types";
import { saveFile } from "@/lib/download";
import { CONTRACT_NAMES, acceptCheck, agreementStatuses, signedPdfName } from "@/lib/legal";
import { readPdf } from "@/lib/pdf";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";

/*
 * Legal agreements (migration 0037): the version in force of each agreement,
 * in full, with what the client accepted. Accepting needs a fresh check
 * (step-up) and sends back the version and the SHA-256 of the text read; a
 * text that changed meanwhile is refused (409) and reloads. Each accepted
 * version downloads as a signed PDF, sealed with the SHA-256 of its JSON. A
 * company accepts through its treasury admin, acting for it.
 */
export default function AgreementsPage() {
  const router = useRouter();
  const { token } = useDashboard();
  const guard = useStepUp();
  const [contracts, setContracts] = useState<ContratoLegal[] | null>(null);
  const [signed, setSigned] = useState<SignedAgreement[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [read, setRead] = useState<Record<string, boolean>>({});
  const [accepting, setAccepting] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ code: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [lista, mias] = await Promise.all([api.legalContracts(signal), api.signedAgreements(token, signal)]);
        setContracts(lista);
        setSigned(mias);
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          endSession();
          return;
        }
        setLoadError(describeError(error));
      }
    },
    [token, endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const accept = async (contract: ContratoLegal) => {
    setAccepting(contract.codigo);
    setRowError(null);
    setNotice(null);
    try {
      await guard(
        () => api.acceptContract(token, contract.codigo, contract.version, contract.hash_contenido),
        acceptCheck(contract),
      );
      setNotice(`Accepted: ${CONTRACT_NAMES[contract.codigo]}, version ${contract.version}. Your signed copy is ready.`);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        endSession();
        return;
      }
      if (error instanceof ApiError && error.code === "CONTRATO_DESACTUALIZADO") await load();
      setRowError({ code: contract.codigo, message: describeError(error) });
    } finally {
      setAccepting(null);
    }
  };

  const download = useCallback(
    async (s: SignedAgreement): Promise<SavedPdf> => {
      try {
        const pdf = readPdf(await api.signedAgreementPdf(token, s.id), signedPdfName(s));
        if (!pdf) throw new Error("The signed agreement could not be read as a PDF. Please try again.");
        saveFile(pdf.name, pdf.bytes, "application/pdf");
        return { name: pdf.name, digest: pdf.digest };
      } catch (error) {
        if (error instanceof ApiError && error.isUnauthorized) endSession();
        throw new Error(describeError(error));
      }
    },
    [token, endSession],
  );

  if (!contracts) {
    return (
      <div className="space-y-6" data-testid="agreements-page">
        {loadError ? (
          <Alert tone="error" title="Could not load the agreements">
            {loadError}
          </Alert>
        ) : (
          <Skeleton className="h-96" />
        )}
      </div>
    );
  }

  const statuses = agreementStatuses(contracts, signed);

  return (
    <div className="space-y-6" data-testid="agreements-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">Legal</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">Agreements</h2>
        <p className="max-w-2xl text-sm text-muted">
          The full text of each agreement&apos;s version in force. Accepting asks you to confirm it&apos;s you; your signed
          copy downloads as a PDF sealed with the SHA-256 of its record.
        </p>
      </div>
      {loadError ? <Alert tone="warning">Could not refresh: {loadError}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {statuses.length === 0 ? (
        <Alert tone="info">No agreement texts are published yet.</Alert>
      ) : (
        <ul className="space-y-4">
          {statuses.map(({ contract, signed: firmado, earlier }) => (
            <li
              key={contract.id}
              className="space-y-3 border border-border bg-surface p-4"
              data-testid="agreement"
              data-code={contract.codigo}
              data-status={firmado ? "accepted" : "pending"}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <FileSignature className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
                  <div className="min-w-0">
                    <p className="font-semibold text-ink">{CONTRACT_NAMES[contract.codigo]}</p>
                    <p className="text-xs text-muted">
                      Version {contract.version}
                      {firmado
                        ? ` · accepted ${formatDateTime(firmado.accepted_at)}${firmado.accepted_by.email ? ` by ${firmado.accepted_by.email}` : ""}`
                        : earlier
                          ? ` · you accepted version ${earlier.version}; this one is new`
                          : ""}
                    </p>
                  </div>
                </div>
                <Badge tone={firmado ? "verified" : "warning"}>{firmado ? "Accepted" : "To accept"}</Badge>
              </div>
              <ContractText contract={contract} />
              {firmado ? (
                <PdfDownloadButton download={() => download(firmado)} testId={`agreement-pdf-${contract.codigo}`} />
              ) : (
                <div className="space-y-2">
                  <label className="flex items-start gap-2 text-sm text-ink-2">
                    <input
                      type="checkbox"
                      className="mt-1 accent-synthetic-yellow"
                      checked={read[contract.codigo] ?? false}
                      onChange={(e) => setRead((r) => ({ ...r, [contract.codigo]: e.target.checked }))}
                      data-testid={`agreement-read-${contract.codigo}`}
                    />
                    I have read the full text of version {contract.version}.
                  </label>
                  <Button
                    type="button"
                    disabled={!read[contract.codigo]}
                    loading={accepting === contract.codigo}
                    onClick={() => void accept(contract)}
                    data-testid={`agreement-accept-${contract.codigo}`}
                  >
                    Accept
                  </Button>
                </div>
              )}
              {rowError?.code === contract.codigo ? <Alert tone="error">{rowError.message}</Alert> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
