/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  VERIFICATION_LABELS,
  accountLabel,
  bankName,
  isInFlight,
  legalName,
  linkingBlock,
  linkingBlockMessage,
  maskedClabe,
  nextAttemptAt,
  openVerifications,
  parseLinkReceipt,
  parseLinkedAccount,
  parseLinkedAccounts,
  parseRetiredAccount,
  parseVerification,
  verificationMessage,
  verificationTone,
  groupedClabe,
} from "./linked-accounts.ts";
import type {
  ClabeVerification,
  ClabeVerificationStatus,
  LinkedAccount,
  LinkedAccounts,
  LinkingLimits,
} from "../types/wealth.ts";

const TIP_OFF =
  /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/i;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const ACCOUNT: LinkedAccount = {
  id: id(1),
  bank_code: "012",
  bank_name: "BBVA México",
  clabe_last4: "1234",
  holder_name: "ANA PRUEBA SINTETICA",
  linked_at: "2026-12-08T18:00:00Z",
  source: "verified",
};

const STATUSES: ClabeVerificationStatus[] = ["sending", "verifying", "verified", "name_mismatch", "failed"];

/** A verification as the API answers it: finished ones carry their finish time, a verified one its account. */
function verification(
  n: number,
  status: ClabeVerificationStatus,
  requested_at = "2026-12-08T18:00:00Z",
): ClabeVerification {
  const done = status !== "sending" && status !== "verifying";
  return {
    id: id(100 + n),
    bank_code: "638",
    bank_name: "Nu México",
    clabe_last4: "4321",
    status,
    requested_at,
    completed_at: done ? "2026-12-08T18:01:00Z" : null,
    linked_account_id: status === "verified" ? id(1) : null,
  };
}

const LIMITS: LinkingLimits = { max_accounts: 3, attempts_per_day: 5, attempts_left: 4 };

function list(changes: Partial<LinkedAccounts> = {}): LinkedAccounts {
  return {
    accounts: [ACCOUNT],
    verifications: [verification(2, "verifying"), verification(1, "verified")],
    limits: LIMITS,
    linking_available: true,
    ...changes,
  };
}

test("parseLinkedAccounts: the accounts, the verifications and the limits as the API sends them", () => {
  assert.deepEqual(parseLinkedAccounts(list()), list());
  const demo = { ...ACCOUNT, bank_name: null, source: "demo" };
  assert.deepEqual(parseLinkedAccounts({ ...list(), accounts: [demo] })?.accounts, [demo]);
  assert.deepEqual(parseLinkedAccounts({ ...list(), accounts: [], verifications: [] }), {
    ...list(),
    accounts: [],
    verifications: [],
  });
  assert.equal(parseLinkedAccounts({ ...list(), linking_available: false })?.linking_available, false);
  // Every status the API answers.
  for (const status of STATUSES) {
    assert.equal(parseVerification(verification(9, status))?.status, status);
  }
});

test("parseLinkedAccounts: anything malformed is rejected whole", () => {
  const brokenAccounts = [
    { id: null },
    { bank_code: "12" },
    { bank_code: "0123" },
    { bank_name: "" },
    { clabe_last4: "123" },
    { clabe_last4: "12345" },
    { clabe_last4: 1234 },
    { holder_name: "" },
    { linked_at: "yesterday" },
    { source: "manual" },
    { source: undefined },
  ];
  for (const change of brokenAccounts) {
    assert.equal(
      parseLinkedAccounts({ ...list(), accounts: [{ ...ACCOUNT, ...change }] }),
      null,
      JSON.stringify(change),
    );
  }
  const brokenVerifications = [
    { status: "pending" },
    { status: "VERIFICADA" },
    { requested_at: "" },
    { completed_at: "not a time" },
    { linked_account_id: 7 },
    { bank_code: "ABC" },
    { clabe_last4: "" },
  ];
  for (const change of brokenVerifications) {
    const broken = { ...verification(2, "verifying"), ...change };
    assert.equal(parseLinkedAccounts({ ...list(), verifications: [broken] }), null, JSON.stringify(change));
  }
  const brokenLimits = [
    { max_accounts: 0 },
    { max_accounts: -1 },
    { max_accounts: 1.5 },
    { max_accounts: "3" },
    { attempts_per_day: 0 },
    { attempts_left: -1 },
    { attempts_left: 6 },
    { attempts_left: null },
  ];
  for (const change of brokenLimits) {
    assert.equal(parseLinkedAccounts({ ...list(), limits: { ...LIMITS, ...change } }), null, JSON.stringify(change));
  }
  assert.equal(parseLinkedAccounts({ ...list(), linking_available: "yes" }), null);
  assert.equal(parseLinkedAccounts({ accounts: [], verifications: [], limits: LIMITS }), null);
  assert.equal(parseLinkedAccounts({ ...list(), accounts: ACCOUNT }), null);
  assert.equal(parseLinkedAccounts({ ...list(), accounts: Array.from({ length: 21 }, () => ACCOUNT) }), null);
  assert.equal(
    parseLinkedAccounts({ ...list(), verifications: Array.from({ length: 51 }, (_, n) => verification(n, "failed")) }),
    null,
  );
  assert.equal(parseLinkedAccounts([ACCOUNT]), null);
  assert.equal(parseLinkedAccounts(null), null);
});

