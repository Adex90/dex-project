/*
 * Acting for a company (persona moral, migration 0037).
 *
 * A person with an active role in a company's treasury uses the company's
 * vault from their own sign-in: while this tab acts for a company, the API
 * client adds `X-Empresa-Id: <company id>` to every signed-in call except the
 * person's own session (`/yo` and `/auth/*`: sign-out, step-up, sessions,
 * passkeys, two-step verification, the security log). It fails closed: a call
 * the backend does not make for a company (the markets, the SOFOM, the
 * person's KYC or beneficiaries) answers 403 ROL_EMPRESA_INSUFICIENTE instead
 * of reading or moving the person's own vault. `COMPANY_ROUTES` mirrors the
 * backend's table (backend/src/routes/actuacion.rs, `RUTAS`), for the pages
 * to know what a role allows. What each role may do is the backend's call: a
 * treasury admin everything, a payments operator payments and conversions
 * within their limits, an external auditor reading only.
 *
 * The choice lives in this tab's sessionStorage, tied to the person who
 * signed in; signing in or out clears it, and switching reloads the
 * dashboard so every store loads the company's data from scratch.
 */

import type { RolEmpresa } from "./api/types";

export type CompanyPermission = "read" | "operate" | "administer";

/** backend/src/routes/actuacion.rs, `RUTAS`: the routes used on a company's behalf and what each needs. */
export const COMPANY_ROUTES: readonly (readonly [method: "GET" | "POST", route: string, need: CompanyPermission])[] = [
  ["GET", "/ifpe/cuenta", "read"],
  ["GET", "/ifpe/movimientos", "read"],
  ["POST", "/ifpe/transferencias", "operate"],
  ["POST", "/ifpe/retiros", "operate"],
  ["POST", "/ifpe/depositos/simulados", "operate"],
  ["POST", "/spei/transfer", "operate"],
  ["GET", "/spei/transferencias", "read"],
  ["GET", "/spei/recibidos", "read"],
  ["GET", "/ifpe/oro/cuenta", "read"],
  ["GET", "/ifpe/oro/movimientos", "read"],
  ["GET", "/ifpe/oro/cotizacion", "operate"],
  ["POST", "/ifpe/oro/convertir", "operate"],
  ["POST", "/ifpe/oro/transferencias", "operate"],
  ["GET", "/wealth/fx/quote", "operate"],
  ["POST", "/wealth/fx/convert", "operate"],
  ["GET", "/wealth/linked-accounts", "read"],
  ["POST", "/wealth/withdraw", "operate"],
  ["GET", "/wealth/gold/pay-spei/preview", "operate"],
  ["POST", "/wealth/gold/pay-spei", "operate"],
  ["GET", "/wealth/spei/transfers", "read"],
  ["GET", "/wealth/spei/transfers/{id}", "read"],
  ["GET", "/wealth/spei/disputes", "read"],
  ["GET", "/wealth/spei/deposit-claims", "read"],
  ["GET", "/wealth/activity", "read"],
  ["GET", "/wealth/notifications", "read"],
  ["GET", "/vault", "read"],
  ["GET", "/tablero", "read"],
  ["GET", "/wealth/documentos", "read"],
  ["GET", "/wealth/documentos/{id}", "read"],
  ["GET", "/wealth/documentos/{id}/pdf", "read"],
  ["GET", "/wealth/impuestos", "read"],
  ["GET", "/wealth/impuestos/export.csv", "read"],
  ["GET", "/wealth/impuestos/constancia", "read"],
  ["GET", "/wealth/impuestos/constancia.pdf", "read"],
  ["GET", "/reserva/estado", "read"],
  ["GET", "/reserva/cortes/ultimo", "read"],
  ["GET", "/reserva/cortes", "read"],
  ["GET", "/reserva/cortes/{id}", "read"],
  ["GET", "/reserva/cortes/{id}/lingotes", "read"],
  ["GET", "/reserva/prueba", "read"],
  ["POST", "/reserva/verificar", "read"],
  ["GET", "/kyc/empresa", "read"],
  ["GET", "/kyc/empresa/beneficiarios-controladores", "read"],
  ["POST", "/kyc/empresa/beneficiarios-controladores", "administer"],
  ["POST", "/kyc/empresa/beneficiarios-controladores/{id}/baja", "administer"],
  ["GET", "/kyc/empresa/documentos", "read"],
  ["POST", "/kyc/empresa/documentos", "administer"],
  ["GET", "/kyc/empresa/representante", "read"],
  ["POST", "/kyc/empresa/representante", "administer"],
  ["POST", "/kyc/empresa/representante/{id}/cancelar", "administer"],
  ["GET", "/empresa/usuarios", "read"],
  ["POST", "/empresa/usuarios", "administer"],
  ["POST", "/empresa/usuarios/{id}/revocar", "administer"],
  ["GET", "/empresa/actuacion", "read"],
  ["GET", "/empresa/operaciones", "read"],
  ["GET", "/empresa/aprobaciones", "read"],
  ["GET", "/empresa/aprobaciones/{id}", "read"],
  ["POST", "/empresa/aprobaciones/{id}/aprobar", "administer"],
  ["POST", "/empresa/aprobaciones/{id}/rechazar", "administer"],
  ["POST", "/empresa/aprobaciones/{id}/cancelar", "operate"],
  ["GET", "/legal/contratos", "read"],
  ["GET", "/legal/contratos/pendientes", "read"],
  ["POST", "/legal/contratos/{codigo}/aceptar", "administer"],
  ["GET", "/wealth/contratos", "read"],
  ["GET", "/wealth/contratos/{id}", "read"],
  ["GET", "/wealth/contratos/{id}/pdf", "read"],
];

