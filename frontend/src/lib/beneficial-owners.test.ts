import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EMPTY_OWNER,
  checkOwner,
  checkReason,
  ownerSummary,
  registrantLabel,
  type OwnerDraft,
} from "./beneficial-owners.ts";
import { curpCheckDigit } from "./kyc.ts";

const CURP = `PUSR800101MDFRCS0${curpCheckDigit("PUSR800101MDFRCS0")}`;

function draft(overrides: Partial<OwnerDraft> = {}): OwnerDraft {
  return { ...EMPTY_OWNER, fullName: "  Rosa   Prueba Socia ", curp: CURP.toLowerCase(), percent: "60", documentNumber: " idmex-123 ", ...overrides };
}

test("a valid draft becomes the backend's request, normalized", () => {
  const { errors, input } = checkOwner(draft(), "0.00");
  assert.deepEqual(errors, {});
  assert.deepEqual(input, {
    nombre_completo: "Rosa Prueba Socia",
    curp: CURP,
    rfc: null,
    nacionalidad: "MX",
    tipo_participacion: "DIRECTA",
    porcentaje_participacion: "60",
    mecanismo_control: "PROPIEDAD",
    descripcion_control: null,
    documento_tipo: "INE",
    documento_numero: "IDMEX-123",
  });
  // A foreigner without a CURP, with a passport; a board appointer with 0%.
  assert.ok(checkOwner(draft({ curp: "", nationality: "us", documentType: "PASAPORTE" }), "0").input);
  assert.ok(checkOwner(draft({ percent: "0", mechanism: "DESIGNACION_ADMINISTRACION" }), "100.00").input);
});

test("what the table refuses, the form says first", () => {
  const cases: [Partial<OwnerDraft>, string][] = [
    [{ fullName: "Ro" }, "fullName"],
    [{ curp: "" }, "curp"],
    [{ curp: `${CURP.slice(0, 17)}${CURP.endsWith("1") ? "2" : "1"}` }, "curp"],
    [{ rfc: "PUSR800101XX" }, "rfc"],
    [{ nationality: "MEX" }, "nationality"],
    [{ percent: "100.01" }, "percent"],
    [{ percent: "10.125" }, "percent"],
    [{ percent: "-1" }, "percent"],
    [{ percent: "0" }, "percent"],
    [{ mechanism: "OTRO", description: "" }, "description"],
    [{ documentNumber: "12 34" }, "documentNumber"],
  ];
  for (const [change, field] of cases) {
    const { errors, input } = checkOwner(draft(change), "0");
    assert.equal(input, null, JSON.stringify(change));
    assert.ok(errors[field as keyof typeof errors], `${field}: ${JSON.stringify(errors)}`);
  }
});

test("the ownership declared never goes over 100%", () => {
  assert.ok(checkOwner(draft({ percent: "40" }), "60.00").input);
  const over = checkOwner(draft({ percent: "40.01" }), "60.00");
  assert.equal(over.input, null);
  assert.match(over.errors.percent ?? "", /queda como máximo 40\.00%/);
});

test("a removal needs its reason; rows read plainly", () => {
  assert.ok(checkReason("Ok"));
  assert.equal(checkReason("Sold their stake"), null);
  assert.equal(
    ownerSummary({ porcentaje_participacion: "60.00", mecanismo_control: "PROPIEDAD", tipo_participacion: "DIRECTA" }),
    "60.00%, titularidad del capital (directa)",
  );
  assert.equal(registrantLabel({ tipo: "EMPRESA", email: null }), "la empresa");
  assert.equal(registrantLabel({ tipo: "PERSONA", email: "rosa@example.mx" }), "rosa@example.mx");
  assert.equal(registrantLabel({ tipo: "MESA", email: null }), "nuestra mesa de KYC");
});
