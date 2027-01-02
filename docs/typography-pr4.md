# Typography: bundled Geist against IBM Plex

For approval. **Nothing changes until someone approves it**: the app ships Geist (`geist@1.10.0`), and IBM Plex was
downloaded only to measure it. No dependency was added.

## What was measured

Regular weight, from the fonts' own tables (`geist@1.10.0`, `@ibm/plex-sans@2.0.0`, `@ibm/plex-mono@2.5.0`; all
SIL Open Font License 1.1).

| | Geist Sans | Geist Mono | IBM Plex Sans | IBM Plex Mono |
| --- | --- | --- | --- | --- |
| Spanish letters and marks (á é í ó ú ü ñ ¿ ¡ « » º ª) | all | all | all | all |
| Slashed zero as a `zero` feature | no | no | yes | yes |
| Slashed zero by other means | stylistic set `ss09` | by default | — | — |
| Digits one width | only with `tnum` (the app turns it on) | yes | yes | yes |
| x-height / cap height (em) | 0.530 / 0.710 | 0.530 / 0.710 | 0.516 / 0.698 | 0.516 / 0.698 |
| Average lowercase width (em) | 0.530 | 0.600 | 0.505 | 0.600 |
| Regular weight as WOFF2 | 44 KB | 49 KB | 63 KB | 48 KB |

## Reading

- **Spanish legibility is not a reason to change.** Geist covers every Spanish character and has the larger x-height,
  which is what keeps 11–13 px table text readable.
- **The one gap is the zero.** Geist has no `zero` feature. Folios, CLABEs and hashes are set in Geist Mono, whose zero
  is slashed already; amounts in Geist Sans use an unslashed zero, which sits beside no letter O.
- Plex Sans is about 5 % narrower, which would win some room in dense tables, at 19 KB more per weight and with every
  screen to check again.

## Recommendation

Keep Geist. If a slashed zero is wanted in Sans too, turn on `ss09` (one line in `globals.css`, no new files).

## If Plex is preferred

Self-host the WOFF2 files under `frontend/public/fonts/` with their `OFL.txt` (the policy `font-src 'self'` already
allows it), declare them with `next/font/local`, and regenerate the fonts embedded in the statement PDF
(`scripts/pdf-fonts.py`). No package would be added to `package.json`.
