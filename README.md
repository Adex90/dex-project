# Synthetic Capital

A 100%-reserve custody vault and treasury for Mexico (*Bóveda de Custodia
Patrimonial y Tesorería*; the Rothbardian warehouse model). Fractional
reserve is impossible by construction: the rules are enforced by PostgreSQL
(triggers, CHECK constraints and per-role privileges) and checked again by
the Rust backend. It is not a credit institution, and nothing the platform
shows calls it a bank: the Ley de Instituciones de Crédito (art. 105) keeps
"banco" and similar words for authorized institutions.

| Entity | What it does | Rule enforced in the database |
|---|---|---|
| **IFPE** (sight vault) | Deposits, withdrawals, transfers | Client liabilities == liquid reserve in custody, checked at every COMMIT (`SC_RESERVA_100`). This money is never lent. |
| **SOFOM** (credit) | Fixed-term mutuum contracts and loans | A loan is disbursed only if 100% funded by mutuums maturing **on or after** the loan (`SC_CALCE_PLAZOS`, `SC_FONDEO_INCOMPLETO`). No early withdrawal. |
| **Allocated gold** (in a *fideicomiso*, off balance sheet; migration `0036`) | Milligrams of fine gold bought, sold, sent between clients and paid out as MXN by SPEI | Client milligrams == the gold reserve (`SC_RESERVA_ORO_100`), and each trust's reserve <= its numbered bars in custody (`SC_LINGOTES_RESPALDO_100`), at every COMMIT. |
| **Isolation** | | Separate `ifpe` / `sofom` schemas and roles; every transaction runs under `SET LOCAL ROLE`. The bridge role cannot touch loans. |

Further rules enforced in the database (migration `0003`):

- **SOFOM liquidity:** cash always covers the unlent principal of every active
  mutuum. Interest and loan losses are paid from SOFOM capital, never from
  another investor's money.
- **Write-offs:** a defaulted loan can be written off only when capital
  absorbs the loss. Its funding mutuums are then released and repaid in full.
- **Value dates:** mutuums start and loans are disbursed *today*. No
  back-dating is allowed, so no-early-withdrawal cannot be bypassed.
- **Sessions:** every request rechecks the JWT's role and revocation state
  against the database.

Integrity checks (migration `0004` and the backend):

- **Balances are bound to the ledger.** Shadow balances are written only by
  the ledger's insert triggers. At every COMMIT a balance that the ledger does
  not justify is rejected (`SC_SALDO_SIN_LEDGER`), even if the reserve totals
  still match.
- **Reserve cuts cannot be forged.** The database rejects a cut whose leaves
  differ from the live balances, whose leaf hashes are wrong, or whose ledger
  anchor is not the current head or moves backwards. The backend also replays
  the whole ledger before publishing a cut.
- **Truncation is detectable.** Every cut publishes `(secuencia_ledger,
  hash_ledger)`, and the full anchor history is public. The chain audit checks
  every anchor, replays every balance and checks the IFPE<->SOFOM mirror
  entries and each mutuum's terms hash.
- **Proofs are checked in the browser.** The dashboard verdict requires that
  the leaf is the customer's own account, that every path turns where the
  leaf's index dictates, and that the cut, asset roots included, matches the
  public, unauthenticated copy (`GET /reserva/cortes/{id}`). Asset positions
  have their own trees in the same cut (migration `0018`, "Proof of Reserve:
  positions and the Solvency Explorer"), and so do the dollars (`0030`) and
  the allocated gold, with the list of the trust's numbered bars (`0036`).

## SPEI (interbank transfers, migrations `0005` and `0008`)

Real transfers through a settlement partner such as STP. SPEI moves only the
IFPE vault and its custody reserve; the SOFOM never sees it.

- **Receiving:** `POST /api/v1/spei/webhook/inbound`, signed with HMAC-SHA256
  (`X-Spei-Firma: t=<unix>,v1=<hex>` over `<t>.<raw body>`, 5-minute window,
  constant-time check, two secrets during rotation). In one transaction:
  the client's balance and the custody reserve go up by the same amount, the
  DEPOSITO enters the hash chain, and the payment is logged in
  `ifpe.spei_inbound`. The reply follows STP: `confirmar`, or `devolver`
  with the Banxico cause when the CLABE is unknown (1), the account is blocked
  or has no KYC (2), or it is closed (3). Authenticated notifications that
  cannot be used are quarantined and returned (14), never answered with a 4xx.
  A return (`tipoPago` 0, 16, 17, 18, 23, 24, or any notification carrying
  `claveRastreoDevolucion`) is applied to its order, which is refunded once;
  the database refuses to book a return as an ordinary credit, and requires
  it to come back to the order's originating CLABE for the amount sent. A
  return that matches no order, or whose reversal is impossible (closed
  account: the order is flagged for manual review), is quarantined and
  answered `confirmar` (`CUARENTENA`): SPEI does not allow returning a return.
  An operator can enter a return by hand (`clave_rastreo_devolucion` on
  `POST /api/v1/operaciones/depositos`) only for a settled order that the
  provider, queried at that moment, reports as returned, and never for their
  own order. A later notification with the same identity that names another
  order is held for review, not confirmed as a repeat.
- **No double credit:** a payment's identity is issuing participant + tracking
  key + operation date (Banxico makes the tracking key unique per participant
  per day). A unique index plus a per-identity advisory lock mean concurrent
  or repeated webhooks credit once. A second check blocks the same payment
  under another identity (an operator typing the calendar date or a wrong
  issuer code, or credits from before 0005); two identities reported by the
  provider are never duplicates of each other. Migration `0008` logs pre-0005
  credits with a canonical identity (origin `LEGADO`), so a new notification of
  the same payment is an idempotent repeat. A webhook that hits the
  possible-duplicate check, or an identity already logged with another amount
  or CLABE, is held without crediting and answered `confirmar`
  (`EN_REVISION`); `GET /api/v1/spei/en-revision` (operator / auditor) lists
  what is still open. The operator resolves it by entering the payment with
  `distinto_de` (the earlier transaction named in the 409) and a `motivo`, by
  voiding a wrong manual entry (below), or by discarding a held notification
  that really is a duplicate:
  `POST /api/v1/operaciones/spei/en-revision/{id}/descarte` (`motivo`,
  `clave_idempotencia`; moves no money, logged in `ifpe.spei_descartes`).
  Pre-0004 credits that kept only the bare tracking key match with the same
  ±7-day window as everything else, so a payer who reuses a tracking key
  every week is not held forever.
- **Sending:** `POST /api/v1/spei/transfer` pays someone else's account. It
  is off unless `SPEI_TRANSFERENCIAS_TERCEROS=true`; otherwise it answers
  422 `TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES` before any money moves, and
  money leaves only for an account linked in the client's own name ("Linked
  accounts and withdrawals"). For every outgoing order, withdrawals
  included, the balance and the reserve go down at once (the money is
  committed to the order and cannot be spent twice), and the order is
  dispatched by a background worker. The worker
  never refunds on a timeout or an ambiguous answer. A rejection counts as
  final only on the first attempt; afterwards (for example "duplicate
  tracking key" on a resend) the order goes to manual review. A first-attempt
  rejection is applied only if, under the order's lock, `intentos_envio` still
  matches the claim (no other dispatcher took the order after the lease
  expired). Right before every `registrar` the worker re-checks its claim
  against the live row (same state, same `intentos_envio`, not in review) and
  renews the lease, and every gateway call is capped at 20 s, far below the
  60 s lease: a slow batch's stale snapshot never registers an order that
  another worker took over, that went to review or that an operator
  refunded. The worker never resends when the provider's operating day may
  have changed since the first call that might have registered the order
  (`registro_incierto_desde`; `SPEI_HORA_CORTE`, default 17:30 Mexico City,
  plus `SPEI_MARGEN_CORTE_SEG`): the provider rejects a repeated tracking key
  only within the same day. A call that provably never reached the provider
  (connection refused) does not count, so orders stuck behind a provider
  outage are sent once it recovers, even after the cutoff. Status queries
  cover every operating date any `registrar` call could have been given. A
  second accepted registration of the same order (another provider id or
  operating date) is logged as an incident and flagged for review. Refunds happen
  only on a first-attempt rejection, a cancellation or a return, exactly once
  (`spei-reverso:<order>`), even when the status webhook, the poller and an
  incoming return all report it. Settled orders are polled for returns during
  `SPEI_VENTANA_DEVOLUCION_DIAS`. An order in manual review that the provider
  never received is refunded by an operator:
  `POST /api/v1/operaciones/spei/enviados/{id}/reembolso` with `motivo` and
  `clave_idempotencia`. It re-queries the provider (it must not have the
  order), requires the dispatcher to have left the order alone for
  `SPEI_ESPERA_RESOLUCION_SEG` (default 900), and is logged in
  `ifpe.spei_resoluciones`, bound by the database to the reversal of an order
  the provider never acknowledged.
- **Database guarantees:** every new DEPOSITO is a logged SPEI or an order
  reversal, and every new RETIRO is an order or an operator correction, each
  created in the same transaction as its record. A separate role (`sc_spei`)
  is the only one that can log incoming payments, change order states or
  refund. Client-facing code (`sc_ifpe`) can only create orders. Account
  owners and CLABEs never change.
- **CLABE:** official mod-10 check digit (weights 3-7-1) in Rust and in
  PostgreSQL. CLABEs live in `ifpe.clabes_asignadas` (STP virtual CLABEs
  `646...` included) and are never reassigned.
- **Reconciliation:** `GET /api/v1/spei/conciliacion` reports, per custody
  account, book reserve plus orders not yet confirmed as settled, orders in
  manual review (settled ones included) and orders with a reconciliation
  incident. A provider result that contradicts an order's final state (for
  example "settled" for an order already refunded) moves no money and is kept
  in the append-only `ifpe.spei_incidentes`.
- **Corrections:** `POST /api/v1/operaciones/spei/recibidos/{id}/correccion`
  (operator) reverses a wrong credit, up to the credited amount.
  `POST /api/v1/operaciones/spei/recibidos/{id}/anulacion` (operator, `motivo`,
  `clave_idempotencia`) voids a wrong manual entry (wrong CLABE or amount): it
  corrects whatever is left of the credit and frees the payment identity, so
  the real payment (webhook or a new entry) is credited to the right account
  as its replacement (`reemplaza_a`). Provider-reported credits cannot be
  voided.

`backend/src/spei/pasarela.rs` defines the gateway interface, with three
implementations that `AppState::nuevo` chooses at startup:

- **STP** (`backend/src/spei/stp.rs`), when `STP_*` is complete: orders
  registered with `registraOrden` and followed with `consultaOrden`, each
  signed with the company's RSA key (PKCS#1 v1.5, SHA-256) over STP's
  pipe-delimited "cadena original", over HTTPS with the company's client
  certificate (mutual TLS, hyper + rustls). Only a validation error STP
  documents is a rejection the dispatcher refunds; anything else (a
  duplicate, an HTTP error, no answer) is an unknown outcome that is queried
  again, never refunded. STP's 34 order states map conservatively: settled
  (LQ, TLQ), returned (D, TD), cancelled (CN, CL, CA, RA, RL, RB, EL, TCL),
  in progress for every other one ("to be returned", XD, included).
- **The simulated gateway**, only with `MODO_DEMO`. It reproduces STP's
  behaviour, including duplicate rejections on resend and delayed status
  queries, and moves no money.
- **None** (`PasarelaNoConfigurada`) outside `MODO_DEMO` without `STP_*`:
  nothing can be sent. The dispatchers do not run, and withdrawals,
  `POST /spei/transfer` and linking answer 503 (`SPEI_NO_DISPONIBLE`,
  `VINCULACION_NO_DISPONIBLE`) before anything is written.

The same interface carries the 1-cent check that links a client's bank
account and reports its CEP holder (`titular_cep`; with STP, the CEP comes
through the signed webhooks: "Linked accounts and withdrawals").
DEPLOYMENT.md §10.9 covers STP's configuration.

## Digital onboarding and biometric KYC (migrations `0006` and `0017`)

Remote identification of individuals (CNBV / Ley Fintech, AML/CFT): personal
data, INE (front and back) and a liveness selfie matched against the
credential photograph, plus the client's declarations and the signed
agreements. Clients do it in the dashboard, at `/dashboard/verify`.

- **Strict gating, enforced by PostgreSQL row-level security.** A client
  whose KYC is not `VERIFICADO` cannot receive deposits (SPEI or simulated),
  transfer, withdraw or invest in a mutuum. Policies on `ifpe.transacciones`,
  `sofom.contratos_mutuo` and `sofom.creditos` evaluate the client's current
  state on every insert, so verifying or revoking a client changes what it can
  do in the same transaction. This holds even if the backend skips its own
  checks. The only exceptions are not client operations: the refund of the
  client's own failed SPEI order, an operator correction, the maturity of a
  signed mutuum, and compliance holds.
- **One source of truth:** `kyc.kyc_perfiles.estado_kyc` (`PENDIENTE`,
  `EN_REVISION`, `VERIFICADO`, `RECHAZADO`). `kyc.clientes.estatus_kyc` is a
  mirror maintained by the database; no application role can write it.
- **Who can decide.** `sc_kyc` (client routes) can only edit a `PENDIENTE`
  file and send it to review; RLS makes every other file invisible to its
  updates. Only `sc_kyc_verificador` (the provider's signed result and
  operators) can verify, reject or reopen. Identity fields freeze once
  submitted, and each submission gets a database-generated verification id.
- **Evidence the database demands:** `VERIFICADO` requires a provider result
  for the *current* submission with a passed liveness check, a valid document,
  OCR whose CURP and voter key equal the file's, and a similarity score of at
  least `kyc.parametros.umbral_score_minimo`. For an automatic approval the
  result must come from the same transaction. For a manual approval it must
  reach `umbral_revision`, and the operator is recorded and cannot be the
  client. Thresholds and attempts live in `kyc.parametros`
  (`KYC_SCORE_MINIMO`, `KYC_SCORE_REVISION`, `KYC_MAX_INTENTOS` set them at
  startup).
- **Validation:** CURP (structure, date, state, RENAPO check digit, and
  letters vs the name as a warning), RFC (SAT check digit, same date as the
  CURP), INE voter key (birth date and sex vs the CURP), CIC, credential
  validity, and the ICAO 9303 TD1 MRZ check digits, cross-checked against the
  file. Warnings send the case to human review instead of auto-approval.
- **Audit:** `kyc.kyc_auditoria_biometrica` (immutable) keeps the score,
  liveness, document and OCR checks, applied threshold, origin IP and user
  agent, the signed raw result, and SHA-256 fingerprints of the images. The
  images themselves are not stored. `kyc.kyc_historial` records every
  transition with its role and operator. Express consent to biometric
  processing (LFPDPPP sensitive data) is required and kept with the
  submission.
- **Provider:** `backend/src/kyc/biometria.rs` defines the interface. Results
  are HMAC-signed JSON (`X-Kyc-Firma`, same scheme as SPEI) and always go
  through the same path, whether the provider answers immediately or later on
  `POST /api/v1/kyc/webhook`. Replays are idempotent, and a result for an
  outdated submission is refused. The score is read from the exact JSON text,
  never through a float.
- **Simulated provider = demo only (fails closed).** The bundled
  `ProveedorSimulado` only checks that the camera frames differ, and its "OCR"
  echoes the declared identity. It is installed only with `MODO_DEMO=true`.
  Otherwise `/kyc/verificar` answers 503 `KYC_PROVEEDOR_NO_DISPONIBLE` without
  using an attempt, and the database refuses results from `simulado` unless
  `kyc.parametros.permite_proveedor_simulado` is set (startup sets it from
  `MODO_DEMO`). A certified provider (passive/active liveness, 1:1 face match,
  INE nominal-list and RENAPO validation) plugs in behind the same trait.
- **Attempts are fair and bounded** (migration `0007`):
  - A provider failure, or a request cut off before the result is recorded,
    gives the attempt back.
  - An operator who asks for a new submission always leaves at least one
    attempt.
  - A CURP with 3 rejected results in *other* accounts in 30 days is blocked,
    so attackers cannot cycle accounts against one identity.
  - Probing whether a CURP belongs to a customer (`409 IDENTIDAD_EN_USO`)
    counts against a per-account limit.
  - `GET /kyc/expediente` reports these locks (`bloqueo`: `SIN_INTENTOS`,
    `CONFLICTOS_IDENTIDAD`, `IDENTIDAD_BLOQUEADA`, with
    `intentos_restantes = 0`) and the account status (`estatus_cliente`,
    e.g. `SUSPENDIDO`), so the client is never offered an attempt the
    database will refuse.
  - Clients never see the exact similarity score or the threshold, not even
    in the text of the findings; operators do, and an operator's verdict
    must name the submission (`verificacion_id`) they reviewed.
  - `coincide_identidad` in the audit log means the INE reading matches the
    declared identity (and the provider analyzed the images sent); the face
    match, liveness and document checks have their own columns.
  - `/kyc/verificar` runs at most 8 at a time, and cheap checks run before
    any image is decoded.
- **Declarations and agreements** (migration `0017`). `POST /kyc/verificar`
  also carries:
  - `declaraciones`: the client's occupation, the source of their funds
    (`SALARIO`, `NEGOCIO_PROPIO`, `HONORARIOS`, `INVERSIONES`, `PENSION`,
    `HERENCIA_O_DONACION`, `VENTA_DE_BIENES`, `APOYO_FAMILIAR`) and whether
    they are, or were in the last year, a politically exposed person (PEP),
    or a PEP's spouse, relative or close associate (`declara_pep`);
  - `contratos`: the version accepted and the three documents:
    `CONTRATO_CUENTA` (the account and custody agreement with Synthetic
    Capital, S.A.P.I. de C.V.), `AVISO_PRIVACIDAD` (the privacy notice) and
    `DECLARACION_VERACIDAD` (the sworn statement).

  The backend refuses a missing document (422 `KYC_SIN_ACEPTACION`) or an
  outdated version (422 `KYC_CONTRATOS_DESACTUALIZADOS`), and the database
  checks again on submission (`KYC_DECLARACIONES_INCOMPLETAS`,
  `KYC_CONTRATOS_SIN_ACEPTAR`). It requires the version in force
  (`kyc.parametros.contratos_version`) and stamps the time itself; with the
  submission's IP and browser (above) that makes a simple electronic
  signature. The answers freeze with the identity. `GET /kyc/expediente`
  returns them, the version in force (`contratos_vigentes`) and when the
  client accepted. On verification, occupation and source of funds are
  copied to `kyc.clientes`.
- **A declared PEP is approved by a person.** The automatic check never
  verifies such a file: an approving provider result sends it to review
  (`EN_REVISION`, with a warning the client sees), and the database refuses
  `VERIFICADO` for it unless an operator decides
  (`POST /operaciones/kyc/{id}`, from the operations console: "Operations
  console" below). On verification the client is marked PEP and its risk
  level becomes `ALTO`, which the AML engine weighs; the AML log records
  `RIESGO_CLIENTE_ELEVADO`.
- **The wizard** (`frontend/src/app/dashboard/verify`), where the KYC
  banner's "Complete verification" leads (`/auth/onboarding` redirects to
  it), in four steps under a gold progress bar:
  1. identity: legal name, CURP and RFC checked as typed, the date of birth
     and nationality read from the CURP, and the address
     (`POST /kyc/perfil`);
  2. the INE: both sides by camera, upload or drag and drop, re-encoded and
     previewed in the browser, and the printed details;
  3. biometric consent and the liveness check (the frames stay in memory
     until submitted), then the three declarations, none with a default;
  4. a review of every answer, each part with Edit, the three agreements
     accepted one by one, and "Submit for Verification".

  Then the status page. When the file is `VERIFICADO` (at once with the
  simulated provider) the page reloads the dashboard's summary, so
  deposits, withdrawals and trading unlock without a page reload.
- **Identity squatting:** CURP, RFC and voter key are unique only among
  submitted or verified files. A value merely typed at sign-up blocks no one.
- **No side doors** (`0007`): only the bridge role (`sc_puente`) writes
  `TRASPASO_A_SOFOM` / `RETORNO_DE_SOFOM`. Every `RETORNO_DE_SOFOM` must be
  the maturity of a real contract: its SOFOM `RETORNO_A_IFPE`, same amount and
  transaction, back to the account that funded that contract. Mutuum
  contracts belong to the owner of both their accounts, and SOFOM accounts
  never change owner. A loan's borrower is fixed, and disbursing requires
  their KYC to be valid. A transfer to an account that cannot receive returns
  a generic `DESTINO_NO_ACREDITABLE`, so another customer's KYC or
  blocked-list status is never revealed.

## AML/CFT monitoring (PLD/FT, migration `0009`)

Transaction monitoring for the Disposiciones de PLD/FT, in its own `aml`
schema. **The database is the only scorer:** `aml.evaluar_operacion` computes
the score from the ledger itself, so a client or a buggy route cannot pass a
verdict. Rust only passes the facts of the operation it is about to write.

- **Every money path is evaluated before it writes**, per client and across
  every channel: incoming SPEI (webhook, operator capture, demo), internal
  transfers in and out, outgoing SPEI, mutuum investment, credit disbursement
  and repayment. A per-client lock (the IFPE account row, then an advisory
  lock) is taken before any window query, so concurrent deposits see each
  other. A ledger row that somehow arrives without an evaluation gets a
  `DIFERIDA` marker and a `COBERTURA` notification; the worker scores it.
  The facts an evaluation declares are checked at COMMIT against its ledger
  row (type and direction, channel, owner, amount and key; holds, releases,
  reversals and corrections admit no evaluation), and each transactional role
  may only evaluate its own channels (`sc_spei` incoming SPEI, `sc_ifpe`
  transfers and outgoing SPEI, `sc_puente` the mutuum): a role cannot forge
  an alert, a freeze or a blocked attempt for a channel it does not operate.
- **Rules** live in `aml.reglas_riesgo` (versioned, rows immutable) and the
  thresholds in `aml.parametros`. Inline (windows up to 24 h): R01 relevant
  operation (quarterly register, not an alert), R02 fragmentation (fires again
  on every further sub-threshold credit once the 24 h sum reaches the
  threshold), R03 high-risk client and R04 out of profile (one alert per
  client, direction and day; a false positive silences them for the rest of
  the day), R05 structuring (in-band credits; the ALTO band is 25% wide with
  frequency 3, so two ordinary credits of a PEP do not freeze), R12 frequent
  structuring (at least 5 credits in the wide band [50%, 100%) of the
  threshold summing at least 600,000: catches amounts kept one peso below the
  R05 band), R07 daily volume, R08 frequency, R11 rapid pass-through (only
  money that credited the vault counts as inflow, not a loan repayment; only
  outflows to counterparties that each take at least 10% of the inflow count,
  so a dispersed payroll is not pass-through); modifiers for PEP, high-risk
  geography, risk tier and new accounts; R09 Blocked Persons List. Batch worker: R20 slow
  structuring (7 and 30 days), R21 monthly volume vs declared income, R22/R23
  fan-in and fan-out, R24 48-hour pass-through, R25 circular flows between
  clients, R26/R27 one payer or one beneficiary shared by several clients.
  Score = primary points + modifiers (capped at 100): <30 BAJO, 30–59 MEDIO,
  60–84 ALTO, ≥85 CRITICO. Every rule allowed to freeze (R05 90, R11, R12 and
  R20 85) reaches CRITICO on its own, so an aged BAJO or MEDIO account is
  frozen like a new one. Changing a rule or a parameter (including the
  observation-mode kill switch) is a proposal that a second officer approves;
  a deactivated rule can be re-activated the same way. Proposals and unfreeze
  requests can only be created `PENDIENTE` by an officer and decided by the
  officer acting in the decision function (a row inserted already approved is
  rejected). A same-day sale followed by a purchase that takes most of the
  proceeds to one counterparty is indistinguishable from pass-through and is
  frozen for review; a purchase paid from earlier savings is not.
- **Freeze semantics.** An automatic freeze needs a CRITICO score, a fired
  rule allowed to freeze, and observation mode off; profile factors alone
  never freeze. A freeze is per client: the IFPE account goes to
  `CONGELADO_PREVENTIVO`, mirrored one-to-one by an `ACTIVO` row in
  `aml.congelamientos` (checked at COMMIT). A database guard then rejects
  every outgoing movement (transfer, SPEI, mutuum, credit disbursement) even
  if the backend skipped its checks. A blocked attempt commits the
  evaluation, the alert and the freeze **without any ledger row**. Incoming
  money is never refused: it is credited and then held (`RETENCION`, so the
  100% reserve and the shadow balances are unchanged), covering the pattern
  funds; every later credit to a frozen client is held in full. Refunds,
  maturities and operator corrections still work; a correction is recognized
  by its `ifpe.spei_correcciones` record, not by its key, and a SPEI order can
  never use a reserved ledger key (`spei:`, `spei-reverso:`,
  `spei-correccion:`, `ret:`, `lib:`). SPEI orders of a frozen client that the
  provider provably does not have (pending, no `registrar` call that could have
  registered them, not in manual review) are not dispatched, including an
  order already claimed whose call never reached the provider and a freeze
  that commits between the claim and the first `registrar` call.
- **Four-eyes.** One officer may tighten (take, escalate, confirm, freeze).
  Unfreezing, releasing holds and approving a false positive while the client
  is frozen need a second officer, enforced in the database
  (`SC_AML_CUATRO_OJOS`), as is acting on one's own client record
  (`SC_AML_AUTORESOLUCION`). An unfreeze either releases the holds or keeps
  them for a later, separate release request. A false-positive proposal is
  bound to the unfreeze request it was made under: only approving that request
  resolves it (a hold release on an older freeze does not), and rejecting it
  withdraws only its own proposals. New evidence merged into a proposed alert
  withdraws the proposal (`ALERTA_FP_RETIRADO`), and no request is approved
  while a proposed alert has evidence newer than its proposal. A false
  positive sets a suppression watermark per rule and direction, so the
  reviewed movements do not re-freeze the client, while unreviewed movements
  in the other direction still count.
- **No tipping off.** A frozen client gets one constant error for every
  blocked operation (`422 OPERACION_NO_DISPONIBLE`, the same bytes whatever
  the reason), keeps seeing `"estado": "ACTIVA"`, and sees a hold only as a
  neutral "Retención temporal". `/yo`, `/tablero` and `/auth/registro` no
  longer return the risk tier or PEP flag. Freezing, lifting and CONFIRMAR
  change nothing a client can read: the account's and the client's
  `actualizado_en` keep their value when only the AML state or the risk tier
  changes (a ledger movement still moves them). Operator holds
  (`POST /operaciones/retenciones`) look exactly like AML holds in the
  client's ledger: the same `ret:<id>` / `lib:<id>` keys and neutral concepts,
  with the operator's reason and key kept in `ifpe.retenciones_operador`
  (before, an operator hold carried `op:<operator>:<key>` and the operator's
  text, so a `ret:` hold could only be AML). Senders to a frozen client see a
  normal success. Client roles have no access to the `aml` schema at all,
  including `sc_auditor`, which serves `/tablero` and `/reserva/prueba`.
- **Risk tier.** `kyc.clientes.nivel_riesgo_pld` feeds the score (R03, the
  per-tier bands, M03) and CONFIRMAR raises it to ALTO. The operator's KYC
  dictamen (`POST /operaciones/kyc/{id}`) still assigns it at onboarding, but
  it cannot lower it while the client is under AML review (an open or
  confirmed alert, or an active freeze): the database keeps the tier without
  an error, so an operator cannot probe for a case, and logs
  `RIESGO_CLIENTE_REDUCCION_DENEGADA`. Every tier change made outside the
  compliance functions is logged in `aml.bitacora` with the operator (or the
  database user) as actor. The dictamen answers with the client projection
  (no tier, evaluation time or PEP flag), and an empty dictamen is a 400.
  Lowering the tier of a confirmed client is a schema-owner action, and it is
  logged too.
- **Deadlines and audit.** Alerts carry the UIF reporting deadline (60 days,
  24 h when urgent). `aml.bitacora` is append-only with a canonical hash per
  row, sealed by the worker in chained batches by transaction id (each seal
  covers only transactions that had already finished, so a late commit never
  looks like tampering). The worker records the last verified seal in
  `aml.verificaciones_bitacora`; `GET /api/v1/aml/bitacora/verificacion`
  re-verifies from there (rows, seal chain and the unsealed tail), which stays
  within the request limits however long the log grows; a failed verification
  is kept forever. A full verification is `aml.verificar_bitacora(1)`, run by
  the schema owner or by a login granted `sc_auditor_pld` (a role that can
  run that function and nothing else in `aml`). Every case-file view is
  logged.
- **Batch worker** (`AML_MONITOREO_INTERVALO_SEG`, default 300 s, 0 disables;
  `AML_MONITOREO_LOTE` ledger rows per cycle): one instance at a time (a
  lease of at most 600 s in `aml.monitoreo_estado`, fenced by a token: only
  the holder renews it, records the cycle's range, advances the watermark or
  releases it; it is renewed between steps). It scans the clients that moved
  since its ledger watermark with the batch rules evaluated at the times of
  their movements in the range (a lagging worker sees what a punctual one
  would; a range starting more than 24 h ago raises a `COBERTURA` notice), and
  the network rules. The watermark only advances up to the range the cycle
  recorded, never past the ledger heads. A batch alert is not duplicated while
  open; after it is closed, a pattern with evidence newer than the closure
  opens a new alert (and may freeze). The network rules apply each client's
  false-positive watermark. Reading a client's 30 days takes no lock; the
  client lock (without waiting) only covers creating alerts and freezing, so
  a long sweep never times out that client's money paths. A client whose sweep
  fails three cycles running is quarantined (`COBERTURA` notice), stops holding
  back the watermark and is retried separately. The worker also re-scores
  `DIFERIDA` markers, raises SLA and UIF-deadline notifications on the server
  clock (a caller-supplied instant is honored only for the schema owner),
  seals and verifies the audit log and delivers the notification outbox to the
  log (`target: "aml"`, codes and folios only). Nothing uses `pg_notify`.
- **Roles.** `CUMPLIMIENTO` (compliance officer) has the console;
  `AUDITOR` reads it; `OPERADOR` and `CLIENTE` get 403 on every console
  route, checked before the path, query or body is read (a malformed request
  still gets 403, so the request schema cannot be explored). The database
  repeats the role check in every function. Nobody sees a case about
  themselves: an officer or auditor who is the subject of an alert (an
  `INTERNA_PREOCUPANTE` case) does not see it, its restriction, its four-eyes
  request, its notifications or their relevant operations; the summary
  counters leave them out, and the case file and client review answer 404 as
  if they did not exist. Officer POSTs take a `clave_idempotencia` (201 when
  performed, 200 on a replay, 409 when the key was used for something else).
- **Console.** The feed polls by a change marker that also covers what each
  row embeds: a change of the linked restriction (lift, confirmation, SLA) or
  of the client (risk tier, PEP flag, name) moves the alert's `actualizado_en`,
  so every open console drops the "Client restricted" lock after a lift. An
  action refused because the case changed meanwhile (409, e.g. another officer
  took the alert) reloads the case file with the conflict message; a 401 ends
  on the sign-in page with the "session expired" notice; a deep link with a
  rule code or alert id the API rejects is ignored ("Alert not found") instead
  of being retried forever. Internal users are named after their role and the
  local part of their email ("Cumplimiento oficial1"), so the requester,
  proposer and approver of a four-eyes decision are distinguishable.

| Method | Route (`/api/v1/aml/...`) | Access |
|---|---|---|
| GET | `resumen`, `alertas` (filters, cursor, change polling) | officer, auditor |
| GET | `alertas/{id}` (case file), `clientes/{id}` (client review) | officer, auditor (logged) |
| POST | `alertas/{id}/resolver` (TOMAR, LIBERAR, ESCALAR, CONFIRMAR, FALSO_POSITIVO) | officer |
| POST | `alertas/{id}/reporte-uif` (UIF/SITI folio, once) | officer |
| POST | `clientes/{id}/congelar` (manual freeze) | officer |
| GET | `congelamientos`, `solicitudes`, `notificaciones`, `relevantes` | officer, auditor |
| POST | `congelamientos/{id}/solicitudes` (unfreeze or release request) | officer |
| POST | `solicitudes/{id}/decision` | a second officer |
| GET | `reglas`, `propuestas` | officer, auditor |
| POST | `propuestas`, `propuestas/{id}/decision` | officer; a second officer decides |
| GET | `bitacora/verificacion` | officer, auditor |

The legacy `kyc.alertas_pld` is now read-only history: open alerts were copied
into `aml.alertas` and `GET /api/v1/operaciones/alertas` was removed.

**Residual risks (accepted, with the reasons).**

- *A sender can infer a hold on the recipient from the ledger position.* A
  hold on an internal transfer to a frozen client (or on a credit that scores
  CRITICO) is written in the sender's own transaction, so it takes the
  ledger sequence right after the sender's TRANSFERENCIA. The live ledger
  head is public (`GET /api/v1/reserva/estado`), every published snapshot
  anchors (`secuencia_ledger`, `hash_ledger`), and clients see `secuencia`
  and `hash_anterior` of their own rows, so on a quiet ledger a sender can
  tell that another row followed their transfer in the same transaction.
  It is not fixed because both ways out weaken an invariant: writing the hold
  in a later transaction would leave the credit unheld between the two commits
  (the deferred `SC_AML_RETENCION_FALTANTE` check exists to forbid exactly
  that), and hiding positions from clients does not help while the head is
  public for Proof of Reserve (per-account chains would be a new ledger
  design). Concurrent traffic adds noise, the gap does not say why the row
  is there, and repeated probing transfers count towards R08 (frequency).
- *The database four-eyes check trusts the officer id the backend passes.*
  All officers share the `sc_aml` database role, so the officer functions take
  the acting officer as a parameter: the database checks that the id belongs
  to a `CUMPLIMIENTO` user, is not the subject and differs from the first
  officer, but it cannot tell whether the session really is that officer.
  The backend binds the id from the verified JWT (checked against the
  database on every request) and `sc_aml` is granted only to the application
  user, so abusing this needs code execution as the application or its
  database credentials, which can already `SET ROLE` to every `sc_*` role.
  A real fix needs per-officer database identities (or single-use tokens
  issued at login and consumed by the officer functions). Every bitácora row
  records the database user and role next to the officer.
- *Hold timing.* Operator and AML holds now have the same shape, but an AML
  hold still lands in the same transaction (and instant) as the credit it
  holds, for the credited or pattern amount, while an operator hold stands
  alone. A client who studies their ledger can still guess that a hold that
  arrives with a credit came from monitoring. Seeing funds on hold is an
  accepted residual (spec §7); the hold cannot move to a later transaction
  for the reason above.
- *Staff seen as counterparties.* The subject filter covers records whose
  client is the officer. An officer who only appears in another client's
  alert (as a transfer counterparty or as a member of an R25-R27 network) can
  still open that alert.

## Authentication and two-step verification (migration `0010`)

- **Who.** Two-step verification (TOTP, RFC 6238: SHA-1, 6 digits, 30 s) is
  **mandatory for every staff role**: `OPERADOR` (the back-office
  administrator), `AUDITOR` and `CUMPLIMIENTO`. Clients may turn it on.
- **The session in a browser** (`backend/src/auth/cookie.rs`). The JWT is set
  in a cookie of its own, `__Host-sc_sesion_<session id>` (`HttpOnly`,
  `Secure`, `SameSite=Strict`; on a plain-http `FRONTEND_ORIGIN`, for
  development, `sc_sesion_<session id>` without `Secure`), and never appears in
  a response body. Signing in keeps the cookies of four other sessions.
  - Every request must also name its session in `X-Sesion-Id` (the `sesion_id`
    of the sign-in's answer, not a secret). The cookie alone answers 401, so
    another site cannot use it, and two tabs can hold two accounts.
  - The frontend and the API must be on the same site: a `SameSite=Strict`
    cookie does not travel between unrelated domains.
  - A client that is not a browser (no `Origin` or `Sec-Fetch-Site` header) gets
    the token in the body and sends `Authorization: Bearer`.
- **Sign-in.** `POST /api/v1/auth/login` answers `estado`:
  - `OK`: a session (clients without two-step verification);
  - `2FA_REQUIRED`: the password was right; `token_mfa` (5 minutes) and the
    code (or, for a client, one of their recovery codes, migration `0027`)
    go to `POST /api/v1/auth/verify-mfa`;
  - `MFA_ENROLLMENT_REQUIRED`: staff without two-step verification;
    `token_inscripcion` (15 minutes) calls `POST /api/v1/auth/mfa/email-code`,
    then `POST /api/v1/auth/mfa/setup` with the emailed code (secret,
    `otpauth://` URL and its QR code as an SVG) and
    `POST /api/v1/auth/mfa/enable` with the first code, which starts the
    session.

  A password alone never gives staff a session.
- **The first factor needs more than the password** (`auth/primer_factor.rs`).
  Whoever enrolls an account's first authenticator app or passkey decides who
  confirms everything after it. So a person with neither also proves they read
  the account's email:
  - `POST /api/v1/auth/mfa/email-code` emails an 8-character code (40 random
    bits, 10 minutes) and answers an `email_token` that carries only the code's
    HMAC, bound to the person, their email and their session. Nothing is stored;
    revoking the person's sessions also voids it.
  - `mfa/setup` and `passkeys/register/start` take `{ email_token, email_code }`
    (403 `CODIGO_CORREO_REQUERIDO`, 422 `CODIGO_CORREO_INVALIDO`).
  - A client also needs an open step-up window, for the code and for the secret.
    With a factor already enrolled, that step-up uses it and no code is asked.
  - **Fails closed:** without an email provider, outside `MODO_DEMO`, nobody
    enrolls a first factor (503 `CORREO_VERIFICACION_NO_DISPONIBLE`), **new
    staff included**. The simulated mailbox sends nothing, so in a demo the
    answer carries the code (`demo_code`).
  - A generated secret not confirmed within 15 minutes expires (422
    `MFA_SIN_CONFIGURAR`), so one generated before this rule existed is useless.
  - Staff who have not enrolled yet cannot reset their password by email (the
    answer does not say so): the mailbox alone would then be enough for both.
    The schema owner resets it.
- **Enforcement.**
  - Access tokens carry `mfa`, and every request re-checks the database (role,
    revocation, two-step verification still on).
  - Staff without a verified second step get `403 MFA_REQUERIDO` on every
    endpoint, and the AML console checks it again at its boundary.
  - The partial tokens have their own audiences and a key derived from
    `JWT_SECRET`, so they never pass as access tokens.
- **Codes.** A code is accepted within ±1 step and never twice
  (`totp_ultimo_paso`). Wrong codes count with wrong passwords: the fifth
  failure locks the account for 15 minutes. A correct password does not reset
  the counter while the code is missing, so repeating it buys no extra guesses.
  Nor does a password reset by email, while two-step verification is on.
- **Secrets at rest.**
  - The TOTP secret is encrypted by the backend (AES-256-GCM, key
    `MFA_CLAVE_CIFRADO`, kept outside the database). The associated data binds
    the ciphertext to its owner.
  - The database rejects any other format, so a cleartext secret does not fit,
    and stores password-reset tokens only as SHA-256 hashes.
  - Only the `sc_auth` role reads these columns; `sc_kyc` lost its table-wide
    `SELECT`.
  - Once two-step verification is on, only the schema owner can turn it off or
    change the secret (trigger). That change, like every enrollment, code and
    reset, is recorded in `kyc.eventos_autenticacion` (immutable).
- **Lost device.** The DBA, as the schema owner (`scripts/db-client.sh` on a
  single host, `scripts/db-tunnel.sh --psql` on AWS), runs:

  ```sql
  UPDATE kyc.credenciales
     SET mfa_enabled = FALSE, totp_secret = NULL, totp_ultimo_paso = NULL, tokens_validos_desde = now()
   WHERE cliente_id = '<id>';
  ```

  The person enrolls again at the next sign-in.
- **Password reset.**
  - `POST /api/v1/auth/password/forgot` always answers 202 with the same body.
  - The emailed link carries a 256-bit token in its URL fragment
    (`/auth/reset-password#token=...`), so it never reaches server logs.
  - The token expires in 30 minutes and works once. Requests less than a minute
    apart send no new email.
  - `POST /api/v1/auth/password/reset` sets the new password, unlocks the
    account and **revokes every session**. Two-step verification stays on.
  - The email goes through a transactional email provider over HTTPS
    (`CORREO_API_URL`, `CORREO_API_KEY_FILE`, `CORREO_REMITENTE`; Resend's
    sending contract, DEPLOYMENT.md §10.10), sent in the background so the
    202 takes as long whether or not the account exists. With `MODO_DEMO`
    the email goes to an in-memory mailbox for the tests, and nothing is
    sent. Outside `MODO_DEMO` without a provider, `forgot` answers 503
    `CORREO_NO_DISPONIBLE` for every address alike. The token is never
    logged, by either.
- **Sessions.** Staff sessions last `JWT_TTL_PERSONAL_MINUTOS` (default 30).
  Turning on two-step verification or resetting the password revokes every
  other session. Since migration `0019` each session is a row of its own
  (below, "Security Center: per-device sessions").
- **Key rotation.** Set the old key as `MFA_CLAVE_CIFRADO_ANTERIOR` and the new
  one as `MFA_CLAVE_CIFRADO`, then run `synthetic-capital migrar`: it
  re-encrypts every secret with the new key. Then remove the old one.

## Request hardening, rate limits and row-level security (migration `0011`)

- **No mass assignment.** Every type a handler reads with `Json<T>` or
  `Query<T>`, and every struct nested in one, has
  `#[serde(deny_unknown_fields)]`. A field the API does not define (`"rol"` in
  a sign-up, `"comision"` in a transfer, `?cliente_id=` on a list) is rejected
  with `400 VALIDACION` (`unknown field ...`) instead of being ignored.
  - `tests/entrada.rs` scans the source: a new request type without the
    attribute, or an open `serde_json::Value` field not on its reviewed list,
    fails the build. One field is open on purpose, `SolicitudPropuesta.cambios`:
    the database validates each key.
  - The provider webhooks are the exception: they read the raw body, check the
    HMAC first and tolerate fields a provider adds.
- **Rate limits per client IP** (`routes/limites.rs`, `tower_governor`): the
  same limits as the nginx edge, enforced again in the service. Over the limit
  the answer is `429 REINTENTAR` with `Retry-After`, exactly as the edge sends.

  | Group | Routes | Default (`HTTP_LIMITE_<GROUP>_POR_MINUTO`, `_RAFAGA`) |
  |---|---|---|
  | `AUTH` | `/api/v1/auth/*` (sign-up, sign-in, two-step verification, password reset) | 5 per minute, burst 10 |
  | `KYC` | `POST /api/v1/kyc/verificar` | 4 per minute, burst 4 |
  | `API` | the rest of `/api/v1`; auth and KYC requests count here too | 600 per minute, burst 50 |
  | `WEBHOOK` | `/api/v1/spei/webhook/*`, `/api/v1/kyc/webhook` (outside the API bucket) | 3000 per minute, burst 200 |

  - The key is the client IP that `IpCliente` reads. Behind the trusted proxy
    (`HTTP_PROXY_CONFIABLE`) that is the last `X-Forwarded-For` hop, never the
    first, which a client could write to dodge the limit or use up someone
    else's. The header counts only on a connection from the proxy's networks
    (`HTTP_PROXY_REDES`; private and loopback ranges by default): whoever reaches
    the service without the proxy is counted by their own address.
  - IPv6 counts per /64. `/salud` and `/vivo` are never limited.
  - Each process counts in memory (`EnMemoria`). With N tasks behind the load
    balancer an address can reach N times the quota, and a restart forgets; the
    global per-IP limit is the WAF's. An exact limit across tasks needs a shared
    store (Redis or ElastiCache) behind the `AlmacenLimites` trait, whose doc says
    what it must guarantee: count atomically, answer within milliseconds and never
    let a request through uncounted when it is down. The account lockout does not
    depend on this: it is in the database.
  - `HTTP_LIMITE_IP=false` turns them off, for tests and load runs from one
    address only.
- **Row-level security per client.** The reads made on a client's behalf (profile,
  IFPE account and movements, SOFOM position, SPEI orders and transfers
  received) run as the role `sc_cliente`, with the client's id in the
  transaction-local setting `sc.cliente_actual` (`db::begin_lectura_cliente`).
  - RESTRICTIVE policies on `kyc.clientes`, `ifpe.cuentas`,
    `ifpe.transacciones`, `ifpe.spei_outbound`, `ifpe.spei_inbound`,
    `sofom.cuentas`, `sofom.contratos_mutuo` and `sofom.transacciones` let it
    see only that client's rows, whatever the query asks for.
  - A transfer between clients is visible to both. Without the setting the
    role sees nothing, and a value that is not a UUID makes the query fail.
  - `sc_cliente` only has `SELECT`. Clients never write rows directly: money
    moves through the ledger roles, which check balances, reserve and AML.
    Nobody deletes movements, accounts or KYC files (immutable ledger, legal
    retention). The policies are `FOR ALL` anyway, so any write ever granted
    stays within the client's own rows.
  - Every other role works as before.
  - This guards against application bugs (a wrong id, a missing `WHERE`), not
    against SQL injection inside that transaction, which could rewrite the
    setting. Against injection, every query is parameterized.
  - Tests: `tests/rls.rs` and `tests/db/0011_rls_por_cliente.sql`.
- **Dependency audits.** Both image builds fail on a known vulnerability (see
  "Dependency audits" under "Running locally").

## Sovereign Vault: snapshot and real-time channel (migration `0012`)

The dashboard's vault (Bóveda Soberana) comes from two client-only routes in
the `API` rate-limit group. Their JSON contract is
`frontend/src/types/vault.ts`; the dashboard's home tab (`/dashboard`) renders
it, with a cash-balance chart rebuilt from the IFPE ledger.

- **`GET /api/v1/vault`** returns the whole vault in one call, read as the
  client with row-level security (`sc_cliente`, one REPEATABLE READ snapshot):
  - `user_id`, `clabe`, and `bank_name` (`SPEI_BANCO_NOMBRE`, default `STP`);
  - `balance`:
    - `available_cash`: the IFPE account's available balance;
    - `invested_assets`: the principal of the client's SOFOM mutuums that are
      in force or matured and not yet settled, plus the market value of their
      positions in the market (migration `0013`);
    - `total_mxn`: available plus held plus invested;
    - `unrealized_pnl_percentage`: (market value − cost of the positions) /
      (mutuums + cost of the positions), in percent. Mutuums are carried at
      cost and their interest is realized at settlement, so only market
      positions move it; `"0.00"` with nothing invested.
  - `reserve_proof`: the Merkle root of the last published reserve cut
    (`zk_root_hash`) and its status:
    - `verified` when that cut covers the deposits and the live reserve is at 100 %;
    - `failed` otherwise;
    - `pending`, with a root of 64 zeros, until the first cut.
  - `holdings`: the client's market positions at the current price
    (`shares`, `current_price`, `total_value`, `daily_change_pct`); `[]` with none.
  - Amounts are decimal strings with 8 decimals, like the rest of the API.
- **`GET /api/v1/vault/ws`** is a WebSocket (`backend/src/boveda/`) that
  pushes every change to the vault.
  - **Authentication.** The browser sends the session's HttpOnly cookie. It
    cannot set headers on a WebSocket, so the session it means travels as a
    subprotocol entry:
    `new WebSocket(url, ["sc.vault.v1", "sesion." + sessionId])`.
    - The server confirms only `sc.vault.v1`.
    - Non-browser clients may send `Authorization: Bearer` instead, but must
      still offer `sc.vault.v1`.
    - The checks are those of every authenticated route: signature, audience,
      expiry, and then current role, revocation, block and second factor in
      the database.
    - `Origin`, when present, must equal `FRONTEND_ORIGIN`, because CORS does
      not cover WebSockets; with the cookie it is required.
    - The edge's CSP (`connect-src 'self'`) already allows `wss:` to the
      same host.
  - **Handshake errors** use the usual JSON envelope:

    | Status | Code | Cause |
    |---|---|---|
    | 400 | `WEBSOCKET_REQUERIDO` | not a WebSocket upgrade |
    | 400 | `PROTOCOLO_REQUERIDO` | `sc.vault.v1` not offered |
    | 401 | `NO_AUTENTICADO` | missing, invalid, expired or revoked token |
    | 403 | `PROHIBIDO` | wrong `Origin`, or not a client |
    | 429 | `DEMASIADAS_CONEXIONES` | the client already has 5 sockets open on this task |
    | 429 | `REINTENTAR` | per-IP rate limit (`API` group) |
    | 503 | `REINTENTAR` | the task already holds `HTTP_MAX_CONEXIONES` sockets |

  - **Messages.** Every message carries `seq`, the account's version.
    - **`vault.snapshot`**, the whole vault, is sent:
      - first, when the socket opens;
      - after `{"type":"resync"}` from the browser. At most one per second:
        requests within that second are merged into one;
      - when a reserve cut is published (same `seq`, new proof);
      - when the socket fell behind;
      - when the server's `LISTEN` reconnects.
    - **`spei.transfer`**: an inbound SPEI credited (`inbound`/`settled`) or an
      outgoing order refunded (`outbound`/`returned`), with the balance it left.
      `counterparty_bank` is the 3-digit bank code of the CLABE (`012` is BBVA
      México); there is no name catalog yet.
    - **Any other balance change** (internal transfer, outgoing order,
      investment, market order, hold) arrives as a `vault.snapshot`.
    - **Ordering.**
      - A delta is only sent with a `seq` above the last one sent.
      - A gap means messages were skipped. The browser marks the vault stale
        and asks for `resync`.
      - Balances are always those of the `seq` they carry. Two changes that
        commit within milliseconds can merge into one message, so the transfer
        feed is best-effort; the balance is not.
  - **Liveness and session.**
    - The server pings every 25 s. A socket silent for 75 s is closed with
      1001.
    - The session is re-checked against the database every 60 s.
    - The socket closes with **4001** when the JWT expires or the session is
      revoked or blocked; the browser signs in again.
    - A deploy closes sockets with **1001**, and the browser reconnects.
  - **Limits.**
    - Each backend task holds up to `HTTP_MAX_CONEXIONES` sockets, and 5 per
      client.
    - An open socket no longer counts against the HTTP connection limit.
    - Vault reads (snapshots and notified changes) use at most half of the
      database pool at a time, so a burst waits instead of starving HTTP
      requests.
    - The browser may send 4 KB per message.
- **The dashboard's side** (`frontend/src/lib/vault-socket.ts`, run by
  `useVaultSocket` in the dashboard shell):
  - **One socket** per signed-in browser tab, kept across the dashboard's tabs.
  - **Messages:** every frame goes to the store's `receive()`, which applies
    them in order. A gap, or a delta before any snapshot, sends `resync`.
  - **Reconnection:** after a drop or a deploy (1001), with jittered backoff
    from 1 s to 30 s. It reconnects at once when the browser comes back online
    or the tab becomes visible.
  - **Session end:** a 4001 signs out to the sign-in page instead of
    reconnecting.
  - **REST:** `GET /api/v1/vault` gives the first paint and fills in while the
    stream is down; its polling pauses while the stream is live.
  - **Other tabs:** a newer version reloads the summary and the ledger, so the
    chart and the Account tab follow.
  - **Header indicator:** reads "Live" only once a snapshot has applied.
