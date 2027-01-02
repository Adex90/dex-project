# Synthetic Capital — web app

Next.js (App Router), React and Tailwind. The server it talks to is `../backend`; the system as a whole is described in
the [repository README](../README.md) and [`docs/SYSTEM_SPEC.md`](../docs/SYSTEM_SPEC.md).

## Routes

| Who | Routes |
| --- | --- |
| Anyone | `/`, `/reserva`, `/estado`, `/ayuda`, `/privacidad`, `/terminos`, `/auth/*` |
| Clients | `/dashboard` (Bóveda), `account`, `activity`, `agreements`, `beneficiaries`, `documents`, `notifications`, `reserve`, `security`, `taxes`, `transfers`, `treasury`, `verify` |
| Staff | `/admin/aml` (compliance officers and auditors), `/admin/operaciones` (operators) |
| **Off by default** | `/dashboard/invest`, `discover`, `asset/[ticker]`, `orders`, `calendar`, `investor-profile` |

The last row are the modules outside Route A (fixed term, markets, dollars, W-8BEN, investor profile). They exist only
when `NEXT_PUBLIC_MODULOS_PROTOTIPO` is exactly `true` at build time; otherwise their pages do not exist and no menu or
message offers them (`src/lib/prototype.ts`). Set the backend's `MODULOS_PROTOTIPO` alike.

## Configuration

`NEXT_PUBLIC_*` values are compiled into the browser bundle: changing one means building again. None is a secret.

| Variable | Meaning |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | Public origin of the backend, without a path. Required. |
| `NEXT_PUBLIC_COMPLIANCE_EMAIL` | Address shown for locks, rejections, personal data (ARCO) and closing an account. Unset: the screens name "our compliance team" and show no address. **Set it in production.** |
| `NEXT_PUBLIC_SITE_URL` | Public URL of this app, for `robots.txt`, the sitemap and link previews. Unset: taken from the request's host. |
| `NEXT_PUBLIC_MODULOS_PROTOTIPO` | See above. Default off. |

`MODO_DEMO` is the **backend's** switch, not the app's: the app asks the server (`GET /api/v1/reserva/estado`) and shows
the simulated deposit and the demonstration marks only when it answers true. With `MODO_DEMO=false` the backend refuses
to start without its real providers: STP (`STP_*`), the SPEI verification account (`SPEI_VERIFICACION_*`), outgoing
mail (`CORREO_*`) and the price oracle (`ORACULO_*`). See [`DEPLOYMENT.md`](../DEPLOYMENT.md).

## Looks

One theme per place, set with `data-theme` and defined in `src/app/globals.css`: `hueso` (bone paper, the client and the
public site), `grafito` (the staff consoles) and `slab` (the ink band of the reserve). Components name roles, never
colours:

| Token | For |
| --- | --- |
| `bg`, `surface`, `surface-2` | page, sheet, recessed area |
| `ink`, `ink-2`, `muted` | text, from strongest to quietest |
| `rule`, `control` | hairlines; the border of something you can operate |
| `action`, `action-ink` | the one primary control |
| `gold-data` | grams of gold, never decoration |
| `verified`, `warning`, `danger`, `info` (each with `-soft`) | state, always with words as well |

`src/lib/theme.test.ts` checks contrast; `src/lib/style-guard.test.ts` refuses rounded corners (outside an allowlist of
circles), blurs, gradients and translucent borders. Words live in `src/lib/i18n/` with es-MX as the default.

## Loading, errors and the connection

- Each section has its own `loading.tsx` (the page's real headings, still blocks for figures) and `error.tsx` (the
  header and navigation stay). A block appears only if the wait passes 150 ms; one that was on screen fades out as the
  data replaces it, so on a fast local server a placeholder can flash for about 30 ms on its way out.
- Offline, "too many requests" (429) and a server that does not answer (502–504 without an error of the API's own) show
  one band with "retry", which asks the server's health and reloads nothing, so nothing typed is lost.

## What the browser keeps

- `sessionStorage`: the session's id and expiry, the account's opaque id and role (the token itself is an `HttpOnly`
  cookie; no email or other personal data), discreet mode, and which company the tab acts for (its legal name).
- `localStorage`: the chart style and when price-target notices were last seen. No personal data and no token.
- Unsent drafts (identity details, a withdrawal amount) are kept in memory only.
- Production builds ship no source maps. Nothing renders HTML from strings, and the CSV export neutralises values a
  spreadsheet would run as formulas.

## Checks

```sh
npm ci
npm run lint          # zero warnings
npm run typecheck
npm test              # node --test, no browser
npm run build
```

Browser suites need PostgreSQL, the backend and Playwright's Chromium. `e2e/aml-stack.sh start` builds the backend,
creates a database and serves both on `:8080` and `:3000`; then:

```sh
node e2e/smoke.mjs out/      # the client's journeys (modules on)
node e2e/aml.mjs out/        # the compliance and operations consoles (modules on)
node e2e/ruta-a.mjs out/     # the screens as shipped (modules off)
```

The exact settings CI uses are in `.github/workflows/ci.yml`.
