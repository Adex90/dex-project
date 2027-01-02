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
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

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
      setNotice(t("accept.accepted_notice", { name: CONTRACT_NAMES[contract.codigo], version: contract.version }));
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
        if (!pdf) throw new Error(t("accept.the_signed_agreement_could_not_be"));
        saveFile(pdf.name, pdf.bytes, "application/pdf");
        return { name: pdf.name, digest: pdf.digest, bytes: pdf.bytes.byteLength };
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
          <Alert tone="error" title={t("accept.could_not_load_the_agreements")}>
            {loadError}
          </Alert>
        ) : (
          <div aria-busy="true"><Skeleton className="h-96" /></div>
        )}
      </div>
    );
  }

  const statuses = agreementStatuses(contracts, signed);

  return (
    <div className="space-y-6" data-testid="agreements-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("accept.legal")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("accept.agreements")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {t("accept.the_full_text_of_each_agreement")}
        </p>
      </div>
      {loadError ? <Alert tone="warning">{tx("accept.could_not_refresh", { loadError })}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {statuses.length === 0 ? (
        <Alert tone="info">{t("accept.no_agreement_texts_are_published_yet")}</Alert>
      ) : (
        <ul className="space-y-4">
          {statuses.map(({ contract, signed: firmado, earlier }) => (
            <li
              key={contract.id}
              className="space-y-3 border-t border-rule py-4"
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
                      {tx("accept.version", { version: contract.version, choice: firmado
                        ? t("accept.accepted", { accepted_at: formatDateTime(firmado.accepted_at), choice: firmado.accepted_by.email ? t("accept.by", { email: firmado.accepted_by.email }) : "" })
                        : earlier
                          ? t("accept.you_accepted_version_this_one_is", { version: earlier.version })
                          : "" })}
                    </p>
                  </div>
                </div>
                <Badge tone={firmado ? "verified" : "warning"}>{firmado ? t("accept.accepted_2") : t("accept.to_accept")}</Badge>
              </div>
              <ContractText contract={contract} named={false} />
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
                    {tx("accept.i_have_read_the_full_text", { version: contract.version })}
                  </label>
                  <Button
                    type="button"
                    disabled={!read[contract.codigo]}
                    loading={accepting === contract.codigo}
                    onClick={() => void accept(contract)}
                    data-testid={`agreement-accept-${contract.codigo}`}
                  >
                    {t("accept.accept")}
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
