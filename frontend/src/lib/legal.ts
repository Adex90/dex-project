/*
 * Versioned legal agreements (migration 0037). GET /legal/contratos serves the
 * version in force of each agreement in full, with the SHA-256 of its text;
 * the client accepts it with a fresh check (step-up), echoing the version and
 * the digest it read, and downloads the signed agreement as a PDF sealed with
 * the SHA-256 of its JSON. In demo mode the texts are demonstration texts
 * with no legal effect, and say so.
 */

import type { CodigoContrato, ContratoLegal, PendingAgreements, SignedAgreement } from "./api/types.ts";
import type { StepUpRequest } from "../types/step-up.ts";

export const AGREEMENTS_PATH = "/dashboard/agreements";

/** Announced in the page when the server refuses an operation with CONTRATO_PENDIENTE. */
export const AGREEMENTS_REQUIRED_EVENT = "sc:agreements-required";

export const CONTRACT_NAMES: Readonly<Record<CodigoContrato, string>> = {
  IFPE_CUENTA: "Electronic payment funds account",
  FIDEICOMISO_ORO: "Gold custody trust",
  BROKER_MERCADO: "Securities brokerage",
  SOFOM_MUTUO: "Mutuum with the credit division",
  AVISO_PRIVACIDAD: "Privacy notice",
};

/** What blocks operating, in a sentence; null when nothing does (or the server does not require it). */
export function pendingAgreementsText(view: PendingAgreements): string | null {
  if (!view.exigidos || view.pendientes.length === 0) return null;
  const names = view.pendientes.map((c) => CONTRACT_NAMES[c.codigo]);
  return names.length === 1
    ? `The current version of an agreement is still to be accepted: ${names[0]}.`
    : `The current versions of ${names.length} agreements are still to be accepted: ${names.join(", ")}.`;
}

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
    action: `Accept: ${CONTRACT_NAMES[contract.codigo]}`,
    detail: `Version ${contract.version}`,
    cancelled: "Not confirmed: the agreement was not accepted.",
  };
}

/** The file name of a signed agreement's PDF, when the server suggests none. */
export function signedPdfName(signed: Pick<SignedAgreement, "code" | "version">): string {
  return `synthetic-capital-${signed.code.toLowerCase()}-${signed.version}.pdf`;
}
