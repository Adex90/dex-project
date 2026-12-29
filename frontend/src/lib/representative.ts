/**
 * A company's documents and the change of its legal representative (migration
 * 0039). The company names the new one and the deed of their power of attorney;
 * that person accepts from their own sign-in; an operator reviews it and a
 * different one approves it, which puts it in effect. The previous
 * representative stays in the record.
 *
 * Only a document's name, format, size and SHA-256 are sent: the file stays
 * with the person, and its digest is computed here. Pure functions with
 * relative `.ts` imports, so `node --test` runs them.
 */
import type {
  CompanyDocument,
  CompanyDocumentInput,
  DocumentKind,
  RepresentativeChange,
  RepresentativeChangeInput,
  RepresentativeChangeState,
} from "../types/representative.ts";
import type { StepUpRequest } from "../types/step-up.ts";

export const DOCUMENT_KINDS: readonly DocumentKind[] = [
  "PODER_NOTARIAL",
  "ACTA_CONSTITUTIVA",
  "CONSTANCIA_FISCAL",
  "COMPROBANTE_DOMICILIO",
  "IDENTIFICACION",
  "OTRO",
];

export const DOCUMENT_KIND_LABELS: Readonly<Record<DocumentKind, string>> = {
  ACTA_CONSTITUTIVA: "Acta constitutiva",
  PODER_NOTARIAL: "Notarial power of attorney",
  IDENTIFICACION: "Official ID",
  CONSTANCIA_FISCAL: "Constancia de situación fiscal",
  COMPROBANTE_DOMICILIO: "Proof of address",
  OTRO: "Other",
};

export const CHANGE_STATE_LABELS: Readonly<Record<RepresentativeChangeState, string>> = {
  SOLICITADA: "Requested",
  REVISADA: "Reviewed, awaiting approval",
  EJECUTADA: "In effect",
  RECHAZADA: "Not approved",
  DECLINADA: "Declined by the person",
  CANCELADA: "Cancelled",
  VENCIDA: "Expired",
};

const STEP_LABELS: Readonly<Record<string, string>> = {
  SOLICITADA: "Requested",
  ACEPTADA: "Accepted by the person named",
  DECLINADA: "Declined by the person named",
  REVISADA: "Reviewed",
  EJECUTADA: "Approved",
  RECHAZADA: "Rejected",
  CANCELADA: "Cancelled",
};

export function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step;
}

/** 20 MB, as the database (`ck_documentos_empresa_tamano`). */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

const EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
};

export const DOCUMENT_ACCEPT = Object.keys(EXTENSIONS).join(",");

/** Why a file cannot be registered; null when it can. */
export function fileProblem(file: { name: string; type: string; size: number }): string | null {
  const extensions = EXTENSIONS[file.type];
  if (!extensions) return "Choose a PDF, JPEG or PNG file.";
  const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  if (!extensions.includes(extension)) return "The file's extension is not the one of its format.";
  if (file.size < 1) return "The file is empty.";
  if (file.size > MAX_DOCUMENT_BYTES) return "The file is over 20 MB.";
  const name = file.name.trim();
  if ([...name].length > 150 || /[/\\\u0000-\u001f\u007f-\u009f]/.test(name)) {
    return "Rename the file: up to 150 characters, without / or \\.";
  }
  return null;
}

/** SHA-256 of a file's bytes, in hex, computed in the browser. */
export async function fileSha256(file: { arrayBuffer(): Promise<ArrayBuffer> }): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What is sent about a file: never its contents. */
export async function describeFile(file: File, tipo: DocumentKind): Promise<CompanyDocumentInput> {
  return {
    tipo,
    nombre_archivo: file.name.trim(),
    mime: file.type,
    tamano_bytes: file.size,
    sha256: await fileSha256(file),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface ChangeForm {
  email: string;
  deed: string;
  date: string;
  documentId: string;
}

export const EMPTY_CHANGE: ChangeForm = { email: "", deed: "", date: "", documentId: "" };

export function parseChange(
  form: ChangeForm,
  currentEmail: string | null,
): { ok: true; value: RepresentativeChangeInput } | { ok: false; error: string } {
  const email = form.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Enter the email of their individual account." };
  if (email === currentEmail?.toLowerCase()) return { ok: false, error: "That person already is the legal representative." };
  const deed = form.deed.trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z/-]{0,29}$/.test(deed)) {
    return { ok: false, error: "Enter the deed number of the power of attorney: digits, letters, / and hyphens." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return { ok: false, error: "Enter the date of the power of attorney." };
  if (!form.documentId) return { ok: false, error: "Choose the registered document with the power of attorney." };
  return {
    ok: true,
    value: { email, poder_numero_escritura: deed, poder_fecha: form.date, documento_poder_id: form.documentId },
  };
}

/** The documents that can support a change: only powers of attorney. */
export function powerDocuments(documents: readonly CompanyDocument[]): CompanyDocument[] {
  return documents.filter((d) => d.tipo === "PODER_NOTARIAL");
}

export function isOpenChange(change: Pick<RepresentativeChange, "estado">): boolean {
  return change.estado === "SOLICITADA" || change.estado === "REVISADA";
}

/** What an open change waits for, as the company and the person named read it. */
export function changeWaitsFor(change: Pick<RepresentativeChange, "estado" | "aceptada_en" | "nuevo">): string | null {
  if (!isOpenChange(change)) return null;
  return change.aceptada_en === null
    ? `Waiting for ${change.nuevo.email} to accept from their own sign-in.`
    : "Accepted. Two people on our KYC desk check it before it takes effect.";
}

/** Why this operator cannot act on a change; null when they can. */
export function deskBlock(change: RepresentativeChange): string | null {
  if (!isOpenChange(change)) return null;
  if (change.aceptada_en === null) return "The person named has not accepted yet.";
  if (change.estado === "REVISADA" && !change.puede_aprobar) return "You reviewed this change: another operator has to approve it.";
  return null;
}

export const documentCheck = (document: Pick<CompanyDocumentInput, "tipo" | "nombre_archivo">): StepUpRequest => ({
  action: `Register: ${DOCUMENT_KIND_LABELS[document.tipo]}`,
  detail: document.nombre_archivo,
  cancelled: "Not confirmed: the document was not registered.",
});

export const requestCheck = (email: string): StepUpRequest => ({
  action: "Request a new legal representative",
  detail: `${email}. They accept it from their own account.`,
  cancelled: "Not confirmed: nothing was requested.",
});

export const cancelCheck = (change: Pick<RepresentativeChange, "nuevo">): StepUpRequest => ({
  action: "Cancel the change of legal representative",
  detail: change.nuevo.email,
  cancelled: "Not confirmed: the request stays as it was.",
});

export const acceptRepresentationCheck = (change: Pick<RepresentativeChange, "razon_social">): StepUpRequest => ({
  action: "Accept being the legal representative",
  detail: change.razon_social,
  cancelled: "Not confirmed: you have not accepted.",
});
