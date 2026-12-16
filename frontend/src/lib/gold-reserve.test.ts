/**
 * The bars behind the gold (migration 0036). The expected hashes were produced
 * by an independent Python implementation of the spec; backend/src/reserva.rs
 * and tests/db/0036_fideicomiso_oro_y_b2b.sql assert the reference vector.
 *
 * Run with: npm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { InventarioCorte, LingoteCorteVista } from "./api/types.ts";
import { auditInventory, barFields, inCanonicalOrder, inventoryHash, payload } from "./gold-reserve.ts";
import type { GoldAnchor } from "./proof-verdict.ts";

const AB1001: LingoteCorteVista = {
  indice: 0,
  institucion_fiduciaria: "Fiduciaria Ejemplo",
  folio_fideicomiso: "F/1234",
  refinador: "Refinadora Uno",
  numero_serie: "AB1001",
  ley: "999.9",
  peso_fino_mg: "1000000.00000000",
  es_demostracion: false,
};
const REFERENCE = "fca490bd104789740891b76d480c4313db6c9b59cbca5954466aedc89c4c1c78";

test("a bar and a one-bar inventory are the reference vectors (the same in Rust and SQL)", async () => {
  assert.equal(
    payload(barFields(AB1001)),
    "18:Fiduciaria Ejemplo|6:F/1234|14:Refinadora Uno|6:AB1001|5:999.9|16:1000000.00000000|8:CUSTODIA",
  );
  for (const engine of ["webcrypto", "js"] as const) {
    assert.equal(await inventoryHash([AB1001], engine), REFERENCE, engine);
  }
  // The weight and the fineness are written at their scale, however they arrive.
  assert.equal(await inventoryHash([{ ...AB1001, peso_fino_mg: "1000000", ley: "999.90" }]), REFERENCE);
  // A demo bar is not the same bar; the empty inventory has its own hash.
  assert.notEqual(await inventoryHash([{ ...AB1001, es_demostracion: true }]), REFERENCE);
  assert.equal(await inventoryHash([]), "2ac9c29ec1bc54b98893498ca61005625d692c9d867da3fd3e26eb70b3a893fb");
  // A weight beyond 8 decimals is refused, not rounded.
  await assert.rejects(inventoryHash([{ ...AB1001, peso_fino_mg: "1.000000001" }]), /invalid fine weight/);
});

test("field lengths are UTF-8 bytes, not characters", async () => {
  const other: LingoteCorteVista = {
    ...AB1001,
    indice: 1,
    refinador: "Refinería Ñandú",
    numero_serie: "ZX9",
    peso_fino_mg: "12.345",
    es_demostracion: true,
  };
  assert.equal(payload([other.refinador]), "18:Refinería Ñandú");
  assert.equal(barFields(other)[5], "12.34500000");
  assert.equal(
    await inventoryHash([AB1001, other]),
    "a4fced8e8df61186904e5dfb63b97608894ac8efadc31d92c5a03973a2a53fc8",
  );
});

test("the canonical order is folio, refiner and serial number, byte by byte, with no bar twice", () => {
  const bar = (folio: string, refiner: string, serial: string) => ({
    ...AB1001,
    folio_fideicomiso: folio,
    refinador: refiner,
    numero_serie: serial,
  });
  const a = bar("F/1234", "Refinadora Uno", "AB1001");
  const b = bar("F/1234", "Refinadora Uno", "AB1002");
  const c = bar("F/5678", "Refinadora Dos", "AA0001");
  assert.ok(inCanonicalOrder([a, b, c]));
  assert.ok(!inCanonicalOrder([b, a]));
  assert.ok(!inCanonicalOrder([a, a]), "a bar twice is out of order");
  // Byte by byte, as COLLATE "C": upper case before lower case, and "z" before "í" (0xC3 0xAD).
  assert.ok(inCanonicalOrder([c, bar("f/0001", "Refinadora Uno", "AB1001")]));
  assert.ok(inCanonicalOrder([bar("F/1", "Refinz", "X1"), bar("F/1", "Refiní", "X1")]));
  assert.ok(!inCanonicalOrder([bar("F/1", "Refiní", "X1"), bar("F/1", "Refinz", "X1")]));
});

const CUT = "c0000000-0000-4000-8000-000000000001";
const BARS: LingoteCorteVista[] = [
  AB1001,
  { ...AB1001, indice: 1, numero_serie: "AB1002", peso_fino_mg: "500000.00000000" },
];

async function fixture(): Promise<{ inventory: InventarioCorte; gold: GoldAnchor; hash: string }> {
  const hash = await inventoryHash(BARS);
  const gold: GoldAnchor = {
    metal: "XAU",
    merkle_root: "9".repeat(64),
    num_hojas: 2,
    total_pasivo_mg: "1200000",
    total_reserva_mg: "1200000.00000000",
    num_lingotes: 2,
    total_lingotes_mg: "1500000.00000000",
    hash_inventario: hash,
    secuencia_ledger: 4,
    hash_ledger: "7".repeat(64),
  };
  const inventory: InventarioCorte = {
    corte_id: CUT,
    creado_en: "2026-12-15T10:00:00Z",
    hash_inventario: hash,
    num_lingotes: 2,
    total_lingotes_mg: "1500000.00000000",
    total_pasivo_mg: "1200000.00000000",
    total_reserva_mg: "1200000.00000000",
    fideicomisos: [
      {
        institucion_fiduciaria: "Fiduciaria Ejemplo",
        folio_fideicomiso: "F/1234",
        tipo_contrato: "ADMINISTRACION_Y_CUSTODIA",
        irrevocable: true,
        es_demostracion: false,
        num_lingotes: 2,
        lingotes_mg: "1500000.00000000",
        hash_inventario: hash,
        constancia: {
          fecha_constancia: "2026-12-01",
          num_lingotes: 2,
          peso_fino_total_mg: "1500000",
          hash_inventario: null,
          documento_sha256: "1".repeat(64),
          referencia_documento: "CONST-2026-12",
          registrada_en: "2026-12-02T09:00:00Z",
        },
        constancia_coincide: true,
      },
    ],
    lingotes: structuredClone(BARS),
  };
  return { inventory, gold, hash };
}

test("an honest list of bars verifies: its hash, count and weight are the snapshot's, and they back the gold", async () => {
  const { inventory, gold, hash } = await fixture();
  const audit = await auditInventory(inventory, CUT, gold);
  assert.deepEqual(audit.issues, []);
  assert.ok(audit.ok && !audit.demo);
  assert.deepEqual([audit.hash, audit.bars, audit.weightMg], [hash, 2, "1500000.00000000"]);
  assert.deepEqual(
    audit.trusts.map((t) => [t.folio, t.bars, t.weightMg, t.matchesList, t.attestation]),
    [["F/1234", 2, "1500000.00000000", true, "matches"]],
  );
});

test("a bar missing, heavier, out of order or of no listed trust is caught", async () => {
  const { gold } = await fixture();
  const audit = async (change: (i: InventarioCorte) => void, g: GoldAnchor = gold, cut = CUT) => {
    const { inventory } = await fixture();
    change(inventory);
    return (await auditInventory(inventory, cut, g)).issues;
  };
  // A bar dropped from the list: what is left no longer covers the reserve either.
  assert.deepEqual(await audit((i) => i.lingotes.pop()), [
    "HASH_MISMATCH",
    "COUNT_MISMATCH",
    "WEIGHT_MISMATCH",
    "TRUSTS_MISMATCH",
    "BARS_SHORT",
  ]);
  assert.deepEqual(await audit((i) => (i.lingotes[1]!.peso_fino_mg = "500000.001")), [
    "HASH_MISMATCH",
    "WEIGHT_MISMATCH",
    "TRUSTS_MISMATCH",
  ]);
  assert.deepEqual(await audit((i) => i.lingotes.reverse()), ["HASH_MISMATCH", "ORDER_INVALID", "TRUSTS_MISMATCH"]);
  assert.deepEqual(await audit((i) => (i.lingotes[1]!.folio_fideicomiso = "F/9999")), [
    "HASH_MISMATCH",
    "TRUSTS_MISMATCH",
  ]);
  // The list of another snapshot, or with other totals.
  assert.deepEqual(await audit(() => undefined, gold, "c0000000-0000-4000-8000-000000000002"), ["TOTALS_MISMATCH"]);
  assert.deepEqual(await audit((i) => (i.total_pasivo_mg = "1199999")), ["TOTALS_MISMATCH"]);
  // The gold published as owed, held in trust and in bars must line up.
  assert.ok((await audit(() => undefined, { ...gold, total_reserva_mg: "1500000.001" })).includes("BARS_SHORT"));
  assert.ok((await audit(() => undefined, { ...gold, total_pasivo_mg: "1200000.001" })).includes("RESERVE_SHORT"));
});

test("an attestation is compared, never failed; a demo trust is flagged", async () => {
  const { inventory, gold, hash } = await fixture();
  const trust = inventory.fideicomisos[0]!;
  // An attestation dated before a new bar arrived differs: reported, not a failure.
  trust.constancia!.num_lingotes = 1;
  let audit = await auditInventory(inventory, CUT, gold);
  assert.deepEqual([audit.ok, audit.trusts[0]!.attestation], [true, "differs"]);
  // A hash the fiduciary states must be the recomputed one.
  trust.constancia!.num_lingotes = 2;
  trust.constancia!.hash_inventario = hash.toUpperCase();
  assert.equal((await auditInventory(inventory, CUT, gold)).trusts[0]!.attestation, "matches");
  trust.constancia!.hash_inventario = "0".repeat(64);
  assert.equal((await auditInventory(inventory, CUT, gold)).trusts[0]!.attestation, "differs");
  // No attestation yet.
  trust.constancia = null;
  assert.equal((await auditInventory(inventory, CUT, gold)).trusts[0]!.attestation, "none");
  // A demo trust: its bars do not exist.
  trust.es_demostracion = true;
  audit = await auditInventory(inventory, CUT, gold);
  assert.deepEqual([audit.ok, audit.demo, audit.trusts[0]!.demo], [true, true, true]);
});