- **Where versions come from (migration `0012`).**
  - `ifpe.cuentas.seq` goes up by exactly one in every transaction that
    changes an account's balances. A trigger does it, so every code path is
    covered and nobody can set or rewrite it.
  - On commit, PostgreSQL sends `NOTIFY sc_boveda`. Notifications are
    delivered only for committed transactions, in commit order.
  - The SPEI credit or refund that moved the money carries the same
    transaction id (`xact`), which is how a change is matched to its transfer.
  - Each backend task holds one connection from its pool for
    `LISTEN sc_boveda`. It probes that connection every 30 s, reconnects when
    it fails, and fans changes out to its own sockets, so any number of tasks
    work behind the load balancer without coordination.
  - Tests:
    - `tests/db/0012_boveda_tiempo_real.sql`: the triggers, in one
      transaction.
    - `backend/tests/boveda.rs`: delivery, the REST contract, and the
      WebSocket end to end against the real server (handshake rules, caps,
      rate limit, heartbeat, revocation, LISTEN reconnection, shutdown).

## Markets: catalog, quotes and market orders (migrations `0013`, `0014`)

The trading screens (`frontend/src/components/markets/`) read one contract,
`frontend/src/types/market.ts`. The backend is `backend/src/mercado/`, with
three routes in the `API` rate-limit group, all behind the JWT extractor:

- **`GET /api/v1/market/assets`** (any signed-in session): the catalog for
  the Discover tab, by ticker. Each entry is the quote's `MarketAsset` plus
  its `price_source`, read from `mercado.activos`: the table quotes and orders
  use, so every listed asset can be opened and traded. Outside `MODO_DEMO`
  only live prices are listed, and the answer is 503 `MERCADO_NO_DISPONIBLE`
  when none is.
- **`GET /api/v1/market/quote/{ticker}`** (any signed-in session): the asset
  (`MarketAsset`: price, 24-hour change against the previous close, market
  cap, volume, yield, quantity increment) and its price history for the
  chart: every 15 minutes over the last day, hourly over the last week, daily
  for a year. Unknown tickers are 404.
- **`POST /api/v1/market/order`** (clients):
  `{"ticker", "side": "buy" | "sell", "amount": "1250.00", "idempotency_key"}`.
  A market order fills at once at the current price and answers an
  `OrderReceipt` (201; 200 with the same receipt when the key repeats; 409
  when the key was used for something else).
  - **Buy:** as many units as the amount covers in the asset's increment
    (0.0001 g of gold, one whole bill). The charge is `quantity × price` to
    the cent, never more than asked; the rest stays as cash. 1,250 MXN of
    gold at 1,612.40 buys 0.7752 g for 1,249.93.
  - **Sell:** the amount in pesos to sell. An amount worth the whole position
    (the checkout's Max) sells all of it, with no dust; more than the
    position is worth is 422 `POSICION_INSUFICIENTE`. A sale releases the
    position's cost at average cost.
  - **Commission:** zero, and a database constraint keeps it so.
  - **Errors:** 422 `SALDO_INSUFICIENTE`, `MONTO_INSUFICIENTE` (less than one
    increment), `POSICION_INSUFICIENTE`, `MERCADO_CERRADO`,
    `KYC_NO_VERIFICADO`, `OPERACION_NO_DISPONIBLE` (AML freeze, the constant
    message); 400 for fractions of a cent, numbers instead of strings or
    unknown fields.
- **Money path.** One transaction under the role `sc_mercado`, in the global
  lock order: the client's IFPE account, the AML lock (buys), the custody
  reserve, then the ledger heads, the asset (`FOR SHARE`) and the position.
  - The cash leg is an IFPE ledger movement: `COMPRA_MERCADO` takes cash out
    of the vault and the custody reserve (like an investment in a mutuum);
    `VENTA_MERCADO` brings it back. The 100 % reserve, the shadow balances
    and the hash chain hold as for every other movement, and the replay a
    Proof of Reserve cut runs before publishing (`reserva::saldos_sin_ledger`)
    counts both. The integration tests run that same replay after every money
    path, so a new movement type it does not know fails there first.
  - The order itself is a row in `mercado.ordenes`, the market's own
    append-only ledger, hash-chained like the IFPE and SOFOM ledgers
    (`SC-MERCADO-v1`). Each movement has its order in the same transaction,
    and each order its movement.
  - Before inserting, the database checks the order against the catalog and
    the position:
    - the current price and source, and a quantity in the asset's increment;
    - for a buy, the largest quantity the amount covers;
    - an amount equal to `quantity × price` to the cent;
    - for a sale, a position that covers it and the exact average cost it
      releases.
  - `mercado.posiciones` is written only by the order trigger, and on commit
    it must equal the replay of its ledger (`SC_POSICION_SIN_LEDGER`).
  - The balance change raises the vault's `seq`, so the WebSocket pushes the
    new vault (cash, holdings, invested, P&L) when the order commits.
- **KYC and AML.** Only clients with verified KYC trade (RLS on the order and
  on the IFPE movement).
  - A buy is a new AML channel, `COMPRA_MERCADO` (outgoing). It works like
    an investment in a mutuum: online evaluation before any write, the
    freeze guard, coverage and velocity. It does not count toward
    structuring or pass-through.
  - A sale is the client's own money coming back, like a matured mutuum: it
    is not evaluated.
  - A frozen client neither buys nor sells. A blocked buy still records the
    attempt.
- **Simulated prices.** Until the pricing oracle is connected, the catalog
  has `SIMULADO` prices and the history is generated:
  - `AUG1` tokenized gold and `AGT1` tokenized silver (0.0001 increments);
  - `SCT28`, a 28-day synthetic bill, and `CETES28`, CETES at 28 days (whole
    titles; `0014`);
  - `STSLA`, a synthetic Tesla share (0.0001 increments; `0014`).

  The history is deterministic, decimal-only, ends at the current price and
  passes through the previous close exactly 24 hours earlier. Outside
  `MODO_DEMO`, a simulated price is neither listed, quoted nor traded (503
  `MERCADO_NO_DISPONIBLE`), so production never fills at a demo price. The
  oracle will update `mercado.activos` (price, previous close, source
  `ORACULO`).
- **Frontend: Discover** (`/dashboard/discover`, a tab in the sidebar and the
  phone's tab bar):
  - The catalog is validated whole (`frontend/src/lib/market-data.ts`) and kept
    in `frontend/src/store/market.ts` with the search, so coming back from an
    asset shows the same results at once while the prices refresh.
  - The search matches the ticker, the name or the class, accents and case
    aside (`frontend/src/lib/discover.ts`). With nothing typed the list is
    Trending: the most traded over the last 24 hours first.
  - Every row opens the asset's page, where a first buy happens. The Vault's
    empty asset list points here.
  - Above the list, the day's top movers (the largest 24-hour rise and fall
    in the whole catalog) and three collections (Hard Assets, Synthetic
    Equities, Fixed Income) with their assets and equal-weight 24-hour
    change (`frontend/src/components/markets/discover-highlights.tsx`). On a
    phone each is a row that swipes; both step aside while a search is typed.
  - The screener (`frontend/src/components/markets/asset-screener.tsx`)
    narrows the list by asset class and by the direction of the 24-hour
    change. Choices add up within a row and narrow across rows, combine with
    the search, and show what each would leave; a collection presets the
    asset class. All of it is computed from the catalog
    (`frontend/src/lib/screener.ts`): no other request.
- **Frontend: the asset's page** (`/dashboard/asset/[ticker]`, inside the
  dashboard shell):
  - It belongs to the tab that opened it: from Discover, Discover stays
    current and Back returns there; from the Vault's holdings (or opened by
    address), the Vault.
  - On load it reads the quote with the session's token and validates it
    whole (`frontend/src/lib/market-data.ts`) before `AssetDetail` renders it.
    An unknown ticker shows "No such asset"; a 503 says the market is not
    open yet.
  - The cash and the position come from the vault store. An order carries the
    checkout's idempotency key, kept on a retry, so a lost answer never fills
    twice. The page validates the receipt and never writes the store: the
    commit raises `seq`, and the WebSocket brings the new cash and position.
  - Each row of the vault's asset list opens its asset's page. The ledger
    shows the cash legs as "Market buy" and "Market sale", and the cash chart
    counts them.
- **Frontend: order types** (the checkout drawer,
  `frontend/src/components/markets/order-checkout-drawer.tsx`):
  - A toggle at the top chooses Market, Limit, Stop or, to buy, Savings plan.
    A limit or stop adds its price, typed on the same numpad as the amount. A
    savings plan asks how often (weekly, every 2 weeks, monthly) and shows
    what that adds up to in a month.
  - Each type has its own estimate and rules (`assessOrder` in
    `frontend/src/lib/market.ts`):
    - a limit estimates at its price, and says when the price already meets it;
    - a stop must be above the price to buy and below it to sell;
    - a sale can take what the position is worth at the order's price;
    - an amount too small for one unit is refused before it is sent.
  - The contract is `OrderRequest` in `frontend/src/types/market.ts`, a union
    on `order_type` with `limit_price`, `stop_price` and `frequency`. Market,
    limit and stop orders are live (`LIVE_ORDER_TYPES`; next section); a
    savings plan can be set up and previewed, but its button stays disabled
    with a note saying why. `api.placeOrder` sends a market order without
    `order_type` and a limit or stop order with its type and price.
- **Audit:** `GET /api/v1/auditoria/ledger/mercado` (operator / auditor)
  re-verifies the chain, replays every position and every sale's average
  cost, and checks each order against its IFPE movement.
- Tests:
  - `tests/db/0013_mercado_valores.sql`: the database rules, in one
    transaction.
  - `backend/tests/mercado.rs`: the API (catalog, quote, buy and sell,
    idempotency, rules, KYC, roles, AML freeze, concurrent orders, tamper
    detection).
  - `backend/tests/boveda.rs`: an order pushed over the WebSocket.
  - `frontend/e2e/smoke.mjs`: Discover and the trading loop in the browser.
    The catalog and its search; a first buy from Discover, sold back from the
    Vault; a buy on another device appears live; a buy whose answer is lost
    fills once; refusals show their reason; "Max" sells everything on a
    phone; the ledger lists the legs; a new reserve cut still succeeds.

