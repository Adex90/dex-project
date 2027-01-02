/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

/*
 * The contrast of both themes (WCAG 2.2), computed from app/globals.css as it
 * is: a token changed there without its contrast fails here.
 */

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

function theme(name: "hueso" | "grafito" | "slab"): Record<string, string> {
  const block = new RegExp(`\\[data-theme="${name}"\\] \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1]!, m[2]!]));
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const TEXT = ["ink", "ink-2", "muted", "gold-data", "verified", "danger", "warning", "info"];
const GROUNDS = ["bg", "surface", "surface-2", "surface-hover"];

for (const name of ["hueso", "grafito", "slab"] as const) {
  const c = theme(name);
  const ratio = (a: string, b: string) => contrast(c[a]!, c[b]!);

  test(`${name}: text keeps 4.5:1 on every ground, and a control's edge 3:1`, () => {
    for (const ground of GROUNDS) {
      for (const token of TEXT) assert.ok(ratio(token, ground) >= 4.5, `${token} on ${ground}: ${ratio(token, ground)}`);
      assert.ok(ratio("border-control", ground) >= 3, `border-control on ${ground}: ${ratio("border-control", ground)}`);
    }
  });

  test(`${name}: states on their soft ground, and the text of solid buttons`, () => {
    for (const state of ["verified", "danger", "warning", "info"]) {
      assert.ok(ratio(state, `${state}-soft`) >= 4.5, state);
    }
    assert.ok(ratio("action-ink", "action") >= 4.5);
    assert.ok(ratio("action-ink", "action-hover") >= 4.5);
    assert.ok(ratio("danger-solid-ink", "danger-solid") >= 4.5);
  });
}

test("the ratios the stylesheet states are the ones it has", () => {
  const [hueso, grafito] = [theme("hueso"), theme("grafito")];
  const stated = (label: string) => {
    const row = new RegExp(`\\* +${label} +([\\d.]+):1 +([\\d.]+):1`).exec(css);
    return [Number(row?.[1]), Number(row?.[2])];
  };
  const of = (c: Record<string, string>, a: string, b: string) => Number(contrast(c[a]!, c[b]!).toFixed(2));
  for (const token of ["ink", "muted", "gold-data", "border-control", "rule"]) {
    assert.deepEqual(stated(token), [of(hueso, token, "bg"), of(grafito, token, "bg")], token);
  }
  assert.deepEqual(stated("danger \\(text\\)"), [of(hueso, "danger", "bg"), of(grafito, "danger", "bg")]);
  assert.deepEqual(stated("danger-solid text"), [
    of(hueso, "danger-solid-ink", "danger-solid"),
    of(grafito, "danger-solid-ink", "danger-solid"),
  ]);
});

test("nothing pulses, pings or puts white on the danger color", () => {
  const root = new URL("../", import.meta.url);
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".tsx")) continue;
    const source = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(source, /animate-(ping|pulse|bounce)/, file);
    assert.doesNotMatch(source, /bg-danger(?!-)[^"`]*text-white|text-white[^"`]*bg-danger(?!-)/, file);
    assert.doesNotMatch(source, /transition-\[[^\]]*(width|height|background-position|flex-grow)/, file);
  }
});