test("parseVerification: finished exactly when it has a finish time; an account only from a verified one", () => {
  // In flight, yet finished.
  assert.equal(parseVerification({ ...verification(1, "verifying"), completed_at: "2026-12-08T18:01:00Z" }), null);
  // Finished, without a finish time.
  for (const status of ["verified", "name_mismatch", "failed"] as const) {
    assert.equal(parseVerification({ ...verification(1, status), completed_at: null }), null, status);
  }
  // An account from a verification that did not link one.
  assert.equal(parseVerification({ ...verification(1, "name_mismatch"), linked_account_id: id(1) }), null);
  assert.equal(parseVerification({ ...verification(1, "sending"), linked_account_id: id(1) }), null);
  // A verified one without its account: the link answer, before the account shows.
  assert.equal(parseVerification({ ...verification(1, "verified"), linked_account_id: null })?.status, "verified");
});

test("parseLinkReceipt and parseRetiredAccount: wrapped, validated", () => {
  const receipt = { verification: verification(3, "sending") };
  assert.deepEqual(parseLinkReceipt(receipt), receipt);
  assert.equal(parseLinkReceipt(verification(3, "sending")), null, "the verification comes wrapped");
  assert.equal(parseLinkReceipt({ verification: { ...verification(3, "sending"), status: "queued" } }), null);
  const retired = { account: ACCOUNT, retired_at: "2026-12-08T19:00:00Z" };
  assert.deepEqual(parseRetiredAccount(retired), retired);
  assert.equal(parseRetiredAccount({ ...retired, retired_at: "soon" }), null);
  assert.equal(parseRetiredAccount({ ...retired, account: { ...ACCOUNT, source: "manual" } }), null);
  assert.equal(parseRetiredAccount(ACCOUNT), null);
  assert.deepEqual(parseLinkedAccount(ACCOUNT), ACCOUNT);
});

test("bankName, maskedClabe and accountLabel", () => {
  assert.equal(bankName(ACCOUNT), "BBVA México");
  // Without the API's name, the catalog's; without either, the code.
  assert.equal(bankName({ bank_code: "137", bank_name: null }), "BanCoppel");
  assert.equal(bankName({ bank_code: "999", bank_name: null }), "Banco 999");
  assert.equal(maskedClabe(ACCOUNT), "•••• 1234");
  assert.equal(accountLabel(ACCOUNT), "BBVA México •••• 1234");
  assert.equal(accountLabel({ bank_code: "722", bank_name: null, clabe_last4: "0042" }), "Mercado Pago •••• 0042");
});

test("legalName: the verified name, its parts trimmed and joined", () => {
  assert.equal(
    legalName({ nombre: "Ana", apellido_paterno: "Prueba", apellido_materno: "Sintética" }),
    "Ana Prueba Sintética",
  );
  assert.equal(
    legalName({ nombre: " Ana María ", apellido_paterno: "Prueba", apellido_materno: null }),
    "Ana María Prueba",
  );
  assert.equal(legalName({ nombre: "Ana", apellido_paterno: null, apellido_materno: "  " }), "Ana");
});

test("each status: a badge, a tone and a sentence", () => {
  assert.deepEqual(VERIFICATION_LABELS, {
    sending: "Enviando 1¢",
    verifying: "Verificando",
    verified: "Vinculada",
    name_mismatch: "No está a tu nombre",
    failed: "No verificada",
  });
  assert.deepEqual(
    STATUSES.map((s) => verificationTone(s)),
    ["progress", "progress", "success", "danger", "muted"],
  );
  for (const status of STATUSES) {
    const message = verificationMessage(status);
    assert.ok(message.length > 20, status);
    assert.doesNotMatch(`${VERIFICATION_LABELS[status]} ${message}`, TIP_OFF, status);
  }
  // Not in the client's name: it says so, and never whose it is.
  assert.match(verificationMessage("name_mismatch"), /no está a tu nombre/);
  assert.doesNotMatch(verificationMessage("name_mismatch"), /el titular es|pertenece a/i);
});

