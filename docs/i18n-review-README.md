# es-MX review list

`i18n-review-es-mx.csv` holds every user-facing string in the frontend dictionary and the server's email and PDF templates, as of `main` at `e9ea303`. It is a snapshot: the code is the source of truth.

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
| `1-legal-review/*` (frontend dictionary) | 214 |
| `1-legal-review/server-*` (email and PDF templates) | 9 |
| `2-editorial/*` (frontend dictionary) | 3488 |
| `2-editorial/server-*` (email and PDF templates) | 197 |
| Total | 3908 |

The legal rows come first, grouped by `legal_marker`:

| Group | Dictionary | Server |
|---|---|---|
| agreements.ts (verbatim) | 17 | 0 |
| W-8BEN sworn statement | 4 | 0 |
| art. 105 LIC terms | 173 | 9 |
| Consent, acceptance or declaration | 17 | 0 |
| Kept English with a paired sentence, or other | 3 | 0 |

A row that falls in two groups is listed under the first; `legal_marker` names both.

## Not translated, and not in the CSV

**Out of scope so far**

- The public landing page (`frontend/src/app/page.tsx`) and its live reserve ticker (`frontend/src/components/reserve-ticker.tsx`).
- The prototype-only modules behind `NEXT_PUBLIC_MODULOS_PROTOTIPO`: invest, discover, asset, orders, calendar and investor profile, the fixed-term, currency and card sections, price alerts and savings plans.

**Written by the server**

- Device names such as "Chrome on macOS" in sessions, the security log and notifications (`backend/src/auth/sesiones.rs`).
- The full text of each agreement, and asset names.

**Missed on active screens**

These should have been translated with the dashboard, account and sign-in screens and were not. They are still in English in the app.

**Dashboard and account**

- `frontend/src/components/activity/activity-link.tsx:23` — "All activity"
- `frontend/src/components/dashboard/ledger-feed.tsx:107` — "SHA-256 chained · append-only"
- `frontend/src/components/dashboard/ledger-feed.tsx:232` — "SPEI transfer"
- `frontend/src/components/dashboard/ledger-feed.tsx:239` — "Inspect: settlement steps, tracking key and Banxico CEP"
- `frontend/src/components/vault/spei-deposit-card.tsx:94` — "Couldn't copy automatically. Select the number above and copy it."
- `frontend/src/components/vault/asset-list.tsx:132` — "… shares"
- `frontend/src/components/vault/portfolio-chart.tsx:172` — "over {range}"
- `frontend/src/lib/portfolio.ts:94` — "the last day"
- `frontend/src/lib/portfolio.ts:95` — "the last week"
- `frontend/src/lib/portfolio.ts:96` — "the last month"
- `frontend/src/lib/portfolio.ts:97` — "the last 3 months"
- `frontend/src/lib/portfolio.ts:98` — "the last year"
- `frontend/src/lib/portfolio.ts:99` — "all loaded history"
- `frontend/src/lib/allocation.ts:84` — "Fixed term"
- `frontend/src/lib/allocation.ts:85` — "SOFOM mutuum contracts"
- `frontend/src/lib/allocation.ts:116` — "In your vault account"
- `frontend/src/lib/allocation.ts:123` — "Dollars at the mid rate"
- `frontend/src/lib/allocation.ts:131` — "Allocated gold at the mid price"

**Withdrawals and linked bank accounts**

- `frontend/src/components/wealth/withdrawal-drawer.tsx:309` — "Withdraw · SPEI"
- `frontend/src/components/wealth/withdrawal-drawer.tsx:499` — "Available:"
- `frontend/src/components/wealth/linked-account-parts.tsx:176` — "Done:"
- `frontend/src/components/wealth/linked-account-parts.tsx:176` — "Stopped:"
- `frontend/src/lib/linked-accounts.ts:279` — "Linking a new bank account isn't available right now. Your linked accounts still work for withdrawals."
- `frontend/src/lib/linked-accounts.ts:281` — "You have the maximum of {n} linked accounts, counting those being verified. Unlink one to add another."
- `frontend/src/lib/linked-accounts.ts:284` — "You've used the {n} account verifications allowed in 24 hours. You can verify another after {when} / Please try again later."
- `frontend/src/hooks/use-linked-accounts.ts:18` — "Check the CLABE: it must be the 18 digits of a bank account in your name."
- `frontend/src/hooks/use-linked-accounts.ts:20` — "The verification started, but its answer could not be read. It shows in your linked accounts as the bank answers."
- `frontend/src/hooks/use-linked-accounts.ts:21` — "The account was unlinked, but the answer could not be read. Your accounts were refreshed."

**Loading errors and sign-in messages**

- `frontend/src/store/activity.ts:101` — "Your activity could not be read."
- `frontend/src/store/activity.ts:135` — "The next page could not be read."
- `frontend/src/store/notifications.ts:124` — "Your notifications could not be read."
- `frontend/src/store/notifications.ts:174` — "The next page could not be read."
- `frontend/src/store/transfers.ts:92` — "Your transfers could not be read."
- `frontend/src/store/transfers.ts:93` — "The transfer could not be read."
- `frontend/src/store/transfers.ts:94` — "Your clarifications could not be read."
- `frontend/src/store/linked-accounts.ts:37` — "Your linked accounts could not be read."
- `frontend/src/store/vault.ts:191` — "The vault response does not match the expected format."
- `frontend/src/store/auth.ts:17` — "Passkey sign-in could not start."
- `frontend/src/store/auth.ts:118` — "Sign in again to set up two-step verification."
- `frontend/src/store/auth.ts:147` — "Sign in again to enter your code."

**Amounts, agreements and treasury banner**

- `frontend/src/lib/decimal.ts:55` — "Enter an amount."
- `frontend/src/lib/decimal.ts:56` — "Use digits and an optional decimal point."
- `frontend/src/lib/decimal.ts:61` — "At most {n} decimal places."
- `frontend/src/lib/legal.ts:16` — "Electronic payment funds account"
- `frontend/src/lib/legal.ts:17` — "Gold custody trust"
- `frontend/src/lib/legal.ts:18` — "Securities brokerage"
- `frontend/src/lib/legal.ts:19` — "Mutuum with the credit division"
- `frontend/src/lib/legal.ts:20` — "Privacy notice"
- `frontend/src/lib/legal.ts:71` — "Not confirmed: the agreement was not accepted."
- `frontend/src/lib/acting-for.ts:183` — "Up to MXN {amount} per operation and MXN {amount} per day"

The agreement names in `frontend/src/lib/legal.ts` are legal wording: they need legal review as well, although they are not rows in the CSV.
