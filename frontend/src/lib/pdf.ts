import type { FileResponse } from "./api/client.ts";

/*
 * The PDFs the server writes (the Document Inbox's statements and trade
 * confirmations, the Tax Center's Constancia de Retenciones): checked before
 * they are saved, and named the way the server names them.
 *
 * Each one carries, printed on it and in `X-Document-Digest`, the SHA-256 of
 * the JSON document it renders, and the Merkle root of the Proof-of-Reserve
 * cut that seals it.
 */

/** A PDF ready to save. */
export interface PdfFile {
  bytes: ArrayBuffer;
  /** "synthetic-capital-CO-00000001.pdf". */
  name: string;
  /** SHA-256 (hex) of the JSON document it renders; null when the server did not send it. */
  digest: string | null;
}

const DIGEST = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf$/;

/** Every PDF starts with "%PDF-". */
export function isPdf(bytes: ArrayBuffer): boolean {
  const head = new Uint8Array(bytes, 0, Math.min(5, bytes.byteLength));
  return String.fromCharCode(...head) === "%PDF-";
}

/**
 * The file name in `Content-Disposition` (`attachment; filename="…"`), when
 * it is a plain one; otherwise `fallback`. Never a path.
 */
export function pdfFileName(disposition: string, fallback: string): string {
  const match = /filename="([^"]*)"/.exec(disposition);
  const name = match?.[1] ?? "";
  return SAFE_NAME.test(name) ? name : fallback;
}

/** The digest header, when it is a SHA-256 in hex. */
export function readDigest(header: string): string | null {
  const value = header.trim().toLowerCase();
  return DIGEST.test(value) ? value : null;
}

/**
 * What the API answered, as a PDF to save; null when it is not one (a proxy's
 * page, an empty body), so the page reports it instead of saving it.
 */
export function readPdf(file: FileResponse, fallbackName: string): PdfFile | null {
  if (!file.contentType.toLowerCase().startsWith("application/pdf") || !isPdf(file.bytes)) return null;
  return { bytes: file.bytes, name: pdfFileName(file.disposition, fallbackName), digest: readDigest(file.digest) };
}

/** "a1b2c3d4e5f6…": the start of a digest, for a confirmation line. */
export function shortDigest(digest: string): string {
  return `${digest.slice(0, 12)}…`;
}
