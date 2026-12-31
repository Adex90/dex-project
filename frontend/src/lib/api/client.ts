import { companyHeaderFor } from "../acting-for";
import { API_URL } from "../config";
import { setConnectionTrouble, troubleOf } from "../connection.ts";
import { isMessageKey, t } from "../i18n";
import type { ApiErrorBody } from "./types";

/** Error returned by the backend ({ error: { codigo, mensaje } }) or by the network. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** A refused credential (step-up): the tries left before the account locks. Null otherwise. */
  readonly remainingAttempts: number | null;

  constructor(status: number, code: string, message: string, remainingAttempts: number | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.remainingAttempts = remainingAttempts;
  }

  /**
   * The session can no longer be used: expired or revoked (401), or a staff
   * session without verified two-step verification (MFA_REQUERIDO). Either way
   * the person signs in again, and signing in asks for the authenticator code.
   * A wrong password or authenticator code is also a 401, but the person just
   * tries again: those are not a lost session.
   */
  get isUnauthorized(): boolean {
    if (this.code === "MFA_REQUERIDO") return true;
    return this.status === 401 && !RETRYABLE_401.has(this.code);
  }
}

/** 401 answers to a wrong secret (password, authenticator or recovery code, passkey): retry, keep the sign-in. */
const RETRYABLE_401 = new Set([
  "CREDENCIALES_INVALIDAS",
  "CODIGO_MFA_INVALIDO",
  "CODIGO_RECUPERACION_INVALIDO",
  "PASSKEY_RECHAZADA",
]);

export interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  /**
   * The session this request belongs to: its id, `useAuthStore`'s `token`. The
   * browser sends the session's cookie by itself; the server refuses it (401)
   * unless the request also names that same session.
   */
  token?: string | null;
  /** The short-lived token of a sign-in still to complete (setting up two-step verification). */
  challenge?: string;
  /** Finish the request even if the page goes away. */
  keepalive?: boolean;
  signal?: AbortSignal;
  query?: Record<string, string | number | undefined>;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof (value as ApiErrorBody).error?.codigo === "string"
  );
}

function apiError(status: number, body: ApiErrorBody): ApiError {
  const left = body.error.intentos_restantes;
  const remaining = typeof left === "number" && Number.isSafeInteger(left) && left >= 0 ? left : null;
  return new ApiError(status, body.error.codigo, body.error.mensaje, remaining);
}

function withSession(headers: Record<string, string>, token?: string | null): void {
  if (token) headers["X-Sesion-Id"] = token;
}

/**
 * Acting for a company (lib/acting-for.ts): `X-Empresa-Id` on every signed-in
 * call but the person's own session, so that a call the backend does not make
 * for a company is refused (403) rather than made on the person's vault.
 */
function withCompany(headers: Record<string, string>, method: string, path: string, token?: string | null): void {
  const company = companyHeaderFor(method, path, Boolean(token));
  if (company) headers["X-Empresa-Id"] = company;
}

const online = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

/** `fetch`, noting for the connection banner what came back (lib/connection.ts). */
async function reach(url: URL, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (cause) {
    // A request the page itself gave up on says nothing about the server.
    if (!(cause instanceof DOMException && cause.name === "AbortError")) {
      setConnectionTrouble(troubleOf(0, false, online()) ?? null);
    }
    throw cause;
  }
  let explained = false;
  if (response.status === 503) explained = isErrorBody(await response.clone().json().catch(() => null));
  const trouble = troubleOf(response.status, explained, online());
  if (trouble !== undefined) setConnectionTrouble(trouble);
  return response;
}

