import assert from "node:assert/strict";
import test from "node:test";

import { dropAllDrafts, dropDraft, keepDraft, readDraft } from "./drafts.ts";

test("a draft is kept by key until it is dropped, and signing out drops them all", () => {
  keepDraft("kyc:ana", { curp: "X" });
  keepDraft("withdraw:ana", "10.00");
  keepDraft("withdraw:beto", "5.00");
  assert.deepEqual(readDraft("kyc:ana"), { curp: "X" });
  assert.equal(readDraft("kyc:beto"), undefined);
  dropDraft("withdraw:ana");
  assert.equal(readDraft("withdraw:ana"), undefined);
  assert.equal(readDraft("withdraw:beto"), "5.00");
  dropAllDrafts();
  assert.equal(readDraft("kyc:ana"), undefined);
});
