import assert from "node:assert/strict";
import test from "node:test";

import { fold } from "./search.ts";

test("a search ignores accents and case, and keeps what a Mexican legal name is written with", () => {
  const name = fold("Güemes & Ñandú, S.A.P.I. de C.V.");
  for (const typed of ["guemes", "NANDU", "ñandú", "& ñan", "s.a.p.i. de c.v."]) assert.ok(name.includes(fold(typed)), typed);
  assert.ok(!name.includes(fold("sapi")));
});
