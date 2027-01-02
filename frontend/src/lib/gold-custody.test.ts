/**
 * Logic of the gold custody tab (src/lib/gold-custody.ts). The API and the
 * database have the final word (backend/tests/fideicomisos.rs).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { inventoryHash } from "./gold-reserve.ts";
import { inventoryFields, parseAttestation, parseBars, parseBatch, trustKind } from "./gold-custody.ts";
import type { CustodyBar } from "../types/gold-custody.ts";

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
    ["", /Pega al menos un lingote\./],
    ["AB1001; Uno; 999.9; 10", /Línea 1: se esperaban 5 campos \(serie; refinador; ley; peso fino/],
    [LINE.replace("AB1001", "ab1001"), /Línea 1: un número de serie tiene de 2 a 40 mayúsculas, dígitos o guio/],
    [LINE.replace("Refinadora Uno", "Uno|Dos"), /Línea 1: el refinador tiene de 1 a 120 caracteres, sin \| ni \\\./],
    [LINE.replace("999.9", "995.0"), /999\.9/],
    [LINE.replace("1000.125", "1,000.125"), /Línea 1: el peso fino va en miligramos, con hasta 3 decimales y sin se/],
    [LINE.replace("1000.125", "0"), /Línea 1: el peso fino va en miligramos, con hasta 3 decimales y sin se/],
    [LINE.replace("1000.125", "1.0001"), /Línea 1: el peso fino va en miligramos, con hasta 3 decimales y sin se/],
    [LINE.replace("Vault 1, shelf 2", ""), /Línea 1: la ubicación en bóveda tiene de 1 a 200 caracteres/],
    [`${LINE}\n${LINE.replace("Refinadora Uno", "REFINADORA  uno")}`, /Línea 2: AB1001 está repetido en la lista\./],
    [Array.from({ length: 201 }, (_, i) => LINE.replace("AB1001", `AB${i + 10}`)).join("\n"), /Un lote admite máximo 200 lingotes\./],
  ];
  for (const [text, expected] of cases) assert.match(problem(parseBars(text)), expected);
});

test("a batch must add up to the fiduciary's totals", () => {
  const text = `${LINE}\n${LINE.replace("AB1001", "AB1002")}`;
  const ok = parseBatch({ text, count: "2", weightMg: "2000.25", hash: "" });
  assert.ok(ok.ok);
  assert.equal(ok.value.hash_inventario, null);
  assert.match(problem(parseBatch({ text, count: "3", weightMg: "2000.25", hash: "" })), /La lista tiene 2 lingotes; el documento declara 3\./);
  assert.match(problem(parseBatch({ text, count: "2", weightMg: "2000.249", hash: "" })), /La lista suma 2000\.250 mg; el documento declara 2000\.249 mg\./);
  assert.match(problem(parseBatch({ text, count: "2", weightMg: "2000.25", hash: "xyz" })), /El hash del inventario tiene 64 dígitos hexadecimales\./);
});

test("an attestation needs its date, totals and the signed document's hash", () => {
  const form = { date: "2026-01-31", count: "2", weightMg: "2000.25", hash: "", documentHash: HASH, reference: " C 1 " };
  const ok = parseAttestation(form);
  assert.ok(ok.ok);
  assert.equal(ok.value.referencia_documento, "C 1");
  for (const [change, expected] of [
    [{ date: "" }, /Escribe la fecha de la constancia\./],
    [{ count: "" }, /Escribe cuántos lingotes declara el documento del fiduciario\./],
    [{ documentHash: "ab" }, /SHA-256/],
    [{ reference: " " }, /La referencia del documento tiene de 1 a 120 caracteres, sin \| ni \\\./],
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
  assert.equal(trustKind({ es_demostracion: false, en_uso: true, activo: true }).label, "Real");
});
