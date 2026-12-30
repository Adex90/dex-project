/*
 * Two mistakes a translation pass makes that types and lint let through: a
 * sentence that runs into the value next to it ("costo de$662.82"), and a
 * "Back to {page}" link written outside the dictionary, half in each language.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { CATALOG, type Message } from "./i18n/index.ts";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");

const root = new URL("../", import.meta.url);
const sources = (dir: string): string[] =>
  readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(`${dir}${e.name}/`) : e.name.endsWith(".tsx") ? [`${dir}${e.name}`] : [],
  );
const files = [...sources("app/"), ...sources("components/")];

const messages = CATALOG as Record<string, Message>;
/** Elements that sit inside a line of text. */
const INLINE = new Set(["span", "strong", "em", "b", "a", "code", "time", "abbr", "Link"]);
/** Components that draw a value as text. */
const VALUES = new Set(["Money", "Amount", "MxTime", "HashText"]);

test("the Spanish keeps the spaces the English starts and ends with", () => {
  for (const [key, { en, es }] of Object.entries(messages)) {
    if (es === undefined) continue;
    assert.equal(es.startsWith(" "), en.startsWith(" "), `${key}: leading space`);
    assert.equal(es.endsWith(" "), en.endsWith(" "), `${key}: trailing space`);
  }
});

test("no sentence runs into the value or the element beside it", () => {
  const stuck: string[] = [];
  for (const file of files) {
    const sf = ts.createSourceFile(file, readFileSync(new URL(file, root), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const textOf = (node: import("typescript").Node): string | null => {
      if (!ts.isJsxExpression(node) || !node.expression || !ts.isCallExpression(node.expression)) return null;
      const [key] = node.expression.arguments;
      if (!/^tx?$/.test(node.expression.expression.getText()) || !key || !ts.isStringLiteral(key)) return null;
      const message = messages[key.text];
      return message ? (message.es ?? message.en) : null;
    };
    const inline = (node: import("typescript").Node) =>
      (ts.isJsxElement(node) && INLINE.has(node.openingElement.tagName.getText())) ||
      (ts.isJsxSelfClosingElement(node) && VALUES.has(node.tagName.getText())) ||
      (ts.isJsxExpression(node) && !!node.expression && (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)));
    /** An element whose own text opens with a space keeps it, newline or not. */
    const spacedInside = (node: import("typescript").Node) =>
      ts.isJsxElement(node) && !!node.children[0] && ts.isJsxText(node.children[0]) && /^ /.test(node.children[0].text);
    (function walk(node: import("typescript").Node) {
      if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
        // Layout containers space their children themselves.
        const open = ts.isJsxElement(node) ? node.openingElement.getText() : "";
        const spaced = /\b(flex|grid|gap-|space-[xy]-)/.test(open);
        const kids = node.children.filter((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces));
        for (let i = 0; !spaced && i + 1 < kids.length; i++) {
          const [a, b] = [kids[i]!, kids[i + 1]!];
          const before = textOf(a);
          const after = textOf(b);
          const line = sf.getLineAndCharacterOfPosition(b.getStart(sf)).line + 1;
          if (before !== null && /[\p{L}\p{N}:,;.]$/u.test(before) && inline(b) && !spacedInside(b)) stuck.push(`${file}:${line} after "${before}"`);
          if (after !== null && /^[\p{L}\p{N}(]/u.test(after) && inline(a)) stuck.push(`${file}:${line} before "${after}"`);
        }
      }
      ts.forEachChild(node, walk);
    })(sf);
  }
  assert.deepEqual(stuck, []);
});

test("every 'Back to' link is one dictionary sentence", () => {
  for (const file of files) {
    assert.doesNotMatch(readFileSync(new URL(file, root), "utf8"), /(["`>]\s*)Back to [{$A-Z]/, file);
  }
});
