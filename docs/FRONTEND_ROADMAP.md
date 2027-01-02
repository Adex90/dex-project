# Frontend Roadmap

The 32 modules of the Synthetic Capital client app, in six architectural phases.
Tick a module's box when it meets the definition of done below. Most modules
take several pull requests, each green in CI.

The short notes under a module record what already exists in this codebase or
what the module waits on. They do not change its scope.

## Before Phase 1: open decisions

- **Brand color.** Decided: there is none. The primary action is the theme's
  ink, and gold (`--gold-data`) is only for figures of physical gold. The
  tokens and both themes ("hueso" for clients, "grafito" for `/admin/*`) are in
  `frontend/src/app/globals.css`; `--color-synthetic-yellow` stays there as an
  alias of the action color until the last screen moves.
- **Contracts before screens.** The backend has no instruments, quotes, orders,
  FX, options or order book yet. Each Phase 1 module starts with:
  - a typed, reviewed API contract in `frontend/src/types/<domain>.ts`, with
    runtime validation in `frontend/src/lib/<domain>.ts`;
  - fixtures against that contract.

  This is how the vault was built: `types/vault.ts` first, then the Rust
  endpoints.
- **Licensing scope** (confirm with legal and compliance before production).
  - Today's backend is an IFPE (e-money, SPEI) plus a SOFOM (fixed-term
    mutuums).
  - Trading, options and margin (modules 1 to 7, 19 and 29) need a securities
    intermediary: a casa de bolsa license or a partner broker.
  - The Ley Fintech bars an IFPE from paying interest on e-money balances. In
    the current design yield comes only from SOFOM contracts. Module 13's
    counter is a labelled preview on IFPE cash: before anything is paid, the
    yield needs a structure the licence allows (a SOFOM contract the client
    opts into, a fund, or a banking licence).
  - Margin (modules 19 and 29) is credit. The app's 100% reserve promise says
    vault money is "never lent", so this is also a product decision.
- **Navigation.**
  - The phone tab bar holds five destinations at most; today it shows four
    (Vault, Account, Invest, Reserve).
  - Decide the top-level tabs before Phase 2 adds Markets. One proposal:
    Vault, Markets, Portfolio, Cash, Profile, with the rest one level down.

## Definition of done (every module)

- **Theme:**
  - only the theme tokens, never raw colors;
  - ink for primary actions and active states, gold only for physical gold;
  - green and red only for gains, losses and states;
  - loading states are still, and movement uses the `--dur-*` and `--ease-*`
    tokens on `transform` and `opacity` only.
- **Layout:** works at 390 px with the bottom tab bar and from `lg` with the
  sidebar terminal layout.
- **Accessibility:** WCAG 2.2 AA contrast, full keyboard use, and named
  controls for screen readers.
- **Money:** decimal strings and `lib/decimal.ts` (BigInt), never floating
  point. Every operation that moves money carries an idempotency key, as the
  API requires.
- **Network data:** validated before it reaches a store; a malformed payload is
  rejected whole.
- **Real time:** streams follow the vault channel's protocol
  (`lib/vault-socket.ts`): snapshot first, ordered by `seq`, resync on gaps,
  backoff on drops. Prefer one multiplexed market-data socket to one per
  instrument; the edge allows 20 sockets per address.
- **Testing:** pure logic lives in `src/lib` with `node --test` unit tests.
  `npm run typecheck`, `npm run lint`, `npm test` and `next build` pass. New
  user flows extend `e2e/smoke.mjs`, and `e2e/aml.mjs` stays green.
- **Dependencies and CSP:**
  - A new dependency passes the `npm audit` gate (Dockerfile and CI).
  - Third-party scripts or connections need a deliberate change to the edge
    CSP (`nginx/snippets/security-headers.conf`), which today allows only the
    app's own origin.
- **Unfinished backends:** a module whose API is not live yet stays off the
  navigation.

## Phase 1: Core Trading & Execution

- [x] **1. Asset Detail View** (Chart, Key Stats, Sticky Buy/Sell)
  - `components/markets/asset-detail.tsx`, with the pro chart (module 10);
    the vault's balance chart stays on `components/charts/trend-chart.tsx`.
  - Mounted at `/dashboard/asset/[ticker]`, inside the dashboard shell (the
    Vault tab stays current; a "Back to vault" link returns). The quote comes
    from `GET /api/v1/market/quote/{ticker}` (`MarketQuote`, migration `0013`)
    with the session's token, validated whole (`lib/market-data.ts`); the cash
    and the position come from the vault store. An unknown ticker shows "No
    such asset"; without live prices (503) the page says the market is not
    open yet. Discover's rows and the holdings in the vault's asset list open
    it, and it stays under the tab that opened it (Back returns there).
  - Prices are simulated until the pricing oracle, and served only with
    `MODO_DEMO`. Smoke e2e covers the page on both layouts.
  - Left: a market-data stream on the vault socket's pattern (the quote is
    read once per visit).
- [x] **2. Order Execution Checkout** (Numpad, swipe-to-trade, zero-commission summary)
  - `components/markets/order-checkout-drawer.tsx`: numpad, $0.00 commission
    summary, Confirm Order, one idempotency key per order kept on retry.
    Order math in `lib/market.ts`, unit tested; the estimate for a sale
    follows the backend's rule ("Max" sells the whole position).
  - Wired to `POST /api/v1/market/order`. The receipt is validated before it
    is shown, and the page never writes the vault store: the order's commit
    raises the vault's `seq` and the WebSocket brings the new cash and
    position. Refusals (400, 409, 422, 503) show their reason in English
    (since December 2026, in Spanish: README, "Interface language").
  - Smoke e2e: a buy whose answer is lost is retried with the same key and
    fills once; "Max" sells the whole position on a phone.
  - Left: swipe-to-trade. Confirm Order is the keyboard-accessible path a
    swipe would need anyway.
