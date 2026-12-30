/*
 * Versioned legal agreements (migration 0037). GET /legal/contratos serves the
 * version in force of each agreement in full, with the SHA-256 of its text;
 * the client accepts it with a fresh check (step-up), echoing the version and
 * the digest it read, and downloads the signed agreement as a PDF sealed with
 * the SHA-256 of its JSON. In demo mode the texts are demonstration texts
 * with no legal effect, and say so.
 */

import type { CodigoContrato, ContratoLegal, SignedAgreement } from "./api/types.ts";
import type { StepUpRequest } from "../types/step-up.ts";
import { t } from "./i18n/index.ts";

export const AGREEMENTS_PATH = "/dashboard/agreements";

export const CONTRACT_NAMES: Readonly<Record<CodigoContrato, string>> = {
  IFPE_CUENTA: t("accept.contract_ifpe"),
  FIDEICOMISO_ORO: t("accept.contract_gold_trust"),
  BROKER_MERCADO: t("accept.contract_brokerage"),
  SOFOM_MUTUO: t("accept.contract_mutuum"),
  AVISO_PRIVACIDAD: t("accept.contract_privacy"),
};

/** The order the agreements are listed in. */
export const CONTRACT_ORDER: readonly CodigoContrato[] = [
  "IFPE_CUENTA",
  "AVISO_PRIVACIDAD",
  "FIDEICOMISO_ORO",
  "BROKER_MERCADO",
  "SOFOM_MUTUO",
];

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 of a text in UTF-8, in hex (Web Crypto, in the browser and in Node). */
export async function sha256Hex(text: string): Promise<string> {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Whether the text shown is the one the institution published (its SHA-256 matches). */
export async function textMatchesDigest(contract: Pick<ContratoLegal, "texto" | "hash_contenido">): Promise<boolean> {
  return (await sha256Hex(contract.texto)) === contract.hash_contenido.toLowerCase();
}

export interface AgreementStatus {
  contract: ContratoLegal;
  /** The acceptance of this very version, if any. */
  signed: SignedAgreement | null;
  /** An earlier version was accepted, not this one. */
  earlier: SignedAgreement | null;
}

/** Each agreement in force with what the client accepted of it, in `CONTRACT_ORDER`. */
export function agreementStatuses(contracts: readonly ContratoLegal[], signed: readonly SignedAgreement[]): AgreementStatus[] {
  const order = (c: CodigoContrato) => CONTRACT_ORDER.indexOf(c);
  return [...contracts]
    .sort((a, b) => order(a.codigo) - order(b.codigo))
    .map((contract) => {
      const mine = signed.filter((s) => s.code === contract.codigo);
      const current = mine.find((s) => s.version === contract.version && s.content_sha256 === contract.hash_contenido) ?? null;
      return { contract, signed: current, earlier: current ? null : (mine[0] ?? null) };
    });
}

/** The check before accepting: "Accept Privacy notice", "Version 2026-12". */
export function acceptCheck(contract: Pick<ContratoLegal, "codigo" | "version">): StepUpRequest {
  return {
    action: t("accept.check_action", { name: CONTRACT_NAMES[contract.codigo] }),
    detail: t("accept.check_version", { version: contract.version }),
    cancelled: t("accept.check_cancelled"),
  };
}

/** The file name of a signed agreement's PDF, when the server suggests none. */
export function signedPdfName(signed: Pick<SignedAgreement, "code" | "version">): string {
  return `synthetic-capital-${signed.code.toLowerCase()}-${signed.version}.pdf`;
}
