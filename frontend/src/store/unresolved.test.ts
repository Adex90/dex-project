/** Run with: npm test */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { UnreadableAnswer } from "../lib/unresolved.ts";
import { useUnresolvedStore } from "./unresolved.ts";

const api = (status: number, code: string) => Object.assign(new Error(code), { name: "ApiError", status, code });
const attempt = { request: { idempotency_key: "k1", amount: "1000" }, summary: "$1,000.00 MXN → XAU" };
const store = () => useUnresolvedStore.getState();

beforeEach(() => useUnresolvedStore.setState({ held: {} }));

test("an unknown outcome keeps the exact request until something settles it", () => {
  assert.equal(store().failed("ana||gold", new UnreadableAnswer("x"), attempt), true);
  assert.deepEqual(store().held["ana||gold"], attempt);
  // Sent again: a lost session or a failure settles nothing.
  assert.equal(store().failed("ana||gold", api(401, "NO_AUTENTICADO"), attempt), true);
  assert.equal(store().failed("ana||gold", api(500, "ERROR_INTERNO"), attempt), true);
  // The operation's own refusal does: the server had not seen the key.
  assert.equal(store().failed("ana||gold", api(409, "ORO_COTIZACION_VENCIDA"), attempt), false);
  assert.equal(store().held["ana||gold"], undefined);
});

test("a first refusal keeps nothing, and a receipt releases what was held", () => {
  assert.equal(store().failed("ana||gold", api(422, "SALDO_INSUFICIENTE"), attempt), false);
  assert.deepEqual(store().held, {});
  store().failed("ana||gold", api(0, "RED"), attempt);
  store().failed("ana||fx", api(0, "RED"), attempt);
  store().release("ana||gold");
  assert.deepEqual(Object.keys(store().held), ["ana||fx"]);
});
