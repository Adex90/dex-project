import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  COMPANY_ROUTES,
  actingFor,
  companyHeaderFor,
  companyPermission,
  personOwnCall,
  limitsLabel,
  parseActingFor,
  roleAllows,
  startActingFor,
  stopActingFor,
} from "./acting-for.ts";

const PERSON = "a0000000-0000-4000-8000-00000000000a";
const COMPANY = "d0000000-0000-4000-8000-00000000000d";

test("the routes used for a company are exactly the backend's list", () => {
  const rust = readFileSync(new URL("../../../backend/src/routes/actuacion.rs", import.meta.url), "utf8");
  const needs: Record<string, string> = { Lectura: "read", Operacion: "operate", Administracion: "administer" };
  const backend = [...rust.matchAll(/\("(GET|POST)", "([^"]+)", Permiso::(Lectura|Operacion|Administracion)\)/g)].map(
    (m) => [m[1], m[2], needs[m[3] ?? ""]],
  );
  assert.ok(backend.length > 40, "the backend list was read");
  assert.deepEqual(
    COMPANY_ROUTES.map((r) => [...r]),
    backend,
  );
});

test("each call needs what its route needs, and personal calls are never made for a company", () => {
  assert.equal(companyPermission("GET", "/api/v1/ifpe/cuenta"), "read");
  assert.equal(companyPermission("get", "/api/v1/wealth/contratos/7a9c/pdf"), "read");
  assert.equal(companyPermission("POST", "/api/v1/spei/transfer"), "operate");
  assert.equal(companyPermission("GET", "/api/v1/ifpe/oro/cotizacion"), "operate");
  assert.equal(companyPermission("POST", "/api/v1/empresa/usuarios/1234/revocar"), "administer");
  const personal: [string, string][] = [
    ["POST", "/api/v1/auth/step-up"],
    ["GET", "/api/v1/auth/me"],
    ["GET", "/api/v1/kyc/expediente"],
    ["POST", "/api/v1/empresa/usuarios/1234/aceptar"],
    ["POST", "/api/v1/wealth/linked-accounts/link"],
    ["GET", "/api/v1/ifpe/cuenta/extra"],
    ["GET", "/api/v1/wealth/contratos/a/b/pdf"],
  ];
  for (const [method, path] of personal) {
    assert.equal(companyPermission(method, path), null, `${method} ${path}`);
  }
});

test("each role allows what the backend allows", () => {
  assert.deepEqual(
    (["ADMIN_TESORERIA", "OPERADOR_PAGOS", "AUDITOR_EXTERNO"] as const).map((r) =>
      (["read", "operate", "administer"] as const).map((n) => roleAllows(r, n)),
    ),
    [
      [true, true, true],
      [true, true, false],
      [true, false, false],
    ],
  );
});

test("acting for a company lives in this tab, for the person who chose it", () => {
  const values = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    sessionStorage: {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
      removeItem: (k: string) => void values.delete(k),
    },
  };
  try {
    assert.equal(actingFor(), null);
    assert.equal(companyHeaderFor("GET", "/api/v1/ifpe/cuenta"), null);
    startActingFor({ personId: PERSON, companyId: COMPANY, companyName: " Dorado Comercial, S.A. de C.V. " });
    assert.deepEqual(actingFor(PERSON), { personId: PERSON, companyId: COMPANY, companyName: "Dorado Comercial, S.A. de C.V." });
    assert.equal(actingFor("b0000000-0000-4000-8000-00000000000b"), null, "someone else signed in");
    assert.equal(companyHeaderFor("GET", "/api/v1/ifpe/cuenta"), COMPANY);
    // Fail closed: a call never made for a company still carries the header, and the backend refuses it
    // (403) instead of reading or moving the person's own vault.
    assert.equal(companyHeaderFor("POST", "/api/v1/market/orders"), COMPANY);
    assert.equal(companyHeaderFor("GET", "/api/v1/kyc/beneficiarios"), COMPANY);
    // The person's own session never does; nor does a call with no session.
    assert.equal(companyHeaderFor("POST", "/api/v1/auth/step-up"), null);
    assert.equal(companyHeaderFor("GET", "/api/v1/auth/sessions?limite=5"), null);
    assert.equal(companyHeaderFor("GET", "/api/v1/yo"), null);
    assert.equal(companyHeaderFor("GET", "/api/v1/legal/contratos", false), null);
    assert.equal(personOwnCall("/api/v1/authority"), false, "only /auth and what is under it");
    stopActingFor();
    assert.equal(actingFor(), null);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
  for (const raw of [
    null,
    "no es json",
    "[]",
    JSON.stringify({ personId: PERSON, companyId: PERSON, companyName: "X" }),
    JSON.stringify({ personId: "1", companyId: COMPANY, companyName: "X" }),
    JSON.stringify({ personId: PERSON, companyId: COMPANY, companyName: "  " }),
  ]) {
    assert.equal(parseActingFor(raw), null, String(raw));
  }
});

test("an operator's limits read as a sentence; others have none", () => {
  assert.equal(
    limitsLabel({ limite_operacion: "1000.00", limite_diario: "1500.00" }),
    "Up to MXN 1000.00 per operation and MXN 1500.00 per day",
  );
  assert.equal(limitsLabel({ limite_operacion: null, limite_diario: null }), null);
});
