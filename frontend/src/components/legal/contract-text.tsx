"use client";

import { useEffect, useState } from "react";
import { FileText } from "lucide-react";

import { formatDateTime } from "@/components/ui/data";
import { Badge } from "@/components/ui/primitives";
import type { ContratoLegal } from "@/lib/api/types";
import { CONTRACT_NAMES, textMatchesDigest } from "@/lib/legal";

/*
 * The full text of an agreement's version in force (GET /legal/contratos),
 * folded away until opened: its version, when it came into force, and its
 * SHA-256, which the browser checks against the text it shows. A
 * demonstration text says it is one.
 */
export function ContractText({ contract, defaultOpen = false }: { contract: ContratoLegal; defaultOpen?: boolean }) {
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
      className="border border-border bg-surface"
      data-testid="contract-text"
      data-code={contract.codigo}
      data-version={contract.version}
    >
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-medium text-ink select-none">
        <FileText className="size-4 text-synthetic-yellow" aria-hidden />
        <span className="min-w-0 truncate">{CONTRACT_NAMES[contract.codigo]}</span>
        <span className="text-xs font-normal text-muted">· version {contract.version}</span>
      </summary>
      <div className="space-y-3 border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-semibold text-ink">{contract.titulo}</p>
          {contract.es_demostracion ? <Badge tone="warning">Demonstration text, not binding</Badge> : null}
        </div>
        <p className="text-xs text-muted">In force since {formatDateTime(contract.vigente_desde)}</p>
        <pre
          className="max-h-96 overflow-auto border border-border bg-surface-2 p-3 font-sans text-sm leading-relaxed whitespace-pre-wrap text-ink-2"
          data-testid="contract-full-text"
        >
          {contract.texto}
        </pre>
        <p className="text-xs break-all text-muted">
          SHA-256 of the text <code className="font-mono text-ink-2">{contract.hash_contenido}</code>
          {matches === true ? (
            <span className="ml-1 text-verified" data-testid="contract-digest-ok">
              · matches the text shown (checked in your browser)
            </span>
          ) : matches === false ? (
            <span className="ml-1 text-danger">· does not match the text shown: reload the page</span>
          ) : null}
        </p>
      </div>
    </details>
  );
}
