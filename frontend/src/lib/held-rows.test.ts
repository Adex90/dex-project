/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import { splitHeld } from "./held-rows.ts";

const id = (v: string) => v;

test("the first answer shows as it comes", () => {
  assert.deepEqual(splitHeld(["a", "b"], null, id), { visible: ["a", "b"], held: [] });
});

test("later arrivals wait; updates and departures apply at once", () => {
  assert.deepEqual(splitHeld(["b", "c"], new Set(["a", "b"]), id), { visible: ["b"], held: ["c"] });
});

test("with nothing left on screen there is nothing to disturb", () => {
  assert.deepEqual(splitHeld(["c"], new Set(["a"]), id), { visible: ["c"], held: [] });
  assert.deepEqual(splitHeld(["c"], new Set<string>(), id), { visible: ["c"], held: [] });
});
