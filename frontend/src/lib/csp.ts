/*
 * The Content-Security-Policy of every page (src/middleware.ts sends it).
 *
 * Scripts run only with the response's nonce, which Next.js puts on its own
 * (it reads the policy from the request the middleware forwards), or when a
 * script that had it loads them ('strict-dynamic'). An injected inline script
 * or handler does not run. Styles keep 'unsafe-inline': Next.js's own pages
 * and server-rendered style attributes need it, and a style runs no code.
 */

export interface CspOptions {
  nonce: string;
  /** NEXT_PUBLIC_API_URL: its origin (and WebSocket) when it is not the page's own. */
  apiUrl: string;
  /** `next dev` evaluates code to refresh modules. */
  development?: boolean;
}

export function contentSecurityPolicy({ nonce, apiUrl, development = false }: CspOptions): string {
  const api = new URL(apiUrl);
  const https = api.protocol === "https:";
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${api.origin} ${https ? "wss" : "ws"}://${api.host}`,
    "media-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  if (https) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}
