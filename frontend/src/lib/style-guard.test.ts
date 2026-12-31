/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

/*
 * The looks the redesign took out stay out: flat surfaces, square corners,
 * solid hairlines. A class that brings one back fails here, with its file.
 */

const SRC = new URL("../", import.meta.url);

const sources = readdirSync(SRC, { recursive: true })
  .map(String)
  .filter((path) => /\.(tsx|ts|css)$/.test(path) && !/\.test\.ts$/.test(path))
  .map((path) => ({ path, code: readFileSync(new URL(path, SRC), "utf8") }));

const BANNED: [string, RegExp][] = [
  // Corners are square by token; only circles round.
  ["a rounded-* class", /(?<![\w-])rounded(?!-full\b|-none\b|-\[50%\])(?:-[\w[\]]+)*(?![\w-])(?=[^\n]*["'`])/],
  // A circle has equal sides (size-*): a pill, a bar or a badge is square like the rest.
  ["a pill", /^(?=.*\brounded-full\b)(?!.*(?<![\w-])size-)/],
  ["backdrop blur", /backdrop-blur/],
  ["a translucent border", /(?<![\w-])border(?:-[a-z]+)*\/\d/],
  ["a gradient", /bg-(?:gradient|linear|radial)-|linear-gradient\(|radial-gradient\(/],
  ["gradient text", /bg-clip-text/],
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
