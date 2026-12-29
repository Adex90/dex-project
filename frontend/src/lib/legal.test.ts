import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import type { ContratoLegal, SignedAgreement } from "./api/types.ts";
import {
  acceptCheck,
  agreementStatuses,
  pendingAgreementsText,
  sha256Hex,
  signedPdfName,
  textMatchesDigest,
} from "./legal.ts";

const TEXTO = "CONTRATO DE LA CUENTA (TEXTO DE DEMOSTRACIÓN)\n\nCláusula única: ñandú.";

function contract(overrides: Partial<ContratoLegal> = {}): ContratoLegal {
  return {
    id: "c0000000-0000-4000-8000-000000000001",
    codigo: "IFPE_CUENTA",
    version: "2026-12",
    titulo: "Contrato de la cuenta",
    texto: TEXTO,
    hash_contenido: createHash("sha256").update(TEXTO, "utf8").digest("hex"),
    vigente_desde: "2026-12-01T06:00:00Z",
    es_demostracion: true,
    ...overrides,
  };
}

function signed(overrides: Partial<SignedAgreement> = {}): SignedAgreement {
  const c = contract();
  return {
    id: "a0000000-0000-4000-8000-000000000001",
    code: c.codigo,
    version: c.version,
    title: c.titulo,
    content_sha256: c.hash_contenido,
    effective_from: c.vigente_desde,
    demo: true,
    accepted_at: "2026-12-16T12:00:00Z",
    accepted_by: { kind: "CLIENT", email: null },
    ...overrides,
  };
}

test("the browser checks the text against its published SHA-256 (UTF-8)", async () => {
  assert.equal(await sha256Hex(TEXTO), createHash("sha256").update(TEXTO, "utf8").digest("hex"));
  assert.equal(await textMatchesDigest(contract()), true);
  assert.equal(await textMatchesDigest(contract({ texto: `${TEXTO} ` })), false);
});

test("each agreement in force shows whether this version was accepted", () => {
  const privacidad = contract({ id: "c2", codigo: "AVISO_PRIVACIDAD" });
  const nueva = contract({ version: "2027-01", hash_contenido: "f".repeat(64) });
  const lista = agreementStatuses([privacidad, contract()], [signed()]);
  assert.deepEqual(
    lista.map((s) => [s.contract.codigo, s.signed?.id ?? null]),
    [
      ["IFPE_CUENTA", "a0000000-0000-4000-8000-000000000001"],
      ["AVISO_PRIVACIDAD", null],
    ],
  );
  // A new version: the earlier acceptance shows, this one is pending.
  const [ifpe] = agreementStatuses([nueva], [signed()]);
  assert.equal(ifpe?.signed, null);
  assert.equal(ifpe?.earlier?.version, "2026-12");
});

test("the check and the file name say which agreement", () => {
  assert.deepEqual(acceptCheck(contract()), {
    action: "Accept: Electronic payment funds account",
    detail: "Version 2026-12",
    cancelled: "Not confirmed: the agreement was not accepted.",
  });
  assert.equal(signedPdfName(signed()), "synthetic-capital-ifpe_cuenta-2026-12.pdf");
});

test("the agreements notice shows only what blocks operating", () => {
  const pending = (codigo: "IFPE_CUENTA" | "FIDEICOMISO_ORO") => ({ contrato_id: codigo, codigo, version: "2026-12", titulo: "" });
  assert.equal(pendingAgreementsText({ exigidos: false, pendientes: [pending("IFPE_CUENTA")] }), null);
  assert.equal(pendingAgreementsText({ exigidos: true, pendientes: [] }), null);
  assert.match(pendingAgreementsText({ exigidos: true, pendientes: [pending("FIDEICOMISO_ORO")] })!, /agreement is still .*: Gold custody trust\./);
  assert.match(
    pendingAgreementsText({ exigidos: true, pendientes: [pending("IFPE_CUENTA"), pending("FIDEICOMISO_ORO")] })!,
    /2 agreements .*Electronic payment funds account, Gold custody trust\./,
  );
});