## Limit and stop orders (migration `0015`)

A limit or stop order waits for its price with what it would use **held**,
so nothing spends it twice, and the trigger engine fills it at the current
price when the price reaches it. The backend is
`backend/src/mercado/pendiente.rs`; the contract, `PendingOrder` in
`frontend/src/types/market.ts`.

- **`POST /api/v1/market/order`** takes `order_type` (`market` when absent,
  the original contract) and the order's price:
  `{"ticker", "side", "amount", "idempotency_key", "order_type": "limit", "limit_price": "1600.0000"}`
  or `"order_type": "stop", "stop_price"`. A market order answers its
  `OrderReceipt` (now with `"order_type": "market"`); a limit or stop order
  answers a `PendingOrder`: its terms, `status` (`pending`, `filled`,
  `cancelled`, `rejected`), `held_cash` / `held_quantity`, and its
  `execution` once filled. 201 for a new order; 200 when the key repeats the
  same order (as it stands now); 409 `CLAVE_IDEMPOTENCIA_REUTILIZADA` when
  the key was used for another order, market or pending, or a savings plan.
  `"order_type": "savings_plan"` creates a savings plan (see "Savings plans"
  below).
- **`GET /api/v1/market/orders/pending`** (client): `{"orders": [...]}`, the
  client's orders still waiting, newest first.
- **`POST /api/v1/market/orders/{id}/cancel`** (client): the cancelled order,
  its cash or units released. Repeating it answers the same order; one that
  already filled or was rejected is 409 `ORDEN_NO_PENDIENTE`; another
  client's order does not exist (404). Cancelling works on a frozen account:
  giving back what is held is always allowed.
- **What a pending order holds:**
  - A **buy** holds its whole amount: a third balance of the IFPE account,
    `saldo_comprometido`, moved from `saldo_disponible` by a new
    hash-chained IFPE movement, `COMPROMISO_ORDEN`, and back by
    `LIBERACION_ORDEN` when the order closes. Both stay inside the account
    and never touch the custody reserve: the liabilities, the 100 % reserve,
    the shadow balances and the Merkle leaves all count held cash (it is the
    client's and in custody), and `saldo_disponible` keeps meaning
    "spendable", so withdrawals, transfers, investments and AML holds are
    unchanged. The amount must buy at least one increment at the order's
    price.
  - A **sell** holds the units its amount sells at the order's price, from
    the free units (`mercado.posiciones.cantidad_comprometida`). From then
    on a market sale sells only free units (422 `POSICION_INSUFICIENTE`
    otherwise), and the vault's "Max" is the free units' value.
- **Rules at placement:** verified KYC, an active account (a preventive AML
  freeze answers the constant `OPERACION_NO_DISPONIBLE`), an asset that
  trades and is offered (real price, or simulated with `MODO_DEMO`), a stop
  the price has not reached yet (a buy stop above the price, a sell stop
  below; 422 `PRECIO_STOP_INVALIDO`), the cash or the free units, and at
  most 50 open orders per client (422 `LIMITE_ORDENES_PENDIENTES`).
- **Execution.** The trigger engine (`MERCADO_DISPARO_INTERVALO_SEG`,
  default 5 s, 0 disables it) fills, oldest first, every pending order whose
  asset trades and whose price the current one reaches: a limit at its price
  or better, a stop once its price is touched. A limit already reachable when
  placed (buy at 1,700 or less with the price at 1,612.40) fills at once, in
  the same request, through the same code.
  - A **buy** closes `filled`, releases its cash and buys with all of it at
    the current price, exactly as a market buy (AML evaluated before any
    write); the rest stays available.
  - A **sell** closes `filled`, releasing its units, and sells exactly those
    units at the current price.
  - The fill is a row of the market ledger with the key
    `ord:<order>:ejecucion`, and the database checks it against the pending
    order's terms: never worse than a limit, never before a stop, the same
    amount, exactly the held units.
  - A rule that no longer holds (KYC revoked, an account frozen by the
    operator or by AML, an amount that no longer buys one increment after a
    stop gapped up) closes it `rejected` with the error code in
    `reject_reason`, and what it held is released. A suspended asset or a
    transient error leaves it pending for the next pass. Concurrent engines
    (several replicas) and a cancel racing a fill are serialized by the
    account and order locks: an order closes once.
- **What the database guarantees** (`mercado.ordenes_pendientes` and deferred
  checks at COMMIT): an order is born pending; its terms never change; its
  state only moves forward; each account's held cash equals its pending buys
  and each position's held units its pending sells
  (`SC_COMPROMISO_DESCUADRE`); every hold and release is paired with its
  order in the same transaction (`SC_COMPROMISO_SIN_ORDEN`,
  `SC_ORDEN_SIN_COMPROMISO`); held cash is replayed from the ledger like the
  other balances (`SC_SALDO_SIN_LEDGER`); a closed account holds nothing.
  `sc_mercado` may only close an order (state, reason and links), never edit
  its terms; `sc_cliente` reads only its own orders (RLS).
- **The vault** (`GET /api/v1/vault` and the WebSocket): `balance.held_cash`
  (counted in `total_mxn`, not in `available_cash`) and each holding's
  `held_shares`. Placing, cancelling, filling or rejecting an order raises
  the vault's `seq`, a sell order included (it moves no cash: the account's
  order version does), so every change is pushed live. The ledger feed shows
  "Held for order" and "Order hold released"; the Account tab shows the cash
  held for open orders.
- **Audit:** `GET /api/v1/auditoria/ledger/ifpe` replays the held cash with
  the other balances; `/mercado` also reconciles held cash and units against
  the pending orders and every hold or release against its order.
- **Frontend: placing them.** The checkout drawer places limit and stop
  orders through the same endpoint. Before confirming, its summary says what
  stays held until the order fills (the amount for a buy, the units for a
  sell). The receipt follows the answer: "Limit buy placed" with what fills
  it and what it holds, "Order filled" when a limit was already reachable,
  or "Order not filled" with the reason. The asset page validates the
  answer (`parsePendingOrder`) and refreshes the open orders.
- **Frontend: Open orders** (`frontend/src/components/markets/open-orders-list.tsx`,
  on the Vault above the assets, absent when there are none):
  - One row per order: the ticker (it opens the asset's page), the kind
    ("Limit buy", "Stop-loss") and what fills it ("at $4,200.00 or lower",
    "when the price falls to $4,000.00"), its amount with what it trades (an
    estimate for a buy, at its own price and in the asset's increment;
    exactly the units a sell holds), and what it holds, with a lock. The
    header adds up the cash held, from the vault; the balance card links to
    the list from its "held for open orders" line.
  - Cancel is optimistic (`frontend/src/store/orders.ts`): the row leaves at
    once and `POST /api/v1/market/orders/{id}/cancel` goes out. A failure
    brings it back and says why; an order that filled or was rejected
    meanwhile (409) is gone anyway; a load that started before can never
    bring a cancelled order back. The released cash or units come back
    through the vault's WebSocket, never through arithmetic in the page.
  - The list reloads whenever the vault moves (the WebSocket's new version),
    so an order placed on another device appears and a filled one goes.
  - On a phone the amount and what is held move under the order, and the
    rows fit the width, Cancel included.
- Tests:
  - `tests/db/0015_ordenes_avanzadas.sql`: holds, pairing, immutability,
    validation of each fill against its order, the free-unit rule and the
    global invariants, in one transaction (the numbers of the Rust tests).
  - `backend/tests/ordenes_avanzadas.rs`: the API and the engine (holds and
    the reserve cut, idempotency, the list, cancelling, fills at each price,
    a limit filled at once, rules, rejections that release, the AML freeze,
    a cancel racing a fill, tamper detection).
  - `backend/tests/boveda.rs`: placing, cancelling and filling, pushed over
    the WebSocket.
  - `frontend/src/lib/orders.test.ts` and `frontend/src/store/orders.test.ts`:
    how an order is described, and the open orders store (validated loads,
    optimistic cancel, its rollback and the 409, a stale load).
  - `frontend/e2e/smoke.mjs`: a limit buy placed in the checkout (its held
    amount before and after), listed on the Vault above the assets; a
    stop-loss placed on another device appears there live; both cancelled
    from the list, the cash back through the WebSocket; the rows on a phone.
    Also a limit buy from another device shows its hold in the Account
    tab's ledger, and cancelling releases it.

## Savings plans (migration `0023`)

A savings plan buys the same amount of an asset every week, every two weeks
or every month (dollar-cost averaging), with the vault's available cash. Each
purchase is a market order like any other: the same hash-chained market
ledger, the same IFPE movement, the same 100 % reserve and the same AML
evaluation; only the scheduler places it. The backend is
`backend/src/mercado/planes.rs`; the contract, `SavingsPlan` in
`frontend/src/types/market.ts`.

- **`POST /api/v1/market/order`** with
  `{"ticker", "side": "buy", "amount", "idempotency_key", "order_type": "savings_plan", "frequency": "weekly" | "biweekly" | "monthly"}`
  (no prices; a plan only buys) creates the plan and makes its first purchase
  at once, in its own transaction, so the answer (201) is the plan with that
  purchase made, or skipped and why, and its next dates. 200 when the key
  repeats the same plan (as it stands now); 409 `CLAVE_IDEMPOTENCIA_REUTILIZADA`
  when the key was used for anything else, and a plan's key cannot be reused
  by an order either.
- **Rules at creation**, those of a market buy: verified KYC, an active vault
  (a preventive AML freeze answers the constant `OPERACION_NO_DISPONIBLE`),
  an asset that trades and is offered (real price, or simulated with
  `MODO_DEMO`), an amount in cents that buys at least one increment at
  today's price (422 `MONTO_INSUFICIENTE`), and at most 20 open plans (active
  or paused) per client (422 `LIMITE_PLANES`). Nothing is held: each purchase
  draws on the cash of its day.
- **The calendar is the database's** (`mercado.momento_plan`). The day of
  creation in Mexico City is the anchor; the first purchase is immediate and
  the next ones run at 9:00 a.m. Mexico City time, every 7 or 14 days from
  the anchor or on the anchor's day of each month (the 31st falls on the last
  day of shorter months and comes back the next, without drifting). The
  backend only records what happened to a due purchase; the database then
  sets the next one, always in the future: a purchase missed while the
  service was down is not made up.
- **Execution.** The trigger engine's pass (`MERCADO_DISPARO_INTERVALO_SEG`,
  default 5 s) also runs every due purchase, oldest first
  (`mercado::planes::ejecutar_vencidos`): with the account and the plan
  locked, and only if the plan is still active and due, the market buy's
  checks (KYC, an active vault, an open and offered asset, the cash for the
  amount, one increment at the current price), then AML on
  `COMPRA_MERCADO` before any write, then the order through the market
  order's own writer with the key `plan:<plan>:<period>`, and the plan
  records it (`EJECUTADA`, with that order).
  - A rule that stops it (not enough available cash, a closed or suspended
    market, KYC, a frozen vault, an AML block) records the purchase as
    `OMITIDA` with the rule's code (`failure_reason`), in its own
    transaction, and the plan carries on at its next date. Nothing is held
    and nothing is retried until then. A frozen vault skips without counting
    a client attempt: the scheduler is not the client.
  - A transient error leaves the purchase due for the next pass. Concurrent
    engines (several replicas) and a pause racing a purchase are serialized
    by the account and plan locks: a period is bought at most once.
- **`GET /api/v1/market/savings-plans`** (client): `{"plans": [...]}`, the
  active and paused plans, newest first, read with the client's role (RLS).
  Each one: its terms, `status` (`active`, `paused`, `cancelled`),
  `anchor_date`, `next_execution_at` and the three `upcoming` dates (active
  only), `last_execution_at`, `last_result` (`executed` or `skipped`),
  `failure_reason`, `last_purchase` (the latest fill, an `OrderExecution`),
  and its totals: `purchases`, `skipped`, `invested` (MXN) and `quantity`.
- **`POST /api/v1/market/savings-plans/{id}/pause`**, **`/resume`** and
  **`/cancel`** (client) answer the plan as it stands. Paused, it has no date;
  resumed, its next purchase is the first date of its calendar still to come
  (those that passed while paused are not made up); cancelled is final, and
  what it bought stays in the vault. Repeating an action answers the same
  plan; pausing or resuming a cancelled plan is 409 `PLAN_CANCELADO`;
  another client's plan does not exist (404). Pausing and cancelling work on
  a frozen account: they stop purchases and move no money.
- **What the database guarantees** (`mercado.planes_ahorro`,
  `mercado.eventos_plan`): a plan is born active, from the client's own MXN
  vault, on an operable asset, buying at least one increment; its terms
  (client, vault, asset, amount, frequency, anchor, key) never change
  (`SC_PLAN_INMUTABLE`); its state only pauses, resumes or cancels, and
  cancelled is final; its dates are computed, never written; a purchase is
  recorded only when active and due (`SC_PLAN_NO_ACTIVO`,
  `SC_PLAN_NO_VENCIDO`), `EJECUTADA` only with the order of its period whose
  terms are the plan's, `OMITIDA` only with a code (`SC_PLAN_INCOHERENTE`);
  an order with a plan key cannot exist without that record
  (`SC_PLAN_SIN_EJECUCION`, at COMMIT). Every creation, pause, resume,
  cancellation and purchase, made or skipped, leaves its immutable event,
  written by a trigger; plans and events are never deleted. `sc_mercado`
  writes only the terms, the state and the purchase records; `sc_cliente`
  reads only its own (RLS).
- **The vault:** every change and purchase raises the account's order
  version, so the vault's `seq` moves and the WebSocket pushes: the Vault's
  list follows each purchase as it happens. Purchases show in the ledger feed
  and the trade confirmations like any market buy.
- **Frontend: creating one.** The checkout's Savings plan type (buys only)
  takes the amount per purchase and the frequency, and shows the quantity at
  today's price, "First purchase: Now", the time of the next ones and the
  monthly equivalent. When today's cash would not cover the first purchase,
  the amount hint says it would be skipped, before anything is sent. Create
  Savings Plan answers with the receipt: the first purchase (bought, skipped
  and why, or in a moment), what it charged, the next purchase and the two
  after it, in Mexico City time. The asset page validates the answer
  (`parseSavingsPlan`) and refreshes the Vault's list.
