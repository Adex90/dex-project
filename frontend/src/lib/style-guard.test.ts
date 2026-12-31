/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

/*
 * The looks the redesign took out stay out: flat surfaces, square corners,
 * solid hairlines. A class, declaration or attribute that brings one back
 * fails here, with its file. e2e/smoke.mjs checks the computed radius too.
 */

const SRC = new URL("../", import.meta.url);

const sources = readdirSync(SRC, { recursive: true })
  .map(String)
  .filter((path) => /\.(tsx|ts|css)$/.test(path) && !/\.test\.ts$/.test(path))
  .map((path) => ({ path, code: readFileSync(new URL(path, SRC), "utf8") }));

/**
 * The only round things: true circles, each with equal sides (`size-*`). A new
 * one is added here with what it is; a pill, a bar or a badge never is.
 */
const CIRCLES: Readonly<Record<string, string>> = {
  "components/admin/aml/transaction-context.tsx": "a radio mark",
  "components/admin/aml/history-timeline.tsx": "a timeline's data point",
  "components/admin/poll-bar.tsx": "a status dot",
  "components/charts/pro-candlestick-chart.tsx": "a chart's data point",
  "components/charts/trend-chart.tsx": "a chart's data point",
  "components/dashboard/dashboard-header.tsx": "a status dot",
  "components/markets/asset-detail.tsx": "a status dot",
  "components/notifications/notification-center.tsx": "an unread dot",
  "components/vault/sovereign-balance.tsx": "a status dot",
  "components/wealth/cash-yield-section.tsx": "a status dot",
};

const BANNED: [string, RegExp][] = [
  // Corners are square by token; `rounded-full` is checked against CIRCLES below.
  ["a rounded-* class", /(?<![\w-])rounded(?!-full\b|-none\b)(?:-[\w[\]%.]+)*(?![\w-])(?=[^\n]*["'`])/],
  ["a radius in CSS or style", /border-(?:\w+-)*radius:(?!\s*(?:0\b|var\(--radius))|borderRadius/],
  ["a non-zero radius token", /--radius[\w-]*:(?!\s*0\s*;)/],
  ["a rounded SVG rectangle", /<rect\b[^>]*\br[xy]=/],
  ["backdrop blur", /backdrop-blur/],
  ["a translucent border", /(?<![\w-])border(?:-[a-z]+)*\/\d/],
  ["a gradient", /bg-(?:gradient|linear|radial)-|linear-gradient\(|radial-gradient\(|conic-gradient\(/],
  ["gradient text", /bg-clip-text/],
  ["a pulse or a ping", /animate-(?:pulse|ping|bounce)/],
  ["a drop shadow glow", /drop-shadow|shadow-\[0_0_\d+px/],
  ["a sparkles icon", /\bSparkles\b/],
  ["a hover that grows", /hover:scale-/],
];

/** Comments may name what is banned; code may not. */
const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(?<![:"'`])\/\/[^\n]*/g, "");

test("no source brings back a retired style", () => {
  assert.ok(sources.length > 100, "the sources were found");
  const found = sources.flatMap(({ path, code }) =>
    withoutComments(code)
      .split("\n")
      .flatMap((line) => BANNED.filter(([, pattern]) => pattern.test(line)).map(([name]) => `${path}: ${name}: ${line.trim()}`)),
  );
  assert.deepEqual(found, []);
});

test("rounded-full is a listed circle, with equal sides", () => {
  const uses = sources.flatMap(({ path, code }) =>
    withoutComments(code)
      .split("\n")
      .filter((line) => /\brounded-full\b/.test(line))
      .map((line) => ({ path, line: line.trim() })),
  );
  assert.deepEqual(uses.filter((u) => !(u.path in CIRCLES) || !/(?<![\w-])size-[\d.]+/.test(u.line)), [], "not a listed circle");
  assert.deepEqual(Object.keys(CIRCLES).filter((path) => !uses.some((u) => u.path === path)), [], "listed, but gone");
});
