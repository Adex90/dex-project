/**
 * Logic of the gold custody tab (src/lib/gold-custody.ts). The API and the
 * database have the final word (backend/tests/fideicomisos.rs).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { inventoryHash } from "./gold-reserve.ts";
import {
  approveRequestCheck,
  inventoryFields,
  parseAttestation,
  parseBars,
  parseBatch,
  requestCount,
  splitRequests,
  trustKind,
} from "./gold-custody.ts";
import type { CustodyBar, CustodyRequest } from "../types/gold-custody.ts";

const LINE = "AB1001; Refinadora Uno; 999.9; 1000.125; Vault 1, shelf 2";
const HASH = "ab".repeat(32);

function problem(r: { ok: boolean; error?: string }): string {
  assert.equal(r.ok, false);
  return r.error!;
}

test("reads a pasted list, with semicolons or tabs", () => {
  const expected = {
    numero_serie: "AB1001",
    refinador: "Refinadora Uno",
    ley: "999.9",
    peso_fino_mg: "1000.125",
    ubicacion_boveda: "Vault 1, shelf 2",
  };
  assert.deepEqual(parseBars(`\n${LINE}\r\n\n`), { ok: true, value: [expected] });
  assert.deepEqual(parseBars(LINE.replaceAll("; ", "\t")), { ok: true, value: [expected] });
});

test("names the line that is wrong", () => {
  const cases: [string, RegExp][] = [
    ["", /at least one/],
    ["AB1001; Uno; 999.9; 10", /Line 1: expected 5 fields/],
    [LINE.replace("AB1001", "ab1001"), /serial number/],
    [LINE.replace("Refinadora Uno", "Uno|Dos"), /refiner/],
    [LINE.replace("999.9", "995.0"), /999\.9/],
    [LINE.replace("1000.125", "1,000.125"), /thousands separators/],
    [LINE.replace("1000.125", "0"), /fine weight/],
    [LINE.replace("1000.125", "1.0001"), /fine weight/],
    [LINE.replace("Vault 1, shelf 2", ""), /vault location/],
    [`${LINE}\n${LINE.replace("Refinadora Uno", "REFINADORA  uno")}`, /Line 2: AB1001 is repeated/],
    [Array.from({ length: 201 }, (_, i) => LINE.replace("AB1001", `AB${i + 10}`)).join("\n"), /at most 200/],
  ];
  for (const [text, expected] of cases) assert.match(problem(parseBars(text)), expected);
});

test("a batch must add up to the fiduciary's totals", () => {
  const text = `${LINE}\n${LINE.replace("AB1001", "AB1002")}`;
  const ok = parseBatch({ text, count: "2", weightMg: "2000.25", hash: "" });
  assert.ok(ok.ok);
  assert.equal(ok.value.hash_inventario, null);
  assert.match(problem(parseBatch({ text, count: "3", weightMg: "2000.25", hash: "" })), /has 2 bars/);
  assert.match(problem(parseBatch({ text, count: "2", weightMg: "2000.249", hash: "" })), /adds up to 2000\.250 mg/);
  assert.match(problem(parseBatch({ text, count: "2", weightMg: "2000.25", hash: "xyz" })), /64 hexadecimal/);
});

test("an attestation needs its date, totals and the signed document's hash", () => {
  const form = { date: "2026-01-31", count: "2", weightMg: "2000.25", hash: "", documentHash: HASH, reference: " C 1 " };
  const ok = parseAttestation(form);
  assert.ok(ok.ok);
  assert.equal(ok.value.referencia_documento, "C 1");
  for (const [change, expected] of [
    [{ date: "" }, /date/],
    [{ count: "" }, /how many bars/],
    [{ documentHash: "ab" }, /SHA-256/],
    [{ reference: " " }, /reference/],
  ] as const) {
    assert.match(problem(parseAttestation({ ...form, ...change })), expected);
  }
});

test("only the bars in custody enter the trust's hash", async () => {
  const bar = (numero_serie: string, estado: CustodyBar["estado"]) =>
    ({
      refinador: "Refinadora Uno",
      numero_serie,
      ley: "999.9",
      peso_fino_mg: "1000.00000000",
      es_demostracion: false,
      estado,
    }) as CustodyBar;
  const trust = { institucion_fiduciaria: "Fiduciaria", folio_fideicomiso: "FID-1" };
  const both = inventoryFields(trust, [bar("AB1001", "EN_CUSTODIA"), bar("AB1002", "RETIRADO")]);
  assert.equal(await inventoryHash(both), await inventoryHash(inventoryFields(trust, [bar("AB1001", "EN_CUSTODIA")])));
  assert.equal(both.length, 1);
});

test("a demo trust is never labelled live", () => {
  for (const en_uso of [true, false]) {
    for (const activo of [true, false]) {
      const kind = trustKind({ es_demostracion: true, en_uso, activo });
      assert.match(kind.label, /^Demo/);
      assert.equal(kind.tone, "warning");
    }
  }
  assert.equal(trustKind({ es_demostracion: false, en_uso: true, activo: true }).label, "Live");
});

test("requests: the oldest waiting one first, and the check names what gets registered", () => {
  const request = (id: string, estado: CustodyRequest["estado"], creada_en: string) =>
    ({
      id,
      estado,
      creada_en,
      tipo: "ALTA_LINGOTES",
      lingotes: [{ numero_serie: "AB1001" }],
      constancia: null,
      institucion_fiduciaria: "Fiduciaria",
      folio_fideicomiso: "FID-1",
    }) as unknown as CustodyRequest;
  const rows = [request("b", "PENDIENTE", "2026-12-02"), request("x", "EJECUTADA", "2026-12-03"), request("a", "PENDIENTE", "2026-12-01")];
  const { waiting, decided } = splitRequests(rows);
  assert.deepEqual([waiting.map((r) => r.id), decided.map((r) => r.id)], [["a", "b"], ["x"]]);
  const check = approveRequestCheck(rows[0]!);
  assert.equal(check.action, "Approve: new bars (1 bar)");
  assert.equal(check.detail, "Fiduciaria, FID-1");
  assert.equal(requestCount({ lingotes: [], constancia: { num_lingotes: 3 } as CustodyRequest["constancia"] }), "3 bars");
});
