/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canonicalRecoveryCode,
  formatRecoveryInput,
  isRecoveryCode,
  isRunningLow,
  parseRecoveryCodes,
  parseRecoveryStatus,
  recoveryCodesFile,
  recoveryCodesFileName,
  remainingLabel,
} from "./recovery-codes.ts";

const CODES = [
  "7K3M-Q9XA-2B8C-PD4F",
  "0000-1111-2222-3333",
  "ABCD-EFGH-JKMN-PQRS",
  "TVWX-YZ01-2345-6789",
  "8D2F-6H4J-0K9M-1N7P",
  "QRST-VWXY-Z012-3456",
  "M3N4-P5Q6-R7S8-T9V0",
  "W1X2-Y3Z4-5678-9ABC",
];

test("a code as typed: lower case, spaces, and I, L or O for 1 and 0", () => {
  assert.equal(canonicalRecoveryCode("7K3M-Q9XA-2B8C-PD4F"), "7K3MQ9XA2B8CPD4F");
  assert.equal(canonicalRecoveryCode(" 7k3m q9xa 2b8c pd4f "), "7K3MQ9XA2B8CPD4F");
  assert.equal(canonicalRecoveryCode("IL0O-0000-0000-0000"), "1100000000000000");
  assert.equal(canonicalRecoveryCode("7K3M-Q9XA-2B8C-PD4"), null, "15 characters");
  assert.equal(canonicalRecoveryCode("7K3M-Q9XA-2B8C-PD4U"), null, "U is not in the alphabet");
  assert.equal(canonicalRecoveryCode("7K3M-Q9XA-2B8C-PD4F-0"), null);
  assert.equal(isRecoveryCode("7k3mq9xa2b8cpd4f"), true);
  assert.equal(isRecoveryCode(""), false);
});

test("the field groups what is typed in fours", () => {
  assert.equal(formatRecoveryInput("7k3m"), "7K3M");
  assert.equal(formatRecoveryInput("7k3mq"), "7K3M-Q");
  assert.equal(formatRecoveryInput("7K3M-Q9XA 2B8C pd4f"), "7K3M-Q9XA-2B8C-PD4F");
  assert.equal(formatRecoveryInput("7K3M-Q9XA-2B8C-PD4F-EXTRA"), "7K3M-Q9XA-2B8C-PD4F", "at most 16 characters");
  assert.equal(formatRecoveryInput("€#!"), "");
});

test("the status: how many are left of the current set", () => {
  assert.deepEqual(parseRecoveryStatus({ total: 8, remaining: 0, generated_at: null }), {
    total: 8,
    remaining: 0,
    generatedAt: null,
  });
  const status = parseRecoveryStatus({ total: 8, remaining: 2, generated_at: "2026-11-30T15:00:00.5Z" });
  assert.ok(status);
  assert.equal(remainingLabel(status), "2 of 8 left");
  assert.equal(isRunningLow(status), true);
  assert.equal(remainingLabel({ total: 8, remaining: 0, generatedAt: "2026-11-30T15:00:00Z" }), "All used");
  assert.equal(remainingLabel({ total: 8, remaining: 0, generatedAt: null }), "None yet");
  assert.equal(isRunningLow({ total: 8, remaining: 0, generatedAt: null }), false);
  for (const bad of [
    null,
    { total: 8, remaining: 9, generated_at: "2026-11-30T15:00:00Z" },
    { total: 8, remaining: 3, generated_at: null },
    { total: 0, remaining: 0, generated_at: null },
    { total: 8, remaining: 1.5, generated_at: "2026-11-30T15:00:00Z" },
    { total: 8, remaining: 1, generated_at: "today" },
  ]) {
    assert.equal(parseRecoveryStatus(bad), null, JSON.stringify(bad));
  }
});

test("a new set: eight distinct codes, all unused", () => {
  const body = { codes: CODES, total: 8, remaining: 8, generated_at: "2026-11-30T15:00:00Z" };
  assert.deepEqual(parseRecoveryCodes(body)?.codes, CODES);
  for (const bad of [
    { ...body, codes: CODES.slice(0, 7) },
    { ...body, codes: [...CODES.slice(0, 7), CODES[0]] },
    { ...body, codes: [...CODES.slice(0, 7), "7k3m-q9xa-2b8c-pd4f"] },
    { ...body, codes: [...CODES.slice(0, 7), "7K3MQ9XA2B8CPD4F"] },
    { ...body, remaining: 7 },
    { ...body, generated_at: null },
  ]) {
    assert.equal(parseRecoveryCodes(bad), null, JSON.stringify(bad));
  }
});

test("the saved file says what the codes are for, one per line", () => {
  const file = recoveryCodesFile(CODES, "2026-11-30T15:00:00Z", "ana@example.mx");
  assert.match(
    file,
    /^Synthetic Capital — recovery codes\nAccount: ana@example\.mx\nGenerated: 2026-11-30T15:00:00\.000Z\n/,
  );
  assert.match(file, /Each code works once/);
  assert.match(file, / 1\. 7K3M-Q9XA-2B8C-PD4F\n/);
  assert.match(file, / 8\. W1X2-Y3Z4-5678-9ABC\n$/);
  assert.doesNotMatch(recoveryCodesFile(CODES, "2026-11-30T15:00:00Z", null), /Account:/);
  assert.equal(recoveryCodesFileName("2026-11-30T15:00:00Z"), "synthetic-capital-recovery-codes-2026-11-30.txt");
});
