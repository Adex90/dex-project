"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { ContractText } from "@/components/legal/contract-text";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { CodigoContrato, ContratoLegal } from "@/lib/api/types";
import { AGREEMENTS_PATH, CONTRACT_ORDER } from "@/lib/legal";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The full texts of the agreements in force (GET /legal/contratos, public), on
 * the registration page and the review step of onboarding. Accepting each
 * version, with a fresh check and a signed PDF copy, happens on
 * /dashboard/agreements once signed in.
 */
export function PublishedAgreements({
  codes,
  title = t("documents.the_full_texts"),
  signedIn = false,
  heading: Heading = "h3",
}: {
  /** Only these, in this order; all of them when absent. */
  codes?: readonly CodigoContrato[];
  title?: string;
  signedIn?: boolean;
  /** "h2" where the section sits right under the page's title. */
  heading?: "h2" | "h3";
}) {
  const [contracts, setContracts] = useState<ContratoLegal[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .legalContracts(controller.signal)
      .then(setContracts)
      .catch((e: unknown) => {
        if (e instanceof DOMException && e.name === "AbortError") return;
        setError(describeError(e));
      });
    return () => controller.abort();
  }, []);

  const order = codes ?? CONTRACT_ORDER;
  const shown = (contracts ?? [])
    .filter((c) => order.includes(c.codigo))
    .sort((a, b) => order.indexOf(a.codigo) - order.indexOf(b.codigo));

  if (error) return <p className="text-xs text-muted">{tx("documents.the_full_texts_could_not_be", { error })}</p>;
  if (!contracts || shown.length === 0) return null;
  return (
    <section className="space-y-2" data-testid="published-agreements">
      <Heading className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">{title}</Heading>
      <div className="[&>details+details]:border-t-0">
        {shown.map((c) => (
          <ContractText key={c.id} contract={c} />
        ))}
      </div>
      <p className="text-xs text-muted">
        {signedIn ? (
          <>
            {tx("documents.accept_each_version_and_download_your", { link: <Link href={AGREEMENTS_PATH} className="font-medium text-accent underline underline-offset-2">
              {t("documents.agreements")}
            </Link> })}
          </>
        ) : (
          t("documents.once_signed_in_you_accept_each")
        )}
      </p>
    </section>
  );
}
