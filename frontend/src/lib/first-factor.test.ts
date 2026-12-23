/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import { emailProof, formatEmailCode, isEmailCode, parseEmailCodeSent } from "./first-factor.ts";

test("the server's answer: a code sent, none needed, or nothing readable", () => {
  const sent = { required: true, email_token: "a.b.c", sent_to: "a•••@example.mx", expires_at: "2030-01-01T00:00:00Z" };
  assert.deepEqual(parseEmailCodeSent(sent), { token: "a.b.c", sentTo: "a•••@example.mx", demoCode: null });
  assert.deepEqual(parseEmailCodeSent({ ...sent, demo_code: "7K3M-Q9XA" }), {
    token: "a.b.c",
    sentTo: "a•••@example.mx",
    demoCode: "7K3M-Q9XA",
  });
  assert.equal(parseEmailCodeSent({ required: false }), "not-needed");
  // Never "not needed" by accident.
  for (const bad of [null, {}, { ...sent, required: "true" }, { ...sent, email_token: 1 }, { required: true }]) {
    assert.equal(parseEmailCodeSent(bad), null);
  }
});

test("a code reads the same however it is typed", () => {
  assert.equal(formatEmailCode("7k3m q9xa"), "7K3M-Q9XA");
  assert.equal(formatEmailCode("oil0-"), "0110");
  assert.equal(formatEmailCode("7K3M-Q9XA-EXTRA"), "7K3M-Q9XA");
  assert.ok(isEmailCode("7k3mq9xa"));
  assert.ok(!isEmailCode("7K3M-Q9X"));
  assert.deepEqual(emailProof({ token: "t", sentTo: "x", demoCode: null }, "7k3mq9xa"), {
    email_token: "t",
    email_code: "7K3M-Q9XA",
  });
});
