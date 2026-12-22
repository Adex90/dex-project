import assert from "node:assert/strict";
import { test } from "node:test";

import { PROTOTYPE_PATHS, isPrototypePath, prototypeEnabled } from "./prototype.ts";

test("the prototype modules are off unless the variable is exactly \"true\"", () => {
  for (const value of [undefined, "", "false", "1", "TRUE", "yes"]) {
    assert.equal(prototypeEnabled(value), false, String(value));
  }
  assert.equal(prototypeEnabled("true"), true);
});

test("the prototype pages are these and their sub-pages, and no page of Route A", () => {
  for (const path of PROTOTYPE_PATHS) assert.equal(isPrototypePath(path), true, path);
  assert.equal(isPrototypePath("/dashboard/asset/AAPL"), true);
  for (const path of ["/dashboard", "/dashboard/account", "/dashboard/reserve", "/dashboard/taxes"]) {
    assert.equal(isPrototypePath(path), false, path);
  }
  assert.equal(isPrototypePath("/dashboard/investments"), false, "a whole segment, not a prefix");
});
