#!/usr/bin/env python3
"""Builds "Inter Tabular": Inter with its tabular figures as the default digits.

    python3 scripts/build-tabular-font.py      # needs fonttools and brotli (pip install fonttools brotli)

Every figure in the app is set in Inter with tabular figures and plain (unslashed) zeros. CSS gives the page that
with `font-variant-numeric: tabular-nums`, but the price chart draws its axes on a canvas, and canvas text cannot turn
on an OpenType feature. So the digits themselves are remapped: for each subset of @fontsource-variable/inter (the
version in package-lock.json), the code points 0-9 and the figure-like symbols that Inter's `tnum` feature
substitutes are pointed at their tabular glyphs, and the family is renamed. Nothing else changes: same outlines, same
weight axis, same `zero` (unslashed) default.

Writes src/styles/fonts/inter-tabular-<subset>.woff2 and copies Inter's licence (SIL OFL 1.1, no Reserved Font Name)
next to them. The outputs are committed; rerun this only when the Inter version changes.
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

from fontTools.ttLib import TTFont

HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "node_modules" / "@fontsource-variable" / "inter"
OUT = HERE.parent / "src" / "styles" / "fonts"
SUBSETS = ("latin", "latin-ext")
FAMILY = "Inter Tabular"


def tnum_map(font: TTFont) -> dict[str, str]:
    """The glyph substitutions of the `tnum` feature (single substitutions, possibly inside extension lookups)."""
    gsub = font["GSUB"].table
    indices = sorted({i for rec in gsub.FeatureList.FeatureRecord if rec.FeatureTag == "tnum" for i in rec.Feature.LookupListIndex})
    mapping: dict[str, str] = {}
    for i in indices:
        lookup = gsub.LookupList.Lookup[i]
        for sub in lookup.SubTable:
            if lookup.LookupType == 7:  # extension: the real subtable is inside
                sub = sub.ExtSubTable
            if not hasattr(sub, "mapping"):
                raise SystemExit(f"tnum lookup {i} is not a single substitution (type {lookup.LookupType})")
            mapping.update(sub.mapping)
    if not mapping:
        raise SystemExit("this Inter has no tnum substitutions")
    return mapping


def build(subset: str) -> Path:
    src = SRC / "files" / f"inter-{subset}-wght-normal.woff2"
    font = TTFont(src)
    mapping = tnum_map(font)
    remapped = 0
    for table in font["cmap"].tables:
        if not table.isUnicode():
            continue
        for cp, glyph in list(table.cmap.items()):
            if glyph in mapping:
                table.cmap[cp] = mapping[glyph]
                remapped += 1

    # The digits must now share one advance width, and zero must stay the plain (unslashed) glyph.
    cmap = font.getBestCmap()
    hmtx = font["hmtx"]
    if subset == "latin":
        widths = {hmtx[cmap[ord(d)]][0] for d in "0123456789"}
        if len(widths) != 1:
            raise SystemExit(f"digits are not tabular after the remap: widths {sorted(widths)}")
        if "slash" in cmap[ord("0")] or "zero.zero" in cmap[ord("0")]:
            raise SystemExit(f"zero maps to a slashed glyph ({cmap[ord('0')]})")

    name = font["name"]
    for rec in list(name.names):
        if rec.nameID in (1, 4, 16, 21):
            rec.string = rec.toUnicode().replace("Inter", FAMILY, 1)
        elif rec.nameID == 6:
            rec.string = rec.toUnicode().replace("Inter", FAMILY.replace(" ", ""), 1)
    name.setName("Inter with its tabular figures as the default digits (tnum remapped in cmap).", 10, 3, 1, 0x409)

    OUT.mkdir(parents=True, exist_ok=True)
    dst = OUT / f"inter-tabular-{subset}.woff2"
    font.flavor = "woff2"
    font.save(dst)
    print(f"{dst.relative_to(HERE.parent)}: {remapped} code points remapped, {dst.stat().st_size} bytes")
    return dst


def main() -> int:
    if not SRC.exists():
        raise SystemExit("npm ci first: node_modules/@fontsource-variable/inter is missing")
    for subset in SUBSETS:
        build(subset)
    shutil.copyfile(SRC / "LICENSE", OUT / "OFL.txt")
    return 0


if __name__ == "__main__":
    sys.exit(main())