/** Typed fetch wrapper for the Rust API. Never caches: balances must be live. */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, token, challenge, keepalive, signal, query } = options;
  const url = new URL(`${API_URL}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  withSession(headers, token);
  if (challenge) headers.Authorization = `Bearer ${challenge}`;
  withCompany(headers, method, path, token);

  let response: Response;
  try {
    response = await reach(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      credentials: "include",
      keepalive,
      cache: "no-store",
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "RED", t("error.api_unreachable", { url: API_URL }));
  }

  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (isErrorBody(data)) throw apiError(response.status, data);
    throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText || t("error.unexpected"));
  }
  return data as T;
}

/**
 * A text download (the accounting CSV): the body as text once the API answers
 * 2xx, otherwise the API's error, like `request`. Never cached.
 */
export async function requestText(
  path: string,
  options: Pick<RequestOptions, "token" | "signal" | "query"> = {},
): Promise<{ text: string; contentType: string }> {
  const { token, signal, query } = options;
  const url = new URL(`${API_URL}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { Accept: "text/csv, application/json" };
  withSession(headers, token);
  withCompany(headers, "GET", path, token);
  let response: Response;
  try {
    response = await reach(url, { headers, signal, credentials: "include", cache: "no-store" });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "RED", t("error.api_unreachable", { url: API_URL }));
  }
  const text = await response.text();
  if (!response.ok) {
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (isErrorBody(data)) throw apiError(response.status, data);
    throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText || t("error.unexpected"));
  }
  return { text, contentType: response.headers.get("content-type") ?? "" };
}

/** A binary download (a server-generated PDF) and the headers that describe it. */
export interface FileResponse {
  bytes: ArrayBuffer;
  contentType: string;
  /** `Content-Disposition`: the file name the server suggests. */
  disposition: string;
  /** `X-Document-Digest`: the SHA-256 of the JSON document the file renders. */
  digest: string;
}

/** What a file weighs and, for a PDF, how many pages it has, without downloading it. */
export interface FileInfo {
  bytes: number;
  pages: number | null;
}

/** A `HEAD` of a download. Null when it cannot be told: the download itself says why. */
export async function requestFileInfo(
  path: string,
  options: Pick<RequestOptions, "token" | "signal">,
): Promise<FileInfo | null> {
  const headers: Record<string, string> = {};
  withSession(headers, options.token);
  withCompany(headers, "GET", path, options.token);
  try {
    const response = await fetch(`${API_URL}${path}`, {
      method: "HEAD",
      headers,
      signal: options.signal,
      credentials: "include",
      cache: "no-store",
    });
    const bytes = Number(response.headers.get("content-length"));
    const pages = Number(response.headers.get("x-page-count"));
    if (!response.ok || !Number.isInteger(bytes) || bytes <= 0) return null;
    return { bytes, pages: Number.isInteger(pages) && pages > 0 ? pages : null };
  } catch {
    return null;
  }
}

/**
 * A binary download: the bytes once the API answers 2xx, otherwise the API's
 * error, like `request`. Never cached.
 */
export async function requestFile(
  path: string,
  options: Pick<RequestOptions, "token" | "signal" | "query"> & { accept: string },
): Promise<FileResponse> {
  const { token, signal, query, accept } = options;
  const url = new URL(`${API_URL}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { Accept: `${accept}, application/json` };
  withSession(headers, token);
  withCompany(headers, "GET", path, token);
  let response: Response;
  try {
    response = await reach(url, { headers, signal, credentials: "include", cache: "no-store" });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    throw new ApiError(0, "RED", t("error.api_unreachable", { url: API_URL }));
  }
  const bytes = await response.arrayBuffer();
  if (!response.ok) {
    let data: unknown = null;
    try {
      data = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      data = null;
    }
    if (isErrorBody(data)) throw apiError(response.status, data);
    throw new ApiError(response.status, `HTTP_${response.status}`, response.statusText || t("error.unexpected"));
  }
  return {
    bytes,
    contentType: response.headers.get("content-type") ?? "",
    disposition: response.headers.get("content-disposition") ?? "",
    digest: response.headers.get("x-document-digest") ?? "",
  };
}

/** The message for an API error code, if there is one ("MONTO_INSUFICIENTE"). */
export function messageForCode(code: string): string | undefined {
  const key = `error.${code}`;
  return isMessageKey(key) ? t(key) : undefined;
}

/**
 * The message for an error. Codes without their own (VALIDACION and most KYC_*
 * codes, whose `mensaje` depends on the case) show the backend's Spanish.
 * KYC_PROVEEDOR_ERROR and KYC_IDENTIDAD_BLOQUEADA are left out of the catalog
 * for that reason.
 */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return messageForCode(error.code) ?? error.message;
  if (error instanceof Error) return error.message;
  return t("error.unexpected");
}
