/** Run with: npm test */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inflateSync } from "node:zlib";

/*
 * The browser's icons, read back pixel by pixel: the two slabs with every
 * edge on a pixel, in two flat colors, with nothing in between.
 */

const app = new URL("../app/", import.meta.url);
const INK = "141516";
const PAPER = "f6f3ec";

/** The 16 x 16 drawing: "#" is paper on the ink ground. */
const SIXTEEN = [
  "................",
  "................",
  "................",
  "...##########...",
  "...#........#...",
  "...#........#...",
  "...##########...",
  "................",
  "................",
  "...##########...",
  "...##########...",
  "...##########...",
  "...##########...",
  "................",
  "................",
  "................",
];

/** The bitmaps of an .ico, top row first, as hex colors. */
function readIco(file: Buffer): Map<number, string[][]> {
  const images = new Map<number, string[][]>();
  for (let i = 0; i < file.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const size = file[entry]!;
    const pixels = file.readUInt32LE(entry + 12) + 40;
    images.set(
      size,
      Array.from({ length: size }, (_, y) =>
        Array.from({ length: size }, (_, x) => {
          const at = pixels + ((size - 1 - y) * size + x) * 4;
          assert.equal(file[at + 3], 255, "opaque");
          return Buffer.from([file[at + 2]!, file[at + 1]!, file[at]!]).toString("hex");
        }),
      ),
    );
  }
  return images;
}

/** An 8-bit RGB PNG without filters, as the script writes it. */
function readPng(file: Buffer): string[][] {
  const width = file.readUInt32BE(16);
  const height = file.readUInt32BE(20);
  const raw = inflateSync(file.subarray(41, 41 + file.readUInt32BE(33)));
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      return raw.subarray(at, at + 3).toString("hex");
    }),
  );
}

/** Each unit of the grid drawn `unit` pixels wide, centered. */
function expected(size: number, unit: number): string[][] {
  const margin = (size - 16 * unit) / 2;
  const cell = (p: number) => Math.floor((p - margin) / unit);
  return Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => (SIXTEEN[cell(y)]?.[cell(x)] === "#" ? PAPER : INK)),
  );
}

test("favicon.ico: 16, 32 and 48 px, each drawn on its own pixels", () => {
  const images = readIco(readFileSync(new URL("favicon.ico", app)));
  assert.deepEqual([...images.keys()], [16, 32, 48]);
  for (const [size, pixels] of images) assert.deepEqual(pixels, expected(size, size / 16), `${size}px`);
});

test("the phone's icons: the same drawing, whole pixels", () => {
  for (const [name, size, unit] of [
    ["apple-icon.png", 180, 10],
    ["_icons/icon-192.png", 192, 12],
    ["_icons/icon-512.png", 512, 32],
    ["_icons/icon-maskable-512.png", 512, 24],
  ] as const) {
    assert.deepEqual(readPng(readFileSync(new URL(name, app))), expected(size, unit), name);
  }
  // Maskable: the drawing's corner (5 units each way from the center) is inside the safe circle, 40% of the width.
  assert.ok(Math.hypot(5 * 24, 5 * 24) <= 0.4 * 512);
});

test("icon.svg: the same slabs, with no yellow and no media query", () => {
  const svg = readFileSync(new URL("icon.svg", app), "utf8");
  assert.match(svg, /<rect width="16" height="16" fill="#141516"\/>/);
  assert.match(svg, /<rect x="3\.5" y="3\.5" width="9" height="3" fill="none" stroke="#F6F3EC" stroke-width="1"\/>/);
  assert.match(svg, /<rect x="3" y="9" width="10" height="4" fill="#F6F3EC"\/>/);
  assert.doesNotMatch(svg, /eab308|prefers-color-scheme|@media/i);
});
