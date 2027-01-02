# es-MX review list

`i18n-review-es-mx.csv` holds every user-facing string in the frontend dictionary and the server's email and PDF templates, as of the commit that last changed it. It is a snapshot: the code is the source of truth.

## How to use it

Columns: `section`, `key`, `source_file`, `legal_marker`, `en`, `es_current`, `reviewer_notes`.

- Write the approved or corrected Spanish, and any comment, in `reviewer_notes`. Leave the other columns as they are.
- Keep every `{placeholder}` exactly as written: the app fills it in.
- A leading or trailing space is part of the string.
- `en` is what the app shows for rows in `1-legal-review`; their `es_current` is empty because no Spanish is in use.
- For server rows, `en` in `2-editorial` is the text the Spanish replaced.
- Keys under `aml.` and `ops.` are staff-only consoles. Clients never see them, but some `ops.` entries are message templates an operator sends to a client.
- The file is UTF-8 with a byte-order mark, so spreadsheet programs read the accents.

## Order

| Section | Rows |
|---|---|
| `1-legal-review/*` (frontend dictionary) | 232 |
| `1-legal-review/server-*` (email and PDF templates) | 9 |
| `2-editorial/*` (frontend dictionary) | 3555 |
| `2-editorial/server-*` (email and PDF templates) | 197 |
| Total | 3993 |

The legal rows come first, grouped by `legal_marker`:

| Group | Dictionary | Server |
|---|---|---|
| agreements.ts (verbatim) | 17 | 0 |
| W-8BEN sworn statement | 4 | 0 |
| art. 105 LIC terms | 181 | 9 |
| Consent, acceptance or declaration | 17 | 0 |
| Kept English with a paired sentence, or other | 13 | 0 |

A row that falls in two groups is listed under the first; `legal_marker` names both.

## Not translated, and not in the CSV

**The public landing page**

- Its headline, description, four principle cards and footer, which make regulated claims. They are English entries `shell.landing.*` in `frontend/src/lib/i18n/shell.ts`, marked `[LEGAL_REVIEW]`: approved Spanish goes there as `es`.
- The page title and description (`frontend/src/app/layout.tsx`).
- Its buttons and the reserve ticker are in the CSV (`shell.landing.*`). The ticker's three figure labels and "Mismatch" stay in English for legal review.

**Prototype-only modules**

- Everything behind `NEXT_PUBLIC_MODULOS_PROTOTIPO` except the currency card and converter: invest, discover, asset, orders, calendar and investor profile, the fixed-term and card sections, price alerts and savings plans. The time-range buttons on their charts stay in English too.
- The currency card and converter are translated (`frontend/src/lib/i18n/fx.ts`). Their strings are newer than the CSV, so they are not in it.

**Written by the server**

- Device names such as "Chrome on macOS" in sessions, the security log and notifications (`backend/src/auth/sesiones.rs`).
- The full text of each agreement, and asset names.

**Left as they are on purpose**

- The brand name and descriptor, names of banks, states and algorithms, and internal error details that are not shown to clients.