- [x] **3. Advanced Order Engine** (Limit, Stop-Loss, Trailing, Day/GTC)
  - Live: the checkout places limit and stop orders (`LIVE_ORDER_TYPES`),
    their price typed on the same numpad as the amount, with their estimates
    and rules (`assessOrder` in `lib/market.ts`) and what stays held until
    they fill. The receipt says what the order waits for and what it holds,
    or that a reachable limit filled at once.
  - Backend (migration 0015, README "Limit and stop orders"): the held cash
    or units keep the 100 % reserve intact; the trigger engine fills each
    order at its price or rejects it and releases what it held.
  - Open orders on the Vault, above the assets
    (`components/markets/open-orders-list.tsx`): what each order waits for,
    its amount and what it holds, with an optimistic Cancel
    (`store/orders.ts`); the list follows the vault's WebSocket. Unit tests
    and smoke e2e (placed in the checkout, a stop-loss from another device
    appearing live, both cancelled, phone layout).
  - Order history (`GET /api/v1/market/orders/history`, README "Watchlist,
    price alerts and order history"): every filled order (market, a limit or stop's fill, a savings
    plan's purchase) and every limit or stop order cancelled or rejected,
    newest first, by cursor pages, read under the client's RLS. The Orders
    page (`app/dashboard/orders/page.tsx`, linked from the Vault's open
    orders and assets) has Open and History
    (`components/markets/order-history-list.tsx`): status badges, the fill's
    price and units or the price it waited for, when it was placed and
    closed, a rejection's reason in plain English (`lib/order-history.ts`),
    and Load more; it follows the vault's WebSocket. Unit tests,
    `backend/tests/seguimiento.rs`, smoke e2e (every page against the API,
    phone layout) and the AML e2e.
  - Left: trailing stops and time in force (Day/GTC).
- [x] **4. Savings Plans / DCA** (Automated fractional recurring buys)
  - Live: Savings plan in the checkout's type toggle (buys only), with the
    amount per purchase, the frequency (weekly, every 2 weeks, monthly), the
    quantity at today's price and the monthly equivalent. Create Savings Plan
    sends it to `POST /api/v1/market/order` (`order_type: "savings_plan"`);
    the receipt shows the first purchase (made at once, or skipped and why)
    and the next dates, in Mexico City time. The amount hint warns before
    anything is sent when today's cash would not cover the first purchase.
  - Backend (migration 0023, README "Savings plans"): the same KYC, vault,
    catalog and minimum-unit checks as a market order, at most 20 open plans.
    The database owns the calendar: the first purchase at once, then at 9:00
    a.m. Mexico City time every 7 or 14 days or on the same day of each month
    (the 31st falls on a short month's last day). The trigger engine's pass
    runs every due purchase as a market order through the same ledger, IFPE
    movement, 100 % reserve and AML pipeline; a purchase the cash cannot
    cover (or that a rule stops) is recorded as skipped with its code and the
    plan carries on. Every change and purchase leaves an immutable event.
  - Savings plans on the Vault, after Open orders
    (`components/markets/savings-plans-list.tsx`): what each plan buys and
    how often, its next purchase, the last one (bought, or skipped in neutral
    words), what it has invested, and instant Pause and Resume, with Cancel
    confirmed in place (`store/savings-plans.ts`, optimistic); the list
    follows the vault's WebSocket and is absent when there are no plans.
  - Tests: `tests/db/0023_planes_ahorro.sql`, `backend/tests/planes.rs`
    (creation, receipt, idempotency, rules, the scheduler, skipped purchases,
    transitions, a PLD freeze without tipping off, races),
    `lib/savings-plans.test.ts`, `store/savings-plans.test.ts`, smoke e2e
    (created from the checkout, a plan from another device appearing live,
    Pause, Resume, Cancel, phone layout) and the AML e2e.
  - Left: editing a plan's amount or frequency (cancel and create today),
    choosing the day of the purchases, a market-holiday calendar (a closed
    market skips that purchase), notifications before and after each
    purchase, and a plan's full purchase history on screen (it is in the
    immutable event log and the trade confirmations).
- [ ] **5. Options & Derivatives Chain** (Calls/Puts, Greeks, Expirations)
  - Gated by module 19. Waits on options market data.
- [x] **6. Multi-Currency FX Engine** (Live spread and exchange rates)
  - Live: **Convert MXN / USD** on the Vault, beside the balance (which now
    shows the dollars next to the pesos), and on the Account page's
    Currencies card (MXN available, USD available with its worth at the mid
    rate, the USD/MXN mid). The drawer
    (`components/wealth/fx-converter-drawer.tsx`) shows the live quote: the
    mid, what a dollar costs (ask) and brings (bid), the spread per side and
    how long the quote holds. Then the exact debit and credit, the rate
    applied and the spread's cost against the mid, computed with the
    backend's integer arithmetic (`lib/fx.ts`), and the receipt at once with
    both ledger entries and the new balances. A quote renews itself before
    it lapses; a lapsed, used or moved quote asks again instead of
    converting at another price. On a phone, a bottom sheet.
  - Backend (migration 0030, README "Pesos and dollars"): a USD sub-ledger
    beside the MXN vault (`ifpe.cuentas_divisas`, `ifpe.transacciones_divisas`
    with its own hash chain, the balance rebuilt from the ledger at commit),
    dollars in custody held 1:1 (`ifpe.reserva_divisas`, the deferred 100 %
    check), single-use quotes stored by the database
    (`ifpe.cotizaciones_divisas`: 30 seconds, the rate and spread set by a
    trigger from `ifpe.tasas_cambio`), and `ifpe.conversiones_divisas` tying
    the MXN leg, the USD leg and the quote in one transaction (neither leg
    can exist alone). `GET /api/v1/wealth/fx/quote` and
    `POST /api/v1/wealth/fx/convert`: verified identity, an idempotency key,
    and `expected_credit` (the credit the client saw, or nothing converts).
    Amounts in whole cents stored at 10⁻⁸, rates at four decimals, the
    credit rounded down (no dust); the vault's `seq` moves once per
    conversion. Pesos to dollars goes through the AML pipeline (channel
    `COMPRA_DIVISAS`); a hold refuses both directions with the constant
    `OPERACION_NO_DISPONIBLE`.
  - Proof of Reserve: a USD Merkle tree in every cut once dollars have
    moved (`SC-POR-v1:divisa` leaves under the client's vault account), with
    its own 100 % check; the Solvency Explorer verifies the client's dollar
    leaf in the browser, and the leaf auditor shows the dollars. The
    Activity, the Document Inbox and the ledger feed name both directions
    ("Converted to USD", "Converted from USD"), and the Tax Center's
    accounting export lists them (`fx_to_usd`, `fx_to_mxn`).
  - Tests: `tests/db/0030_divisas_usd.sql` (91 checks),
    `backend/tests/divisas.rs`, the unit tests of `backend/src/divisas/calculo.rs`
    (golden figures), `lib/fx.test.ts`, `lib/merkle-verifier.test.ts` (the
    golden USD leaf), `lib/proof-verdict.test.ts`, smoke e2e (the quote
    against the test's own arithmetic, 1,000 MXN to dollars and 20 USD back
    to the cent, the receipts, Max, the phone sheet, the activity, the USD
    leaf verified in a new cut) and the AML e2e (with funds on hold the rate
    shows; converting gets the constant refusal).
  - Left: a live rate feed (the `ORACULO` source is in the schema; the demo
    rate is simulated and refused outside `MODO_DEMO`), currencies other
    than USD, foreign-exchange gains in the Tax Center, dollar withdrawals
    (SPEI moves pesos only), and the regulatory standing to hold
    foreign-currency e-money (DEPLOYMENT, risks).
- [ ] **7. Orderbook L2** (Real-time market depth for Web Terminal)
  - Desktop terminal layout first (`lg` and up). Waits on a depth stream.

## Phase 2: Discovery & Pro Analytics

- [x] **8. Market Explorer** (Predictive search, trending, top movers, collections)
  - The Discover tab (`app/dashboard/discover/page.tsx`), in the sidebar and
    the phone's tab bar. The catalog comes from `GET /api/v1/market/assets`
    (migration `0014` adds a synthetic Tesla share and CETES at 28 days),
    validated whole and kept with the search in `store/market.ts`.
  - Search by ticker, name or class, accents and case aside, ranked ticker
    first (`lib/discover.ts`, unit tested). Without a query the list is
    Trending: the most traded over 24 hours first. Rows open the asset's
    page; the Vault's empty asset list points here. Smoke e2e covers it on
    both layouts, with a first buy from Discover.
  - Above the list, the day's top movers and the collections
    (`components/markets/discover-highlights.tsx`): one row that swipes on a
    phone, a grid from `sm`. Top movers: the largest 24-hour rise (green) and
    fall (red) in the whole catalog, compared exactly, each opening its
    asset. Collections (Hard Assets, Synthetic Equities, Fixed Income) list
    their assets and their equal-weight 24-hour change; picking one presets
    the screener's asset class (module 9). Both step aside while a search is
    typed, and everything comes from the catalog (`lib/screener.ts`, unit
    tested): no new endpoint.
  - Watchlist (migration 0024, README "Watchlist, price alerts and order
    history"): a gold star on each Discover row and on the asset's header follows or unfollows
    it (`components/markets/watch-toggle.tsx`; the request asks for the
    state, so a retry cannot flip it), and the Vault lists the assets followed
    and not held, each with its nearest price target
    (`components/markets/watchlist-section.tsx`, absent when empty). At most
    50 per client.
  - Left: predictive search once the catalog outgrows a single page (a `q`
    parameter on the endpoint), and curated collections beyond asset classes
    (themes chosen by hand, which need a catalog field or an endpoint).
- [x] **9. Asset Screener** (Cross-filtering technicals/fundamentals)
  - `components/markets/asset-screener.tsx`, an inline panel above the list:
    toggles for the asset class (Equities, Commodities, Fixed income) and the
    24-hour performance (Positive, Negative), solid Synthetic Gold when on.
    Choices add up within a row and narrow across rows, and combine with the
    search; the list updates as each one changes. Each toggle shows what it
    would leave given the search and the other row (cross-filtering), and one
    that would leave nothing is disabled. A direction is the one the list
    prints (0.00 % is neither), so a filter never disagrees with a color.
  - Client-side over `GET /api/v1/market/assets` (`lib/screener.ts`, unit
    tested); the filters live in `store/market.ts` with the search, so they
    survive a visit to an asset. The list, its summary and the screen reader
    status say what is shown; a search the filters exclude offers to clear
    either. Smoke e2e: collections, toggles, counts, the disabled toggle, the
    empty state and the return from an asset.
  - Left: sorting (by change, price, yield), ranges on the figures (market
    cap, volume, yield), and technical screens once there is a candle feed.
- [x] **10. Pro Charting** (TradingView wrapper, candlesticks, indicators, drawing tools)
  - `components/charts/pro-candlestick-chart.tsx` on the asset page, in native
    SVG: no charting library, so nothing to license and no change to the CSP.
    A gold line or candlesticks (rising: hollow green; falling: solid red),
    switched by a toggle beside the ranges and remembered on the device. Both
    modes share the window and the axes. The candle period fits the range: 30
    minutes over a day, 4 hours over a week, a day over a month, a week over a
    year.
  - The crosshair snaps to the nearest point or candle. Its exact price is
    tagged on the price axis and shown in the headline; its date and time on
    the time axis. The legend reads the candle's open, high, low, close,
    change and volume. The volume is a pane of its own under the price (no
    second scale), and the keyboard reads every point or candle aloud.
  - Candles come from the quote's history (`lib/candles.ts`, unit tested):
    each point opens at the one before, and grouping is exact (first open,
    highest high, lowest low, last close, summed volume). Simulated prices get
    simulated wicks and volume, seeded so a quote always draws the same, with
    the last 24 hours adding up to the quote's 24-hour volume. Live prices
    never get invented ones. Smoke e2e: line, candles, crosshair, keyboard,
    ranges, the remembered type and the phone width.
  - Left: candles and volume served by the price oracle, indicators (moving
    averages, RSI), drawing tools and a live price stream.
- [x] **11. Portfolio Analytics** (Donut charts, sector/geo distribution, dividend tracker)
  - `components/vault/portfolio-analytics.tsx` on the Vault, under the balance.
    It shows the invested and cash shares and a segmented bar: cash in gold,
    then each investment, largest first, on a four-step zinc scale checked
    against the charcoal surface. Beside the bar, the list of parts with value
    and share; a holding's row opens its asset. Pointing at a block or a row
    lights up both.
  - Exact (`lib/allocation.ts`, unit tested). Cash is the total minus what is
    invested: available, held for orders and on hold. Fixed term is what is
    invested beyond the holdings. Shares are basis points that add up to
    100.00 % (largest remainder), and past four investments the smallest fold
    into Other. Live from `useVaultStore`. Smoke e2e checks the shares against
    the vault's own figures, and that they follow a deposit and a buy live.
  - Left: sector and geography (the catalog has no such fields yet),
    dividends and yield income, and performance over time (time-weighted
    return).
- [x] **12. Corporate Events Calendar** (Earnings, ex-dividend dates)
  - Live: the Corporate calendar, `/dashboard/calendar`, opened from
    Discover and from each asset's page (it belongs to the tab that opened
    it, like Orders): the next six months in one terminal-style list, by
    month and day, each event with its type badge (Dividend, Quarterly
    report, Maturity, Coupon), its ticker linked to the asset, Confirmed or
    Estimated, and its estimate (a yield, or an amount), with the client's
    own fixed-term maturities and what each returns. All market or My
    portfolio & watchlist (what the client holds or watches, and their fixed
    terms), kept in the address (`?scope=MY_PORTFOLIO`). Each asset's page
    lists its next three dates (`components/markets/asset-events.tsx`).
  - Backend (migration 0031, README "Corporate calendar"): the catalog
    `mercado.eventos_corporativos` (ticker, type, date, title, detail, an
    estimated yield or amount, confirmed), seeded for STSLA (quarterly
    earnings, estimated), AUG1 and AGT1 (quarterly custody attestations),
    CETES28 (weekly maturities) and SCT28 (its 28-day cycle). No dividend or
    coupon is invented: Tesla pays none, and CETES and SCT28 are
    zero-coupon. `GET /api/v1/market/corporate-events?scope=ALL|MY_PORTFOLIO`
    adds the client's fixed-term maturities from `sofom.contratos_mutuo`
    (principal plus interest at the contract's rate and term) and the held
    and watched flags.
  - Tests: `tests/db/0031_eventos_corporativos.sql`,
    `backend/tests/eventos_corporativos.rs`, `lib/calendar.test.ts`, smoke
    e2e (the list against the API in date order, the legend, the fixed term
    against its contract, the scope in the address, a ticker to its asset
    and back) and the AML e2e (the same calendar with funds on hold, no
    tipping-off words).
  - Left: an issuer data feed (the seeds are dated from the migration;
    operations keeps the catalog current, DEPLOYMENT), dividend and coupon
    events once an asset pays them, ex-dividend and record dates, reminders
    before an event, and an .ics export.

## Phase 3: Wealth & Liquidity

- [x] **13. Cash/Yield Tab** (Uninvested balance and live interest counter)
  - On the Account tab (`components/wealth/cash-yield-section.tsx`), above
    the account: the uninvested cash (`available_cash` from `useVaultStore`)
    and a live "Earned this month" counter at a mocked 7.25 % Sovereign Yield
    (ACT/360, exact to 10^-8 and rounded down, `lib/wealth.ts`, unit
    tested). It ticks on every animation frame without re-rendering React
    (once a second with reduced motion), shows enough decimals for the last
    one to move, and adds the month so far, a day's yield and the month's
    projection.
  - A preview, labelled as such: simulated on today's available cash since
    the 1st, and nothing is paid (see the licensing scope above). Smoke e2e
    checks the counter against the exact accrual at the instant it is read,
    and that it ticks up.
  - Left: the payout, through a structure the licence allows, and then the
    counter on real accrual (time-weighted from the ledger, not today's
    balance), with the SOFOM contracts' accrual beside it.
- [x] **14. Card Management** (Virtual card UI, freeze, PIN, Apple/Google Wallet)
  - On the Account tab (`components/wealth/card-management.tsx`): the card
    face (pure black and square, the gold mark, a minimal chip, the number
    masked until issued, the holder's name as a card carries it). Lock is a
    toggle that frosts the card and stays gold while on ("lock", never
    "freeze": client screens must not use AML hold words); Show PIN opens
    the PIN's place for 10 seconds (a preview card has none yet); Settings
    turns the card's uses on and off (online, contactless, ATM, abroad). A
    Saveback tracker shows 1 % of card payments toward a $300.00 monthly
    cap, on simulated spending. State in `store/card.ts`, reset on sign-out.
  - A preview, labelled as such: no card is issued and nothing is sent.
    Smoke e2e covers the lock (kept across tabs), the PIN's place closing by
    itself, the settings and the phone layout.
  - Left: a card issuing processor (the number, the PIN, locking and the
    uses through its API). Adding a card to Apple or Google Wallet from
    inside the app needs native apps; a web app cannot do it.
- [ ] **15. Round-up & Saveback** (Cashback tracking and spare change investing)
  - Previewed on the card (module 14): a saveback tracker on simulated
    spending. Left: card payments to compute it from, round-ups, and where
    the money goes (cash, or a savings plan, module 4).
- [x] **16. Linked Accounts & Withdrawals** (Whitelisting CLABE and fiat off-ramp)
  - The whitelist (migration 0016, README "Linked accounts and
    withdrawals"): `ifpe.cuentas_vinculadas` holds the external CLABEs a
    client may withdraw to. The holder must be the client's KYC name, the
    client must be able to operate, the CLABE is never one of ours and is
    active for one client only; rows are never deleted, only retired. Every
    own-account withdrawal goes only to a linked account, on both routes,
    and the order is tied to it (checked again by the database).
  - The off-ramp: `POST /api/v1/wealth/withdraw` sends available cash, never
    cash held by open orders, by SPEI. It leaves the available cash at once
    with a RETIRO and stays "processing" (the SPEI order, PENDIENTE then
    ENVIADA) until the network settles it, or comes back if the bank
    returns it. The balance change bumps the vault's `seq`, and the
    WebSocket pushes it. `GET /api/v1/wealth/linked-accounts` lists the
    accounts (bank, last four digits, holder; never the full CLABE).
  - The order of checks keeps AML holds undisclosed: the whitelist is
    checked after the AML evaluation, so a frozen client gets the neutral
    refusal, never "not linked".
  - The UI: a Withdraw button beside the Sovereign Yield counter opens
    `components/wealth/withdrawal-drawer.tsx`, a checkout in three steps.
    The account step shows the linked accounts with the holder and "In your
    name". The amount step is a numpad against the available cash, with Max
    rounded down to the cent and a note when open orders hold cash. The
    confirm step has a stark gold button. The receipt says "processing" and
    gives the SPEI tracking key. One idempotency key per account and amount.
  - Demo mode links one account per verified client on first look: BBVA
    México, in the client's KYC name, with a valid CLABE ending in 1234,
    tagged Demo. Outside demo mode such an account neither shows nor
    receives a withdrawal (migration `0034`).
  - Tests: `tests/db/0016_cuentas_vinculadas.sql`, `backend/tests/patrimonio.rs`,
    the WebSocket push in `backend/tests/boveda.rs`, `lib/withdrawal.test.ts`,
    and smoke e2e (the whole flow on a desktop and a phone).
  - Payments to someone else's account (`POST /api/v1/spei/transfer`) are
    off by default (`SPEI_TRANSFERENCIAS_TERCEROS=false`, 422
    `TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES`): money leaves only for an
    account in the client's own name, which limits what a taken-over
    session can drain. Decided with the product owner after this module.
  - Linking a real account, with the bank confirming the holder (migration
    `0034`, README "Linked accounts and withdrawals"). The client gives an
    18-digit CLABE (Banxico's check digit, never one of ours). After "Confirm
    it's you", the institution sends 1 cent (MXN 0.01) by SPEI from its own
    operating account to that CLABE: the client's balance and the reserve
    never move. When the cent settles, the receiving bank names the holder
    (the beneficiary on Banxico's CEP, from the provider's API or its signed
    webhooks), and the database compares it with the KYC name by `0016`'s
    rule, SPEI's 40-character cut included:
    - the client's name links the account, in the same transaction;
    - another name leaves it unlinked ("Not in your name");
    - a cent refused or returned, or with no CEP within 48 hours, fails.

    At most 3 accounts linked or in verification and 5 verifications in 24
    hours per client. Unlinking is permanent and needs the same check;
    withdrawals already on their way still arrive. Every step is in the
    security log (last four digits only). The client never sees the name the
    bank reported: the cent is not a lookup of who holds a CLABE. A frozen
    client links like anyone (the cent moves none of their money), and their
    withdrawals still get the neutral refusal.
  - The UI: the Account page's Linked bank accounts section and the Withdraw
    drawer (a link step when there is no account, Link another bank account
    otherwise). The bank's name appears from the CLABE's first three digits
    as they are typed (Banxico's SPEI catalog), the check digit is checked
    before anything is sent, and the status follows live: Sending 1¢,
    Verifying, Linked, Not in your name, Not verified. From Withdraw, an
    account just linked goes straight on to the amount. Unlink asks first,
    then confirms it's you.
  - Tests: `tests/db/0034_verificacion_clabe.sql`, `backend/tests/vinculacion.rs`,
    `lib/linked-accounts.test.ts`, `lib/clabe.test.ts`,
    `store/linked-accounts.test.ts`, smoke e2e (the whole flow on a desktop
    and a phone, with the provider's signed webhooks) and AML e2e (a frozen
    client links with no tip-off).
  - Production needs the institution's operating account
    (`SPEI_VERIFICACION_*`) and the SPEI participant's client behind the
    gateway interface. Without either, linking answers 503 and the app says
    "Linking a new bank account isn't available right now"
    (DEPLOYMENT.md §6.2, and §12 item 57). In demo mode the simulated
    gateway plays the bank. A withdrawal's later states (sent, settled,
    returned) are on the Transfers page (module 17).
- [x] **17. SPEI Dispute Tracker** (Banxico CEP integration for delayed transfers)
  - The Transfers page, `/dashboard/transfers` (`components/transfers/`),
    first in the sidebar's Account group and in the phones' strip of
    account pages (README "SPEI tracker and clarifications"). Every SPEI
    transfer of the client, in and out, newest first, 25 a page
    (`GET /api/v1/wealth/spei/transfers`): what it was (deposit,
    withdrawal, payment), the counterparty (name, bank and last four
    digits: another person's full CLABE never leaves the API), the amount,
    the status (Processing, Settled, Returned; Not completed for an order
    that never went out), its clarification and its tracking key.
  - The inspector, a drawer on the right (a sheet along the bottom on
    phones): the settlement timeline, Initiated -> Sent to Banxico via STP
    -> Settled, then Returned (the receiving bank's cause in plain words)
    or Not completed. A deposit was sent by the other bank, received from
    Banxico via STP and credited, or returned to the sender, with no cause:
    a cause could name the blocked persons list (no tipping off). The clave
    de rastreo with one-tap copy. The Banxico CEP inspector: the fields
    Banxico's lookup asks for (operation date, tracking key, sender,
    receiver, beneficiary account, amount), Copy details, and Verify on
    Banxico (`https://www.banxico.org.mx/cep/`, the only site the link may
    open). Before settlement, or for a simulated transfer (demo mode), it
    says why there is no CEP.
  - Clarifications (migration 0025): "Report a delay" on a transfer on its
    way, "Open a clarification" otherwise, with the reasons that fit (it's
    taking too long; settled but didn't arrive; it came back; wrong amount;
    I don't recognize it; something else, described in 10 characters or
    more). The database keeps one active clarification per transfer, 10
    active per client, 90 calendar days from the transfer, KYC verified;
    it sets the case number, never deletes and never changes the terms.
    The SPEI operator moves a case to review and closes it with a note the
    client reads, which the database refuses if it names AML. The
    Clarifications tab shows each case's status (Open, In review,
    Resolved, Declined), its history from the immutable security log and
    the note; the Security log names each step.
  - Live (migration 0026): every SPEI step bumps the vault's version, also
    the ones that move no money (an order sent, settled or given its
    operation date; a deposit returned to the sender), so the page reads
    again as it happens.
  - Links in: Track on the Account ledger's SPEI rows and in a movement's
    details, and "Track this transfer" on the withdrawal receipt
    (`?transfer=` takes a transfer's id or a ledger movement's).
  - A frozen client sees the same and opens clarifications like anyone:
    they move no money, and refusing would tell.
  - Tests: `tests/db/0025_aclaraciones_spei.sql`,
    `tests/db/0026_avisos_spei.sql`, `backend/tests/aclaraciones.rs`,
    `lib/transfers.test.ts`, `store/transfers.test.ts`, smoke e2e (a real
    deposit's CEP, a withdrawal settling live, a clarification from opened
    to resolved, the Security log, a phone) and AML e2e (a frozen client's
    tracker and clarification).
  - Left: checking the CEP automatically (Banxico publishes no API: the
    backend would fetch the CEP and compare it), a clarification for a
    deposit that never reached us (no record to attach it to), and email
    notices when a case changes. Operators work the clarifications in the
    operations console, `/admin/operaciones` (migration 0032, README
    "Operations console").

## Phase 4: Identity, Security & KYC

- [x] **18. AML/KYC Onboarding** (ID scan, liveness check, contract signing)
  - The wizard: `/dashboard/verify`, inside the dashboard, where "Complete
    verification" leads (`/auth/onboarding` redirects there). Four steps
    under a gold progress bar: (1) legal name, CURP and RFC checked as
    typed, with the date of birth and nationality read from the CURP, and
    the address; (2) the INE's two sides by camera, upload or drag and drop,
    previewed and validated in the browser, and its printed details;
    (3) biometric consent and the live camera check (frames stay in memory),
    then occupation, source of funds and the politically exposed person
    (PEP) question, none with a default; (4) a review of every answer with
    Edit, the three agreements (account and custody agreement, privacy
    notice, sworn statement) accepted one by one, and a gold "Submit for
    Verification". Then the status page.
  - The contract (migration 0017, README "Digital onboarding and biometric
    KYC"): the declarations and the accepted agreements travel with the
    existing `POST /api/v1/kyc/verificar`; no endpoint was added. The
    database requires them on submission, records the agreements' version
    in force (`kyc.parametros.contratos_version`) and the time, freezes them
    with the identity, and copies occupation and source of funds to the
    client on verification. A declared PEP never passes on the automatic
    check: the file goes to a person, and only an operator can verify it;
    the client is then marked PEP with high risk.
  - In demo mode the simulated provider answers at once. When the file is
    VERIFICADO the page reloads the dashboard's summary, so deposits,
    withdrawals and trading unlock without a page reload.
  - The new screens carry none of the words that would tip a client off
    about an AML hold; the AML e2e checks the declarations and the
    agreements, collapsed text included.
  - Tests: `tests/db/0017_kyc_declaraciones.sql`, the declarations and
    agreements and the PEP path in `backend/tests/kyc.rs`, the routing,
    declarations and agreements in `components/onboarding/logic.test.ts`,
    smoke e2e (the whole wizard, and the unlock with no reload), and the
    AML e2e.
  - Left: passports (the backend verifies INEs against the electoral
    registry only), a real identity and biometric provider instead of the
    simulated one, the agreements' full legal text with a downloadable
    signed copy, and a way to collect the declarations of clients verified
    before migration 0017, who have none on file. Operators decide a PEP's
    file in the operations console, `/admin/operaciones` (migration 0032).
- [x] **19. Investor Profiling & Quizzes** (Gatekeeping Margin/Options tiers)
  - The Investor profile page, `/dashboard/investor-profile`
    (`components/investor-profile/`), in the sidebar's Account group and in
    the strip of account pages: the suitability assessment the CNBV asks of
    whoever provides investment services. Five questions as square tiles
    (time horizon, primary objective, liquidity needs, market experience and
    drawdown tolerance); as they are answered, the panel previews the
    profile they add up to. The result is a square gold badge (Conservative,
    Moderate or Growth), the score on a 15-cell meter, the caps that
    applied, and what the profile allows of each asset class with today's
    assets (suitable, a small share, not suitable).
  - The contract (migration 0029, README "Investor profile"):
    `GET`/`POST /api/v1/kyc/investor-profile`. Only the answers travel; the
    database computes the score and the tier (methodology `SC-PERFIL-v1`:
    each answer worth its position, 0-5 / 6-10 / 11-15, with caps for money
    needed within a year, no experience or selling everything after a fall)
    and a CHECK ties both to the answers; the backend recomputes them and
    refuses a mismatch. Every save is a new, immutable version of
    `kyc.perfiles_inversionista`, hash-chained, with the session, IP and
    device; the same answers again save nothing. Each version writes
    `PERFIL_INVERSIONISTA_ACTUALIZADO` to the security log and reaches the
    Notification Center. Verified clients only; a client whose funds are on
    hold answers like anyone else (no tipping off), and no client screen
    says "risk".
  - The version seal: the page recomputes every version's SHA-256 in the
    browser (WebCrypto) from the fields it shows and checks each link down
    to the genesis, beside the server's own check, and lists the history
    with each version's answers.
  - Tests: `tests/db/0029_perfil_inversionista_actividad.sql` (the 1,024
    answer combinations among them), `backend/tests/perfil_inversionista.rs`,
    `lib/investor-profile.test.ts`, smoke e2e (answering, the caps, two
    versions, the guidance, the log and a seal broken in transit) and the
    AML e2e.
  - Left: the gates themselves, once modules 5 and 29 exist (and a step-up
    check before saving, since the profile will then unlock products); a
    yearly reminder to review the profile; and the methodology's version
    (`SC-PERFIL-v2`) when compliance changes the questions.
- [x] **20. Security Center** (FaceID/TouchID, PIN reset)
  - The Security page, `/dashboard/security` (`components/security/`): in
    the sidebar's Account group, gold when current, and on phones behind the
    header's lock button (the tab bar keeps five tabs). Besides the devices
    of module 21: a password change (current password, new one with a live
    checklist of the server's rules, and the authenticator code when
    two-step verification is on); the inactivity timeout (5, 15, 30 or 60
    minutes, saved on pick); two-step verification's status, with a way to
    turn it on that reuses `/auth/mfa-setup` outside the dashboard; and the
    security log in words.
  - Passkeys and recovery codes (migration 0027, README "Passkeys and
    recovery codes"): the Passkeys panel adds a passkey under a name (Face
    ID, Touch ID, Windows Hello or a security key; the step-up check comes
    first), lists each with where it was added, its last use and whether its
    provider syncs it, and removes one after asking. The Recovery codes
    panel generates eight single-use codes, shows them once with Copy and
    Download, counts the ones left and asks before replacing a set. The
    sign-in page has "Sign in with a passkey" (no email or password), and
    its two-step screen takes a recovery code when the phone is out of
    reach. Every registration, removal, generation and use is in the
    security log, written by the database.
  - The contract (migration 0019, README "Security Center: per-device
    sessions"): `POST /api/v1/auth/password/change` counts every try toward
    the sign-in lockout before verifying, requires the new password to
    differ, signs out every other device, voids a pending reset link, and
    ends the session that exhausts the tries. `GET`/`POST
    /api/v1/auth/security/preferences` and `GET /api/v1/auth/security/events`.
    Every change goes to the append-only `kyc.eventos_autenticacion`.
  - Tests: `tests/db/0019_sesiones_seguridad.sql`, `backend/tests/sesiones.rs`,
    `lib/security.test.ts`, smoke e2e (the password change and its refused
    try, the timeout surviving a reload, two-step verification turned on
    from Security on a phone, the inactivity sign-out on a fake clock) and
    the AML e2e (a frozen client's Security tab and its API reads carry no
    tipping-off words).
  - Tests (0027): `tests/db/0027_llaves_acceso_recuperacion.sql`,
    `backend/tests/llaves.rs` (a software authenticator), unit tests of the
    WebAuthn verifier (ES256, EdDSA, an RS256 vector) and the CBOR reader,
    `lib/webauthn.test.ts`, `lib/recovery-codes.test.ts`, the smoke e2e on
    Chromium's virtual authenticator (add, codes shown once and downloaded,
    sign in with the passkey alone, a check that asks for it, remove) and the
    AML e2e (the new reads carry no tipping-off words).
  - Left: moving two-step verification to a new phone without support (a
    recovery code or a passkey now covers a lost phone at the checks, but
    replacing the TOTP device still goes through support), and the
    attestation of particular authenticator models for staff. The card PIN
    lives with the card preview (module 14).
- [x] **21. Advanced Session Management** (Active devices, remote logout)
  - Every sign-in is now a row in `kyc.sesiones` and its token carries the
    row's id; each request checks the row is not revoked, not expired and
    used within the client's inactivity timeout. Tokens issued before 0019
    are refused, so deploying it signs everyone out once.
  - The Active devices panel: every session, this one first with the gold
    "Current device" badge, its device (summarized from the User-Agent by
    the server, never stored raw), sign-in IP, sign-in time, last activity
    and end. Revoke signs one device out; "Sign out all other devices" asks
    once, with the count. A revoked device's next request fails, and its
    live vault connection closes within a minute. Signing out ends the
    session on the server too, and an unattended tab signs itself out after
    the timeout, with a notice saying why.
  - Endpoints: `GET /api/v1/auth/sessions`,
    `POST /api/v1/auth/sessions/{id}/revoke`,
    `POST /api/v1/auth/sessions/revoke-others`, `POST /api/v1/auth/logout`.
    A password reset, turning two-step verification on and an operator's
    revocation also close the rows.
  - Tests: as module 20, plus the vault socket closing for one revoked
    session while another stays (`backend/tests/boveda.rs`), and in the
    smoke e2e Revoke and the panic button checked against the tokens.
  - Left: approximate location from the IP (needs a GeoIP source and a
    privacy review), notifying the client by email of a new device, and
    showing the user agent's version.
- [x] **22. Step-Up Authentication** (Forced biometrics on anomalous withdrawals)
  - "Confirm it's you" (`components/security/step-up-modal.tsx`), right
    before money leaves the account, the beneficiaries change or a passkey
    or recovery code is added or removed: the strongest credential the
    client has (migration 0027). A passkey first (one tap, then the
    device's biometrics or PIN); else the 6-digit code from the
    authenticator app; a recovery code as the fallback for either; the
    account password only without a passkey or two-step verification. A right answer opens a 5-minute window on that
    session only; the action that was waiting goes on by itself, with the
    same idempotency key, so it cannot run twice. Within the window the next
    sensitive action asks nothing.
  - Guarded on the server (403 `STEP_UP_REQUERIDO`, before anything is
    touched and before any AML rule, so a restricted client hears exactly
    what anyone else hears): withdrawals (`/wealth/withdraw`,
    `/ifpe/retiros`), transfers to another account (`/ifpe/transferencias`)
    and to third parties (`/spei/transfer`), and saving the beneficiaries,
    which the database also refuses without the window of the session that
    saves it (migration 0022).
  - Every try counts toward the sign-in lockout (5 wrong tries lock the
    account 15 minutes). A refused try says how many are left; the one that
    locks the account also ends the session, and the sign-in page says why.
    A code works once. The window's end is set by the database, which logs
    every check passed ("Identity confirmed", with the request's IP and
    device); failed ones are logged too.
  - The gate (`components/security/step-up-provider.tsx`, in the dashboard
    shell) wraps the withdrawal drawer's Confirm and the beneficiaries' Save:
    the request goes as it is and opens the check only if the server asks.
  - Endpoints: `GET /api/v1/auth/step-up` (the preferred method, every
    accepted one and the open window), `POST /api/v1/auth/step-up/passkey`
    (a passkey ceremony bound to the session), `POST /api/v1/auth/step-up`
    (`{ "codigo" }`, `{ "codigo_recuperacion" }`, `{ "password" }` or
    `{ "passkey": { ceremony_id, credential } }`). A refused passkey does not
    count toward the lockout.
  - Tests: `tests/db/0022_verificacion_reforzada.sql`,
    `backend/tests/step_up.rs` (every guarded route, the lockout, single-use
    codes, expiry, one window per session), `backend/tests/aml.rs` (no
    tipping off), `lib/step-up.test.ts`, smoke e2e (a wrong then a right
    password before a withdrawal, the beneficiaries' first save asking and
    the next not, another device needing its own check, two-step asking for
    the code) and the AML e2e.
  - Left: risk-based prompts from the AML engine's signals instead of every
    time, requiring a passkey or two-step verification before a first
    withdrawal, and an email notice when a check locks the account.

## Phase 5: Compliance & Transparency

- [x] **23. Activity Feed** (Immutable ledger of deposits, trades, and dividends)
  - The Activity page, `/dashboard/activity` (`components/activity/`),
    opened from the Vault's assets and from the Account page's transaction
    history (it belongs to the tab that opened it, like Orders): every money
    movement of the vault in one terminal-style ledger, newest first, a
    heading per day with its net, each line its time, what it was, who or
    what (the counterparty and their bank, the asset at its price and the
    order type, the fixed-term contract), the exact signed amount in MXN and
    its links (the transfer in the tracker, the trade confirmation and the
    asset, the fixed-term). The totals of the filter (in, out, net, how
    many) and pills for All, Deposits, Withdrawals, Trades and Yield.
  - The contract (migration 0029, README "Activity"):
    `GET /api/v1/wealth/activity`, a page of the `security_invoker` view
    `ifpe.v_actividad` read with the client's role, cursor-paginated on the
    ledger's sequence, filterable by category, with the totals by category
    from the same REPEATABLE READ snapshot. Nothing is copied: the view
    projects `ifpe.transacciones` with its SPEI, its order (market, limit,
    stop or savings plan) or its contract; holds, order commitments,
    free-text concepts and return causes never appear, and the feed adds up
    to the vault's cash, held funds included. Live: when the vault moves the
    first page reloads; deeper in the list a bar offers to refresh.
  - Tests: `tests/db/0029_perfil_inversionista_actividad.sql`,
    `backend/tests/actividad.rs`, `lib/activity.test.ts`,
    `store/activity.test.ts`, smoke e2e (the ledger against the API, the
    totals against the balance, the filters and the deep links) and the AML
    e2e.
  - Left: dividends (no asset pays one yet), and a CSV of the ledger (the
    Tax Center's export covers the fiscal year).
- [x] **24. Document Inbox** (PDF statements, trade confirmations)
  - The Documents page, `/dashboard/documents` (`components/documents/`),
    in the sidebar's Account group and, on phones, in the strip of account
    pages on the Account tab and on each account page. An inbox of every
    trade confirmation (Comprobante de Operación) and monthly account
    statement (Estado de Cuenta), newest first, filtered by kind, with date,
    folio, reference hash and amount; the month in progress says so.
  - The viewer: a confirmation's execution figures (side, order type and
    its limit or stop, amount requested, quantity, price and its source),
    the settlement (gross, a $0.00 commission marked Zero commission, net,
    and for a sale its cost basis and realized gain or loss) and both
    ledgers' entries and hashes; a statement's opening and closing balances,
    credits, debits, the closing breakdown (available, funds on hold with
    the neutral copy, held for open orders), its movements, trades,
    positions and content hash. Both carry the reserve seal: the first
    Proof of Reserve snapshot that covers them (100.00% backed, Merkle root,
    anchors), or pending until one does. Download PDF saves the server's
    copy (since migration 0033: deterministic, with the SHA-256 of the
    document's JSON and the reserve seal printed on it) and shows its
    digest; Print / Save as PDF prints a paper copy in normal flow (every
    hash in full); Download (.json) saves the document as served. `?id=`
    opens one directly.
  - The contract (README "Document Inbox"): `GET /api/v1/wealth/documentos`
    and `GET /api/v1/wealth/documentos/{id}`, derived on every read from
    `mercado.ordenes` and the IFPE ledger, so an issued document never
    changes; months follow Mexico City.
  - Tests: `backend/tests/documentos.rs`, `lib/documents.test.ts`, smoke e2e
    (one confirmation per settlement in the cash ledger, the sale's figures,
    the seal before and after a snapshot, the statement against the
    account's balance, the download compared with the API, the printed page
    and both PDFs) and the AML e2e (a frozen client's statement and pages
    carry no tipping-off words).
  - Left: a digital signature on the server's PDFs (unsigned today;
    DEPLOYMENT.md §12, risk 29), closed months materialized once instead of
    derived on every read, and the SAT's CFDI for interest (module 26).
- [x] **25. Legal Beneficiaries** (Assigning heirs and succession percentages)
  - The Beneficiaries page, `/dashboard/beneficiaries`
    (`components/beneficiaries/`): up to five people with their full legal
    name, relationship, CURP or date of birth (a valid CURP fills in the
    date) and share. A gold allocation bar counts the shares in cents of a
    percent and reads "100% allocated" or what is left or over; Save stays
    off until the sum is exactly 100%. Split evenly gives 33.34, 33.33 and
    33.33. The record shows the version on record, its history and the
    server's chain verification.
  - The contract (migration 0020, README "Legal beneficiaries"):
    `GET`/`POST /api/v1/kyc/beneficiarios`. Each save is a new immutable,
    hash-chained version on top of the one the page loaded (409 if another
    session saved first: the newer one shows and the edits stay). The
    database refuses any sum but exactly 100% at commit, the holder or a
    repeated CURP, and an unverified client; and writes every version to
    the client's security log, where the Security page shows "Beneficiaries
    updated".
  - Tests: `tests/db/0020_beneficiarios.sql`, `backend/tests/beneficiarios.rs`,
    `lib/beneficiaries.test.ts`, smoke e2e (60 + 30 refused, 60 + 40 saved,
    reloaded, split evenly, a save refused after another device saved, the
    API refusing 99%, every version in the security log) and the AML e2e.
  - Saving asks "Confirm it's you" first (module 22).
  - Left: notifying the client by email of a change, and designations for
    business accounts.
- [x] **26. Tax Center** (W-8BEN, SAT tax withholding certificates, CSV export)
  - The Taxes page, `/dashboard/taxes` (`components/taxes/`), in the
    sidebar's Account group and the phones' strip of account pages. Three
    panels:
    - Fiscal status: the RFC, CURP, tax residence and citizenship on file,
      and the W-8BEN: its status (not certified, active, expired, or needs
      renewal when the file no longer matches what was signed), validity
      window, chained history, and what it changes: US-source dividends and
      dividend equivalents on US-linked synthetic equities (STSLA) withheld
      at the US–Mexico treaty's 10% instead of 30%. The gold Certify /
      Renew flow shows Part I from the verified file, asks for the three
      Part III statements one by one, and takes the legal name as the
      signature, matched live as the server compares it.
    - Realized gains and withholding for the selected fiscal year (the
      Mexico City calendar year; the current one to date): gross sales, the
      average cost they released, the net result, fixed-term interest in
      the year it was paid, the ISR the SOFOM withheld when it paid it
      (since migration 0033), and an ISR preview from the year's published
      rates (0.90% a year on fixed-term capital by days held in 2026, 0.50%
      in 2025, for contracts paid gross before 0033; 10% of the year's net
      gain on equities and funds; commodities and fixed income go to the
      annual return), with each asset's treatment.
    - Certificates and export: the accounting CSV (RFC 4180), parsed and
      reconciled to the unit with a fresh summary before it is saved, and a
      printable Constancia de Retenciones preview, in the Document Inbox's
      frame and paper style, with its PDF from the server (Download PDF,
      migration 0033).
  - The contract (migration 0021, README "Tax Center"):
    `GET /api/v1/wealth/impuestos?year=`,
    `POST /api/v1/wealth/impuestos/w8ben` and
    `GET /api/v1/wealth/impuestos/export.csv?year=`. The W-8BEN versions
    are immutable and hash-chained, written with their security-log event
    by the database; each year's rates are an immutable row.
  - Tests: `tests/db/0021_centro_fiscal.sql`, `backend/tests/impuestos.rs`,
    `lib/taxes.test.ts`, smoke e2e (the summary against the cash ledger,
    the W-8BEN certified in the UI and renewed, both in the security log,
    the CSV reconciled and identical to the API's, the Constancia printed
    to PDF) and the AML e2e (a frozen client's Tax Center and its reads).
  - Left: the CFDI de Retenciones itself (a PAC, the fiscal stamp, real
    interest with the INPC), the W-8BEN-E for business accounts, and
    dividend equivalents once corporate actions exist (module 27).
- [ ] **27. Corporate Actions UI** (Proxy voting, DRIP elections)
- [x] **28. Cryptographic Solvency Explorer** (Merkle tree leaf node auditor)
  - The Reserve tab (`components/reserve/`), in three parts. The published
    snapshot, for everyone: the reserve root with Copy root, its time, the
    reserve ratio (custody over client liabilities, rounded down so a cent
    short never reads 100.00%), both totals, the cash and market ledger
    anchors, and each asset's root with the units owed to clients. The leaf
    node auditor: the client's leaf hash, what it commits to (cash line by
    line, funds on hold in the neutral copy, and each position at the
    snapshot next to now), a JSON download and the gold "Verify My
    Inclusion". The step-by-step trace, one per tree: every level's two
    children in hashing order with their sums and the node they give, to the
    computed root beside the published one, under the match seal.
  - The backend already served the cash proof
    (`GET /api/v1/reserva/prueba`) and public cuts. Migration 0018 adds the
    positions the request asked to see as included: one Merkle sum tree per
    asset, published with the cut and checked by the database at commit
    (exactly the live open positions, sums, indices, leaf hashes recomputed
    in SQL), plus the market ledger anchor and each cash leaf's breakdown.
    The cash tree and its root are unchanged. README "Proof of Reserve:
    positions and the Solvency Explorer".
  - The verifier, `lib/merkle-verifier.ts` (the former `lib/merkle.ts`):
    WebCrypto SHA-256 with a pure-JS fallback, no dependencies. It
    recomputes every path on a freshly fetched proof, checks the turns
    against the leaf's index, and bounds every sum. The verdict also requires
    the client's own account and the snapshot, asset roots included, equal
    to its public copy. Reference vectors computed separately from the spec
    pin the same hashes in Rust, TypeScript and SQL.
  - Tests: `tests/db/0018_reserva_posiciones.sql`, `backend/tests/reserva.rs`
    and the vectors in `crypto/merkle.rs`, `lib/merkle-verifier.test.ts`,
    `lib/proof-verdict.test.ts`, `lib/solvency.test.ts`, smoke e2e (the
    explorer on fresh snapshots, every position on a phone, a private root
    and another client's leaf refused) and the AML e2e (a frozen client's
    leaf with funds on hold: neutral copy, still verifies).
  - Left: custody attestations for the underlying assets, so an asset's
    root total can be compared with what the custodian holds (today a root
    proves inclusion, not backing); splitting large balances over several
    leaves, so a sibling's sum cannot reveal one client's exact amount; and
    a downloadable standalone verifier page for auditors.
- [ ] **29. Collateral Health Alerts** (Margin monitors and Margin Call countdowns)
  - Gated by module 19 and the margin decision above.

## Phase 6: Engagement

- [x] **30. Push Notification Center** (Price alerts, volatility warnings)
  - The Notification Center, in the app (migration 0028, README "The
    Notification Center"): a bell in the dashboard header with a gold badge
    for what is unread, its slide-over drawer, and the full page at
    `/dashboard/notifications`, in the sidebar's Account group and in the
    strip of account pages (`components/notifications/notification-center.tsx`).
    `GET /api/v1/wealth/notifications` pages through them, filtered by
    category (`ALL`, `MARKET`, `TRANSFERS`, `SECURITY`), and
    `POST /api/v1/wealth/notifications/read` marks one or all; each one links
    to the asset, the order history, the transfer or the Security page it is
    about.
  - Nothing is stored twice: `kyc.v_notificaciones` projects what is already
    recorded (price targets reached, savings plan purchases made or skipped,
    SPEI settled, returned or received, each step of a clarification,
    beneficiaries and W-8BEN, and the security changes including a sign-in
    from a device the account had not used in 180 days), and only the read
    marks are new (`kyc.notificaciones_leidas`, per client, with RLS). The
    view reads nothing from `aml` and no internal state: a client whose funds
    are on hold reads their notifications like anyone else, and a skipped
    purchase says only that it was not available (no tipping off). No client
    screen says "alert" in the singular.
  - Real time over the vault's WebSocket: the database announces a security
    change or a read mark (`notifications.changed`, counts only), and anything
    that moves the vault has the bell read its counts again, so the badge is
    right in every tab.
  - Price alerts (migration 0024) feed it: an asset's page keeps its Price
    alerts card (`components/markets/price-alerts.tsx`) and "Price target
    reached" still shows at the top of any dashboard page
    (`components/markets/price-target-notices.tsx`); dismissing it marks that
    notification read, so the notice and the center never disagree.
  - Left: Web Push delivery (a service worker; iOS delivers it only to an app
    installed on the home screen) and volatility warnings.
- [ ] **31. Market Data Paywalls** (In-app subscriptions for Nasdaq/CME real-time data)
  - Waits on redistribution agreements with the exchanges.
- [ ] **32. Referral Engine** ("Invite & Earn" gamification and unboxing)
