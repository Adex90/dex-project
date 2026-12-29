import assert from "node:assert/strict";
import { test } from "node:test";

import { checkClaim, parseDepositClaimResult, parseDepositClaims } from "./deposit-claims.ts";

const TODAY = "2026-12-29";
const claim = {
  claim_id: "11111111-1111-4111-8111-111111111111",
  number: 1,
  tracking_key: "PERDIDO1",
  sent_on: "2026-12-20",
  amount: "900.50000000",
  sender_bank: "012",
  sender_bank_name: "BBVA México",
  status: "open",
  transfer_id: null,
  resolution_note: null,
  opened_at: "2026-12-21T10:00:00Z",
  closed_at: null,
};
const deposit = "22222222-2222-4222-8222-222222222222";

test("reads the claims the API lists", () => {
  assert.deepEqual(parseDepositClaims({ claims: [claim] }), [claim]);
  const found = {
    ...claim,
    status: "found",
    transfer_id: deposit,
    resolution_note: "Encontramos tu depósito.",
    closed_at: "2026-12-22T10:00:00Z",
  };
  assert.deepEqual(parseDepositClaims({ claims: [found, claim] }), [found, claim]);
});

test("refuses a claim that does not add up", () => {
  const bad: Record<string, unknown>[] = [
    { number: 0 },
    { status: "held" },
    { amount: "-1" },
    { sent_on: "yesterday" },
    { status: "found" }, // Without its deposit, its note or its date.
    { transfer_id: deposit }, // Found, but still open.
    { status: "not_found", closed_at: "2026-12-22T10:00:00Z" }, // Closed without saying why.
  ];
  for (const over of bad) assert.equal(parseDepositClaims({ claims: [{ ...claim, ...over }] }), null, JSON.stringify(over));
  assert.equal(parseDepositClaims({}), null);
});

test("an answer is either the deposit or the claim, never both", () => {
  assert.deepEqual(parseDepositClaimResult({ status: "not_found", transfer_id: null, claim }), {
    status: "not_found",
    transfer_id: null,
    claim,
  });
  assert.equal(parseDepositClaimResult({ status: "credited", transfer_id: deposit, claim: null })?.transfer_id, deposit);
  assert.equal(parseDepositClaimResult({ status: "credited", transfer_id: deposit, claim }), null);
  assert.equal(parseDepositClaimResult({ status: "not_found", transfer_id: null, claim: null }), null);
});

test("cleans what the client types", () => {
  const draft = { trackingKey: " perdido1 ", sentOn: "2026-12-20", amount: "$900.5", bank: "012 · BBVA México" };
  assert.deepEqual(checkClaim(draft, TODAY), {
    request: { tracking_key: "PERDIDO1", sent_on: "2026-12-20", amount: "900.50000000", sender_bank: "012" },
    errors: {},
  });
  // A bank the list does not have: its code is enough.
  assert.equal(checkClaim({ ...draft, bank: "999" }, TODAY).request?.sender_bank, "999");
});

test("says what to fix before sending", () => {
  const ok = { trackingKey: "PERDIDO1", sentOn: "2026-12-20", amount: "900.50", bank: "012" };
  const field = (over: Partial<typeof ok>) => Object.keys(checkClaim({ ...ok, ...over }, TODAY).errors);
  assert.deepEqual(field({ trackingKey: "ABC-1" }), ["trackingKey"]);
  assert.deepEqual(field({ trackingKey: "A".repeat(31) }), ["trackingKey"]);
  assert.deepEqual(field({ sentOn: "2026-12-30" }), ["sentOn"]);
  assert.deepEqual(field({ sentOn: "2026-09-29" }), ["sentOn"]);
  assert.deepEqual(field({ sentOn: "2026-09-30" }), []);
  assert.deepEqual(field({ amount: "1.005" }), ["amount"]);
  assert.deepEqual(field({ amount: "0" }), ["amount"]);
  assert.deepEqual(field({ bank: "BBVA" }), ["bank"]);
  assert.deepEqual(field({ bank: "0121" }), ["bank"]);
  assert.equal(checkClaim({ ...ok, bank: "" }, TODAY).request, null);
});
