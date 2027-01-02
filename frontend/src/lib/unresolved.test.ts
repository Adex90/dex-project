/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import { mayHaveRun, settles, UnreadableAnswer } from "./unresolved.ts";

const api = (status: number, code = `HTTP_${status}`) => Object.assign(new Error(code), { name: "ApiError", status, code });

test("a first attempt may have run when no readable answer says it did not", () => {
  for (const error of [
    new UnreadableAnswer("unreadable"),
    new TypeError("network error while reading the body"),
    api(0, "RED"),
    api(408),
    api(500, "ERROR_INTERNO"),
    api(502),
    api(503),
    api(504),
  ]) {
    assert.equal(mayHaveRun(error), true, error.message);
  }
});

test("a refusal, or an error raised before sending, did not run", () => {
  for (const error of [
    api(400, "VALIDACION"),
    api(401, "NO_AUTENTICADO"),
    api(403, "STEP_UP_REQUERIDO"),
    api(409, "FX_COTIZACION_VENCIDA"),
    api(422, "SALDO_INSUFICIENTE"),
    api(429),
    api(503, "SPEI_NO_DISPONIBLE"),
    new Error("the amount did not travel in the API's format"),
  ]) {
    assert.equal(mayHaveRun(error), false, error.message);
  }
});

test("a request sent again is settled only by the operation's own refusals", () => {
  assert.equal(settles(api(409, "FX_COTIZACION_VENCIDA")), true);
  assert.equal(settles(api(422, "SALDO_INSUFICIENTE")), true);
  // None of these says what happened the first time.
  for (const error of [
    api(0, "RED"),
    api(401, "NO_AUTENTICADO"),
    api(403, "STEP_UP_REQUERIDO"),
    api(404, "NO_ENCONTRADO"),
    api(409, "CLAVE_IDEMPOTENCIA_REUTILIZADA"),
    api(422, "CODIGO_MFA_INVALIDO"),
    api(429),
    api(500, "ERROR_INTERNO"),
    api(503, "SPEI_NO_DISPONIBLE"),
    new UnreadableAnswer("unreadable"),
    new Error("cancelled"),
  ]) {
    assert.equal(settles(error), false, error.message);
  }
});