const PREFIX = "/api/v1";

function pattern(route: string): RegExp {
  const escaped = route.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-z_]+\}/g, "[^/]+");
  return new RegExp(`^${escaped}$`);
}

const MATCHERS = COMPANY_ROUTES.map(([method, route, need]) => ({ method, regex: pattern(route), need }));

/** What a call needs on a company's behalf, or null when it is never made for a company. */
export function companyPermission(method: string, path: string): CompanyPermission | null {
  const route = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : path;
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return MATCHERS.find((x) => x.method === m && x.regex.test(route))?.need ?? null;
}

/** What each role allows (backend/src/kyc/empresa.rs, `RolEmpresa::permite`). */
export function roleAllows(rol: RolEmpresa, need: CompanyPermission): boolean {
  switch (rol) {
    case "ADMIN_TESORERIA":
      return true;
    case "OPERADOR_PAGOS":
      return need !== "administer";
    case "AUDITOR_EXTERNO":
      return need === "read";
  }
}

export interface ActingFor {
  /** The person who signed in. */
  personId: string;
  companyId: string;
  /** The company's legal name, for the banner before its role loads. */
  companyName: string;
}

const KEY = "synthetic-capital.acting-for";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** Parses what this tab stored; anything malformed counts as not acting. */
export function parseActingFor(raw: string | null): ActingFor | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { personId, companyId, companyName } = value as Record<string, unknown>;
    if (typeof personId !== "string" || !UUID.test(personId)) return null;
    if (typeof companyId !== "string" || !UUID.test(companyId) || companyId === personId) return null;
    if (typeof companyName !== "string" || !companyName.trim()) return null;
    return { personId, companyId, companyName: companyName.trim().slice(0, 250) };
  } catch {
    return null;
  }
}

/** The company this tab acts for, if the person who stored it is still the one signed in. */
export function actingFor(personId?: string | null): ActingFor | null {
  const current = parseActingFor(storage()?.getItem(KEY) ?? null);
  if (!current) return null;
  if (personId !== undefined && personId !== current.personId) return null;
  return current;
}

export function startActingFor(value: ActingFor): void {
  storage()?.setItem(KEY, JSON.stringify(value));
}

export function stopActingFor(): void {
  storage()?.removeItem(KEY);
}

/** The person's own session, never made for a company: `/yo` and `/auth/*`. */
export function personOwnCall(path: string): boolean {
  const route = (path.startsWith(PREFIX) ? path.slice(PREFIX.length) : path).split(/[?#]/)[0] ?? "";
  return route === "/yo" || route === "/auth" || route.startsWith("/auth/");
}

/**
 * The `X-Empresa-Id` header for a signed-in call while this tab acts for a
 * company: every one but the person's own session. A call with no session
 * (the public agreement texts, the rates) never carries it.
 */
export function companyHeaderFor(method: string, path: string, signedIn = true): string | null {
  const current = actingFor();
  if (!current || !signedIn || personOwnCall(path)) return null;
  return current.companyId;
}

/** The limits of a payments operator, as the banner shows them. */
export function limitsLabel(limit: { limite_operacion: string | null; limite_diario: string | null }): string | null {
  if (!limit.limite_operacion || !limit.limite_diario) return null;
  return `Up to MXN ${limit.limite_operacion} per operation and MXN ${limit.limite_diario} per day`;
}