- **Frontend: Savings plans** (`frontend/src/components/markets/savings-plans-list.tsx`,
  on the Vault after Open orders, absent when there are none): one row per
  plan with the ticker (it opens the asset's page), "$500.00 weekly", its
  next purchase (or Paused) and the two after it, the last purchase (bought,
  or skipped in neutral words: the reasons a client can act on, else "the
  purchase was not available at that time"), and what it has invested and
  bought. The header counts active and paused plans and adds up what the
  active ones invest in an average month. Pause and Resume are instant and
  optimistic (`frontend/src/store/savings-plans.ts`): the row changes at
  once, a failure brings it back and says why. Cancel asks once more in
  place ("Cancel for good?", Keep focused) before it goes. The list reloads
  whenever the vault moves; on a phone the details stack under the plan and
  the rows fit the width.
- Tests:
  - `tests/db/0023_planes_ahorro.sql`: the calendar (weekly, biweekly, month
    ends and leap years, 9:00 a.m. Mexico City), creation rules and refusals,
    purchases recorded made or skipped, missed dates not made up, pause,
    resume, cancel, immutability, privileges and RLS, in one transaction.
  - `backend/tests/planes.rs`: the API and the scheduler (the receipt and its
    first purchase, idempotency both ways, rules, a skipped purchase without
    cash that keeps the plan, a later one at another price, a suspended
    asset, transitions and a long pause, a PLD freeze without tipping off,
    concurrent creations and passes, a pause racing a purchase); the AML
    tipping-off and source-scan tests list the plans too.
  - `frontend/src/lib/savings-plans.test.ts` and
    `frontend/src/store/savings-plans.test.ts`: validation, dates in Mexico
    City, the words (no tipping off), and the store (optimistic actions,
    rollbacks, a plan cancelled elsewhere, a stale load).
  - `frontend/e2e/smoke.mjs`: a weekly gold plan created in the checkout
    (the cash warning first, then the receipt with its first purchase and
    next date), listed on the Vault; a CETES plan from another device appears
    live; Pause, Resume and Cancel (Keep, then Yes, cancel); the phone
    layout. `frontend/e2e/aml.mjs`: a frozen client's plan list and screen
    say nothing, a new plan is refused with the identical constant, pausing
    still works.

## Watchlist, price alerts and order history (migration `0024`)

The watchlist follows assets the client does not hold yet; a price alert
waits for an asset's price to reach a target; the order history lists every
order that is no longer open. The backend is
`backend/src/mercado/seguimiento.rs`, `alertas.rs` and
`historial_ordenes.rs`; the contracts, `Watchlist`, `PriceAlert` and
`OrderHistory` in `frontend/src/types/market.ts`.

- **`GET /api/v1/market/watchlist`** (client): `{"items": [{"ticker", "added_at", "asset"}]}`,
  newest first, each with its catalog listing (`MarketListing`), read with
  the client's role (RLS). Without `MODO_DEMO`, simulated assets are left
  out, as in the catalog.
- **`POST /api/v1/market/watchlist/{ticker}/toggle`** (client): with
  `{"watched": true | false}` it sets that state, so repeating it changes
  nothing and a retry is safe; with no body it flips it. Answers
  `{"ticker", "watched", "added_at"}` (200). Following needs an asset that
  exists (404) and is offered (503 `MERCADO_NO_DISPONIBLE`), at most 50 per
  client (422 `LIMITE_SEGUIMIENTO`).
- **`POST /api/v1/market/alerts`** (client):
  `{"ticker", "target_price", "direction": "above" | "below", "idempotency_key"}`
  answers the alert: 201, or 200 when the key repeats the same one (409
  `CLAVE_IDEMPOTENCIA_REUTILIZADA` for different terms). The target is a
  price (positive, at most 8 decimals) on the side the price has not reached:
  above the current price to wait for a rise, below it for a fall (422
  `AVISO_YA_ALCANZADO`); at most 50 active per client (422
  `LIMITE_AVISOS_PRECIO`). The database records the catalog price it was set
  against (`reference_price`).
- **`GET /api/v1/market/alerts`** (client): `{"alerts": [...]}`, the active
  ones and those reached in the last 30 days, newest first. Each one:
  `alert_id`, `ticker`, `direction`, `target_price`, `status` (`active`,
  `triggered`, `cancelled`), `reference_price`, `triggered_price`,
  `created_at`, `triggered_at` and `cancelled_at`.
- **`POST /api/v1/market/alerts/{id}/cancel`** (client) answers the alert,
  cancelled. Repeating it answers the same; one already reached is 409
  `AVISO_DISPARADO`; another client's does not exist (404).
- **Reaching a target.** The trigger engine's pass
  (`MERCADO_DISPARO_INTERVALO_SEG`, default 5 s) also marks every active
  alert whose target the current price has reached, on offered assets only
  (`mercado::alertas::evaluar`): client by client, each in its own
  transaction with the account locked first. The database writes the catalog
  price that reached it (`triggered_price`) and the time; a price that moved
  back meanwhile makes the transaction retry, and the alert stays active.
- **No KYC, and no refusal on a frozen account:** following and price alerts
  move no money, and refusing them would tip off. The client-facing codes say
  `AVISO`, never `ALERTA`, and no client screen says "alert" in the singular
  ("Price alerts", "price target", "Notify me").
- **`GET /api/v1/market/orders/history?limit=&cursor=`** (client):
  `{"orders": [...], "next_cursor"}`. Every filled order of the market ledger
  (`mercado.ordenes`: a market order, a limit or stop order's fill, a savings
  plan's purchase) and every limit or stop order cancelled or rejected
  (`mercado.ordenes_pendientes`), newest first by when it closed; `limit` 1
  to 100 (default 50) and an opaque cursor for the next page (null on the
  last; an invalid one is 400). Each order: `order_id`, `status` (`filled`,
  `cancelled`, `rejected`), `order_type` (`market`, `limit`, `stop`,
  `savings_plan`, from the order's real relations, not its key), `side`,
  `ticker`, `amount` (asked), `limit_price`, `stop_price`, a fill's
  `quantity`, `price`, `total` and `commission`, a rejection's
  `reject_reason` (the rule's code), `placed_at`, `closed_at`,
  `source_order_id` (the limit or stop order it filled) and `plan_id`. Read
  with the client's role (RLS); it writes nothing.
- **What the database guarantees** (`mercado.watchlist`,
  `mercado.alertas_precio`): a follow is the client's own, once per asset,
  never updated (`SC_SEGUIMIENTO_INMUTABLE`), at most 50
  (`SC_LIMITE_SEGUIMIENTO`). An alert is born active (`SC_AVISO_INCOHERENTE`)
  on the side the catalog price has not reached (`SC_AVISO_YA_ALCANZADO`),
  at most 50 active (`SC_LIMITE_AVISOS_PRECIO`); its terms never change
  (`SC_AVISO_INMUTABLE`); only an active one moves, to triggered (only when
  the price meets the target, `SC_AVISO_NO_ALCANZADO`, its price and time
  written by the database) or to cancelled, and both are final
  (`SC_AVISO_CERRADO`); alerts are never deleted. `sc_mercado` inserts and
  deletes follows, inserts alerts and changes only their status;
  `sc_cliente` reads only its own (RLS). Following, unfollowing, setting,
  cancelling and reaching a target raise the account's order version: the
  vault's `seq` moves and the WebSocket pushes, so every device follows.
- **Frontend: the stars** (`frontend/src/components/markets/watch-toggle.tsx`):
  on each Discover row (its own column; the row ignores the click) and on
  the asset's header ("Watch", "Watching"). Outlined zinc, solid gold once
  followed; optimistic, and a failure restores it and says why beside it.
  The dashboard loads the watchlist and the price alerts once and reloads
  them whenever the vault moves (`components/markets/following-sync.tsx`).
- **Frontend: Price alerts** (`frontend/src/components/markets/price-alerts.tsx`,
  on the asset's page after the key stats): a target price, the sentence of
  what it will do ("Notify me when AUG1 rises to $1,700.00", or why a target
  at the current price cannot be set) and Notify me, which keeps its
  idempotency key while the target stays the same. Below it, the active
  targets nearest first with Cancel (optimistic), then those reached, with
  the price that reached them.
- **Frontend: Price target reached**
  (`frontend/src/components/markets/price-target-notices.tsx`): at the top of
  every dashboard page, the targets reached since this device last dismissed
  the notice (the first time, the last day), each with its asset's page.
- **Frontend: the Vault's Watchlist**
  (`frontend/src/components/markets/watchlist-section.tsx`, after the
  assets, absent when empty): the assets followed and not held, with their
  price, 24-hour change and nearest active target; the star unfollows.
- **Frontend: Orders** (`/dashboard/orders`, linked from the open orders'
  header and the assets' last line on the Vault; like an asset's page it
  belongs to the tab that opened it): Open (the open orders, with Cancel) and
  History (`frontend/src/components/markets/order-history-list.tsx`):
  status badges (Filled in gold, Cancelled in zinc, Rejected in red), when it
  closed and, for one that waited, when it was placed, the fill's price and
  units or the price it waited for, a rejection's reason in plain English
  (the reasons a client can act on; anything else, one neutral sentence), and
  Load more, 25 at a time. The tab is in the address (`?tab=history`).
- Tests:
  - `tests/db/0024_seguimiento_alertas.sql`: follows (unique, capped,
    immutable), alerts (born active on the right side, capped, the
    transitions and their final states, the price written by the database,
    no deletes), the vault's version, privileges and RLS.
  - `backend/tests/seguimiento.rs`: the watchlist (set, flip, idempotent
    retries, cap, unknown and non-offered assets, RLS), alerts (creation,
    idempotency both ways, the side and range rules, cap, cancel and its
    409), the engine reaching targets (only those, at the price that reached
    them, once even with two passes at a time), a PLD freeze that changes
    nothing and says nothing, and the history (every kind, the order, the
    cursor pages, limits); the AML tipping-off and source-scan tests list the
    three routes too.
  - `frontend/src/lib/{watchlist,price-alerts,order-history}.test.ts` and
    `frontend/src/store/{watchlist,price-alerts,order-history}.test.ts`:
    validation, the words (no tipping off), and the stores (optimistic
    changes and rollbacks, stale loads, pages joined in order).
  - `frontend/e2e/smoke.mjs`: a star on Discover and on the asset's header,
    two targets either side of silver's price, one reached when the test
    moves the price in the database ("Price target reached" on the Vault,
    dismissed for good on this device; announced once on another), the
    Vault's Watchlist and its phone layout, the whole order history page by
    page against the API, and Open. `frontend/e2e/aml.mjs`: under review, the
    client's watchlist, price targets and history read and work as anyone's,
    on the API and on screen, and say nothing.

## Pro chart and portfolio allocation (frontend)

Two analytics views in the Sovereign Gold identity, in native SVG and HTML (no
charting library, nothing new for the CSP). Money stays exact: decimal strings
and BigInt (`frontend/src/lib/decimal.ts`); only pixel positions and axis
labels use floating point.

- **Pro chart** (`frontend/src/components/charts/pro-candlestick-chart.tsx`,
  on the asset page):
  - A gold line or candlesticks. A rising candle (close at or above its open)
    is hollow green, a falling one solid red, so direction never rests on
    color alone. The toggle sits beside the ranges, and the device remembers
    the choice (`localStorage`, a convenience only).
  - Both modes share one window and one set of axes (`priceView`): whole
    candle periods from the one the range starts in to the one forming now.
    The period fits the range: 30 minutes over a day, 4 hours over a week, a
    day over a month, a week over a year.
  - The crosshair snaps to the nearest point or candle. Its exact price is
    tagged on the price axis and in the headline, and its date and time on
    the time axis. The legend reads the candle's open, high, low, close,
    change and volume, or the line's high, low and change over the range.
    The volume is its own pane under the price, on the same time axis. The
    keyboard (arrows, Home, End, Escape) reads each point or candle aloud.
- **Candles until the oracle serves them** (`frontend/src/lib/candles.ts`):
  - One candle per point of the quote's history: it opens at the point
    before and closes at its own price. Grouping into periods is exact.
  - For simulated prices (`price_source`, demo mode) the candles also get
    simulated wicks and volume. They are seeded with the ticker and the
    instant, so a quote always draws the same candles, and the last 24 hours
    of volume add up to the quote's `volume_24h` exactly. Live prices never
    get invented wicks or volume.
- **Allocation** (`frontend/src/components/vault/portfolio-analytics.tsx`, on
  the Vault under the balance):
  - The invested and cash shares, then a segmented bar: cash in gold, the
    investments largest first on a zinc scale. Beside it, the list of parts
    with value and share; holdings open their asset's page.
  - The math (`frontend/src/lib/allocation.ts`): cash is the total minus what
    is invested (available, held for open orders, on hold); each holding at
    its market value; fixed term is what is invested beyond the holdings
    (SOFOM contracts). Shares are basis points that add up to exactly 100.00 %
    (largest remainder). At most five parts: past four investments the
    smallest fold into Other, because four zinc steps are all that stay apart
    on the charcoal surface.
  - It follows `useVaultStore`, so the vault's WebSocket keeps it live.
- Tests:
  - `frontend/src/lib/candles.test.ts`: candles from the history, simulated
    wicks and volume, exact grouping, each range's window, the time axis, in
    any time zone.
  - `frontend/src/lib/allocation.test.ts`: the parts, Other, and shares that
    add up to 100.00 %.
  - `frontend/e2e/smoke.mjs`: the chart as a line and as candles (crosshair,
    legend, keyboard, ranges, the remembered type, the phone width). The
    Vault's allocation against the shares the vault's own figures give,
    following a deposit and a buy live.

## Account: Sovereign Yield and the debit card (previews)

The Account tab (`frontend/src/app/dashboard/account/page.tsx`) holds the
liquidity and treasury tools around the IFPE account. Two of them are previews,
labelled as such on screen: no yield is paid and no card is issued yet, and
nothing they show is sent to the backend.

- **Sovereign Yield** (`frontend/src/components/wealth/cash-yield-section.tsx`):
  the uninvested cash (`available_cash` from the vault store) and a live
  "Earned this month" counter at a mocked 7.25 % a year.
  - The math (`frontend/src/lib/wealth.ts`): actual time over a 360-day year
    (ACT/360, the SOFOM's convention), in BigInt units of 10^-8 rounded down,
    on today's available cash since the 1st of the month in Mexico City. With
    it, a day's yield and the whole month's projection.
  - The counter writes its digits on each animation frame without re-rendering
    React, with as many decimals as the last one needs to move (four to
    eight); once a second with reduced motion.
  - Licensing: the Ley Fintech bars an IFPE from paying interest on e-money,
    so paying this yield needs a structure the licence allows first
    (`docs/FRONTEND_ROADMAP.md`, "Licensing scope").
- **Debit card** (`frontend/src/components/wealth/card-management.tsx`): the
  card face (pure black, square, the number masked until issued), Lock (never
  "freeze": client screens must not use the words of an AML hold, which
  `frontend/e2e/aml.mjs` checks), Show PIN (a 10-second window; a preview card
  has no PIN yet), Settings (online,
  contactless, ATM, abroad) and a Saveback tracker (1 % of card payments up to
  $300.00 a month, on simulated spending). The state lives in
  `frontend/src/store/card.ts` and resets on sign-out.
- Tests: `frontend/src/lib/wealth.test.ts` (the month in Mexico City, the
  accrual, the counter's decimals, saveback, the name on the card) and
  `frontend/src/store/card.test.ts`; `frontend/e2e/smoke.mjs` checks the
  counter against the exact accrual as it ticks, the card's states, and the tab
  on a phone.

## Linked accounts and withdrawals (migrations `0016`, `0034` and `0035`)

The fiat off-ramp. Money leaves the vault only to a bank account in the
client's own name: the AML whitelist. Clients link those accounts
themselves, and the bank confirms the holder with a 1-cent SPEI transfer
(migration `0034`).

- **Linked accounts** (`ifpe.cuentas_vinculadas`): the external CLABEs a
  client may withdraw to. To link one, the database requires:
  - the client can operate (`kyc.puede_operar`: KYC verified, not on the
    blocked persons list);
  - the holder is the client: their name in `kyc.clientes`, compared
    without accents, case or punctuation (`ifpe.nombre_comparable`);
  - the CLABE is valid and external (never one of Synthetic Capital's);
  - the CLABE is active for one client only, so two clients with the same
    name cannot share a withdrawal account;
  - since `0034`, the bank's confirmation: an account with origin
    `VERIFICACION` comes only from a `VERIFICADA` verification of the same
    client and CLABE whose CEP holder is the client (since `0035`, also
    their RFC or CURP when the bank reports one), and a client has at
    most 3 active. An account with origin `DEMO` (no verification) is
    linked only with `MODO_DEMO`, and a withdrawal to one leaves only with
    `MODO_DEMO`.

  A linked account is never deleted or edited. It is retired
  (`ACTIVA -> BAJA`), and the retirement is final. Clients read only their
  own accounts (RLS, as in `0011`).
- **The whitelist in the SPEI engine** (`backend/src/spei/outbound.rs`).
  An own-account withdrawal (no payee: the payee is the client) goes only
  to an active linked account in the client's name with that CLABE. The
  order records it in `spei_outbound.cuenta_vinculada_id`, and a trigger
  checks it again: same client, active, same CLABE, the payee is the
  holder (the SPEI name may be cut at 40 characters).
  - The check runs after the AML evaluation, so a frozen client still gets
    the neutral `OPERACION_NO_DISPONIBLE` and never a refusal that would
    disclose the freeze.
  - It covers both own-account routes. A third-party payment
    (`/spei/transfer`, off by default) has no link.
  - Otherwise the answer is 422 `CUENTA_NO_VINCULADA`.
- **Linking a CLABE: the 1-cent check** (`backend/src/patrimonio/verificacion.rs`,
  `ifpe.verificaciones_clabe`, `PENDIENTE_ENVIO -> ENVIADA -> VERIFICADA |
  RECHAZADA_TITULAR | FALLIDA`):
  1. **`POST /api/v1/wealth/linked-accounts/link`** (client with a step-up
     window, KYC verified): `{"clabe": "638180000045678912"}`.
     - The CLABE must pass Banxico's check digit (400 `VALIDACION`) and be
       external (422 `CLABE_PROPIA` for one of ours).
     - An account already linked is 409 `CUENTA_YA_VINCULADA`; one active
       for another client gets the neutral 422 `CUENTA_NO_DISPONIBLE`.
     - At most 3 accounts linked or in verification (422
       `LIMITE_CUENTAS_VINCULADAS`) and 5 verifications in 24 hours,
       whatever their result (422 `LIMITE_VERIFICACIONES`): the cent tells
       whether a name holds a CLABE, so it is not offered as a lookup.
     - It answers `{"verification": {...}}`: 201 when new, 200 with the same
       verification when that CLABE is already being verified. A client's
       requests run one at a time (the lock on their IFPE account).
  2. **The cent.** The verification carries an order of MXN 0.01 from the
     institution's operating account (`SPEI_VERIFICACION_CLABE`,
     `SPEI_VERIFICACION_NOMBRE`, optional `SPEI_VERIFICACION_RFC`) to the
     client, by their KYC name (SPEI's 40 characters), at that CLABE, with
     the concept `VERIFICACION DE CUENTA`. Neither the client's balance nor
     the custody reserve moves. The SPEI dispatcher registers it with the
     gateway, as it does withdrawals, and queries it until it settles, comes
     back or is cancelled.
  3. **The holder.** Once the cent settles, the receiving bank names the
     account's holder: the beneficiary on Banxico's CEP, and sometimes their
     RFC or CURP, from the gateway (`Pasarela::titular_cep`) or the
     provider's signed webhooks:
     - `POST /api/v1/spei/webhook/estado` with `nombreBeneficiario` and
       `rfcCurpBeneficiario` (the state as a word, or as one of STP's 34
       codes in any case: in-flight codes are acknowledged without a
       change, an unknown one is 400);
     - `POST /api/v1/spei/webhook/cep`: `claveRastreo`,
       `nombreBeneficiario` and, if the bank reports it,
       `rfcCurpBeneficiario` (`ND` or empty: not reported);
       `cuentaBeneficiario`, `monto` and `fechaOperacion`, if present, must be
       the cent's (else 422 `CEP_INCONSISTENTE`, and nothing changes). The
       same check (`src/spei/cep.rs`) covers `/spei/webhook/estado` when it
       carries the holder.

     `ifpe.titular_coincide` compares the holder with the KYC name by
     `0016`'s rule, and a name cut at SPEI's 40 characters matches the start
     of the client's. Since `0035`, an RFC or CURP the bank reports is
     normalized (capitals, no spaces or hyphens) and must be the client's
     too (`ifpe.rfc_curp_coincide`, the same rule in Rust and the database,
     which both decide and must agree): an 18-character CURP, a 12- or
     13-character RFC, or an RFC without its homoclave that starts the
     client's; a generic SAT RFC (`XAXX010101000`, `XEXX010101000`) does
     not decide:
     - the client's name (and RFC or CURP, if reported): `VERIFICADA`, and
       the database links the account (origin `VERIFICACION`) in the same
       transaction;
     - another name, or the client's name with someone else's RFC or CURP
       (a namesake): `RECHAZADA_TITULAR`;
     - a cent the bank refused or returned, with no CEP within
       `SPEI_VERIFICACION_ESPERA_HORAS` (48 by default), or with an RFC or
       CURP that is neither (the notification is also kept in quarantine,
       without the value in its reason): `FALLIDA`.

     If the holder matches but the account can no longer be linked (the
     client can no longer operate, the CLABE was linked meanwhile, or the
     client reached 3 accounts), the verification fails, keeping the holder
     as evidence.
  4. **`POST /api/v1/wealth/linked-accounts/{id}/retire`** (client with a
     step-up window) retires the account for good, recording the session,
     IP and device; withdrawals already on their way still arrive. It
     answers `{"account": {...}, "retired_at"}`. Repeating it answers the
     same; another client's or a missing account is 404 `NO_ENCONTRADO`.

  Every step writes the client's security log and bumps the vault's
  version, so the WebSocket refreshes the screen:
  `CLABE_VERIFICACION_INICIADA` (with the session, IP and device),
  `CUENTA_VINCULADA`, `CLABE_VERIFICACION_RECHAZADA` and
  `CUENTA_VINCULADA_RETIRADA`, each with the CLABE's last four digits. The
  client reads its verifications' status and dates (RLS and column grants),
  never the name, RFC or CURP the bank reported or the reason a
  verification failed; none of them is logged either. A
  frozen client links like anyone (the cent moves none of their money);
  their withdrawals still get the neutral refusal.
- **When linking is available** (`linking_available`): with the operating
  account set **and** either `MODO_DEMO` or a gateway that sends money (STP,
  "SPEI" above). Otherwise `POST /link` answers 503
  `VINCULACION_NO_DISPONIBLE` before anything is written, and the accounts
  already linked keep working. It fails closed, like the biometric
  provider: the database also refuses a verification by the simulated
  gateway outside `MODO_DEMO` (`SC_VERIFICACION_CLABE_SIMULADA`).
  DEPLOYMENT.md §6.2 and §6.3 cover the operating account and the rollout,
  §10.9 STP.
- **Demo mode.** Without `SPEI_VERIFICACION_*`, `MODO_DEMO` uses a demo
  operating account. The simulated gateway settles the cent and reports the
  client's KYC name as the holder, with no RFC, except for an account
  number whose last four digits (before the check digit) are `0000`, where
  the cent comes back (no such account: not verified), `9999`, where
  another holder is reported (not in your name), or `8888`, where a
  namesake is reported: the client's name with another RFC (not in your
  name either).
- **`GET /api/v1/wealth/linked-accounts`** (client):
  `{"accounts": [{"id", "bank_code", "bank_name", "clabe_last4", "holder_name", "linked_at", "source": "verified" | "demo"}], "verifications": [{"id", "bank_code", "bank_name", "clabe_last4", "status": "sending" | "verifying" | "verified" | "name_mismatch" | "failed", "requested_at", "completed_at", "linked_account_id"}], "limits": {"max_accounts", "attempts_per_day", "attempts_left"}, "linking_available"}`.
  The full CLABE never leaves the API. The verifications listed are those
  in flight and those of the last 7 days (at most 20). With `MODO_DEMO`,
  the first call by a verified client with no account links one: BBVA
  México, in their KYC name, with a valid CLABE ending in 1234 derived from
  their id. Concurrent first calls link one. Outside `MODO_DEMO` a demo
  account is not listed.
- **`POST /api/v1/wealth/withdraw`** (client):
  `{"linked_account_id", "amount": "1250.50", "idempotency_key"}`.
  - It is a SPEI withdrawal of available cash only: the engine checks
    `saldo_disponible`, never `saldo_comprometido`, so cash held by open
    limit and stop orders stays put.
  - The RETIRO lowers the available cash and the custody reserve at once,
    and the order is "processing" until the network settles it, or is
    refunded if returned.
  - The balance change bumps the vault's `seq` (`0012`), so the WebSocket
    pushes the new balance.
  - It answers `{"withdrawal": {"id", "status": "processing" | "settled" | "returned", "amount", "linked_account", "tracking_key", "requested_at"}}`:
    201 when new, 200 with its current state when the key repeats it, and
    409 when the key was used for something else.
  - Another client's account, or a missing one, is 404 `NO_ENCONTRADO`.
    A retired account is 422 `CUENTA_NO_VINCULADA`.
- **The UI** (`frontend/src/components/wealth/withdrawal-drawer.tsx`): a
  Withdraw button beside the Sovereign Yield counter opens a checkout in
  three steps:
  1. the linked account, with the holder and "In your name";
  2. a numpad for the amount, with Max (rounded down to the cent) and a
     note when open orders hold cash;
  3. confirm, with a stark gold button.

  The receipt says "processing" and gives the SPEI tracking key. One
  idempotency key per account and amount, so a retry never sends twice.
  `frontend/src/lib/withdrawal.ts` validates the answers and the amount.
- **Linking in the UI**: the Account page's Linked bank accounts section
  (`frontend/src/components/wealth/linked-accounts-section.tsx`) and a link
  step in the Withdraw drawer, both with `link-account-form.tsx`.
  - The 18-digit CLABE field drops pasted groups and separators, names the
    bank from the first three digits as they are typed (Banxico's SPEI
    catalog, `lib/banks.ts`; a code outside it still links) and checks the
    check digit before anything is sent (`lib/clabe.ts`).
  - Verify asks to confirm it's you, naming the account and the cent. Then
    the verification follows live: Sending 1¢, Verifying, Linked, Not in
    your name, Not verified. It updates through the vault's WebSocket, with
    a 4-second refresh while one is in flight and the tab is visible.
  - Linked accounts show "In your name"; the verifications that linked
    nothing stay listed with their badge, and the limits are shown.
  - Unlink asks first, then confirms it's you. From Withdraw, an account
    just linked goes straight on to the amount.
  - `lib/linked-accounts.ts` validates every answer, and
    `store/linked-accounts.ts` keeps only the latest one.
- Tests:
  - `tests/db/0016_cuentas_vinculadas.sql`,
    `tests/db/0034_verificacion_clabe.sql` and
    `tests/db/0035_stp_cep_rfc.sql` (database rules);
  - `backend/tests/patrimonio.rs` (API, whitelist, AML ordering, KYC,
    available vs. held cash, idempotency);
  - `backend/tests/vinculacion.rs` (linking: the checks and limits, the
    cent, the holder and its RFC or CURP through the gateway and the
    webhooks, namesakes, the Rust and SQL rules agreeing, the deadline,
    retirement, failing closed);
  - the WebSocket push in `backend/tests/boveda.rs`;
  - `frontend/src/lib/withdrawal.test.ts`, `lib/linked-accounts.test.ts`,
    `lib/clabe.test.ts` and `store/linked-accounts.test.ts`;
  - `frontend/e2e/smoke.mjs` (withdrawing, and linking: the bank named as
    typed, a wrong check digit, our own CLABE, a match, another holder, a
    returned cent, from Withdraw, the limit, unlinking and the security
    log, on a desktop and a phone) and `frontend/e2e/aml.mjs` (a frozen
    client links with no tip-off).
- Left: certifying on STP's test environment, the relay that forwards
  STP's notifications and each cent's CEP (DEPLOYMENT.md §10.9; §12, item
  60), and a reviewed path for a bank that reports the holder's name in
  another format (item 58).

## SPEI tracker and clarifications (migrations `0025` and `0026`)

Where each SPEI transfer of the client is, what Banxico's CEP (Comprobante
Electrónico de Pago) lookup asks for, and the clarification (aclaración) a
client opens when a transfer is delayed, doesn't arrive or comes back.
Roadmap item 17.

- **`GET /api/v1/wealth/spei/transfers?limit=&cursor=`** (client, with its
  role and RLS): its SPEI transfers in and out, newest first, 50 a page
  (`limit` 1 to 100) with an opaque `next_cursor`. `GET .../transfers/{id}`
  reads one by its id or by the id of a ledger movement it made (an
  order's charge or its refund, a deposit's credit); another client's is
  404. Each one:
  `{"transfer_id", "direction": "incoming" | "outgoing", "kind": "deposit" | "withdrawal" | "payment", "status": "pending" | "settled" | "returned", "stage": "initiated" | "sent" | "settled" | "returned" | "rejected", "amount", "tracking_key", "operation_date", "concept", "numeric_reference", "counterparty": {"name", "bank": {"code", "name"}, "account_last4"}, "initiated_at", "sent_at", "settled_at", "returned_at", "return_reason", "transaction_id", "refund_transaction_id", "simulated", "cep", "clarification"}`.
  - Incoming: the deposits credited to the client's account, and those it
    could not receive (returned to the sender, never credited). A returned
    deposit carries no cause and no reason: they could name the blocked
    persons list (no tipping off). The return of one of our orders is not
    listed apart: it is that order's outcome.
  - Outgoing: withdrawals to a linked account and payments to someone else.
    PENDIENTE is `initiated`; ENVIADA is `sent` (STP has it, on Banxico's
    SPEI network); then LIQUIDADA, DEVUELTA (the receiving bank returned it)
    or RECHAZADA (it never settled). In the last two the money is back in
    the vault. The return cause is a short code (Banxico's causes 1, 2, 3
    and 14, else `other`); the provider's reason and errors never leave the
    API.
  - The counterparty: name, bank (the short catalog of linked accounts) and
    the last four digits of its account. Another person's full CLABE never
    leaves the API.
  - `cep`, once it settled: the operation date, the tracking key, the sender
    and the receiver bank, the beneficiary account (the client's own CLABE
    in full when they are the beneficiary, else its last four digits), the
    amount and Banxico's page. A simulated transfer (demo deposits, the
    simulated gateway) has no CEP at Banxico, and says so (`available:
    false`).
- **`ifpe.aclaraciones_spei`** (migration `0025`): each clarification, with
  its case number per client (set by the database), the movement (one order
  of `ifpe.spei_outbound` or one record of `ifpe.spei_inbound`), its
  tracking key (copied from the movement), the reason, the client's
  description, who opened it (the session of `0019`, the IP and the
  device), the status and the resolution note.
  - Opening one, the database requires: born ABIERTA without a note; KYC
    VERIFICADO; the movement is the client's (an order of theirs, a deposit
    credited or returned to their account); at most 90 calendar days since
    the transfer (Ley para la Transparencia y Ordenamiento de los Servicios
    Financieros, art. 23); no other active clarification of the movement (a
    partial unique index guarantees it); at most 10 active per client.
  - The terms never change. ABIERTA -> EN_REVISION -> RESUELTA | RECHAZADA
    (an ABIERTA one may close directly). Closing needs a note of 10 to 500
    characters, refused if it names AML, the UIF, a freeze, an alert, a
    suspicion or a risk: the client reads it. Nothing is deleted.
  - Every step goes into the client's security log (`ACLARACION_SPEI_*`;
    the opening with its session, IP and device, the institution's steps
    without them) and bumps the client's vault version.
  - RLS: the client reads its own; `sc_ifpe` opens; `sc_spei` reviews and
    closes; `sc_auditor` reads.
- **`GET /api/v1/wealth/spei/disputes`** (client): its clarifications,
  newest first (the latest 200), each with its history from the security
  log. **`POST /api/v1/wealth/spei/disputes`**:
  `{"transfer_id", "direction", "reason": "delayed" | "not_received" | "returned" | "wrong_amount" | "not_recognized" | "other", "description"?, "idempotency_key"}`
  ("other" needs a description of at least 10 characters; 500 at most).
  - 201 with the clarification; 200 when the key repeats the same terms,
    409 `CLAVE_IDEMPOTENCIA_REUTILIZADA` with other terms.
  - 409 `ACLARACION_ACTIVA`; 422 `ACLARACION_VENCIDA` (past 90 days),
    `LIMITE_ACLARACIONES` (10 open) or `KYC_NO_VERIFICADO`; 404 for a
    transfer that is not the client's.
  - **`POST /api/v1/wealth/spei/missing-deposits`**
    `{"tracking_key", "sent_on", "amount", "sender_bank"}` looks for a deposit the
    client does not see, among their own only: `status` `credited` or `returned`
    with its `transfer_id` (a clarification can then be opened on it), or
    `not_found`, with no hint of whether another account got it or it is held for
    review. It **opens no case** (`case_opened` is always `false`).
    `reference` is the same for the same data, and finds the search in the
    service log.
  - **Claims** (migration `0040`, `/dashboard/transfers/deposit-claims`).
    `POST /api/v1/wealth/spei/deposit-claims` takes the same data and an
    `idempotency_key`. If the deposit is in the client's account it answers 200
    with it; if not, 201 with a numbered `claim` (`open`, `in_review`, `found`,
    `not_found`). 409 `RECLAMO_ACTIVO` for a deposit already claimed. `GET` lists
    them with the team's note. Whether a notice is held for review is told to the
    operator, never to the client. The queue is
    `GET /api/v1/operaciones/spei/reclamos-deposito`; `POST …/{id}` moves one
    (`LOCALIZADO` names the deposit), with the note's rule below.
  - A frozen client opens clarifications like anyone: they move no money,
    and refusing would tell.
- **The SPEI operator** (`sc_spei`, with MFA), in the operations console
  ("Operations console" below):
  `GET /api/v1/operaciones/spei/aclaraciones` lists the active ones, oldest
  first, and `GET /api/v1/operaciones/spei/aclaraciones/{id}` reads one with
  its transfer and staff trail. `POST /api/v1/operaciones/spei/aclaraciones/{id}`
  `{"estado": "EN_REVISION" | "RESUELTA" | "RECHAZADA", "plantilla"? | "nota"?}`
  moves one (closing takes one of the two); 409 `ACLARACION_CERRADA` or
  `ACLARACION_TRANSICION`.
  - **Two people for a note** (migration `0040`). `plantilla` is the code of a
    text a compliance officer approved: the case closes at once. `nota` is free
    text: 202 with `nota_por_aprobar`, and nothing changes until another operator
    approves it word for word (`POST /api/v1/operaciones/notas/{id}/aprobar` with
    its `huella`) or rejects it. The database refuses any other new note
    (`SC_NOTA_SIN_APROBAR`), whoever writes it. The officers approve and withdraw
    texts in `/admin/aml` with a step-up; the list starts empty.
  - **Notes a client reads** (this one and the KYC rejection reasons,
    `src/texto.rs`): no control characters, no invisible ones (zero-width, text
    direction) and Latin letters only. The neutral-wording rule also runs on the
    text without accents or full-width forms, so a word cannot be disguised to
    pass it. A paraphrase still can.
  - **Reminders.** Every `ACLARACIONES_RECORDATORIO_INTERVALO_SEG` (6 hours; 0
    off) the service counts the active ones due within 7 days and those past 45.
    It logs a warning, or an `ALERTA` error once any is overdue, and emails the
    operators who have two-step verification: counts only. Since
    `0040` a case is emailed once per threshold (7 days left, 1 day left, overdue),
    recorded in `ifpe.aclaraciones_recordatorios`.
- **Live** (migration `0026`): a change of state of an order, a new
  operation date and a deposit returned to the sender bump the vault
  version of the client's account (`version_ordenes`) although no money
  moves, so the WebSocket pushes a snapshot and the page reads again. The
  settlement locks the order and then the account, as the refund of a
  returned order already did; a deadlock against a clarification being
  opened on the same order aborts one of the two, which
  `db::con_reintentos` retries whole.
- **The older client routes** `GET /api/v1/spei/recibidos` and
  `/api/v1/spei/transferencias` keep their shape but no longer carry a
  returned deposit's cause and reason, or an order's internal reason
  (`motivo`, `ultimo_error`): a deposit refused for a client on the blocked
  persons list was returned with a reason that said so.
- **The UI**: `/dashboard/transfers` (`frontend/src/components/transfers/`),
  first in the sidebar's Account group and in the phones' strip of account
  pages.
  - Transfers: the list, 25 a page with Load more. Each row: what it was,
    the counterparty, the amount, the status (Processing, Settled, Returned
    or Not completed), its clarification and its tracking key.
  - The inspector, a drawer on the right (a sheet along the bottom on
    phones): the timeline (Initiated -> Sent to Banxico via STP -> Settled,
    then Returned or Not completed; a deposit is received from Banxico via
    STP and credited, or returned to the sender), the clave de rastreo with
    one-tap copy, the details, the CEP inspector (Copy details, and Verify
    on Banxico at `https://www.banxico.org.mx/cep/`, the only site the link
    may open) and "Report a delay" / "Open a clarification".
  - Clarifications: each case with its number, reason, status (Open, In
    review, Resolved, Declined), history and the note from the team.
  - Links in: Track on the Account ledger's SPEI rows and in a movement's
    details, and "Track this transfer" on the withdrawal receipt
    (`?transfer=` takes a transfer's id or a ledger movement's). The
    Security log names each step ("SPEI clarification opened", "... in
    review", "... resolved", "... declined").
  - `frontend/src/lib/transfers.ts` validates every answer whole, coherence
    included, and holds the words; `frontend/src/store/transfers.ts` keeps
    the pages, the inspected transfer and the clarifications.
- Tests: `tests/db/0025_aclaraciones_spei.sql`,
  `tests/db/0026_avisos_spei.sql`, `backend/tests/aclaraciones.rs`,
  `frontend/src/lib/transfers.test.ts`, `frontend/src/store/transfers.test.ts`,
  `frontend/e2e/smoke.mjs` (a real deposit's CEP, a withdrawal settling
  live, a clarification from opened to resolved, a phone) and
  `frontend/e2e/aml.mjs` (a frozen client, whose clarification an operator
  resolves in the operations console).
- Left: checking the CEP automatically (Banxico publishes no API: the
  backend would fetch the CEP and compare it), a clarification for a deposit
  that never reached us (no record to attach it to), and email notices. The
  staff side is the operations console (migration `0032`).

## Proof of Reserve: positions and the Solvency Explorer (migration `0018`)

A Proof of Reserve cut (`backend/src/reserva.rs`) commits to every client's
cash in a Merkle sum tree (`backend/src/crypto/merkle.rs`, "SHA-256
merkle-sum v1") anchored to the ledger head, and the database refuses a cut
that does not match the live balances (above). Migration `0018` extends the
cut without touching that tree: same encoding, same root.

- **Positions.** Every open market position is a leaf in its asset's own
  Merkle sum tree:
  `SHA256("SC-POR-v1:posicion" 0x00 || ticker || 0x00 || account_id[16] || quantity_u128_be[16] || salt[32])`,
  the quantity in 10^-8 units, with a fresh salt per leaf and cut and a
  shuffled order, like the cash leaves. Nodes use the cash tree's encoding.
  The domain and the ticker keep a leaf from moving between trees or passing
  for a cash leaf, and the leaf's account is the client's IFPE account, the
  same as their cash leaf. The cut publishes each tree in `activos`
  (ticker, root, leaves, units owed to clients).
- **No custody record for assets yet.** An asset's root proves that the
  positions are included and counted, not that they are backed
  (DEPLOYMENT §12).
- **Market anchor.** The cut also anchors the market ledger head
  (`secuencia_mercado`, `hash_mercado`). It never moves back.
- **Cash breakdown.** Each cash leaf stores its available, on-hold and
  held-for-orders parts, outside the hash: the leaf still commits to the
  total.
- **Checked at commit,** in the generator's own snapshot, by a deferred
  trigger:
  - the market anchor is the head;
  - the position leaves are exactly the live open positions, in one declared
    tree per asset and none extra;
  - indices are contiguous, counts and sums are the declared ones, and every
    leaf hash is recomputed in SQL;
  - each cash breakdown is its account's.

  The backend rebuilds every asset root whenever it loads a cut, as it does
  the cash root.
- **API.**
  - `GET /api/v1/reserva/prueba` adds `desglose` and `posiciones` (each
    position's leaf and path).
  - The public cuts carry `activos` and the market anchor.
  - `POST /api/v1/reserva/verificar` accepts `posiciones`.

**The Solvency Explorer** (the Reserve tab, `frontend/src/components/reserve/`):

- the latest public snapshot: the reserve root with Copy root, when it was
  taken, the reserve ratio (custody over client liabilities, rounded down,
  so a cent short never reads 100.00%), both totals, both ledger anchors and
  the asset roots;
- the leaf node auditor: the client's leaf hash and what it commits to (cash
  line by line, funds on hold in the neutral copy every client screen uses,
  each position at the snapshot next to what the client holds now), a JSON
  download, and **Verify My Inclusion**;
- the step-by-step trace, one per tree: from the leaf, each level's two
  children in hashing order with their sums and the node their SHA-256
  gives, to the computed root beside the published one, under a match seal.

Verifying fetches a fresh proof and recomputes every path in the browser
(`frontend/src/lib/merkle-verifier.ts`: WebCrypto SHA-256 with a pure-JS
fallback, no dependencies). The verdict (`lib/proof-verdict.ts`) also
requires the client's own account, the turns the leaf's index dictates, and
the snapshot, asset roots included, equal to the copy fetched without
credentials. The server's check is shown as a second opinion only.
Reference vectors computed separately from the spec pin the same hashes in
Rust, TypeScript and SQL.

## Security Center: per-device sessions (migration `0019`)

Until `0019` an access token had no record of its own: the only revocation
was all of a person's tokens at once (`tokens_validos_desde`, operators
only). Now every sign-in is a row in `kyc.sesiones` and the token carries its
id (`sid`).

- **Opening.** Sign-in, the authenticator code, sign-up and turning on
  two-step verification each open a session: its expiry (the token's `exp`),
  whether it verified the code, the device summarized from the User-Agent by
  the server ("Chrome on macOS", never the raw string) and the sign-in IP.
  The database stamps the times; `sc_auth` cannot choose them.
- **Every request** (the `Usuario` extractor, `backend/src/auth/mod.rs`)
  checks, besides role, blocklist and two-step verification, that the
  token's session exists, is the person's, is not revoked, has not expired
  and was used within the client's inactivity timeout (5, 15, 30 or 60
  minutes; 30 by default). Requests mark last use at most once a minute; the
  vault socket's periodic revalidation does not, so an open tab with no
  requests also ends. A token without a session is refused: **deploying
  `0019` signs everyone out once** (DEPLOYMENT.md).
- **Closing.** A revocation is final and records why: signed out, revoked
  from another device, "all other devices", password changed or reset,
  two-step verification turned on, timeout changed (sessions already idle
  under the old timeout are closed, so a longer one revives nothing), the
  tries exhausted while changing the password or confirming a sensitive
  action (step-up, `0022`), or an operator. Rows are never deleted; only
  last use moves, forward, and the step-up window, which the database sets.
- **Password change.** `POST /api/v1/auth/password/change` takes the current
  password and, with two-step verification on, the code. Each try counts in
  the sign-in lockout before anything is verified. The new password follows
  the policy and must differ. Success signs out every other session and
  voids a pending reset link; the session that exhausts the tries is signed
  out.
- **Security log.** Sign-ins, failed tries, lockouts, sign-outs and
  revocations, password changes and refusals and timeout changes join the
  two-step events in `kyc.eventos_autenticacion`, with the acting session,
  the device and a numeric detail (how many sessions, how many minutes). It
  stays append-only. Tries during a lockout are not logged, so the log
  cannot be flooded.
- **Roles.** `sc_auth` writes; `sc_kyc` reads only what per-request
  validation needs; a client reads their own sessions, log and preference
  through `sc_cliente` and row-level security, and writes nothing directly.
  `tests/db/0019_sesiones_seguridad.sql` checks all of it in the database.

**The Security page** (`/dashboard/security`,
`frontend/src/components/security/`): active devices, this one marked
"Current device", with Revoke and "Sign out all other devices"; the
password change; the inactivity timeout; two-step verification's status,
with a way to turn it on; passkey readiness (status only); and the log in
words. Signing out ends the session on the server too, and an unattended
tab signs itself out after the timeout, here and on the server, saying why
on the sign-in page.

## Legal beneficiaries and the Document Inbox (migration `0020`)

**Legal beneficiaries.** A verified client names who receives the account
should they die (as a bank deposit account does under art. 56 of the Ley de
Instituciones de Crédito): up to five people, each with their full legal
name, relationship, CURP or date of birth, and a share.

- **Versions.** `kyc.designaciones_beneficiarios` keeps every save as a new,
  immutable version with the session, IP and device that saved it;
  `kyc.beneficiarios` holds its people. The database sets the version, the
  time and the chain: each version's `hash` is the SHA-256 of the canonical
  payload SC-BENEF-v1 over the version and its beneficiaries, linked to the
  previous one. The backend recomputes the whole chain on every read
  (`cadena_verificada`); an empty version withdraws the designation.
- **At commit** the database checks every new version: as many
  beneficiaries as it declares, in positions 1..n, shares that are positive,
  in hundredths, and add up to **exactly 100%**; none the holder (their
  CURP), none repeated; a CURP whose date matches the date of birth; and a
  hash covering exactly what was stored. Only a `VERIFICADO` client
  designates. Nothing is corrected or deleted, and altering a stored row
  breaks the chain at that version.
- **Audit trail.** The same transaction writes `BENEFICIARIOS_DESIGNADOS`
  (with the version) to the client's append-only security log, so the
  Security page shows "Beneficiaries updated". A trigger writes it, so no
  path saves a version without it; `sc_kyc` may write that event and no
  other, only for a version that exists, with its own session and device.
- **The API.** `GET /api/v1/kyc/beneficiarios`: the version on record, its
  history and whether the client may designate. `POST` takes the whole
  designation and `version_base`, the version the client edited: if another
  session saved since, 409 `DESIGNACION_DESACTUALIZADA` and nothing changes.
  Refusals: `BENEFICIARIOS_PORCENTAJE`, `BENEFICIARIOS_MAXIMO`,
  `BENEFICIARIO_TITULAR`, `BENEFICIARIO_DUPLICADO`, `KYC_NO_VERIFICADO`
  (422) and `VALIDACION` (400).

**The Document Inbox.** `GET /api/v1/wealth/documentos` lists a trade
confirmation (Comprobante de Operación) for every executed order and an
account statement (Estado de Cuenta) for every month with activity, newest
first; `GET /api/v1/wealth/documentos/{id}` returns one. Both are derived on
every read, in one snapshot, from the hash-chained ledgers
(`mercado.ordenes` and `ifpe.transacciones`), so an issued document never
changes. The list covers 60 months at a time: `older_statements_before` is the
month to send as `?before=YYYY-MM` for the ones before. A statement reads its own
month row by row and everything earlier as sums from the database; a confirmation
reads its order. Since `0040` each closed month is stored once, the first time it is
read (`ifpe.estados_cuenta`): the database recomputes its SC-EDC-v1 reference from
the ledgers before keeping it, and the list then reads the stored rows.

- **Trade confirmation** (`co_<order id>`, folio `CO-` and the market
  ledger's sequence): side, order type and its limit or stop, amount
  requested, quantity, price and its source, gross amount, commission
  (zero), net, and for a sale the cost basis and realized gain or loss. Its
  reference is the order's hash in the market ledger; it also carries the
  cash ledger entry that settled it.
- **Account statement** (`ec_<YYYY-MM>`, folio `EC-<period>-<last 4 of the
  CLABE>`): Mexico City calendar months; the month in progress is
  `provisional`. Opening and closing balance, credits, debits, the
  balance-changing movements with their running balance (holds and order
  commitments move cash inside the account: they appear only in the
  closing breakdown, the hold with the neutral copy), trades, positions at
  the end of the period, and a reference: the SHA-256 of the canonical
  payload SC-EDC-v1 over all of it.
- **Reserve seal.** The first published Proof of Reserve snapshot whose
  ledger and market anchors reach the document's entries: its id, Merkle
  root, time, anchors and reserve ratio; `pending` until one does.
- **As a PDF from the server** (since `0033`'s release):
  `GET /api/v1/wealth/documentos/{id}/pdf`, with the SHA-256 of the
  document's JSON and its reserve seal printed on it (see "ISR withholding
  and the server's PDFs" below).

**The pages** (`/dashboard/beneficiaries` and `/dashboard/documents`, with
Security in the sidebar's Account group; on phones a strip of links on the
Account tab and on each account page): the beneficiaries editor with its
live gold allocation bar and the record; the inbox, filtered by kind, and a
viewer that saves the server's PDF (Download PDF, with its digest), prints a
paper copy (Print) and downloads the document as served (JSON).

## Tax Center: fiscal year, W-8BEN and accounting export (migration `0021`)

`GET /api/v1/wealth/impuestos?year=` gives a client their fiscal profile,
their W-8BEN and a summary of a fiscal year: the Mexico City calendar year,
the current one to date. Like the Document Inbox, the summary is derived on
every read, in one snapshot, from the hash-chained ledgers:

- **Market** (`mercado.ordenes`): purchases by amount; each sale's amount,
  the average cost it released (exact to 10⁻⁸, the figure the database
  checks) and its result, per asset with its tax treatment. Commissions:
  zero.
- **Fixed term** (`sofom.contratos_mutuo`): interest in the year it was paid
  (its `RETORNO_DE_SOFOM` in the cash ledger), the ISR withheld from it and
  the net (`interest_net`), and contracts still open.
- **ISR.** *Withheld* is what the ledgers record: since `0033` the SOFOM
  withholds ISR when it pays the interest (`sofom.isr_retenido`), exact to
  10⁻⁸. *Estimated* uses the year's rates in `kyc.parametros_fiscales` (one
  immutable row per year; none, no estimate): for the fixed term, only the
  contracts paid before `0033` (gross), at the LIF's annual rate on the
  capital (0.50% in 2025, 0.90% in 2026), divided by 365 and multiplied by
  the days of the term in each year (LISR art. 54); 10% of the year's net
  gain on equities and funds (LISR art. 129); commodities and fixed income
  are reported, not estimated, because they are added to the annual return.
  It is a preview, not a tax determination.
- **Allocated gold** (`kyc.lotes_fiscales_oro`, since `0036`): the year's
  acquisitions and dispositions from the gold's tax lots, by reason
  (purchase, transfer in, physical deposit, sale, SPEI payment, custody fee,
  transfer out, physical withdrawal): the proceeds, the weighted-average cost
  released, the nominal gains and losses, and the gold held at the end of
  the period with its cost. No inflation adjustment and no estimate.
- **Reference**: the SHA-256 of the summary (`SC-FISCAL-v2` since `0033`:
  the withheld ISR and the net interest are in it; `SC-FISCAL-v3` since
  `0036`: the gold).

**W-8BEN.** `POST /api/v1/wealth/impuestos/w8ben` takes the three Part III
statements (beneficial owner, not a US person, resident of Mexico for the
US–Mexico treaty) and the signature. Each certification is a new
immutable version in `kyc.formularios_w8ben`, chained by hash
(`SC-W8BEN-v1`). The database copies Part I from the verified KYC file
(legal name, citizenship, residence, permanent address, the RFC as the
foreign TIN, date of birth), requires the signature to be the legal name
(normalized with ICU, whatever the database's locale), stamps the signing
time and sets the validity to December 31 of the third year after signing.
Only a verified individual resident in Mexico who is not a US person
certifies (`W8BEN_PERSONA_EUA`, `W8BEN_PERSONA_MORAL`, `W8BEN_RESIDENCIA`,
`W8BEN_DATOS_INCOMPLETOS`, `KYC_NO_VERIFICADO`); `W8BEN_FIRMA` and
`W8BEN_CERTIFICACIONES` refuse a wrong signature or an unconfirmed
statement. The same transaction writes `W8BEN_CERTIFICADO` to the client's
security log. The state is `pending`, `active`, `expired` or `outdated`
(the file no longer matches the signed Part I: a change in circumstances),
with the chain recomputed on read and the US withholding on US-source
dividends that applies (the treaty's 10% with an active form, 30% without).

**Accounting export.** `GET /api/v1/wealth/impuestos/export.csv?year=` is
RFC 4180 CSV (CRLF, quoted fields, `text/csv; header=present`): each
balance-changing movement of the year with its date (Mexico City), kind,
reference, asset, quantity, price, amount, commission, cost basis,
realized result, interest, the ISR withheld from it (`isr_withheld`, since
`0033`: 17 columns), running balance and its sequence and hash in the cash
ledger. Holds and order commitments are internal and not listed. Since
`0036`, gold purchases and sales (SPEI payments included) are `gold_buy` and
`gold_sell` rows on their peso movement, with the ticker `XAU`, the grams,
the price per gram, the cost basis and the result (reference
`XAU-<gold ledger sequence>`); gold movements that move no pesos (transfers,
the custody fee) are listed with a zero amount and their gold ledger
sequence and hash.

**Constancia de Retenciones.** `GET /api/v1/wealth/impuestos/constancia?year=`
(JSON, `SC-CONSTANCIA-v1`; `SC-CONSTANCIA-v2` since `0036`) and
`GET /api/v1/wealth/impuestos/constancia.pdf?year=` (the server's PDF): the
year's interest per contract, the ISR withheld at payment and the net, the
gold dispositions with their basis (agreed price or reference value), totals
and the gold held at the end of the year, with the summary's reference. Not
a CFDI.

**The Taxes page** (`/dashboard/taxes`, `frontend/src/components/taxes/`):
fiscal status with the W-8BEN and its gold Certify / Renew flow; realized
gains and withholding for the selected year (the ISR withheld exact, with
the net interest, and an Allocated gold section since `0036`); and the
export, which the page reconciles with a fresh summary before saving it (the
ISR withheld and the gold rows included), plus the Constancia
de Retenciones preview, printable or saved as the server's PDF (Download
PDF), not a CFDI.

## Step-up authentication (migration `0022`)

A valid session is not enough for the actions a stolen token would be used
for. Money leaving the account (`/wealth/withdraw`, `/ifpe/retiros`, a
transfer to another account with `/ifpe/transferencias`, a payment to a third
party with `/spei/transfer`) and saving the beneficiaries also need a
credential confirmed in the last five minutes, **on that session**:

- **The credential: the strongest the person has** (migration `0027`). A
  passkey if they registered one; the current 6-digit authenticator code if
  two-step verification is on; a recovery code as the fallback for either
  (a lost or forgotten device); the account password only without a passkey
  or two-step verification. With a strong factor enrolled the password alone
  is refused (`PASSKEY_REQUERIDA` or `CODIGO_MFA_REQUERIDO`), uncounted.
  `POST /api/v1/auth/step-up` takes exactly one of `{ "codigo" }`,
  `{ "codigo_recuperacion" }`, `{ "password" }` or
  `{ "passkey": { "ceremony_id", "credential" } }` (the answer to
  `POST /api/v1/auth/step-up/passkey`); `GET /api/v1/auth/step-up` names the
  preferred method (`metodo`), all accepted ones (`metodos`: `PASSKEY`,
  `TOTP`, `CODIGO_RECUPERACION`, `CONTRASENA`) and whether a window is open.
- **The lockout.** Every try with a secret (a code or the password) counts in
  the sign-in lockout, before anything is verified: 5 wrong ones lock the
  account 15 minutes. A refused passkey does not count (it cannot be
  guessed) and logs `PASSKEY_RECHAZADA`. A refused try
  answers 422 with `intentos_restantes`; the one that locks the account also
  closes the session it came from (423 `SESION_BLOQUEADA`), and a try while
  the account is locked answers 423 `BLOQUEADO` without counting. A code
  works once, as at sign-in.
- **The window.** `kyc.sesiones.step_up_valido_hasta`, written only by the
  database: any write becomes `least(now() + 5 minutes, the session's
  expiry)`, on a live session only; a session is born without one. Each
  window opened writes `STEP_UP_VERIFICADO` to the client's security log, with
  the request's IP and device and the window's seconds; each refusal writes
  `STEP_UP_FALLIDO`.
- **The guard.** Without a window those routes answer 403
  `STEP_UP_REQUERIDO` before touching anything and before any AML rule, so a
  restricted client hears what anyone else hears. The database repeats the
  rule for the beneficiaries: a designation must come from a live session of
  that client with an open window, whoever writes it. Withdrawals do not
  record their session, so there the backend is the guard.
  `tests/db/0022_verificacion_reforzada.sql` and `backend/tests/step_up.rs`
  cover it.

**The UI** (`frontend/src/components/security/step-up-modal.tsx` and
`step-up-provider.tsx`): the withdrawal drawer's Confirm, the
beneficiaries' Save and the Security page's passkey and recovery-code
actions send the request as it is; when the server asks, "Confirm it's you"
opens above, names what is waiting (the amount and account, or who and each
share), offers the preferred method (with a passkey: one tap on "Use your
passkey", then Face ID, Touch ID, Windows Hello or a security key) and the
other accepted ones a tap away, says how many tries are left, and once
confirmed sends the same request again with the same idempotency key. A
session already confirmed in the last five minutes is not asked. A lockout
signs the person out with a notice on the sign-in page.

## Passkeys and recovery codes (migration `0027`)

Clients can sign in and confirm sensitive actions with a **passkey**
(WebAuthn: Face ID, Touch ID, Windows Hello, a security key) and keep eight
single-use **recovery codes** for when their devices are out of reach. Staff
keep their mandatory TOTP and have no recovery codes. Since `0040` they can also
add a passkey, of an approved model only ("Staff passkeys" below).

- **WebAuthn without new crypto crates.** `backend/src/auth/webauthn.rs`
  verifies what the browser returns with `ring` (already in the build) and a
  strict, bounded CBOR reader (`auth/cbor.rs`): ES256, EdDSA and RS256 (the
  `rsa` crate stays out, see `backend/.cargo/audit.toml`). It checks the
  client data (ceremony type, the challenge in constant time, an allowed
  origin, never cross-origin), the authenticator data (the SHA-256 of our RP
  ID, user presence **and** user verification, coherent backup flags), the
  COSE key, the signature over `authenticatorData || SHA-256(clientDataJSON)`
  and the **signature counter**, which must advance unless the authenticator
  never counts: a counter that does not move is a cloned key, refused and
  logged.
- **Attestation: an explicit list** (`FORMATOS_ATESTACION`). We ask for
  `none`, accepted only with an empty statement. `packed` self-attestation is
  accepted with its algorithm and signature verified by the new key itself.
  Anything else is refused (422 `PASSKEY_INVALIDA`): other formats, and any
  certificate chain. For a client the AAGUID is informative: without a verified
  chain it proves nothing.
- **Staff passkeys** (migration `0040`, `/admin/security`, `auth/atestacion.rs`).
  For staff we ask for `direct` attestation and accept only `packed` with a
  certificate chain. `webpki` verifies the chain up to a root of
  `WEBAUTHN_RAICES_ATESTACION_FILE`; the leaf's AAGUID extension must be the
  authenticator's; and the model must be in `kyc.autenticadores_permitidos` with
  that same root, checked again by the database. Otherwise: 422
  `PASSKEY_MODELO_NO_PERMITIDO`, or `PASSKEY_PERSONAL_NO_DISPONIBLE` while no model
  is approved. The list starts empty and no migration fills it. A staff passkey
  never opens a session by itself: it completes the password's second step
  (`POST /api/v1/auth/mfa/passkey`, then `verify-mfa` with `passkey`) and the
  step-up. A client's passkey completes that second step too.
- **Ceremonies.** Each start stores a 32-byte challenge in
  `kyc.desafios_webauthn`, valid 5 minutes and spent when presented, in its
  own transaction: a response never works twice, even a failed one. A
  registration or a step-up challenge is bound to its session.
- **Registering** (`POST /api/v1/auth/passkeys/register/start` and
  `/finish`, with a step-up window and, for the first factor, the emailed
  code): a discoverable credential under a
  random 32-byte user handle (`kyc.usuarios_webauthn`, never the client id
  or email), named by the client (1 to 60 characters), at most 10 active.
  The browser excludes the passkeys already registered. A new passkey closes
  the step-up windows of the client's other sessions.
- **Signing in** (`POST /api/v1/auth/passkeys/login/start` and `/finish`,
  public, in the strict auth rate-limit group): no email or password; the
  device offers the passkeys it holds for this site. A valid passkey opens a
  normal session in `kyc.sesiones`, with the second factor verified (a
  passkey that verified the person is itself two factors), and logs
  `INICIO_SESION_PASSKEY`. An answer without its `userHandle` is refused: with
  no email, nothing else says whose it is. It respects the sign-in lockout and the blocked
  list and resets the failed-attempt counter; a client turned staff member
  can no longer use one.
- **Listing and removing** (`GET /api/v1/auth/passkeys`,
  `POST /api/v1/auth/passkeys/{id}/revoke`, the latter with a step-up
  window): name, where and when it was added, last use and count, transports
  and whether its provider syncs it. A removed passkey stops working at once;
  its row stays for the log.
- **Recovery codes** (`GET /api/v1/auth/recovery-codes`,
  `POST /api/v1/auth/recovery-codes/generate` with a step-up window, answered
  once with `Cache-Control: no-store`): 8 codes of 16 Crockford base32
  characters (80 bits), shown as `XXXX-XXXX-XXXX-XXXX`; the database keeps
  only SHA-256 (domain-separated) of each. A new set replaces the last. A
  code works once: in the sign-in's second step instead of the TOTP code
  (`POST /api/v1/auth/verify-mfa` with `codigo_recuperacion`) or as the
  step-up fallback; a wrong one counts in the lockout. They exist only behind
  a strong factor: without one, generating answers 422 `SIN_FACTOR_FUERTE`, and
  enrolling the first one retires any earlier set, so codes made with the
  password alone never pass for a second factor.
- **The database enforces it** (`migrations/0027_llaves_acceso_recuperacion.sql`):
  registration and revocation only by the client, from a live session with
  an open step-up window (the schema owner may revoke without one, for
  support); nothing about a passkey changes but a use (the counter only
  advances, the use count goes up by one, the database sets the time) and a
  single revocation; exactly 8 codes per set; codes used once, only while
  their set is current, in a session of their client; nothing is deleted.
  Triggers write `PASSKEY_REGISTRADA`, `PASSKEY_REVOCADA`,
  `CODIGOS_RECUPERACION_GENERADOS` and `CODIGO_RECUPERACION_USADO` to the
  security log, and a restrictive policy keeps `sc_auth` from writing them
  (or `INICIO_SESION_PASSKEY`) without the change. Clients and auditors read
  names, dates and uses, never keys, credential ids or hashes.
- **Configuration.** `WEBAUTHN_RP_ID` (default: the host of
  `FRONTEND_ORIGIN`), `WEBAUTHN_ORIGENES` (comma-separated exact origins;
  default `FRONTEND_ORIGIN`) and `WEBAUTHN_RP_NOMBRE` (default "Synthetic
  Capital"), validated at startup: every origin's host is the RP ID or a
  subdomain of it. Changing the RP ID makes every registered passkey
  useless.
- **The UI.** Sign-in has "Sign in with a passkey" below the password form,
  and its two-step screen takes a recovery code. The Security page has a
  Passkeys panel (add with a name, the list, remove) and a Recovery codes
  panel (generate, shown once with Copy and Download, how many are left).
  Safari opens the passkey prompt only straight from a tap, so
  `lib/passkey-prompt.ts` keeps the server's options ready before it (when the
  pointer or the focus reaches the button, when the check opens), allows one
  prompt at a time and, if the browser still wants a new tap, keeps the options
  for it.
- **Losing every factor.** A recovery code stands in for a lost passkey or
  phone. With none left there is no shortcut: a password reset does not remove
  a passkey or two-step verification. Since `0040` support does, with two people
  and a wait (`/admin/operaciones`, "Lost sign-in factors"): an operator requests
  it with how they checked the client's identity
  (`POST /api/v1/operaciones/factores`), another decides
  (`…/{id}/decidir` with its `huella`), and 24 hours later the service removes the
  factors and closes the client's sessions. Both need a step-up. The client is told
  of each step by email and in the app, and can stop it from the Security page
  (`GET /api/v1/auth/factor-recovery`, `POST …/{id}/cancel`). It is for clients
  only: the schema owner resets a staff member's.

Tests: `tests/db/0027_llaves_acceso_recuperacion.sql`,
`backend/tests/llaves.rs` (a software authenticator built on `ring`), unit
tests in `auth/webauthn.rs` (an RS256 vector signed offline), `auth/cbor.rs`
and `auth/recuperacion.rs`, `lib/webauthn.test.ts`,
`lib/recovery-codes.test.ts`, and the smoke e2e on Chromium's virtual
authenticator.

## The Notification Center (migration `0028`)

Everything that happened in a client's account, in one place: a **bell** in
the dashboard header with a gold badge for what is unread, its slide-over
**drawer**, and the full page at `/dashboard/notifications` (roadmap item 30).

- **Nothing is stored twice.** `kyc.v_notificaciones` *projects* the facts
  that are already recorded, with `security_invoker` so the client reads it
  with their own role and RLS: price targets reached
  (`mercado.alertas_precio`), savings plan purchases made or skipped
  (`mercado.eventos_plan`), SPEI settled, returned, rejected or received
  (`ifpe.spei_outbound`, `ifpe.spei_inbound`), each step of a clarification,
  and the security and account changes from the immutable log
  (`kyc.eventos_autenticacion`), including a sign-in from a device the
  account had not used in 180 days (never the first sign-in of all). The last
  90 days (`kyc.notificaciones_horizonte()`); the full history stays in
  Orders, Transfers and the security log.
  A company's payments (`0038`) are the exception: each person who must know has
  their own row in `kyc.avisos_pago_empresa`, because the request itself is the
  company's and RLS hides it from them.
- **Only the read marks are new.** `kyc.notificaciones_leidas` holds, per
  client, the notifications they marked: one, or all the ones they could see
  when they asked (the later arrivals stay unread). Whatever happened before
  the migration counts as read (`kyc.notificaciones_inicio()`), so nobody
  wakes up to their own history. `sc_kyc` writes them and only for the client
  of the transaction (`sc.cliente_actual`, the RLS variable of `0011`); a mark
  is never corrected, and it is deleted only once what it marked leaves the
  90-day window. `sc_cliente` still writes nothing.
- **No tipping off.** The view reads nothing from `aml`, and not the account's
  state, the risk level, the cause or motive of a returned SPEI, or a
  clarification's note. A savings plan purchase that an internal rule stopped
  says only that it was not available (`UNAVAILABLE`); the five client-facing
  reasons (not enough cash, market closed, market not open, amount below one
  unit, verification pending) say what they are. A client whose funds are on
  hold sees their notifications like anyone else.
- **The API** (`backend/src/notificaciones.rs`):
  **`GET /api/v1/wealth/notifications`** pages through them newest first
  (`?limit=` up to 100, `?cursor=` opaque) filtered by `?category=ALL`,
  `MARKET`, `TRANSFERS` or `SECURITY`, and every answer carries how many are
  unread in total and per category, read from the same snapshot
  (REPEATABLE READ) as the page. **`POST /api/v1/wealth/notifications/read`**
  marks one (`{"id": "ts-…"}`) or all (`{}`, or an empty body) and answers
  with how many it marked and the counts already updated, so the badge drops
  without another request. A notification that is not the client's is a 404.
- **Real time, on the vault's channel.** A notifiable event in the log and
  every read mark announce `{tipo: avisos, cliente_id}` on `sc_boveda`
  (migration `0012`), and the vault's hub turns it into a
  `notifications.changed` frame with the counts only — no `seq`, so it never
  touches the vault's own versions. Anything that moves the vault (a target
  reached, a scheduled purchase, a SPEI step, a clarification) has the bell
  read its counts again. Marking in one tab clears the badge in the others.
- **The frontend** (`components/notifications/notification-center.tsx`,
  `lib/notifications.ts`, `store/notifications.ts`): the bell on the desktop
  and at 390 px, the drawer as a sheet along the bottom on a phone and a panel
  on the right from `sm`, the category chips with their unread counts,
  "Mark all as read", and a day heading per group on the full page. Each row
  links to what it is about: the asset, the order history, the transfer, or
  the Security page. Marking one is optimistic and puts the row back if the
  server refuses. The top-of-page "Price target reached" notice and the center
  are the same thing seen twice: dismissing the notice marks those
  notifications read.

Tests: `tests/db/0028_centro_notificaciones.sql`,
`backend/tests/notificaciones.rs` (the API, the categories, the pages, the
marks, the isolation between clients and the WebSocket badge), unit tests in
`notificaciones.rs`, `lib/notifications.test.ts`,
`store/notifications.test.ts`, and the smoke and AML e2e.

## Investor profile (migration `0029`)

The suitability assessment the CNBV asks of whoever provides investment
services (roadmap item 19): `/dashboard/investor-profile`, in the Account
group. The page and its API exist only with the prototype modules
(`MODULOS_PROTOTIPO`, `NEXT_PUBLIC_MODULOS_PROTOTIPO`).

- **Five questions, four options each**, from the most cautious to the most
  willing: the time horizon, the primary objective, how much of the money
  may be needed within 12 months, market experience, and what the client
  would do if the portfolio fell 20% in a month. The contract names them in
  English (`horizon`, `objective`, `liquidity`, `experience`, `drawdown`);
  the database keeps its own codes in Spanish (`kyc.opciones_perfil`).
- **The methodology `SC-PERFIL-v1`, in the database.** Each answer is worth
  its position (0 to 3) and the score is the sum (0 to 15): 0-5
  `CONSERVADOR`, 6-10 `MODERADO`, 11-15 `CRECIMIENTO`. Two caps rule over the
  score: money needed within a year, or all of it within the year, is
  Conservative; no market experience, or selling everything after the fall,
  is at most Moderate. Only the answers are written: a `BEFORE INSERT`
  trigger computes the score and the tier, and a `CHECK` ties both to the
  answers, so not even the schema owner stores a profile its answers do not
  give. The backend (`kyc/perfil_inversionista.rs`) computes the same and
  refuses a mismatch; the 1,024 combinations are tested against each other
  (502 Conservative, 421 Moderate, 101 Growth).
- **Versions, never corrections.** Every save is a new row of
  `kyc.perfiles_inversionista`, immutable, with the session, IP and device
  that answered, chained by SHA-256 (`kyc.payload_perfil`); the same answers
  again save nothing. Only a verified client answers, with their own
  session. Each version writes `PERFIL_INVERSIONISTA_ACTUALIZADO` to the
  security log (the third event `sc_kyc` may write, only for a version that
  exists) and reaches the Notification Center (`INVESTOR_PROFILE_UPDATED`).
- **The API.** `GET /api/v1/kyc/investor-profile` answers the current
  version, the history, `chain_verified` (the chain recomputed by the backend
  from the genesis) and what the profile allows of each asset class with
  today's assets (`SUITABLE`, `LIMITED`, `NOT_SUITABLE`); every version
  carries every field of its payload. `POST` takes the five answers: 201
  with a new version, 200 when they are the answers on record, 422
  `KYC_NO_VERIFICADO` before the identity is verified.
- **The page** (`components/investor-profile/`, `lib/investor-profile.ts`):
  square answer tiles (native radio inputs), a live preview of the tier as
  the client answers, the tier as a square gold badge, the score on a
  15-cell meter, the caps that applied, the guidance, and the **version
  seal**: every hash recomputed in the browser with WebCrypto from the
  fields on screen and every link checked down to the genesis, beside the
  server's check. Then the history with each version's answers.
- **No tipping off.** A client whose funds are on hold answers like anyone
  else (it moves no money), and no client screen says "risk": the tiers are
  Conservative, Moderate and Growth, and the questions speak of time, needs
  and price swings.

Tests: `tests/db/0029_perfil_inversionista_actividad.sql`,
`backend/tests/perfil_inversionista.rs`, unit tests in
`perfil_inversionista.rs`, `lib/investor-profile.test.ts`, and the smoke and
AML e2e.

## Activity (migration `0029`)

Every money movement of the vault in one chronological ledger (roadmap item
23): `/dashboard/activity`, opened from the Vault's assets and from the
Account page's transaction history.

- **The ledger itself, projected.** `ifpe.v_actividad` (`security_invoker`)
  reads `ifpe.transacciones` with the client's role and RLS, and joins each
  movement to what gives it meaning: the SPEI (the counterparty, their bank
  and the last four digits of their account, the transfer in the tracker),
  the order (the asset, the quantity, the price and whether it was a market,
  limit, stop or savings-plan order), or the fixed-term contract (folio,
  term, rate, maturity, principal and the interest paid). Categories:
  deposits (SPEI received, transfers from another client), withdrawals (to
  an own account, payments to someone else, the refund of one that came
  back, transfers to another client), trades and yield (fixed-term
  investments and maturities).
- **No tipping off, and it adds up.** Holds and their releases and order
  commitments (cash moving inside the same account) are not activity and do
  not appear; neither do free-text concepts or a return's cause. In minus
  out is the vault's cash, funds on hold included: the SQL suite and the
  smoke test check it against the balance.
- **The API.** `GET /api/v1/wealth/activity` pages through it newest first in
  the ledger's order (`?limit=` up to 200, `?cursor=` the ledger sequence of
  the last movement), filtered by `?category=ALL`, `DEPOSITS`, `WITHDRAWALS`,
  `TRADES` or `YIELD`, with the totals of all the activity by category (count,
  inflow, outflow) from the same REPEATABLE READ snapshot as the page. Since
  `0040` the totals are kept in `ifpe.totales_actividad`, updated in the
  transaction of each movement; until an older account's row is filled in, they
  are added up from the ledger.
- **The page** (`components/activity/`, `lib/activity.ts`,
  `store/activity.ts`): the totals of the filter (in, out, net, how many),
  the filter pills with their counts, a heading per day with its net, and
  per line its time, what it was, who or what, the exact signed amount in MXN
  and its links: the transfer in the tracker, the trade confirmation
  (`co_<order>`) and the asset, or the fixed-term. When the vault moves, the
  first page reloads by itself; deeper in the list a bar offers to refresh
  instead of jumping back to the top.

Tests: `tests/db/0029_perfil_inversionista_actividad.sql` (every kind of
movement, a frozen client, isolation), `backend/tests/actividad.rs`, unit
tests in `actividad.rs`, `lib/activity.test.ts`, `store/activity.test.ts`,
and the smoke and AML e2e.

## Pesos and dollars (migration `0030`)

The client keeps US dollars beside their pesos and converts between them in
an instant, with the rate in view and the spread stated before they confirm
(roadmap item 6). The Vault and the Account page show both balances; a
**Convert MXN / USD** button on each opens the converter.

- **Dollar custody, accounted like the pesos.** `ifpe.cuentas_divisas`: one
  USD account per client, tied to their MXN vault, with 8 decimals like every
  balance; its balance is always what its ledger justifies (shadow columns
  and a deferred check, as in pesos). `ifpe.transacciones_divisas`: the
  dollar ledger, immutable and chained by SHA-256 with its own head
  (`SC-FX-v1`). `ifpe.reserva_divisas` and `ifpe.estado_reserva_divisas`:
  Σ client dollars = Σ dollar custody at COMMIT (`SC_RESERVA_100`), exactly
  as for pesos. RLS: a client reads only their own dollar account and ledger.
- **One role.** `sc_divisas` alone quotes and converts. In the IFPE it writes
  only `saldo_disponible`, the MXN reserve and its two new movement types; in
  dollars, the account, the custody and their ledger.
- **The rate.** `ifpe.tasas_cambio`: the mid-market rate (MXN per dollar),
  the spread per side in basis points, how long a quote holds, and the source
  (`SIMULADO` until the price oracle writes it as `ORACULO`, see "Price
  oracle"; seeded at 18.4500, 30 bps, 30 seconds). A simulated rate quotes only under `MODO_DEMO` (503
  `FX_NO_DISPONIBLE` otherwise); an oracle rate older than its maximum age
  does not quote.
- **Quotes fixed by the database.** `ifpe.cotizaciones_divisas`: whoever
  writes a quote, the database sets its mid, bid, ask, spread, source and
  expiry: ask = ⌈mid·(1 + d)⌉ and bid = ⌊mid·(1 − d)⌋ to 4 decimals, d in
  basis points. While the client holds an unused quote of the same rate with
  at least 10 seconds left, the same quote comes back: the drawer refreshing
  it does not fill the table.
- **Conversions to the cent.** `ifpe.conversiones_divisas`: one per quote,
  with both legs in the same transaction. The client gives exactly what they
  sell and receives what they buy rounded down to the cent, never a residue
  that cannot move: MXN → USD `usd = ⌊mxn / ask⌋`, USD → MXN
  `mxn = ⌊usd · bid⌋`, and the spread cost against the mid, exact. The
  request carries the credit the client saw (`expected_credit`): only that
  figure is ever executed. The MXN ledger gains `COMPRA_DIVISAS` (out of the
  vault and the peso reserve) and `VENTA_DIVISAS` (into both); the balance
  changes, so the vault's version (`seq`) goes up and the WebSocket pushes
  the new vault, dollars included.
- **Value in the vault.** The vault adds `usd_cash` (dollars),
  `usd_cash_mxn` (those dollars at the mid, exact, part of the total) and
  `usd_mxn_rate`.
- **AML.** Buying dollars is the channel `COMPRA_DIVISAS` (outflow),
  evaluated before any write like a market buy: it counts for velocity and
  volume, not for the structuring or rapid-movement bands. Selling dollars
  is not evaluated (the client's own pesos coming back), but a client whose
  funds are on hold cannot sell either: both directions answer the constant
  `OPERACION_NO_DISPONIBLE`, with no notice. A quote moves no money: anyone
  gets one.
- **Proof of Reserve.** Every cut commits the dollar accounts in a sum tree
  of their own (leaf `SC-POR-v1:divisa`: the account, its USD balance, its
  salt, the order shuffled) with its total, the dollar custody and the
  dollar ledger's anchor; mandatory once any dollar has moved.
  `GET /api/v1/reserva/prueba` adds `divisas` (one inclusion proof per
  currency balance) and `saldo_actual_usd`; `POST /api/v1/reserva/verificar`
  accepts `divisas`. The Reserve tab shows the dollar tree, and the Solvency
  Explorer verifies the client's dollar leaf in the browser.
- **Activity.** Each conversion appears with what was paid or received in
  pesos, the dollars and the rate (`FX_TO_USD`, `FX_TO_MXN`, under Trades).
- **The API.** `GET /api/v1/wealth/fx/quote` (`FxQuote`: `quote_id`, `pair`,
  `mid`, `bid`, `ask`, `spread_bps`, `source`, `rate_as_of`, `issued_at`,
  `expires_at`, `valid_for_seconds`). `POST /api/v1/wealth/fx/convert` with
  `quote_id`, `direction` (`MXN_TO_USD` or `USD_TO_MXN`), `amount` (what is
  sold, cents at most) and `expected_credit` and `idempotency_key`: 201 with
  the receipt (`FxReceipt`: `debit`, `credit`, `rate`, `mid`, `spread_bps`,
  `spread_cost_mxn`, `executed_at`, both ledger links and the balances
  after), 200 for a repeated key. Errors: 400 (more than two decimals, over
  999,999,999.99), 404 (a quote that is not the client's), 409
  `FX_COTIZACION_VENCIDA`, `FX_COTIZACION_USADA`, `FX_IMPORTE_DISTINTO`,
  `CLAVE_IDEMPOTENCIA_REUTILIZADA`, 422 `MONTO_INSUFICIENTE` (not a cent of
  the other currency), `SALDO_INSUFICIENTE`, `KYC_NO_VERIFICADO`, 503
  `FX_NO_DISPONIBLE`.
- **The drawer** (`components/wealth/fx-converter-drawer.tsx`,
  `components/wealth/currency-balances.tsx`, `lib/fx.ts`): the mid, the ask
  and the bid, the spread per side and a countdown; the amount in what the
  client sells (Max fills it), and the exact debit, credit, rate and spread
  cost, computed with the backend's integer arithmetic (BigInt): what is
  shown is what converts. One idempotency key per attempt; an expired or used
  quote fetches the next and asks again. The receipt comes at once, with both
  ledger entries. A bottom sheet on a phone.

Tests: `tests/db/0030_divisas_usd.sql` (the rounding, both reserves at 100%,
the chains, RLS, a frozen client, the cut), `backend/tests/divisas.rs`, unit
tests in `divisas/calculo.rs`, `lib/fx.test.ts`, and the smoke (both
directions to the cent, the receipts, the activity, the client's dollar leaf
in a new cut) and AML e2e (a frozen client's refusal says nothing).

## Corporate calendar (migration `0031`)

What happens to the market's assets on known dates, and when the client's
own fixed-term investments mature (roadmap item 12): `/dashboard/calendar`,
opened from Discover and from each asset's page.

- **The catalog.** `mercado.eventos_corporativos`: ticker, type
  (`DIVIDENDO`, `REPORTE_TRIMESTRAL`, `VENCIMIENTO`, `CORTE_CUPON`), date,
  title, detail, an estimated annual yield or amount (one or neither; a
  report estimates nothing) and whether the issuer has confirmed the date.
  Public market information: the client and the market read it; only the
  schema owner writes it (operations keeps it, like prices until the
  oracle). The seed follows each asset's real cycle, relative to the
  migration's date: Tesla's quarterly report for `STSLA` (estimated; Tesla
  pays no dividend), the quarterly custody attestations of `AUG1` and `AGT1`,
  the weekly 28-day CETES maturities (`CETES28`, Thursdays, with the yield)
  and each 28-day cycle of `SCT28`. No asset of today pays a dividend or a
  coupon, so none is invented.
- **The client's own maturities.** The API adds the maturity of each of the
  client's fixed-term investments (`sofom.contratos_mutuo`, `VIGENTE`),
  projected from the contract when read (never copied): its date, its rate
  and what it pays back (principal plus ACT/360 interest, as the settlement
  will).
- **The API.** `GET /api/v1/market/corporate-events?scope=ALL|MY_PORTFOLIO`:
  from today (Mexico City) to six months ahead, chronological; each event
  with `type` (`DIVIDEND`, `QUARTERLY_REPORT`, `MATURITY`, `COUPON`),
  `ticker` and `asset_name`, `title`, `detail`, `estimated_yield_pct` or
  `estimated_amount_mxn`, `confirmed`, `source` (`market` or `fixed_term`,
  with `contract_folio`), and `held` and `watched`. `MY_PORTFOLIO` keeps the
  assets the client holds or follows and their fixed terms. Read as the
  client (`sc_cliente`, RLS): their positions, watchlist and contracts, never
  anyone else's. Outside `MODO_DEMO`, only assets with a real price, like
  Discover. A client whose funds are on hold sees it like anyone else: it
  moves no money.
- **The page** (`app/dashboard/calendar/page.tsx`, `lib/calendar.ts`): a
  terminal-style list by month and day (today, tomorrow, in N days), a badge
  per event type with a legend and its counts, the ticker linked to its
  asset, the fixed term linked to Invest with what it returns, Confirmed or
  Estimated, and **My portfolio & watchlist** kept in the address
  (`?scope=MY_PORTFOLIO`). Each asset's page shows its next three dates
  (`components/markets/asset-events.tsx`).

Tests: `tests/db/0031_eventos_corporativos.sql`,
`backend/tests/eventos_corporativos.rs`, `lib/calendar.test.ts`, and the
smoke (the list against the API, the client's maturity against the
database, the filter, the asset's dates, a phone) and AML e2e.

## Operations console (migration `0032`)

The back office's human queues in a staff console of their own,
`/admin/operaciones`: the KYC files a person must decide (a declared PEP, a
provider result that asks for review), the company records (*personas
morales*, since `0037`; see "Business Treasury") and the clients' SPEI
clarifications (LTOSF art. 23). It works through the operator routes that already moved
them, plus two reads. Operators have no AML access, and nothing here shows
a compliance determination.

Its **Gold custody** tab shows the gold trusts (each marked demo or live), their
bars with the `SC-POR-v1:lingotes` digest recomputed in the browser, the
fiduciary's attestations and the custody fee, all read-only. It also **checks** a
batch of bars, taking bars out, or an attestation: format, repeated serials,
the fiduciary's totals and hash, and that the bars left cover the clients' gold.
**It registers nothing.** No role of the application may write those tables
(migration `0036`), so a check that passes ends in the statement the database owner
runs with a ticket and a second approver; the statement commits only if the
inventory is still the one checked (`backend/src/oro/fideicomisos.rs`).

- **Access.** The console is for `OPERADOR` users. A client who opens it is
  sent to their dashboard and compliance staff to `/admin/aml`; an operator
  lands on it after signing in, and the staff notices of `/dashboard` and
  `/admin/aml` link to it. The API repeats the rule: every route is operator
  only, with the second factor (403; `MFA_REQUERIDO` for a staff session
  without it). A 401 ends on the sign-in page with the "session expired"
  notice.
- **KYC & PEP reviews** (the first tab):
  - `GET /api/v1/operaciones/kyc/pendientes`: the files in `EN_REVISION`,
    oldest submission first, with the provider's result for the submission
    on file.
  - `GET /api/v1/operaciones/kyc/declaraciones-faltantes`: clients verified before
    migration `0017`, without their occupation, source of funds or PEP
    declaration. Their file says so too (`declaraciones`: `FALTANTES`). It blocks
    nothing. Since `0040` the client answers from the dashboard, once
    (`POST /api/v1/kyc/declaraciones`, then `COMPLEMENTARIAS`): their file is not
    reopened, and a declared PEP becomes High at once.
  - **New:** `GET /api/v1/operaciones/kyc/{cliente_id}`: the file for the
    decision. The declared identity (name, CURP, RFC, birth, nationality,
    address, the INE's voter key, CIC, citizen identifier and years), the
    declarations (occupation, source of funds, PEP) and the agreements
    accepted, the account's status and level, the thresholds
    (`umbral_score_minimo`, `umbral_revision`, `max_intentos`), every
    provider result, latest first (at most 50, without the evidence, the
    signature or the raw response; the one under review is `en_curso`), and
    the history (oldest first: each step with its database role and, for a
    decision, the operator's email and reason). Never the compliance
    determination: no risk level, no compliance PEP flag, no alerts.
  - Approve: `POST /api/v1/operaciones/kyc/{cliente_id}`
    `{"estatus_kyc": "VERIFICADO", "verificacion_id", "nivel_riesgo_pld": "BAJO" | "MEDIO" | "ALTO"}`.
    The `verificacion_id` is the submission the operator reviewed; if the
    client submitted again meanwhile, 409 `KYC_DICTAMEN_DESACTUALIZADO` and
    the console reloads the file. The database still refuses a submission
    below `umbral_revision` or with a failed check, and a declared PEP
    becomes PEP at `ALTO` whatever the tier sent (`0017`), so the console
    offers High alone for one and lists why a file cannot be approved. A
    client already flagged PEP keeps `ALTO` silently: an error would tell
    the operator that compliance flagged them.
  - Reject: the same route with `{"estatus_kyc": "RECHAZADO", "motivo"}`.
    The client reads the reason on their verification page, so it follows
    the rule of the clarification notes (`ifpe.nota_neutral`, `0025`): **new
    in `0032`**, the database refuses a reason that names AML, PLD, the UIF,
    a PEP, compliance, a freeze, an alert, a suspicion, an investigation, a
    risk, a hold or an unusual operation (422 `KYC_MOTIVO`). Rejections
    without an operator (the provider's fixed texts) are unchanged.
- **Corporate KYC (*Personas Morales*)** (`?tab=empresas`, since `0037`): the
  company records under review, oldest first, each with its representative's
  acceptance and its beneficial owners counted; a case (`?empresa=<id>`)
  shows the razón social, the moral RFC, the acta constitutiva, the folio
  mercantil, the representative, the treasury roles and the beneficial
  owners, and the operator verifies it or asks for corrections with a
  neutral reason (`ifpe.nota_neutral`). Verify stays off until the
  representative accepted and one beneficial owner is declared. Since `0039`
  the tab also lists the changes of legal representative (one operator reviews,
  another approves), and a case shows the registered documents and the history
  of representatives.
- **SPEI clarifications** (`?tab=aclaraciones`):
  - `GET /api/v1/operaciones/spei/aclaraciones`: the active ones, oldest
    first, now with the transfer's amount and direction, the client's name
    and email, the operator who started the review and the answer's target
    date (`vence_en`: 45 days after opening).
  - **New:** `GET /api/v1/operaciones/spei/aclaraciones/{id}`: one
    clarification, open or closed, with its transfer as the client sees it
    (the same masked counterparty and Banxico's cause as a short code, never
    the internal reasons, which can name the blocked persons list) and the
    staff trail (`pasos`).
  - `POST /api/v1/operaciones/spei/aclaraciones/{id}`: `EN_REVISION`, then
    `RESUELTA` or `RECHAZADA` with the note (an open one can close at once);
    422 `ACLARACION_NOTA`, 409 `ACLARACION_TRANSICION` or
    `ACLARACION_CERRADA`.
- **The staff trail** (`ifpe.aclaraciones_pasos`): immutable, one row per
  step (the opening and each change of state) with both states, the note
  after the step, the operator and the database role. Only a trigger writes
  it, in the step's own transaction. The operator's transaction names the
  operator (`sc.operador_id`, as the KYC decision already did), and the
  database refuses a change by the SPEI operator's role without one
  (`SC_ACLARACION_SIN_OPERADOR`, a 500 `INTEGRIDAD`: the backend always names
  one). Steps from before the migration come from the client's security
  log, without an operator. The SPEI operator and the auditor read it; the
  client still sees their own steps, without the staff.
- **No tipping off, here too.** A rejection reason and a clarification note
  are checked as they are typed against the database's list (since `0033`
  the same as the console's: laundering, illicit funds, terrorism,
  sanctions, OFAC and the blocked persons list, monitoring and restrictions
  included): the console names each word to remove and will not send the
  text. Neutral templates per
  outcome start a text. A frozen client's clarification reads like anyone's.
- **The UI** (`frontend/src/app/admin/operaciones`,
  `frontend/src/components/admin/ops/`), Sovereign Gold: seven tiles (files in
  review, declared PEP, company records, clarifications open, in review, due
  within 7 days, overdue); the three queues polled every 30 s (paused while the
  tab is hidden, backing off after an error) with search and filters; a drawer
  per case, linkable (`?expediente=`, `?empresa=`, `?aclaracion=`). The KYC drawer opens with the
  PEP declaration, then the provider's similarity against both thresholds,
  each check (with what the INE read next to what was declared), the
  identity, the declarations and the history. The clarification drawer
  shows the client's request, the transfer (clave de rastreo with copy, the
  settlement steps, Banxico's CEP link), the staff trail and the answer.
  Approving, rejecting and closing ask for confirmation (starting a review
  does not); phones get cards instead of tables.
  `frontend/src/lib/operations.ts` holds the console's rules (the tiers
  allowed, what blocks an approval, the text check, the due dates, the
  errors' English) and `frontend/src/types/operations.ts` the operator's
  JSON, in Spanish like the compliance console's.

Tests: `tests/db/0032_consola_operaciones.sql`, `backend/tests/kyc.rs`,
`backend/tests/aclaraciones.rs`, `frontend/src/lib/operations.test.ts`, and
`frontend/e2e/aml.mjs`: each role's routing, a declared PEP approved at High,
a tipping-off rejection reason refused by the console and the database, and
the frozen client's clarification reviewed and resolved without a word of
the freeze.

Since `0040` the clarifications tab also has the notes waiting for a second
operator and the claims for deposits that never arrived, and a fifth tab removes
the sign-in factors a client lost. Tests: `backend/tests/endurecimiento.rs` and
`frontend/e2e/aml.mjs`.

Left: the same two-person rule for the rejection reasons of KYC files and
company records (DEPLOYMENT.md §12, risk 44). The database's rule caught up with
the console in `0033` (risk 56, closed).

## ISR withholding and the server's PDFs (migration `0033`)

Two of the pre-launch blockers (DEPLOYMENT.md §12): the SOFOM now withholds
ISR from the fixed-term interest it pays (risk 31, closed), and the server
writes the client's documents as PDFs (risk 29, narrowed). The database's
rule for the texts a client reads caught up with the operations console
(risk 56, closed).

**ISR withheld at payment** (LISR art. 54). The SOFOM is a member of the
financial system: when it pays a mutuum's interest, it withholds ISR on the
capital that earned it, at the annual rate the LIF sets for each year
(`kyc.parametros_fiscales`: 0.50% in 2025, 0.90% in 2026):

```text
ISR = Σ capital × rate(year) / 100 × days of the term in that year / 365
```

to 10⁻⁸ (half up), and never more than the interest. The term's days,
`[start, maturity)`, are split by calendar year, each at its year's rate.

- **Computed twice.** `sofom.isr_tramos` splits the term and finds the rates
  (one rule for both sides). `backend/src/sofom/isr.rs` computes the
  withholding in integer arithmetic, and the database repeats it
  (`sofom.isr_retencion`) when it books it: if the two differ, nothing is
  paid.
- **The rate is never assumed.** A year of the term without its rate stops
  the payment (422 `ISR_TASA_NO_PUBLICADA`; the settlement worker logs it at
  ERROR) until a migration loads the rate (DEPLOYMENT.md §10.8). A
  projection (an open contract, a new one's receipt) uses the latest
  published rate for that year and marks it (`tasa_publicada: false`).
- **The ledgers.** At settlement the SOFOM books the gross interest
  (`PAGO_INTERES_MUTUO`), then `RETENCION_ISR` (the ISR leaves the investor's
  balance and stays in the SOFOM's cash, owed to the SAT), then
  `RETORNO_A_IFPE` with principal + interest − ISR, mirrored by the IFPE's
  `RETORNO_DE_SOFOM`. The reserve stays 1:1: custody receives exactly what
  the vault is credited. A contract cannot become `LIQUIDADO` without its
  exact withholding (`SC_ISR_SIN_RETENCION`).
- **The payable** (`sofom.isr_retenido`, immutable, no truncate). One row
  per withholding (its movement, the contract, the capital, the gross and
  net interest, the slices with their rates), written only by the trigger on
  its movement; one per payment to the SAT (`ENTERO_ISR`: the month, the
  payment reference and the operator), never more than the month withheld
  (`ISR_ENTERO_EXCEDE`). `sofom.v_isr_por_enterar` gives what each month
  still owes, and the SOFOM's cash must also cover it
  (`sofom.requerido_liquidez`). A client reads only its own rows (RLS).
- **Operators:** `GET /api/v1/operaciones/isr` (withheld, paid and owed, by
  month) and `POST /api/v1/operaciones/isr/enteros` (`periodo`, `monto`,
  `referencia_sat`, `clave_idempotencia`): a payment to the SAT, with the
  operator who recorded it.
- **What the client sees** (exact to 10⁻⁸; the client JSON says `isr` or
  `isr_withheld`, never `retenido` or `retención`, which in the vault name a
  hold):
  - investing: the receipt shows the gross interest, the ISR at payment and
    the net (`isr_al_vencimiento`, `interes_neto_al_vencimiento`), and says
    when a rate is projected;
  - the Invest card: the net interest at maturity of the open contracts;
    for a settled one, the interest paid, the ISR withheld and the net;
  - Activity: a maturity's `isr_withheld`, and "− $X ISR withheld" on its row;
  - the Tax Center: the ISR withheld, the `isr_withheld` CSV column and the
    Constancia (above).
- **Before `0033`** a contract was paid gross: it keeps no withholding, and
  the Tax Center keeps estimating its ISR.

**PDFs from the server** (`backend/src/pdf.rs`, the layout;
`backend/src/patrimonio/pdf.rs`, the documents):

- `GET /api/v1/wealth/documentos/{id}/pdf`: a trade confirmation or a
  monthly statement; `GET /api/v1/wealth/impuestos/constancia.pdf?year=`:
  the year's Constancia de Retenciones. The client's own documents only (404
  for anyone else's), `Content-Disposition: attachment` with a plain file
  name, `Cache-Control: no-store`.
- **Pure Rust** (`pdf-writer`): no browser, no system fonts, nothing to
  install. Letter size, black on white, only the PDF standard fonts
  (Helvetica; Courier for figures and hashes) with WinAnsi text, so Spanish
  prints whole. Uncompressed and deterministic: the same document gives the
  same bytes (no creation date; the file id is the document's digest), and
  every figure, hash and Merkle root can be found in the file with `grep`.
- **On every PDF:** the exact figures (pesos to the cent; quantities, the
  ISR and the balance after each movement to 10⁻⁸, never rounded); the
  **SHA-256 of the JSON** the API serves for that document, which anyone
  can fetch and compare (also in the `X-Document-Digest` header); the
  ledger reference; and the **Proof of Reserve seal**: the Merkle root of
  the first published cut that covers the document's movements (pending
  until one does). For a closed period the digest can be recomputed at any
  time; a document still in progress (this month's statement, this year's
  Constancia) changes with its period.
- **No tipping off:** a PDF says what the screens say, in the same neutral
  words (a hold is "Funds on hold (still fully backed)"), and nothing more.
- **The pages:** "Download PDF" next to Print and JSON in the Document
  Inbox's viewer and on the Tax Center's Constancia. The button saves the
  server's file under its name, only if it is a PDF, and shows what it
  saved with the digest (`frontend/src/lib/pdf.ts`).

The PDFs are not signed, and neither a statement nor the Constancia is a
CFDI (DEPLOYMENT.md §12, risk 29).

**The client-text rule, complete** (risk 56). `ifpe.nota_neutral`, which
guards a clarification's note and an operator's KYC rejection reason, now
refuses the console's whole list: laundering, illicit funds, terrorism,
sanctions, OFAC and the blocked persons list, monitoring and restrictions
too, in Spanish and in English, accents and capitals included (422
`ACLARACION_NOTA`, `KYC_MOTIVO`). Before enforcing it, the migration audits
what clients already read: a failing text stops it and is named by id,
never by its words (DEPLOYMENT.md §6.1). Every database here had none. The
console checks the same list as it is typed (`TIPPING_OFF_TERMS`).

Tests: `tests/db/0033_retencion_isr_nota_neutral.sql` (70 checks),
`backend/tests/isr.rs` (Rust's withholding is the database's, no rate no
payment, a payment to the SAT), `backend/tests/documentos.rs` and
`backend/tests/impuestos.rs` (the PDFs' figures, digest and seal, the same
bytes twice, someone else's document), `frontend/src/lib/pdf.test.ts`,
`taxes.test.ts`, `activity.test.ts`, `operations.test.ts`; end to end,
`smoke.mjs` (a contract collected with its ISR withheld, the Tax Center, the
CSV, the Constancia and both PDFs, read back) and `aml.mjs` (a frozen
client's statement PDF and Constancia without a tipping-off word, and the
database refusing each of the new words).

## Allocated gold in a fideicomiso (migration `0036`)

The client keeps physical gold beside their pesos and dollars: milligrams of
fine gold (999.9) backed by numbered bars that an irrevocable administration
and custody trust (*fideicomiso de administración y custodia*) holds outside
the institution's balance sheet. The clients' gold is a warehouse receipt,
never lent: the database refuses any COMMIT in which it is not fully backed.

- **The trust and its bars.** `ifpe.reserva_oro`: one row per trust, with its
  fiduciary institution (`institucion_fiduciaria`) and contract folio
  (`folio_fideicomiso`), and the gold it holds for clients (`saldo_mg`).
  `ifpe.lingotes_fideicomiso`: each bar's serial number, refiner, fineness
  (999.9), fine weight in milligrams (`NUMERIC(18,8)`), trust, vault location
  (never published) and status (`EN_CUSTODIA` or `RETIRADO`; a withdrawn bar
  never comes back). Trusts and bars are never deleted, and their identity
  never changes (`SC_FIDEICOMISO_INMUTABLE`, `SC_LINGOTE_INMUTABLE`). The
  fiduciary's attestations go to `ifpe.constancias_fideicomiso`. Only the
  schema owner registers trusts, bars and physical deposits or withdrawals;
  `MODO_DEMO` bootstraps a demo trust (`DEMO-FID-0001`, five demo kilobars),
  never used outside demo mode.
- **Two solvency invariants, at COMMIT.** `SC_RESERVA_ORO_100`: the clients'
  milligrams equal the gold reserve (`ifpe.estado_reserva_oro`).
  `SC_LINGOTES_RESPALDO_100`: each trust's reserve is at most the fine weight
  of its bars `EN_CUSTODIA`. What exceeds it is the institution's own gold in
  the trust, never client money. The allocation is pooled: each client's
  milligrams are an undivided share of the trust's identified bars, not a
  bar per client.
- **Who changes the bars** (`0039`). No role of the application writes them. In
  the operations console (`?tab=oro`) an operator checks and requests bars in,
  bars out or a fiduciary attestation (`ifpe.solicitudes_custodia_oro`, with
  the SHA-256 of what is registered), and **another** operator approves it from
  their own session, after a step-up. The function that approves registers
  exactly the stored copy in the same transaction, and only if the inventory
  ends with the hash that was checked. A request lasts 72 hours, and
  `nucleo.pasos_cuatro_ojos` keeps who took each step.
- **Bars against purchases** (`0039`). Every bar that enters or leaves writes
  its trust's row, the one each purchase locks and updates, so the two always
  go one after the other, hand-written SQL included. Before, a bar taken out
  while a purchase committed could leave a client's gold without a bar.
- **Accounts and ledger.** `ifpe.cuentas_oro`: one per client, tied to their
  MXN vault, in milligrams with 3 decimals (1 µg). `ifpe.transacciones_oro`:
  immutable and chained by SHA-256 with its own head (`SC-ORO-v1`), with
  shadow balances checked at COMMIT. `DEPOSITO_ORO` and `COMPRA_ORO` credit
  the client and the trust; `RETIRO_ORO`, `VENTA_ORO` and
  `COMISION_CUSTODIA_AUC` debit both; `TRANSFERENCIA_ORO` moves between two
  clients. A client whose funds are on hold cannot debit gold (the constant
  `OPERACION_NO_DISPONIBLE`, with no notice); receiving still works.
- **One role.** `sc_oro` alone quotes, converts, transfers and charges the
  fee. In the IFPE it writes only `saldo_disponible`, the MXN reserve and its
  two movement types `COMPRA_ORO` and `VENTA_ORO`; it never writes a physical
  deposit or withdrawal (`tx_oro_sin_fisicos`).
- **The price.** `ifpe.precios_oro`: pesos per gram of fine gold (4
  decimals), the spread per side in basis points, how long a quote holds,
  the source and an `operable` switch. It is seeded `SIMULADO` (2,350.0000,
  50 bps, 30 seconds), offered only under `MODO_DEMO` (503
  `ORO_NO_DISPONIBLE` otherwise) until the price oracle writes `ORACULO`
  prices (see "Price oracle"); an oracle price older than its maximum age is
  not offered. Setting `operable`
  to false is the operator's halt: it also stops quotes already issued.
- **Exact arithmetic.** ask = ⌈mid·(1 + d)⌉ and bid = ⌊mid·(1 − d)⌋ to 4
  decimals. Buying with pesos: mg = ⌊mxn · 10⁶ / ask⌋ / 1000, to the
  microgram, down. Selling: mxn = ⌊mg · bid / 1000⌋, to the cent, down. The
  spread cost against the mid is exact (`NUMERIC(24,10)`). The backend
  (`oro/calculo.rs`) and the browser (`lib/gold.ts`, BigInt) repeat the
  database's figures, and a conversion runs only if the credit the client saw
  (`expected_credit`) is exactly the result. With dollars, the USD leg is a
  regular FX conversion (as `sc_divisas`) in the same transaction, and both
  spreads are shown.
- **Free transfers between clients.** `ifpe.transferencias_oro`: milligrams
  to another client's vault, identified by its CLABE, with no fee, behind
  step-up. Both parties need a verified KYC (`SC_KYC_REQUERIDO`). For AML the
  transfer is valued at the mid price (entity `ORO`, channels `ORO_ENVIADO`
  and `ORO_RECIBIDO`), and both sides are evaluated and covered at COMMIT.
- **Paying MXN by SPEI with gold.** `POST /api/v1/wealth/gold/pay-spei`
  (step-up) sells exactly the gold the amount needs, in one transaction:
  mg = ⌈M · 10⁶ / bid⌉ / 1000 for M pesos, so the proceeds reach M and the
  cent of excess, if any, stays in the vault; the sale's tax lot; the
  withdrawal; and the SPEI order (`ifpe.pagos_oro_spei` ties them; a sale
  for a payment without its order fails at COMMIT). The AML check of the
  outbound transfer runs before any write. It pays a linked account in the
  client's name, or, with `SPEI_TRANSFERENCIAS_TERCEROS=true`, a third
  party's CLABE. `GET /api/v1/wealth/gold/pay-spei/preview` shows the same
  figures and the SAT disposition without writing.
- **The custody fee (AUC).** `ifpe.tarifas_custodia`: basis points a year
  (40, that is 0.40%, seeded; immutable versions with their start date), a
  commercial parameter. `ifpe.cobros_custodia_oro`: at the close of each
  Mexico City month, each gold account pays the rate in force when the month
  began on each day's closing balance (Actual/365). The database computes it
  from the ledger (`ifpe.comision_custodia_oro`) and accepts no other amount;
  the worker (`CUSTODIA_ORO_INTERVALO_SEG`, 1 hour by default, 0 off) charges
  it in gold, valued at the mid. When the balance no longer covers it, what
  is left is charged and the rest waived; a vault on hold or closed, or a
  price that is not offered, leaves the month for a later pass. Each month's
  charge is recorded, even at zero.
- **SAT cost-basis lots.** `kyc.lotes_fiscales_oro`, written only by
  triggers: each acquisition (purchase, transfer in at the reference value,
  physical deposit) and each outflow with the weighted-average cost
  (`costo_promedio`). Each disposition (sale, SPEI payment, custody fee)
  releases `round(cost · mg / held, 8)` of cost (all of it when everything
  goes) and records the nominal gain or loss (`enajenacion`); a transfer out
  or a physical withdrawal releases cost with no gain. At COMMIT the lots add
  up to the gold account (`SC_LOTES_INCOHERENTES`). No inflation adjustment,
  no withholding and no rate is assumed.
- **Proof of Reserve.** Every cut commits the gold accounts in a sum tree of
  their own: leaf = SHA256("SC-POR-v1:oro" ‖ 0x00 ‖ account ‖ milligrams as
  u128 big-endian in 10⁻⁸ mg ‖ salt), keyed by the client's vault, with the
  liabilities, the reserve, the number and weight of the bars, the gold
  ledger's anchor and the inventory hash: SHA-256 over
  `SC-POR-v1:lingotes`, the number of bars and, for each bar in canonical
  order, its fiduciary, trust folio, refiner, serial number, fineness (one
  decimal), fine milligrams (eight decimals) and `CUSTODIA` (or
  `DEMOSTRACION`); each field is its UTF-8 length, a colon and the value,
  joined with `|`. `GET /api/v1/reserva/cortes/{id}/lingotes` publishes that
  list per trust, with the fiduciary's latest attestation, and never a vault
  location. The Reserve tab rehashes it in the browser and verifies the
  client's gold leaf up to the gold root (`lib/gold-reserve.ts`,
  `lib/merkle-verifier.ts`).
- **Value in the vault.** The vault (and the WebSocket's snapshots) adds
  `gold_mg`, `gold_mxn` (the gold at the mid, rounded down to the cent, part
  of the total) and `gold_price_per_gram`. A gold-only change is pushed as a
  snapshot at the same `seq`.
- **The Vault.** The allocated gold card (`components/vault/allocated-gold-card.tsx`)
  shows the grams and milligrams, their value in pesos and dollars, the price
  and the custody fee; Buy and Sell open the trade drawer
  (`components/wealth/gold-trade-drawer.tsx`), and **Pay MXN via SPEI using
  gold** the payment drawer (`gold-pay-drawer.tsx`), with the live spread,
  the gold sold, the excess and the SAT preview (proceeds, weighted-average
  cost basis, nominal gain or loss) before the step-up.
- **The API.** `GET /api/v1/ifpe/oro/cuenta` (balance, value, fineness,
  price, custody fee), `GET /api/v1/ifpe/oro/movimientos?limit=&before=`,
  `GET /api/v1/ifpe/oro/cotizacion` (`GoldQuote`), `POST
  /api/v1/ifpe/oro/convertir` with `quote_id`, `fx_quote_id` (only with
  dollars), `direction` (`MXN_TO_GOLD`, `GOLD_TO_MXN`, `USD_TO_GOLD`,
  `GOLD_TO_USD`), `amount` (what is sold: 2 decimals for money, 3 for
  milligrams), `expected_credit` and `idempotency_key` (201, or 200 for a
  repeated key), `POST /api/v1/ifpe/oro/transferencias` with
  `destination_clabe`, `amount_mg`, `concept` and `idempotency_key`,
  `POST /api/v1/wealth/gold/pay-spei` with `quote_id`, `amount`,
  `expected_gold_mg`, `linked_account_id` or `beneficiary`, `concept`,
  `numeric_reference` and `idempotency_key`, and `GET
  /api/v1/auditoria/ledger/oro` (operator or auditor). Errors: 409
  `ORO_COTIZACION_VENCIDA`, `ORO_COTIZACION_USADA`, `ORO_IMPORTE_DISTINTO`,
  `CLAVE_IDEMPOTENCIA_REUTILIZADA`; 422 `SALDO_INSUFICIENTE`,
  `MONTO_INSUFICIENTE`, `ORO_SIN_EXISTENCIAS` (no free bars for a purchase),
  `DESTINO_NO_ACREDITABLE`, `KYC_NO_VERIFICADO`; 503 `ORO_NO_DISPONIBLE`.
- **Tax Center.** The summary (`SC-FISCAL-v3`), the accounting CSV and the
  Constancia (`SC-CONSTANCIA-v2`) include the gold (see "Tax Center").
- **Limits.** One trust per operation: a purchase goes to the first trust
  with free bars, a sale comes from the first with enough gold, so with
  several trusts a sale larger than any one of them is refused (503) even
  when the sum covers it. No physical delivery yet. Outside `MODO_DEMO` the
  price comes only from the price oracle (`DEPLOYMENT.md` §10.13; §12, items
  62–66 and 71).

Tests: `tests/db/0036_fideicomiso_oro_y_b2b.sql` (270 checks: the price and
quotes, the trusts and bars, both invariants, the chain with a pinned
vector, conversions, transfers with AML on both sides, pay-with-gold, the
fee against a day-by-day reference, the lots, the cut with pinned leaf and
inventory vectors, the batch monitor, the persona moral), `backend/tests/oro.rs`,
unit tests in `oro/calculo.rs`, `lib/gold.test.ts`, `lib/gold-reserve.test.ts`,
and the smoke (a purchase, a sale and a payment to the cent, the receipts,
the gold leaf and the bars in a new cut, the Tax Center and its CSV).

## Business Treasury: personas morales (migrations `0036` and `0037`)

A company (*persona moral*) has its own vault, email and sign-in, like an
individual. `kyc.clientes.tipo_persona` (`FISICA | MORAL`) has existed since
`0001` (a CURP only for a persona física); `0036` adds the company's record
and its treasury roles.

- **Sign-up.** `/auth/register` offers Individual (*persona física*) or
  Business Treasury (*persona moral*): a company gives its razón social and
  its 12-character RFC, checked for structure, date and check digit
  (`rfc::validar_persona_moral`; an individual's RFC has 13), and has no
  surnames.
- **The company record** (`kyc.empresas_perfil`, `GET|POST /api/v1/kyc/empresa`):
  the RFC, razón social and incorporation date, the acta constitutiva (deed
  number, notary and the notary's number, state), the folio mercantil, and
  the legal representative: a registered persona física, named by the email
  of their own account, with their power of attorney (deed and date). 201
  the first time, 200 for a correction (which goes back to the queue) or an
  identical resend; a verified record no longer changes. An RFC whose date
  differs from the incorporation date only warns. A company goes through no
  biometrics: `/dashboard/verify` shows its record and follows it in three
  stages (filed, the representative's answer, the KYC desk's review).
- **The legal representative** receives the `ADMIN_TESORERIA` role as
  representative, pending; they accept it (with a verified KYC) or decline
  it from their own dashboard (`/dashboard/treasury`).
- **The KYC desk's verdict** (`GET /api/v1/operaciones/kyc/empresas/pendientes`,
  `GET|POST /api/v1/operaciones/kyc/empresas/{cliente_id}`, operators with
  two-step verification): `VERIFICADA`, or `RECHAZADA` with a reason the
  company reads (so it passes `ifpe.nota_neutral`, like an individual's),
  on the submission the operator reviewed (`enviado_en`; a newer one answers
  409 `KYC_DICTAMEN_DESACTUALIZADO`). Verifying needs the representative's
  acceptance and verified KYC; the company's account then becomes
  `VERIFICADO` with its razón social, RFC and acta, and operates while its
  representative can operate. No operator rules on their own company. Since
  `0037` verifying also needs at least one current beneficial owner and at
  most 100.00 % declared (422 `BENEFICIARIOS_CONTROLADORES_REQUERIDOS`,
  `BENEFICIARIOS_CONTROLADORES_PORCENTAJE`), and the desk works in the
  console's Corporate KYC tab (see "Operations console").
- **Beneficial owners** (*beneficiarios controladores*, LFPIORPI; `0037`):
  `kyc.beneficiarios_controladores`, `GET|POST
  /api/v1/kyc/empresa/beneficiarios-controladores` and `POST
  .../{id}/baja`. The company declares them on `/dashboard/verify` once its
  record is filed, or in Treasury, behind step-up: full name, CURP
  (required for Mexican nationals), RFC, nationality, direct or indirect
  ownership (`NUMERIC(5,2)`), the control mechanism (ownership, voting
  rights, appointing the management, or another one described) and an
  identity document. Rows are only added: a removal is a row of its own,
  with its reason. The current ownership never adds up to more than
  100.00 %, and a verified company keeps at least one. The database records
  who registered each one and from which session.
- **Treasury roles** (`kyc.usuarios_empresa`, `GET|POST
  /api/v1/empresa/usuarios`, `POST /api/v1/empresa/usuarios/{id}/aceptar`,
  `/rechazar`, `/revocar`): once verified, the company invites registered
  individuals as `ADMIN_TESORERIA` (treasury admin), `OPERADOR_PAGOS`
  (payments operator) or `AUDITOR_EXTERNO` (external auditor), behind
  step-up; each person accepts or declines from their own session; the
  company revokes, behind step-up, but never the legal representative's role
  here. RLS: a company reads its record and roles; a person, the companies
  where they hold or are offered a role; an admin or external auditor, their
  company's roles.
- **Acting for the company** (`0037`). A person with an active role chooses
  *Operate as this company* in Treasury, and their tab then sends
  `X-Empresa-Id: <company id>` on every signed-in call but their own session
  (`/yo`, `/auth/*`). The backend's route layer (`routes/actuacion.rs`)
  admits the header only on the routes used for a company, each with what it
  needs, and only for a person with an `ACTIVO` role in that company who can
  operate; the handler then works on the company's account with the person's
  session, second factor and step-up. Anything else for a company is 403
  `ROL_EMPRESA_INSUFICIENTE`, never done as the person.
  - `ADMIN_TESORERIA`: everything: payments, conversions, roles, beneficial
    owners and agreements.
  - `OPERADOR_PAGOS`: payments and conversions within the limits set when
    the role is granted (`limite_operacion_mxn`, `limite_diario_mxn`, per
    Mexico City day; 422 `LIMITE_PAPEL_EXCEDIDO`). Without limits it moves
    no money, so roles granted before `0037` are granted again.
  - `AUDITOR_EXTERNO`: reading only (the vault, the movements, the reserve,
    the documents, the agreements, the Tax Center), in read-only
    transactions.
  - The database repeats it: with the person in `sc.actor_empresa`, a
    trigger on each of the three ledgers checks the role and the limits, and
    every write lands in `kyc.operaciones_empresa` (`GET
    /api/v1/empresa/operaciones`: who, the role, what, the amount).
  - `GET /api/v1/empresa/actuacion` gives the banner: the company, the role,
    what it allows, and an operator's limits and what is left today. The
    markets, the SOFOM and the person's own pages are not offered while
    acting, and the vault refreshes by request (its WebSocket is the
    person's). A backend without the route (404) ends acting at once.
- **Four eyes on every payment out** (`0038`). Money or gold leaving a
  company's vault waits for a second person. The six routes that pay
  (`/spei/transfer`, `/wealth/withdraw`, `/wealth/gold/pay-spei`,
  `/ifpe/retiros`, `/ifpe/transferencias`, `/ifpe/oro/transferencias`)
  validate the payment as usual and, for a company, answer 202 with a request
  (`{ "aprobacion": … }`) instead of paying. Individuals pay as before.
  - **Who submits:** a treasury admin, or a payments operator within their
    limits, from their own sign-in and with a step-up window. If no other
    treasury admin could approve it: 422 `SIN_SEGUNDO_APROBADOR`.
  - **The company's own sign-in never submits** (403 `EMPRESA_NO_PIDE_PAGOS`):
    it does not say which person is using it, so whoever held its password and
    was also an approver could do both parts alone. It reads the queue, buys
    and sells gold and manages roles. The Vault, Account, Transfers and
    Treasury say so where the payment button would be.
  - **Who approves:** another person with the role `ADMIN_TESORERIA`, from
    their own sign-in and with a step-up window. Never whoever submitted it,
    from any session or with any role (403 `CUATRO_OJOS`), and never the
    company's own sign-in (403 `APROBADOR_NO_AUTORIZADO`).
  - **Who is told**, in the notification center, with no email involved
    (`kyc.avisos_pago_empresa`): every treasury admin who could approve it, when
    it is submitted; whoever submitted it, when it is paid, rejected, expires or
    could not be paid. Each reads it in their own account, not while acting for
    the company.
  - **What is approved:** an immutable copy of the payment, with its SHA-256
    (`huella`); approving sends back the digest on screen. The payment is built
    only from that copy.
  - **Approving pays**, in one database transaction. It runs in the name of
    whoever submitted it, so their role and limits, the balance, the freezes,
    the AML rules and the linked account are checked again at that moment. Two
    approvals at once pay once.
  - **Paying with gold** fixes the pesos, the destination and the most gold it
    may sell: what was on screen plus 0.5 % (`MARGEN_ORO_PB`, repeated by the
    database). It sells at the price when it is approved. Beyond the cap nothing
    is sold or paid (422 `ORO_MAXIMO_EXCEDIDO`), and it has to be submitted again
    at the current quote. The cap shows before submitting and before approving.
  - A request ends `EJECUTADA`, `RECHAZADA` (with a reason), `CANCELADA` (only
    by whoever submitted it), `VENCIDA` (after 24 hours) or `FALLIDA`: approved,
    but a rule refused the payment. A passing problem (no gold price, no SPEI)
    leaves it `PENDIENTE`.
  - The database enforces it: a trigger on each SPEI order, peso transfer and
    gold transfer refuses a company's payment without its pending request, a
    different approver and the same data (`ifpe.fn_salida_autorizada`).
- **Documents** (`0039`, `/dashboard/treasury`, "Documents & representative").
  `kyc.documentos_empresa` keeps each document's type, name, format (PDF, JPEG
  or PNG), size (up to 20 MB) and SHA-256, append-only. The browser computes
  the SHA-256; **the file is not uploaded**: this system has no file storage
  yet, so it reaches the KYC desk by the agreed channel, and the console
  compares it with the registered digest. The storage key
  (`clave_almacenamiento`) is reserved, set by the database, never by the client.
- **A new legal representative** (`0039`). A verified company, or its treasury
  admin, names an individual and the registered power of attorney; that person
  accepts from their own account; an operator reviews it and **another** one
  approves it. In that transaction the previous representative's role is
  revoked and the new one's becomes active. The previous representative and
  their power stay in `kyc.cambios_representante`, with every step. Until then
  the current one keeps acting. A request lasts 30 days.
- **The session behind each payment** (`0038`). SPEI orders, transfers in pesos
  and in gold, and payments with gold record the session that asked for them
  (`sesion_id`; for a company, the approver's). Every function that writes one
  refuses to run without it (`db::exigir_sesion_de_salida`, 401), and the
  database requires it to belong to that person and to have an open step-up
  window. Payments made before `0038` have none.

Tests: the 0036, 0037 and 0038 suites (0039 is tested in
`backend/tests/empresa.rs`, `fideicomisos.rs` and `migraciones.rs`),
`backend/tests/empresa.rs` (registration,
the record, the representative, a rejection and its correction, a verified
company that receives a SPEI and buys gold, roles with step-up, the
beneficial owners, each role acting for the company with its own
permissions and limits, every read route read-only for the auditor, no
compliance wording in client responses), `lib/company.test.ts`,
`lib/acting-for.test.ts` (the route table read from the Rust file),
`lib/beneficial-owners.test.ts`, the smoke (a company signs up, files its
record and declares its beneficial owner, the main client accepts as
representative, the desk verifies it, Treasury invites and revokes an
external auditor, and the representative acts for the company, accepts an
agreement and downloads its signed PDF, every call of that tab carrying the
header) and the AML run (the desk verifies a company from the Corporate KYC
tab).

## Price oracle: gold and the dollar (migration `0037`)

Outside `MODO_DEMO`, gold and the dollar quote only on a fresh market price.
`OraculoPreciosHttp` (`backend/src/oraculo.rs`, over `https.rs`: hyper and
rustls) polls the institution's price relay with this contract of the
platform's own (not any provider's format):

```text
GET <ORACULO_PRECIOS_URL>          Authorization: Bearer <ORACULO_PRECIOS_API_KEY>
200 {"source": "relevo-1", "observed_at": "2026-12-16T17:00:00Z",
     "quotes": {"XAU/USD": "2650.1250", "USD/MXN": "18.4512", "XAU/MXN": "48897.79"}}
```

- **Configuration.** `ORACULO_PRECIOS_URL` (https), `ORACULO_PRECIOS_API_KEY_FILE`
  and `ORACULO_MAX_ANTIGUEDAD_SEG` (10 to 3600 s, 120 by default): all or
  nothing, never with `MODO_DEMO`, checked at startup. Without them, outside
  `MODO_DEMO`, gold and dollar quotes answer 503 (`ORO_NO_DISPONIBLE`,
  `FX_NO_DISPONIBLE`).
- **Twice checked.** Every `max ÷ 4` seconds (5 to 60) each task fetches an
  observation and checks it: positive, XAU/MXN within 0.5 % of
  XAU/USD × USD/MXN, at most 5 s in the future, not older than the maximum
  age. It writes it as `sc_oraculo`, whose only right is to insert into
  `ifpe.observaciones_oraculo`. The database checks it again (also newer than
  the last, and no jump of more than 10 % against a price still in force),
  derives the price per gram (XAU/MXN ÷ 31.1034768, to 4 decimals) and the
  mid rate, and writes both with source `ORACULO`. Two tasks publish the same
  observation once.
- **Fail closed.** A quote needs a price younger than the lower of
  `ORACULO_MAX_ANTIGUEDAD_SEG` and the database's maximum age; `operable`
  still halts either at once. While no fresh price arrives the worker logs
  `ALERTA: sin precio fresco del oráculo` at ERROR every 10 minutes. The key
  and the relay's body are never logged.

Tests: the 0037 suite (the checks, the derived price, the jump guard,
`sc_oraculo`'s privileges), `backend/tests/oraculo.rs` (publication and
repeats, freshness and the 503s, a relay that fails or lies and writes
nothing, the jump guard), `backend/tests/https.rs` (the adapter against a
local TLS server: a GET with the Bearer key, no body, and a relay answering
503) and the configuration's unit tests.

## Agreements: full versioned texts and signed copies (migration `0037`)

- **The texts.** `kyc.contratos_legales`: the full text of each version of
  `IFPE_CUENTA`, `FIDEICOMISO_ORO`, `BROKER_MERCADO`, `SOFOM_MUTUO` and
  `AVISO_PRIVACIDAD`, with the SHA-256 the database computes over its UTF-8
  (`hash_contenido`) and the time it takes effect; immutable, published by
  the schema owner (`DEPLOYMENT.md` §10.14). `GET /api/v1/legal/contratos`
  (public) lists the versions in force. With `MODO_DEMO` the bootstrap seeds
  demonstration texts that say they are not binding, which the database
  accepts only while the simulated provider is allowed.
- **Accepting.** `POST /api/v1/legal/contratos/{codigo}/aceptar` with the
  version and its SHA-256, behind step-up: 201 the first time, 200 again, 409
  `CONTRATO_DESACTUALIZADO` if the version in force changed.
  `kyc.aceptaciones_contratos` keeps the client, who accepted (for a company,
  its treasury admin acting for it), the digest, the IP, the browser and the
  step-up session, immutable.
- **The signed copy.** `GET /api/v1/wealth/contratos` lists what the client
  accepted, `.../{id}` one with its full text, and `.../{id}/pdf` a
  deterministic PDF (`pdf-writer`) with the text's SHA-256, sealed in
  `X-Document-Digest` with the SHA-256 of that record.
- **The pages.** `/dashboard/agreements` shows each text in full, checks it
  against its digest in the browser (Web Crypto), accepts it and downloads
  the PDF; the registration page and the onboarding review show the same
  texts.
- **Before operating** (`0039`). With `CONTRATOS_EXIGIR_ACEPTACION=true`
  (**off by default**), moving pesos, gold or dollars and trading answer 403
  `CONTRATO_PENDIENTE` until the client accepts the version in force of
  `IFPE_CUENTA` and of the operation's own agreement (`FIDEICOMISO_ORO`,
  `BROKER_MERCADO`, `SOFOM_MUTUO`). A company's is accepted by its treasury
  admin, and is checked again when a payment is approved. Reading and receiving
  money never depend on it, nor does the privacy notice gate anything. An
  agreement with no published text is not asked for, and the backend logs an
  `ALERTA:` line at startup. The dashboard shows what is pending and takes the
  client to `/dashboard/agreements`.

Tests: the 0037 suite, `backend/tests/contratos.rs` (publication, the
acceptance and its refusals, the demonstration rule outside `MODO_DEMO`,
the PDF and its seal), `lib/legal.test.ts` and the smoke.

## Layout

```
migrations/   SQL schema (sqlx-cli); 0001 approved and immutable
backend/      Rust: axum + sqlx + tokio
  src/db.rs              role-scoped transactions (the only place that calls begin())
  src/ledger/            IFPE engine + SHA-256 hash-chain verifier
  src/crypto/merkle.rs   Merkle sum trees (Proof of Reserve: cash, asset positions, dollars and gold)
  src/reserva.rs         reserve cuts, the bars in custody and per-client inclusion proofs
  src/oro/               allocated gold: arithmetic, conversions, transfers, paying by SPEI, the custody fee
  src/sofom/             IFPE -> mutuum bridge, maturity liquidation with ISR withholding (isr.rs), loans
  src/patrimonio/        wealth: linked accounts, SPEI transfers and clarifications, activity, documents,
                         the Tax Center and their PDFs (pdf.rs)
  src/pdf.rs             server PDFs: a minimal layout on pdf-writer (pure Rust, deterministic)
  src/kyc/               onboarding: CURP/RFC/INE/MRZ validation, biometric provider, verdicts,
                         the company record and treasury roles (empresa.rs)
  src/spei/              CLABE, signed SPEI webhooks, outbound dispatcher, gateway
  src/boveda/            Sovereign Vault: snapshot, LISTEN/NOTIFY fan-out, WebSocket
  src/routes/            HTTP API (/api/v1)
frontend/     Next.js app: the client dashboard (tabs Vault, Discover, Account, Invest, Reserve) with identity verification
              and, for a company, Business Treasury; the compliance console (/admin/aml) and the operations console
              (/admin/operaciones); "Sovereign Gold" theme tokens in src/app/globals.css
tests/db/     SQL invariant tests for the schema
terraform/    AWS reference architecture (VPC, RDS, ECS Fargate, ALB + WAF)
nginx/        TLS edge for the single-host deployment
deploy/       compose settings template; PostgreSQL schema-owner init script
scripts/      host hardening, secrets generation and rotation, DB client, dev certificates
docker-compose.yml       single hardened host (see DEPLOYMENT.md)
docker-compose.dev.yml   local PostgreSQL for development
```

Production provisioning, releases, migrations, DNS/TLS, secrets rotation and the
launch checklist: [DEPLOYMENT.md](DEPLOYMENT.md).

## Running locally

```bash
cp .env.example .env                          # set JWT_SECRET and MFA_CLAVE_CIFRADO; MODO_DEMO=true for the demo
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL 16 on 127.0.0.1:5432 (or a local one)
cd backend && cargo run                       # applies migrations and starts on :8080
```

Tests (need a user with `CREATEDB` and `CREATEROLE`). On a brand-new PostgreSQL cluster, run
the migrations once first (`cargo run`, above, does it): the tests migrate their databases
in parallel and would otherwise race to create the cluster-wide `sc_*` roles. CI does the same.

```bash
cd backend && DATABASE_URL=postgres://synthetic:synthetic@localhost:5432/synthetic_capital cargo test
# one test binary at a time, e.g. the AML/PLD suite on its own:
cd backend && DATABASE_URL=... cargo test --test aml
# SQL invariants: run on an empty, freshly migrated database (everything is rolled back).
psql "$EMPTY_DATABASE_URL" -f tests/db/0001_invariantes.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0006_kyc.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0007_kyc.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0008_spei.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0009_aml.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0010_auth_mfa.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0011_rls_por_cliente.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0012_boveda_tiempo_real.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0013_mercado_valores.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0015_ordenes_avanzadas.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0016_cuentas_vinculadas.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0017_kyc_declaraciones.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0018_reserva_posiciones.sql
# ... one suite per migration that has one, through 0038 (33 in all, each on its own empty
# database; the CI matrix `sql-suites` in .github/workflows/ci.yml lists them):
psql "$EMPTY_DATABASE_URL" -f tests/db/0036_fideicomiso_oro_y_b2b.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0037_b2b_rbac_oraculo_y_contratos.sql
psql "$EMPTY_DATABASE_URL" -f tests/db/0038_four_eyes_and_order_session.sql
cd frontend && npm test && npm run build
FRONTEND_URL=http://localhost:3000 node e2e/smoke.mjs   # needs backend (MODO_DEMO=true) + next start
# (the smoke also trades, pays with and verifies the demo trust's gold, onboards a persona moral with its
# beneficial owner, acts for it as its treasury admin, accepts an agreement with its signed PDF, and has a second
# treasury admin, told in the app, approve and reject the payments the first one submits)
# AML/PLD and operations consoles against the real stack (structuring -> freeze -> four-eyes unfreeze, roles,
# an operator's KYC/PEP decisions, company records and SPEI clarifications, no tipping off):
cd frontend && e2e/aml-stack.sh start && node e2e/aml.mjs; e2e/aml-stack.sh stop
```

The browser tests need Playwright and Chromium (`NODE_PATH` pointing at a
global `playwright` install, `PLAYWRIGHT_BROWSERS_PATH` at its browsers).
`e2e/aml-stack.sh start` creates a fresh database (`DB`, default `sc_e2e_aml`,
through the `PGHOST`/`PGUSER`/`PGPASSWORD` variables), starts the backend with
`MODO_DEMO` and two compliance officers, an operator and an auditor, and serves
the frontend with `next start`; `stop` kills both by PID and drops the database.

### Dependency audits

Both image builds fail when a locked dependency has a known vulnerability. The
checks run in an `audit` stage of each Dockerfile, alongside the compilation.
CI passes `--build-arg AUDIT_EPOCH=<run id>`, so a cached layer never hides an
advisory published after the lockfile last changed. Locally:

```bash
# Rust: Cargo.lock against the RustSec database (cargo install cargo-audit --locked).
# Policy in backend/.cargo/audit.toml: vulnerabilities, unsound and yanked crates fail.
cd backend && cargo audit
# Node: runtime dependencies fail from "moderate", with no exceptions; the whole
# tree (build tools included) from "high", less frontend/audit-exceptions.json.
cd frontend && npm audit --omit=dev --audit-level=moderate && node scripts/audit.mjs
```

- **Fix first.** Update the dependency (`cargo update -p <crate>`, `npm update
  <package>` or an `overrides` entry). Never relax the gate itself.
- **Rust exceptions** go in `ignore` in `backend/.cargo/audit.toml`, each with
  its ticket: why it does not apply, who approved it, when it expires. Today
  there are none: the two that waited for sqlx 0.9 went away with it.
- **npm exceptions** go in `frontend/audit-exceptions.json`, for dev and build
  tooling only, each with its statement, approval and expiry date. Runtime
  dependencies take none: their gate runs first and has no exception file.
  `scripts/audit.mjs` honours an exception only while npm reports the advisory
  with the approved range, the package has no release newer than the approved
  one (any may be the fix), the date has not passed, and every vulnerable copy
  in `package-lock.json` is a dev dependency. Today there are none: the last,
  GHSA-fc5q-39xc-vjpf (`picomatch`, dev tooling only), was removed on
  2026-11-23 once npm stopped reporting the advisory, as its approval provided.
  Otherwise a finding with no fixed version is pinned through `overrides` or
  removed.

### Production database users

The backend uses two database identities:

| Identity | Variable | Used by |
|---|---|---|
| Schema owner (needs `CREATEROLE` the first time; on RDS, the master user) | `DATABASE_URL_PROPIETARIO` | only the one-shot `synthetic-capital migrar` |
| App login `sc_app`: `NOINHERIT`, member of `sc_ifpe`, `sc_sofom`, `sc_puente`, `sc_auditor`, `sc_kyc`, `sc_kyc_verificador`, `sc_spei`, `sc_aml`, `sc_auth`, `sc_cliente`, `sc_mercado`, `sc_divisas`, `sc_oro`, `sc_oraculo` and `sc_custodia` | `DATABASE_URL` | the long-running service |

The owner can disable triggers; the app login has no privileges of its own and
acts only through `SET LOCAL ROLE` to one `sc_*` role per transaction. By
default (no owner URL, `MIGRAR_AL_INICIO=true`, `ARRANQUE_AL_INICIO=true`) the
server migrates and bootstraps at startup with `DATABASE_URL`, and logs a
warning when that user is the owner: fine for development, not for production.
In production:

```bash
# 1. One-shot job, as the owner: migrations, bootstrap and the app login. Exit 0 or 1.
DATABASE_URL_PROPIETARIO_FILE=/run/secrets/database_url_owner \
DB_APP_PASSWORD_FILE=/run/secrets/db_app_password \
synthetic-capital migrar

# 2. The service, as sc_app only: the owner URL is not in its environment.
DATABASE_URL_FILE=/run/secrets/database_url JWT_SECRET_FILE=/run/secrets/jwt_secret \
MIGRAR_AL_INICIO=false ARRANQUE_AL_INICIO=false \
synthetic-capital
```

`migrar` always migrates and bootstraps (the `*_AL_INICIO` flags only concern
the server) and needs neither `JWT_SECRET` nor the webhook secrets. Give it the
same `MODO_DEMO`, `KYC_*`, `RESERVA_*`, `CAJA_*` and `BOOTSTRAP_*` values as the
service: the bootstrap writes them to the database. With `DB_APP_PASSWORD` set,
it then does the following in one transaction:

- creates or alters the login `DB_APP_USUARIO` (default `sc_app`) as
  `LOGIN NOINHERIT`, setting the password as a SCRAM-SHA-256 verifier
  (PBKDF2-HMAC-SHA-256, 4096 iterations, random 16-byte salt) computed by the
  backend, so the plaintext never reaches the server or its logs;
- grants the fourteen `sc_*` roles above (`WITH INHERIT FALSE, SET TRUE` on
  PostgreSQL 16+, where inheritance is set per grant), never `sc_auditor_pld`;
- checks the result, and rolls everything back if the login is the owner, a
  member of the owner, a superuser, has `CREATEROLE`, `CREATEDB`,
  `REPLICATION` or `BYPASSRLS`, or inherits the privileges of any `sc_*` role.

Re-running it is safe and rotates the password: run `migrar` with the new
password, then restart the service with the new `DATABASE_URL` (sessions that
are already open keep working until then). `DATABASE_URL` carries the same
password, URL-encoded; a hex password (`openssl rand -hex 32`) needs no
encoding. The password must be at least 32 printable ASCII characters without
spaces: PostgreSQL normalizes passwords with SASLprep and the driver does not,
and for such passwords both agree. Without `DB_APP_PASSWORD`, `migrar` leaves
the login alone. The manual equivalent is:

```sql
CREATE ROLE sc_app LOGIN NOINHERIT PASSWORD '...';  -- ideally a SCRAM verifier, not plaintext
-- PostgreSQL 16+; on older versions drop the WITH clause (NOINHERIT applies).
GRANT sc_ifpe, sc_sofom, sc_puente, sc_auditor, sc_kyc, sc_kyc_verificador, sc_spei TO sc_app
  WITH INHERIT FALSE, SET TRUE;
-- Compliance console (/api/v1/aml) and the AML batch worker. Money paths do
-- not need it: they reach the engine through SECURITY DEFINER wrappers.
GRANT sc_aml TO sc_app WITH INHERIT FALSE, SET TRUE;
-- Two-step verification and password reset (0010); a client's own reads under RLS (0011).
GRANT sc_auth, sc_cliente TO sc_app WITH INHERIT FALSE, SET TRUE;
-- Market orders: quotes, orders and their cash through the vault (0013).
GRANT sc_mercado TO sc_app WITH INHERIT FALSE, SET TRUE;
-- Pesos and dollars: USD/MXN quotes and conversions (0030).
GRANT sc_divisas TO sc_app WITH INHERIT FALSE, SET TRUE;
-- Allocated gold: quotes, conversions, transfers and the custody fee (0036).
GRANT sc_oro TO sc_app WITH INHERIT FALSE, SET TRUE;
-- The price oracle: it only inserts observations of gold and the dollar (0037).
GRANT sc_oraculo TO sc_app WITH INHERIT FALSE, SET TRUE;
-- The gold registry: it only runs the functions two operators need to change it (0039).
GRANT sc_custodia TO sc_app WITH INHERIT FALSE, SET TRUE;
-- Optional: an external job that re-verifies the whole AML audit log
-- (SELECT * FROM aml.verificar_bitacora(1)) and can do nothing else.
CREATE ROLE audit_job LOGIN PASSWORD '...';
GRANT sc_auditor_pld TO audit_job;
```

`sc_auditor` (Proof of Reserve, also used by client routes such as
`/tablero`) has no access to the `aml` schema; console auditors read it
through `sc_aml`, where every function checks their read-only role.

**Deploying migration 0009 (AML/PLD):** drain every instance running a
pre-0009 binary before applying it. 0009 revokes INSERT on `kyc.alertas_pld`,
so an old binary would fail every money transaction that raises an alert.

**Containers and secrets files.** The image (`backend/Dockerfile`, distroless,
uid 65532) runs the server by default and `migrar` as a one-shot command. Its
`HEALTHCHECK` runs `synthetic-capital salud vivo`, a probe of `GET /vivo` on
the loopback at the `BIND_ADDR` port that never touches the database, so a
PostgreSQL outage does not restart the container. Load balancers use
`GET /salud`, which checks the database (`salud listo` probes it). Every
configuration variable `NAME` (all but `RUST_LOG`) also accepts `NAME_FILE`:
the value is read from that file (trailing newline trimmed; setting both is an
error), so Docker and Kubernetes secrets stay out of the environment. The
process writes nothing to disk and runs with a read-only root filesystem.

### HTTP limits

The backend serves HTTP/1.1 itself with these limits; put a TLS reverse proxy
in front for production.

| Variable | Default | Effect |
|---|---|---|
| `HTTP_CABECERAS_SEG` | 10 | Close connections that do not send a full request head in time, including idle keep-alive and silent sockets |
| `HTTP_CUERPO_SEG` | 15 | Request body deadline (408 `TIEMPO_AGOTADO`) |
| `HTTP_PETICION_SEG` | 30 | Whole-request deadline (503 `TIEMPO_AGOTADO`; the transaction rolls back) |
| `HTTP_MAX_CONEXIONES` | 512 | Concurrent connections; beyond this the server stops accepting instead of running out of file descriptors. Also the cap on open vault WebSockets per task, counted separately |
| `HTTP_APAGADO_SEG` | 20 | Graceful shutdown deadline |

Request bodies are limited to 64 KB. Per-IP rate limits (`HTTP_LIMITE_*`) are
described under "Request hardening, rate limits and row-level security".

## API (summary)

Amounts travel as decimal **strings** (`"1500.00"`), never floats; a JSON
number is rejected with 400. Every operation that moves money requires a
`clave_idempotencia` (8–64 characters, one UUID per operation). A new
operation returns 201; a repeat with the same key returns 200 with the
original movement. Reusing a key with different data returns 409.

Every error, including unknown routes (404), wrong methods (405), non-JSON
bodies (415), oversized bodies (413) and slow bodies (408), uses one
envelope: `{"error": {"codigo": "...", "mensaje": "..."}}`. Business rules
return 422. A database invariant violation (for example `SC_RESERVA_100`)
returns 500 `INTEGRIDAD` and is logged at ERROR: it means a bug or tampering,
never a normal rejection.

Login allows 5 attempts per 15-minute window. Each attempt is counted before
the password is hashed, so a parallel burst cannot test more than 5 passwords.

| Method | Route | Access |
|---|---|---|
| POST | `/api/v1/auth/registro`, `/api/v1/auth/login` | public (sign-up starts with KYC `PENDIENTE`; staff sign-in needs the second step) |
| POST | `/api/v1/auth/verify-mfa`, `/api/v1/auth/mfa/setup`, `/api/v1/auth/mfa/enable` | two-step verification (see above); `verify-mfa` takes `codigo`, `codigo_recuperacion` or `passkey` (`{ ceremony_id, credential }`); `setup`, from a session, needs a step-up window and, as the first factor, `{ "email_token", "email_code" }` |
| POST | `/api/v1/auth/mfa/email-code` | enrollment token, or a session with a step-up window: emails the code of the first factor (`{ required, email_token, sent_to, expires_at }`; `required: false` with a passkey or two-step verification already) |
| POST | `/api/v1/auth/mfa/passkey` | sign-in challenge (`token_mfa`): a passkey ceremony for the second step; answer it in `verify-mfa` with `passkey` |
| GET | `/api/v1/auth/factor-recovery` | client: the open removal of their lost factors, or null |
| POST | `/api/v1/auth/factor-recovery/{id}/cancel` | client: stop it (204; no step-up, nothing in the account changes) |
| POST | `/api/v1/auth/passkeys/login/start`, `/api/v1/auth/passkeys/login/finish` | public: sign in with a passkey (`{ ceremony_id, options }`, then `{ ceremony_id, credential }` → a session, `estado` `OK`; 401 `PASSKEY_RECHAZADA`) |
| POST | `/api/v1/auth/password/forgot`, `/api/v1/auth/password/reset` | public: password reset by single-use link |
| POST | `/api/v1/auth/logout` | any session: ends this session on the server (204) |
| GET | `/api/v1/auth/sessions` | any session: its person's active sessions (device, sign-in IP, times, `actual`) and the inactivity timeout |
| POST | `/api/v1/auth/sessions/{id}/revoke`, `/api/v1/auth/sessions/revoke-others` | any session: sign out one session of its person (404 if not theirs or already ended), or every other |
| GET | `/api/v1/auth/password/status` | any session: whether an operator must still replace the password their account was provisioned with; until then their writes outside `/auth/*` answer 403 `CAMBIO_CONTRASENA_REQUERIDO` |
| POST | `/api/v1/auth/password/change` | any session: current password (+ TOTP code if on; with only a passkey, a step-up window); counts toward the sign-in lockout; signs out the other sessions |
| GET | `/api/v1/auth/step-up` | any session: how it confirms a sensitive action (`metodo`, and every accepted one in `metodos`: `PASSKEY`, `TOTP`, `CODIGO_RECUPERACION`, `CONTRASENA`) and its open window, if any |
| POST | `/api/v1/auth/step-up` | any session: one of `{ "codigo" }`, `{ "codigo_recuperacion" }`, `{ "password" }` or `{ "passkey": { ceremony_id, credential } }`, the strongest the person has; opens a 5-minute window on this session; a code or password counts toward the sign-in lockout (422 with `intentos_restantes`, 423 `SESION_BLOQUEADA` when it locks) |
| POST | `/api/v1/auth/step-up/passkey` | client: a step-up ceremony with the client's passkeys (422 `SIN_PASSKEYS` without one) |
| GET | `/api/v1/auth/passkeys` | client or staff (with `approved_models`): active passkeys (`name`, `created_at`, `last_used_at`, `uses`, `transports`, `synced`, `registered_from`) and `max` (10) |
| POST | `/api/v1/auth/passkeys/register/start`, `/api/v1/auth/passkeys/register/finish` | client with a step-up window (`start` also takes the emailed code if it is the first factor): add a passkey (`{ ceremony_id, name, credential }`, 201; 409 `PASSKEY_YA_REGISTRADA`, 422 `LIMITE_PASSKEYS`) |
| POST | `/api/v1/auth/passkeys/{id}/revoke` | client with a step-up window: remove a passkey (204; 404 if not theirs or already removed) |
| GET | `/api/v1/auth/recovery-codes` | client: `total` (8), `remaining` and `generated_at` of the current set |
| POST | `/api/v1/auth/recovery-codes/generate` | client with a step-up window: 8 new codes, shown once (201, `no-store`); the previous set stops working |
| GET | `/api/v1/auth/security/events` | any session: its person's security log, newest first (`limite`, 1–100, default 50) |
| GET, POST | `/api/v1/auth/security/preferences` | any session: inactivity timeout (5, 15, 30, 60) and two-step verification status |
| GET | `/api/v1/kyc/expediente` | client: onboarding state, attempts, last biometric result, own declarations and the agreements' version in force |
| POST | `/api/v1/kyc/perfil` | client: step 1, personal data, CURP, RFC and address |
| POST | `/api/v1/kyc/declaraciones` | client verified before `0017`: the declarations missing from its file, once (`ocupacion`, `origen_recursos`, `declara_pep`) |
| POST | `/api/v1/kyc/verificar` | client: the wizard's submission, INE images and data + liveness frames + consent + declarations + accepted agreements (up to 12 MB) |
| GET, POST | `/api/v1/kyc/investor-profile` | only with `MODULOS_PROTOTIPO` (else 404); client: the investor profile (current version, history, the chain check, guidance by asset class); POST answers the five questions (201 a new version, 200 the same answers; verified clients) |
| GET, POST | `/api/v1/kyc/beneficiarios` | client: the legal beneficiaries on record, their versions and the chain check; POST saves the whole designation on top of `version_base` (201; 409 if another session saved first; 403 `STEP_UP_REQUERIDO` without a step-up window) |
| POST | `/api/v1/kyc/webhook` | biometric provider (HMAC signature `X-Kyc-Firma`) |
| GET, POST | `/api/v1/kyc/empresa` | company (persona moral): its record (RFC, razón social, acta constitutiva, folio mercantil, legal representative); POST captures it (201) or corrects it (200), and a correction goes back to the KYC desk |
| GET, POST | `/api/v1/empresa/usuarios` | a company: its record's state and its treasury roles; POST invites a registered individual as `ADMIN_TESORERIA`, `OPERADOR_PAGOS` or `AUDITOR_EXTERNO` (step-up window; verified companies). An individual: its invitations and roles |
| POST | `/api/v1/empresa/usuarios/{id}/aceptar`, `/rechazar` | the invited individual, from their own session (accepting needs a verified KYC) |
| POST | `/api/v1/empresa/usuarios/{id}/revocar` | the company, with a step-up window: revokes a role (never the legal representative's) |
| GET, POST | `/api/v1/kyc/empresa/beneficiarios-controladores` | a company, or its treasury admin acting for it: its beneficial owners (current and removed) and the ownership declared; POST registers one (201; step-up window; 422 `BENEFICIARIOS_CONTROLADORES_PORCENTAJE` above 100 %) |
| POST | `/api/v1/kyc/empresa/beneficiarios-controladores/{id}/baja` | the same, with a step-up window: removes one with its reason (a verified company keeps at least one) |
| GET, POST | `/api/v1/kyc/empresa/documentos` | a company, or whoever acts for it: its documents' type, name, format, size and SHA-256, never the files; POST registers one (treasury admin or the company, step-up window; 409 `DOCUMENTO_REGISTRADO`) |
| GET, POST | `/api/v1/kyc/empresa/representante` | the same: the changes of its legal representative; POST requests one on a verified company (step-up window; 409 `CAMBIO_REPRESENTANTE_ACTIVO`, 422 `REPRESENTANTE_INVALIDO`) |
| POST | `/api/v1/kyc/empresa/representante/{id}/cancelar` | the same, with a step-up window, while it waits |
| GET | `/api/v1/empresa/representaciones` | an individual: the changes that name them a company's representative |
| POST | `/api/v1/empresa/representaciones/{id}/aceptar`, `/declinar` | that individual, from their own session (accepting needs a verified KYC and a step-up window) |
| GET | `/api/v1/legal/contratos/pendientes` | client, or whoever acts for a company: the agreements in force still to be accepted, and whether operating depends on them |
| GET | `/api/v1/empresa/actuacion` | a person acting for a company (`X-Empresa-Id`): the company, their role, what it allows, a payments operator's limits and what is left today |
| GET | `/api/v1/empresa/operaciones` | a company: what each person did for it from their own sign-in (who, the role, the action, the amount) |
| GET | `/api/v1/empresa/aprobaciones`, `/api/v1/empresa/aprobaciones/{id}` | a company, or whoever acts for it: its payments waiting for a second person, then the decided ones |
| POST | `/api/v1/empresa/aprobaciones/{id}/aprobar` | another treasury admin acting for the company, with a step-up window: approves what is on screen (`{ "huella": … }`) and pays it |
| POST | `/api/v1/empresa/aprobaciones/{id}/rechazar` | another treasury admin acting for the company: rejects it (`{ "motivo": … }`) |
| POST | `/api/v1/empresa/aprobaciones/{id}/cancelar` | whoever submitted it, while it waits |
| GET | `/api/v1/legal/contratos` | public: the agreements' versions in force, with their full text and SHA-256 |
| POST | `/api/v1/legal/contratos/{codigo}/aceptar` | client, or a company's treasury admin acting for it, with a step-up window: accepts the version in force with its SHA-256 (201; 200 again; 409 `CONTRATO_DESACTUALIZADO`) |
| GET | `/api/v1/wealth/contratos`, `/api/v1/wealth/contratos/{id}`, `/api/v1/wealth/contratos/{id}/pdf` | client: the agreements it accepted, one with its full text, and its signed PDF (`X-Document-Digest`) |
| GET | `/api/v1/operaciones/kyc/pendientes` | operator: files awaiting human review |
| GET | `/api/v1/operaciones/kyc/declaraciones-faltantes?limite=` | operator: clients verified without AML declarations (before `0017`), with the total |
| GET | `/api/v1/operaciones/kyc/{cliente_id}` | operator: the file for the decision (declared identity, declarations, provider results, thresholds, history); no compliance determination |
| GET | `/api/v1/operaciones/kyc/empresas/pendientes`, `/api/v1/operaciones/kyc/empresas/{cliente_id}` | operator: company records awaiting the KYC desk, and one case (the record, the representative and their KYC, the roles, the beneficial owners, warnings) |
| POST | `/api/v1/operaciones/kyc/empresas/{cliente_id}` | operator: `VERIFICADA` or `RECHAZADA` with a reason the company reads (422 `KYC_MOTIVO` if it is not neutral), on the submission reviewed (409 `KYC_DICTAMEN_DESACTUALIZADO`); verifying needs the representative's acceptance and KYC |
| GET | `/api/v1/operaciones/oro/fideicomisos`, `/api/v1/operaciones/oro/fideicomisos/{id}` | operator or auditor: the gold trusts, the live inventory and its hash, the custody fee; one trust with its bars (vault location too) and attestations |
| POST | `/api/v1/operaciones/oro/fideicomisos/{id}/lingotes/revision`, `.../retiros/revision`, `.../constancias/revision` | operator: checks bars in, bars out or an attestation without registering anything; answers the projected totals and hashes and the statement for the database owner (409 `LINGOTE_DUPLICADO`, `LINGOTE_FUERA_DE_CUSTODIA`, `CONSTANCIA_DUPLICADA`; 422 `INVENTARIO_NO_CUADRA`, `LINGOTES_RESPALDO_100`, `FIDEICOMISO_DE_DEMOSTRACION`, `FIDEICOMISO_INACTIVO`) |
| POST | `/api/v1/operaciones/oro/fideicomisos/{id}/solicitudes` | operator: requests a checked change (`{ cambio: { tipo, datos }, hash_inventario, clave_idempotencia }`; 201, 200 when the key repeats). Nothing is registered |
| GET | `/api/v1/operaciones/oro/solicitudes` | operator or auditor: the changes requested, waiting and decided, with who took each step |
| POST | `/api/v1/operaciones/oro/solicitudes/{id}/aprobar`, `/rechazar` | **another** operator: registers what is on screen (`{ "huella": … }`, step-up window; 403 `CUATRO_OJOS`, 409 `CUSTODIA_ORO_DESACTUALIZADA`, 422 `RETIRO_SIN_RESPALDO`) or rejects it (`{ "motivo": … }`) |
| POST | `/api/v1/operaciones/oro/solicitudes/{id}/cancelar` | whoever requested it, while it waits |
| GET | `/api/v1/operaciones/kyc/representantes` | operator: the changes of legal representative that the person named accepted |
| POST | `/api/v1/operaciones/kyc/representantes/{id}/revisar`, `/aprobar`, `/rechazar` | operator: one reviews and **another** approves (`{ "huella": … }`, step-up window; 403 `CUATRO_OJOS`), or rejects with a reason the company reads (422 `KYC_MOTIVO`) |
| POST | `/api/v1/operaciones/kyc/{cliente_id}` | operator: verify (the submission reviewed: 409 `KYC_DICTAMEN_DESACTUALIZADO` if another came) / reject (with a reason the client reads: 422 `KYC_MOTIVO` if it is not neutral) / reopen, risk level (not lowered while the client is under AML review); answers the client projection, without risk fields; an empty dictamen is 400 |
| GET | `/api/v1/tablero` | client: vault + investment + live reserve |
| GET | `/api/v1/vault` | client: Sovereign Vault snapshot (balance, reserve proof, holdings) |
| GET | `/api/v1/vault/ws` | client: Sovereign Vault real-time channel (WebSocket, subprotocol `sc.vault.v1`) |
| GET | `/api/v1/market/assets` | any session: the catalog that can be quoted and traded now (`MarketCatalog`) |
| GET | `/api/v1/market/quote/{ticker}` | any session: the asset and its price history (`MarketQuote`) |
| POST | `/api/v1/market/order` | client: order by amount (`OrderRequest`): market (`OrderReceipt`, filled at the current price), limit or stop (`PendingOrder`, its cash or units held until it fills), or savings plan (`SavingsPlan`, its first purchase at once) |
| GET | `/api/v1/market/orders/pending` | client: its limit and stop orders still waiting (`PendingOrders`) |
| POST | `/api/v1/market/orders/{id}/cancel` | client: cancels a pending order and releases what it held |
| GET | `/api/v1/market/savings-plans` | client: its active and paused savings plans, with their next dates and totals (`SavingsPlans`) |
| POST | `/api/v1/market/savings-plans/{id}/pause`, `/resume`, `/cancel` | client: pauses, resumes (at the next date still to come) or cancels (final) a savings plan |
| GET | `/api/v1/market/orders/history` | client: its filled, cancelled and rejected orders, newest first, by cursor pages (`limit` 1–100, `cursor`) (`OrderHistory`) |
| GET | `/api/v1/market/watchlist` | client: the assets it follows, newest first, with their listing (`Watchlist`) |
| POST | `/api/v1/market/watchlist/{ticker}/toggle` | client: follows or unfollows an asset; `{"watched": bool}` sets the state, no body flips it (`WatchState`) |
| GET | `/api/v1/market/corporate-events?scope=ALL\|MY_PORTFOLIO` | client: the market's dates for six months and the maturities of its own fixed terms, in order; `MY_PORTFOLIO` keeps what it holds or follows (`CorporateCalendar`) |
| GET, POST | `/api/v1/market/alerts` | client: its active price alerts and those reached in 30 days; POST sets a target above (rise) or below (fall) the price (201; 200 for the same key) (`PriceAlert`) |
| POST | `/api/v1/market/alerts/{id}/cancel` | client: cancels an active price alert (409 `AVISO_DISPARADO` once reached) |
| GET | `/api/v1/wealth/linked-accounts` | client: its linked bank accounts, all in its own name, its CLABE verifications and its limits (`MODO_DEMO` links a demo one) |
| POST | `/api/v1/wealth/linked-accounts/link` | client with a step-up window: links a CLABE in its own name with a 1-cent SPEI check and the CEP's holder (201; 200 for one already in verification; 503 `VINCULACION_NO_DISPONIBLE` when linking is off) |
| POST | `/api/v1/wealth/linked-accounts/{id}/retire` | client with a step-up window: unlinks an account for good |
| POST | `/api/v1/wealth/withdraw` | client with a step-up window: withdraws available cash to a linked account by SPEI (`WithdrawalReceipt`, processing until settled) |
| GET | `/api/v1/wealth/documentos?before=`, `/api/v1/wealth/documentos/{id}` | client: its statements and trade confirmations, derived from the ledgers, each with its reserve seal |
| GET | `/api/v1/wealth/documentos/{id}/pdf` | client: that document as the server's PDF (`application/pdf`, attachment; the SHA-256 of its JSON in `X-Document-Digest` and on the page, with the reserve seal's Merkle root) |
| GET | `/api/v1/wealth/impuestos?year=` | client: fiscal profile, W-8BEN state and the fiscal year's summary (realized results, fixed-term interest, ISR withheld and estimated) |
| POST | `/api/v1/wealth/impuestos/w8ben` | client: certifies or renews the W-8BEN (201); the database copies Part I from the KYC file and logs it |
| GET | `/api/v1/wealth/impuestos/export.csv?year=` | client: the year's accounting export, RFC 4180 CSV (with `isr_withheld`) |
| GET | `/api/v1/wealth/impuestos/constancia?year=`, `/api/v1/wealth/impuestos/constancia.pdf?year=` | client: the year's Constancia de Retenciones (interest per contract, ISR withheld at payment, net), as JSON or as the server's PDF with its digest and reserve seal; not a CFDI |
| GET | `/api/v1/wealth/spei/transfers?limit=&cursor=`, `/api/v1/wealth/spei/transfers/{id}` | client: its SPEI transfers in and out, with their settlement steps, the counterparty masked and the CEP data (`{id}` may be a ledger movement's) |
| GET, POST | `/api/v1/wealth/spei/disputes` | client: its SPEI clarifications; opens one (one active per transfer, within 90 days, 10 open at most) |
| POST | `/api/v1/wealth/spei/missing-deposits` | client: looks for a deposit it does not see, among its own; opens no case |
| GET, POST | `/api/v1/wealth/spei/deposit-claims` | client: its claims for deposits that never arrived; open one (201; 200 with the deposit if it is in the account) |
| GET | `/api/v1/wealth/activity?category=&limit=&cursor=` | client: every money movement of its vault, newest first, with its SPEI, order or contract, and the totals by category of the same snapshot |
| GET | `/api/v1/wealth/fx/quote` | client: a USD/MXN quote of its own: the mid, bid and ask, the spread per side and when it expires (`FxQuote`); moves no money |
| POST | `/api/v1/wealth/fx/convert` | client, verified: pesos to dollars or back at that quote, to the cent, only for the credit it saw (201 `FxReceipt` with both ledger entries; 200 for a repeated key) |
| GET | `/api/v1/wealth/gold/pay-spei/preview?quote_id=&amount=` | client: what paying that amount with gold would sell, the excess left in pesos, and the SAT disposition (proceeds, weighted-average cost basis, nominal result); writes nothing |
| POST | `/api/v1/wealth/gold/pay-spei` | client with a step-up window: pays MXN by SPEI with allocated gold, in one transaction (the sale, its tax lot, the withdrawal and the SPEI order) to a linked account, or a third party when `SPEI_TRANSFERENCIAS_TERCEROS=true` (201 `GoldSpeiPaymentReceipt`; 200 for a repeated key) |
| GET | `/api/v1/wealth/notifications?category=&limit=&cursor=` | client: its notifications of the last 90 days, newest first, with the unread counts of the same snapshot |
| POST | `/api/v1/wealth/notifications/read` | client: marks one notification (`{"id": …}`) or all (`{}`) as read; answers with the updated counts |
| GET | `/api/v1/ifpe/cuenta`, `/api/v1/ifpe/movimientos` | client |
| POST | `/api/v1/ifpe/transferencias` | client with a step-up window: internal transfer |
| POST | `/api/v1/ifpe/retiros` | client with a step-up window: withdrawal to own external CLABE (an outgoing SPEI), which must be a linked account |
| POST | `/api/v1/ifpe/depositos/simulados` | client with verified KYC, `MODO_DEMO` only |
| GET | `/api/v1/ifpe/oro/cuenta`, `/api/v1/ifpe/oro/movimientos?limit=&before=` | client: its allocated gold (milligrams, value at the mid, fineness, price, custody fee) and its gold ledger entries |
| GET | `/api/v1/ifpe/oro/cotizacion` | client: a gold quote of its own (`GoldQuote`: mid, bid, ask per gram, spread, expiry); moves nothing; 503 `ORO_NO_DISPONIBLE` for a simulated price outside `MODO_DEMO` |
| POST | `/api/v1/ifpe/oro/convertir` | client, verified: pesos or dollars to gold milligrams or back at that quote, only for the credit it saw (201 `GoldReceipt`; 200 for a repeated key) |
| POST | `/api/v1/ifpe/oro/transferencias` | client with a step-up window: gold milligrams to another client's vault (by its CLABE), with no fee |
| GET | `/api/v1/sofom/tasas` | public: terms and rates |
| GET | `/api/v1/sofom/posicion` | client |
| POST | `/api/v1/sofom/mutuos` | client: **IFPE -> SOFOM bridge** (the receipt projects the ISR at maturity and the net interest) |
| POST | `/api/v1/sofom/mutuos/{id}/liquidar` | owning client or operator (on maturity): the vault receives principal + interest − the ISR withheld (422 `ISR_TASA_NO_PUBLICADA` while a year of the term has no rate) |
| GET | `/api/v1/reserva/estado`, `/api/v1/reserva/cortes/ultimo` | public |
| GET | `/api/v1/reserva/cortes?antes=&limite=`, `/api/v1/reserva/cortes/{id}` | public: history of published anchors (root, totals, ledger and market anchors, asset roots, the gold tree) |
| GET | `/api/v1/reserva/cortes/{id}/lingotes` | public: the bars in custody at that cut, by trust (serial, refiner, fineness, fine weight, folio; no vault location), the inventory hash and each fiduciary's latest attestation |
| GET | `/api/v1/reserva/prueba` | client: inclusion proofs for their account: the cash leaf with its breakdown, each open position in its asset's tree, its dollars in the USD tree and its gold in the gold tree |
| POST | `/api/v1/reserva/verificar` | public: verify a proof, positions, dollar and gold balances included, against the published roots |
| GET | `/api/v1/auditoria/ledger/{ifpe,sofom,mercado,divisas,oro}` | operator / auditor |
| POST | `/api/v1/operaciones/depositos` | operator: manual entry of an incoming SPEI (5-digit `banco_emisor`, `fecha_operacion`, `clave_rastreo`); same path and same identity as the webhook, so a payment entered by hand and notified by the provider is credited once |
| POST | `/api/v1/operaciones/creditos`, `.../{id}/pagos`, `.../{id}/castigo` | operator: loans, collections, write-offs (losses absorbed by SOFOM capital) |
| GET | `/api/v1/operaciones/isr` | operator: the ISR withheld from mutuum interest, paid to the SAT and still owed, by month |
| POST | `/api/v1/operaciones/isr/enteros` | operator: records a payment of withheld ISR to the SAT (`periodo` `YYYY-MM`, `monto`, `referencia_sat`); never more than the month still owes (422 `ISR_ENTERO_EXCEDE`) |
| POST | `/api/v1/operaciones/usuarios/{id}/revocar-sesiones` | operator: invalidate a user's JWTs immediately |
| POST | `/api/v1/spei/webhook/inbound`, `/api/v1/spei/webhook/estado`, `/api/v1/spei/webhook/cep` | SPEI provider (HMAC signature; `cep`: the holder of a CLABE verification's cent) |
| POST | `/api/v1/spei/transfer` | client with a step-up window: send an SPEI to someone else's account; off unless `SPEI_TRANSFERENCIAS_TERCEROS=true` (422 `TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES`, before asking for the step-up) |
| GET | `/api/v1/spei/transferencias`, `/api/v1/spei/recibidos` | client: its SPEI orders and received SPEI, without internal reasons or a returned deposit's cause (the Transfers page reads `/wealth/spei/transfers`) |
| GET | `/api/v1/spei/conciliacion`, `/api/v1/spei/en-revision` | operator / auditor |
| POST | `/api/v1/operaciones/spei/recibidos/{id}/correccion` | operator: reverse a wrong SPEI credit |
| POST | `/api/v1/operaciones/spei/recibidos/{id}/anulacion` | operator: void a wrong manual SPEI entry and free its identity |
| POST | `/api/v1/operaciones/spei/enviados/{id}/reembolso` | operator: refund an order in manual review that the provider never received |
| POST | `/api/v1/operaciones/spei/en-revision/{id}/descarte` | operator: discard a held SPEI notification as a duplicate (no money moves) |
| GET | `/api/v1/operaciones/spei/aclaraciones` | operator: the active SPEI clarifications, oldest first (amount, client, reviewer, 45-day target) |
| GET | `/api/v1/operaciones/spei/aclaraciones/{id}` | operator: one clarification with its transfer as the client sees it and the staff trail |
| POST | `/api/v1/operaciones/spei/aclaraciones/{id}` | operator: a clarification to EN_REVISION, RESUELTA or RECHAZADA (closing needs an approved `plantilla`, or a `nota` that waits for a second operator: 202) |
| GET | `/api/v1/operaciones/spei/reclamos-deposito` | operator: the active claims for deposits that never arrived, oldest first |
| GET, POST | `/api/v1/operaciones/spei/reclamos-deposito/{id}` | operator: one claim with the deposits that match and its staff trail; move it to EN_REVISION, LOCALIZADO (with `spei_inbound_id`) or NO_LOCALIZADO |
| GET | `/api/v1/operaciones/notas`, `/api/v1/operaciones/notas/plantillas` | operator: the notes waiting for a second operator; the approved texts |
| POST | `/api/v1/operaciones/notas/{id}/aprobar`, `/api/v1/operaciones/notas/{id}/rechazar` | another operator approves a note as written (`huella`); reject it, or withdraw one's own (204) |
| GET, POST | `/api/v1/operaciones/factores` | operator: removals of lost factors; request one (`email`, `alcance`, `evidencia`; step-up) |
| POST | `/api/v1/operaciones/factores/{id}/decidir`, `/api/v1/operaciones/factores/{id}/cancelar` | another operator decides (`aprobar`, `huella`; step-up); any operator cancels |
| GET, POST | `/api/v1/aml/notas/plantillas` | compliance: the texts operators can send a client; the officer approves one (`codigo`, `texto`; step-up) |
| POST | `/api/v1/aml/notas/plantillas/{codigo}/retirar` | officer with a step-up: withdraw a text |
| POST | `/api/v1/operaciones/...` | operator: holds (shown to the client as neutral `ret:`/`lib:` entries), KYC, capital |
| GET/POST | `/api/v1/aml/...` | compliance officer (auditor read-only): AML/PLD console, see above |

Full table in `backend/src/routes/mod.rs`.

**Roles.** `CLIENTE` (own account; a persona física or a persona moral),
`OPERADOR` (back office: SPEI entries, holds, KYC review, company records,
loans, SPEI clarifications; the operations console;
**no AML access**), `AUDITOR` (Proof of Reserve and
ledger audit; read-only on `/api/v1/aml`) and `CUMPLIMIENTO` (compliance
officer: the AML/PLD console under `/api/v1/aml`). Unfreezing a client,
releasing AML holds and changing risk rules need a second officer (four-eyes,
enforced in the database), so staff at least two `CUMPLIMIENTO` users.
Internal users are provisioned by the schema owner, like operators (on AWS
through the Session Manager tunnel, DEPLOYMENT.md §4.1); with
`MODO_DEMO=true`, `BOOTSTRAP_CUMPLIMIENTO_EMAILS` / `_PASSWORD` create demo
officers on startup, each named after the local part of their email
("Cumplimiento oficial1").
