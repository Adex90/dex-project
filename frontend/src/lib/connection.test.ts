import assert from "node:assert/strict";
import test from "node:test";

import { connectionTrouble, onConnectionChange, setConnectionTrouble, troubleOf } from "./connection.ts";

test("each answer says what it can about the connection", () => {
  assert.equal(troubleOf(0, false, false), "offline");
  assert.equal(troubleOf(0, false, true), "unavailable");
  assert.equal(troubleOf(429, true, true), "limited");
  for (const status of [502, 503, 504]) assert.equal(troubleOf(status, false, true), "unavailable");
  // The API's own "gold is not trading" is an answer.
  assert.equal(troubleOf(503, true, true), null);
  assert.equal(troubleOf(500, true, true), undefined);
  for (const status of [200, 201, 401, 404, 422]) assert.equal(troubleOf(status, true, true), null);
});

test("listeners hear a change once, and not after leaving", () => {
  let heard = 0;
  const leave = onConnectionChange(() => heard++);
  setConnectionTrouble("limited");
  setConnectionTrouble("limited");
  assert.equal(connectionTrouble(), "limited");
  assert.equal(heard, 1);
  leave();
  setConnectionTrouble(null);
  assert.equal(heard, 1);
});
