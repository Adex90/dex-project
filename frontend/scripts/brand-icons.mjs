/*
 * Draws the browser's icons, pixel by pixel, from the two-slab mark:
 *
 *   node scripts/brand-icons.mjs
 *
 * Nothing is scaled down from a larger picture. Each size sets how many pixels
 * one unit of the 16-unit grid takes, always a whole number, so every edge is
 * a pixel's edge: 1 at 16 px (a 1 px line, a 2 px gap), 2 at 32 px. The same
 * drawing is app/icon.svg. src/lib/brand-icons.test.ts reads the files back.
 *
 * No dependencies: PNG and ICO are written here.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const INK = [0x14, 0x15, 0x16];
const PAPER = [0xf6, 0xf3, 0xec];

/** Whether the grid's unit cell (x, y) is drawn: the hollow slab (3..13 x 3..7, one unit thick) or the solid one (3..13 x 9..13). */
export function drawn(x, y) {
  if (x < 3 || x >= 13) return false;
  if (y >= 9 && y < 13) return true;
  return y >= 3 && y < 7 && (x === 3 || x === 12 || y === 3 || y === 6);
}

/** RGB rows of a `size` px icon whose grid unit takes `unit` px, centered. */
function pixels(size, unit) {
  const margin = (size - 16 * unit) / 2;
  return Array.from({ length: size }, (_, py) =>
    Array.from({ length: size }, (_, px) =>
      drawn(Math.floor((px - margin) / unit), Math.floor((py - margin) / unit)) ? PAPER : INK,
    ),
  );
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** An 8-bit RGB PNG, no filter. */
function png(rows) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(rows[0].length, 0);
  header.writeUInt32BE(rows.length, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.concat(rows.map((row) => Buffer.from([0, ...row.flat()])));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** An ICO entry: a 32-bit bitmap, bottom row first, with an empty mask. */
function bitmap(rows) {
  const size = rows.length;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const color = Buffer.from([...rows].reverse().flatMap((row) => row.flatMap(([r, g, b]) => [b, g, r, 255])));
  const mask = Buffer.alloc((Math.ceil(size / 32) * 4) * size);
  return Buffer.concat([header, color, mask]);
}

function ico(images) {
  const directory = Buffer.alloc(6 + 16 * images.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    directory.set([size, size, 0, 0], at);
    directory.writeUInt16LE(1, at + 4);
    directory.writeUInt16LE(32, at + 6);
    directory.writeUInt32LE(data.length, at + 8);
    directory.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([directory, ...images.map((image) => image.data)]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = new URL("../src/app/", import.meta.url);
  const write = (name, data) => writeFileSync(new URL(name, app), data);

  write("favicon.ico", ico([16, 32, 48].map((size) => ({ size, data: bitmap(pixels(size, size / 16)) }))));
  write("apple-icon.png", png(pixels(180, 10)));
  write("_icons/icon-192.png", png(pixels(192, 12)));
  write("_icons/icon-512.png", png(pixels(512, 32)));
  // Maskable: the mark's corners stay inside the safe zone, a circle 80% of the icon wide.
  write("_icons/icon-maskable-512.png", png(pixels(512, 24)));
}