test("isInFlight and openVerifications: the rows worth showing", () => {
  assert.deepEqual(
    STATUSES.map((status) => isInFlight({ status })),
    [true, true, false, false, false],
  );
  const data = list({
    verifications: [
      verification(5, "sending"),
      verification(4, "failed"),
      verification(3, "verified"),
      verification(2, "name_mismatch"),
    ],
  });
  assert.deepEqual(
    openVerifications(data).map((v) => v.status),
    ["sending", "failed", "name_mismatch"],
  );
});

test("linkingBlock: unavailable, then the accounts cap (those in flight count), then the attempts", () => {
  // One linked and one in flight, of three: room for one more.
  assert.equal(linkingBlock(list()), null);
  assert.equal(linkingBlock(list({ linking_available: false })), "unavailable");
  assert.equal(linkingBlock(list({ limits: { ...LIMITS, max_accounts: 2 } })), "max_accounts");
  assert.equal(
    linkingBlock(list({ accounts: [ACCOUNT, { ...ACCOUNT, id: id(2) }], verifications: [verification(1, "failed")] })),
    null,
    "a failed verification takes no place",
  );
  assert.equal(linkingBlock(list({ limits: { ...LIMITS, attempts_left: 0 } })), "no_attempts");
  // The cap is the clearer reason when both apply.
  assert.equal(
    linkingBlock(list({ limits: { max_accounts: 2, attempts_per_day: 5, attempts_left: 0 } })),
    "max_accounts",
  );
  assert.equal(
    linkingBlock(list({ linking_available: false, limits: { ...LIMITS, attempts_left: 0 } })),
    "unavailable",
  );
});

test("nextAttemptAt: when the oldest of the last day's verifications turns a day old", () => {
  const now = Date.parse("2026-12-08T20:00:00Z");
  const verifications = [
    verification(6, "failed", "2026-12-08T18:00:00Z"),
    verification(5, "name_mismatch", "2026-12-08T16:00:00Z"),
    verification(4, "failed", "2026-12-08T14:00:00Z"),
    verification(3, "failed", "2026-12-08T12:00:00Z"),
    verification(2, "failed", "2026-12-08T10:00:00Z"),
    // More than a day old: it no longer counts.
    verification(1, "failed", "2026-12-07T10:00:00Z"),
  ];
  const spent = { ...LIMITS, attempts_left: 0 };
  assert.equal(nextAttemptAt({ verifications, limits: spent }, now), "2026-12-09T10:00:00.000Z");
  assert.equal(nextAttemptAt({ verifications, limits: LIMITS }, now), null, "one can start now");
  // The list does not show enough of the last day to say.
  assert.equal(nextAttemptAt({ verifications: verifications.slice(0, 3), limits: spent }, now), null);
  // More than the limit in the last day: the one that brings it back under the limit.
  const six = [verification(7, "failed", "2026-12-08T19:00:00Z"), ...verifications];
  assert.equal(nextAttemptAt({ verifications: six, limits: spent }, now), "2026-12-09T12:00:00.000Z");
});

test("linkingBlockMessage: what to do about each block, in neutral words", () => {
  const messages = [
    linkingBlockMessage("unavailable", LIMITS, null),
    linkingBlockMessage("max_accounts", LIMITS, null),
    linkingBlockMessage("no_attempts", LIMITS, "Dec 9, 04:00"),
    linkingBlockMessage("no_attempts", LIMITS, null),
  ];
  assert.match(messages[0] ?? "", /Por ahora no se puede vincular una cuenta bancaria nueva\. Tus cuentas /);
  assert.match(messages[1] ?? "", /Tienes el máximo de 3 cuentas vinculadas, contando las que se están ve/);
  assert.match(
    messages[2] ?? "",
    /Usaste las 5 verificaciones de cuenta permitidas en 24 horas\. Podrás v/,
  );
  assert.match(messages[3] ?? "", /Usaste las 5 verificaciones de cuenta permitidas en 24 horas\. Inténtal/);
  for (const message of messages) assert.doesNotMatch(message, TIP_OFF);
});

test("a CLABE shows grouped as bank, city, account and check digit, with only what is known", () => {
  assert.equal(groupedClabe({ bank_code: "012", clabe_last4: "1234" }), "012 ••• •••••••• 1234");
});
