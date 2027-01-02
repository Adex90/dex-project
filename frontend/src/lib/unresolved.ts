/*
 * A money operation whose outcome is unknown: the request left, and no answer
 * came back or it could not be read. It may have run. Until the server settles
 * it, the app does only one thing with it: send it again, unchanged. Its
 * idempotency key makes the server give back the first receipt instead of
 * running it twice, and the server looks the key up before it judges a quote.
 */

/** A 2xx answer that could not be read: the server did something, and the app cannot tell what. */
export class UnreadableAnswer extends Error {}

/** What `ApiError` (lib/api/client.ts) carries, read without importing the client. */
interface Refusal {
  name?: unknown;
  status?: unknown;
  code?: unknown;
}

/** Whether a first attempt that failed like this may still have run. */
export function mayHaveRun(error: unknown): boolean {
  // A TypeError is the connection dropping while the answer's body was being read.
  if (error instanceof UnreadableAnswer || error instanceof TypeError) return true;
  const { name, status, code } = (error ?? {}) as Refusal;
  if (name !== "ApiError" || typeof status !== "number") return false;
  if (status === 0 || status === 408) return true;
  // A 503 that names its reason is the server refusing before it does anything. Any
  // other 5xx (a proxy's, a failure half way) says nothing about what happened.
  const refused = status === 503 && typeof code === "string" && !code.startsWith("HTTP_");
  return status >= 500 && !refused;
}

/** Refusals with a 409 or 422 that the server gives before it looks the key up. */
const BEFORE_THE_LOOKUP: ReadonlySet<string> = new Set([
  "CODIGO_MFA_INVALIDO",
  "CODIGO_RECUPERACION_INVALIDO",
  "CONTRASENA_ACTUAL_INCORRECTA",
  "CLAVE_IDEMPOTENCIA_REUTILIZADA",
]);

/**
 * Whether the answer to a request sent again settles it: only a refusal by the
 * operation's own rules, which run after the key is looked up. A lost session, a
 * missing second check, a rate limit, a linked account not found or a failure
 * say nothing about the first attempt.
 */
export function settles(error: unknown): boolean {
  const { name, status, code } = (error ?? {}) as Refusal;
  return name === "ApiError" && (status === 409 || status === 422) && !BEFORE_THE_LOOKUP.has(String(code));
}
