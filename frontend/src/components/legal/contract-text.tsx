"use client";

import { HexCode } from "@/components/ui/grouped";
import { useEffect, useState } from "react";
import { FileText } from "lucide-react";

import { formatDateTime } from "@/components/ui/data";
import { Badge } from "@/components/ui/primitives";
import type { ContratoLegal } from "@/lib/api/types";
import { CONTRACT_NAMES, textMatchesDigest } from "@/lib/legal";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The full text of an agreement's version in force (GET /legal/contratos),
 * folded away until opened: its version, when it came into force, and its
 * SHA-256, which the browser checks against the text it shows. A
 * demonstration text says it is one.
 */
export function ContractText({
  contract,
  defaultOpen = false,
  named = true,
}: {
  contract: ContratoLegal;
  defaultOpen?: boolean;
  /** False where the name and version already head the agreement: the summary then only offers to read it. */
  named?: boolean;
}) {
  const [matches, setMatches] = useState<boolean | null>(null);

  useEffect(() => {
    let live = true;
    textMatchesDigest(contract)
      .then((ok) => live && setMatches(ok))
      .catch(() => live && setMatches(null));
    return () => {
      live = false;
    };
  }, [contract]);

  return (
    <details
      open={defaultOpen}
      className="border-y border-rule"
      data-testid="contract-text"
      data-code={contract.codigo}
      data-version={contract.version}
    >
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-medium text-ink select-none">
        <FileText className="size-4 shrink-0 text-synthetic-yellow" aria-hidden />
        {named ? (
          <>
            <span className="min-w-0">{CONTRACT_NAMES[contract.codigo]}</span>
            <span className="shrink-0 text-xs font-normal text-muted">{tx("documents.version", { version: contract.version })}</span>
          </>
        ) : (
          <span className="min-w-0">{t("documents.read_full_text")}</span>
        )}
      </summary>
      <div className="space-y-3 border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-semibold text-ink">{contract.titulo}</p>
          {contract.es_demostracion ? <Badge tone="warning">{t("documents.demonstration_text_not_binding")}</Badge> : null}
        </div>
        <p className="text-xs text-muted">{tx("documents.in_force_since", { vigente_desde: formatDateTime(contract.vigente_desde) })}</p>
        <pre
          className="max-h-96 overflow-auto border-l-2 border-rule pl-3 font-sans text-sm leading-relaxed whitespace-pre-wrap text-ink-2"
          data-testid="contract-full-text"
        >
          {contract.texto}
        </pre>
        <p className="text-xs break-all text-muted">
          {tx("documents.sha_256_of_the_text", { hash_contenido: <HexCode value={contract.hash_contenido} className="text-ink-2" /> })}
          {matches === true ? (
            <span className="ml-1 text-verified" data-testid="contract-digest-ok">
              {t("documents.matches_the_text_shown_checked_in")}
            </span>
          ) : matches === false ? (
            <span className="ml-1 text-danger">{t("documents.does_not_match_the_text_shown")}</span>
          ) : null}
        </p>
      </div>
    </details>
  );
}
