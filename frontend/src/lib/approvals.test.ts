import assert from "node:assert/strict";
import { test } from "node:test";

import type { SolicitudPago } from "./api/types.ts";
import {
  amountNote,
  approvalCheck,
  decisionBlock,
  formatClabe,
  goldCeiling,
  paymentAmount,
  paymentDesk,
  paymentRecipient,
  personName,
  reasonProblem,
  splitPayments,
  submittedPayment,
  timeLeft,
} from "./approvals.ts";

const BASE = {
  id: "7a000000-0000-4000-8000-000000000001",
  huella: "a".repeat(64),
  monto_mxn: "1175.00",
  cuenta_vinculada: null,
  estado: "PENDIENTE",
  creada_por: { email: "ana@example.mx", nombre: "Ana Prueba" },
  creada_en: "2026-12-23T10:00:00Z",
  expira_en: "2026-12-24T10:00:00Z",
  decidida_por: null,
  cerrada_en: null,
  motivo: null,
  codigo_fallo: null,
  spei_outbound_id: null,
  transaccion_id: null,
  transferencia_oro_id: null,
  puede_decidir: true,
  puede_cancelar: false,
  es_propia: false,
} as const;

const SPEI: SolicitudPago = {
  ...BASE,
  tipo: "SPEI_TERCERO",
  carga: {
    clabe: "014180001111222239",
    beneficiario_nombre: "Proveedor Externo",
    beneficiario_rfc_curp: null,
    monto: "1500.00",
    concepto: "FACTURA 81",
    referencia_numerica: 81,
  },
};
const GOLD_PAYMENT: SolicitudPago = {
  ...BASE,
  tipo: "PAGO_ORO_SPEI",
  cuenta_vinculada: {
    id: "7b000000-0000-4000-8000-000000000001",
    bank_code: "012",
    bank_name: "BBVA México",
    clabe_last4: "7899",
    holder_name: "Dorado Comercial",
    linked_at: "2026-12-01T10:00:00Z",
    source: "demo",
  } as SolicitudPago["cuenta_vinculada"],
  carga: {
    clabe: "012180001234567899",
    cuenta_vinculada_id: "7b000000-0000-4000-8000-000000000001",
    beneficiario_nombre: null,
    beneficiario_rfc_curp: null,
    monto: "1000.00",
    concepto: "RETIRO",
    referencia_numerica: 1,
    oro_esperado_mg: "427.671",
    oro_maximo_mg: "429.809",
  },
};
const GOLD_TRANSFER: SolicitudPago = {
  ...BASE,
  tipo: "TRANSFERENCIA_ORO",
  carga: { clabe: "646180157000000059", oro_mg: "500.000", concepto: null },
};

test("a payment route's 202 is a request; a receipt or anything else is not", () => {
  assert.equal(submittedPayment({ aprobacion: SPEI })?.id, SPEI.id);
  for (const body of [null, "x", {}, { aprobacion: null }, { withdrawal: { id: "1" } }, { aprobacion: { ...SPEI, tipo: "OTRO" } }]) {
    assert.equal(submittedPayment(body), null);
  }
});

test("the exact amount, what it implies and who receives it", () => {
  assert.equal(paymentAmount(SPEI), "$1,500.00 MXN");
  assert.equal(amountNote(SPEI), null);
  assert.equal(paymentRecipient(SPEI), "Proveedor Externo");
  assert.equal(paymentAmount(GOLD_PAYMENT), "$1,000.00 MXN");
  assert.match(amountNote(GOLD_PAYMENT) ?? "", /about 427\.671 mg, never more than 429\.809 mg \(0\.5% above\).*submitted again at the current quote/);
  assert.match(paymentRecipient(GOLD_PAYMENT), /BBVA México .*7899, in the company's name/);
  assert.equal(paymentAmount(GOLD_TRANSFER), "500.000 mg of gold");
  assert.match(amountNote(GOLD_TRANSFER) ?? "", /\$1,175\.00 MXN/);
  assert.equal(formatClabe("014180001111222239"), "014 180 00111122223 9");
  assert.equal(personName({ email: "ana@example.mx", nombre: "Ana Prueba" }), "Ana Prueba");
  assert.equal(personName({ email: "ana@example.mx", nombre: " " }), "ana@example.mx");
});

test("the most gold a payment may sell is 0.5 % above what was shown, never a microgram more", () => {
  assert.equal(goldCeiling("427.671"), "429.809");
  assert.equal(goldCeiling("1000.000"), "1005.000");
  assert.equal(goldCeiling("0.001"), "0.001");
  assert.equal(goldCeiling("gold"), null);
});

test("only a person acting for a company submits its payments, never the company's own sign-in", () => {
  assert.equal(paymentDesk("FISICA", false), "own");
  assert.equal(paymentDesk("FISICA", true), "company");
  assert.equal(paymentDesk("MORAL", true), "company");
  assert.equal(paymentDesk("MORAL", false), "company-sign-in");
  assert.equal(paymentDesk(undefined, false), "own");
});

test("the time left, to the minute", () => {
  const at = (iso: string) => timeLeft("2026-12-24T10:00:00Z", Date.parse(iso));
  assert.equal(at("2026-12-23T10:00:00Z"), "Expires in 24 h 0 min");
  assert.equal(at("2026-12-24T09:56:30Z"), "Expires in 4 min");
  assert.equal(at("2026-12-24T10:00:00Z"), "Expired");
  assert.equal(timeLeft("not a date", 0), "Expired");
});

test("whoever submitted it never decides, and each viewer learns why", () => {
  assert.equal(decisionBlock({ puede_decidir: true, es_propia: false }, true), null);
  assert.match(decisionBlock({ puede_decidir: false, es_propia: true }, true) ?? "", /someone else/);
  assert.match(decisionBlock({ puede_decidir: false, es_propia: false }, true) ?? "", /Only a treasury admin/);
  assert.match(decisionBlock({ puede_decidir: false, es_propia: false }, false) ?? "", /their own sign-in/);
});

test("the check names the exact payment; a reason has 3 to 300 characters", () => {
  assert.deepEqual(approvalCheck(SPEI), {
    action: "Approve and pay $1,500.00 MXN",
    detail: "To Proveedor Externo, CLABE ending 2239",
    cancelled: "Not confirmed: nothing was paid and the payment is still waiting.",
  });
  assert.equal(reasonProblem(" No "), "Say why, in 3 to 300 characters.");
  assert.equal(reasonProblem("Not ours"), null);
  assert.notEqual(reasonProblem("x".repeat(301)), null);
});

test("waiting payments apart from decided ones", () => {
  const paid: SolicitudPago = { ...SPEI, estado: "EJECUTADA" };
  assert.deepEqual(splitPayments([SPEI, paid]), { waiting: [SPEI], decided: [paid] });
});
