/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import { institutionName } from "./banks.ts";
import { clabeDigits, clabeEntryProblem, clabeInstitution, formatClabe, isValidClabe } from "./clabe.ts";

// Banxico's worked example, also used by backend/src/spei/clabe.rs: the products mod 10
// add up to 61, so the check digit is (10 − 1) mod 10 = 9.
const BANXICO_EXAMPLE = "032180000118359719";

test("a CLABE with the right check digit is valid", () => {
  assert.equal(isValidClabe(BANXICO_EXAMPLE), true);
  // 0 as the check digit: the products add up to a multiple of 10.
  assert.equal(isValidClabe("000000000000000000"), true);
});

test("any other check digit is refused", () => {
  for (let d = 0; d <= 9; d++) {
    if (d === 9) continue;
    assert.equal(isValidClabe(`${BANXICO_EXAMPLE.slice(0, 17)}${d}`), false, `check digit ${d}`);
  }
});

test("a single mistyped digit is caught", () => {
  // Swap the account's last digit: 1 -> 2.
  assert.equal(isValidClabe("032180000118359729"), false);
});

test("wrong length, spaces and letters are refused", () => {
  assert.equal(isValidClabe(BANXICO_EXAMPLE.slice(0, 17)), false);
  assert.equal(isValidClabe(`${BANXICO_EXAMPLE}0`), false);
  assert.equal(isValidClabe("032 180 00011835971 9"), false);
  assert.equal(isValidClabe("03218000011835971X"), false);
  assert.equal(isValidClabe(""), false);
});

test("a CLABE is grouped as bank, plaza, account and check digit", () => {
  assert.equal(formatClabe(BANXICO_EXAMPLE), "032 180 00011835971 9");
});

test("a malformed value is shown unchanged, never reshaped", () => {
  assert.equal(formatClabe("12345"), "12345");
  assert.equal(formatClabe("032 180 00011835971 9"), "032 180 00011835971 9");
});

test("what was typed or pasted, as digits: the printed separators dropped", () => {
  assert.equal(clabeDigits("032 180 00011835971 9"), BANXICO_EXAMPLE);
  assert.equal(clabeDigits("032-180-00011835971-9"), BANXICO_EXAMPLE);
  assert.equal(clabeDigits("032.180.00011835971.9"), BANXICO_EXAMPLE);
  assert.equal(clabeDigits("  0321 "), "0321");
  assert.equal(clabeDigits(""), "");
});

test("a letter, or more than 18 digits, keeps what the field had", () => {
  assert.equal(clabeDigits("03218O000118359719"), null, "a letter O for a zero");
  assert.equal(clabeDigits(`${BANXICO_EXAMPLE}0`), null, "never cut short into another CLABE");
  assert.equal(clabeDigits("032/180"), null);
});

test("why the digits so far cannot be sent yet", () => {
  assert.equal(clabeEntryProblem(""), "empty");
  assert.equal(clabeEntryProblem("032"), "incomplete");
  assert.equal(clabeEntryProblem(BANXICO_EXAMPLE.slice(0, 17)), "incomplete");
  assert.equal(clabeEntryProblem("032180000118359729"), "check_digit");
  assert.equal(clabeEntryProblem(BANXICO_EXAMPLE), null);
});

test("the institution, from the first three digits as soon as they are typed", () => {
  assert.equal(clabeInstitution(""), null);
  assert.equal(clabeInstitution("01"), null);
  assert.deepEqual(clabeInstitution("012"), { code: "012", name: "BBVA México" });
  assert.deepEqual(clabeInstitution("638180"), { code: "638", name: "Nu México" });
  assert.deepEqual(
    clabeInstitution(BANXICO_EXAMPLE),
    { code: "032", name: null },
    "a code the catalog lacks still links",
  );
});

test("the catalog: three-digit SPEI codes, the banks and payment institutions retail clients use", () => {
  const known: Record<string, string> = {
    "002": "Banamex",
    "012": "BBVA México",
    "014": "Santander",
    "021": "HSBC",
    "072": "Banorte",
    "127": "Banco Azteca",
    "137": "BanCoppel",
    "646": "STP",
    "638": "Nu México",
    "722": "Mercado Pago",
    "728": "Spin by OXXO",
  };
  for (const [code, name] of Object.entries(known)) assert.equal(institutionName(code), name, code);
  assert.equal(institutionName("999"), null);
  assert.equal(institutionName("12"), null);
  assert.equal(institutionName("0012"), null);
  assert.equal(institutionName("abc"), null);
});
