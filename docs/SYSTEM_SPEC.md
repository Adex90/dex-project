# Synthetic Capital: Technical Specification

**Scope.** This document describes `main` as of `5063e1e` (2026-12-21), the merge of [Adex90/dex-project#57](https://github.com/Adex90/dex-project/pull/57). That merge brought milestone 3 (migration `0037`) from branch `feat/b2b-rbac-oracle-contracts` into `main`. Milestones 1 and 2 (migrations `0035`–`0036`) had come earlier from branch `feat/prod-stp-and-gold-vault`, with the merge of [Adex90/dex-project#48](https://github.com/Adex90/dex-project/pull/48) (`2eaf1d2`, 2026-12-16). The document began as a read-only audit of branch `claude/wonderful-newton-jo2uqk` at `2d3f465`, the head of [Adex90/dex-project#45](https://github.com/Adex90/dex-project/pull/45), dated 2026-12-09 and since merged. The three revisions below record what the milestones changed. "This branch" means `feat/prod-stp-and-gold-vault` in the first two, and `feat/b2b-rbac-oracle-contracts` in the third and in §5.4.

**Revision (2026-12-30).** The versions (§1.1), the endpoint count (§3.4), the test matrix (§5.4) and the residual risks (§6.2) were brought up to `7346420`. That commit also has what came after milestone 3: the es-MX interface (§4.5), the price relay (`services/price-relay/`), `sqlx 0.9` and the Route A build, which leaves the prototype modules off. The shared rate limiter, the relay's comparison of providers and the second operator for manual deposits (`0041`) were added after it; the test counts in §5.4 are from before them. Dated passages stay as they were written.

**Companion documents.** [`openapi.json`](openapi.json): every endpoint of Route A, generated from the source. [`PENTEST_GUIDE.md`](PENTEST_GUIDE.md): scope and claims for a penetration test. [`RUNBOOK_INCIDENTES.md`](RUNBOOK_INCIDENTES.md): what to do in an incident, in Spanish.

**Freeze (2026-12-22).** Code is frozen at tag `freeze-boveda-8360044` (commit `8360044`, migrations `0001`–`0037`); the operational sequence that follows lives in [`PACTUM_ROADMAP.md`](PACTUM_ROADMAP.md).

**CI.** All 56 check runs on `927dbc9`, the head of PR #57, passed before the merge:
- 55 GitHub Actions checks: 50 from `ci.yml`, including `CI result`, and 5 from `security.yml`, including `Security result`;
- Vercel's check run, and the Vercel commit status.

PR #57 was mergeable (`clean`) and had no reviews or review comments; it was merged on 2026-12-21 with a merge commit.

On the pipeline's first attempt, the end-to-end job's smoke timed out waiting for a client-side navigation: the Documents link, after 170 checks. `main` had failed the same job the same way on `ec07385` (2026-12-18), although the bank's code was unchanged since its last green run. The job's single re-run passed (smoke 576/576, AML 216/216). The cause of that intermittent stall is not known yet.

PR #48's 52 check runs on `90d6250` had all passed before its merge. Its first run, on `debbfa1`, had failed the frontend image's `npm audit` stage on a new advisory against `semver` 7.8.5 (GHSA-rfgr-cjwv-66j6), and `90d6250` moved it to 7.8.6. PR #45's audit had found all 50 check runs on `2d3f465` passing.

**Revision (2026-12-14), branch `feat/prod-stp-and-gold-vault`.** This branch adds three things:
- migration `0035` (the RFC or CURP on the CEP);
- the production STP gateway;
- the transactional email provider.

They close launch blockers 1 and 57 and residual risk 58. The sections that describe them were updated: §1.1, §1.2, §2 (recounted on a database migrated through `0035`), §3.2, §5.3, §5.4 (this branch's test counts) and §6.

**Revision (2026-12-15), same branch: milestone 2.** The branch then adds:
- migration `0036`: allocated gold held by an irrevocable administration and custody trust (*fideicomiso*) outside the balance sheet, the monthly custody (AUC) fee, the SAT cost-basis lots of the gold, the gold Proof of Reserve, and the persona moral (Business Treasury) model;
- the backend's gold module (`oro/`): accounts, conversions to and from pesos and dollars, free internal transfers, paying MXN by SPEI with gold, the fee worker, the gold tree in each reserve cut, and the company record and treasury roles;
- the frontend's allocated gold card, buy, sell and pay drawers, the gold verifier on the reserve page, Business Treasury, and the gold in the Tax Center;
- the rebrand: nothing the platform shows calls it a bank (*Bóveda de Custodia Patrimonial y Tesorería*, "Custody Vault & Treasury").

It closes launch blocker 25 in code for the gold custody (each cut publishes the trust's numbered bars); for market positions it stays open. Updated: §1, §1.1, §1.2, §2 (recounted on a database migrated through `0036`), §3, §4.1, §4.2, §4.4, §5.1, §5.2, §5.4 and §6. `kyc.clientes.tipo_persona` (`FISICA | MORAL`) is not new: it has existed since `0001`, and `0036` builds on it.

**Revision (2026-12-21), branch `feat/b2b-rbac-oracle-contracts`: milestone 3.** From `main` at `425b522`, this branch adds:
- migration `0037`: acting for a company by role (`ADMIN_TESORERIA`; `OPERADOR_PAGOS` within limits; `AUDITOR_EXTERNO` reading only), enforced by the database on every ledger movement and administrative write and recorded in `kyc.operaciones_empresa`; the beneficial owners (*beneficiarios controladores*) a company needs to be verified; the price oracle's observations, written by the new role `sc_oraculo`; and the versioned full texts of the agreements with their acceptances;
- the backend's price oracle (`OraculoPreciosHttp`, over hyper and rustls), the route layer for `X-Empresa-Id` (`routes/actuacion.rs`), the beneficial owners' and agreements' routes, and the deterministic signed-agreement PDF;
- the frontend's Corporate KYC tab in the operations console, the beneficial owners' capture, acting for a company from Treasury with its role badges and limits, and the Agreements page with the full texts and the signed copies;
- the oracle wired into compose and Terraform (`enable_price_oracle`).

It closes launch blocker 23 and risk 61 in code, closes the rate feed of risk 53 in code, and narrows risks 67 and 68. Updated: §1.1, §1.2, §2 (recounted on a database migrated through `0037`), §3, §4, §5 and §6. From this revision on, "this branch" in §5.4 means `feat/b2b-rbac-oracle-contracts`.

**Sources.**
- The code: `migrations/`, `backend/`, `frontend/`, `terraform/`, `docker-compose.yml` and `.github/workflows/`.
- The PostgreSQL catalog of a database freshly migrated through `0034` (and, for the revisions, through `0035`, `0036` and `0037`).
- `README.md`, `DEPLOYMENT.md` and `docs/FRONTEND_ROADMAP.md`.

Nothing in the repository was changed for this document. The monorepo also hosts the separate StrawberrySwap project (`strawberryswap/`). It appears here only where it shares the CI pipeline.

---

## 1. System Overview & Tech Stack

**What it is.** Synthetic Capital is a 100 %-reserve custody vault and treasury for Mexico (*Bóveda de Custodia Patrimonial y Tesorería*; the Rothbardian warehouse model). It is not a credit institution, and since milestone 2 nothing it shows calls it a bank: the Ley de Instituciones de Crédito (art. 105) keeps "banco" and similar words for authorized institutions. It has three legal compartments, kept apart in separate schemas, roles and ledgers, and an allocated gold custody held outside its balance sheet.

| Compartment | What it does | Rule the database enforces |
|---|---|---|
| **IFPE** (sight vault, e-money, SPEI) | Deposits, withdrawals, transfers, USD custody | Client liabilities equal the liquid reserve in custody at every COMMIT (`SC_RESERVA_100`, a deferred constraint trigger). Vault money is never lent. |
| **SOFOM** (credit) | Fixed-term mutuum contracts and loans | A loan is disbursed only if fully funded by mutuums that mature on or after it (`SC_CALCE_PLAZOS`, `SC_FONDEO_INCOMPLETO`). There is no early withdrawal. |
| **Market** (synthetic instruments) | Market, limit and stop orders, savings plans | Each order is paired with its IFPE cash movement. Positions replay their hash-chained ledger. Every position is in each reserve cut. |
| **Allocated gold** (in a *fideicomiso*, off balance sheet; `0036`) | Milligrams of fine gold (999.9) bought and sold against pesos or dollars, sent between clients for free, paid out as MXN by SPEI; a monthly custody fee | The clients' milligrams equal the gold reserve at every COMMIT (`SC_RESERVA_ORO_100`), and each trust's reserve never exceeds the fine weight of its numbered bars in custody (`SC_LINGOTES_RESPALDO_100`). Each cut commits the gold accounts and the list of bars. |

**Around the compartments:**
- Business Treasury (`0036`): a persona moral has its own vault, a company record the KYC desk decides, and treasury roles it grants to individuals.
- KYC and onboarding.
- An AML/CFT (PLD/FT) engine.
- A Proof of Reserve made of Merkle sum trees, which the client's browser verifies.
- A real-time vault channel over WebSocket.
- Two staff consoles: compliance (`/admin/aml`) and operations (`/admin/operaciones`).

### 1.1 Versions and key dependencies (locked)

| Layer | Version and pins |
|---|---|
| **PostgreSQL** | **16**. Compose: `deploy/postgres/Dockerfile`, which is `postgres:16.16-alpine3.24` pinned by digest (`sha256:42914b05…`) with `gosu` 1.20 recompiled by Go 1.27.5 (`CVE-2025-68121`). AWS: RDS PostgreSQL `16` (minor upgrades automatic), Multi-AZ, `db.m7g.large`, 100 → 1000 GB autoscaling, 35-day point-in-time recovery, reached through RDS Proxy over TLS. CI: `postgres:16` service containers. |
| **Rust backend** | Crate `synthetic-capital-backend` 0.1.0, edition 2021, MSRV `1.94`. CI toolchain `1.97`. Docker builder `rust:1.97.1-slim-trixie`, runtime `gcr.io/distroless/cc-debian13:nonroot` (uid 65532). About 61.9 k lines in `src/`. |
| Rust crates (from `Cargo.lock`) | axum 0.8.9 (`macros`, `ws`) · hyper 1.12.0 and hyper-util 0.1 (own HTTP/1.1 server, and the outbound HTTPS client) · rustls 0.23.49 and tokio-rustls 0.26.6 (ring, TLS 1.2 and 1.3) with webpki-roots 1.0.12 (Mozilla's roots in the binary) · pkcs8 0.10.2 (the encrypted STP key: PBES2, PBKDF2 with AES or 3DES) · tokio 1.54.2 · tower 0.5 and tower-http 0.6.11 · tower_governor 0.8.0 and governor 0.10.4 (GCRA) · sqlx 0.9.1 (postgres, rustls, migrate, uuid, chrono, rust_decimal, json) · **rust_decimal 1.43.0** (`serde-with-str`) · serde 1.0.230 and serde_json (`raw_value`) · jsonwebtoken 9.3.1 (HS256) · argon2 0.5.3 · totp-rs 5.7.2 · aes-gcm 0.10.3 · ring 0.17.14 · sha2 0.10.9 · hmac 0.12.1 · subtle 2 · zeroize 1 · pdf-writer 0.15.0 · qrcodegen 1 · chrono 0.4.46 · uuid 1.28.0 · unicode-normalization 0.1. Dev only: tokio-tungstenite 0.29. |
| **Next.js frontend** | next **15.5.29** (App Router) · react and react-dom 19.3.1 · zustand 5.1.0 · typescript 5.9.3 · tailwindcss and @tailwindcss/postcss 4.3.5 · eslint 9.39.5 and eslint-config-next 15.5.29 · lucide-react 1.92.0 · geist 1.10.0. `overrides`: postcss 8.5.30. Node `>=22.18`. Unit tests run on `node --test` with native type stripping. Build image `node:22.23.4-trixie-slim`, runtime `gcr.io/distroless/nodejs22-debian13:nonroot`. |
| **docker-compose.yml** (single hardened host) | Services: `db` (postgres 16.16-alpine3.24), the one-shot `migrate` job, `backend`, `frontend`, `nginx` (1.30.9-alpine, digest-pinned). Only nginx publishes ports (80 and 443). Internal networks: `web`, `api`, `data`, and `egress` (internal by default). Containers are read-only, `cap_drop: ALL`, `no-new-privileges`, non-root (uids 65532, 70 and 101), with CPU, memory and PID limits. Secrets are files read through `NAME_FILE`. |
| **Terraform** (AWS reference) | `required_version >= 1.10.0` (CI uses 1.16.7). Providers: hashicorp/aws `~> 6.70`, random `~> 3.7`, http `~> 3.5`. Files: `vpc`, `rds`, `ecs` (Fargate), `alb` (TLS 1.3 policy), `waf`, `kms` (customer keys, yearly rotation), `ecr`, `secrets`, `logs`, `bastion` (Session Manager only), `security_groups`. Region `mx-central-1`. |
| **CI** (GitHub Actions) | `ci.yml` has 15 jobs, including a 32-way SQL-suite matrix (31 after milestone 2) and a 2-way Docker matrix, gated by `ci-ok`. `security.yml` has 5 jobs: lockfiles, third-party image list, a per-image matrix, the PostgreSQL image (both targets), and `security-ok`. Pins: Trivy v0.76.0, tflint v0.64.0, Terraform 1.16.7, hadolint v2.14.0, shellcheck v0.11.0, actionlint 1.7.12 and cargo-audit 0.22.2. The last four are downloads checked against a pinned SHA-256. Playwright 1.56.1 is pinned in `.github/e2e-tools`. Actions used: checkout@v7, setup-node@v7, upload-artifact@v7, docker/build-push-action@v7, trivy-action@v0.36.0. StrawberrySwap jobs (Foundry v1.7.1, three Rust crates, Python, Go) run in the same workflow. A third workflow, `deploy-frontend.yml` (on `main` after `0923805`), builds StrawberrySwap's frontend and syncs it to S3 and CloudFront on pushes to `main` that touch `strawberryswap/frontend/`; it builds nothing of Synthetic Capital. A fourth, `deploy-route-a-aws.yml`, pushes Route A's images to ECR through GitHub's OIDC identity (`DEPLOYMENT.md` §4.3). |

### 1.2 Core architectural rules

1. **10⁻⁸ precision, never floats.**
   - Amounts are `NUMERIC(18,8)` (118 columns; 113 before `0037`) and aggregates `NUMERIC(20,8)` (19 columns). A payments operator's limits and the delegated operations are pesos to the cent (`NUMERIC(18,2)`), and a beneficial owner's ownership `NUMERIC(5,2)`. AML sums and the gold aggregates use `NUMERIC(24,8)`, cut asset totals `NUMERIC(28,8)`, and the gold spread cost `NUMERIC(24,10)`.
   - Gold is in milligrams of fine gold with 3 decimals (1 µg): a CHECK refuses any finer amount. Prices are pesos per gram with 4 decimals.
   - Rust uses `rust_decimal` and serializes amounts as strings. A JSON number is rejected with 400, and SPEI webhook amounts are read from the raw JSON text.
   - The browser uses `BigInt` units of 10⁻⁸ (`lib/decimal.ts`).
   - Merkle leaves commit balances as big-endian u128 integers in units of 10⁻⁸ (of a peso, a dollar, a unit or a milligram).
2. **A double-entry, hash-chained ledger.**
   - Every IFPE movement is one row of `ifpe.transacciones` that names both of its legs.
   - A CHECK fixes the legs for each of the 15 types:
     - `DEPOSITO`: the reserve leg and the destination account.
     - `RETIRO`: the source account and the reserve leg.
     - `TRANSFERENCIA`: account to account.
     - `RETENCION` and `LIBERACION_RETENCION`, `COMPROMISO_ORDEN` and `LIBERACION_ORDEN`: within the same account.
     - `TRASPASO_A_SOFOM` and `RETORNO_DE_SOFOM`, `COMPRA_MERCADO` and `VENTA_MERCADO`, `COMPRA_DIVISAS` and `VENTA_DIVISAS`, `COMPRA_ORO` and `VENTA_ORO`: the account leg and the reserve leg, plus `ref_movimiento_espejo` pointing to the mirror entry in the SOFOM, market or dollar ledger, or to the gold conversion.
   - The gold has its own ledger, `ifpe.transacciones_oro` (`SC-ORO-v1`), with 6 types: `DEPOSITO_ORO` and `COMPRA_ORO` credit the client and the trust's reserve; `RETIRO_ORO`, `VENTA_ORO` and `COMISION_CUSTODIA_AUC` debit both; `TRANSFERENCIA_ORO` moves between two clients without touching the reserve. Every row but a physical deposit or withdrawal names what explains it (a conversion, a transfer or a fee charge).
   - The database assigns `secuencia`, `hash_anterior` and `tx_hash` (SHA-256 of a canonical payload), and keeps the head in `*_ledger_cabeza`.
   - Balances are shadows (`saldos_ledger`, `reserva_ledger`, `caja_ledger`, `creditos_ledger`, `saldos_divisas_ledger`, `saldos_oro_ledger`, `reserva_oro_ledger`) written only by the ledger's insert triggers.
   - Deferred triggers reject at COMMIT any balance the ledger does not justify (`SC_SALDO_SIN_LEDGER`), any break of Σ liabilities = reserve, in MXN, in USD and in gold, and any trust whose gold reserve exceeds its bars in custody.
   - The backend re-derives the hash chain independently (`ledger/hash.rs`), and the chain audit replays every balance.
3. **Fail-closed gates outside `MODO_DEMO`.** Each simulator works only with `MODO_DEMO=true`. Without it:
   - `POST /ifpe/depositos/simulados` answers 404.
   - The biometric provider is `ProveedorNoConfigurado`: onboarding answers 503, and the database refuses simulated results.
   - Without `CORREO_*`, password reset answers 503 `CORREO_NO_DISPONIBLE` for every address, before the account lookup. The simulated mailbox exists only in demo mode.
   - Without `STP_*` there is no SPEI gateway. Withdrawals and `/spei/transfer` answer 503 `SPEI_NO_DISPONIBLE`, and linking a bank account answers 503 `VINCULACION_NO_DISPONIBLE`, before any write; the dispatcher does not run. The database refuses `VERIFICADA` from the simulated gateway (`SC_VERIFICACION_CLABE_SIMULADA`) and withdrawals to demo accounts.
   - Simulated-price assets are neither listed, quoted nor traded.
   - A simulated FX rate is not operable; a conversion needs an `ORACULO` rate, which only the price oracle writes (`0037`). Without `ORACULO_*` no oracle runs, and gold and the dollar do not quote (503).
   - A simulated gold price is not offered (503 `ORO_NO_DISPONIBLE`), nor an oracle price older than its maximum age, and a demo trust and its bars are never used. The price's `operable` switch is the operator's halt: it also stops quotes already issued.
   - Demo compliance officers are never bootstrapped, and the demonstration agreement texts are neither seeded nor accepted.
   - Payments to third parties are off unless `SPEI_TRANSFERENCIAS_TERCEROS=true`.

   Startup also refuses to boot on bad configuration:
   - weak or sample `JWT_SECRET` values (fewer than 32 characters, example values, or too little variety);
   - a missing `MFA_CLAVE_CIFRADO`;
   - a WebAuthn RP ID or origin that does not match;
   - both `NAME` and `NAME_FILE` set;
   - an incomplete `STP_*`, `CORREO_*` or `ORACULO_*`, any of them with `MODO_DEMO`, an `http://` URL, an STP key that does not decrypt or match its certificate, a non-STP `CLABE_PREFIJO` or operating account with STP, STP without the webhook secret, and email with an `http://` `FRONTEND_ORIGIN`.
4. **The database is the final arbiter.** The rules live in triggers, deferred constraint triggers, CHECKs, per-role grants and RLS. The backend checks them again.
   - Every business transaction starts with `SET LOCAL ROLE <sc_role>` in `db.rs`. A test enforces that `db.rs` is the only caller of `pool.begin()`.
   - The application login `sc_app` is `NOINHERIT` and has no privileges of its own.
   - Acting for a company (`0037`), the transaction also carries the person in `sc.actor_empresa`, and a read route runs `READ ONLY`.
5. **API contract.**
   - `deny_unknown_fields` on every body and query.
   - One error envelope: `{"error":{"codigo","mensaje"}}`.
   - Business rules answer 422. An invariant violation answers 500 `INTEGRIDAD` and is logged at ERROR.
   - Every money movement takes a `clave_idempotencia` of 8 to 64 characters: 201 for a new operation, 200 for a replay, 409 for the same key with different data.
   - Languages: client JSON in English, operator and compliance JSON in Spanish, identifiers and comments in Spanish. The exceptions are older: the KYC file and the beneficiaries (`/kyc/expediente`, `/kyc/perfil`, `/kyc/beneficiarios`) and `/reserva/*` answer in Spanish, and so do `/kyc/empresa` (its beneficial owners included), `/empresa/*` and `/legal/contratos`, which follow the KYC file; `/wealth/contratos` (the signed agreements) answers in English.

### 1.3 Theoretical Synthesis and Three-Perimeter Separation (Strategic Decision)

Decided on 2026-12-22; the sequence is in [`PACTUM_ROADMAP.md`](PACTUM_ROADMAP.md). This is strategic reasoning, not a legal conclusion and not a description of anything built.

**Thiel–Rothbard synthesis.** Peter Thiel's *Zero to One* seeks a "creative monopoly". Murray Rothbard's *Man, Economy, and State* objects to monopoly pricing that rests on privilege granted by the state. The two are reconciled by reading the goal as temporary entrepreneurial profit from radical innovation (Ludwig von Mises, Israel Kirzner): earned by serving customers better, open to competitors, and lasting only while the advantage does.

**The four moats in anarcho-capitalist terms:**

1. **Proprietary technology (10x improvement):** competing providers of security and justice (Gustave de Molinari), alongside a verifiable full reserve.
2. **Network effects:** spontaneous order and convergence on the most liquid standard (Carl Menger, Friedrich Hayek).
3. **Economies of scale:** division of labor and actuarial mutualization of risk (Hans-Hermann Hoppe).
4. **Brand and fiduciary capital:** built in the free market, without state backing.

**Three separate perimeters.** Each has its own legal entity, brand, contracts and balance sheet.

| Perimeter | Scope | Where it lives |
|---|---|---|
| **(a) Pactum Clearing** (non-custodial) | B2B commercial clearing with already-audited multisig tools. Designed to need no `SOFOM` or banking license, which counsel has yet to confirm | An **independent repository**, outside `main` and separate from `StrawberrySwap` |
| **(b) 100 % `depositum` Warehouse** (recoverable core of `8360044`) | `ifpe.*_oro`, `SC-POR-v1`, `SC-POR-v1:oro`, `SC_RESERVA_ORO_100`, `SC_LINGOTES_RESPALDO_100`, `SC-ORO-v1`, `X-Document-Digest`, and `KYB` (`kyc.empresas_perfil`, `kyc.beneficiarios_controladores`). `STP`, `USD` and `pay-spei` are downgraded to a **future optional fiat gateway** | This repository, frozen until it is reactivated |
| **(c) Quarantined `mutuum` compartment** | `sofom` / `SOFOM_MUTUO` and `mercado` | Kept strictly separate, outside the narrative, contracts and guarantees of pure deposit custody |

---

## 2. Database Architecture (Migrations `0001`–`0037`)

**Size** (on a database migrated through `0037`; through `0036` in brackets):
- 37 sqlx migrations (`0001` is approved and immutable).
- 126 tables [120] and 7 views in 5 business schemas, plus `nucleo` (shared functions only) and `public._sqlx_migrations`.
- 422 user triggers [399].
- 130 RLS policies on 52 tables [122 on 48].
- 236 distinct `SC_*` error codes [222].

### 2.1 Migrations

| # | Purpose |
|---|---|
| 0001 | Initial schema. `ifpe` and `sofom` with the 100 % reserve (deferred `SC_RESERVA_100`), mutuum funding and maturity matching, append-only SHA-256-chained ledgers. Roles `sc_ifpe`, `sc_sofom`, `sc_puente` and `sc_auditor`. `kyc.clientes` and `kyc.credenciales`. |
| 0002 | Identity, SOFOM capital, Proof-of-Reserve leaves (`ifpe.cortes_reserva_hojas`). Role `sc_kyc`. |
| 0003 | Hardening after adversarial review: SOFOM liquidity, write-offs absorbed by capital, value dates (no back-dating), collections (`sofom.cobros`). |
| 0004 | Balances bound to the ledger (shadow tables, `SC_SALDO_SIN_LEDGER`) and integrity of reserve cuts (anchors, leaf hashes). |
| 0005 | SPEI (STP/Banxico): assigned CLABEs, outbound and inbound tables, quarantine, corrections, reconciliation view. Role `sc_spei`. |
| 0006 | Digital onboarding and biometric KYC (`kyc_perfiles`, biometric audit, history, parameters). Role `sc_kyc_verificador`. |
| 0007 | KYC hardening: identity conflicts, attempts, an identity frozen once verified. |
| 0008 | SPEI hardening: resolutions, incidents, voids, discards, the review view. |
| 0009 | AML/PLD in the database: the `aml` schema (17 tables and `v_historial_pld`), the freeze guard, four-eyes, a sealed and chained audit log, UIF reports. Roles `sc_aml` and `sc_auditor_pld`. `ifpe.retenciones_operador`. |
| 0010 | TOTP second factor (AES-GCM-encrypted secrets, replay step) and password reset (SHA-256-hashed tokens). `kyc.eventos_autenticacion`. Role `sc_auth`. |
| 0011 | Row-level security per client: role `sc_cliente`, keyed on `nucleo.cliente_actual()`. |
| 0012 | Real-time vault: a version per account and `LISTEN/NOTIFY` on channel `sc_boveda`. |
| 0013 | Market: assets, hash-chained orders, positions. Role `sc_mercado`. |
| 0014 | Market catalog (the explorer). |
| 0015 | Limit and stop orders: committed cash and units (`mercado.ordenes_pendientes`). |
| 0016 | Linked accounts, the withdrawal whitelist in the client's own name (`ifpe.titular_coincide`). |
| 0017 | KYC declarations (occupation, source of funds, PEP) and acceptance of the agreements' version. |
| 0018 | Market positions in the reserve cut: one Merkle sum tree per asset (`cortes_reserva_activos`, `cortes_reserva_posiciones`). |
| 0019 | Per-device sessions (`kyc.sesiones`), security preferences, the append-only security log. |
| 0020 | Legal beneficiaries: chained versions (`SC-BENEF-v1`) that sum to exactly 100 %. |
| 0021 | Tax Center: W-8BEN versions (`SC-W8BEN-v1`) and one immutable fiscal-parameters row per year. |
| 0022 | Step-up window `kyc.sesiones.step_up_valido_hasta`, set only by the database. |
| 0023 | Savings plans (DCA) and their immutable event trail. |
| 0024 | Watchlist and price alerts. |
| 0025 | SPEI clarifications and `ifpe.nota_neutral` (client-facing text rule). |
| 0026 | Vault notices on every SPEI state change. |
| 0027 | Passkeys (WebAuthn credentials, challenges, user handles) and recovery codes (8 hashed codes per set). |
| 0028 | Notification Center (`kyc.v_notificaciones`, read state, 90-day horizon). |
| 0029 | Investor profile (`SC-PERFIL-v1`, chained versions) and the activity view `ifpe.v_actividad`. |
| 0030 | USD custody and MXN↔USD conversion: 12 tables, including the dollar ledger, quotes, conversions and cut trees. Role `sc_divisas`. |
| 0031 | Corporate events calendar (`mercado.eventos_corporativos`). |
| 0032 | Operations console: the immutable staff trail on clarifications (`ifpe.aclaraciones_pasos`) and a neutral KYC rejection reason. |
| 0033 | The complete client-text rule (risk 56) and ISR withholding on mutuum interest (`sofom.isr_retenido`, `sofom.v_isr_por_enterar`; risk 31). |
| 0034 | CLABE verification by a 1-cent SPEI and the CEP's holder (`ifpe.verificaciones_clabe`), the activation rule, audit events. |
| 0035 | The RFC or CURP on the CEP (risk 58): `verificaciones_clabe.rfc_curp_devuelto`, the rule `ifpe.rfc_curp_coincide` (the same in Rust), `VERIFICADA` needs the name and the RFC or CURP, and the linked account's trigger checks it again. |
| 0036 | Allocated gold in an off-balance-sheet *fideicomiso* and Business Treasury: 22 tables and role `sc_oro`. The gold price, the trusts' reserve (`reserva_oro`, one row per trust: fiduciary and contract folio) and its numbered bars (`lingotes_fideicomiso`), the gold accounts and their hash-chained ledger (`SC-ORO-v1`), quotes, conversions, free transfers between clients, pay-with-gold over SPEI, the custody fee (`tarifas_custodia`, `cobros_custodia_oro`), the SAT cost-basis lots (`kyc.lotes_fiscales_oro`), the gold tree and the bar inventory in each cut, the fiduciary's attestations; `kyc.empresas_perfil` and `kyc.usuarios_empresa`. Deferred `SC_RESERVA_ORO_100` and `SC_LINGOTES_RESPALDO_100`. AML: `COMPRA_ORO` joins the IFPE exits, and gold transfers (entity `ORO`) join the bands, the fast pass, R25 and the batch monitor. |
| 0037 | Acting for a company by role, beneficial owners, the price oracle and the agreements: 6 tables and role `sc_oraculo`. `ifpe.observaciones_oraculo` (checked, then applied to the gold price and the USD rate as `ORACULO`); `kyc.actor_empresa()` and `kyc.autorizar_por_papel` behind a BEFORE INSERT trigger on each of the three ledgers (the role, and an `OPERADOR_PAGOS`'s limits per operation and per Mexico City day); the limits on `kyc.usuarios_empresa`; `kyc.operaciones_empresa`; `kyc.beneficiarios_controladores` and their removals (at most 100.00 % current; at least one to verify a company); `kyc.contratos_legales` (full texts with their SHA-256) and `kyc.aceptaciones_contratos`. |
| 0041 | A second operator for manual deposits (risk 74): `ifpe.solicitudes_deposito`; at `COMMIT`, an operator's credit in `ifpe.spei_inbound` needs the approval of another operator in the same transaction. `0038`–`0040` are in review and it does not depend on them. |

### 2.2 Schemas and core tables

| Schema | Tables / views | Core tables |
|---|---|---|
| `nucleo` | functions only | `cliente_actual()`, `sha()`, `hash_genesis()`, `campo()`, `clabe_valida()`, `epoch_micros()`, `mover_sombra()`, `fn_ledger_inmutable()`, `fn_verificar_saldo_vs_ledger()`, `fn_tocar_actualizado_en()` |
| `kyc` | 30 / 1 | `clientes` (`tipo_persona` `FISICA` or `MORAL` since `0001`), `credenciales` (Argon2 hash, encrypted TOTP), `kyc_perfiles`, `kyc_historial`, `kyc_auditoria_biometrica`, `kyc_conflictos_identidad`, `parametros`, `parametros_fiscales`, `sesiones`, `preferencias_seguridad`, `eventos_autenticacion`, `designaciones_beneficiarios` and `beneficiarios`, `formularios_w8ben`, `usuarios_webauthn`, `credenciales_webauthn`, `desafios_webauthn`, `lotes_recuperacion`, `codigos_recuperacion`, `notificaciones_leidas`, `perfiles_inversionista`, `alertas_pld` (legacy); gold and companies (`0036`): `lotes_fiscales_oro`, `empresas_perfil`, `usuarios_empresa`; acting for a company, beneficial owners and agreements (`0037`): `operaciones_empresa`, `beneficiarios_controladores`, `bajas_beneficiarios_controladores`, `contratos_legales`, `aceptaciones_contratos`; view `v_notificaciones` |
| `ifpe` | 57 / 4 | `cuentas`, `transacciones` and `ledger_cabeza`, `saldos_ledger`, `reserva_custodia` and `reserva_ledger`, `estado_reserva`, `cortes_reserva` with `_hojas`, `_activos`, `_posiciones`, `_divisas`, `_hojas_divisas`; `clabes_asignadas`, `spei_inbound`, `spei_outbound`, `spei_cuarentena`, `spei_correcciones`, `spei_anulaciones`, `spei_descartes`, `spei_incidentes`, `spei_resoluciones`; `cuentas_vinculadas`, `verificaciones_clabe`, `aclaraciones_spei` and `aclaraciones_pasos`, `retenciones_operador`; USD: `cuentas_divisas`, `transacciones_divisas` and `ledger_divisas_cabeza`, `saldos_divisas_ledger`, `reserva_divisas` and `reserva_divisas_ledger`, `estado_reserva_divisas`, `tasas_cambio`, `cotizaciones_divisas`, `conversiones_divisas`; gold (`0036`): `precios_oro`, `reserva_oro` and `reserva_oro_ledger`, `estado_reserva_oro`, `lingotes_fideicomiso`, `constancias_fideicomiso`, `cuentas_oro`, `saldos_oro_ledger`, `transacciones_oro` and `ledger_oro_cabeza`, `cotizaciones_oro`, `conversiones_oro`, `transferencias_oro`, `pagos_oro_spei`, `tarifas_custodia`, `cobros_custodia_oro`, `cortes_reserva_oro`, `cortes_reserva_hojas_oro`, `cortes_reserva_lingotes_oro`; the oracle (`0037`): `observaciones_oraculo`. Views: `v_hojas_reserva`, `v_spei_conciliacion`, `v_spei_en_revision`, `v_actividad` |
| `mercado` | 10 / 0 | `activos`, `ordenes` and `ledger_cabeza`, `posiciones`, `ordenes_pendientes`, `planes_ahorro` and `eventos_plan`, `watchlist`, `alertas_precio`, `eventos_corporativos` |
| `sofom` | 12 / 1 | `cuentas`, `caja` and `caja_ledger`, `contratos_mutuo` (`hash_terminos`), `creditos` and `creditos_ledger`, `asignaciones_fondeo`, `cobros`, `transacciones` and `ledger_cabeza`, `saldos_ledger`, `isr_retenido`; view `v_isr_por_enterar` |
| `aml` | 17 / 1 | `parametros`, `reglas_riesgo`, `propuestas_cambio` (four-eyes rule changes), `evaluaciones` and `alerta_evaluaciones`, `alertas`, `congelamientos`, `retenciones`, `solicitudes_levantamiento` (four-eyes unfreeze), `operaciones_relevantes`, `notificaciones`, `acciones`, `bitacora`, `sellos_bitacora`, `verificaciones_bitacora`, `monitoreo_estado`, `monitoreo_fallos`; view `v_historial_pld` |

### 2.3 Least-privilege roles

- All 15 `sc_*` roles are `NOLOGIN`, without `BYPASSRLS` and without superuser rights.
- The service logs in as `sc_app`:
  - `LOGIN NOINHERIT`, granted 14 roles `WITH INHERIT FALSE, SET TRUE`, so it acts only through `SET LOCAL ROLE`;
  - its password is a SCRAM-SHA-256 verifier computed by the backend;
  - `migrar` refuses the grant if `sc_app` is the owner, a superuser, has `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS`, or inherits any `sc_*` role.
- The schema owner is not a superuser (`deploy/postgres/10-schema-owner.sh`) and is used only by the one-shot `migrar` and DBA break-glass.

| Role | Scope |
|---|---|
| `sc_ifpe` | IFPE engine: accounts, ledger, reserve, SPEI orders |
| `sc_sofom` | Credit: loans, funding assignments, collections, write-offs |
| `sc_puente` | IFPE → mutuum bridge. Exclusive `TRASPASO_A_SOFOM` and `RETORNO_DE_SOFOM`; no privileges on loans. |
| `sc_auditor` | Proof of Reserve and ledger audit reads (also `/tablero`, `/reserva/prueba`); **no access to `aml`** |
| `sc_kyc` / `sc_kyc_verificador` | Onboarding capture (only while `PENDIENTE`), a company's record, its treasury roles, its beneficial owners and the agreements' acceptances (`0037`) / verdicts, a company record's included |
| `sc_spei` | SPEI webhooks and dispatcher |
| `sc_aml` | Compliance console and batch monitor; every function re-checks the officer's role |
| `sc_auditor_pld` | Optional external job that may only run `aml.verificar_bitacora()`; never granted to `sc_app` |
| `sc_auth` | Credentials, TOTP, sessions, passkeys, recovery codes |
| `sc_cliente` | A client's own reads, `SELECT` only, under RESTRICTIVE RLS |
| `sc_mercado` | Market orders. In the IFPE ledger it may write only the 4 market movement types (`tx_mercado_exclusivo`). |
| `sc_divisas` | FX quotes and conversions. Exclusive `COMPRA_DIVISAS` and `VENTA_DIVISAS`. |
| `sc_oro` | Allocated gold: quotes, conversions, transfers between clients, the custody fee and the sale behind a pay-with-gold. In the IFPE ledger it writes only `COMPRA_ORO` and `VENTA_ORO`, and only it writes them (`tx_oro_exclusivo`, `tx_oro_solo_sus_movimientos`). It never writes a physical bar deposit or withdrawal (`tx_oro_sin_fisicos`): trusts, bars and their movements are the schema owner's. A pay-with-gold sends its SPEI order as `sc_ifpe`, in the same transaction. |
| `sc_oraculo` | The price oracle (`0037`): it inserts the five observed columns of `ifpe.observaciones_oraculo` (XAU/USD, USD/MXN, XAU/MXN, the time observed and the source label) and reads the two price rows. The database checks each observation and applies it; the role can do nothing else. |

### 2.4 Row-level security (RLS)

- **Key.** `nucleo.cliente_actual()` = `nullif(current_setting('sc.cliente_actual', true), '')::uuid`. It is transaction-local and written by the backend in the same transaction as `SET LOCAL ROLE sc_cliente`.
- **Policy pattern.** There are 130 policies on 52 tables:
  - 48 RESTRICTIVE `solo_del_cliente` policies for `sc_cliente`, comparing `cliente_id` (or the owning account or designation) to `cliente_actual()`. A company's record and roles are also read by its legal representative and by the people it gave a role; a gold transfer, by both parties; a company's beneficial owners, their removals, its delegated operations and its acceptances (`0037`), by the company, which is the `cliente_actual()` of whoever acts for it;
  - 42 PERMISSIVE `por_privilegios` policies (`true`), so grants decide for the service roles;
  - command-specific policies for the rest.
- **Command-specific policies:**
  - `*_alta_con_kyc` (INSERT only when `ifpe.kyc_permite_movimiento(...)` allows it);
  - `tx_mercado_exclusivo`, `tx_puente_exclusivo`, `tx_divisas_exclusivo` and `tx_oro_exclusivo` (movement types reserved to one role), `tx_oro_solo_sus_movimientos` and `tx_oro_sin_fisicos` (what `sc_oro` may write);
  - `step_up_con_ventana` (`STEP_UP_VERIFICADO` only for a live session with an open window);
  - `baja_desde_sesion` (an account is unlinked only with a session);
  - `solo_eventos_{kyc,ifpe,spei}` and `credenciales_con_su_cambio` (each role writes only its own security events);
  - `perfiles_captura` and `perfiles_dictamen` (KYC capture versus verdict);
  - `solo_fuera_del_horizonte` (read-state cleanup).
- **RLS is not FORCEd.** The owner bypasses it; service roles own nothing.
- **Tests.** `tests/db/0011_rls_por_cliente.sql`, `backend/tests/rls.rs`.

### 2.5 Hash chains and append-only tables

- **Money ledgers.** These five are `secuencia` + `hash_anterior` + `tx_hash CHAR(64)` with a head in `*_ledger_cabeza.ultimo_hash`, computed in SQL and re-verified in Rust:
  - `ifpe.transacciones`
  - `ifpe.transacciones_divisas`
  - `ifpe.transacciones_oro` (`SC-ORO-v1`, since `0036`; a pinned payload vector in SQL and in Rust)
  - `mercado.ordenes`
  - `sofom.transacciones`
- **Versioned client records** (`hash` + `hash_anterior`, recomputed on every read, and in the browser for the investor profile):
  - `kyc.designaciones_beneficiarios` (`SC-BENEF-v1`)
  - `kyc.formularios_w8ben` (`SC-W8BEN-v1`)
  - `kyc.perfiles_inversionista` (`SC-PERFIL-v1`)
- **AML audit log.**
  - `aml.bitacora.hash_contenido` rows are sealed in batches into `aml.sellos_bitacora`, each seal holding `hash_lote` and `hash_anterior`.
  - `aml.verificar_bitacora()` re-verifies the log; the runs are recorded in `aml.verificaciones_bitacora`.
  - In the e2e run it reported `{"filas":105,"sellos":1,"valido":true}`.
- **Reserve cuts.** `ifpe.cortes_reserva` anchors `(secuencia_ledger, hash_ledger)` and `hash_mercado`, which must equal the live heads and never move back. Leaf tables carry `hoja_hash` (cash, positions, currencies, gold). Since `0036`, `ifpe.cortes_reserva_oro` also anchors the gold ledger's head and the bars' `hash_inventario`, over the list in `cortes_reserva_lingotes_oro` (§4.4). Contract terms carry `sofom.contratos_mutuo.hash_terminos`.
- **Immutability guards.**
  - `fn_ledger_inmutable` (141 triggers; 129 before `0037`) and `fn_bitacora_inmutable` guard 79 tables (73). They block UPDATE, DELETE and TRUNCATE, or allow only named columns, such as a session's last use.
  - Covered: every ledger, cut and leaf table, SPEI record, AML evidence, security event, passkey, recovery code, beneficiary and W-8BEN version, clarification step, CLABE verification and linked account. Linked accounts are retired, never deleted.
  - From `0036`: the gold ledger, quotes, conversions, transfers, pay-with-gold records, fee rates and fee charges, the tax lots, the gold cut tables and the fiduciary's attestations are append-only. Trusts, bars, company records and treasury roles are never deleted: a bar leaves custody as `RETIRADO`, a role is revoked, and their coherence triggers police every update.
  - From `0037`: the oracle's observations, the delegated operations, the beneficial owners and their removals, the agreements' versions and their acceptances are append-only (a removal is a row of its own).

### 2.6 Key triggers and constraints

- **Deferred constraint triggers** (checked at COMMIT):
  - `trg_ifpe_reserva_100`, `trg_ifpe_reserva_divisas_100` and `trg_ifpe_reserva_oro_100` (the reserve equation in pesos, dollars and gold);
  - `trg_ifpe_reserva_oro_respaldo` and `trg_lingotes_respaldo` (each trust's reserve ≤ its bars in custody);
  - `trg_lotes_oro_cuadran` (the gold tax lots add up to each gold account), `trg_ifpe_tx_oro_explicado` and `trg_ifpe_tx_oro_conversion` (each gold movement and each `COMPRA_ORO` / `VENTA_ORO` has its conversion, transfer or fee), `trg_ifpe_conversiones_oro_pago` (a sale for a pay-with-gold has its SPEI order);
  - `*_saldo_ledger` and `trg_ifpe_sombra_*` (balances equal their ledger);
  - `trg_ifpe_cuentas_comprometido_*` (held cash equals pending orders);
  - `trg_cortes_{hojas,posiciones,divisas}_completas` and `trg_cortes_oro_completas` (a cut contains exactly the live leaves, and the bars in custody);
  - `trg_spei_*_ledger` (every SPEI record is paired with its ledger movement);
  - `trg_ifpe_tx_mercado_ligado` and `trg_ifpe_tx_compromiso_ligado` (order ↔ movement pairing);
  - `trg_ifpe_tx_zz_aml_*`, `trg_ifpe_cuentas_zz_aml_*` and `trg_ifpe_transferencias_oro_zz_aml_cobertura` (AML holds, mirrors, and both parties of a gold transfer evaluated).
- **Other notable triggers:**
  - `fn_encadenar_tx` (hash chaining);
  - `fn_aplicar_tx_a_sombras` (shadow balances);
  - `fn_verificar_liquidez` (SOFOM cash covers unlent principal);
  - `fn_fecha_valor_hoy` (no back-dating);
  - `aml.fn_despacho_retenido` (a frozen client's SPEI order is silently never claimed for dispatch);
  - `fn_avisar_boveda_*` (`NOTIFY sc_boveda`);
  - `fn_auditar_*` (security-log events written in the same transaction);
  - `fn_proteger_*` (AML evidence immutability);
  - `fn_pld_legado` (the pre-0009 `kyc.alertas_pld` is read-only history);
  - acting for a company (`0037`): `trg_ifpe_tx_papel_empresa`, `trg_ifpe_tx_divisas_papel_empresa` and `trg_ifpe_tx_oro_papel_empresa` (the role and an operator's limits, with the person set in `sc.actor_empresa`), `trg_usuarios_empresa_actor` (limits immutable; only an admin changes the roles), and `trg_empresas_perfil_requiere_beneficiarios` (no verification without a beneficial owner);
  - `trg_beneficiarios_controladores_alta` and `trg_bajas_beneficiarios_controladores` (at most 100.00 % current, the registrant's step-up session, the last one kept by a verified company);
  - `trg_observaciones_oraculo_validar` and `trg_observaciones_oraculo_aplicar` (the oracle's checks, then the price per gram and the mid rate as `ORACULO`);
  - `trg_contratos_legales_publicar` (the SHA-256 computed, versions in order) and `trg_aceptaciones_contratos` (the version in force, its digest, the step-up session, no demonstration text outside `MODO_DEMO`).
- **Representative error codes:**
  - money: `SC_RESERVA_100`, `SC_CALCE_PLAZOS`, `SC_FONDEO_INCOMPLETO`, `SC_SALDO_SIN_LEDGER`, `SC_LIQUIDEZ_MUTUOS`, `SC_MUTUO_RETIRO_ANTICIPADO`;
  - gold: `SC_RESERVA_ORO_100`, `SC_LINGOTES_RESPALDO_100`, `SC_ORO_NO_DISPONIBLE`, `SC_ORO_COTIZACION_VENCIDA`, `SC_ORO_PRECIO_CAMBIO`, `SC_LOTES_INCOHERENTES`, `SC_LINGOTE_INMUTABLE`, `SC_FIDEICOMISO_INMUTABLE`;
  - companies: `SC_EMPRESA_INVALIDA`, and `SC_KYC_REQUERIDO` (a company's legal representative, and both parties of a gold transfer, need a verified KYC); acting for one (`0037`): `SC_ROL_EMPRESA_INSUFICIENTE`, `SC_LIMITE_PAPEL_EXCEDIDO`, `SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS`, `SC_BENEFICIARIOS_CONTROLADORES_PORCENTAJE`;
  - prices (`0037`): `SC_ORACULO_VENCIDO`, `SC_ORACULO_INCOHERENTE`, `SC_ORACULO_SALTO`, `SC_ORACULO_REPETIDO`;
  - agreements (`0037`): `SC_CONTRATO_NO_VIGENTE`, `SC_CONTRATO_HASH`, `SC_CONTRATO_DEMOSTRACION`;
  - manual deposits (`0041`): `SC_DEPOSITO_SIN_APROBACION`, `SC_DEPOSITO_CUATRO_OJOS`, `SC_DEPOSITO_PROPIO`;
  - cuts: `SC_CORTE_INVALIDO`, `SC_CORTE_INCOMPLETO`;
  - client and AML: `SC_OPERACION_NO_DISPONIBLE`, `SC_CUENTA_CONGELADA`, `SC_KYC_NO_VERIFICADO`, `SC_AML_AUTORESOLUCION`;
  - authentication: `SC_STEP_UP_REQUERIDO`, `SC_SOLO_CLIENTES`;
  - CLABE verification: `SC_VERIFICACION_CLABE_SIMULADA`, `SC_VERIFICACION_CLABE_TITULAR`, `SC_CUENTA_VINCULADA_PROPIA`, `SC_CUENTA_VINCULADA_VERIFICACION`;
  - market and tax: `SC_MERCADO_CERRADO`, `SC_ISR_TASA_NO_PUBLICADA`.

---

## 3. Backend API & Workers (`backend/src/`)

### 3.1 Process

- **Binary `synthetic-capital`:**
  - `servir` (the default) serves HTTP;
  - `migrar` runs the one-shot migrations, bootstrap and the `sc_app` login, then exits 0 or 1;
  - `salud [vivo|listo]` is a std-only probe for the distroless `HEALTHCHECK`.
- **HTTP server.** hyper HTTP/1.1, not `axum::serve`, so it can enforce:
  - a header deadline of 10 s, a body deadline of 15 s and a whole-request deadline of 30 s;
  - at most 512 connections (also the per-task WebSocket cap);
  - graceful shutdown within 20 s;
  - a 64 KB body limit, except KYC up to 12 MB.
- **Per-IP rate limits** (`routes/limites.rs`, GCRA, behind the edge's own limits; each task counts by itself unless `HTTP_LIMITE_REDIS_URL` gives them one Redis or Valkey):
  - `auth`: 5/min, burst 10;
  - `kyc`: 4/min, burst 4;
  - `api`: 600/min, burst 50;
  - `webhook`: 3000/min, burst 200;
  - over the limit: 429 `REINTENTAR` with `Retry-After`;
  - the key is the last `X-Forwarded-For` hop, and an IPv6 address counts by its /64.
- **Health.** `/vivo` never touches the database; `/salud` checks it.

### 3.2 Modules

| Module | Responsibility |
|---|---|
| `main.rs`, `cli.rs`, `servidor.rs`, `config.rs`, `state.rs`, `bootstrap.rs` | Entry point, subcommands, HTTP server, `*_FILE`-aware configuration with fail-closed validation, shared state (pool, JWT keys, TOTP cipher, email provider, cut cache, SPEI gateway, biometric provider, vault hub), bootstrap |
| `https.rs` | The outbound HTTPS client (hyper + rustls, Mozilla's roots, optional client certificate): POST, PUT and GET; an API key (`LlaveApi`) that never prints; it tells "not sent" from "unknown outcome", logs no body or header value, and has an in-memory transport for tests |
| `oraculo.rs` | The price oracle (`0037`): `OraculoPreciosHttp` fetches XAU/USD, USD/MXN and XAU/MXN from the institution's relay, checks each observation and publishes it as `sc_oraculo`; the freshness alert; the maximum age a quote may use |
| `db.rs` | Role-scoped transactions (`SET LOCAL ROLE`); acting for a company, the person in `sc.actor_empresa` and `READ ONLY` on a read route; the only caller of `begin()` |
| `dinero.rs`, `error.rs` | Exact decimal parsing and formatting; the error envelope and `SC_*` → HTTP mapping |
| `ledger/` (`hash.rs`) | IFPE engine and the independent SHA-256 chain verifier |
| `crypto/` (`merkle.rs`, `cifrado.rs`, `scram.rs`) | Merkle sum trees (`SC-POR-v1`, with the `:oro` domain for gold), AES-256-GCM with owner-bound additional data, the SCRAM verifier |
| `reserva.rs` | Reserve cuts (cash, per-asset, USD and gold trees, and the list of bars in custody with its inventory hash), inclusion proofs, verification, cut cache |
| `oro/` (`calculo`, `conversion`, `transferencias`, `pago_spei`, `custodia`) | Allocated gold (`0036`): the database's integer arithmetic (ask and bid from the mid, buy, sell, pay-exact, value at mid), quotes, conversions with pesos or dollars (the dollar leg as `sc_divisas` in the same transaction), free transfers between clients, paying MXN by SPEI with gold, the monthly custody fee |
| `sofom/` (`puente`, `credito`, `tasas`, `isr`) | IFPE → mutuum bridge, loans, collections, write-offs, rates, maturity settlement with ISR withholding |
| `spei/` (`clabe`, `firma`, `inbound`, `outbound`, `pasarela`, `stp`, `participantes`) | CLABE validation, HMAC-signed webhooks, inbound crediting, the outbound dispatcher, the `Pasarela` trait: `PasarelaStp` (registraOrden and consultaOrden signed with RSA-SHA256 over mutual TLS), `PasarelaSimulada` (`MODO_DEMO` only) or `PasarelaNoConfigurada`; the SPEI participant catalog (from the `clabe` package STP's SDK uses) |
| `kyc/` (`curp`, `rfc`, `ine`, `biometria`, `verificacion`, `dictamen`, `expediente`, `beneficiarios`, `perfil_inversionista`, `texto`, `empresa`, `controladores`, `contratos`) | CURP, RFC (13 characters for a persona física, 12 for a persona moral), INE and MRZ validation, the biometric provider, verdicts, the file, beneficiaries, investor profile, NFC text, the company record, its KYC-desk verdict, its treasury roles and who may act for it with what (`empresa`), its beneficial owners (`controladores`), the agreements' versions, acceptances and signed PDF (`contratos`) |
| `auth/` (`jwt`, `password`, `mfa`, `sesiones`, `step_up`, `webauthn`, `cbor`, `llaves`, `recuperacion`, `restablecimiento`, `seguridad`, `correo`) | JWT (HS256), Argon2 on a bounded pool, TOTP, sessions, step-up, WebAuthn with `ring` and a strict CBOR reader, passkeys, recovery codes, password reset, security log, the `ProveedorCorreo` trait (`CorreoHttp` over HTTPS, `CorreoSimulado` in demo mode, `CorreoNoConfigurado`) |
| `aml/` (`evaluacion`, `monitoreo`, `oficial`, `consultas`, `modelos`) and `pld.rs` | Real-time rule evaluation on every money channel, the batch monitor, officer actions with four-eyes, the console queries, the KYC and blocked-persons gate |
| `mercado/` (`orden`, `pendiente`, `planes`, `alertas`, `seguimiento`, `historial`, `historial_ordenes`, `eventos`, `calculo`) | Orders, the limit and stop trigger engine, savings plans, price alerts, watchlist, price history, order history, corporate calendar |
| `divisas/` (`calculo`) | USD/MXN quotes and conversions |
| `patrimonio/` (`vinculadas`, `verificacion`, `transferencias`, `aclaraciones`, `actividad`, `documentos`, `impuestos`, `pdf`) | Linked accounts and the 1-cent CLABE check (holder name and, since `0035`, RFC or CURP), the SPEI tracker, clarifications, the activity feed, documents, the Tax Center (with the gold's tax lots since `0036`) and its PDFs |
| `pdf.rs` | Deterministic server PDFs on `pdf-writer` (the 14 standard fonts) |
| `boveda/` (`central`, `socket`, `consulta`, `modelos`) | Vault snapshot, `LISTEN sc_boveda` fan-out, the WebSocket |
| `notificaciones.rs` | Notification Center |
| `tareas.rs` | The background workers (§3.3) |
| `models/`, `routes/` (19 files, including `extraccion.rs` extractors, `limites.rs`, `actuacion.rs`, the `X-Empresa-Id` layer with its route table, and `legal.rs`) | Data types; the HTTP API |

### 3.3 Background workers

| Worker | Cadence | What it does |
|---|---|---|
| Reserve cut | `CORTE_INTERVALO_SEG` (300 s; `CORTE_MIN_INTERVALO_SEG` 60 s) | Publishes a cut when the ledger, the gold ledger or the bars in custody changed: replays the ledgers, builds the cash, per-asset, USD and gold trees and the bars' inventory, sets the anchors |
| SPEI dispatcher | `SPEI_DESPACHO_INTERVALO_MS` (1000 ms; queries every `SPEI_CONSULTA_INTERVALO_SEG`) | Registers and queries outbound orders with the gateway. The same loop dispatches the CLABE-verification cents (`patrimonio::verificacion::despachar`). |
| AML monitor | `AML_MONITOREO_INTERVALO_SEG` (300 s) | 7- and 30-day rules and networks between clients, re-evaluation of deferred flags, compliance deadlines, audit-log sealing, notification delivery |
| Market engine | `MERCADO_DISPARO_INTERVALO_SEG` (5 s) | Fills limit and stop orders the price reached, runs due savings-plan purchases (`plan:<plan>:<period>`), triggers price alerts |
| Settlement | `LIQUIDACION_INTERVALO_SEG` (3600 s) | Marks overdue loans, lists mutuums blocked by the loan book, settles matured mutuums (principal + interest − ISR) |
| Gold custody fee | `CUSTODIA_ORO_INTERVALO_SEG` (3600 s; 0 turns it off) | Charges each closed Mexico City month of each gold account once, in gold, at the rate in force when the month began (40 bp a year, Actual/365) on each day's closing balance, as the database computes it. When the balance no longer covers it, what is left is charged and the rest waived. A frozen or closed vault, or a price not offered, leaves the month for a later pass. |
| Price oracle | every `ORACULO_MAX_ANTIGUEDAD_SEG ÷ 4` s (5 to 60 s), only with `ORACULO_*` | Fetches an observation from the relay, checks it and publishes it as `sc_oraculo` (a repeat from another task publishes nothing), then checks freshness: an ERROR every 10 minutes while gold or the dollar have no fresh price |
| Vault hub | continuous | One `LISTEN` connection per task, fanning out to that client's sockets; a full snapshot after reconnecting |

### 3.4 HTTP and WebSocket endpoints

Route A, the default, serves **151 operations on 138 paths**, `GET /salud` and `GET /vivo` included: [`openapi.json`](openapi.json) has each one with its fields, answers and roles, and CI checks it against the source and the running router. `MODULOS_PROTOTIPO` adds the SOFOM, market, currency, investor profile and W-8BEN routes, which otherwise answer 404. The list below names both, by area. Access is enforced by extractor guards: `exigir_cliente`, `exigir_operador`, `exigir_operador_o_auditor`, `exigir_cumplimiento`, `exigir_cumplimiento_o_auditor`, `exigir_mfa` and `exigir_step_up`. Since `0037` a route layer (`routes/actuacion.rs`) admits `X-Empresa-Id` on 54 method + path pairs (37 read, 12 operate, 5 administer) and refuses it (403 `ROL_EMPRESA_INSUFICIENTE`) on every other route. All paths below are relative to `/api/v1`.

- **Auth (28).**
  - Public or pre-session (partial tokens), with the strict rate limit: `POST /auth/registro`, `/auth/login` (`OK`, `2FA_REQUIRED` or `MFA_ENROLLMENT_REQUIRED`), `/auth/verify-mfa`, `/auth/mfa/email-code`, `/auth/mfa/setup`, `/auth/mfa/enable`, `/auth/password/forgot`, `/auth/password/reset`, `/auth/passkeys/login/start`, `/auth/passkeys/login/finish`.
  - Any session: `GET /yo`, `POST /auth/logout`, `GET /auth/sessions`, `POST /auth/sessions/revoke-others`, `POST /auth/sessions/{id}/revoke`, `POST /auth/password/change`, `GET /auth/security/events`, `GET|POST /auth/security/preferences`, `GET|POST /auth/step-up`.
  - Client: `GET /tablero` (vault, investment and live reserve), `POST /auth/step-up/passkey`, `GET /auth/passkeys`, `POST /auth/passkeys/register/start` and `/finish` (step-up), `POST /auth/passkeys/{id}/revoke` (step-up), `GET /auth/recovery-codes`, `POST /auth/recovery-codes/generate` (step-up).
- **KYC (13).** `GET /kyc/expediente`, `POST /kyc/perfil`, `POST /kyc/verificar` (up to 12 MB), `GET|POST /kyc/beneficiarios` (step-up, optimistic `version_base`), `GET|POST /kyc/investor-profile`, `POST /kyc/webhook` (HMAC header `X-Kyc-Firma`), `GET|POST /kyc/empresa` (a company's record: 201 captured, 200 corrected or unchanged), `GET|POST /kyc/empresa/beneficiarios-controladores` and `POST /kyc/empresa/beneficiarios-controladores/{id}/baja` (a company's beneficial owners; step-up).
- **Vault and IFPE (12).**
  - `GET /vault` and `GET /vault/ws` (WebSocket); the vault carries `gold_mg`, `gold_mxn` (at the mid, rounded down to the cent) and `gold_price_per_gram`.
  - `GET /ifpe/cuenta`, `GET /ifpe/movimientos`.
  - `POST /ifpe/transferencias` and `POST /ifpe/retiros` (both with step-up).
  - `POST /ifpe/depositos/simulados` (`MODO_DEMO` only).
  - Gold: `GET /ifpe/oro/cuenta` (balance, value, price, custody fee), `GET /ifpe/oro/movimientos`, `GET /ifpe/oro/cotizacion`, `POST /ifpe/oro/convertir` (`MXN_TO_GOLD`, `GOLD_TO_MXN`, `USD_TO_GOLD`, `GOLD_TO_USD`; step-up to sell gold; the credit the client saw must be exact; idempotent), `POST /ifpe/oro/transferencias` (to another client's vault CLABE, no fee, step-up).
- **Market (16).** `GET /market/assets`, `GET /market/quote/{ticker}`, `POST /market/order` (market, limit, stop or savings plan), `GET /market/orders/pending`, `POST /market/orders/{id}/cancel`, `GET /market/orders/history` (cursor), `GET /market/savings-plans`, `POST /market/savings-plans/{id}/{pause,resume,cancel}`, `GET /market/watchlist`, `POST /market/watchlist/{ticker}/toggle`, `GET|POST /market/alerts`, `POST /market/alerts/{id}/cancel`, `GET /market/corporate-events?scope=ALL|MY_PORTFOLIO`.
- **Wealth (27).**
  - Linked accounts: `GET /wealth/linked-accounts`, `POST /wealth/linked-accounts/link` (step-up, 1-cent SPEI), `POST /wealth/linked-accounts/{id}/retire` (step-up), `POST /wealth/withdraw` (step-up).
  - Documents: `GET /wealth/documentos`, `/wealth/documentos/{id}`, `/wealth/documentos/{id}/pdf` (`X-Document-Digest`).
  - Signed agreements (`0037`): `GET /wealth/contratos`, `/wealth/contratos/{id}`, `/wealth/contratos/{id}/pdf` (`X-Document-Digest`).
  - Tax Center: `GET /wealth/impuestos`, `POST /wealth/impuestos/w8ben`, `GET /wealth/impuestos/export.csv`, `/wealth/impuestos/constancia`, `/wealth/impuestos/constancia.pdf`.
  - SPEI: `GET /wealth/spei/transfers`, `/wealth/spei/transfers/{id}`, `GET|POST /wealth/spei/disputes`, `POST /wealth/spei/missing-deposits` (a lookup; it opens no case).
  - Activity and notifications: `GET /wealth/activity`, `GET /wealth/notifications`, `POST /wealth/notifications/read`.
  - FX: `GET /wealth/fx/quote`, `POST /wealth/fx/convert`.
  - Gold: `GET /wealth/gold/pay-spei/preview` (the gold sold, the excess left in pesos, and the SAT disposition, without writing), `POST /wealth/gold/pay-spei` (step-up; one transaction: the sale at the bid, its tax lot, the withdrawal and the SPEI order).
- **SOFOM (5).** `GET /sofom/tasas` (public), `GET /sofom/posicion`, `POST /sofom/mutuos` (the bridge), `GET /sofom/mutuos/{id}/terminos`, `POST /sofom/mutuos/{id}/liquidar` (the owner, or an operator at maturity).
- **Reserve and audit (13).**
  - Public: `GET /reserva/estado`, `/reserva/cortes/ultimo`, `/reserva/cortes`, `/reserva/cortes/{id}`, `/reserva/cortes/{id}/lingotes` (the bars in custody at that cut, by trust, with the fiduciary's latest attestation; never a vault location), `POST /reserva/verificar`.
  - Operator or auditor: `POST /reserva/cortes`.
  - Client: `GET /reserva/prueba` (cash, position, USD and gold proofs).
  - Operator or auditor: `GET /auditoria/ledger/{ifpe,sofom,mercado,divisas,oro}`.
- **SPEI (8).**
  - Client: `POST /spei/transfer` (third-party payment; off by default; step-up), `GET /spei/transferencias`, `GET /spei/recibidos`.
  - Operator or auditor: `GET /spei/conciliacion`, `GET /spei/en-revision`.
  - Provider, HMAC-signed: `POST /spei/webhook/inbound`, `/spei/webhook/estado`, `/spei/webhook/cep`.
- **Business treasury (7, client).** `GET|POST /empresa/usuarios` (a company invites a registered individual as `ADMIN_TESORERIA`, `OPERADOR_PAGOS` with limits or `AUDITOR_EXTERNO`, step-up; an individual lists its invitations and roles), `POST /empresa/usuarios/{id}/aceptar` and `/rechazar` (the invited individual, from their own session), `POST /empresa/usuarios/{id}/revocar` (the company, step-up; never the legal representative's role), `GET /empresa/actuacion` (acting for a company: the role, what it allows, the limits and what is left today) and `GET /empresa/operaciones` (what each person did for the company).
- **Legal (2, `0037`).** `GET /legal/contratos` (public: the versions in force, full text and SHA-256), `POST /legal/contratos/{codigo}/aceptar` (step-up; the version and its SHA-256; 201, 200 again, 409 `CONTRATO_DESACTUALIZADO`).
- **Operations (25, operator; staff need verified MFA).**
  - SPEI: `POST /operaciones/spei/recibidos/{id}/correccion` and `/anulacion`, `/operaciones/spei/enviados/{id}/reembolso`, `/operaciones/spei/en-revision/{id}/descarte`.
  - Clarifications: `GET /operaciones/spei/aclaraciones`, `GET|POST /operaciones/spei/aclaraciones/{id}`.
  - Deposits and holds: `GET|POST /operaciones/depositos` and `POST /operaciones/depositos/{id}` (entered by hand; another operator approves each one, `0041`), `POST /operaciones/retenciones`.
  - KYC: `GET /operaciones/kyc/pendientes`, `GET /operaciones/kyc/declaraciones-faltantes`, `GET|POST /operaciones/kyc/{cliente_id}`; company records: `GET /operaciones/kyc/empresas/pendientes`, `GET|POST /operaciones/kyc/empresas/{cliente_id}` (the verdict, `VERIFICADA` or `RECHAZADA` with a reason, on the submission reviewed).
  - Loans: `GET|POST /operaciones/creditos`, `POST /operaciones/creditos/{id}/pagos` and `/castigo`.
  - Sessions and capital: `POST /operaciones/usuarios/{id}/revocar-sesiones`, `POST /operaciones/capital`.
  - ISR: `GET /operaciones/isr`, `POST /operaciones/isr/enteros`.
- **AML console (18; `CUMPLIMIENTO`, `AUDITOR` read-only, `OPERADOR` refused).** `GET /aml/resumen`, `GET /aml/alertas`, `GET /aml/alertas/{id}`, `POST /aml/alertas/{id}/resolver`, `POST /aml/alertas/{id}/reporte-uif`, `GET /aml/clientes/{id}`, `POST /aml/clientes/{id}/congelar`, `GET /aml/congelamientos`, `POST /aml/congelamientos/{id}/solicitudes`, `GET /aml/solicitudes`, `POST /aml/solicitudes/{id}/decision`, `GET /aml/notificaciones`, `GET /aml/reglas`, `GET|POST /aml/propuestas`, `POST /aml/propuestas/{id}/decision`, `GET /aml/relevantes`, `GET /aml/bitacora/verificacion`.

### 3.5 The vault channel `GET /api/v1/vault/ws`

- **Authentication.** The session cookie, and subprotocols `["sc.vault.v1", "sesion.<id>"]`; the server echoes only `sc.vault.v1`. The handshake runs the same JWT and session checks as every route, requires `Origin` = `FRONTEND_ORIGIN`, and is capped per client and per task.
- **Server → client:**
  - `vault.snapshot {seq, vault}`: on connect, on resync, on a new reserve cut (same `seq`), on any non-SPEI balance change. A gold-only change sends a snapshot at the same `seq`: the server orders snapshots by `(seq, gold version)`, and the gold version never reaches the browser;
  - `spei.transfer {seq, transfer, balance}`;
  - `notifications.changed {unread}`, which carries no `seq`.
- **`seq` and resync.** `seq` is the account's version column (migration 0012). The client → server message `{"type":"resync"}` is served at most once per second and merged.
- **Liveness and session checks.** The server pings every 25 s. It re-checks the session every 60 s and at JWT expiry (close code 4001); close code 1001 means a restart or 75 s of silence. Reads run as `sc_cliente` under RLS.

---

## 4. Frontend Architecture (`frontend/src/`)

### 4.1 Routes (`app/`, 27 pages)

| Area | Routes |
|---|---|
| Public | `/`: the landing page (*Bóveda de Custodia Patrimonial y Tesorería*) with the **public Proof-of-Reserve ticker** (`ReserveTicker`, live liabilities vs custody from the unauthenticated `GET /reserva/estado`). Public cut history and verification are also served unauthenticated by `GET /reserva/cortes[/{id}]` and `POST /reserva/verificar`. |
| Auth | `/auth/login` (password, TOTP or recovery code, passkey), `/auth/register` (Individual, *persona física*, or Business Treasury, *persona moral*: razón social and a 12-character RFC), `/auth/forgot-password`, `/auth/reset-password` (token in the URL fragment), `/auth/mfa-setup` (enrollment: the emailed code, then a QR code) |
| Client dashboard | `/dashboard` (Vault), `/dashboard/discover`, `/dashboard/asset/[ticker]`, `/dashboard/account`, `/dashboard/invest`, `/dashboard/reserve` (**Solvency Explorer**), `/dashboard/orders`, `/dashboard/calendar`, `/dashboard/activity`, `/dashboard/transfers`, `/dashboard/documents`, `/dashboard/taxes`, `/dashboard/beneficiaries`, `/dashboard/investor-profile`, `/dashboard/security`, `/dashboard/notifications`, `/dashboard/verify` (the 4-step KYC wizard, or a company's record and its three stages: filed, the representative's answer, the KYC desk, with its beneficial owners), `/dashboard/treasury` (Business Treasury: a company's roles with their badges, limits, beneficial owners and delegated activity, or an individual's invitations and roles with *Operate as this company*), `/dashboard/agreements` (`0037`: each agreement's full text checked against its SHA-256, its acceptance behind step-up, and the signed PDF) |
| Staff | `/admin/aml` (compliance console: alerts, client review, freezes, four-eyes approvals, rule proposals, relevant operations, UIF folio, audit-log verification), `/admin/operaciones` (operations console: "KYC & PEP reviews", "Corporate KYC (Personas Morales)" since `0037`, "SPEI clarifications", and the payments entered by hand, which a second operator approves, since `0041`) |

**Shell.** Layouts per area (`app/{dashboard,admin,auth}/layout.tsx`). The tab bar holds Vault, Discover, Account, Invest and Reserve; settings pages sit one level down, and a company's navigation adds Treasury. Acting for a company, a banner names it and the person's role, and the navigation keeps the company's pages: the markets, the SOFOM, the beneficiaries, the investor profile and the notifications page are left out. The design tokens are in `app/globals.css`, with two themes and no switch: "hueso" (paper `#F6F3EC`, ink `#1B1A17`) for the public, access and client pages, set on `<html>`, and "grafito" (`#141516`, light ink `#ECEAE4`) for `/admin/*` only, set by `app/admin/layout.tsx`. The primary action is ink; gold is only for figures of physical gold; corners are square. `lib/theme.test.ts` computes the contrast of both from the stylesheet. Every time on screen is Mexico City's, from `lib/time.ts`; the API and the `dateTime` attributes stay in UTC. The wordmark, the metadata and every PDF page carry "Custody Vault & Treasury" (*Bóveda de Custodia Patrimonial y Tesorería*); nothing calls the platform a bank. There are 124 component files (118 after milestone 2).

### 4.2 State

- **Stores** (Zustand, `store/`):
  - `auth`: the session's id and expiry in `sessionStorage` (the JWT is in an HttpOnly cookie); challenge state kept in memory only; signing in or out also ends acting for a company;
  - `vault`: the `seq`-ordered real-time state;
  - `dashboard`, `market`, `orders`, `savings-plans`, `watchlist`, `price-alerts`, `order-history`, `transfers`, `activity`, `notifications`, `linked-accounts`, `card`, `security`.
  - Most have `node --test` suites, with optimistic actions and rollback.
- **Hooks** (`hooks/`): `use-vault-socket`, `use-vault-data`, `use-dashboard-data`, `use-client-home`, `use-linked-accounts`, `use-session`, `use-idle-sign-out` (inactivity timeout), `use-sign-out-on-401`, `use-aml-feed`, `use-ops-queues`.
- **Acting for a company** (`lib/acting-for.ts`, `0037`): the company this tab acts for, in `sessionStorage`, tied to the person who chose it. While it is set, the API client adds `X-Empresa-Id` to every signed-in call but the person's own session (`/yo`, `/auth/*`), so a call the backend does not make for a company is refused rather than made as the person; `COMPANY_ROUTES` mirrors the backend's table (a unit test reads the Rust file) for the pages to know what a role allows. The vault's WebSocket stays off while acting: it would stream the person's vault.
- **API layer** (`lib/api/{client,endpoints,types}.ts`):
  - typed endpoints that name their session (`X-Sesion-Id`; the cookie carries the token) and decimal strings;
  - `lib/<domain>.ts` validates every payload at runtime against `types/<domain>.ts` (17 contract files; `gold.ts` since milestone 2). `lib/gold.ts` repeats the backend's integer gold arithmetic in `BigInt` and refuses a quote, receipt or preview whose figures do not follow from it; `lib/company.ts` holds the company record's rules (the RFC as `rfc::validar_persona_moral` checks it) and the roles' limits; `lib/beneficial-owners.ts` the beneficial owners' (the CURP's check digit, the declared total); `lib/legal.ts` the agreements'.

### 4.3 Real-time synchronization (`lib/vault-socket.ts` + `store/vault.ts`)

- **Connection.** The socket URL is derived from the API base (http → ws, https → wss). Reconnection backs off from 1 s, doubling to a 30 s cap, scaled by a random 50–100 % jitter. Close code 4001 ends the session with no reconnection.
- **Ordering.** `receive()` applies each message at most once, in `seq` order, and classifies it:

  | Result | Meaning | Effect |
  |---|---|---|
  | `applied` | The next `seq` | State updated |
  | `gap` | Applied, but at least one earlier message never arrived | State marked `stale`; the socket sends `{"type":"resync"}` |
  | `duplicate` | A delta at or below the last `seq`, or an older snapshot | Ignored |
  | `no-baseline` | No snapshot has arrived yet | Not applied |
  | `invalid` | Malformed message | Not applied |

- **Snapshots.** A snapshot at the current `seq` applies; this is how a resync answers and how a new reserve proof arrives.
- **Notifications.** `notifications.changed` updates the bell's counts outside the `seq` order.

### 4.4 Browser-side cryptographic verifiers

- **`lib/merkle-verifier.ts`** independently re-implements `SC-POR-v1` Merkle sum trees:
  - `leaf = SHA256("SC-POR-v1:hoja"‖0x00‖account_id[16]‖balance_u128_be[16]‖salt[32])`, with `posicion` and `divisa` domains carrying the ticker or currency;
  - the gold leaf (`0036`) is `SHA256("SC-POR-v1:oro"‖0x00‖account_id[16]‖milligrams_u128_be[16]‖salt[32])`, keyed by the client's vault, in units of 10⁻⁸ mg; the reference vector is asserted in SQL, Rust and the browser;
  - `node = SHA256("SC-POR-v1:nodo"‖0x01‖L.hash‖L.sum_be‖R.hash‖R.sum_be)`, so each node commits to both children's sums;
  - hashing uses WebCrypto, with a pure-JS SHA-256 fallback outside secure contexts; both are checked against independent vectors.
- **`lib/proof-verdict.ts`** gives the verdict for cash, each position and the USD balance. It requires:
  - the leaf to be the client's own account;
  - each path to turn where the leaf index dictates;
  - the root and total to match the published cut;
  - the authenticated cut to equal the **public copy fetched without credentials**.

  Its issue codes are `ROOT_MISMATCH`, `TOTAL_MISMATCH`, `LEAF_HASH_MISMATCH`, `PATH_SHAPE_MISMATCH`, `WRONG_ACCOUNT`, `RESERVE_SHORT`, `ASSET_ROOT_MISSING`, `CURRENCY_ROOT_MISSING`, `PUBLIC_CUT_MISMATCH` and `PUBLIC_CUT_UNAVAILABLE`, and, for the gold, `GOLD_ROOT_MISSING` and `GOLD_BACKING_SHORT` (a trust holds less gold than it owes, or its bars weigh less than that reserve: it fails for every client). It is surfaced by the Solvency Explorer (`components/reserve/solvency-explorer.tsx`, `leaf-auditor.tsx`, `proof-trace.tsx`).
- **`lib/gold-reserve.ts`** rehashes the public list of bars (`GET /reserva/cortes/{id}/lingotes`) and checks it against the cut (`components/reserve/gold-custody.tsx`):
  - `hash_inventario = SHA256(payload(["SC-POR-v1:lingotes", n, then per bar: fiduciary, trust folio, refiner, serial number, fineness at 1 decimal, fine milligrams at 8 decimals, "CUSTODIA" or "DEMOSTRACION"]))`, where each field is `<UTF-8 byte length>:<value>` and fields are joined with `|`; the bars are in canonical byte order;
  - its issue codes are `HASH_MISMATCH`, `COUNT_MISMATCH`, `WEIGHT_MISMATCH`, `ORDER_INVALID`, `TOTALS_MISMATCH`, `TRUSTS_MISMATCH`, `BARS_SHORT` and `RESERVE_SHORT`;
  - each trust's bars are compared with its fiduciary's latest attestation, which is reported, never failed (it predates the cut), and demo trusts and bars are labelled as such.
- **`lib/legal.ts`** hashes each agreement's text with WebCrypto (the SHA-256 of its UTF-8) and shows it as verified only when it equals the published `hash_contenido` (`components/legal/contract-text.tsx`); the signed PDF's `X-Document-Digest` is read by `lib/pdf.ts`.
- **`lib/investor-profile.ts`** recomputes each `SC-PERFIL-v1` version hash with WebCrypto and checks the chain down to genesis (`profile-seal.tsx`).
- **`lib/pdf.ts`** checks that a server PDF really is a PDF (`%PDF-`) before saving it, and reads its `X-Document-Digest` (the SHA-256 of the document's JSON) for display. The JSON and the reserve-seal Merkle root can be fetched and recomputed independently.
- **Hashes shown for independent checking:**
  - the ledger feed shows each entry's `tx_hash` and its link to the previous entry;
  - the bridge receipt shows the mutuum's SHA-256 terms hash (`hash_terminos`).

### 4.5 Interface language (es-MX)

- The app's texts are a dictionary, `{ en, es? }`, in `frontend/src/lib/i18n/<area>.ts`, read with `t(key, params)`. An entry without `es` shows its English on purpose: its words are reserved (art. 105 LIC, risk 70), or it is an agreement or a sworn statement, and it carries a `[LEGAL_REVIEW]` mark until Legal approves the Spanish.
- PDFs and emails take theirs from `backend/src/plantillas.rs`.
- `lib/i18n.test.ts` keeps the marks and the reserved words honest, and `lib/i18n-layout.test.ts` the spacing around values. `docs/i18n-review-es-mx.csv` is the list for the reviewers.

---

## 5. Security, Compliance & Verification Posture

### 5.1 Authentication hierarchy

| Layer | Who | Mechanism |
|---|---|---|
| Password | All | Argon2 on blocking threads, capped by a semaphore sized to the CPUs. Login allows 5 attempts per 15 min, counted **before** hashing; wrong passwords and codes together lock the account for 15 min after the fifth. A password reset always answers 202 with the same body and sends at most one email a minute. Its token (256 bits, single-use, 30 min) travels in the URL fragment and is stored only as a SHA-256 hash. A reset revokes every session; with TOTP on, it does not lift the lockout. Staff without TOTP yet cannot reset by email. |
| TOTP (RFC 6238, SHA-1, 6 digits, 30 s, ±1 step, never twice) | **Mandatory for staff** (`OPERADOR`, `AUDITOR`, `CUMPLIMIENTO`); optional for clients | A password alone never gives staff a session. The first factor also needs a code emailed to the account (10 min, nothing stored); without an email provider, outside `MODO_DEMO`, 503. A client enrolls behind step-up. Partial tokens (`token_mfa` 5 min, `token_inscripcion` 15 min) use their own audiences and derived keys. Secrets are AES-256-GCM-encrypted with `MFA_CLAVE_CIFRADO`, bound to their owner, and rotatable (`_ANTERIOR`). Only the schema owner can disable an enabled TOTP. Staff without verified MFA get 403 `MFA_REQUERIDO` everywhere. |
| Passkeys (WebAuthn) | Clients only (`SC_SOLO_CLIENTES`) | ES256, EdDSA and RS256 via `ring` and a strict CBOR reader. Each check: the challenge is spent once; the origin is allowed and never cross-origin; the RP-ID hash matches; user presence and verification are set. Attestation is an explicit list: `none` with an empty statement, or `packed` self-attestation with its signature verified; anything else is refused. A non-advancing signature counter is treated as a clone and refused. At most 10 per client, under a random 32-byte user handle. Passkey sign-in counts as two factors. |
| Recovery codes | Clients | Sets of 8, stored hashed and shown once; each works once. They are the fallback for TOTP or a passkey, generated only with one of them enrolled (enrolling the first retires any earlier set); with none left, only the schema owner removes a factor. |
| Sessions | All | Each JWT (HS256; clients 60 min, staff ≤ 30 min) names a `kyc.sesiones` row. Every request (and the WebSocket every 60 s) checks it is not revoked, not expired and inside the inactivity timeout (5, 15, 30 or 60 min). Clients can revoke one device or all others. A password change needs the current password and the code (with only a passkey, the step-up window) and signs out the other sessions. |
| **Step-up** | Client actions that move money or change payees | Requires a 5-minute window on **this** session (`step_up_valido_hasta`, set by the database, capped at session expiry), confirmed with the strongest factor held: passkey > TOTP > recovery code > password (the password only with no strong factor). Required for `/wealth/withdraw`, `/ifpe/retiros`, `/ifpe/transferencias`, `/spei/transfer`, `/ifpe/oro/transferencias`, `/wealth/gold/pay-spei`, selling gold (`/ifpe/oro/convertir`, `GOLD_TO_*`), granting and revoking a treasury role (`POST /empresa/usuarios`, `/empresa/usuarios/{id}/revocar`), registering and removing a beneficial owner, accepting an agreement (`0037`), beneficiaries, CLABE link and retire, passkey register and revoke, TOTP enrollment from a session, and recovery-code generation. `tests/step_up.rs` fails if a new client write route neither requires it nor says why not. Without it: 403 `STEP_UP_REQUERIDO` before any AML rule. The database repeats the rule for beneficiaries, CLABE verifications and retirements, beneficial owners and agreement acceptances. |
| Acting for a company (`0037`) | A person with an `ACTIVO` treasury role in a company that can operate | `X-Empresa-Id` on the person's own session. The route layer admits only the routes used for a company, by what each needs: `ADMIN_TESORERIA` all, `OPERADOR_PAGOS` reading and operating within its limits, `AUDITOR_EXTERNO` reading in `READ ONLY` transactions; anything else is 403 `ROL_EMPRESA_INSUFICIENTE`, without saying whether the company exists. The person's step-up, second factor and sessions apply. With the person in `sc.actor_empresa`, the database checks the role and the limits on every ledger movement and administrative write, and records each in `kyc.operaciones_empresa`. |
| Authorization | Roles `CLIENTE`, `OPERADOR`, `AUDITOR`, `CUMPLIMIENTO` | Operators have **no AML access**: route guards refuse them, and every `sc_aml` function re-checks the caller's role (auditors read only). Client-serving roles (`sc_cliente`, `sc_auditor`) have no grants on `aml`. Unfreezing, releasing AML holds and changing rules need a **second officer**, enforced by the database. |

Every sign-in, failure, lockout, enrollment, step-up, passkey or code change and designation is appended, with IP and device, to the immutable `kyc.eventos_autenticacion`.

### 5.2 Anti-tipping-off, layer by layer

- **Database.**
  - `ifpe.nota_neutral` refuses any client-facing clarification note or KYC rejection reason that names AML, PLD, UIF, PEP, alerts, compliance, suspicion, freezes, restrictions, monitoring, laundering, illicit funds, terrorism, sanctions, OFAC or the blocked-persons list. It covers Spanish and English, accents and case (0032/0033; 422 `ACLARACION_NOTA` and `KYC_MOTIVO`). Since `0036` it also checks the KYC desk's reason for rejecting a company record.
  - A freeze, a lift or a risk change does not touch the client-visible `actualizado_en`.
  - Operator holds are indistinguishable from AML holds (`ret:<id>` and `lib:<id>`, neutral concepts).
  - `sc_cliente` and `sc_auditor` cannot read `aml`.
- **API.**
  - A frozen client gets one constant response for every blocked operation (422 `OPERACION_NO_DISPONIBLE`, the same bytes whatever the reason). Their account still reads `"estado": "ACTIVA"`.
  - `/yo`, `/tablero` and `/auth/registro` omit the risk tier and PEP flag.
  - Senders to a frozen client see a normal success.
  - The step-up guard runs before AML, so a restricted client hears what anyone hears.
  - Linking a CLABE starts normally for a client under review.
  - SPEI reads never carry a return cause or internal reason.
  - Watchlist and alerts never refuse a frozen account.
  - Gold (`0036`): a frozen client's sale, transfer or pay-with-gold gets the same constant refusal, and the gold ledger itself refuses the debit; receiving gold still works. The custody fee skips a frozen vault without a trace on the client's side: the month is charged after the lift. A company's record and roles carry no AML wording, and the KYC desk's reason passes `ifpe.nota_neutral`.
- **UI and PDFs.**
  - A hold reads only "Funds on hold (still fully backed)"; the card uses "Lock", never "freeze".
  - The operations console checks texts as they are typed (`TIPPING_OFF_TERMS` in `lib/operations.ts`).
  - Unit tests scan client copy.
  - The AML e2e asserts that no client screen, statement PDF, Constancia, tax summary, W-8BEN or CSV matches `TIP_OFF = /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/gi`, and that client JSON never matches `/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i`.

### 5.3 Platform controls

- **Network.**
  - The database sits in private subnets with no route out (AWS) or on an internal `data` network (single host).
  - There is **no inbound administrative port**: DBAs use SSM Session Manager port forwarding to a bastion with no ingress, no key pair and no sshd.
  - Backend egress is limited to `backend_egress_cidrs`, which is empty by default. STP, the email provider and the price relay are its only outbound HTTPS destinations; the client offers no HTTP proxy setting.
  - The edge runs TLS 1.3, HSTS and a strict CSP, behind WAF or nginx rate limits.
- **Containers.** Distroless, non-root (uid 65532), read-only root filesystem, all capabilities dropped. On AWS there is no task role and no public IP.
- **Secrets.** No secret is in code, images or plain environment variables: AWS Secrets Manager with customer KMS keys, or Docker secrets files (0400) read through `NAME_FILE`. That includes the STP key, its passphrase and certificate, the email API key and the price relay's key (`enable_stp`, `enable_email_provider`, `enable_price_oracle`); `app_environment` refuses their names.
- **Supply chain.**
  - `cargo audit` denies vulnerable, unsound and yanked crates, with no exceptions in force: `RUSTSEC-2026-0459` and `RUSTSEC-2023-0071` went away with the upgrade to `sqlx 0.9.1` (PR #122). Trivy has none either: `CVE-2025-68121` went away with the recompiled `gosu` (`deploy/postgres/Dockerfile`). `cargo audit` also reports one warning the policy allows: `chrono` is unmaintained (RUSTSEC-2026-0543).
  - `npm audit` has no runtime exceptions.
  - Both run inside each Dockerfile's `audit` stage with `AUDIT_EPOCH`.
  - Trivy scans images, lockfiles, IaC and third-party images; actionlint, shellcheck, hadolint and tflint also run.

### 5.4 Final test matrix (at `7346420`; milestone 3's, 2's and 1's counts in brackets)

| Suite | Count | Where |
|---|---|---|
| SQL invariant suites | **32** files [31; 30] (0001, 0006–0013, 0015–0037), each run on an empty, freshly migrated database and rolled back; `0035_stp_cep_rfc.sql` has 55 checks, `0036_fideicomiso_oro_y_b2b.sql` 270, and the new `0037_b2b_rbac_oraculo_y_contratos.sql` 126 assertions | `tests/db/*.sql`; CI matrix `sql-suites` |
| Rust tests | **796** [735; 718; 671]: 343 unit tests in `src/` and 453 integration tests in 47 files under `backend/tests/`; `tests/oraculo.rs` and `tests/contratos.rs` are new, and `tests/empresa.rs` has each role acting for a company | `cargo test` (fmt and clippy gated) |
| Frontend unit tests | **609** [576; 564; 526] in 66 files (`lib/`, `store/`, `components/onboarding/`); `lib/acting-for` (its route table read from the Rust file), `lib/beneficial-owners` and `lib/legal` are new | `npm test` (`node --test`), plus lint, typecheck and build |
| Smoke e2e | **572** [576; 567; 523] checks: sign-up → KYC → deposit → investment → Proof of Reserve → Discover → trading → … → linking a CLABE → allocated gold (buy, sell, pay MXN by SPEI with gold, the gold leaf and the trust's bars in a new cut, the Tax Center's gold and CSV) → Business Treasury (a persona moral's record and its beneficial owner, its representative's acceptance, the desk's verdict, a role granted and revoked behind step-up, then the representative acting for the company: an agreement accepted with its signed PDF, every call of that tab carrying `X-Empresa-Id` but the person's own session) | `frontend/e2e/smoke.mjs`; Playwright 1.56.1 in CI, 1.63.0 in this branch's local run |
| Route A e2e | **42** checks, with the prototype modules off, as it ships: a deposit, gold bought, a stale and a missing price, a reserve proof, the session cookie, the script policy, and no page, route or call of the modules that are off | `frontend/e2e/ruta-a.mjs` |
| AML e2e | **234** [216; 212; 212] checks: structuring → freeze → four-eyes unfreeze → roles → operator KYC and PEP, a company verified from the Corporate KYC tab, and clarifications → no tipping off → contract probes and audit-log verification | `frontend/e2e/aml.mjs` against `e2e/aml-stack.sh` |

The end-to-end stack runs with `MODO_DEMO`, so the end-to-end suites exercise the simulated gateway and mailbox, the simulated gold price and the demo trust and its bars. The STP gateway and the email provider are covered by the Rust tests: `src/spei/stp.rs`, `tests/https.rs` (mutual TLS against a local server with a test PKI, and a simulated STP that checks each RSA signature), `src/auth/correo.rs`, `tests/correo.rs` and `tests/vinculacion.rs`. `tests/oro.rs` covers what the demo cannot reach: demo trusts and bars refused outside `MODO_DEMO`, real bars, and the operator's halt on quotes already issued. The demo stack has no price oracle either: `tests/oraculo.rs` and `tests/https.rs` cover it, and `tests/contratos.rs` the agreements outside `MODO_DEMO`. CI runs on pull requests and on `main`; the pull request for this branch runs it.

The final commits for PR #45:
- `1cd5db3`: serde 1.0.230 in the three StrawberrySwap lockfiles; `cargo audit` had denied yanked 1.0.229.
- `2d3f465`: the smoke waits up to 5 s for the CLABE field's focus instead of reading it once, and AML links a CLABE of its own, so a cut-off smoke cannot cascade into AML.

PR #45's local validation ran on a fresh stack with Playwright 1.56.1: smoke 523/523 and AML 212/212. Milestone 2's ran on a fresh stack with Playwright 1.63.0: smoke 567/567 and AML 212/212. Milestone 3's ran with Playwright 1.63.0 on fresh stacks: smoke 576/576, then AML 216/216 on a stack of its own.

---

## 6. Current Boundaries, Residual Risks & Production Blockers

### 6.1 Launch blockers (`DEPLOYMENT.md` §9 and §12)

| # | Blocker | State today | To close |
|---|---|---|---|
| 1 | **Closed in code:** password-reset email | `CorreoHttp` sends the link over HTTPS (Resend's contract); without `CORREO_*`, 503 `CORREO_NO_DISPONIBLE` | Configure a provider that meets the residency requirement, verify the sending domain, send the go-live test (`DEPLOYMENT.md` §10.10) |
| 23 | **Closed in code** (`0037`): the agreements' full texts and a signed copy | Each version's full text, immutable with the SHA-256 the database computes, read in full and accepted behind step-up (IP, browser and session recorded), with a deterministic signed PDF; outside `MODO_DEMO` nothing is listed until legal's texts are published | Legal delivers the texts and the schema owner publishes them (`DEPLOYMENT.md` §10.14) |
| 57 | **Closed in code:** the SPEI participant | `PasarelaStp`: RSA-signed `registraOrden` and `consultaOrden` over mutual TLS, the 34 states mapped conservatively; the CEP through the signed webhooks from the institution's relay (60); without `STP_*`, 503 | Certify on STP's test environment, configure production, build the relay; keep third-party payments off until the treasury approves them (`DEPLOYMENT.md` §10.9) |
| 25 | **Before the market trades for real:** no custody attestation. **Closed in code for the allocated gold** (`0036`) | Positions are committed in each cut, but the underlying assets are not attested. The gold is: each cut commits the gold accounts in their own tree and publishes the numbered bars in custody per trust (serial, refiner, fineness, fine weight, trust folio) with an inventory hash the browser recomputes, and the fiduciary's latest attestation | Market: publish a custodian attestation per asset and compare it with each root's total. Gold: sign the trust, register the real bars and load each attestation (62) |
| 61 | **Closed in code** (`0037`): the gold price | The price oracle writes the gold price and the USD rate as `ORACULO` through `sc_oraculo`, checked in Rust and again in the database; outside `MODO_DEMO`, without the relay, nothing quotes (503) | Run the relay with its market data provider under contract, and configure `ORACULO_*` (`DEPLOYMENT.md` §10.13) |
| 62 | **Before allocated gold is offered for real:** the trust | Only demo trusts exist. The Vault's gold card still describes the trust; legal decides whether it may before the trust is signed | Sign the irrevocable administration and custody trust with a fiduciary institution and register its bars (`DEPLOYMENT.md` §10.11) |

### 6.2 Open residual risks (by theme)

- **Identity and authentication:**
  - staff MFA is TOTP-only: the database refuses staff passkeys until a migration allows them; a client's TOTP device is moved by support (2);
  - the first enrollment trusts whoever holds the password **and** the account's email (3, closed in code); for a client with no factor yet the mailbox alone is enough, since it also resets the password;
  - step-up falls back to the password only for clients with no strong factor, never for one who has it (35);
  - withdrawals do not record their session, so only the backend checks their step-up window (36);
  - passkeys carry no vendor-verified attestation: only `none` and verified self-attestation are accepted (47);
  - losing every passkey and code needs the schema owner: there is no reviewed recovery in the app (48);
  - Safari's tap rule is covered by tests that simulate it, not yet by a real iPhone or Mac (49);
  - devices and IPs are self-reported (27).
- **Data and infrastructure:**
  - pgaudit is configured on AWS and opt-in on a single host; on AWS it takes effect only after a reboot and the DBA's commands (4);
  - single host: no high availability; egress firewall by address; database TLS is opt-in; default nginx uid; bounded upload tmpfs (5–7, 13, 14);
  - Fargate cannot set `no-new-privileges` (8);
  - the ALB cannot add Referrer-Policy, Permissions-Policy, COOP or CORP headers (9);
  - RDS Proxy pinning (10);
  - migrations run with a 30 s `statement_timeout` (11);
  - findings in third-party images (12);
  - the pages' policy keeps `'unsafe-inline'` styles; app and API must share a site for the session cookie (17);
  - CI writes an SBOM and provenance for its images and signs them on `main`, but the images that run are still built by hand, without either (18);
  - the account-admin SSM gap (19);
  - per-process rate limits by default: one Redis or Valkey for every task is built and off (20);
  - RLS keyed on a transaction-local setting: tests prove it never outlives its transaction, but SQL injection inside one could still rewrite it (21);
  - no `cargo audit` exceptions since sqlx 0.9; six moderate npm findings remain in lint tooling (22);
  - unbounded `kyc.sesiones` retention (26);
  - `terraform plan` and `apply` never ran: no AWS credentials, though the code passes `validate`, checkov, Trivy and tflint;
  - on AWS the backend's egress opens 443 only, so STP's test environment (port 7024) is reached from a single-host staging.
- **Product and operations:**
  - statements are derived on every read: a month reads its own rows, and sums everything before it (28);
  - no market calendar for savings plans (37);
  - no Web Push, and plan and corporate-event notices are in-app only (38, 40); changes of beneficiaries are emailed too, while changes of linked accounts are emailed but not in the notification center (30);
  - missed plan periods leave no skipped record (39);
  - prices are not streamed (41);
  - full-history scans in the order history and the alert pass (42), and the first read of the activity totals in each process (52);
  - the backend checks a CEP against its order but has nowhere to fetch one (43); the cents' CEP comes through the institution's relay, which also forwards STP's notifications (60);
  - clarification notes and rejection reasons are free text: disguised words are refused, a paraphrase is not (44);
  - the 45-day reminders keep no record of what was sent (45);
  - a deposit that never arrived can be looked up, but no case can be opened (46);
  - the corporate calendar is kept by hand (54);
  - a namesake still links where the bank reports no RFC or CURP on the CEP (58, otherwise closed by `0035`);
  - the operating account's cents are reconciled outside the ledger (59).
- **Tax and legal:**
  - PDFs are unsigned and nothing is a CFDI: PAdES and e.firma are needed (29);
  - the tax treatment of synthetic instruments is provisional (32);
  - the Constancia is a preview with no PAC and no real-interest computation from the INPC (33);
  - the W-8BEN is not transmitted, and its e-signature has not been reviewed by US counsel (34);
  - FX gains are not in the Tax Center (55);
  - the yearly ISR rate must be loaded from each published LIF (§10.8). It is not assumed for 2027: payment answers `ISR_TASA_NO_PUBLICADA` until it is loaded.
- **Allocated gold, prices and Business Treasury (`0036`, `0037`):**
  - the price relay is in the repository (`services/price-relay/`), with no market data provider chosen yet, so it does not run; the database refuses stale, incoherent and jumping observations, not a wrong price within 10 % of the last (71). The relay can compare two providers, once there are two;
  - trusts, bars and fiduciary attestations are registered by the schema owner; the console only checks them and writes the SQL, which is the only SQL to run; the demo trust is not real (62);
  - an operation uses one trust: with several, a sale larger than any one trust is refused even if the sum covers it (63);
  - no physical delivery: neither the API nor the console deposits or redeems bars for a client (64);
  - the gold's tax lots give the nominal result only: no inflation adjustment, no withholding, no CFDI (65);
  - the custody fee (40 bp a year) is a commercial parameter; a frozen vault's months wait, and what the balance cannot cover is waived (66);
  - people act for a company from their own sign-in with their role and limits, but a payment needs no second person, and the company's own sign-in keeps every right; while acting, opening a clarification or marking notifications read is refused (67);
  - the company record has its beneficial owners and a console tab, but no documents (the deed, the power of attorney and each owner's ID are typed references), and no route to change the representative after verification (68);
  - operating does not yet require accepting a new version of an agreement (72).
- **Compliance:**
  - clients verified before 0017 have no declarations on file: they are flagged and listed, but cannot add them yet (24);
  - the investor profile gates nothing yet (50);
  - `SC-PERFIL-v1` is not approved by compliance (51);
  - **USD custody has no Banco de México authorization** (53; closed in production); its rate now comes from the price oracle (`0037`);
  - gold is screened as pesos (`COMPRA_ORO`, `ORO_ENVIADO`, `ORO_RECIBIDO`), with no treatment of precious metals under the LFPIORPI (69);
  - the platform's wording after the rebrand awaits a legal review against LIC art. 105, which also covers words other than "banco" (70).

**Closed:** 31 (ISR withholding, 0033), 56 (the complete client-text rule, 0033), 1 (transactional email), 57 (the STP gateway), 58 where the bank reports the RFC or CURP (0035), 25 in code for the allocated gold (0036), and in code 23 (the agreements) and 61 (the gold price) with the rate feed of 53 (0037).

### 6.3 External and legal prerequisites before operating with real money

- **Licensing** (`docs/FRONTEND_ROADMAP.md`, "Licensing scope"; to be confirmed by legal):
  - The platform is an IFPE (e-money, SPEI) plus a SOFOM.
  - Trading, options and margin need a securities intermediary: a casa de bolsa license or a partner broker.
  - The Ley Fintech bars an IFPE from paying interest on e-money, so any yield needs a permitted structure (a SOFOM contract, a fund, or a banking licence).
  - Foreign-currency operations need Banco de México's authorization (53).
  - Allocated gold (`0036`) needs a legal review: whether the IFPE may offer it, the trust structure that keeps the bars outside the institution's balance sheet and estate, and the LFPIORPI's rules for precious metals (69).
- **Provider contracts** (§2.2):
  - the SPEI participant (STP): the company, its signing key and certificate, address ranges, and the relay that forwards its notifications and each cent's CEP signed with HMAC;
  - a certified biometric KYC provider;
  - an email provider, with a sending domain verified by SPF, DKIM and DMARC;
  - a market data provider for XAU/USD, USD/MXN and XAU/MXN (Banxico FIX, a liquidity provider or a published fixing) behind the institution's price relay (71);
  - a fiduciary institution for the irrevocable administration and custody trust, and the vault operator and insurer behind its bars;
  - a PAC for CFDI;
  - custodians for attestations;
  - an e.firma or qualified seal.
- **Institution data and accounts:**
  - the CLABE prefix;
  - the reserve custody account (100 % IFPE);
  - the SOFOM cash account;
  - the SPEI operating account for the 1-cent checks;
  - the compliance contact;
  - the domain with a CAA record.
- **People and governance** (§2.1):
  - at least **two** compliance officers (four-eyes);
  - segregation of the infrastructure administrator, DBA custodian, release manager, operators and officers;
  - a second approver on every production change;
  - initial staff credentials delivered out of band.
- **Sign-offs:**
  - compliance's mapping of the §11 controls to the specific provisions ("not legal advice");
  - approved client-text templates;
  - `SC-PERFIL-v1`;
  - a tax opinion on the instruments, and on gold dispositions (65);
  - a legal review of the brand and its wording under LIC art. 105 (70);
  - compliance's procedure for a company's beneficial owners and its documents (68);
  - legal's full texts of the agreements (23), and which of them gate which operations (72);
  - US counsel on the W-8BEN;
  - a restore drill and the go-live checklist in §9.
