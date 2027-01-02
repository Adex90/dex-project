/**
 * SPEI payments entered by hand (src/lib/captured-payments.ts). Who may
 * approve is the database's rule (migration 0041); these tests pin the console to it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { PagoCapturado } from "../types/operations.ts";
import {
  EMPTY_CAPTURE,
  captureActions,
  captureSummary,
  duplicateOf,
  parseCapture,
  reasonProblem,
  type CaptureForm,
} from "./captured-payments.ts";

const FORM: CaptureForm = {
  ...EMPTY_CAPTURE,
  clabe: "646 180 15700000001 7",
  amount: "1,500.50",
  bank: "40012",
  date: "2026-12-30",
  trackingKey: " mban01real ",
  concept: "  ",
};
const EARLIER = "7d000000-0000-4000-8000-000000000001";

test("the form becomes the API's request", () => {
  assert.deepEqual(parseCapture(FORM, null), {
    ok: true,
    value: {
      clabe: "646180157000000017",
      monto: "1500.50000000",
      banco_emisor: "40012",
      fecha_operacion: "2026-12-30",
      clave_rastreo: "MBAN01REAL",
      concepto: null,
    },
  });
});

test("each mistake is named before anything is sent", () => {
  const wrong: Partial<CaptureForm>[] = [
    { clabe: "646180157000000018" },
    { clabe: "" },
    { amount: "0" },
    { amount: "10.001" },
    { bank: "012" },
    { date: "" },
    { trackingKey: "CON GUION-1" },
    { trackingKey: "A".repeat(31) },
  ];
  const errors = wrong.map((change) => {
    const parsed = parseCapture({ ...FORM, ...change }, null);
    assert.equal(parsed.ok, false, JSON.stringify(change));
    return parsed.ok ? "" : parsed.error;
  });
  assert.ok(errors.every((e) => e.length > 10));
});

test("a possible duplicate needs a reason, and names the earlier payment", () => {
  assert.equal(
    duplicateOf(`ya se abonó un pago (…); si es un pago distinto, captúrelo con distinto_de=${EARLIER} y un motivo`),
    EARLIER,
  );
  assert.equal(duplicateOf("otra cosa"), null);
  assert.equal(parseCapture(FORM, EARLIER).ok, false);
  const parsed = parseCapture({ ...FORM, reason: " nómina semanal " }, EARLIER);
  assert.ok(parsed.ok);
  assert.deepEqual([parsed.value.distinto_de, parsed.value.motivo], [EARLIER, "nómina semanal"]);
  assert.notEqual(reasonProblem("no"), null);
  assert.notEqual(reasonProblem("x".repeat(201)), null);
});

test("whoever entered a payment never gets to approve it", () => {
  const row = (r: Partial<PagoCapturado>) => ({ estado: "PENDIENTE", propia: false, ya_registrado: false, ...r }) as PagoCapturado;
  assert.deepEqual(captureActions(row({ propia: true })), { cancel: true, approve: false, reject: false });
  assert.deepEqual(captureActions(row({})), { cancel: false, approve: true, reject: true });
  // The provider reported it meanwhile: only rejecting makes sense.
  assert.deepEqual(captureActions(row({ ya_registrado: true })), { cancel: false, approve: false, reject: true });
  for (const estado of ["APROBADA", "RECHAZADA", "CANCELADA"] as const)
    for (const propia of [true, false])
      assert.deepEqual(captureActions(row({ estado, propia })), { cancel: false, approve: false, reject: false });
  assert.deepEqual(captureSummary([row({}), row({ propia: true }), row({ estado: "APROBADA" })]), { pending: 2, mine: 1 });
});
