# Deployment and operations

How Synthetic Capital is provisioned, released, migrated and run in production. It is
written for the infrastructure, security, DBA and compliance staff who operate the
platform, and for the auditors who review how it is operated.

- **Two topologies, the same images.** The AWS reference architecture (`terraform/`) is
  the production target. A single hardened host (`docker-compose.yml`) serves staging,
  pilots, disaster-recovery drills and on-premises sites.
- **Status of this document.** Everything in it was exercised during the change that
  introduced it, except where it says otherwise. Appendix C lists what was tested and
  how. `terraform plan` and `apply` were not run (no AWS credentials). The Terraform
  code passes `validate`, checkov, Trivy and tflint.
- **Not legal advice.** Section 11 maps controls to CNBV, ISO/IEC 27001 and SOC 2
  expectations to help the compliance team. The compliance team and the auditors must
  validate it.

Contents:
1. [Topologies and security invariants](#1-topologies-and-security-invariants)
2. [Prerequisites](#2-prerequisites)
3. [Release artifacts and CI gates](#3-release-artifacts-and-ci-gates)
4. [First deployment on AWS](#4-first-deployment-on-aws), including
   [4.1 Initial DBA Bootstrap & Admin Creation](#41-initial-dba-bootstrap--admin-creation)
5. [First deployment on a single host](#5-first-deployment-on-a-single-host)
6. [Database migrations](#6-database-migrations)
7. [DNS and TLS](#7-dns-and-tls)
8. [Secrets and rotation](#8-secrets-and-rotation)
9. [Production launch checklist](#9-production-launch-checklist)
10. [Operations](#10-operations)
11. [Compliance mapping](#11-compliance-mapping)
12. [Residual risks and open items](#12-residual-risks-and-open-items)
- Appendices: [A. Configuration reference](#appendix-a-configuration-reference),
  [B. Version pins outside Dependabot](#appendix-b-version-pins-outside-dependabot),
  [C. Verification evidence](#appendix-c-verification-evidence)

---

## 1. Topologies and security invariants

### 1.1 AWS reference architecture (production)

```
internet -> WAF -> ALB (public subnets, TLS 1.3 only, HTTP -> HTTPS)
                    |- /api/*, /salud -> backend   (ECS Fargate, app subnets, :8080)
                    `- everything else -> frontend  (ECS Fargate, app subnets, :3000)
backend -> RDS Proxy (TLS) -> RDS PostgreSQL 16, Multi-AZ   (data subnets, no route out)
migrate (one-off ECS task) -> RDS instance directly, as the schema owner
DBA -> Session Manager port forwarding -> bastion (app subnet, no inbound) -> RDS instance
```

`terraform/README.md` documents every resource, input and output. Key properties:

- **Database.** The data subnets have only the local route. The database security group
  accepts 5432 only from the RDS Proxy, the migrate task and the DBA bastion.
- **Administrative access.** No inbound port anywhere: the DBA reaches the database
  through Session Manager port forwarding (§4.1).
- **Encryption.** Customer-managed KMS keys (yearly rotation) encrypt RDS, Performance
  Insights, the log groups, ECR and Secrets Manager.
- **Backups.** 35-day automated backups with point-in-time recovery, deletion protection
  and a final snapshot.
- **Containers.** No public IP and no task role, so the containers get no AWS
  credentials. Read-only root filesystem, uid 65532, all capabilities dropped.
- **Egress.** The backend reaches only `backend_egress_cidrs` (the provider APIs). The
  default is empty, meaning no internet egress at all.

### 1.2 Single hardened host (docker compose)

```
internet -> host 80/443 (UFW, fail2ban) -> nginx (edge network)
              web network (internal):    nginx -> frontend:3000
              api network (internal):    nginx -> backend:8080
              data network (internal):   backend, migrate -> db:5432
              egress network (internal by default): backend -> provider APIs (§5.11)
```

- **Published ports.** Only nginx publishes ports (80 and 443). The database publishes
  none and sits only on the internal `data` network, together with the backend and the
  one-shot migrate job.
- **Frontend.** The Next.js server never calls the API itself: the browser does, through
  nginx. So the frontend shares a network only with nginx, and a compromised frontend
  cannot reach the backend or the database.
- **Egress.** The backend has no internet access until a provider is integrated (§5.11),
  the same default as `backend_egress_cidrs` on AWS.
- **Limits.** One host means no high availability. A deploy recreates the backend, which
  gives about 1–2 s of `503 REINTENTAR` (the frontend translates it and the user
  retries). Recovery point: the last backup (§5.9). The AWS path has point-in-time
  recovery.
- **Data at rest.** Docker does not encrypt volumes. The host must keep `/var/lib/docker`
  and the backup staging area on an encrypted block device (LUKS, or an encrypted cloud
  volume).

### 1.3 Security invariants and where they are enforced

| Invariant | AWS | Single host | Verified by |
|---|---|---|---|
| The database has no direct internet access; only the backend (and the one-shot migrate job) reach it | Data subnets without a route out; security group matrix; NACL; the DBA bastion is the one administrative path (no inbound rule, Session Manager only) | No published port; internal `data` network shared only with backend and migrate | §5.7 isolation checks; Appendix C |
| No inbound administrative port (SSH, 5432) | DBA access only through Session Manager port forwarding: bastion without ingress rule, public address, key pair or sshd; `dba-tunnel` policy refuses shell sessions | SSH hardened by `hardening.sh` (keys only) | `terraform/bastion.tf`; Appendix C |
| Services reach only what they need | Security groups per service; backend egress limited to `backend_egress_cidrs` (default none) | Separate internal networks per path (`web`, `api`, `data`); backend egress internal by default, then restricted on the host (§5.11) | Appendix C |
| Staff authenticate with two factors; TOTP secrets never in clear | Same code on both: two-step verification (TOTP) is mandatory for `OPERADOR`, `AUDITOR` and `CUMPLIMIENTO` and re-checked on every request; secrets encrypted with `MFA_CLAVE_CIFRADO` (Secrets Manager) | Same; key in `secrets/mfa_encryption_key` | `tests/mfa.rs`, `tests/db/0010_auth_mfa.sql`, AML e2e (Appendix C) |
| A client's reads return only that client's rows, even if the query is wrong | Same code on both: role `sc_cliente` (SELECT only) and RESTRICTIVE RLS policies keyed to `sc.cliente_actual` on users, accounts, movements, SPEI and SOFOM tables (migration `0011`) | Same | `tests/rls.rs`, `tests/db/0011_rls_por_cliente.sql` |
| A client's live vault channel carries only that client's data, and only while the session is valid | Same code on both: the WebSocket handshake runs the same JWT and database checks as every route (token as a subprotocol entry, never echoed), requires `Origin` = `FRONTEND_ORIGIN`, sits in the `API` rate-limit group and is capped per client and per task; the session is re-checked every 60 s and at JWT expiry (close 4001); reads run as `sc_cliente` under RLS | Same, plus nginx's dedicated location (`limit_conn` 20 per IP) | `tests/boveda.rs`, `tests/db/0012_boveda_tiempo_real.sql` |
| A market order moves exactly the cash it records, at the catalog's price, for a client allowed to trade | Same code on both: one transaction under `sc_mercado` (in the IFPE ledger it may write only the market's four movement types, and only `saldo_disponible`, `saldo_comprometido` and the reserve). Each order is paired with its IFPE movement in the same transaction (deferred triggers). The database checks each order against the catalog price, the asset's increment, the maximal quantity, the cent-rounded amount, the position and the average cost; positions must replay their hash-chained ledger on commit. KYC is enforced by RLS. A buy is an AML channel with the freeze guard, and frozen clients cannot sell. Simulated prices are listed, quoted and traded only with `MODO_DEMO` | Same | `tests/mercado.rs`, `tests/db/0013_mercado_valores.sql` |
| A pending limit or stop order's cash or units cannot be spent twice, and holding them never breaks the 100 % reserve | Same code on both: a buy's cash moves to `saldo_comprometido` by a hash-chained IFPE movement (`COMPROMISO_ORDEN`, back by `LIBERACION_ORDEN`) inside the account, never out of custody; a sell's units to `cantidad_comprometida`, which market sales cannot sell. At COMMIT the database requires held cash and units to equal the pending orders, every hold and release to be paired with its order, held cash to replay from the ledger, and each fill to meet its order's limit or stop and sell exactly its held units. Liabilities, Merkle leaves and the reserve cut count held cash. Terms are immutable; `sc_mercado` may only close an order | Same | `tests/ordenes_avanzadas.rs`, `tests/db/0015_ordenes_avanzadas.sql` |
| Money leaves the vault only to a bank account in the client's own name (AML whitelist), and the check never discloses an AML hold | Same code on both: every own-account withdrawal goes only to an active linked account (`ifpe.cuentas_vinculadas`) whose holder is the client's KYC name, never a CLABE of ours and active for one client only. The order records its account, and a trigger re-checks it (client, state, CLABE, holder). The whitelist runs after the AML evaluation, so a frozen client gets the neutral refusal. Linked accounts are never deleted, only retired; clients read only their own. Since migration `0034` an account is linked only on the bank's word: a 1-cent SPEI transfer from the institution's operating account to the CLABE, and the database links it only from a `VERIFICADA` verification of the same client and CLABE whose CEP holder is the client's KYC name (`ifpe.titular_coincide`, `0016`'s rule) and, since migration `0035`, whose RFC or CURP, when the bank reports one, is the client's (`ifpe.rfc_curp_coincide`, the same rule in the backend, which must agree: a namesake is refused), at most 3 accounts and 5 verifications in 24 hours per client; a demo account only with `MODO_DEMO`, and no withdrawal to one without it (§6.2, §6.3). Payments to someone else's account (`/api/v1/spei/transfer`) are refused unless `SPEI_TRANSFERENCIAS_TERCEROS=true` | Same | `tests/patrimonio.rs`, `tests/vinculacion.rs`, `tests/db/0016_cuentas_vinculadas.sql`, `tests/db/0034_verificacion_clabe.sql`, `tests/db/0035_stp_cep_rfc.sql` |
| A client is verified only with the declarations AML/CFT rules ask for and the agreements in force, and a declared politically exposed person only by a person | Same code on both: the database refuses a KYC submission without occupation, source of funds and the PEP answer, or without the agreements' version in force (`kyc.parametros.contratos_version`); it stamps the acceptance time itself and freezes the answers with the identity. It refuses `VERIFICADO` for a declared PEP unless an operator decides, and then marks the client PEP with risk `ALTO`. The reason an operator gives for a rejection, which the client reads, must be neutral: the database refuses one that names AML, compliance, a freeze, an alert, a suspicion or a risk (migration `0032`) | Same | `tests/kyc.rs`, `tests/db/0017_kyc_declaraciones.sql`, `tests/db/0032_consola_operaciones.sql`, AML e2e (Appendix C) |
| Every open market position is in the published reserve cut, and a cut cannot omit or alter one | Same code on both: one Merkle sum tree per asset in each cut (migration `0018`). At commit, in the cut's own snapshot, the database requires the position leaves to be exactly the live open positions, one declared tree per asset and none extra, contiguous indices, the declared counts and sums, every leaf hash recomputed in SQL, the market ledger anchor equal to its head and never moving back, and each cash leaf's breakdown equal to its account. Trees and leaves are immutable; the backend rebuilds every root when it loads a cut | Same | `tests/reserva.rs`, `tests/db/0018_reserva_posiciones.sql` |
| A session stops working the moment it is signed out, revoked or left idle, and changing the password needs the current one (and the code) | Same code on both: every access token names its row in `kyc.sesiones` (migration `0019`), and every request (and the vault channel every 60 s) checks that row is not revoked, not expired and used within the client's inactivity timeout; a token without a row is refused. Revocations are final and the rows immutable apart from last use. A password change counts toward the sign-in lockout before anything is verified, needs the TOTP code when two-step verification is on, and signs out every other session; the session that exhausts the tries is signed out. Every sign-in, failure, lockout, revocation and change goes to the append-only `kyc.eventos_autenticacion`. Clients read their own sessions and log under RLS and write nothing directly | Same | `tests/sesiones.rs`, `tests/db/0019_sesiones_seguridad.sql`, smoke e2e (Appendix C) |
| A client's legal beneficiaries add up to exactly 100 %, and every change is an immutable, chained version in the client's security log | Same code on both: each save is a new version in `kyc.designaciones_beneficiarios` (migration `0020`) whose version, time and hash (SC-BENEF-v1, chained to the previous one) the database sets. At commit it requires 0 to 5 beneficiaries in positions 1..n with positive shares in hundredths summing to exactly 100 % (or none), none the holder or repeated, and the hash to cover exactly what was stored; only a `VERIFICADO` client designates; rows are immutable. A trigger writes `BENEFICIARIOS_DESIGNADOS` to the append-only `kyc.eventos_autenticacion` in the same transaction, and `sc_kyc` may write no other event. The backend recomputes the chain on every read. Clients read their own versions under RLS and write nothing directly | Same | `tests/beneficiarios.rs`, `tests/db/0020_beneficiarios.sql`, smoke e2e (Appendix C) |
| Statements and trade confirmations show only what the ledgers hold | Same code on both: `GET /api/v1/wealth/documentos` derives every document on read, in one `REPEATABLE READ` snapshot as `sc_cliente` under RLS, from `mercado.ordenes` and the IFPE ledger; nothing is stored, so nothing can drift. A confirmation's reference is its order's hash in the market ledger; a statement's is the SHA-256 of its content (SC-EDC-v1). The reserve seal is the first published cut whose anchors cover the document. Funds on hold appear only in the closing breakdown, with the neutral copy | Same | `tests/documentos.rs`, smoke and AML e2e (Appendix C) |
| A W-8BEN is only what the verified file says, signed by its holder, and every certification is an immutable, chained version in the client's security log; a year's tax rates never change once published | Same code on both: each certification is a new version in `kyc.formularios_w8ben` (migration `0021`). The database copies Part I from the verified KYC file, requires the three Part III statements and a signature equal to the legal name (normalized with ICU), sets the version, signing time, validity (December 31 of the third year after signing) and hash (SC-W8BEN-v1, chained), refuses unverified clients, businesses, US persons and non-residents, and writes `W8BEN_CERTIFICADO` to the append-only security log in the same transaction (`sc_kyc` may write only that and the 0020 event). Rows are immutable; the backend recomputes the chain on every read. `kyc.parametros_fiscales` holds one immutable row per fiscal year. The tax summary and the CSV are derived on read from the ledgers, as `sc_cliente` under RLS | Same | `tests/impuestos.rs`, `tests/db/0021_centro_fiscal.sql`, smoke e2e (Appendix C) |
| No request field outside the API contract is accepted | Same code on both: `deny_unknown_fields` on every body and query type (400 `VALIDACION`) | Same | `tests/entrada.rs` (source scan and HTTP) |
| Money leaves an account, its beneficiaries change, and the accounts it can withdraw to change, only from a session that confirmed a credential in the last five minutes | Same code on both: `/wealth/withdraw`, `/ifpe/retiros`, `/ifpe/transferencias`, `/spei/transfer`, saving the beneficiaries, and linking or unlinking a bank account (`/wealth/linked-accounts/link`, `/wealth/linked-accounts/{id}/retire`) answer 403 `STEP_UP_REQUERIDO` without a step-up window on the request's own session, before touching anything (migration `0022`). `POST /auth/step-up` checks the strongest credential the client has (migration `0027`): a passkey, else the authenticator code, a recovery code as their fallback, the password only without either; codes and passwords count in the sign-in lockout before verifying; the try that locks the account closes the session; a code works once. The window (`kyc.sesiones.step_up_valido_hasta`) is set only by the database (now + 5 minutes, never past the session's expiry, only on a live session), and each one opened is written to the append-only security log by a trigger, with the request's IP and device. The database refuses a beneficiary designation, a CLABE verification or a linked account's retirement whose session has no open window (migration `0034` for the last two) | Same | `tests/step_up.rs`, `tests/vinculacion.rs`, `tests/db/0022_verificacion_reforzada.sql`, `tests/db/0034_verificacion_clabe.sql`, smoke and AML e2e (Appendix C) |
| A savings plan buys only on its own calendar, through every check of a market order, and its terms never change | Same code on both: each due purchase runs in the trigger engine's pass as a market buy (account lock, KYC, an active vault, an open and offered asset, the cash for the amount, AML on `COMPRA_MERCADO` before any write, the same ledger writer) with the key `plan:<plan>:<period>` (migration `0023`). The database owns the calendar (9:00 a.m. Mexico City, every 7 or 14 days or the same day each month, always a future date next) and records a purchase only while the plan is active and due: made, with the order of that period whose terms are the plan's, or skipped, with the rule's code; an order with a plan key cannot commit without that record. Terms are immutable, cancelled is final, and every change and purchase is an immutable event written by a trigger. A rule that stops a purchase skips it and the plan carries on; nothing is held | Same | `tests/planes.rs`, `tests/db/0023_planes_ahorro.sql`, smoke and AML e2e (Appendix C) |
| Price alerts, the watchlist and the order history move no money and tip no one off | Same code on both: a client's follows and price alerts are written with the account locked first (migration `0024`): at most 50 of each, a follow never updated, an alert born active on the side the catalog price has not reached, its terms immutable, triggered only when the catalog price meets the target (the database writes that price and the time) or cancelled, both final, never deleted. The trigger engine's pass marks the alerts reached, client by client. None needs KYC or refuses a frozen account (a refusal would tell); their client codes say `AVISO`, and the reads (`/market/watchlist`, `/market/alerts`, `/market/orders/history`) are made under the client's RLS and carry no compliance field | Same | `tests/seguimiento.rs`, `tests/aml.rs`, `tests/db/0024_seguimiento_alertas.sql`, smoke and AML e2e (Appendix C) |
| SPEI clarifications are the client's own, one active per transfer, never edited or deleted, and nothing about them or about a returned SPEI tips anyone off | Same code on both: the database opens a clarification only for a verified client's own SPEI (an order of theirs, a deposit credited or returned to their account) within 90 days, one active per movement (a partial unique index) and 10 per client, with the case number and tracking key it sets (migration `0025`); the terms never change, the states only advance, closing needs a note it refuses if it names AML; each step is in the client's security log and in the staff trail with the operator who took it (`ifpe.aclaraciones_pasos`, immutable; the SPEI operator's role cannot change a clarification without naming its operator, migration `0032`). The client's SPEI reads (`/wealth/spei/transfers`, `/spei/recibidos`, `/spei/transferencias`) never carry a returned deposit's cause or an internal reason; a frozen client opens clarifications like anyone | Same | `tests/aclaraciones.rs`, `tests/aml.rs`, `tests/db/0025_aclaraciones_spei.sql`, `tests/db/0026_avisos_spei.sql`, `tests/db/0032_consola_operaciones.sql`, smoke and AML e2e (Appendix C) |
| A passkey or recovery code belongs to one client, is registered and removed only from that client's own session after a fresh step-up, and a cloned passkey is refused | Same code on both: the backend verifies every WebAuthn ceremony (challenge spent once, allowed origin, our RP ID, user verification, the signature with `ring`, the signature counter) and the database repeats what it can (migration `0027`): registration, revocation and code generation only by a `CLIENTE` from a live session with an open step-up window; a use must advance the counter unless the authenticator never counts; nothing but a use and one revocation ever changes, nothing is deleted; exactly 8 hashed codes per set, each used once while its set is current. Triggers write each registration, revocation, generation and use to the append-only security log, and `sc_auth` cannot write those events without the change. Clients and auditors never read keys, credential ids or hashes | Same | `tests/llaves.rs`, `tests/db/0027_llaves_acceso_recuperacion.sql`, smoke and AML e2e (Appendix C) |
| A conversion between pesos and dollars credits exactly what the client was quoted and saw, and never breaks the 100 % reserve in either currency | Same code on both: one transaction under `sc_divisas`, the client's vault locked first. The database fixes every quote's bid and ask from the mid and the spread, accepts one conversion per quote (the client's own, unexpired) and checks both amounts to the cent against it; the backend converts only the credit the client saw (`expected_credit`). The dollar ledger is hash-chained and immutable, every dollar balance must replay from it, and at COMMIT Σ dollars = dollar custody and Σ pesos = peso reserve; every reserve cut commits the dollar tree once a dollar has moved. Buying dollars is an AML channel with the freeze guard, and a frozen client cannot sell. A simulated rate converts only with `MODO_DEMO` | Same | `tests/divisas.rs`, `tests/db/0030_divisas_usd.sql` |
| A client's allocated gold is always backed by identified bars in the trust's custody, and a conversion credits exactly what the client saw | Same code on both: one transaction under `sc_oro`, the client's vault locked first, then their gold account, then the trust (migration `0036`). The database fixes every quote's bid and ask from the mid and the spread, accepts one conversion per quote (the client's own, unexpired) and checks the milligrams and the cents against it; the backend converts only the credit the client saw. The gold ledger is hash-chained and immutable, every gold balance must replay from it, and at COMMIT Σ clients' gold = gold reserve (`SC_RESERVA_ORO_100`) and each trust's reserve ≤ the fine weight of its bars in custody (`SC_LINGOTES_RESPALDO_100`). Trusts and bars are immutable, a bar that backs clients' gold cannot be taken out, and every reserve cut commits the gold tree and the list of bars once gold has moved or a bar is in custody. Buying gold is an AML channel with the freeze guard, a transfer between clients is evaluated and covered on both sides, and a frozen client cannot debit gold. Physical deposits and withdrawals are the schema owner's only. A simulated price quotes only with `MODO_DEMO`, and demo trusts are ignored without it | Same | `tests/oro.rs`, `tests/db/0036_fideicomiso_oro_y_b2b.sql` |
| A company operates only once an operator verified its record, and only while its legal representative can operate | Same code on both: a persona moral goes through no biometrics. Its record (`kyc.empresas_perfil`) is verified only by an `OPERADOR` (as `sc_kyc_verificador`, with their id), on the submission reviewed, never their own company's, and only with the representative's acceptance and verified KYC; a verified record never changes, and a rejection reason that names AML is refused (migration `0036`). `kyc.puede_operar` lets the company operate only while its record is verified and its representative can operate. Treasury roles are granted and revoked by the company behind step-up, accepted by each person (with a verified KYC), and read under RLS. Since `0037` a record becomes verified only with at least one current beneficial owner and at most 100.00 % declared, and a verified company keeps at least one | Same | `tests/empresa.rs`, `tests/db/0036_fideicomiso_oro_y_b2b.sql`, `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql` |
| A person acting for a company does only what their role allows, within their limits, and every write is attributed to them | Same code on both: the route layer admits `X-Empresa-Id` only on the routes used for a company, each with what it needs (read, operate, administer), and only for a person with an active role in that company who can operate; read routes run in read-only transactions. With the person set in `sc.actor_empresa`, the database checks the role on every movement of the three ledgers and every administrative write, counts a payments operator's limits per operation and per Mexico City day, and records each write in `kyc.operaciones_empresa` (migration `0037`). The browser sends the header on every signed-in call but the person's own session, so anything else is refused, never made as the person | Same | `tests/empresa.rs`, `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql`, `src/lib/acting-for.test.ts`, smoke e2e (Appendix C) |
| Gold and the dollar quote only on a fresh, coherent market price | Same code on both: outside `MODO_DEMO` a simulated price never quotes. The oracle's observations are checked in Rust and again in the database (fresh, at most 5 s in the future, newer than the last, XAU/MXN within 0.5 % of XAU/USD × USD/MXN, no jump of more than 10 % against a price in force), written only by `sc_oraculo`, and a price older than its maximum age stops quoting (migration `0037`, §10.13) | Same | `tests/oraculo.rs`, `tests/https.rs`, `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql` |
| A client accepts only the full published text of an agreement's version, and keeps a sealed copy | Same code on both: each version is immutable, with the SHA-256 the database computes over its text; an acceptance must carry that digest, from a session with an open step-up window, once per version, and is immutable with its IP and browser; demonstration texts are refused outside `MODO_DEMO`; the signed PDF is deterministic and sealed with the SHA-256 of its record (migration `0037`, §10.14) | Same | `tests/contratos.rs`, `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql`, smoke e2e |
| Least-privilege database identities | Service holds only `sc_app` (NOINHERIT, no owner rights); owner credentials only in the migrate task and with DBAs holding the `dba-tunnel` policy | Same, plus the schema owner is **not** a superuser (`deploy/postgres/10-schema-owner.sh`); the `postgres` superuser is break-glass only | `pg_authid` query in Appendix C |
| Containers non-root, read-only, least capability, resource-limited | uid 65532, read-only rootfs, `drop ALL`, task CPU/memory | uid 65532 / 70 / 101, `read_only`, `cap_drop: ALL`, `no-new-privileges`, CPU/memory/PID limits | `docker inspect` in Appendix C |
| No secret in code, images, environment or state the operator does not control | Secrets Manager (CMK); RDS manages and rotates the owner password; Terraform state is CMK-encrypted | Docker secrets files (0400, owned by the reading uid); services read them through `NAME_FILE` | No secret value in `docker inspect` or image history (Appendix C) |
| TLS 1.3 at the edge, HSTS, strict CSP, rate limits, body-size limits | ALB policy `ELBSecurityPolicy-TLS13-1-3-2021-06`; WAF; per-IP limits again in the backend (`HTTP_LIMITE_*`) | nginx (`nginx/`); per-IP limits again in the backend | Edge tests in Appendix C; `tests/limites.rs` |

---

## 2. Prerequisites

### 2.1 People and segregation of duties

| Role | Holds | Never holds |
|---|---|---|
| Infrastructure administrator | AWS deployment role / host sudo; runs Terraform, compose, hardening; grants the `dba-tunnel` policy | Compliance-officer accounts |
| DBA (schema-owner custodian) | Owner credentials for staff provisioning and break-glass (on AWS: the `dba-tunnel` policy, §4.1) | Application deploy rights, without a second approver |
| Release manager | Approves releases; checks the CI gates; signs the migration plan | Production secrets |
| Compliance officers (at least two) | `CUMPLIMIENTO` accounts in the AML console | Infrastructure access |
| Operator | `OPERADOR` account (back office) | AML console access (the app refuses it) |

- **Approvals.** Every production change (deploy, migration, rotation, staff
  provisioning) needs a ticket approved by a second person.
- **Four-eyes in the AML console.** The console's four-eyes rules are enforced by the
  database, which is why at least two compliance officers are needed.

### 2.2 External prerequisites

- **Domain and DNS.** The public host name, for example `bank.example.mx`, and the
  ability to create records. Add a CAA record restricting issuance to your CA.
- **Provider contracts:**
  - **SPEI participant (STP, §10.9):**
    - the company registered at STP (`STP_EMPRESA`), and its signing key and
      certificate;
    - the API host names and their addresses (for egress), and the source ranges of
      its notifications (for the relay's allowlist);
    - a relay that forwards STP's notifications to the backend signed with HMAC,
      with the CEP of each settled cent: the beneficiary's name and, when the bank
      reports it, their RFC or CURP. That is how clients link their bank accounts
      (§6.2, §6.3).
  - **Biometric KYC provider:** its API address ranges (for egress), its webhook
    source ranges (for the allowlist) and the webhook HMAC procedure.
  - **Webhook source ranges are required.** Both edges refuse every SPEI and KYC
    webhook (403) until they are listed: `spei_webhook_allowed_cidrs` and
    `kyc_webhook_allowed_cidrs` on AWS, `nginx/allowlist/` on a single host. For
    SPEI, list the addresses that sign and send the webhooks (your relay's).
  - **Transactional email provider (§10.10):** an account, an API key, and a sending
    domain verified with SPF, DKIM and DMARC. Password resets need it, and so does
    every new staff member's first sign-in: put it in service before promoting anyone.
  - **Allocated gold (§10.11), before it is offered:**
    - the irrevocable administration and custody trust (*fideicomiso*), signed with a
      fiduciary institution, its contract folio, and the fiduciary's inventory of
      bars and attestation schedule;
    - the vault operator that holds the bars, and the insurer that covers them;
    - the price relay below.
  - **Price relay (§10.13), before gold or dollars are offered:** a market data provider
    for XAU/USD, USD/MXN and XAU/MXN (a liquidity provider or a published fixing), and
    the institution's relay that answers the oracle's contract over HTTPS with an API
    key; its address ranges (for egress).
- **Agreements (§10.14):** legal's full texts of the account, gold trust, market and
  mutuum agreements and the privacy notice, each with its version and effective date.
- **Institution data:**
  - **CLABE prefix:** bank code and plaza, plus up to 4 digits.
  - **Accounts:** the reserve custody account (IFPE, 100% reserve), the SOFOM cash
    account, and the SPEI operating account the 1-cent checks leave from when clients
    link their bank accounts (§6.2).
  - **Compliance contact:** the email address shown in the app.
- **AWS only:**
  - **Account baseline:** see `terraform/README.md`, "State and account baseline".
  - **Region:** `mx-central-1`, for data residency.
  - **Tools:** Terraform 1.16.x, AWS CLI v2, `jq`.
- **Single host only:**
  - **OS:** Ubuntu 24.04 LTS (22.04 and Debian 12 are also supported by
    `scripts/hardening.sh`).
  - **Sizing:** at least 4 vCPU, 8 GB RAM and 60 GB of encrypted SSD.
  - **Software:** Docker Engine ≥ 29 with the compose plugin, and `certbot`.

### 2.3 Repository settings (GitHub)

Apply these before the first production release:

- **Protect `main`:** pull requests only, at least one approving review, dismiss stale
  approvals, no force pushes.
- **Required status checks:**
  - **CI result:** every job in `ci.yml`.
  - **Security result:** the lockfiles and the third-party images, from `security.yml`.
- **Dependabot:** enable alerts and security updates. Version updates are configured
  in `.github/dependabot.yml`.
- **Secret scanning:** enable it with push protection.
- **Actions:** restrict them to the ones the workflows use, and keep the default
  `GITHUB_TOKEN` permission read-only (the workflows request only `contents: read`).

---

## 3. Release artifacts and CI gates

| Image | Dockerfile (build context) | Base (digest-pinned) | Runs as |
|---|---|---|---|
| backend | `backend/Dockerfile` (repo root: migrations are embedded) | `gcr.io/distroless/cc-debian13:nonroot` | 65532 |
| frontend | `frontend/Dockerfile` (`frontend/`) | `gcr.io/distroless/nodejs22-debian13:nonroot` | 65532 |

- **Tags are immutable.** Use the git SHA, and never `latest`. ECR repositories reject
  overwriting a tag.
- **Promote by digest.** Promote the same digest from staging to production. The
  frontend is the exception (next bullet).
- **One frontend image per public origin.** `NEXT_PUBLIC_*` values are compiled into
  the browser bundle, so the frontend image is built once per origin. The build refuses
  a missing, relative or whitespace-containing `NEXT_PUBLIC_API_URL`.
- **Labels.** Both images carry OCI labels (`org.opencontainers.image.revision`, base
  name).

```bash
REV=$(git rev-parse HEAD)
docker build -f backend/Dockerfile --build-arg REVISION="$REV" -t <registry>/synthetic-capital-backend:"$REV" .
docker build --build-arg REVISION="$REV" \
  --build-arg NEXT_PUBLIC_API_URL=https://bank.example.mx \
  --build-arg NEXT_PUBLIC_COMPLIANCE_EMAIL=compliance@bank.example.mx \
  -t <registry>/synthetic-capital-frontend:"$REV" frontend/
```

Behind a TLS-intercepting proxy, add `--secret id=extra_ca,src=<ca.pem>`. The CA is used
only while dependencies download and never reaches a layer. Behind a pull-through
registry mirror, configure `registry-mirrors` in `/etc/docker/daemon.json`. The digests
guarantee the same bytes.

**What must be green before a release:**

- **CI result** (`ci.yml`) covers:
  - **Code checks:** lint, typecheck and unit tests (frontend); rustfmt, clippy
    `-D warnings` and every test (backend).
  - **Database and browser tests:** the thirty-two SQL invariant suites, and the
    Playwright e2e runs (smoke and AML).
  - **Images:** hadolint, then the build. Each build includes a dependency audit
    stage that fails it on a known vulnerability: `cargo audit` (RustSec), and
    `npm audit` (moderate or worse in runtime dependencies, with no exceptions; high
    or worse anywhere, less the dated dev-tooling exceptions in
    `frontend/audit-exceptions.json`).
    The Trivy scan fails on any fixable CRITICAL finding and reports HIGH.
    Then an SPDX SBOM and SLSA provenance of the image just scanned (artifact
    `attestations-<image>`); on `main`, the job `attest` signs them. Check one with
    `gh attestation verify <image>.oci.tar --repo Adex90/dex-project`.
  - **Infrastructure and scripts:** Terraform fmt, validate and tflint; Trivy
    misconfiguration and secret scans; ShellCheck; actionlint.
- **Security result** (`security.yml`, also weekly): Trivy on the lockfiles and on the
  third-party images pinned in `docker-compose*.yml`.

Exceptions live only in `.github/trivyignore.yaml` (Trivy) and
`backend/.cargo/audit.toml` (cargo audit). Each has a statement, an approver and an
expiry date. npm has no exception file: a finding is fixed or the package is pinned
through `overrides`.

---

## 4. First deployment on AWS

This section expands `terraform/README.md`, "Deploying (summary)". Run it from
`terraform/` with the deployment role.

1. **State and inputs.** The state bucket must already exist: CMK-encrypted, versioned,
   private, TLS-only, and readable only by the deployment role. The state holds the
   generated `sc_app` password.
   ```bash
   cp backend.hcl.example backend.hcl            # bucket, key, region, KMS key
   cp terraform.tfvars.example terraform.tfvars  # region, account, domain, image tags, ...
   terraform init -backend-config=backend.hcl
   ```
   Set, at least:
   - **Required:** `region`, `aws_account_id`, `domain_name`, `backend_image_tag` and
     `frontend_image_tag` (the images need not exist yet).
   - **Zones:** `availability_zones`.
   - **Business settings:** `app_environment` (CLABE prefix and custody accounts).
   - **First operator:** `bootstrap_operator_email`.
   - **Egress:** `backend_egress_cidrs`, the provider API ranges. While it is empty
     there is no egress.
2. **Certificate.** Choose one of three ways:
   - **Existing ACM certificate:** set `acm_certificate_arn`.
   - **Route 53 zone:** set `route53_zone_id`. Validation records and the alias record
     are created for you.
   - **External DNS:**
     1. Run `terraform apply -target=aws_acm_certificate.this`.
     2. Create the records from `terraform output acm_validation_records`.
     3. Continue with step 3. The apply waits up to 2 h for issuance.
     4. Then point `domain_name` at `terraform output -raw alb_dns_name`.
3. **Phase 1: infrastructure with no tasks.**
   ```bash
   terraform apply -var backend_min_tasks=0 -var frontend_min_tasks=0
   ```
   Plans download the regional RDS CA bundle from `truststore.pki.rds.amazonaws.com`.
   Where plans have no internet access, set `rds_ca_bundle_pem`.
4. **Images.** Build them as in §3, with `NEXT_PUBLIC_API_URL=https://<domain_name>` and
   for `cpu_architecture` (default `X86_64`). Push them to
   `terraform output ecr_repository_urls` with the exact tags from `terraform.tfvars`.
5. **Secrets.** Put a value in every entry of `terraform output secrets_to_populate`,
   without putting it in shell history or process arguments:
   ```bash
   openssl rand -hex 64 | tr -d '\n' | aws secretsmanager put-secret-value \
     --secret-id "$(terraform output -json secrets_to_populate | jq -r .JWT_SECRET)" \
     --secret-string file:///dev/stdin
   ```
   - **Webhook keys:** share them with each provider through the channel your contract
     defines.
   - **MFA key:** `MFA_CLAVE_CIFRADO` takes exactly 64 hex characters
     (`openssl rand -hex 32`). It encrypts the staff's TOTP secrets: keep an escrowed
     copy apart from the database backups, because losing it means every staff member
     enrolls again.
   - **ECS refuses empty secrets:** it does not start a task whose secret has no value,
     which is why the services start with zero tasks.
6. **Migrations and bootstrap.**
   ```bash
   CLUSTER=$(terraform output -raw ecs_cluster_name)
   TASK=$(eval "$(terraform output -raw migrate_run_task_command)")
   aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"
   aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" \
     --query 'tasks[0].containers[0].exitCode'          # must be 0
   ```
   Logs are in `/ecs/<project>-<env>/migrate`.
7. **Phase 2: services.** Run `terraform apply` without the zero-task overrides.
   Autoscaling raises the services to their minimum. Then verify:
   - `https://<domain_name>/` and `/salud` answer 200 (`{"base_de_datos":"ok",...}`);
   - ALB target health;
   - the RDS Proxy target is available;
   - the WAF metrics show traffic.
8. **Providers.** Give each provider its webhook URL
   (`/api/v1/spei/webhook/...`, `/api/v1/kyc/webhook`), its HMAC key and
   `terraform output egress_public_ips`. Put their ranges in
   `spei_webhook_allowed_cidrs`, `kyc_webhook_allowed_cidrs` and `backend_egress_cidrs`,
   then apply again.
9. **Staff.** The DBA creates the first compliance officers through the Session Manager
   tunnel (§4.1).

**Where the schema owner differs on AWS.** The schema owner is the RDS master user
(`db_master_username`, default `sc_owner`). It is a member of `rds_superuser` but not a
real superuser: it cannot read server files or run programs. RDS rotates its password,
and only the migrate task and DBAs holding the `dba-tunnel` policy can read it.

### 4.1 Initial DBA Bootstrap & Admin Creation

The DBA reaches the database from their own machine through AWS Systems Manager
Session Manager and creates the first `CUMPLIMIENTO` users. No port is open to the
internet (neither SSH nor 5432), and every session is recorded.

```
DBA laptop --HTTPS + IAM--> Session Manager <--outbound channel-- bastion --5432--> RDS instance
(local end 127.0.0.1:5432)                         (app subnet, no inbound rule)   (data subnet)
```

- **No inbound path.** The bastion (`terraform/bastion.tf`: Amazon Linux 2023,
  `t4g.nano`) has no public address and no key pair. sshd is disabled, and its security
  group has no ingress rule at all. Its SSM agent opens an outbound channel through the
  VPC endpoints, and Session Manager carries the DBA's traffic over that channel.
- **Only the database at the far end.** The bastion may send PostgreSQL to the RDS
  instance and HTTPS to the VPC endpoints, nothing else. The database security group
  admits it on 5432.
- **Only port forwarding.** The `dba-tunnel` IAM policy lets its holder start
  `AWS-StartPortForwardingSessionToRemoteHost` on the bastion and read the master user
  secret. A shell session, or any other session document, is refused.
- **Recorded.** CloudTrail, Session Manager history and the PostgreSQL connection log
  ("Evidence of each session" below).

**One-time setup (infrastructure administrator, ticket with a second approver)**

1. **The bastion.** It exists by default (`dba_bastion_enabled = true`) and came up with
   §4 step 3. Two or three minutes after creation it must be online:
   ```bash
   aws ssm describe-instance-information --query 'InstanceInformationList[0].PingStatus' \
     --filters "Key=InstanceIds,Values=$(terraform output -json dba_tunnel | jq -r .bastion_instance_id)"
   ```
   The answer must be `"Online"`.
2. **The policy.** Attach `terraform output -raw dba_tunnel_policy_arn` (named
   `<project>-<environment>-dba-tunnel`) to the DBA's IAM Identity Center permission set
   as a customer managed policy, or to the DBA's IAM role. Nobody else gets it.
3. **The connection data.** It contains no secret. Hand it over instead of access to the
   state, which holds the `sc_app` password:
   ```bash
   terraform output -json dba_tunnel > dba-tunnel.json
   ```
   Regenerate it whenever the bastion is replaced ("Patching" below).

**DBA workstation.**

- AWS CLI v2, signed in with the profile that carries the policy:
  `aws sso login --profile <profile>`, then `export AWS_PROFILE=<profile>`.
- The Session Manager plugin for the AWS CLI, `jq`, `curl`, and `psql` 16 or pgAdmin 4.
- macOS and Linux work as they are. On Windows, use WSL.

**Open the tunnel.**

- **psql in one step (recommended).** The script opens the tunnel, runs psql as the
  master user and closes the tunnel when psql exits. The password goes from Secrets
  Manager into a private temporary file: never on screen, in the history or in a command
  line.
  ```bash
  ./scripts/db-tunnel.sh --outputs dba-tunnel.json --psql
  ```
- **Tunnel only, for pgAdmin or your own psql.** It prints the psql command, the
  pgAdmin settings and how to read the password, then forwards until Ctrl-C:
  ```bash
  ./scripts/db-tunnel.sh --outputs dba-tunnel.json
  ```
- **Port.** Add `--local-port 15432` when a local PostgreSQL already uses 5432. The
  local end listens on 127.0.0.1 only.
- **TLS.** Both modes use `sslmode=verify-full`. The client connects to `127.0.0.1`
  (`hostaddr`) but checks the certificate against the RDS host name (`host`), with the
  regional RDS CA bundle (downloaded once to `~/.cache/synthetic-capital/`). Never lower
  the SSL mode to make a connection work.

pgAdmin 4 (Register > Server):

| Tab | Field | Value |
|---|---|---|
| Connection | Host name/address | `db_host` from `dba-tunnel.json` (the RDS endpoint) |
| Connection | Port | the tunnel's local port (5432) |
| Connection | Maintenance database, Username | `db_name`, `db_user` |
| Connection | Password, Save password | from the command the script prints; off (RDS rotates it) |
| Parameters (Advanced in older versions) | Host address | `127.0.0.1` |
| Parameters | SSL mode, Root certificate | `verify-full`, the bundle path the script prints |

Without a Host address field, map the RDS host name to 127.0.0.1 in the hosts file for
the session instead. Keep `verify-full` either way.

**Create the first compliance officers.** Staff are promoted, never inserted. Each person
signs up in the app with their own password, so the DBA never chooses, sees or hashes one.
An `INSERT` would need an Argon2id hash of a password the DBA picked and handed over, and
without email (§10.10) nobody can reset a password.

**Email comes first.** Enrolling two-step verification asks for a code sent to the
person's email, so with `CORREO_*` missing a new staff member cannot sign in at all
(§10.3).

1. **The officer registers** at `https://<domain_name>` with their institutional email.
2. **A second person approves the ticket**: name, email and role.
3. **The DBA promotes the account.** The statement changes at most one row: the email is
   unique, and only a `CLIENTE` is promoted.
   ```bash
   ./scripts/db-tunnel.sh --outputs dba-tunnel.json --psql -- -v ON_ERROR_STOP=1 -c "
   UPDATE kyc.credenciales SET rol = 'CUMPLIMIENTO', tokens_validos_desde = now()
    WHERE rol = 'CLIENTE'
      AND cliente_id = (SELECT id FROM kyc.clientes WHERE lower(email) = lower('oficial1@bank.example.mx'))
   RETURNING cliente_id, rol"
   ```
   - **Expected output:** one row and `UPDATE 1`.
   - **`UPDATE 0`** changed nothing: no account has that email (not registered yet, or a
     typo), or the account is already staff.
   - **pgAdmin:** run the same `UPDATE` in the Query Tool, with auto-commit on.
   - `tokens_validos_desde = now()` ends the sessions the person had as a client.
4. **Repeat** for the second officer (the AML console's four-eyes rules need two), and
   with `'AUDITOR'` for auditors.
5. **Check the staff list:**
   ```bash
   ./scripts/db-tunnel.sh --outputs dba-tunnel.json --psql -- -c "
   SELECT k.email, c.rol, c.mfa_enabled FROM kyc.credenciales c JOIN kyc.clientes k ON k.id = c.cliente_id
    WHERE c.rol <> 'CLIENTE' ORDER BY k.email"
   ```
6. **The officer signs in at once.** The app demands two-step verification before
   anything else (the code sent to their email, the QR code, then the first code of
   the authenticator). Afterwards `mfa_enabled` is `t`, and
   `kyc.eventos_autenticacion` holds an `MFA_ACTIVADO` row with the sign-in's address.
   Whoever holds the password **and** reads that mailbox binds the authenticator, so
   never leave a promoted account unenrolled.
7. **Record it.** Attach the commands and their output to the ticket.

**Evidence of each session.**

| Where | What |
|---|---|
| CloudTrail, Systems Manager | `StartSession` (who, target instance, document, host and ports) and `TerminateSession` |
| CloudTrail, Secrets Manager | `GetSecretValue` on the master user secret |
| Systems Manager, Session Manager, Session history | each session's owner, start and end |
| CloudWatch Logs `/aws/rds/instance/<project>-<environment>-postgres/postgresql` | `connection authorized` for the master user from the bastion's address; every DDL statement |
| `kyc.eventos_autenticacion` | each officer's enrollment |

PostgreSQL does not log ordinary data changes such as the `UPDATE` above
(`log_statement = ddl`). The ticket keeps them (§12).

**Patching and switching it off.**

- **Patching.** The bastion holds no state. Any apply after AWS publishes a new Amazon
  Linux 2023 AMI replaces it; the plan shows the replacement. Refresh `dba-tunnel.json`
  afterwards.
- **Switching it off.** `dba_bastion_enabled = false` removes the bastion, its Session
  Manager endpoints, its database rule and the policy until the next maintenance window.
  `true` brings back a fresh one.

**Troubleshooting.**

| Symptom | Cause and fix |
|---|---|
| `not registered with Systems Manager` | the bastion was replaced: regenerate `dba-tunnel.json`; or it is still booting: wait two or three minutes |
| `AccessDeniedException` on `StartSession` | the policy is not attached to the profile in use |
| `TargetNotConnected` | the agent cannot reach Session Manager: check the `ssmmessages` and `ec2messages` endpoints and the bastion's security group |
| `127.0.0.1:5432 is already in use` | `--local-port 15432` |
| `certificate verify failed` | a stale CA bundle (delete `~/.cache/synthetic-capital/rds-ca-<region>.pem`) or a wrong endpoint; never lower `sslmode` |
| every session fails, and the account's Session Manager preferences encrypt with KMS | set `dba_session_kms_key_arn` to that key and apply |

---

## 5. First deployment on a single host

Commands run as the admin account. Compose commands need either `sudo` or membership of
the `docker` group, which is root-equivalent; `sudo` is shown throughout. The scripts
that read `secrets/` (`generate-secrets.sh`, `db-client.sh`) always need `sudo`.

### 5.1 Host

- **Encrypted disk.** Install Ubuntu 24.04 LTS with full-disk encryption (or an
  encrypted cloud volume).
- **Admin user.** Create an admin user with an SSH key (ed25519) and sudo.
- **Docker.** Install Docker Engine and the compose plugin from Docker's repository, and
  `certbot`:
  ```bash
  sudo apt-get install certbot
  ```
- **Code.** Clone the repository to `/opt/synthetic-capital`, at a reviewed tag.

### 5.2 Hardening

```bash
sudo scripts/hardening.sh --admin-user alice --ssh-allow 203.0.113.0/24 --dry-run   # review
sudo scripts/hardening.sh --admin-user alice --ssh-allow 203.0.113.0/24 --yes
```

**What it sets up:**

- **Firewall:** UFW denies incoming traffic and opens 80/443. SSH is rate-limited and
  allowed only from `--ssh-allow`.
- **sshd:** keys only, no root login, `AllowUsers`, modern ciphers. The config is
  validated with `sshd -t` before any reload.
- **fail2ban:** sshd and nginx jails. The nginx jails ban in Docker's `DOCKER-USER`
  chain, because Docker's port forwarding bypasses UFW.
- **Host:** unattended security upgrades, sysctl hardening, chrony, auditd rules and
  logrotate.
- **Docker daemon:** `no-new-privileges`, `live-restore`, `userland-proxy: false`
  (nginx sees real client addresses), `icc: false`, and log rotation.
- **Deployment directory:** ownership and permissions for `secrets/`, `certs/`, `acme/`
  and `logs/nginx`.

**How it protects itself:**

- **Lockout guards:** it refuses to run if your current session could be locked out.
- **Backups:** every file it changes is backed up under `/var/backups/sc-hardening/`.
- **Idempotent:** a second run changes nothing.

**Before you start:**

- **nginx uid collision:** uid 101, nginx's uid in its image, maps to a host account
  (`sshd` on Ubuntu 24.04). That account could read the nginx logs and the TLS key. The
  script warns about this. Set `NGINX_UID` in `deploy/compose.env` to an unused uid:
  compose runs nginx with it, and `hardening.sh` and the certbot hook read it from there
  (`--nginx-uid` overrides it). Create the placeholder certificate with
  `--owner <uid>:<uid>` (§5.5).
- **IPv6:** clients reach the published ports over IPv6 only if IPv6 is enabled on the
  edge network. Without it, do not publish an AAAA record.

### 5.3 Configuration

```bash
cd /opt/synthetic-capital
cp deploy/compose.env.example deploy/compose.env   # PUBLIC_HOST, CLABE_PREFIJO, accounts, ...
```

- **No secrets here.** `deploy/compose.env` holds no secrets. Docker compose reads it
  only to substitute `${...}` in `docker-compose.yml`.
- **Pass it every time.** Give it to every compose command as
  `docker compose --env-file deploy/compose.env ...`. Required values (`PUBLIC_HOST`,
  `CLABE_PREFIJO`, the custody accounts) make compose fail fast when the file is
  missing.
- **Production values:**
  - `MODO_DEMO=false` (the default);
  - `PUBLIC_HOST`: one host name;
  - `DB_OWNER` and `POSTGRES_DB`: fixed once the volume is initialised.
- **Upload buffer.** nginx receives each request body whole before passing it on, KYC
  photos (up to 13 MB, 2 at a time per address) in its `/tmp`, a memory-backed
  filesystem mounted `noexec,nosuid,nodev`. `NGINX_TMP_SIZE` (128m) bounds it, and
  `NGINX_MEMORY_LIMIT` (256m) is the container's limit, which includes it. 128m holds
  about nine uploads at once: raise both together with traffic.
- **Directories:** `scripts/hardening.sh` creates `logs/nginx` (owned by the nginx uid),
  `certs/` and `acme/`. Without it (a throwaway staging VM, say), create them yourself.
  Otherwise Docker creates them root-owned and nginx cannot open its logs:
  ```bash
  sudo install -d -m 0750 -o 101 -g 101 logs/nginx && sudo install -d -m 0755 certs acme
  ```

### 5.4 Secrets

```bash
sudo scripts/generate-secrets.sh --env-file deploy/compose.env
```

- **Files:** it writes random values to `secrets/`, a 0700 directory. Each file is mode
  0400 and owned by the uid that reads it inside its container: 70 for PostgreSQL and
  65532 for the backend and migrate job. Values are never printed.
- **MFA key:** `mfa_encryption_key` encrypts the staff's TOTP secrets in the database.
  Losing it means every staff member must enroll again, so back it up like the rest of
  `secrets/` (and never next to the database backups).
- **Re-runs:** existing files are kept, and their permissions are restored.
- **Provider credentials are not generated.** The script creates `stp_private_key`,
  `stp_private_key_passphrase`, `stp_certificate`, `email_api_key` and
  `price_oracle_api_key` empty, and an empty file means "not configured". Fill them
  from the provider's material, keeping the owner and the mode, and set their
  variables in `deploy/compose.env` too (§10.9, §10.10, §10.13):
  ```bash
  sudo install -m 0400 -o 65532 -g 65532 <encrypted PKCS#8 key> secrets/stp_private_key
  sudo install -m 0400 -o 65532 -g 65532 <its certificate> secrets/stp_certificate
  # the passphrase and the API key, without leaving them in the shell history:
  read -rs VALOR && printf '%s' "$VALOR" | sudo install -m 0400 -o 65532 -g 65532 /dev/stdin secrets/stp_private_key_passphrase; unset VALOR
  read -rs VALOR && printf '%s' "$VALOR" | sudo install -m 0400 -o 65532 -g 65532 /dev/stdin secrets/email_api_key; unset VALOR
  read -rs VALOR && printf '%s' "$VALOR" | sudo install -m 0400 -o 65532 -g 65532 /dev/stdin secrets/price_oracle_api_key; unset VALOR
  ```
  Then delete the copies you installed from.
- **Upgrading** from a release without these files: run the script again before
  `up`. Compose refuses to start when a secret's file is missing.
- **Back up separately:** the directory is backed up separately from database backups,
  encrypted (§5.9).

### 5.5 TLS (first certificate)

nginx needs a certificate to start, and certbot needs nginx to serve the ACME challenge.
Bootstrap with a placeholder:

```bash
sudo scripts/dev-certs.sh --out certs --host bank.example.mx      # placeholder, owner 101
sudo docker compose --env-file deploy/compose.env up -d --build   # see 5.6
sudo install -m 0755 nginx/certbot-deploy-hook.sh \
  /etc/letsencrypt/renewal-hooks/deploy/synthetic-capital-nginx.sh
sudo certbot certonly --webroot -w /opt/synthetic-capital/acme -d bank.example.mx \
  --deploy-hook /etc/letsencrypt/renewal-hooks/deploy/synthetic-capital-nginx.sh
```

- **What the hook does:** it installs the certificate (key 0400, owned by the nginx
  uid) and reloads nginx gracefully, without a restart.
- **Renewals:** certbot's systemd timer handles them. Every renewal runs the hook again.
- **Where the hook looks:** `SC_DEPLOY_DIR` (default `/opt/synthetic-capital`) and
  `SC_ENV_FILE` (default `<deploy dir>/deploy/compose.env`).
- **OCSP stapling:** off, because Let's Encrypt stopped OCSP in 2025.

### 5.6 Start

```bash
sudo docker compose --env-file deploy/compose.env up -d --build --wait
```

This starts the stack in order:

1. **db.** It initialises an empty volume on first start, and
   `deploy/postgres/10-schema-owner.sh` creates the schema owner.
2. **migrate.** It applies the migrations and the bootstrap as the owner, then creates
   the `sc_app` login, and must exit 0.
3. **backend, frontend, nginx.** The backend starts only after migrate succeeded.

On a fresh volume this takes about 12 s. To run prebuilt images instead of building,
set `BACKEND_IMAGE` and `FRONTEND_IMAGE` (by digest) in `deploy/compose.env` and drop
`--build`.

### 5.7 Verify

```bash
C="sudo docker compose --env-file deploy/compose.env"
$C ps -a                                   # migrate: Exited (0); the others: healthy
curl -sS https://bank.example.mx/salud     # {"base_de_datos":"ok","estado":"ok"}
curl -sS -o /dev/null -w '%{http_code}\n' --tlsv1.2 --tls-max 1.2 https://bank.example.mx/  # fails: TLS 1.3 only
curl -sSI https://bank.example.mx/ | grep -iE 'strict-transport|content-security|x-frame'
# content-security-policy of a page: script-src with 'nonce-...', never 'unsafe-inline'
$C exec nginx sh -c 'nc -z -w 3 db 5432 && echo REACHABLE || echo isolated'   # isolated
$C exec frontend /nodejs/bin/node -e "require('dns').lookup('backend',e=>console.log(e?'isolated':'REACHABLE'))"  # isolated
$C logs migrate | tail -3                  # "migraciones y arranque completos"
```

- **Database not exposed:** confirm from another machine that nothing answers on 5432.
- **Expected state:** the backend log says
  `la aplicación corre sin privilegios de dueño ... usuario=sc_app`, and `MODO_DEMO`
  is false (no `MODO_DEMO activo` warning).

### 5.8 Staff

- **Operator:** the migrate job creates the first operator when `BOOTSTRAP_OPERADOR_EMAIL`
  is set. Its initial password is in `secrets/bootstrap_operador_password`. Hand it
  over through a secure channel. That address must be a real mailbox the operator
  reads, and email must be in service (§10.10): the first sign-in sends a code there.
- **The operator has to change it** (risk 15). Until they do, the API refuses every
  write outside `/auth/*` with 403 `CAMBIO_CONTRASENA_REQUERIDO`, and the console sends
  them to `/auth/change-password` right after the first sign-in. It applies to any
  `OPERADOR` whose account was created already verified (the bootstrap, or an insert by
  the schema owner) and has no password change or reset in its security log. Staff who
  registered and were promoted (§10.3) are not asked. No migration: both facts are
  already in append-only tables.
- **The bootstrap password works once.** It creates the account and is never applied
  again. `migrate` fails if the account does not exist and the secret is empty. While
  the operator still signs in with it, each `migrate` run logs `ALERTA: el operador
  inicial sigue con la contraseña de arranque`: have them change it (the reset link).
- **Compliance officers and auditors:** provision them as in §10.3.

### 5.9 Backups and restore

**Backup** (as the schema owner, never the superuser):

```bash
sudo scripts/db-client.sh --tool pg_dumpall -- --globals-only --no-role-passwords > globals.sql
sudo scripts/db-client.sh --tool pg_dump -- -Fc > synthetic_capital.dump
```

- **What is dumped:** the roles and their memberships, without passwords, and the whole
  database in custom format. No table forces row-level security, so the owner dumps
  everything.
- **Protect the copy:** encrypt both files before they leave the host (KMS, GPG or
  age), copy them off-site, and keep them as your retention policy requires.
- **Schedule:** at least daily, and always before a migration (§6).
- **Recovery point:** your backup interval. There is no WAL archiving on this topology.

**Restore** (tested end to end; see Appendix C):

```bash
C="sudo docker compose --env-file deploy/compose.env"
$C down && sudo docker volume rm synthetic-capital_pgdata   # only when restoring over a broken volume
$C up -d --wait db                  # init: empty cluster + schema owner
sudo scripts/db-client.sh --superuser -- -q -f - < globals.sql   # "role ... already exists" twice is expected
sudo scripts/db-client.sh --superuser --tool pg_restore -- --exit-on-error < synthetic_capital.dump
$C up -d --wait                     # migrate re-sets the sc_app password; then the services
```

- **Secrets:** the restored cluster needs the same `secrets/` directory, or regenerated
  secrets (the owner and superuser passwords are set at init).
- **Check the result:** row counts match, and `SELECT * FROM aml.verificar_bitacora()`
  reports `valido = t`.
- **Restore drill:** run it quarterly on a scratch host, and record the duration.

### 5.10 Logs and monitoring

- **Container logs:** Docker's `local` driver, rotated at 20 MB × 5 per container
  (`docker compose logs <service>`).
- **nginx logs:** in `logs/nginx/` (access log with request id and TLS version), rotated
  by logrotate and read by fail2ban.
- **Ship everything off the host** to your SIEM with a log forwarder: container logs,
  nginx logs, auditd and the fail2ban log. Alert on:
  - `/salud` not 200;
  - container restarts;
  - fail2ban bans;
  - `ERROR` lines from the backend; the ones that start with `ALERTA:` name something a
    person must act on (§10.5, §10.7);
  - certificate expiry under 20 days;
  - backup job failures.

### 5.11 Egress to providers

The backend's `egress` network is internal by default, so the backend has no internet
access. STP (§10.9), the email provider (§10.10) and the price relay (§10.13) need
outbound HTTPS, and so may the biometric provider. Open only their API ranges:

1. **Name the bridge and open the network.** In `deploy/compose.env`:
   ```bash
   EGRESS_NETWORK_INTERNAL=false
   EGRESS_BRIDGE_NAME=sc-egress     # fixed host interface name for the firewall rules
   ```
2. **Restrict the destinations**, before any traffic, with `scripts/egress-firewall.sh`
   (TCP 443 to the networks listed, everything else from the bridge refused):
   ```bash
   sudo scripts/egress-firewall.sh --dry-run --allow 203.0.113.0/24   # review
   # in order: STP, the email provider, the price relay (its range), the biometric provider
   sudo scripts/egress-firewall.sh --allow 203.0.113.0/24 --allow 192.0.2.0/24 \
     --allow "$RELAY_CIDR" --allow 198.51.100.0/24
   ```
   - Its rules live in their own chain, `SC-EGRESS`, replaced in one step on each run.
     A host set up with the hand-written `DOCKER-USER` rules of an earlier release:
     delete those (`iptables -L DOCKER-USER --line-numbers`).
   - **Single-host staging only:** STP's test environment listens on port 7024
     (`demo.stpmex.com:7024`, §10.9). Add `--stp-staging <range>`; production STP uses
     443, and AWS opens nothing else.
   - **The backend connects directly**, without an HTTP proxy: the rules must allow
     the providers' addresses themselves.
   - **Persist the rules** (`netfilter-persistent save`), and run the script again
     whenever Docker recreates the chain.
   - **DNS is not affected.** Docker's embedded resolver queries from the host, not
     through the bridge.
3. **Recreate the networks:**
   ```bash
   sudo docker compose --env-file deploy/compose.env down
   sudo docker compose --env-file deploy/compose.env up -d --wait
   ```
4. **Verify.** The backend starts with `STP_*`, `CORREO_*` and `ORACULO_*` (it builds
   the TLS clients at startup), a test withdrawal reaches STP (§10.9), a reset email
   arrives (§10.10), and `ifpe.precios_oro` reads source `ORACULO` with a fresh time
   (§10.13). Any other destination is refused.
5. **Tell the provider your source address.** That is the host's public address, which
   providers put on their allowlist.

If a provider cannot publish stable ranges (an API behind a CDN, as email providers
often are), filter by name with a transparent egress proxy that allows by TLS SNI,
instead of opening 443 to everything: the backend has no HTTP proxy setting.

### 5.12 Database TLS (opt-in)

By default the backend reaches PostgreSQL over the internal `data` network without TLS.
Turn it on when the host is shared or a policy asks for encryption in transit:

1. In `deploy/compose.env`:
   ```bash
   DB_TLS=true
   COMPOSE_FILE=docker-compose.yml:docker-compose.db-tls.yml
   ```
   With `COMPOSE_FILE` there, every `docker compose --env-file deploy/compose.env`
   command includes the profile. Without it, pass both files with `-f` every time: a
   command that omits the profile recreates the database without TLS, and the backend
   then fails to connect.
2. `sudo scripts/generate-secrets.sh --env-file deploy/compose.env`: it creates a private
   CA and a certificate for the name `db` (825 days), and switches both connection URLs
   to `sslmode=verify-full`.
3. `sudo docker compose --env-file deploy/compose.env up -d --wait`.

- **What it enforces:** TLS 1.3; the backend and `migrate` verify the CA and the name;
  `deploy/postgres/pg_hba.tls.conf` refuses plaintext over the network. The local socket
  (healthcheck, `db-client.sh`) is unchanged.
- **Renewal**, before the certificate expires
  (`sudo openssl x509 -enddate -noout -in secrets/db_tls_cert`; put it in the calendar,
  nothing warns):
  ```bash
  sudo scripts/generate-secrets.sh --env-file deploy/compose.env --rotate db-tls
  sudo docker compose --env-file deploy/compose.env up -d --force-recreate db migrate backend
  ```
- **Back to plaintext:** `DB_TLS=false`, remove `COMPOSE_FILE`, then steps 2 and 3.

### 5.13 pgaudit (opt-in)

`docker-compose.pgaudit.yml` builds PostgreSQL 16 from the same pinned base image with
`pgaudit` compiled from its source release (pinned by checksum;
`deploy/postgres/pgaudit.Dockerfile`). The build needs Alpine's package mirror.

1. Add the file to `COMPOSE_FILE` in `deploy/compose.env`
   (`docker-compose.yml:docker-compose.pgaudit.yml`, with `:docker-compose.db-tls.yml`
   if you use TLS).
2. `sudo docker compose --env-file deploy/compose.env up -d --build --wait`. From now on
   role and DDL changes by anyone are logged.
3. Log the data changes of the administrators' roles too, once (not of the
   application's: its writes are the business ledger):
   ```bash
   sudo scripts/db-client.sh --superuser -- -c "ALTER ROLE postgres SET pgaudit.log = 'write,role,ddl'" \
     -c "ALTER ROLE synthetic_owner SET pgaudit.log = 'write,role,ddl'"
   ```
   `synthetic_owner` is `DB_OWNER`; `migrate` runs as it, so migrations are logged too.
4. Verify: `docker compose ... logs db | grep AUDIT:`. Each line starts with the user and
   database. Statement parameters are not logged.

- **Limits.** A superuser can turn their own logging off (`SET pgaudit.log`), so ship the
  log off the host (§5.10). No `CREATE EXTENSION` is run: session logging does not need
  it, and a dump stays restorable on the plain image.
- **Updates.** Keep the base digest equal to `docker-compose.yml`'s when you bump it. The
  image contains the same `gosu` (Appendix C, dated exceptions); CI builds and exercises
  it, but the security workflow does not scan it.

---

## 6. Database migrations

**How they work:**

- **Embedded and immutable.** Migrations are SQL files in `migrations/`, embedded in the
  backend binary. Once applied they are immutable: sqlx stores each checksum in
  `_sqlx_migrations` and refuses to start if an applied file changed. Never edit an
  applied migration (0001–0009 are applied); fix forward with a new one.
- **Only the migrate job runs them.** That is the one-shot `synthetic-capital migrar`,
  the only holder of the owner credentials. The service runs with
  `MIGRAR_AL_INICIO=false` and `ARRANQUE_AL_INICIO=false`.

**Timeouts (set by the backend on every connection, migrate included):**

- **`lock_timeout = 5s`.** A migration that cannot get its lock within 5 s fails instead
  of queueing behind live traffic and stalling the vault. Retry in a quieter moment.
- **`statement_timeout = 30s`.** A migration that needs longer for one statement (an
  index build or backfill on a large table) must raise it for itself on its first line:
  `SET LOCAL statement_timeout = '30min';`. Each migration runs in its own transaction.
  A statement that cannot run inside a transaction, such as `CREATE INDEX CONCURRENTLY`,
  needs the sqlx `-- no-transaction` directive, and that migration file must contain
  only that statement.

**Procedure for every release that contains a migration:**

1. **Review.** Two reviewers, the SQL invariant suites green in CI, and a rehearsal on
   a staging copy of production-sized data with the duration recorded.
2. **Compatibility.** Prefer *expand → migrate → contract*: the new schema must work
   with both the old and the new binary, so the backend can roll forward or back
   without downtime. If a migration breaks the running binary (as 0009 did), drain the
   backend first (scale to zero) and plan a maintenance window.
3. **Backup point.** Take one right before migrating:
   - **AWS:** a manual RDS snapshot (point-in-time recovery also covers it);
   - **single host:** §5.9.
4. **Apply.**
   - **AWS:**
     1. Set `migrate_image_tag = <new>` and apply. Only the migrate task definition
        changes.
     2. Run the migrate task (§4, step 6) and check that its exit code is 0.
     3. Set `backend_image_tag = <new>`, remove `migrate_image_tag`, and apply.
   - **Single host:**
     ```bash
     # deploy/compose.env: BACKEND_IMAGE=<registry>/synthetic-capital-backend@sha256:<new>
     docker compose --env-file deploy/compose.env up -d --wait migrate backend
     ```
     This runs migrate with the new image first, and the backend only if it exits 0.
5. **Verify.**
   - `/salud` answers 200 and the backend log has no errors;
   - the AML worker runs (`target: "aml"` log lines);
   - `aml.verificar_bitacora()` reports valid;
   - the next reserve cut (corte) reconciles.
6. **Rollback.**
   - **Fix forward first:** a new migration.
   - **Restoring the backup point** loses every transaction since that point. It is a
     business decision that compliance and the treasury must approve, and it needs a
     reconciliation with SPEI and the custodian afterwards.

### 6.1 Migration `0033`: ISR withholding and the full client-text rule

It closes risks 31 and 56 (§12). What it changes:

- **The rule for the texts a client reads (risk 56).** `ifpe.nota_neutral` now
  refuses the operations console's whole list: on top of the `0025` words,
  laundering, illicit, terrorism, sanctions, OFAC, the blocked persons list (LPB),
  monitoring and restrictions, in Spanish and in English. It guards a
  clarification's note (`ck_aclaracion_nota`, recreated so the database checks every
  stored note again) and an operator's KYC rejection reason (`0032`), whatever path
  writes them.
- **An audit before the rule.** The migration first checks what clients already
  read: every clarification note, and every KYC rejection reason an operator wrote.
  If one fails the new rule, it stops with `SC_NOTA_NO_NEUTRAL`, names the rows by
  id (never their text) and changes nothing. The staff trail
  (`ifpe.aclaraciones_pasos`) is only counted: clients never read it, and it is
  immutable. The counts are in the migrate log, at INFO under
  `sqlx::postgres::notice`: `Auditoría de la nota neutral (0033): 0 notas de
  aclaraciones, 0 motivos de rechazo de un operador y 0 notas de la bitácora del
  personal no cumplen la regla nueva`.
- **ISR withholding at settlement (risk 31).** When the SOFOM pays a mutuum's
  interest, it withholds ISR on the capital (LISR art. 54) at the annual rate the
  LIF sets for each calendar year of the term (`kyc.parametros_fiscales`):
  `ISR = Σ capital × rate / 100 × days in that year / 365`, to 10⁻⁸ (half up), and
  never more than the interest. The backend (`backend/src/sofom/isr.rs`) and the
  database (`sofom.isr_retencion`) compute it independently: a settlement whose
  figures differ does not happen.
  - **New SOFOM movements:** `RETENCION_ISR` (the interest's ISR stays in the
    SOFOM's cash, owed to the SAT) and `ENTERO_ISR` (the payment to the SAT).
  - **`sofom.isr_retenido`, the immutable payable.** One row per withholding
    (contract, capital, gross and net interest, the slices with their rates),
    written only by the trigger on its movement; one row per payment to the SAT
    (period, payment reference, operator). A period's payments never exceed what it
    withheld (`SC_ISR_ENTERO_EXCEDE`).
  - **The vault receives principal + interest − ISR,** and the IFPE reserve stays
    1:1: custody receives exactly what the client is credited. A contract cannot
    become `LIQUIDADO` without its exact withholding (`SC_ISR_SIN_RETENCION`).
  - **Liquidity.** The SOFOM's cash must also cover the ISR still owed to the SAT
    (`sofom.requerido_liquidez`): that money is neither lent nor used to pay
    interest.
  - **The client's activity** (`ifpe.v_actividad`) carries the ISR withheld at each
    maturity. A client reads only its own withholdings (RLS); the SOFOM operator and
    the auditor read the whole payable.
- **Unchanged:** contracts settled before `0033` have no withholding, and the Tax
  Center keeps estimating theirs.

**Before the release** (read-only queries on production: `scripts/db-client.sh` on a
single host, the DBA tunnel on AWS, §4.1):

1. **The rates.** Every year that an active contract's term reaches needs its row in
   `kyc.parametros_fiscales` (2025 and 2026 are loaded). A contract that reaches a
   year without one is not settled until the rate is loaded (§10.8). This lists the
   missing years (since December 2026 a 28-day contract already reaches 2027); load
   each with a migration first:
   ```sql
   SELECT DISTINCT extract(year FROM d)::int AS ejercicio
     FROM sofom.contratos_mutuo c,
          generate_series(c.fecha_inicio, c.fecha_vencimiento - 1, interval '1 day') d
    WHERE c.estado = 'VIGENTE'
   EXCEPT SELECT ejercicio FROM kyc.parametros_fiscales;
   ```
2. **The rehearsal** on the staging copy (step 1 above) runs the audit on real texts.
   If it stops, see "If the audit stops" below.
3. **Liquidity** is unchanged on the first day: nothing has been withheld yet.

**Apply** as in step 4. Between the migrate job and the new backend, the old binary
cannot settle a contract: it pays interest gross, and the database now refuses that
(`SC_ISR_SIN_RETENCION`, logged as an error). No money moves; the worker retries on
its next cycle, and the new binary settles them. Keep the window short: apply the
backend right after the migrate job.

**Verify** (besides step 5):

- the migrate log shows the audit's counts, zero for the texts clients read;
- the first settlement after the release has its `RETENCION_ISR` and its row in
  `sofom.isr_retenido`, and `GET /api/v1/operaciones/isr` shows it in its month;
- a client's Tax Center shows the ISR withheld, and the PDF routes answer
  (`/api/v1/wealth/documentos/{id}/pdf`, `/api/v1/wealth/impuestos/constancia.pdf`).

**If the audit stops** (`SC_NOTA_NO_NEUTRAL`): nothing changed, and the old binary
keeps running. Each id it names is a text a client has already read that names an
AML matter: report it to compliance as a possible tipping-off incident (§10.5), not
as a data fix. Compliance decides the neutral wording, the DBA replaces the text as
the schema owner under that incident ticket (§10.4), and the migrate job runs again.

**Rollback.**

- **Fix forward** with a new migration: the normal path.
- **The binary alone** can go back to the previous image. It still reads the
  schema, but it cannot settle a contract (the database refuses gross interest) and
  does not show the withholding: contracts wait, with no money moved, until a fixed
  binary is deployed.
- **Never** drop or empty `sofom.isr_retenido` or remove a `RETENCION_ISR`: they
  record tax withheld from clients and owed to the SAT, and the SOFOM ledger is
  hash-chained and immutable. Undoing a withholding is a correcting entry that the
  treasury and the tax advisor decide, never a delete.
- **The client-text rule** is not rolled back: the console already refused those
  words.
- **Restoring the backup point** is step 6's business decision.

### 6.2 Migration `0034`: linking a bank account with a 1-cent check

It closes the production gap of roadmap item 16: outside `MODO_DEMO`, a client links a
bank account in their own name because the bank confirmed the holder. What it changes:

- **`ifpe.verificaciones_clabe`**, one row per attempt:
  - the 1-cent order, from the institution's operating account to the client at the
    CLABE;
  - what the provider reports: the settlement, a return's cause, the CEP's holder;
  - who asked: the session, IP and device.

  The states are `PENDIENTE_ENVIO → ENVIADA → VERIFICADA | RECHAZADA_TITULAR |
  FALLIDA`. Nothing is deleted, and the order and who asked never change. A client
  reads its own rows' status and dates (RLS and column grants), never the holder the
  bank reported. `sc_spei` (the dispatcher and the signed webhooks) records what the
  provider reports, and the auditor reads everything.
- **The database links the account.** On `VERIFICADA` it inserts the linked account
  (origin `VERIFICACION`) in the same transaction. It accepts one only from a
  `VERIFICADA` row of the same client and CLABE whose holder matches the KYC name
  (`ifpe.titular_coincide`: `0016`'s normalization, plus SPEI's 40-character cut). An
  account with origin `DEMO` is linked, and receives a withdrawal, only while
  `kyc.parametros.permite_proveedor_simulado` is set (startup sets it from
  `MODO_DEMO`).
- **Asking for one** needs:
  - the client's own live session, with a step-up window open (`0022`);
  - a client who can operate;
  - a valid external CLABE, neither ours nor active for anyone;
  - at most 3 accounts linked or in verification, and 5 verifications in 24 hours,
    per client.

  **Retiring** one needs the same window and is final.
- **The security log** gets four events: `CLABE_VERIFICACION_INICIADA`,
  `CUENTA_VINCULADA`, `CLABE_VERIFICACION_RECHAZADA` and `CUENTA_VINCULADA_RETIRADA`.
  Each carries the CLABE's last four digits only.
- **The backend:**
  - `POST /api/v1/wealth/linked-accounts/link` and
    `POST /api/v1/wealth/linked-accounts/{id}/retire`;
  - the new fields of `GET /api/v1/wealth/linked-accounts`: verifications, limits and
    `linking_available`;
  - the webhook `POST /api/v1/spei/webhook/cep`, and the holder on
    `/spei/webhook/estado` (`nombreBeneficiario`).

  The SPEI dispatcher sends and follows the cents, as it does withdrawals
  (`SPEI_DESPACHO_INTERVALO_MS`).

**The operating account.** The cents leave an account of the institution at the SPEI
participant, never a client's:

| Variable | Meaning |
|---|---|
| `SPEI_VERIFICACION_CLABE` | Its 18-digit CLABE. It must pass the check digit and lie outside `CLABE_PREFIJO` (the clients' range), or the backend does not start |
| `SPEI_VERIFICACION_NOMBRE` | Its holder as SPEI shows it (SPEI's characters, at most 40) |
| `SPEI_VERIFICACION_RFC` | Optional: its RFC (12 or 13 characters) |
| `SPEI_VERIFICACION_ESPERA_HORAS` | Hours from the cent's dispatch to its CEP before the verification fails (1 to 240; 48 by default) |

- **Where to set them.** `app_environment` on AWS, `deploy/compose.env` on a single
  host; none is a secret. The CLABE and the name go together: one without the other
  stops startup. With both empty, linking answers 503 `VINCULACION_NO_DISPONIBLE`,
  and accounts already linked keep receiving withdrawals.
- **Funding and reconciliation (treasury).**
  - Each verification costs MXN 0.01 plus the participant's fee per transfer, at
    most 5 per client a day. A returned cent comes back to the account.
  - The cents never touch a client's balance or the custody reserve, so they are not
    in the client ledger. Reconcile the account against `ifpe.verificaciones_clabe`:
    one row per cent, with its tracking key, its date and its result.
  - An empty account makes the participant refuse the cents. The verifications then
    fail (`FALLIDA`), and clients can try again within their daily five.
- **The holder must come back.** For each settled cent the participant reports the
  beneficiary on its CEP: the name and, since `0035`, the RFC or CURP when the bank
  reports it (§6.3). Through either path:
  - the gateway (`Pasarela::titular_cep`; STP's does not, §10.9);
  - signed webhooks: `/spei/webhook/estado` with `nombreBeneficiario`, or
    `/spei/webhook/cep`, with `SPEI_WEBHOOK_SECRETO` and the webhook allowlist as
    for the other SPEI webhooks (§2.2). With STP, your relay posts them (§10.9).

  Without it, every verification fails after `SPEI_VERIFICACION_ESPERA_HORAS`.
- **When linking turns on.** `linking_available` needs the operating account **and**
  a gateway that sends money: STP (§10.9), or the simulated one with `MODO_DEMO`.
  - Outside `MODO_DEMO` without `STP_*` there is no gateway: linking answers 503, and
    so do withdrawals (`SPEI_NO_DISPONIBLE`).
  - The database also refuses the simulated gateway's verifications outside
    `MODO_DEMO` (`SC_VERIFICACION_CLABE_SIMULADA`).

**Before the release** (read-only queries, as in §6.1):

1. **The audit.** The migration starts by counting the linked accounts. An active one
   with origin `VERIFICACION` has no verification to back it (no flow created one
   before `0034`), and it stops the migration (`SC_MIGRACION_0034`). This lists the
   accounts; production should have none with that origin:
   ```sql
   SELECT origen, estado, count(*) FROM ifpe.cuentas_vinculadas GROUP BY 1, 2;
   ```
   If one appears, compliance decides. The DBA retires it as the schema owner under
   that ticket (`UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA' WHERE id =
   '<id>'`, which is final), and the migrate job runs again. Active `DEMO` accounts
   are only counted (the `NOTICE` in the migrate log). From `0034` on, outside
   `MODO_DEMO`, they neither show nor receive withdrawals.
2. **The operating account.** Set it in the release's environment (above) and check
   it with the treasury: the CLABE, the holder's name exactly as the participant
   registers it, and its funding.
3. **The rehearsal** on the staging copy (step 1 above) runs the audit on real data.

**Apply** as in step 4: migrate, then the backend, then the frontend.

- An old backend on a migrated database keeps working: it never touches the new
  table, and it retires no account.
- The new backend needs the migration: its listing reads the verifications.
- The new frontend needs the new backend. Against the old one the linked accounts do
  not load (the answer lacks the new fields), and a withdrawal's receipt cannot be
  read although the withdrawal is sent (repeating it returns the same one). Deploy
  the backend first.
- The old frontend against the new backend works as before, without linking: it
  ignores the new fields.

**Verify** (besides step 5):

- the migrate log shows the audit's counts, zero for `VERIFICACION`;
- `GET /api/v1/wealth/linked-accounts` answers `linking_available: false` until STP
  is configured (§10.9), and `true` once it is;
- once it is, a test link from an employee's own account, on staging and then in
  production:
  - the cent leaves the operating account, the holder matches and the account is
    linked;
  - the employee's security log shows `CLABE_VERIFICACION_INICIADA` and
    `CUENTA_VINCULADA`;
  - another person's account is refused (`name_mismatch`).

**Rollback.**

- **Fix forward** with a new migration: the normal path.
- **The binary alone** can go back to the previous image, with the previous frontend.
  It ignores the verifications: those in flight wait for the new binary, and one
  older than `SPEI_VERIFICACION_ESPERA_HORAS` then fails (the client tries again).
  Accounts linked meanwhile stay linked and receive withdrawals.
- **Turning linking off** needs no rollback: empty `SPEI_VERIFICACION_CLABE` and
  `SPEI_VERIFICACION_NOMBRE` and restart. Linking answers 503, and the linked
  accounts keep working.
- **Never** delete a verification or a linked account: they are the evidence that the
  bank confirmed the holder, and the database refuses it. An account that must go is
  retired, for good.
- **Restoring the backup point** is step 6's business decision.

### 6.3 Migration `0035`: the RFC or CURP on the CEP

It closes residual risk 58. Until now a verification compared only the holder's name,
so a namesake passed: another person with exactly the client's name, holding that
CLABE. The CEP the participant relays may also carry the beneficiary's RFC or CURP
(`rfcCurpBeneficiario`). When the bank reports one, it must now be the client's too.
What it changes:

- **`ifpe.verificaciones_clabe.rfc_curp_devuelto`.** The RFC (with or without its
  homoclave) or the CURP the bank reported, normalized: capitals, no spaces or
  hyphens. NULL when the bank did not report it (`ND` or empty).
  - Like the holder, it is set once, when the verification ends from `ENVIADA`, and
    only with the holder.
  - `sc_spei` writes it and the auditor reads it. The client never reads it, and it
    is never logged.
- **The rule, `ifpe.rfc_curp_coincide`.** No value, or a generic SAT RFC
  (`XAXX010101000`, `XEXX010101000`), decides nothing: the name decides. Otherwise
  the value must be:
  - 18 characters: the client's CURP;
  - 12 or 13: the client's RFC;
  - 9 or 10, an RFC without its homoclave: the start of the client's RFC, which has
    exactly 3 characters more.

  Anything else, or a value the KYC file lacks, does not match: it fails closed. The
  backend applies the same rule (`verificacion::rfc_curp_coincide`) and compares its
  verdict with the database's before deciding. The tests check both agree on every
  case.
- **The decision.**
  - `VERIFICADA` needs the name **and** the RFC or CURP; the database refuses it
    otherwise (`SC_VERIFICACION_CLABE_TITULAR`).
  - `RECHAZADA_TITULAR` when either fails. A namesake is logged at WARN (`homónimo`,
    with the tracking key only), and the client sees `name_mismatch`, as for any other
    holder.
  - `FALLIDA` when the value is neither an RFC nor a CURP (the notification is also
    kept in `ifpe.spei_cuarentena`, without the value), or when the backend's verdict
    and the database's differ (logged at ERROR; it should never happen).
  - Linking an account with origin `VERIFICACION` checks the rule again (trigger
    `trg_cuentas_vinculadas_validar_rfc_curp`, `SC_CUENTA_VINCULADA_VERIFICACION`).
- **The webhooks** read `rfcCurpBeneficiario` on `/spei/webhook/estado` and
  `/spei/webhook/cep` (§10.9). Before `0035` it was ignored.

**Before the release.** Nothing to audit: existing verifications and accounts keep a
NULL value, which decides nothing, and the ones in flight end under the new rule.
Ask the participant, or your relay, whether the CEP carries `rfcCurpBeneficiario`.
Without it, verification stays by name alone, as before.

**Apply** as in §6, step 4: migrate, then the backend.

- An old backend on a migrated database keeps working: it never writes the new
  column, so it verifies by name alone, as before.
- The new backend needs the migration: its decision calls `ifpe.rfc_curp_coincide`
  and writes the new column.
- The frontend does not change.

**Verify** (besides step 5):

- the rule answers as documented (any role can run it):
  ```sql
  SELECT ifpe.rfc_curp_coincide(NULL,            'PEGJ800101AB1', NULL) AS sin_dato,      -- t
         ifpe.rfc_curp_coincide('XAXX010101000', 'PEGJ800101AB1', NULL) AS generico,     -- t
         ifpe.rfc_curp_coincide('PEGJ800101',    'PEGJ800101AB1', NULL) AS sin_homoclave, -- t
         ifpe.rfc_curp_coincide('PEGJ800101XYZ', 'PEGJ800101AB1', NULL) AS homonimo;     -- f
  ```
- an employee's test link on staging, with STP's test environment (§10.9): the CEP
  with the employee's RFC links the account; one with another RFC ends in
  `RECHAZADA_TITULAR`.

**Rollback.**

- **Fix forward** with a new migration: the normal path.
- **The binary alone** can go back to the previous image. It verifies by name alone
  (the database accepts a NULL value), so namesakes pass again until the new binary
  returns. The verifications it decides keep a NULL value.
- **Never** drop the column or the functions by hand: they are the evidence of what
  the bank reported, and the linked accounts' trigger depends on them.

### 6.4 Migration `0036`: allocated gold in a fideicomiso, and Business Treasury

It adds two products: the clients' allocated gold, held in an irrevocable
administration and custody trust (README, "Allocated gold in a fideicomiso"), and
the company record of a persona moral with its treasury roles (README, "Business
Treasury"). It closes launch blocker 25 in code for the gold (§12). What it
changes:

- **The role `sc_oro`** and, in `ifpe`:
  - the gold price, `precios_oro`: pesos a gram of fine gold, seeded `SIMULADO`
    at 2,350.0000, 50 bps a side, 30-second quotes;
  - the trusts, `reserva_oro`, with their shadow (`reserva_oro_ledger`) and the
    aggregate (`estado_reserva_oro`), and their bars, `lingotes_fideicomiso`;
  - the clients' gold accounts (`cuentas_oro`, `saldos_oro_ledger`) and the gold
    ledger (`transacciones_oro`, chained `SC-ORO-v1` with its head
    `ledger_oro_cabeza`);
  - quotes, conversions, transfers between clients and payments by SPEI
    (`cotizaciones_oro`, `conversiones_oro`, `transferencias_oro`,
    `pagos_oro_spei`);
  - the custody fee: `tarifas_custodia` (40 bp a year, in force from
    2026-01-01) and `cobros_custodia_oro`;
  - the fiduciary's attestations, `constancias_fideicomiso`;
  - the cut's gold tree: `cortes_reserva_oro`, `cortes_reserva_hojas_oro` and
    `cortes_reserva_lingotes_oro`.
- **In `kyc`:** the gold's tax lots (`lotes_fiscales_oro`), the company record
  (`empresas_perfil`) and the treasury roles (`usuarios_empresa`). Each new table
  comes with its triggers, RLS and grants. `kyc.clientes.tipo_persona`
  (`FISICA | MORAL`) is not new: it exists since `0001`.
- **Two invariants at every COMMIT:** the clients' milligrams equal the gold
  reserve (`SC_RESERVA_ORO_100`), and each trust's reserve is at most the fine
  weight of its bars in custody (`SC_LINGOTES_RESPALDO_100`).
- **It also:**
  - widens, with `NOT VALID` (a brief lock, no scan), the type and shape checks
    of `ifpe.transacciones` (`COMPRA_ORO`, `VENTA_ORO`) and the entity and
    channel checks of `aml.evaluaciones`, `aml.alertas` and
    `aml.operaciones_relevantes` (entity `ORO`; channels `COMPRA_ORO`,
    `ORO_ENVIADO`, `ORO_RECIBIDO`);
  - adds two columns with defaults to `aml.monitoreo_estado` (no rewrite);
  - replaces, with the same signatures, the shadow-balance, KYC
    (`kyc.puede_operar`, `kyc.fn_verificar_espejo_kyc`,
    `ifpe.kyc_permite_movimiento`) and AML functions that learn the gold, and
    recreates the AML coverage trigger with them;
  - replaces `ifpe.v_actividad` with the same columns: a gold conversion is a
    row with currency `XAU`;
  - builds a partial index on `ifpe.transacciones` (`ix_ifpe_tx_aml_oro`). It is
    empty for existing rows, but the build scans the ledger and blocks its
    writes meanwhile: on a large ledger, run it in a quiet window;
  - adds a deferred check on `ifpe.cortes_reserva`: once any gold has moved or
    any bar is in custody, a cut must commit the gold tree
    (`SC_CORTE_INCOMPLETO`).
  - notifies the vault's channel (`sc_boveda`) when a client's gold changes: the
    socket gets a snapshot at the same `seq`, over the same connection (§10.6).

**Before the release.**

- Nothing to backfill: no client holds gold and no company has a record.
- **Companies already registered.** The sign-up offered *Company* before `0036`,
  but remote verification refused it (`KYC_SOLO_PERSONA_FISICA`), so such
  accounts are still pending. They can now file their record from
  `/dashboard/verify`. List them for the KYC desk:
  ```sql
  SELECT estatus_kyc, count(*) FROM kyc.clientes WHERE tipo_persona = 'MORAL' GROUP BY 1;
  ```
- **Gold stays closed in production** until §10.11 is done: outside `MODO_DEMO`
  a simulated price is never quoted (503 `ORO_NO_DISPONIBLE`) and demo trusts
  are ignored. The Vault still shows the gold card, its buttons disabled ("Gold
  isn't trading right now"), and its description of the trust ("Held as
  segregated, numbered bars by an irrevocable custody trust"). Legal decides
  whether that description may show before the trust is signed (risk 62).
- **The wording.** The frontend now calls the platform a custody vault and
  treasury, never a bank (LIC art. 105). Legal reviews it before the release
  (risk 70).

**Apply** as in §6, step 4: migrate, then the backend, then the frontend.

- `sc_oro` reaches the app login through `migrar`, which grants every `sc_*`
  role (§6). A login provisioned by hand needs
  `GRANT sc_oro TO sc_app WITH INHERIT FALSE, SET TRUE`; the service logs an
  error at startup when its login lacks any of the thirteen roles.
- **An old backend on a migrated database keeps working while there is no gold:**
  it never converts, and its cuts need no gold tree while no gold has moved and
  no bar is in custody. Register the first real bar only after the new backend
  is in service: from then on, an old backend's cuts fail
  (`SC_CORTE_INCOMPLETO`).
- The new backend needs the migration. It also starts the custody fee worker
  (`CUSTODIA_ORO_INTERVALO_SEG`, 3600 s by default, 0 turns it off; Appendix A),
  which finds nothing to charge until clients hold gold.
- The new frontend against an old backend shows the gold card and the Treasury
  page with a load error (404). Deploy the backend first.

**Verify** (besides step 5):

- both invariants hold and nothing is held yet (as the schema owner):
  ```sql
  SELECT pasivo_clientes_mg, activo_reserva_mg FROM ifpe.estado_reserva_oro;  -- 0, 0
  SELECT fuente, operable FROM ifpe.precios_oro;                              -- SIMULADO, t
  SELECT count(*) FROM ifpe.reserva_oro WHERE es_demostracion;                -- 0 in production
  ```
- the rule for the texts a client reads now covers the company record's
  rejection reason, and refuses AML wording (any role can run it):
  ```sql
  SELECT ifpe.nota_neutral('Falta el folio mercantil del acta.') AS neutral,  -- t
         ifpe.nota_neutral('Rechazado por una alerta PLD')       AS pld;      -- f
  ```
- the next reserve cut reconciles, and `GET /api/v1/reserva/cortes/{id}/lingotes`
  answers with no trust (an empty gold tree until there are bars);
- for a test client, `GET /api/v1/ifpe/oro/cuenta` answers a zero `balance_mg`
  with `tradable: false` in its price, and `GET /api/v1/ifpe/oro/cotizacion`
  answers 503 `ORO_NO_DISPONIBLE` (no oracle price yet);
- on staging with `MODO_DEMO`, the smoke test's gold and Business Treasury
  blocks pass (Appendix C).

**Rollback.**

- **Fix forward** with a new migration: the normal path.
- **The binary alone** can go back to the previous image only while no gold has
  moved and no bar is in custody. After that, the old backend cannot publish a
  cut (`SC_CORTE_INCOMPLETO`), answers 500 on the activity of a client with a
  gold conversion, leaves the conversions' cash out of its statements and the
  gold out of the vault and the Tax Center. Roll forward instead.
- **Never** drop the gold tables, the ledger, the bars, the trusts, the lots or
  the company records: they are immutable evidence of what clients hold, what
  backs it and who verified a company, and the reserve cuts reference them.

### 6.5 Migration `0037`: acting for a company by role, beneficial owners, the price oracle and the agreements

It closes launch blocker 23 and risk 61 in code, closes the rate feed of risk 53 in
code, and closes part of risks 67 and 68 (§12). What it changes:

- **The role `sc_oraculo`** and `ifpe.observaciones_oraculo`, the oracle's
  observations: XAU/USD, USD/MXN and XAU/MXN with the time they were observed.
  - The database checks each one: not older than the price's maximum age, at most
    5 s in the future, newer than the last, XAU/MXN within 0.5 % of
    XAU/USD × USD/MXN, and no jump of more than 10 % against a price still in force.
  - It derives the price per gram (XAU/MXN ÷ 31.1034768, to 4 decimals) and the mid
    rate, and writes both to `ifpe.precios_oro` and `ifpe.tasas_cambio` with source
    `ORACULO`.
  - `sc_oraculo` can only insert observations. The spread, the quotes' validity,
    the maximum age and `operable` stay the schema owner's. Observations are
    immutable.
- **Acting for a company** (README, "Business Treasury"):
  - `kyc.actor_empresa()` reads the person the backend sets in `sc.actor_empresa`,
    next to `sc.cliente_actual` (the company);
  - with a person set, BEFORE INSERT triggers on the three ledgers
    (`ifpe.transacciones`, `ifpe.transacciones_divisas`, `ifpe.transacciones_oro`)
    call `kyc.autorizar_por_papel`. A movement needs `ADMIN_TESORERIA` or
    `OPERADOR_PAGOS`. A debit counts against an operator's limits, per operation
    and per Mexico City day: a database transaction counts its largest debit once,
    gold at the reference price and dollars at the mid;
  - the treasury roles, the beneficial owners and accepting an agreement for the
    company need `ADMIN_TESORERIA`; `AUDITOR_EXTERNO` writes nothing;
  - `kyc.usuarios_empresa` gains `limite_operacion_mxn` and `limite_diario_mxn`,
    a payments operator's limits: set when the role is granted, never changed, NULL
    for the other roles;
  - `kyc.operaciones_empresa` (immutable) records every such write: who, with which
    role, what, for how much and in which transaction.
- **Beneficial owners** (*beneficiarios controladores*):
  `kyc.beneficiarios_controladores` and `kyc.bajas_beneficiarios_controladores`,
  append-only (a removal is a row with its reason).
  - Each records the full name, CURP (required for Mexican nationals), RFC,
    nationality, direct or indirect ownership (`NUMERIC(5,2)`), control mechanism
    and identity document.
  - The current ownership never adds up to more than 100.00. A company cannot
    become `VERIFICADA` without at least one
    (`SC_BENEFICIARIOS_CONTROLADORES_REQUERIDOS`), and a verified one cannot remove
    its last.
  - They are registered by the company's own session or its `ADMIN_TESORERIA`, with
    the step-up window open, and read under RLS.
- **The agreements:**
  - `kyc.contratos_legales` holds the full text of each version of `IFPE_CUENTA`,
    `FIDEICOMISO_ORO`, `BROKER_MERCADO`, `SOFOM_MUTUO` and `AVISO_PRIVACIDAD`, with
    the SHA-256 the database computes over its UTF-8 and the time it takes effect;
  - `kyc.aceptaciones_contratos` holds each acceptance: the client, who accepted
    (the client, or the company's treasury admin), the version, the digest accepted
    (it must be that version's), the IP, the browser and the step-up session;
  - both are immutable. A demonstration text is accepted only while the simulated
    provider is allowed (`kyc.parametros.permite_proveedor_simulado`: `MODO_DEMO`).
- **Nothing is rewritten:** the two limit columns are nullable, the new tables start
  empty, and nothing needs a backfill. RLS covers the four tables a client reads.

**Before the release.**

- **Companies verified before `0037`** keep their state, but have no beneficial
  owners: the rule applies when a record becomes verified. List them, and ask each to
  declare its owners in Treasury (as the schema owner):
  ```sql
  SELECT e.cliente_id, e.razon_social
    FROM kyc.empresas_perfil e
   WHERE e.estado = 'VERIFICADA' AND (SELECT cuantos FROM kyc.beneficiarios_vigentes(e.cliente_id)) = 0;
  ```
- **Payments operators granted before `0037`** have no limits, so they cannot move
  money for the company. The company revokes the role and grants it again with
  limits:
  ```sql
  SELECT empresa_id, usuario_id
    FROM kyc.usuarios_empresa
   WHERE rol = 'OPERADOR_PAGOS' AND estado IN ('PENDIENTE', 'ACTIVO') AND limite_operacion_mxn IS NULL;
  ```
- **The agreements stay empty in production** until legal's texts are published
  (§10.14). Outside `MODO_DEMO` the backend seeds none, and `/dashboard/agreements`
  says no text is published yet.
- **The price oracle can come later** (§10.13). Without `ORACULO_*`, outside
  `MODO_DEMO`, gold and the dollar do not quote (503), as before.
- **Single host:** run `scripts/generate-secrets.sh` again before `up`. It creates
  the new `price_oracle_api_key` empty, and compose refuses to start without the file.

**Apply** as in §6, step 4: migrate, then the backend, then the frontend.

- `sc_oraculo` reaches the app login through `migrar`, which grants every `sc_*`
  role (§6). A login provisioned by hand needs
  `GRANT sc_oraculo TO sc_app WITH INHERIT FALSE, SET TRUE`; the service logs an
  error at startup when its login lacks any of the fourteen roles.
- **An old backend on a migrated database keeps working.** It never sets
  `sc.actor_empresa`, so the new triggers let its writes through, and it never
  writes the new tables. It has no route to declare beneficial owners, so its KYC
  desk cannot verify a company (422 `BENEFICIARIOS_CONTROLADORES_REQUERIDOS`).
  Verify companies only with the new backend.
- **Deploy the backend before the frontend.** The new frontend needs `/legal/*`,
  `/empresa/actuacion` and the beneficial owners' routes.
- **Roll back in the opposite order:** the frontend first. An old backend ignores
  `X-Empresa-Id`, so a page acting for a company would act on the person's own
  vault. A tab still acting for a company stops by itself when its role check
  answers 404.

**Verify** (besides step 5):

- with the oracle configured (as the schema owner):
  ```sql
  SELECT fuente, precio_gramo, precio_en FROM ifpe.precios_oro;                 -- ORACULO, a recent time
  SELECT fuente, tasa_media, tasa_en FROM ifpe.tasas_cambio WHERE moneda = 'USD'; -- ORACULO, a recent time
  SELECT count(*), max(observado_en) FROM ifpe.observaciones_oraculo;            -- growing
  ```
- `GET /api/v1/legal/contratos` answers `[]` until legal publishes, then each
  version in force with its `hash_contenido`. In production
  `SELECT count(*) FROM kyc.contratos_legales WHERE es_demostracion` answers 0;
- for a company, `GET /api/v1/kyc/empresa/beneficiarios-controladores` lists its
  owners, and a member's `GET /api/v1/empresa/actuacion` with `X-Empresa-Id` answers
  their role and permissions;
- on staging with `MODO_DEMO`, the smoke run's Business Treasury block (a beneficial
  owner, acting for the company, an agreement accepted with its PDF) and the AML
  run's Corporate KYC tab pass (Appendix C).

**Rollback.**

- **Fix forward** with a new migration: the normal path.
- **The binary alone** can go back to the previous image, with the frontend first
  (above). The old backend ignores the new tables, the limits and `X-Empresa-Id`.
  Nobody can act for a company, declare a beneficial owner or accept an agreement
  until the new image returns. Without the oracle's worker, gold and the dollar stop
  quoting once the last price is older than its maximum age.
- **Never** drop the observations, the delegated operations, the beneficial owners,
  their removals, the agreements or their acceptances. They are immutable evidence:
  the price history, who acted for a company, the identification of its owners, and
  what each client accepted.

---

### 6.6 Migration `0038`: four eyes on a company's payments, and the session behind each payment

It closes risks 67 and 36 in code (§12). **Do not apply it to production
until legal confirms the `ifpe.cuentas` model:** migrations are forward-only.

- **`kyc.solicitudes_pago_empresa`**, a company's payments waiting for a second
  person: an immutable copy of the payment and its SHA-256, who submitted it and who
  decided it with their sessions, 24 hours to decide, and links to the payment and to
  its row in `kyc.operaciones_empresa`. No role writes it directly: only the functions
  granted to `sc_kyc` and the payments' trigger do. The company's own sign-in cannot
  submit or decide one (`ck_pago_empresa_persona`), and a payment with gold cannot
  allow more than 0.5 % above what was on screen (`ck_pago_empresa_oro_maximo`).
- **`kyc.avisos_pago_empresa`**, the notifications: who can approve a payment, when it
  is submitted; whoever submitted it, when it is decided or expires. A trigger writes
  them with the payment, and `kyc.v_notificaciones` shows them. No email is needed.
- **`ifpe.fn_salida_autorizada`**, on every new SPEI order, transfer in pesos and
  transfer of gold: a company's needs its pending request (README, "Business
  Treasury").
- **`sesion_id`**, nullable, on `ifpe.transacciones`, `ifpe.spei_outbound`,
  `ifpe.transferencias_oro` and `ifpe.pagos_oro_spei`. `NULL` is only for the rows
  before `0038`: the backend writes no new payment without a session. It is not part
  of the ledger's hash chain, so the Proof of Reserve does not change.
- **Nothing is rewritten.** On a ledger of 2 000 000 rows (1.4 GB) it ran in 80 ms on a
  development machine. It still needs a brief exclusive lock on those four tables: run
  it with no long transaction open.

**Before the release.** A company needs two people with their own accounts: one who
submits (`ADMIN_TESORERIA` or `OPERADOR_PAGOS`) and another `ADMIN_TESORERIA` who
approves. Its own sign-in no longer pays. List the companies with fewer than two
treasury admins:

```sql
SELECT e.cliente_id, e.razon_social, count(u.id) AS treasury_admins
  FROM kyc.empresas_perfil e
  LEFT JOIN kyc.usuarios_empresa u ON u.empresa_id = e.cliente_id AND u.estado = 'ACTIVO' AND u.rol = 'ADMIN_TESORERIA'
 WHERE e.estado = 'VERIFICADA'
 GROUP BY 1, 2 HAVING count(u.id) < 2;
```

**Apply** as in §6, step 4: migrate, then the backend, then the frontend. Do not leave
a gap between the first two: a backend that was already running keeps query plans from
before the new columns and answers 500 to some reads of the ledger (`cached plan must
not change result type`) until it is replaced.

- **An old backend on a migrated database** keeps paying for individuals and refuses
  every payment out of a company (422 `APROBACION_REQUERIDA`): it has no way to ask
  for approval. The same holds after rolling the backend back.
- **An old frontend with the new backend** submits a company's payment but cannot read
  the answer, and says the receipt could not be read. Nothing was paid: the request
  waits in Treasury once the frontend is updated.
- Payments already ordered before the migration are not affected.

### 6.7 Migration `0039`: two operators for the gold registry, a company's documents and representative

It follows `0038` and waits with it: **do not apply it to production until legal
confirms the `ifpe.cuentas` model.** It closes the console half of risk 62, most of
risk 68 and, once turned on, risk 72 (§12).

- **The role `sc_custodia`** runs three functions and reads or writes nothing else.
  `migrar` grants it to the app login; with your own login, `GRANT sc_custodia TO sc_app
  WITH INHERIT FALSE, SET TRUE`.
- **`ifpe.solicitudes_custodia_oro`**: a change to the bars or an attestation, requested
  by one operator and decided by another (`ck_custodia_oro_cuatro_ojos`: another person
  and another session). Only the database's functions write it.
- **The lock.** `ifpe.fn_lingote_transicion` now writes the trust's row whenever a bar
  enters or leaves, also from SQL run by hand. Purchases lock and write that same row,
  so they wait for each other, and one working on an older snapshot fails instead of
  committing.
- **`kyc.documentos_empresa`** (append-only metadata, no files) and
  **`kyc.cambios_representante`** (reviewer and approver must be different people and
  sessions).
- **`nucleo.pasos_cuatro_ojos`**: who took each step of both, immutable.
- **Nothing is rewritten.** It adds nullable columns to `ifpe.lingotes_fideicomiso` and
  `ifpe.constancias_fideicomiso` (`NULL` for the rows registered before it) and touches no
  ledger table, so it does not grow with the ledger. It ran in 58 ms on an empty database.
  The gold ledger, the inventory hash and the reserve cuts stay the same.

**Before the release.** The gold registry and a change of representative need two people
with the role `OPERADOR`, each with their own two-step verification (§10.3).

**Apply** as in §6, step 4. An old backend works on a migrated database. The new
backend needs the migration, and so does the new frontend with its backend.

### 6.8 Migration `0040`: what `0039` left open

It follows `0039` and waits with it: **do not apply it to production until legal
confirms the `ifpe.cuentas` model.** It closes or narrows risks 2, 24, 28, 30, 36, 44,
45, 46, 47, 48 and 52 (§12).

- **The session behind each payment, for individuals too** (risk 36). `CHECK ... NOT
  VALID` on `ifpe.transacciones` (`TRANSFERENCIA`), `ifpe.transferencias_oro`,
  `ifpe.pagos_oro_spei` and `ifpe.spei_outbound`. The rows before `0038` stay as they
  are. A SPEI order from before this migration can still settle or be refunded, and
  nobody can insert a new one with an old date (`SC_SALIDA_SIN_SESION`).
- **Staff passkeys** (risks 2 and 47): `kyc.autenticadores_permitidos`, the approved
  models. It is empty, so staff keep only their TOTP until you approve one (§10.3).
- **Lost factors** (risk 48): `kyc.retiros_factor`. One operator asks, another decides,
  and it happens 24 hours later (§10.3).
- **Emails that survive a restart** (risk 30): `kyc.avisos_correo`, written with the
  change (§10.10).
- **Reminders** (risk 45): `ifpe.aclaraciones_recordatorios` (§10.7).
- **Notes a client reads** (risk 44): `ifpe.plantillas_nota`, also empty, and
  `ifpe.notas_por_aprobar` (§10.7).
- **Missing deposits** (risk 46): `ifpe.reclamos_deposito` and its steps (§10.7).
- **Late declarations** (risk 24): `kyc.declaraciones_complementarias` (§10.7).
- **Closed months** (risk 28): `ifpe.estados_cuenta`, one row per client and month,
  written the first time it is read. The database recomputes the SC-EDC-v1 hash from the
  ledgers and refuses anything else.
- **Activity totals** (risk 52): `ifpe.totales_actividad`, updated with the ledger in the
  same transaction. Accounts with earlier movements are filled in by the new backend,
  one at a time and outside the migration; until then their totals are added up on each
  read, as before.
- **Nothing is rewritten.** It scans no ledger table: new tables start empty, new columns
  are nullable or constant, and the constraints are `NOT VALID`. It ran in 106 ms on a
  ledger of 1 000 000 rows (728 MB) on a development machine. It needs a brief exclusive lock on the four payment
  tables: run it with no long transaction open. Balances, the reserve cuts and their
  hashes do not change.

**Before the release.**

- Two `OPERADOR` users with two-step verification (§10.3). From this migration on, one
  operator alone cannot close a clarification with a note in their own words.
- To let one operator answer common cases, a compliance officer approves texts first
  (`/admin/aml`, "Texts for clients"). No migration writes any: the wording is yours.

**Apply** as in §6, step 4: migrate, then the backend, then the frontend.

- **An old backend on a migrated database** keeps paying, but it cannot close a
  clarification (`SC_NOTA_SIN_APROBAR`, 500), and a change of beneficiaries or linked
  accounts may be emailed twice: by it, and later by the new one.
- **Rolling back the backend** has the same limits. The emails left in
  `kyc.avisos_correo` go out when the new one returns, for up to 10 attempts.

## 7. DNS and TLS

- **Records.**
  - **AWS:** an ALIAS record (Route 53) or a CNAME to `alb_dns_name`.
  - **Single host:** A (and AAAA only with IPv6 on the edge network, §5.2) records to
    the host.
  - **Both:** add a CAA record.
- **TLS 1.3 only** on both paths. Clients that cannot speak TLS 1.3 cannot connect; any
  change is a documented risk decision.
  - **AWS:** the ALB policy is `alb_ssl_policy`.
  - **Single host:** `nginx/snippets/tls.conf`. It offers the hybrid post-quantum key
    exchange `X25519MLKEM768`.
- **HSTS:** `max-age=63072000; includeSubDomains`. Once browsers have seen it, every
  subdomain must serve HTTPS for two years. `preload` is not set; submit to the preload
  list only after that decision.
- **Certificates.**
  - **AWS:** ACM issues and renews them automatically while the validation records
    exist.
  - **Single host:** certbot (§5.5).
  - **Monitor expiry either way.**
- **Unknown host names.** nginx aborts the TLS handshake for an unknown SNI and answers
  421 when the Host header differs from the SNI. It closes plain-HTTP connections for
  unknown hosts. Scanners walking IP ranges see neither the certificate nor the site.

---

## 8. Secrets and rotation

### 8.1 Inventory

| Secret | AWS | Single host (`secrets/`) | Read by | Suggested rotation |
|---|---|---|---|---|
| Schema owner password | RDS-managed secret | `db_owner_password`, `database_url_owner` | migrate; on AWS also DBAs holding the `dba-tunnel` policy (§4.1) | RDS automatic / every 90 days |
| PostgreSQL superuser | — (RDS has none) | `postgres_password` | nobody (break-glass) | after any break-glass use; on staff change |
| `sc_app` password | `db-app/credentials`, `backend/DATABASE_URL` | `db_app_password`, `database_url` | backend; migrate sets it | 90 days |
| `JWT_SECRET` | Secrets Manager | `jwt_secret` | backend | 90 days (signs every session out) |
| SPEI / KYC webhook HMAC keys | Secrets Manager (+ `*_ANTERIOR`) | `*_webhook_secret` (+ `*_previous`) | backend; shared with the provider | per contract, at least yearly |
| `MFA_CLAVE_CIFRADO` (encrypts the staff's TOTP secrets) | Secrets Manager (+ `MFA_CLAVE_CIFRADO_ANTERIOR` during a rotation) | `mfa_encryption_key` (+ `_previous`) | backend; migrate during a rotation | yearly, or at once if exposed |
| Bootstrap operator password | Secrets Manager | `bootstrap_operador_password` | migrate (first creation only) | hand over; the operator enrolls two-step verification at first sign-in (with email in service, §10.10) and is then required to change the password before making any change (§5.8) |
| STP signing key, its passphrase and certificate (`STP_LLAVE_PRIVADA_PEM`, `STP_CLAVE_PRIVADA_PASS`, `STP_CERTIFICADO_PEM`) | Secrets Manager, with `enable_stp` | `stp_private_key`, `stp_private_key_passphrase`, `stp_certificate` (filled by hand, §5.4) | backend | with STP, before the certificate expires, or at once if exposed (§10.9) |
| Email provider API key (`CORREO_API_KEY`) | Secrets Manager, with `enable_email_provider` | `email_api_key` (filled by hand, §5.4) | backend | yearly, or at once if exposed (§10.10) |
| Price relay API key (`ORACULO_PRECIOS_API_KEY`) | Secrets Manager, with `enable_price_oracle` | `price_oracle_api_key` (filled by hand, §5.4) | backend | yearly, or at once if exposed (§10.13) |

**Never** put a secret in `deploy/compose.env`, `terraform.tfvars`, a CI variable, a
ticket or chat. On AWS, populate secrets as in §4 step 5.

### 8.2 Rotation on a single host (tested)

| Rotate | Command | Then |
|---|---|---|
| JWT | `sudo scripts/generate-secrets.sh --rotate jwt` | `docker compose ... up -d --force-recreate backend` |
| sc_app | `--rotate app` | in a quiet window: `up -d --force-recreate migrate backend` (migrate sets the new SCRAM verifier) |
| Webhook keys | `--rotate spei` (or `kyc`) | recreate the backend, then hand the new key to the provider. The old key moves to `*_previous` and stays accepted. Once the provider signs with the new key: `--clear-previous spei` and recreate the backend |
| Schema owner | `--rotate owner` | nothing else: the script sets the new password in the running cluster first, then rewrites the files |
| Superuser | `--rotate superuser` | as above |
| MFA key | `--rotate mfa` | `up -d --force-recreate migrate backend`: migrate re-encrypts every TOTP secret with the new key (its log says how many) while the backend accepts both. Only then `--clear-previous mfa` and recreate the backend. Clearing earlier locks out staff |

Always pass `--env-file deploy/compose.env` to the script as well.

After a rotation, a running container still shows the old secret file. That is how
Docker bind mounts work, and it is why nothing reads secrets after start-up and why
`scripts/db-client.sh` reads the current password on the host.

### 8.3 Rotation on AWS

See `terraform/README.md`, "Secrets": JWT (put a new value, then force a new
deployment); webhook keys (enable `*_ANTERIOR`, then swap); `sc_app`
(`terraform apply -replace=random_password.db_app`, run migrate at once, then redeploy
in a quiet window); the owner password (RDS rotates it); `MFA_CLAVE_CIFRADO` (five ordered
steps with `enable_previous_mfa_key`: the migrate task re-encrypts the TOTP secrets).

---

## 9. Production launch checklist

Each item needs evidence attached to the launch ticket (an output, a screenshot or a
link).

**Infrastructure**
- [ ] AWS account baseline in place: CloudTrail, GuardDuty, Config, Security Hub,
      region SCPs, AWS Backup with vault lock, log archive.
- [ ] Terraform state bucket hardened. `terraform plan` shows no drift.
- [ ] Two to three availability zones pinned. Multi-AZ RDS. Deletion protection on.
- [ ] Alarms wired to the on-call rota: ALB 5xx and target health, RDS CPU, storage and
      connections, proxy borrow timeouts, WAF blocks, ECS task failures.
- [ ] Restore drill done (RDS point-in-time restore to a scratch instance; single host:
      §5.9). Duration recorded.

**Security**
- [ ] Every CI gate green on the release commit (§3). No unexpired exception without an
      approver.
- [ ] `MODO_DEMO=false`: no `MODO_DEMO activo` warning in the backend log.
- [ ] Backend log shows `usuario=sc_app`, not the owner.
- [ ] Database unreachable from outside (§5.7 / security groups reviewed).
- [ ] TLS: TLS 1.2 refused; HSTS, CSP, X-Frame-Options and nosniff present.
- [ ] Provider allowlists set: `backend_egress_cidrs`, and the webhook CIDRs (WAF, or
      the nginx `allowlist/`; both refuse every webhook until they are listed). A test
      delivery from each provider is accepted.
- [ ] Every secret generated fresh for production. Nothing reused from staging.
- [ ] External penetration test of the deployed environment, with findings closed or
      accepted.
- [ ] **Launch blockers in §12 resolved or formally accepted.** Before the market
      trades for real, the custody attestations (item 25); before allocated gold is
      offered, the trust (item 62). Items 1 (email), 23 (the agreements), 57 (STP)
      and 61 (the gold price) are closed in code: the items below put them in
      service. Item 25 is closed in code for the gold.
- [ ] STP certified on its test environment (§10.9: the five steps, evidence
      attached), then configured with the production credentials. The backend log
      shows `pasarela=stp operativa=true`, and an employee's withdrawal settled.
- [ ] The relay forwards STP's notifications signed, with each cent's CEP (the name,
      and the RFC or CURP when the bank reports it), and the webhook secret is the
      same at both ends.
- [ ] Transactional email configured (§10.10): sending domain verified (SPF, DKIM,
      DMARC), and a reset requested for a staff test account that already enrolled
      two-step verification arrived with an `https://` link that worked once.
- [ ] A new staff test account, promoted as in §10.3, received the enrollment code by
      email and enrolled. Every staff address, the first operator's included, is a
      mailbox that person reads.
- [ ] Passkeys tried on a real iPhone and a real Mac with Safari: add one, sign in with
      it, and confirm a withdrawal (item 49; the automated tests run on Chromium).
- [ ] The agreements published (§10.14): legal delivered the full text of each
      version in force (account, gold trust, market, mutuum, privacy notice), the
      schema owner published them with their effective dates,
      `GET /api/v1/legal/contratos` lists them with their SHA-256, and a staff test
      account accepted one and opened its signed PDF. No demonstration text:
      `SELECT count(*) FROM kyc.contratos_legales WHERE es_demostracion` answers 0.
- [ ] The price oracle in service before gold or dollars are offered (§10.13): the
      relay running with its market data provider under contract, `ORACULO_*`
      configured, `ifpe.precios_oro` and `ifpe.tasas_cambio` at source `ORACULO`
      with a fresh time, the alert on the `ALERTA: sin precio fresco del oráculo`
      ERROR line, and a relay outage rehearsed (quotes answer 503, then resume).
- [ ] The backend sees the real client address: a sign-in from a known network shows
      that network's public IP in `kyc.sesiones`, not the proxy's. If it shows the
      proxy's, set `HTTP_PROXY_REDES` (Appendix A).
- [ ] The alert on the backend's `ALERTA:` ERROR lines set, and an email received after
      changing a test client's beneficiaries (§10.10).
- [ ] DBA access: the bastion is `Online` in Systems Manager, and the `dba-tunnel` policy
      is attached only to the named DBAs (ticket with a second approver).
- [ ] Every staff account enrolled two-step verification: one `MFA_ACTIVADO` row per staff
      member in `kyc.eventos_autenticacion`, and no staff row with `mfa_enabled = false`.

**Compliance and operations**
- [ ] At least two `CUMPLIMIENTO` users and one `AUDITOR` provisioned (§10.3), with
      the ticket and the second approver recorded.
- [ ] Bootstrap operator password handed over and the hand-over recorded; the operator
      enrolled two-step verification at the first sign-in and chose their own password
      (the console requires it, §5.8).
- [ ] At least two `OPERADOR` users with two-step verification: a note in an operator's
      own words, a client's lost factors and the gold registry each need two (§10.7).
- [ ] The texts operators send most often approved by a compliance officer (`/admin/aml`,
      "Texts for clients"), and the identity check for lost factors written (§10.3).
- [ ] Operators trained on the operations console (§10.7): the KYC review rules, the
      neutral wording of reasons and notes, reporting suspicions to compliance only, and
      the 45-day clarification target with its reminders.
- [ ] ISR withholding ready (§10.8): the LIF rate loaded for every year an active
      contract can reach, the alert on the `falta la tasa de retención de ISR` log
      line, the SOFOM capital that pays interest contributed, and the calendar of
      payments to the SAT agreed with the tax advisor.
- [ ] Linking bank accounts ready (§6.2, §6.3): the operating account set
      (`SPEI_VERIFICACION_*`, an STP CLABE) and funded, with the treasury's
      reconciliation against `ifpe.verificaciones_clabe`; the relay reports each
      cent's CEP holder; `linking_available` is `true`, and a test link from an
      employee's own account linked it while another person's account was refused.
- [ ] Allocated gold, if offered at launch (§10.11); otherwise it stays closed and
      these wait: legal's review of the product and the trust (item 62) and of the
      precious metals rules (item 69); the trust signed and registered with its
      bars, matching the fiduciary's inventory and its first attestation; the
      vault operator and the insurer contracted; the price oracle in service
      (§10.13); the custody fee approved and disclosed in the contract
      (item 66); `CUSTODIA_ORO_INTERVALO_SEG` set and the alert on its ERROR line;
      the halt (`operable = false`) rehearsed; the daily checks in the treasury's
      runbook; tax counsel's opinion on the gold's lots (item 65).
- [ ] No demo data in production: `SELECT count(*) FROM ifpe.reserva_oro WHERE
      es_demostracion` answers 0.
- [ ] Business Treasury ready (§10.12): the KYC desk trained on the console's
      Corporate KYC tab (the documents to check, the beneficial owners against the
      deed, the neutral rejection reasons) and two operators who can approve each other's
      requests (§6.7); compliance's channel for receiving the companies' documents (item 68); every company that pays has two people who can
      approve each other's payments (§6.6, item 67); companies
      verified before `0037` have declared their beneficial owners, and payments
      operators granted before it hold limits again (§6.5).
- [ ] Legal reviewed the platform's name and wording against LIC art. 105: a
      custody vault and treasury, never a bank, and no other reserved term (item 70).
- [ ] Provider contracts signed. Webhook keys exchanged through the agreed channel.
- [ ] CLABE prefix, reserve account, SOFOM cash account and the SPEI operating account
      set to the real values (`app_environment` / `deploy/compose.env`).
- [ ] Data residency confirmed: region `mx-central-1`, backups in-region.
- [ ] Runbooks for this document's procedures in the on-call wiki. Contacts for the
      providers and the custodian.
- [ ] Go/no-go signed by the release manager, security, compliance and the business
      owner.

---

## 10. Operations

### 10.1 Health endpoints

| Endpoint | Meaning | Used by |
|---|---|---|
| `GET /vivo` (internal only) | process alive; no database | container healthcheck (`synthetic-capital salud vivo`) |
| `GET /salud` | ready: answers 200 only when the database answers | ALB target group, uptime monitoring, nginx clients |
| `GET /nginx-salud` (127.0.0.1 only) | nginx alive | nginx container healthcheck |

A database outage turns `/salud` into 503 without restarting the backend, because the
liveness check never touches the database. nginx answers API clients with the JSON
`503 REINTENTAR`, which the frontend translates.

### 10.2 Releases without migrations

- **AWS:** set `backend_image_tag` / `frontend_image_tag` and apply. ECS rolls the
  services with a deployment circuit breaker and automatic rollback.
- **Single host:** set `BACKEND_IMAGE` / `FRONTEND_IMAGE`, then
  `docker compose --env-file deploy/compose.env up -d --wait`. Expect a second or two of
  503 while each container is recreated.

### 10.3 Provisioning internal staff

Internal users are provisioned by the schema owner, never by an environment variable in
production.

**Before promoting anyone,** put email in service (§10.10). The first sign-in sends a
code to the person's email; without a provider it answers 503
`CORREO_VERIFICACION_NO_DISPONIBLE` and the person cannot enroll or sign in. Staff who
already enrolled are not affected.

1. **The person registers.** They sign up in the app with their institutional email and
   a password they choose. It must be a mailbox only they read: not a shared one, an
   alias or a made-up address.
2. **The DBA promotes the account.** A second person approves the ticket first.
   ```bash
   sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
     "UPDATE kyc.credenciales SET rol = 'CUMPLIMIENTO'
       WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'oficial@bank.example.mx')"
   ```
   The roles are `OPERADOR`, `AUDITOR` and `CUMPLIMIENTO`. The statement must report
   `UPDATE 1`.
3. **Record it.** Attach the statement and its output to the ticket.
4. **Two-step verification.** The next sign-in asks the person, before anything else,
   for the code sent to their email (it works for 10 minutes) and then to set up an
   authenticator app (QR code and first code, within 15 minutes): staff never get a
   session from a password alone. Check the enrollment:
   ```bash
   sudo scripts/db-client.sh -- -c "SELECT evento, ip, ocurrido_en FROM kyc.eventos_autenticacion
     WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'oficial@bank.example.mx') ORDER BY id"
   ```
   Enroll right after the promotion: whoever holds the password and reads that mailbox
   binds the authenticator.

- **AWS:** the same statements through the Session Manager tunnel:
  `./scripts/db-tunnel.sh --outputs dba-tunnel.json --psql -- -v ON_ERROR_STOP=1 -c "..."`
  (§4.1).
- **Where they work:** `OPERADOR` in the operations console (`/admin/operaciones`,
  §10.7), `CUMPLIMIENTO` and `AUDITOR` in the compliance console (`/admin/aml`). Each
  lands on their own after signing in; the other console sends them back.
- **Revoking access:** set the role back to `CLIENTE` and revoke the sessions in the
  same statement (`tokens_validos_desde = now()`). Staff sessions last at most
  `JWT_TTL_PERSONAL_MINUTOS` (default 30).
- **Lost or replaced phone:** after verifying the person's identity out of band (and
  with a second approver), the DBA resets the second factor. The change is recorded as
  `MFA_DESACTIVADO`, and the next sign-in enrolls again, with a new code sent to their
  email:
  ```bash
  sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
    "UPDATE kyc.credenciales SET mfa_enabled = FALSE, totp_secret = NULL, totp_ultimo_paso = NULL,
            tokens_validos_desde = now()
      WHERE cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'oficial@bank.example.mx')"
  ```
  The application itself cannot do this: with the second factor on, only the schema
  owner may turn it off or change its secret (migration 0010). Have the person enroll
  at once: until they do, they cannot reset their password by email.
- **Passkeys for staff** (migration `0040`, optional). A passkey can stand in for the
  authenticator code, after the password; the authenticator app stays on. Only the
  models in `kyc.autenticadores_permitidos` are accepted, with their maker's
  certificate verified. To approve a model:
  1. From its maker's own documentation, get the model's AAGUID and the attestation
     root certificate. Never take either from the device or from a third party.
  2. Add the root to a PEM file the backend reads and name it in
     `WEBAUTHN_RAICES_ATESTACION_FILE` (a path inside the container; on a single host,
     mount it with an override file in `COMPOSE_FILE`, §5.13). Restart the backend.
  3. The DBA, with a second approver, writes the row. The fingerprint is of that root:
     ```bash
     openssl x509 -in root.pem -outform DER | sha256sum
     sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
       "INSERT INTO kyc.autenticadores_permitidos (aaguid, nombre, raiz_sha256, autorizado_por)
        VALUES ('<aaguid>', '<model>', decode('<sha256>', 'hex'), '<ticket and approvers>')"
     ```
  4. Each person adds theirs from "Your sign-in", at the top of their console.

  To withdraw a model, set its `retirado_en = now()`: its passkeys stop working at once.
- **A client lost every factor** (passkeys, authenticator app and recovery codes; a
  client with any one of them left recovers alone). In the operations console, "Lost
  sign-in factors" (migration `0040`):
  1. One operator verifies who the client is, out of band, and requests it with how they
     checked.
  2. Another operator approves it or not. Neither can be the client.
  3. 24 hours later the backend removes the factors and closes the client's sessions. It
     checks again that both operators still hold their role and cancels it if not.

  The client is told of each step by email and in the app, and can cancel it from the
  Security page. The client then signs in with their password and adds a new factor with
  a code sent to their email. Each step is in the client's security log and in
  `nucleo.pasos_cuatro_ojos`. **Suspect fraud?** Any operator can cancel it.
- **The same, without the console.** Only if it cannot be used: after verifying the
  person's identity out of band (and with a second approver), the DBA revokes their
  passkeys, with no wait. Each is recorded as `PASSKEY_REVOCADA` without a session, which
  the client's log shows as "Passkey removed by support":
  ```bash
  sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
    "UPDATE kyc.credenciales_webauthn SET revocada_en = now()
      WHERE revocada_en IS NULL
        AND cliente_id = (SELECT id FROM kyc.clientes WHERE email = 'client@example.mx')"
  ```
  Apart from the removal above, only the schema owner can revoke without the client's
  session (migration 0027).
- **Forgotten password:** the person uses "Forgot your password?". The link works once,
  expires in 30 minutes and revokes every session; two-step verification stays on, and
  with it on the reset does not lift a lockout (it ends by itself, 15 minutes after the
  failed try that caused it). Until an email provider is connected (§10.10), production
  sends no link.
- **Forgotten password, staff who have not enrolled yet:** no link reaches them, and
  the page does not say so (it answers as for any address). Otherwise their mailbox
  alone would be enough to reset the password and enroll. After verifying the person's
  identity out of band (and with a second approver), in one sitting:
  1. The DBA makes the account a client again. The statement never touches someone who
     has enrolled; it must report `UPDATE 1`:
     ```bash
     sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
       "UPDATE kyc.credenciales SET rol = 'CLIENTE', tokens_validos_desde = now()
         WHERE rol <> 'CLIENTE' AND NOT mfa_enabled
           AND cliente_id = (SELECT id FROM kyc.clientes WHERE lower(email) = lower('oficial@bank.example.mx'))"
     ```
  2. The person uses "Forgot your password?" and confirms, over the same out-of-band
     channel, that they changed it themselves.
  3. The DBA promotes the account again (step 2 above), and the person signs in and
     enrolls at once (step 4).

### 10.4 Break-glass database access

- **Single host:** `sudo scripts/db-client.sh --superuser` opens an interactive psql as
  `postgres`. Use it only under an incident ticket, and rotate it afterwards
  (`generate-secrets.sh --rotate superuser`). Routine work uses the owner (without
  `--superuser`).
- **AWS:** the DBA tunnel (§4.1) as the master user, under an incident ticket. RDS has no
  superuser to escalate to. Afterwards rotate the master user secret (Secrets Manager,
  "Rotate secret immediately"). ECS Exec stays disabled.

### 10.5 Incidents worth a runbook

| Symptom | First checks |
|---|---|
| `/salud` 503 | database up? (`docker compose ps db`, RDS events); backend log; connection limits (`DB_MAX_CONEXIONES`, proxy borrow timeouts) |
| A new staff member cannot finish the first sign-in | 503 `CORREO_VERIFICACION_NO_DISPONIBLE`: no email provider (§10.10). The code never arrives: `el correo de restablecimiento no se pudo enviar` or `demasiados correos en curso` in the log, the address, the spam folder. 422 `MFA_SIN_CONFIGURAR`: the QR code waited more than 15 minutes, start again |
| 429 for legitimate users | per-IP limits (`nginx/snippets/rate-limits.conf`, WAF rate rules); a carrier-grade NAT shares one address |
| 429 for everyone at once, and sessions show the proxy's IP | the proxy connects from a network the backend does not trust, so all clients count as one address: set `HTTP_PROXY_REDES` (Appendix A) |
| `ALERTA: un cambio de la cuenta quedó sin aviso por correo` | a client's beneficiaries or bank accounts changed and their address could not be read, so no email went out. The change stands: find the client by the line's `cliente_id` and tell them through a verified channel |
| A linked account stays pending and the relay gets 422 `CEP_INCONSISTENTE` | the CEP is not the cent's. The log names the fields that differ, never their values (§10.9) |
| Webhook deliveries refused (401/403) | HMAC key mismatch (rotation in progress? `*_previous` / `*_ANTERIOR`). A 403 means the source address is not listed: the allowlists start closed |
| migrate exits non-zero | its log: lock timeout (retry later), statement timeout (§6), checksum mismatch (an applied migration was edited: never deploy it) |
| Certificate near expiry | `certbot renew --dry-run`; the deploy-hook output; ACM validation records |
| Vault balances stop updating live (a refresh shows them) | backend log: `LISTEN sc_boveda` warnings (lost, not responding, cannot listen); the `/api/v1/vault/ws` upgrades (101) in the nginx or ALB access log; idle timeouts below 30 s (§10.6) |
| Gold quotes answer 503 `ORO_NO_DISPONIBLE` | `SELECT fuente, precio_en, antiguedad_maxima_seg, operable FROM ifpe.precios_oro`: a halt, an `ORACULO` price older than its maximum age (the feed stopped), or a `SIMULADO` price outside `MODO_DEMO` (§10.11) |
| Gold purchases refused with `ORO_SIN_EXISTENCIAS` | no active trust has free gold: the clients' gold has reached the bars in custody (the daily checks, §10.11); the treasury adds bars with the fiduciary |
| `SC_RESERVA_ORO_100`, `SC_LINGOTES_RESPALDO_100` or `SC_CORTE_INCOMPLETO` in the log | an integrity incident: the transaction was rolled back and nothing moved. Find the statement in the log (a bar taken out or written by hand? an old backend after `0036`, §6.4?), freeze manual changes, and escalate to the DBA and the treasury |

### 10.6 Sovereign Vault real-time channel

The vault's WebSocket (`GET /api/v1/vault/ws`, README "Sovereign Vault") adds the
following to operations.

- **One more database connection per task.**
  - Each backend task keeps one connection from its pool (`DB_MAX_CONEXIONES`,
    `backend_db_max_connections`) open for `LISTEN sc_boveda`.
  - Through RDS Proxy the connection is pinned, like every pooled connection.
  - It runs a `SELECT 1` probe every 30 s. That keeps it under the proxy's
    `idle_client_timeout` (minimum 60 s) and detects a connection that died
    silently.
  - When the connection fails, the task reconnects and every open socket gets
    a fresh snapshot. Each reconnect costs one vault read per socket.
  - Vault reads (snapshots and notified changes) take at most half of the pool
    at a time; the rest wait their turn. A browser's `resync` requests are
    served at most once per second.
- **Idle timeouts.**
  - The server pings each socket every 25 s and closes it after 75 s of
    silence.
  - Every hop must allow more than 25 s of idle time:
    - the ALB (`alb_idle_timeout_seconds`, default 90);
    - nginx (`proxy_read_timeout 90s` in `nginx/snippets/websocket.conf`);
    - any proxy in between.
- **Capacity.**
  - Each task holds up to `HTTP_MAX_CONEXIONES` sockets, and 5 per client.
  - These count separately from HTTP connections: an upgraded socket no longer
    holds an HTTP slot.
  - nginx allows 20 sockets per address.
  - Scale tasks for the expected open dashboards as well as for requests.
- **Deploys.** On SIGTERM every socket closes with 1001 and the browser
  reconnects to a new task. The task waits up to 2 s for those close frames
  before closing its database pool.
- **Migration `0012`** is additive, so the running binary keeps working: deploy
  migrate, then the backend, as in §6. What it does:
  - adds `seq` and `seq_xact` to `ifpe.cuentas`. These are constant defaults, so
    there is no table rewrite. Checking `seq >= 0` scans the accounts once while
    holding the table's lock;
  - adds the triggers;
  - builds two partial indexes. They are empty for existing rows, but each
    build scans `ifpe.spei_inbound` or `ifpe.spei_outbound` and blocks writes
    to it meanwhile.

  On large tables, run it at a quiet moment.
- **Migration `0013`** (market) is additive too: deploy migrate, then the
  backend. The new role `sc_mercado` reaches the app login through `migrar`,
  which grants every `sc_*` role (§6). The old binary keeps working: it never
  uses the new movement types, and the AML functions keep their signatures. What
  it does:
  - creates the `mercado` schema with the asset catalog (three assets with
    `SIMULADO` prices) and empty orders and positions;
  - widens the IFPE ledger's type and shape checks with `NOT VALID`. The new
    checks admit everything the old ones did, so there is no scan under the
    table's lock;
  - replaces seven AML functions with the same signatures and recreates the
    coverage trigger;
  - builds one partial index on `ifpe.transacciones` for market buys. It is
    empty for existing rows, but the build scans the ledger and blocks its
    writes meanwhile, so on a large ledger create it first with
    `CONCURRENTLY` (the migration uses `IF NOT EXISTS`).
- **Migration `0014`** (market catalog) only inserts two rows into
  `mercado.activos` (`STSLA` and `CETES28`, with `SIMULADO` prices). Deploy
  migrate, then the backend, which adds `GET /api/v1/market/assets`; the old
  binary quotes the new rows like any other. Without `MODO_DEMO` they stay
  hidden like every simulated price, so production lists nothing until the
  pricing oracle writes live prices (the catalog answers 503
  `MERCADO_NO_DISPONIBLE` meanwhile).
- **Migration `0015`** (limit and stop orders) is additive: deploy migrate,
  then the backend. The old binary keeps working on a migrated database: it
  never creates pending orders, so nothing is held, its market sales sell
  free units (all of them), and its reads ignore the new columns. What the
  migration does:
  - adds `saldo_comprometido` and `version_ordenes` to `ifpe.cuentas`, a
    `comprometido` shadow column and `cantidad_comprometida` to
    `mercado.posiciones`, all defaulting to 0 (no rewrite). Their checks, and
    the closed-account check now covering held cash, scan `ifpe.cuentas` and
    `mercado.posiciones` once under the table's lock;
  - widens the IFPE ledger's type and shape checks with `NOT VALID` (no
    scan) and recreates the market's two RLS policies on it;
  - replaces the liabilities trigger, the Merkle leaf view, the vault version
    trigger, the shadow-balance function, the KYC gate and the market order
    validator (same signatures);
  - creates `mercado.ordenes_pendientes` (empty) with its triggers, deferred
    checks, grants and RLS.

  Finish the rollout before clients place limit or stop orders: an old task
  would leave held cash out of the vault's total, and its reserve-cut replay
  does not know the new movements, so its cut fails closed (`SC_` integrity
  error, nothing published) until the task is replaced. The trigger engine
  runs in every backend task every `MERCADO_DISPARO_INTERVALO_SEG` seconds
  (default 5, 0 disables it); concurrent tasks are safe (account and order
  locks). The frontend reads the vault's new fields as 0 when an older
  backend omits them.
- **Migration `0016`** (linked accounts) is additive. It creates
  `ifpe.cuentas_vinculadas` (empty) with its triggers, grants and RLS, and
  `ifpe.nombre_comparable`. It also adds the nullable
  `spei_outbound.cuenta_vinculada_id`, with its index and trigger: no
  rewrite, and existing orders keep `NULL`.

  Deploy migrate, then the backend. Once the new backend serves, an
  own-account withdrawal (`/api/v1/ifpe/retiros` too) needs a linked
  account. Outside `MODO_DEMO` none is linked until a client links one
  through migration `0034`'s verification (§6.2), so production own-account
  withdrawals answer `CUENTA_NO_VINCULADA` until then. Third-party SPEI payments are a
  separate switch (next item). An old binary on a migrated database still
  sends own-account withdrawals without the check; finish the rollout
  before relying on the whitelist.
- **Third-party SPEI payments are off by default**
  (`SPEI_TRANSFERENCIAS_TERCEROS`, default `false`). With it off,
  `POST /api/v1/spei/transfer` answers 422
  `TRANSFERENCIAS_TERCEROS_NO_DISPONIBLES` before any money moves, so money
  leaves only for an account linked in the client's own name. The first
  release with this switch turns third-party payments off for every client.
  Turning them on is a product and compliance decision: set the variable in
  `deploy/compose.env` on a single host, or in `app_environment` on AWS.
- **Migration `0017`** (KYC declarations and agreements) adds nullable
  columns to `kyc.kyc_perfiles` and `kyc.parametros.contratos_version`
  (`2026-11`, a constant default), a trigger on `kyc.kyc_perfiles`, and a
  new `kyc.fn_sincronizar_cliente`. No table is rewritten. From then on the
  database refuses a KYC submission without the declarations and the
  agreements' version in force, so the submission path is not backward
  compatible:
  - an old backend on a migrated database cannot submit (the trigger
    refuses its requests with `KYC_DECLARACIONES_INCOMPLETAS`);
  - a new backend refuses the old wizard's requests (400 `VALIDACION`)
    until the new frontend serves.

  Either refusal leaves the client's attempts untouched. Deploy migrate,
  then the backend and the frontend together, at a quiet hour. Nothing
  else changes: deposits, trading and withdrawals are unaffected, and files
  already in review finish normally. Clients verified before the migration
  have no declarations on file (§12).
  - A declared PEP's file waits for a person: it appears in
    `GET /api/v1/operaciones/kyc/pendientes`, and an operator verifies or
    rejects it with `POST /api/v1/operaciones/kyc/{cliente_id}`, from the
    operations console (§10.7).
  - New agreement texts ship with a new version, in the same release:
    change the texts in `frontend/src/components/onboarding/agreements.ts`
    and raise `kyc.parametros.contratos_version` in a migration. A wizard
    opened before the release gets `KYC_CONTRATOS_DESACTUALIZADOS`, reloads
    the version and asks the client to accept again.
- **Migration `0018`** (asset positions in the Proof of Reserve) adds two
  tables for the asset trees and their leaves, nullable columns for the
  market anchor (on the cut) and each cash leaf's breakdown, and a deferred
  trigger on new cuts. The breakdown's constraint is added `NOT VALID`, so
  the large leaves table is not scanned (existing rows keep NULL). No table
  is rewritten, and published cuts and their proofs do not change.

  Publishing a cut is not backward compatible. From the migration on, a cut
  needs the market anchor, the breakdown and the asset trees, which only the
  new backend writes. An old binary on a migrated database fails closed
  (`SC_CORTE_INVALIDO`, nothing published); proofs keep coming from the last
  published cut, and a brand-new account's first proof answers an error
  until the new backend serves. Deploy migrate, then the backend, then the
  frontend or with it. The new frontend also works against an older
  backend, without the positions.
  - The auditor role now reads `mercado.posiciones` and
    `mercado.ledger_cabeza` to build the cut.
  - An open position whose client has no IFPE account blocks every cut
    (fail closed) until it is fixed: its leaf would have no identity.
- **Migration `0019`** (per-device sessions and the Security Center) adds
  `kyc.sesiones` and `kyc.preferencias_seguridad`, three nullable columns on
  `kyc.eventos_autenticacion` with a wider event catalog (its CHECK is
  replaced, which reads that small table once), and row-level security on
  the three tables. No table is rewritten.

  **Deploying it signs everyone out once**, clients and staff alike: the new
  backend refuses every access token issued before it (they name no
  session). Announce it, and switch the backend at a quiet hour. Order:
  migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never reads the
    new tables, and its event inserts still fit.
  - A new backend needs the migration (it opens a row per sign-in).
  - The new frontend against an old backend: the Security page cannot load,
    and signing out stays local to the browser; nothing else changes.
  - `JWT_TTL_MINUTOS` is now at least 1 (a session must end after it
    starts).
  - Operators revoking a person's sessions
    (`POST /operaciones/usuarios/{id}/revocar-sesiones`) now also close the
    rows, and the person's security log shows it, without the operator's IP.
- **Migration `0020`** (legal beneficiaries and the Document Inbox) adds
  `kyc.designaciones_beneficiarios` and `kyc.beneficiarios` with their
  triggers and row-level security, one more event in the security log's
  catalog (its CHECK is replaced, which reads that table once), a partial
  unique index on that table for the new event (none exist yet, so it
  builds at once), and `sc_kyc`'s INSERT on it, restricted by a policy to
  that event. No table is rewritten and no existing row changes. The
  Document Inbox needs no schema: it is derived from the ledgers.

  Order: migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never touches
    the new tables, and its event inserts still fit the catalog.
  - The new backend needs the migration: the beneficiaries routes use its
    tables.
  - The new frontend against an old backend: the Documents and
    Beneficiaries pages answer that they could not load (404 from the
    API); nothing else changes.
  - Statements are computed on every read from the whole of a client's
    ledger history; watch the latency of `GET /api/v1/wealth/documentos`
    for the oldest, busiest accounts (§12).
- **Migration `0021`** (the Tax Center) adds `kyc.parametros_fiscales`
  with the 2025 and 2026 rates, `kyc.formularios_w8ben` with its triggers
  and row-level security, three immutable SQL functions for Part I (the
  legal name with the ICU collation `und-x-icu`, which PostgreSQL builds
  with ICU provide: the official images and RDS do), one more event in the
  security log's catalog (its CHECK is replaced) with a partial unique
  index, and replaces 0020's policy for `sc_kyc` on the log with one that
  allows the two events. No table is rewritten and no row changes.

  Order: migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never touches
    the new tables, and the beneficiaries' event still passes the policy.
  - The new frontend against an old backend: the Taxes page cannot load
    (404); nothing else changes.
  - **Every fiscal year needs its row** in `kyc.parametros_fiscales`, added
    by a migration once the Ley de Ingresos de la Federación is published
    (normally in November for the next January). Without it the Tax Center
    shows no estimate for that year; it never guesses a rate.
- **Migration `0022`** (step-up authentication) adds the nullable
  `kyc.sesiones.step_up_valido_hasta` (no rewrite) with a CHECK that scans
  the sessions table once under a brief exclusive lock (requests wait, none
  fail), two triggers on that table, one on the beneficiaries' designations,
  two more events in the security log's catalog (its CHECK is replaced, which
  reads that table once), a policy for `sc_auth` on the log, and two column
  grants. No row changes.

  Order: **frontend, then migrate, then the backend, promptly.**
  - The new frontend against an old backend behaves as before: the old
    backend never answers `STEP_UP_REQUERIDO`, so the check never opens.
  - An old backend on a migrated database keeps working, except that saving
    beneficiaries fails (the database now requires the window, which only
    the new backend opens): keep that gap short.
  - The new backend needs the migration: every request reads the new column.
  - The old frontend against the new backend cannot withdraw, transfer or
    save beneficiaries (403 with the server's Spanish message), hence the
    frontend first.
  - Anything else that calls those routes (scripts, integrations) must call
    `POST /api/v1/auth/step-up` on the same session first, and retry with the
    same idempotency key.
  - `/api/v1/auth/step-up` is under `/api/v1/auth/`, so the edge's auth rate
    limit (5 per minute, burst 10, per IP) and the backend's own `auth` group
    apply to it; a client verifies at most every few minutes.
- **Migration `0023`** (savings plans) adds two new tables
  (`mercado.planes_ahorro`, `mercado.eventos_plan`) with their triggers, RLS
  and grants, three calendar functions, a deferred constraint trigger on
  `mercado.ordenes` that fires only for keys starting with `plan:`, and
  replaces the comment of `ifpe.cuentas.version_ordenes`. No existing table
  is rewritten and no row changes.

  Order: migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never touches
    the new tables, and no client key can start with `plan:` (they are
    always `cli:<client>:<key>`).
  - The new frontend against an old backend: creating a plan is refused (422
    `TIPO_ORDEN_NO_DISPONIBLE`, shown in English) and the Vault's Savings
    plans cannot load (404), so it stays hidden.
  - The scheduler runs in the trigger engine's pass
    (`MERCADO_DISPARO_INTERVALO_SEG`, default 5 s): with it set to 0, no
    plan buys. Every backend task runs it; the account and plan locks make
    each period buy at most once.
  - Purchases are due at 9:00 a.m. Mexico City time: deploys at that hour
    only delay them to the next pass (they stay due until processed).
- **Migration `0024`** (watchlist and price alerts) adds two new tables
  (`mercado.watchlist`, `mercado.alertas_precio`) with their triggers,
  indexes, RLS and grants, and three functions (the two caps and the vault
  notice). No existing table is rewritten and no row changes; the order
  history reads tables that already exist.

  Order: migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never touches
    the new tables.
  - The new frontend against an old backend: a star or a new price target
    fails with a message (404), the Price alerts card says its targets could
    not be loaded, and the Orders page's history cannot load. Deploy the
    backend first.
  - Alerts are checked in the trigger engine's pass
    (`MERCADO_DISPARO_INTERVALO_SEG`, default 5 s): with it set to 0, no
    target is ever reached. Every backend task runs it; the account lock
    makes each alert trigger once.
  - Nothing new to configure. The dashboard reloads the watchlist and the
    price alerts whenever a client's vault moves: two more small reads per
    move.
- **Migrations `0025` and `0026`** (SPEI clarifications, and the vault's
  notice of every SPEI step) add one table (`ifpe.aclaraciones_spei`) with
  its triggers, indexes, RLS and grants; extend the security log's event
  catalog (four `ACLARACION_SPEI_*` events, one per case and step, with
  column grants and RESTRICTIVE insert policies for `sc_ifpe` and
  `sc_spei`); and add AFTER triggers on `ifpe.spei_outbound` (a change of
  state or of operation date) and `ifpe.spei_inbound` (a deposit returned
  to the sender) that bump the client's `version_ordenes`. No existing
  table is rewritten and no row changes.

  Order: migrate, then the backend, then the frontend (or with it).
  - An old backend on a migrated database keeps working: it never touches
    the new table, and the new triggers only raise a version it already
    reads (the dashboard reloads a little more often).
  - The new frontend against an old backend: the Transfers page cannot load
    (404) and says so, and the ledger's Track links lead there. Deploy the
    backend first.
  - A settlement now takes the account's lock after the order's, as the
    refund of a returned order already did. A deadlock against a
    clarification opened on the same order at that moment aborts one of
    the two, which is retried whole.
  - Nothing new to configure. The SPEI operator works the clarifications
    through `/api/v1/operaciones/spei/aclaraciones`, from the operations
    console since migration `0032` (§10.7).
  - `GET /api/v1/spei/recibidos` and `/spei/transferencias` (client) no
    longer return an order's internal reason (`motivo`, `ultimo_error`) or
    a returned deposit's cause and reason: they could name the blocked
    persons list. An integration that read them from those routes uses the
    operator's routes.
- **Migration `0027`** (passkeys and recovery codes) adds five tables in
  `kyc` (`usuarios_webauthn`, `credenciales_webauthn`, `desafios_webauthn`,
  `lotes_recuperacion`, `codigos_recuperacion`) with their triggers, indexes,
  RLS and grants, seven events in the security log's catalog (its CHECK is
  replaced, which reads that table once) and a RESTRICTIVE insert policy for
  `sc_auth` on the log. No existing table is rewritten and no row changes.

  Order: **migrate, then the backend, then the frontend.**
  - An old backend on a migrated database keeps working: it never touches
    the new tables, and the new policy only concerns the new events.
  - The new backend needs the migration: every step-up check reads the new
    tables.
  - The new frontend against an old backend cannot load the Security page
    (the passkeys and codes answer 404), and "Sign in with a passkey" fails
    with a message. Deploy the backend first.
  - **Set the RP ID before the first client adds a passkey.** It defaults to
    the host of `FRONTEND_ORIGIN` (the public host name). If the app may
    later move to a subdomain, set `WEBAUTHN_RP_ID` to the registrable
    parent now: every passkey is bound to the RP ID, and changing it makes
    all of them useless (clients would sign in with their password and add
    new ones). `WEBAUTHN_ORIGENES` is the whole list of exact origins
    allowed, and it replaces the default (`FRONTEND_ORIGIN`): to add a second
    front end of the same domain, list both. The backend refuses to start if
    an origin is outside the RP ID. Set them in `app_environment` on AWS or
    in `deploy/compose.env` on a single host. Passkeys need HTTPS (browsers allow
    plain HTTP only on `localhost`).
  - The passkey sign-in routes are under `/api/v1/auth/`, so the edge's auth
    rate limit and the backend's own `auth` group apply. Expired ceremonies
    are deleted a day later by the passkey sign-ins themselves (500 at a
    time): nothing to schedule. The edge's `Permissions-Policy` restricts
    WebUSB (`usb=()`), not WebAuthn: security keys keep working.
  - From this release, a client with a passkey or two-step verification can
    no longer confirm a withdrawal with the password alone (risk 35). An
    integration that confirmed with `{ "password" }` gets 422
    `PASSKEY_REQUERIDA` or `CODIGO_MFA_REQUERIDO` for such clients.
- **Migration `0028`** (the Notification Center) adds one table in `kyc`
  (`notificaciones_leidas`: the read marks, with its triggers, RLS and
  grants), the read-only view `kyc.v_notificaciones` (`security_invoker`, so
  the client reads it with their own role), two functions that bound it
  (`notificaciones_inicio()`, the instant of the migration;
  `notificaciones_horizonte()`, 90 days), four indexes on tables it reads
  (`mercado.eventos_plan`, `mercado.alertas_precio` and two on
  `kyc.eventos_autenticacion`), and two triggers that announce
  `{tipo: avisos}` on `sc_boveda`. No existing table is rewritten and no row
  changes.

  Order: **migrate, then the backend, then the frontend.**
  - An old backend on a migrated database keeps working: it never reads the
    view, and `pg_notify` on a channel nobody is listening to is a no-op.
  - The new backend needs the migration: the notification routes read the
    view and write the marks.
  - The new frontend against an old backend shows an empty bell (the
    notifications answer 404). Deploy the backend first.
  - **Everything before the migration counts as read**, by design: a client's
    whole history would otherwise arrive unread. The instant is frozen into
    `kyc.notificaciones_inicio()` when the migration runs, so a replay on a
    fresh database gives a different instant — expected, and only ever
    affects what is *already* read.
  - Nothing to schedule: the marks of notifications older than 90 days are
    deleted by the client's own requests (`sc_kyc` may delete only those),
    and the view needs no refresh.
  - The counts are read per request and per announcement: with many sockets
    open, the bell's reads land in the vault channel's own read semaphore
    (half the pool), like a vault snapshot.
- **Migration `0029`** (the investor profile and the activity feed) adds one
  table in `kyc` (`perfiles_inversionista`: the profile's versions, with its
  triggers, RLS and grants), the methodology's pure functions
  (`kyc.opciones_perfil`, `respuestas_perfil_validas`, `puntaje_perfil`,
  `nivel_perfil`), the payload and the chain check (`kyc.payload_perfil`,
  `kyc.verificar_perfiles`, owner only), and the read-only view
  `ifpe.v_actividad` (`security_invoker`). It also replaces four objects of
  earlier migrations, each with one more event: the catalog `CHECK` of
  `kyc.eventos_autenticacion` (`PERFIL_INVERSIONISTA_ACTUALIZADO`), the
  `solo_eventos_kyc` policy (`sc_kyc` writes that event only for a version
  that exists), `kyc.v_notificaciones` (`CREATE OR REPLACE`, same columns)
  and the trigger that announces notifiable events. No existing row changes.

  Order: **migrate, then the backend, then the frontend.**
  - Replacing the catalog `CHECK` locks `kyc.eventos_autenticacion` while
    PostgreSQL re-checks every row: sign-ins and security changes wait for
    it (a few seconds per million events). Run it in a quiet window.
  - An old backend on a migrated database keeps working: no profile exists
    until the new backend writes one, and it never reads the new view.
  - The new backend needs the migration: both routes read the new objects.
  - **Rolling the backend back after clients have answered** is not free:
    the old backend's notification list refuses a kind it does not know, so
    a client with a profile saved in the last 90 days would get 500 from
    `/api/v1/wealth/notifications`. Roll forward instead, or ship the
    rollback with the new notification kind.
  - The new frontend against an old backend shows the two new pages with a
    load error (404). Deploy the backend first.
  - Nothing to schedule and nothing to backfill: the activity is the ledger,
    read per request, and a client has no profile until they answer.
- **Migration `0030`** (pesos and dollars, README "Pesos and dollars") adds
  the role `sc_divisas` and, in `ifpe`, the reference rate
  (`tasas_cambio`, seeded `SIMULADO` at 18.4500 with 30 bps a side and
  30-second quotes), the dollar custody (`reserva_divisas`,
  `estado_reserva_divisas`), the clients' dollar accounts
  (`cuentas_divisas`), the dollar ledger (`transacciones_divisas` with its
  head), quotes, conversions and the cut's dollar tree
  (`cortes_reserva_divisas`, `cortes_reserva_hojas_divisas`), each with its
  triggers, RLS and grants. It also:
  - widens the type and shape checks of `ifpe.transacciones` and the channel
    check of `aml.evaluaciones` with `NOT VALID` (a brief lock, no scan);
  - replaces, with the same signatures, the shadow-balance, KYC and AML
    functions of `0009`, `0013` and `0015` that learn the two new movement
    types and the `COMPRA_DIVISAS` channel, and recreates the AML coverage
    trigger with them;
  - replaces `ifpe.v_actividad` with four more columns at the end;
  - builds a partial index on `ifpe.transacciones` (empty for existing rows,
    but the build scans the ledger and blocks its writes meanwhile: on a
    large ledger, run it in a quiet window);
  - adds a deferred check on `ifpe.cortes_reserva`: once any dollar has
    moved, a cut must commit the dollar tree (`SC_CORTE_INCOMPLETO`).

  Order: **set the custody account, migrate, then the backend, then the
  frontend.**
  - `RESERVA_USD_INSTITUCION` and `RESERVA_USD_CUENTA` name the custody
    account that holds the clients' dollars. The bootstrap creates it once,
    when no dollar custody is active, and never renames it: set the real
    account before the first start of the new backend (compose now requires
    both; terraform takes them in `app_environment`). The defaults
    (`Banco Custodio USD`, `SC-IFPE-USD-001`) are for development.
  - `sc_divisas` reaches the app login through `migrar`, which grants every
    `sc_*` role (§6). A login provisioned by hand needs
    `GRANT sc_divisas TO sc_app WITH INHERIT FALSE, SET TRUE`; the service
    logs an error at startup when its login lacks any of the twelve roles.
  - An old backend on a migrated database keeps working: it never converts,
    and while the dollar ledger is empty its cuts need no dollar tree.
  - The new backend needs the migration.
  - **Production stays closed until a live rate.** The seeded rate is
    simulated: outside `MODO_DEMO` the quote answers 503
    `FX_NO_DISPONIBLE` and nothing converts. Opening it means a rate feed
    writing `ifpe.tasas_cambio` with `fuente = 'ORACULO'` and a fresh
    `tasa_en` (a rate older than `antiguedad_maxima_seg`, 300 s by default,
    stops quoting), `operable` to close it at once, and the regulatory
    standing below (risk 53).
  - **Rolling the backend back after a conversion** is not free: the old
    backend cannot publish a reserve cut once a dollar has moved, its vault
    leaves the dollars out of the client's total, and its activity does not
    know the conversions. Roll forward instead.
  - The new frontend against an old backend shows no dollars and the
    converter cannot quote (404). Deploy the backend first.
  - Nothing to backfill: a client's dollar account is created by their
    first conversion. Reconcile the dollar custody against the custodian's
    statement as for pesos: `ifpe.reserva_divisas.saldo` must equal what the
    bank holds.
- **Migration `0031`** (the corporate calendar) adds one table,
  `mercado.eventos_corporativos` (read by `sc_cliente`, `sc_mercado` and
  `sc_auditor`, written only by the schema owner), with its index and
  trigger, and inserts sample events for today's assets with dates relative
  to the day it runs. No existing object changes.

  Order: **migrate, then the backend, then the frontend.**
  - An old backend ignores the table. The new frontend against an old
    backend shows the calendar with a load error (404), and each asset's
    "Upcoming dates" says they could not be loaded. Deploy the backend first.
  - **The catalog needs an owner.** The seed covers two quarters of reports
    and attestations, eight weeks of CETES and three 28-day cycles; after
    that the calendar empties unless operations add events (with the
    owner's credentials, as for prices until the oracle). Without
    `MODO_DEMO`, only assets with a real price appear, so production shows
    the clients' own fixed-term maturities (projected from their contracts,
    nothing to maintain) and no market events until the oracle lists the
    assets (risk 54).
- **Migration `0032`** (the operations console, §10.7) adds one table,
  `ifpe.aclaraciones_pasos` (the staff trail of the SPEI clarifications:
  immutable, read by `sc_spei` and `sc_auditor`, written only by a trigger),
  three functions (`ifpe.operador_declarado`,
  `ifpe.fn_registrar_paso_aclaracion`, `kyc.fn_motivo_rechazo_neutral`, none
  executable by an application role) and two triggers: one on
  `ifpe.aclaraciones_spei` that records every step, the other on
  `kyc.kyc_perfiles` that refuses an operator's rejection reason the client
  should not read (`SC_KYC_MOTIVO`). It copies the existing clarifications'
  steps from the clients' security log (one row per step, without an
  operator). No table is rewritten and no existing row changes.

  Order: **migrate and the backend together, then the frontend.**
  - From the migration on, the database refuses a clarification step by the
    SPEI operator's role that does not name its operator
    (`SC_ACLARACION_SIN_OPERADOR`). The old backend names none: between
    migrate and the new backend, operators cannot move clarifications
    (500 `INTEGRIDAD`). Clients open them normally and KYC decisions are
    unaffected (the old backend already named the operator there). Deploy
    the backend right after migrate.
  - The new backend needs the migration (its queue reads the staff trail).
  - The new frontend against an old backend cannot open a case (404), and
    the clarification desk needs the queue's new columns (amount, client,
    target date), which the old backend does not send. Deploy the backend
    first.
  - **Rolling the backend back** keeps the old backend's clarification steps
    refused. If the rollback must last, the schema owner disables the trail's
    trigger for its duration and enables it again before the new backend
    returns; steps taken meanwhile are missing from the staff trail (the
    client's security log keeps them):
    ```bash
    sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
      "ALTER TABLE ifpe.aclaraciones_spei DISABLE TRIGGER trg_aclaraciones_e_pasos"
    # ... and before the new backend serves again:
    sudo scripts/db-client.sh -- -v ON_ERROR_STOP=1 -c \
      "ALTER TABLE ifpe.aclaraciones_spei ENABLE TRIGGER trg_aclaraciones_e_pasos"
    ```
    Removing the migration's objects is never needed (nothing else depends on
    them). The reason rule can stay: the old backend's rejections pass through
    it like the new one's.
  - Nothing to configure and nothing to schedule. The operator accounts are
    those of §10.3: they land on the console when they sign in.

### 10.7 Operations console (KYC/PEP decisions, company records and SPEI clarifications)

`/admin/operaciones` (README "Operations console") is where `OPERADOR` users work
the three queues that need a person: the KYC files in review (a declared PEP, or a
provider result that asks for a human), the company records (*personas morales*)
and the clients' SPEI clarifications.
Operators see no AML data there or anywhere: a file or a clarification of a client
under compliance review reads like any other.

- **Access.** An operator account (§10.3) with two-step verification. Clients are
  sent to their dashboard and compliance staff to `/admin/aml`; the API refuses
  every other role (403) and a staff session without the second factor.
- **KYC & PEP reviews, oldest first.**
  - A file cannot be approved below the provider's review threshold
    (`umbral_revision`) or with a failed check; the console says why and leaves
    only Reject.
  - A declared PEP is approved at High only (enhanced due diligence): the
    database makes the client PEP at `ALTO` on verification.
  - A rejection reason is what the client reads on their verification page: say
    what to fix (new photos, the data that did not match), never why the
    institution looked. The console refuses AML vocabulary as it is typed, the
    database refuses its own list (`SC_KYC_MOTIVO`, 422 `KYC_MOTIVO`), and the
    client can submit again while attempts remain.
  - If the client submitted again while the file was open, the decision is
    refused (409 `KYC_DICTAMEN_DESACTUALIZADO`) and the console reloads the file.
- **Corporate KYC (*Personas Morales*).** The second tab lists the company records
  under review, oldest first, with the representative's acceptance and the number of
  beneficial owners.
  - A case shows the razón social, the moral RFC, the acta constitutiva and the folio
    mercantil, the representative and their power of attorney, the treasury roles
    and the beneficial owners.
  - Verifying needs the representative's acceptance and at least one beneficial
    owner. A request for corrections is a reason the company reads, under the same
    vocabulary rule as the KYC reason. §10.12 has the procedure.
  - Changes of legal representative (`0039`) are at the top of the tab, once the
    person named accepted. One operator reviews and another approves (§10.12).
- **Gold custody.** The fourth tab: one operator requests a change to the bars or an
  attestation and another approves it (§10.11).
- **SPEI clarifications, against 45 days.** The desk counts each case from its
  opening (LTOSF art. 23 bounds the time to answer); the tiles show those due
  within 7 days and those overdue. Start the review (`EN_REVISION`) when work
  begins, so the client sees it and the desk shows who has it; close with
  Resolved or Declined and a note the client reads, under the same vocabulary
  rule as the KYC reason (`ACLARACION_NOTA`).
- **Two people for a note** (migration `0040`). A text approved by compliance closes the
  case at once. A note in the operator's own words waits at the top of the tab for
  another operator, who approves it as written or leaves it out; meanwhile the case does
  not change and the 45 days keep counting. A compliance officer approves and withdraws
  texts in `/admin/aml`, "Texts for clients". The rejection reasons of KYC files and
  company records are still written by one operator.
- **Something looks wrong?** An operator who suspects an unusual operation
  reports it to compliance through the internal channel, never to the client and
  never in a note: the operator cannot see or change the AML case, and the client
  must not learn of it.
- **Reminders.** At startup and every `ACLARACIONES_RECORDATORIO_INTERVALO_SEG` (6 hours
  by default; 0 turns it off; Appendix A), the backend counts the active clarifications
  due within 7 days and those past 45. If there are any:
  - it logs `aclaraciones SPEI por vencer` (WARN) or, once one is overdue,
    `ALERTA: aclaraciones SPEI fuera de su plazo de respuesta` (ERROR). **Alert on the
    ERROR:** it is the only reminder without an email provider (§10.10);
  - it emails the operators with two-step verification (the first 50): counts only, and
    only when a case reaches a threshold (7 days left, 1 day left, overdue).
    `ALERTA: no hay operadores a quién recordar las aclaraciones` means there are none.

  Each case leaves one row per threshold in `ifpe.aclaraciones_recordatorios`, once the
  provider took the email. It does not say that anyone read it. To list the cases by hand:
  ```bash
  sudo scripts/db-client.sh -- -c "SELECT numero, clave_rastreo, estado, creada_en,
         creada_en + interval '45 days' AS vence_en
    FROM ifpe.aclaraciones_spei
   WHERE estado IN ('ABIERTA', 'EN_REVISION') AND creada_en < now() - interval '38 days'
   ORDER BY creada_en"
  ```
- **A deposit the client says never arrived** (migration `0040`). The client claims it
  from Transfers, "A deposit is missing?". If it is in their account they are taken to
  it; otherwise a claim opens, with its number, under the clarifications.
  - The case says when a SPEI notice with that tracking key waits in the review queue
    (`GET /api/v1/spei/en-revision`): resolve that first. **Never tell the client.** They
    see the same answer either way.
  - Close it as Found, with the deposit it is, or Not found, with a note under the same
    two-person rule. The claims have no target date of their own: compliance decides
    whether the 45 days apply.
- **Clients without AML declarations** (verified before `0017`, risk 24).
  `GET /api/v1/operaciones/kyc/declaraciones-faltantes` lists them, oldest first, with
  the total. Each is asked for them on their dashboard, and answers once without
  reopening their file (migration `0040`). A declared PEP raises the client to High at
  once. Nothing is blocked for who has not answered: compliance decides how to insist.
- **Evidence for audits.**
  - KYC decisions: `kyc.kyc_historial` (each step with its database role, the
    deciding operator and the reason).
  - Clarifications: `ifpe.aclaraciones_pasos` (each step with its operator, role
    and note; immutable; readable by `sc_auditor`).
  - Deposit claims: `ifpe.reclamos_pasos`. Who wrote and who approved each note:
    `ifpe.notas_por_aprobar` and `nucleo.pasos_cuatro_ojos`.
  - The client's own view of each clarification step stays in their security
    log, without staff names.

### 10.8 ISR withholding: next year's rate and the payments to the SAT

Since migration `0033` the SOFOM withholds ISR from mutuum interest when it pays it
(§6.1). Two duties come with it, and the client's certificate.

- **Next year's withholding rate.** The LIF of each year sets the annual rate on
  capital (LISR art. 54): 0.50 % for 2025, 0.90 % for 2026. The rate is never
  assumed.
  - **Without it, nothing is paid.** A contract whose term reaches a year without
    its row in `kyc.parametros_fiscales` is not settled: the client who collects it
    gets 422 `ISR_TASA_NO_PUBLICADA`, and the settlement worker logs, each cycle and
    for each contract, `mutuo vencido sin liquidar: falta la tasa de retención de
    ISR del ejercicio (cargarla con una migración)` at ERROR. The money stays where
    it is, fully backed. Alert on that line.
  - **Load it as soon as the LIF is published** (usually in November), and in any
    case before the first contract whose term reaches the new year matures: a
    28-day contract opened on December 8 matures on January 5.
  - **How:** a new migration that inserts the year's row, reviewed by the tax
    advisor and released as in §6. Never edit an applied migration or a stored row:
    the table is immutable. The `0021` rows are the model:
    ```sql
    INSERT INTO kyc.parametros_fiscales
        (ejercicio, tasa_retencion_intereses, fundamento_intereses, tasa_ganancia_acciones, fundamento_acciones,
         tasa_dividendos_eua_tratado, tasa_dividendos_eua_sin_w8ben, fundamento_dividendos_eua)
    VALUES
        (<year>, <rate from the LIF>, 'LIF <year>, art. <n>; LISR art. 54', 10.0000, 'LISR art. 129',
         10.0000, 30.0000, 'Tratado México–EUA, art. 10(2); IRC §871(a) y §1441');
    ```
  - **The smoke test follows it.** Its ISR contract (`frontend/e2e/smoke.mjs`,
    Tax Center) expects 0.90 % on every day of its term: it nets 20.51, and the
    second pass's vault figures include them. Once a year with another rate is
    loaded, that check fails when the term falls in that year; update the 20.51
    and the second pass's cash with the new net in the same change.
  - **Until then,** the projections (`GET /api/v1/sofom/posicion`, the receipt of a
    new contract) use the latest published rate for that year and mark it
    (`tasa_publicada: false`; the receipt says so); the figure is fixed when the
    contract pays.
- **Paying the SAT (entero).** What is withheld is owed to the SAT and stays in the
  SOFOM's cash until it is paid (the liquidity requirement covers it).
  - `GET /api/v1/operaciones/isr` (an operator with two-step verification) shows,
    per month, what was withheld, paid and still owed.
  - After paying through the bank, the operator records the payment:
    `POST /api/v1/operaciones/isr/enteros` with `periodo` (`YYYY-MM`), `monto`,
    `referencia_sat` (the payment line or the bank's reference) and
    `clave_idempotencia`. The database moves the cash (`ENTERO_ISR`), keeps the
    operator, and refuses more than the month still owes (422
    `ISR_ENTERO_EXCEDE`).
  - The deadlines and the returns themselves are the tax advisor's calendar; these
    routes only record the payments (there is no screen for them yet).
- **The client's certificate.** The Tax Center's Constancia (JSON, and the server's
  PDF) shows the year's interest, the ISR withheld per contract and the net. It is
  not a CFDI (risk 29).

### 10.9 SPEI participant (STP)

The backend sends SPEI through STP (Sistema de Transferencias y Pagos, participant
90646) itself, in `backend/src/spei/stp.rs`. Withdrawals, transfers and the 1-cent
checks are registered with `registraOrden` and followed with `consultaOrden`:

- each request is signed with the company's RSA key (PKCS#1 v1.5, SHA-256, base64)
  over STP's pipe-delimited "cadena original";
- it travels over HTTPS (TLS 1.2 or 1.3, Mozilla's public roots), offering the
  company's certificate when STP's server asks for one (mutual TLS).

The contract is the one in STP's official Python SDK (`stpmex` 3.15.1); nothing in it
was assumed.

**Which gateway runs.** `AppState::nuevo` chooses at startup and logs it
(`participante liquidador SPEI`, with `pasarela` and `operativa`):

| `MODO_DEMO` | `STP_*` | Gateway | Withdrawals, `/spei/transfer` and linking |
|---|---|---|---|
| `false` | complete | STP | Sent to STP |
| `false` | empty | none | 503 `SPEI_NO_DISPONIBLE` (withdrawals and transfers) or `VINCULACION_NO_DISPONIBLE` (linking), before anything is written; the SPEI dispatcher does not run |
| `true` | empty | simulated | Simulated: nothing real moves |
| any | incomplete, or with `MODO_DEMO=true` | — | The backend does not start, and the error names the variable |

Deposits are credited in every case: they arrive through the signed webhooks, not the
gateway.

**Variables.** All or nothing; none of them has a default:

| Variable | Meaning |
|---|---|
| `STP_URL_BASE` | Base of `registraOrden` (https). STP's test environment: `https://demo.stpmex.com:7024`; production: `https://prod.stpmex.com` |
| `STP_URL_CONSULTA` | Optional: base of `consultaOrden` when STP serves it elsewhere. Test environment: `https://efws-dev.stpmex.com`; production: empty (it is `STP_URL_BASE`) |
| `STP_EMPRESA` | The company's name at STP (1 to 50 ASCII characters, no `\|`) |
| `STP_LLAVE_PRIVADA_PEM_FILE` | The company's private key: encrypted PKCS#8 PEM, RSA of 2048 to 4096 bits |
| `STP_CLAVE_PRIVADA_PASS_FILE` | The key's passphrase |
| `STP_CERTIFICADO_PEM_FILE` | The key's certificate (PEM; a chain may follow it). Startup checks that it is the key's |
| `SPEI_WEBHOOK_SECRETO_FILE` | Required with STP: the webhooks' HMAC secret (below). `STP_WEBHOOK_SECRETO_FILE` is another name for it: set one, not both |

- **Where.**
  - Single host: the URLs and the company in `deploy/compose.env`; the key, its
    passphrase and the certificate in `secrets/stp_private_key`,
    `secrets/stp_private_key_passphrase` and `secrets/stp_certificate` (§5.4).
  - AWS: `enable_stp = true`, the URLs and the company in `app_environment`, and the
    three secrets in Secrets Manager (`terraform/README.md`, "Secrets"). Terraform
    refuses the flag without the settings, and the reverse.
- **The key's format.** A key in another format is converted once, on the key
  holder's workstation, never on the host. That covers OpenSSL's traditional
  encrypted RSA PEM (the one with a `Proc-Type: 4,ENCRYPTED` header) and a PKCS#12
  file:
  ```bash
  openssl pkcs8 -topk8 -v2 aes-256-cbc -in <current key> -out stp_private_key
  # from a .p12: OpenSSL 3 already writes the key as encrypted PKCS#8 (-legacy for old files)
  openssl pkcs12 -in <file>.p12 -nocerts -out stp_private_key
  ```
  Supported: PBES2 with PBKDF2 and AES or 3DES; the "Bag Attributes" lines of a
  `.p12` export are ignored. A 1024-bit key is refused.
- **The startup checks.** Besides the above, the backend refuses to start when a URL
  is not https, when `CLABE_PREFIJO` or `SPEI_VERIFICACION_CLABE` is not an STP CLABE
  (`646...`: STP assigns the clients' CLABEs, and the cents leave the institution's
  account at STP), or when the key does not decrypt or does not match the
  certificate. Errors name the variable, never the secret.

**What the dispatcher counts as a rejection.** A first attempt that STP rejects is
refunded to the client, so only the validation errors STP documents count as a
rejection (an invalid signature, field, company, account, institution, account type
or amount, and STP's own refusal). The client sees a neutral reason, never STP's
text. Anything else is an unknown outcome:

- a duplicate tracking key, "no response from the service";
- an HTTP error, a timeout, an unreadable answer.

The order is queried with `consultaOrden` before anything is sent again, and it is
never refunded for that.

**STP's states.** The 34 codes map conservatively:

- settled: `LQ`, `TLQ`;
- returned: `D`, `TD`;
- cancelled: `CN`, `CL`, `CA`, `RA`, `RL`, `RB`, `EL`, `TCL`;
- in progress: every other one, including `XD` (to be returned). The money has not
  come back yet, so nothing is refunded, and a cent being returned verifies nothing.

A code outside the catalog is an error, never a refund.

**Notifications and the CEP (the relay).** STP does not sign its notifications with
HMAC, and the CEP (Banxico's electronic payment receipt, with the beneficiary the
receiving bank reports) is not in `consultaOrden`'s documented answer. A relay of
yours receives STP's notifications (from STP's addresses only) and forwards each one
to the backend:

- **Signature.** `X-Spei-Firma: t=<unix time>,v1=<hex>`, where
  `v1 = HMAC-SHA256(secret, "<t>.<raw body>")` and `t` is within
  `SPEI_TOLERANCIA_FIRMA_SEG` (300 s) of the backend's clock. An unsigned or stale
  notification is refused (401 `FIRMA_INVALIDA`), and the source allowlist applies
  as for every SPEI webhook (§2.2).
- **`POST /api/v1/spei/webhook/inbound`:** a deposit, as before.
- **`POST /api/v1/spei/webhook/estado`:** a change in one of our orders or cents.
  - Fields: `claveRastreo` (or STP's `id`), `fechaOperacion`, `estado` and
    `causaDevolucion`, the Banxico cause, as a number or numeric text.
  - `estado` is the word (`LIQUIDADA`, `DEVUELTA`, `CANCELADA`...) or STP's code, in
    any case. An in-progress code is acknowledged without a change (200, `cambio`
    false); an unknown one is refused (400).
  - For a cent it may carry the CEP: `nombreBeneficiario` and `rfcCurpBeneficiario`.
    It is then checked like the one below.
- **`POST /api/v1/spei/webhook/cep`:** the CEP of a settled cent.
  - Fields: `claveRastreo`, `nombreBeneficiario`, and `rfcCurpBeneficiario` when the
    bank reports it (`ND` or empty: not reported).
  - `cuentaBeneficiario`, `monto` and `fechaOperacion` are optional; when sent, they
    must be the cent's (422 `CEP_INCONSISTENTE`, and nothing changes). The date goes
    from the day of the request to 5 days after today, or after the settlement date
    already on file if that is later.

Every notification is idempotent: the same one again changes nothing. The relay
fetches the CEP once the cent is settled and posts it; without it, the verification
fails after `SPEI_VERIFICACION_ESPERA_HORAS` and the client tries again. An
`rfcCurpBeneficiario` that is neither an RFC nor a CURP fails the verification and
leaves the notification in `ifpe.spei_cuarentena`, its value omitted from the reason
(§6.3).

**Certify on STP's test environment first**, with the test company, key and
certificate STP issues. It listens on port 7024, which the AWS egress rule does not
open (443 only), so certify from a single-host staging (§5, §5.11):

1. Start a staging backend with the test URLs and `MODO_DEMO=false`. The log shows
   `pasarela=stp operativa=true`, and `GET /api/v1/wealth/linked-accounts` answers
   `linking_available: true`.
2. From a test client: a withdrawal and a transfer that settle, one returned by the
   receiving bank (its refund), and one STP rejects (refunded, with the neutral
   reason).
3. A link: the cent settles, the relay posts its CEP, and the account is linked. A
   cent to an account of another holder ends in `RECHAZADA_TITULAR`.
4. The webhooks: one with a bad signature is refused (401), and repeating one
   changes nothing.
5. Reconcile the test day: each order in STP's portal matches one in
   `ifpe.spei_outbound` or `ifpe.verificaciones_clabe`, and none was sent twice.

Then production, with production credentials, and one employee's withdrawal and link
before opening it to clients (§9).

**The backend fetches no CEP itself** (risk 43). The interface exists
(`backend/src/spei/cep.rs`) and is disabled until STP says how it delivers one.

**Rotating the key or the certificate.** STP verifies the signatures with the public
key it holds for the company, so a new key is coordinated with STP: register it
there first, then replace the three secret files together and restart (§8.2). The
backend checks the pair at startup and refuses to start on a mismatch, so a bad
rotation sends nothing. The orders in flight are followed with the new key.

### 10.10 Transactional email

Password-reset emails, and the codes that enroll an account's first passkey or
authenticator app, go through a transactional email provider over HTTPS
(`CorreoHttp`, `backend/src/auth/correo.rs`). The sending contract is Resend's, from
its official SDK:

- `POST` to `CORREO_API_URL` with `Authorization: Bearer <CORREO_API_KEY>` and an
  `Idempotency-Key` header;
- the body is `{from, to, subject, text, html}`, and the answer is `{"id": ...}`.

A provider with another contract needs its own implementation of `ProveedorCorreo`.

| Variable | Meaning |
|---|---|
| `CORREO_API_URL` | The sending resource (https), e.g. `https://api.resend.com/emails` |
| `CORREO_API_KEY_FILE` | The provider's API key (20 to 1024 visible ASCII characters). Single host: `secrets/email_api_key`; AWS: the `CORREO_API_KEY` secret, with `enable_email_provider` |
| `CORREO_REMITENTE` | The sender: `no-reply@<domain>` or `Synthetic Capital <no-reply@<domain>>`, on a domain verified at the provider |

- **Which provider runs.** All three variables together, or none:
  - with them, `CorreoHttp`;
  - with `MODO_DEMO`, an in-memory mailbox the tests read: nothing is sent, and
    nothing is logged;
  - otherwise none: `POST /api/v1/auth/password/forgot` answers 503
    `CORREO_NO_DISPONIBLE` for every address alike, before looking the account up,
    and nobody enrolls a first factor (503 `CORREO_VERIFICACION_NO_DISPONIBLE`):
    **new staff cannot sign in**, and clients cannot add their first passkey or
    turn on two-step verification. Whoever already has one is not affected.
- **Startup refuses** an incomplete set, `CORREO_*` with `MODO_DEMO=true`, an
  invalid value (a sample key, an `http://` URL, a malformed sender), and a
  `FRONTEND_ORIGIN` that is not `https://`: the link carries the token.
- **The token.** The link is `<FRONTEND_ORIGIN>/auth/reset-password#token=<token>`:
  the token is in the fragment, which browsers never send to a server, so it is in
  no access log and no `Referer`. It is 256 random bits, valid for 30 minutes and
  once. Only its SHA-256 hash is stored, and nothing logs the token, the link, the
  address or the email's body.
- **The enrollment code.** 8 characters (40 random bits), valid for 10 minutes and
  only for the person and session that asked. It is never stored or logged.
- **Anti-enumeration.** `forgot` answers 202 with the same body whether or not the
  account exists (or is staff without two-step verification, who get no link: §10.3),
  and never waits for the provider: the email goes out in the
  background.
- **Account-change notices.** The owner gets an email when their beneficiaries change,
  when a bank account is requested, linked or removed, and at each step of the removal of
  their lost factors (§10.3). It says what changed and
  when, from what device (except when the bank's confirmation links the account), and
  never more than the last 4 digits of a CLABE.
  - The change is saved first, so an email that fails never undoes it, and the client is
    not told that it failed.
  - **Without a provider these emails are not sent.** Each attempt leaves a WARN line,
    `no hay proveedor de correo (CORREO_*): el correo no se envió`.
  - **No email is lost** (migration `0040`): the change itself leaves it in
    `kyc.avisos_correo`, and the backend sends it at once or, if it could not, retries for
    about 4 hours, 10 attempts at most. After the last one it logs an `ALERTA` at ERROR.
    The row keeps no address and no text.
- **Reminders to the operators** about clarifications: §10.7.
- **Delivery.** At most 64 emails in flight; one more is not sent, and the log says
  so at ERROR (`demasiados correos en curso`). A 429, a 5xx or a network error is
  retried twice (after 2 s, then 8 s) with the same `Idempotency-Key`, so a retry
  never sends it twice; any other answer is final. Each outcome is logged with the
  client's id, the attempt and the provider's status and error name.
- **The domain.** SPF, DKIM and DMARC for the sender's domain, as the provider
  specifies. Without them these emails land in spam or are refused.
- **Verify.** After deploying, enroll a new staff test account (§10.3): its code
  arrives within a minute, from the sender. Then request a reset for it: the email
  brings an `https://` link that works once. The provider's dashboard shows both
  delivered. The log calls every email "correo de restablecimiento", codes and notices
  included.
- **Rotating the key.** Create the new key at the provider, replace the secret,
  restart, then revoke the old key. Emails queued at the restart are not resent: the
  client asks again.

### 10.11 Allocated gold: the trust, its bars and the price

The clients' gold (§6.4; README, "Allocated gold in a fideicomiso") stays closed in
production until three things exist: a signed trust with its bars registered, the
fiduciary's attestation, and a live price. The schema owner registers the trust and the
fee through the DBA path, with a ticket, a second approver, and the statement and its
output attached (as in §10.3).

**Bars and attestations are registered from the console** (`0039`; `/admin/operaciones`,
Gold custody), by two operators:

1. One checks the change against the fiduciary's signed document and requests it. A
   check or a request registers nothing.
2. Another opens it, compares it with the same document and approves it, after
   confirming it's them. It is registered at that moment. They can also reject it with
   a reason; whoever requested it can only cancel it.

A request expires after 72 hours. If the inventory changed after the check, it is
refused (409 `CUSTODIA_ORO_DESACTUALIZADA`): check and request again. If clients' gold
came to need a bar that was leaving, nothing leaves (422 `RETIRO_SIN_RESPALDO`).

The SQL below is for the trust and the fee, and for the bars and attestations only when
the console cannot be used: the check still gives the exact statement. The database
refuses what does not hold either way.

> **If you do write the SQL by hand, run the statement the console generates**
> (`/admin/operaciones`, **Gold custody**; an operator checks the change there). That
> includes taking out a single bar. Since `0039` the database makes a bar entering or
> leaving wait for a purchase on the same trust, but only the console's statement also
> commits only if the inventory is the one that was checked. The SQL below shows what
> each row holds; only the trust's `INSERT` (step 1) is meant to be written by hand.

1. **The trust.** An irrevocable *fideicomiso de administración y custodia* signed with
   a fiduciary institution, with the vault operator and the insurer of the bars (§2.2).
   Legal confirms first that the institution may offer it and that the structure keeps
   the bars outside its balance sheet and estate (§12, item 62). Register it once:
   ```sql
   INSERT INTO ifpe.reserva_oro (institucion_fiduciaria, folio_fideicomiso)
   VALUES ('<fiduciary institution>', '<trust contract folio>');
   ```
   - It is born without gold. Its fiduciary and folio never change
     (`SC_FIDEICOMISO_INMUTABLE`), and it is never deleted.
   - `activa = false` closes it to purchases and to new bars; sales still draw on it
     until its clients' gold is gone.
   - Never set `es_demostracion`: that marks the demo trust `MODO_DEMO` creates
     (`DEMO-FID-0001`), which the backend ignores outside demo mode.
2. **Its bars.** One row per bar, as the fiduciary's inventory lists it:
   ```sql
   INSERT INTO ifpe.lingotes_fideicomiso
       (reserva_oro_id, institucion_fiduciaria, folio_fideicomiso,
        numero_serie, refinador, peso_fino_mg, ubicacion_boveda)
   SELECT id, institucion_fiduciaria, folio_fideicomiso,
          '<SERIAL>', '<refiner>', <fine milligrams>, '<location in the vault>'
     FROM ifpe.reserva_oro
    WHERE institucion_fiduciaria = '<fiduciary institution>'
      AND folio_fideicomiso = '<trust contract folio>';
   ```
   - The serial is 2 to 40 capitals, digits and hyphens, unique per refiner. The
     fineness is 999.9. The fine weight is in milligrams, to the microgram: a
     kilobar at 999.9 holds `999900`.
   - The serial, refiner, fineness, weight and trust never change
     (`SC_LINGOTE_INMUTABLE`); only the location may, while the bar is in custody. A
     bar is never deleted.
   - Taking a bar out (`SET estado = 'RETIRADO'`) is final, and the database refuses
     it at COMMIT when the trust's clients' gold would exceed the bars left
     (`SC_LINGOTES_RESPALDO_100`). Only the institution's own gold can leave.
   - That own gold, what the bars hold beyond the clients', is the room for purchases:
     without it a purchase is refused (422 `ORO_SIN_EXISTENCIAS`).
   - The next reserve cut publishes each bar, never its location, and the inventory
     hash (`GET /api/v1/reserva/cortes/{id}/lingotes`). Check them against the
     fiduciary's inventory.
3. **The fiduciary's attestation.** At the frequency the contract sets, the fiduciary
   states in a signed document how many bars and how much fine gold the trust holds
   on a date. The document stays outside the database; register its fingerprint:
   ```sql
   INSERT INTO ifpe.constancias_fideicomiso
       (reserva_oro_id, fecha_constancia, num_lingotes, peso_fino_total_mg, hash_inventario,
        documento_sha256, referencia_documento)
   VALUES ('<trust id>', '<date>', <bars>, <fine milligrams>, <inventory hash or NULL>,
           '<sha256sum of the signed file>', '<document reference>');
   ```
   - Compare its count and weight with the bars in custody on that date first. A
     difference is an incident for the treasury and the fiduciary.
   - It is immutable, one per trust and date. Each cut publishes, beside the trust's
     bars, the latest one dated on or before the cut's day.
   - `SELECT ifpe.hash_inventario_lingotes()` gives today's inventory hash, for a
     fiduciary that attests to it.
4. **The price.** `ifpe.precios_oro` has one row (`XAU`): pesos a gram of fine gold
   (4 decimals), the spread per side (1 to 500 bps), how long a quote holds (5 to
   120 s), the maximum age of an oracle price (10 to 3600 s, 300 by default), the
   source and `operable`.
   - **It is seeded `SIMULADO`,** which the backend quotes only with `MODO_DEMO`.
   - **Going live needs the price oracle** (§10.13). It writes the row with source
     `ORACULO` and the observation's time, through `sc_oraculo`, every few seconds.
     An `ORACULO` price older than the lower of `antiguedad_maxima_seg` and
     `ORACULO_MAX_ANTIGUEDAD_SEG` stops quoting by itself (503 `ORO_NO_DISPONIBLE`)
     until the next observation is accepted.
   - **The halt.** `UPDATE ifpe.precios_oro SET operable = false WHERE metal = 'XAU';`
     stops every quote at once, those already issued included, and the custody fee
     waits. `operable = true` reopens it.
   - The spread and the quote's validity are commercial decisions: record the
     approval in the ticket.
5. **The custody fee.** `ifpe.tarifas_custodia` keeps versions: basis points a year,
   from the first day of a month (40 bp from 2026-01-01). A new rate is a new row,
   approved by the business and disclosed to clients as their contract requires
   before it applies. The table is immutable:
   ```sql
   INSERT INTO ifpe.tarifas_custodia (tasa_anual_pb, vigente_desde) VALUES (<bp>, '<YYYY-MM-01>');
   ```
   - The worker (`CUSTODIA_ORO_INTERVALO_SEG`, Appendix A) charges each closed
     Mexico City month at the rate in force when the month began, on each day's
     closing balance (Actual/365), in gold valued at the mid.
   - A vault that cannot be debited, or a price that is not offered, leaves the month
     for a later pass. What the balance no longer covers is waived and recorded
     (`condonado_mg`).
   - It logs each pass with work as `comisión de custodia del oro` (`cobrados`,
     `sin_cargo`, `en_espera`, `errores`), and each failure at ERROR as `no se pudo
     cobrar la comisión de custodia del oro`. Alert on the ERROR lines.
   - `ifpe.cobros_custodia_oro` keeps every month charged, even at zero: the rate,
     the average balance, the fee, what was charged and waived, and its value.
6. **No physical delivery** (risk 64). The ledger takes `DEPOSITO_ORO` and
   `RETIRO_ORO` only from the schema owner, but no procedure, AML evaluation or client
   notice exists for them. Do not use them for clients until physical delivery is
   designed.
7. **Daily checks** (treasury), as the schema owner:
   ```sql
   -- always equal:
   SELECT pasivo_clientes_mg, activo_reserva_mg FROM ifpe.estado_reserva_oro;
   -- per trust, clientes_mg <= lingotes_mg:
   SELECT r.folio_fideicomiso, r.saldo_mg AS clientes_mg,
          coalesce(sum(l.peso_fino_mg) FILTER (WHERE l.estado = 'EN_CUSTODIA'), 0) AS lingotes_mg
     FROM ifpe.reserva_oro r
     LEFT JOIN ifpe.lingotes_fideicomiso l ON l.reserva_oro_id = r.id
    GROUP BY r.id
    ORDER BY r.creado_en;
   ```
   `GET /api/v1/auditoria/ledger/oro` (an operator or an auditor) re-verifies the gold
   ledger's chain.

### 10.12 Business Treasury: company records, beneficial owners and acting for a company

A company (*persona moral*) signs up like an individual and files its record from
`/dashboard/verify` (README, "Business Treasury"). It goes through no biometrics: an
operator of the KYC desk reviews the record against the company's documents and rules
on it in the console's **Corporate KYC (*Personas Morales*)** tab (§10.7).

- **The queue.** The tab lists the records under review, oldest submission first
  (`GET /api/v1/operaciones/kyc/empresas/pendientes`, an `OPERADOR` with two-step
  verification). A case (`GET /api/v1/operaciones/kyc/empresas/{cliente_id}`) shows:
  - the RFC, razón social and incorporation date;
  - the acta constitutiva (deed number, notary and their number, state) and the folio
    mercantil;
  - the legal representative, with their KYC state and power of attorney (deed and
    date);
  - the roles, the beneficial owners (current and removed) and `enviado_en`.
- **Beneficial owners** (*beneficiarios controladores*, migration `0037`). The company
  declares them on `/dashboard/verify` once its record is filed, or in Treasury; its
  `ADMIN_TESORERIA` can too, acting for it.
  - Each owner has a full name, a CURP (required for Mexican nationals), an RFC, a
    nationality, a direct or indirect ownership, a control mechanism (ownership,
    voting rights, appointing the management, or another one described), and an
    identity document's type and number.
  - Registering and removing ask to confirm it's you (step-up). A removal keeps the
    row and records its reason.
  - The current ownership adds up to at most 100.00 %. Compare the owners with the
    deed and compliance's procedure before verifying.
- **The verdict:** Verify, or Ask for corrections with a reason (in the API,
  `POST /api/v1/operaciones/kyc/empresas/{cliente_id}` with `estado` `VERIFICADA` or
  `RECHAZADA`, `motivo` to reject, and the `enviado_en` reviewed). The database
  enforces:
  - verifying needs the representative's acceptance and verified KYC
    (`SC_EMPRESA_INVALIDA`, `SC_KYC_REQUERIDO`);
  - and at least one current beneficial owner, with at most 100.00 % declared (422
    `BENEFICIARIOS_CONTROLADORES_REQUERIDOS`, `BENEFICIARIOS_CONTROLADORES_PORCENTAJE`);
  - a submission newer than the one reviewed answers 409
    `KYC_DICTAMEN_DESACTUALIZADO`: review it again;
  - no operator rules on their own company (`SC_KYC_AUTODICTAMEN`);
  - the company reads the rejection reason, so it passes the rule for client texts
    (`ifpe.nota_neutral`; 422 `KYC_MOTIVO`). State what is missing or wrong in the
    documents. Never name AML, compliance, an alert, a freeze, a suspicion or a
    risk (§10.7).
- **After verification.** The company's account becomes `VERIFICADO` with its razón
  social, RFC and acta, and operates while its representative can
  (`kyc.puede_operar`): if the representative's KYC is no longer verified, or they
  are blocked, the company stops too. A verified company keeps at least one
  beneficial owner: it registers the new one before removing the last.
- **Treasury roles.** The company, or its `ADMIN_TESORERIA`, invites a registered
  individual to a role behind step-up, and each person accepts from their own
  account. A payments operator's limits (per operation and per Mexico City day, in
  pesos) are set with the role and never change: to change them, revoke the role and
  grant it again.
- **Acting for the company.** A person with an active role chooses *Operate as this
  company* in Treasury. Their tab then works on the company's vault from their own
  sign-in, under a banner that names the company and the role:
  - `ADMIN_TESORERIA`: everything for the company: payments, conversions, roles,
    beneficial owners and agreements;
  - `OPERADOR_PAGOS`: payments and conversions within their limits; never roles,
    owners or agreements;
  - `AUDITOR_EXTERNO`: reading only (the vault, the movements, the reserve, the
    documents, the agreements, the Tax Center), in read-only transactions;
  - anything else for the company answers 403 `ROL_EMPRESA_INSUFICIENTE`, and a debit
    over a limit 422 `LIMITE_PAPEL_EXCEDIDO`. The database enforces the same on every
    ledger movement and administrative write.
  - The person's own step-up, sessions and second factor apply. The markets, the SOFOM
    and the person's own pages are not offered while acting; the vault refreshes by
    request (its live channel is the person's).
  - Every write made this way is in `kyc.operaciones_empresa` (who, the role, what,
    the amount, the transaction). The company's Treasury lists it as delegated
    activity.
- **Documents** (`0039`). The company registers each document's name, format, size and
  SHA-256 in Treasury, "Documents & representative". **The file is not uploaded:** there
  is no file storage yet. It reaches the desk by the channel compliance approved, and
  the console says whether the file received is the one registered.
- **A new legal representative** (`0039`).
  1. The company, or its `ADMIN_TESORERIA`, registers the notarial power of attorney and
     names the person, by the email of their own individual account, with the deed's
     number and date. The company and the current representative are told by email.
  2. That person accepts from their own account, with their KYC verified.
  3. One operator compares the power of attorney with the registered digest and marks it
     as reviewed; **another** operator approves it. Both confirm it's them. A rejection
     needs a neutral reason, which the company reads (§10.7).
  4. At that moment the previous representative's role is revoked and the new one's
     becomes active. Any other role the new one had in the company is revoked too: the
     representative is always an `ADMIN_TESORERIA`.

  Nothing is deleted: `kyc.cambios_representante` keeps the previous representative and
  their power of attorney, and `nucleo.pasos_cuatro_ojos` each step. If the company
  disputes a change, the KYC desk rejects it while it waits; once approved, it is undone
  with another change.
- **Not yet** (risk 68): file storage, and a route to change the company data (razón
  social, RFC, deed) after verification.

### 10.13 Price oracle: gold and the dollar

Outside `MODO_DEMO`, gold (§10.11) and the dollar (migration `0030`) quote only on an
`ORACULO` price younger than its maximum age. The backend's oracle
(`OraculoPreciosHttp`, `backend/src/oraculo.rs`) polls the institution's **price
relay**: a service of the institution that takes the market data provider's feed and
answers this contract. The contract is the platform's own, not any provider's format:

```text
GET <ORACULO_PRECIOS_URL>
Authorization: Bearer <the relay's API key>
Accept: application/json

200 {"source": "relevo-1",
     "observed_at": "2026-12-16T17:00:00Z",
     "quotes": {"XAU/USD": "2650.1250", "USD/MXN": "18.4512", "XAU/MXN": "48897.79"}}
```

- **The answer.** XAU/USD and XAU/MXN are per troy ounce of fine gold, and USD/MXN is
  pesos per dollar. Each is a decimal string, with no sign or exponent and at most 8
  decimals. `observed_at` is RFC 3339; `source` is optional (a label for the log). At
  most 16 KiB.
- **The relay (`services/price-relay/`).** Its own crate and binary. It serves
  `GET /quotes` with `Authorization: Bearer`, derives XAU/MXN from XAU/USD and
  USD/MXN with exact decimals, and answers 503 for a stale, future, out-of-order or
  jumping reading (the database's 10 % rule, over its 300 s).
  - **It has no market data provider yet.** The integration with the contracted one
    implements its `PriceUpstream` trait; without it the binary does not start.
  - `PRICE_RELAY_API_KEY_FILE` (the same key as `ORACULO_PRECIOS_API_KEY_FILE`),
    `PRICE_RELAY_BIND` (`127.0.0.1:8090`), `PRICE_RELAY_TLS_CERT_FILE` and
    `PRICE_RELAY_TLS_KEY_FILE`, `PRICE_RELAY_MAX_AGE_SECONDS` (120). Without TLS it
    listens on the local machine only. The backend trusts public certificate
    authorities alone, so its certificate must come from one.
  - Development: built with `--features dev-mock`, `PRICE_RELAY_DEV_MOCK=true`
    serves the prices given in `PRICE_RELAY_DEV_MOCK_XAU_USD` and `_USD_MXN`, on the
    local machine only. No compose or Terraform service runs the relay yet.
- **Configuration:** `ORACULO_PRECIOS_URL` (https), `ORACULO_PRECIOS_API_KEY_FILE`, and
  `ORACULO_MAX_ANTIGUEDAD_SEG` (10 to 3600 s, 120 by default).
  - All or nothing, never with `MODO_DEMO`; the backend checks it at startup.
  - Single host: `deploy/compose.env` and `secrets/price_oracle_api_key` (§5.4), and
    the relay's range in the egress rules (§5.11).
  - AWS: `enable_price_oracle`, with `ORACULO_PRECIOS_URL` in `app_environment`, and
    the relay's range in `backend_egress_cidrs` (`terraform/README.md`).
- **What happens.**
  - Every `ORACULO_MAX_ANTIGUEDAD_SEG ÷ 4` seconds (5 to 60), each backend task asks
    for an observation. It checks it: positive, coherent within 0.5 %, at most 5 s in
    the future, and not older than the maximum age. Then it writes it as `sc_oraculo`
    to `ifpe.observaciones_oraculo`.
  - The database checks it again: newer than the last one, and no jump of more than
    10 % against a price still in force. It derives the price per gram and the mid
    rate and applies them to `ifpe.precios_oro` and `ifpe.tasas_cambio` (source
    `ORACULO`). Two tasks that read the same observation publish it once.
  - Each quote needs a price younger than the lower of `ORACULO_MAX_ANTIGUEDAD_SEG`
    and the database's `antiguedad_maxima_seg`.
- **Alerts** (log target `oraculo`; the log never carries the key or the relay's
  body):
  - `ALERTA: sin precio fresco del oráculo; …` at ERROR, repeated every 10 minutes
    while gold or the dollar have no fresh price: quotes answer 503
    (`ORO_NO_DISPONIBLE`, `FX_NO_DISPONIBLE`) until the next accepted observation.
    Page on it.
  - `la base de datos rechazó la observación del oráculo` (WARN, with its code, such
    as `ORACULO_VENCIDO`, `ORACULO_INCOHERENTE` or `ORACULO_SALTO`) and
    `no se obtuvo una observación del oráculo` (WARN): the relay's answers are refused
    or it cannot be reached. The ERROR follows once the price is too old.
  - `el precio del oráculo volvió a estar fresco` (INFO), when it recovers.
- **A real jump of more than 10 %** is refused while the previous price is still in
  force (`ORACULO_SALTO`). Quotes then stop when that price expires, and the next fresh
  observation is accepted. To stop quoting at once, set `operable = false` in
  `ifpe.precios_oro` (§10.11) or `ifpe.tasas_cambio`.
- **History.** `ifpe.observaciones_oraculo` keeps every accepted observation
  (immutable; `sc_auditor` reads it).

### 10.14 Agreements: versions, acceptance and the signed copy

Each agreement's full text is an immutable version in `kyc.contratos_legales` (§6.5):
`IFPE_CUENTA` (the account), `FIDEICOMISO_ORO` (the gold trust), `BROKER_MERCADO` (the
market), `SOFOM_MUTUO` (the mutuum) and `AVISO_PRIVACIDAD` (the privacy notice).

- **Publishing.** Legal delivers the text, and the schema owner publishes it through
  the DBA path, with a ticket and a second approver (as in §10.3). From a UTF-8 file,
  in `psql`:
  ```sql
  \set texto `cat IFPE_CUENTA-2027-01.txt`
  INSERT INTO kyc.contratos_legales (codigo, version, titulo, texto, vigente_desde, es_demostracion)
  VALUES ('IFPE_CUENTA', '2027-01', '<the agreement''s title>', :'texto', '2027-01-01 06:00+00', false)
  RETURNING id, hash_contenido;
  ```
  - The version is `YYYY-MM`, with an optional `.N`, unique per agreement. The text is
    100 to 200,000 characters, with no control character but tab and newline.
  - The database computes `hash_contenido`, the SHA-256 of the UTF-8 text, and refuses
    a stated one that differs (`SC_CONTRATO_INVALIDO`). Attach it to the ticket.
  - A new version must take effect after the previous one. The version in force is the
    latest whose `vigente_desde` has passed.
  - Never set `es_demostracion` in production: `MODO_DEMO` seeds the demonstration
    texts, which say they are not binding and are accepted only there.
- **What clients see.** `GET /api/v1/legal/contratos` (public) lists the versions in
  force with their text and digest. `/dashboard/agreements` shows each one in full,
  checks the text against its digest in the browser, and accepts it behind step-up.
  The registration page and the onboarding review show the same full texts and point
  to it.
- **An acceptance** records the client, who accepted (the client, or for a company its
  `ADMIN_TESORERIA` acting for it), the version, the digest accepted, the IP, the
  browser and the step-up session. It happens once per client and version and is
  immutable. A version that changed while the client read it answers 409
  `CONTRATO_DESACTUALIZADO`.
- **The signed copy** (`GET /api/v1/wealth/contratos/{id}/pdf`) is a deterministic PDF
  of the text and the acceptance, with the text's SHA-256. `X-Document-Digest` carries
  the SHA-256 of the record it draws (`GET /api/v1/wealth/contratos/{id}`).
- **Requiring it** (`0039`, `CONTRATOS_EXIGIR_ACEPTACION`, `false` by default). With `true`,
  a client who has not accepted the version in force cannot move money or gold, or trade
  (403 `CONTRATO_PENDIENTE`); the dashboard takes them to the Agreements page.
  - `IFPE_CUENTA` gates every operation; `FIDEICOMISO_ORO`, `BROKER_MERCADO` and
    `SOFOM_MUTUO` also gate their own. Reading, receiving money and taking a payment back
    never wait, and the privacy notice gates nothing.
  - **Turn it on only after legal publishes the real texts** and confirms which agreement
    gates which operation. An agreement without a published version is not asked for: the
    backend says so at startup in an ERROR line that starts with `ALERTA:`.
  - From then on, a new version stops every client at the moment it takes effect until
    they accept it. Announce it first, with a `vigente_desde` in the future.
  - Set it in `app_environment` on AWS, or in `deploy/compose.env` on a single host.

---

## 11. Compliance mapping

This table shows where each control is implemented and where the evidence is. It is an
aid for the compliance team and the auditors, not a certification.

| Control area | CNBV (fintech and AML/CFT provisions) | ISO/IEC 27001:2022 Annex A | SOC 2 (TSC 2017) | Implementation | Evidence |
|---|---|---|---|---|---|
| Network segregation | information-security requirements | 8.20, 8.21, 8.22 | CC6.6 | private data tier; internal Docker networks; security groups; WAF | Terraform; `docker-compose.yml`; §5.7 |
| Least privilege, privileged access | access control | 5.15, 5.18, 8.2 | CC6.1, CC6.3 | `sc_app` NOINHERIT; non-superuser owner; superuser break-glass only; no task role; DBA access only by Session Manager port forwarding (`dba-tunnel` policy); a client's reads confined to its rows by RLS (`sc_cliente`) | `pg_authid`; Terraform IAM; CloudTrail `StartSession`; `tests/db/0011_rls_por_cliente.sql` |
| Segregation of duties | internal control | 5.3 | CC5.1 | role matrix (§2.1); four-eyes in the AML console (database-enforced) | AML suite; tickets |
| Authentication secrets | information security | 5.17 | CC6.1 | Secrets Manager / Docker secrets; SCRAM-SHA-256 everywhere; rotation (§8) | §8; rotation records |
| Cryptography | information security | 8.24 | CC6.1, CC6.7 | TLS 1.3 at the edge; TLS to RDS (`verify-full` to the proxy); KMS CMKs | ALB/nginx config; KMS key policies |
| Logging and monitoring | operation records; AML audit trail | 8.15, 8.16 | CC7.2, CC7.3 | ALB/WAF/flow logs; container logs; fail2ban; tamper-evident AML audit log (`aml.verificar_bitacora`) | log groups; SIEM |
| Vulnerability management | information security | 8.8 | CC7.1 | Trivy gates (images, lockfiles, IaC, third-party images); `cargo audit` and `npm audit` in every image build; Dependabot; digest pins | CI history; `.github/trivyignore.yaml`; `backend/.cargo/audit.toml`; `frontend/audit-exceptions.json` |
| Secure development and change | change management | 8.25, 8.28, 8.29, 8.32 | CC8.1 | protected `main`; required checks; migration procedure (§6) | PRs; CI; release tickets |
| Backup and recovery | business continuity | 8.13, 8.14 | A1.2, A1.3 | RDS 35-day point-in-time recovery, Multi-AZ; tested dump and restore (§5.9) | restore drill records |
| Configuration hardening | information security | 8.9 | CC6.8, CC7.1 | `hardening.sh`; read-only, non-root containers; distroless images | §5.2 output; `docker inspect` |
| Data residency and privacy | data residency; personal data (LFPDPPP) | 5.34 | P-series, C1.1 | region `mx-central-1`; no cross-region replication | Terraform; AWS Config |
| Customer due diligence decisions and SPEI clarifications (operations console) | identification and verification of the client, enhanced due diligence for politically exposed persons, no tipping off (AML/CFT provisions); clarifications answered in time (LTOSF art. 23) | 5.3, 5.15, 8.15 | CC5.1, CC6.1, CC7.2 | `/admin/operaciones` for `OPERADOR` users only, with two-step verification, and no AML data; a declared PEP verified only by a person and only at `ALTO`; the reason or note the client reads checked as it is typed and refused by the database if it names AML, compliance, a freeze, an alert, a suspicion or a risk; each clarification against its 45-day target; every decision and step kept with its operator (`kyc.kyc_historial`, the immutable `ifpe.aclaraciones_pasos`) | `tests/db/0032_consola_operaciones.sql`; `backend/tests/kyc.rs`, `backend/tests/aclaraciones.rs`; AML e2e (Appendix C); §10.7 |
| Client suitability (investor profile) | investment services: the client's profile before recommending or offering investments | 5.31, 5.33 | CC2.3, PI1.1 | `kyc.perfiles_inversionista`: answers only from the client, score and tier computed by the database (`SC-PERFIL-v1`), immutable hash-chained versions with session, IP and device, each in the security log; the methodology awaits compliance sign-off (risk 51) | `tests/db/0029_perfil_inversionista_actividad.sql`; `backend/tests/perfil_inversionista.rs`; `kyc.verificar_perfiles` |
| Client funds in US dollars | e-money funds held in full (100 % reserve); an IFPE's foreign-currency operations (Banco de México); AML monitoring of the new channel | 5.31, 5.33 | PI1.2, PI1.3 | dollar accounts, custody and hash-chained ledger under `sc_divisas`; Σ dollars = custody at every COMMIT; quotes fixed by the database, converted only for the credit shown, to the cent; a dollar tree in every reserve cut; buying dollars is the AML channel `COMPRA_DIVISAS`; closed in production until a live rate, and the authorization is pending (risk 53) | `tests/db/0030_divisas_usd.sql`; `backend/tests/divisas.rs`; the reserve cuts and `/api/v1/auditoria/ledger/divisas` |
| Client gold in custody (allocated, migration `0036`) | to be determined by legal: whether the institution may offer it, and a trust that keeps the bars outside its estate (risk 62); AML monitoring of the new channel; the precious-metals rules of the LFPIORPI to be analyzed (risk 69) | 5.31, 5.33 | PI1.2, PI1.3 | gold accounts, trusts, bars and a hash-chained ledger under `sc_oro`; Σ clients' gold = reserve, and each trust's reserve ≤ its bars in custody, at every COMMIT; each reserve cut commits the gold in its own tree and publishes the bars with an inventory hash the browser recomputes, beside the fiduciary's latest attestation; buying gold is the AML channel `COMPRA_ORO`, a transfer between clients the entity `ORO` on both sides; closed in production until a live price and a signed trust (risks 61, 62) | `tests/db/0036_fideicomiso_oro_y_b2b.sql`; `backend/tests/oro.rs`; the reserve cuts, `/api/v1/reserva/cortes/{id}/lingotes` and `/api/v1/auditoria/ledger/oro`; §10.11 |
| Companies (personas morales), their legal representative, their beneficial owners and the people who act for them (migrations `0036` and `0037`) | identification of a legal entity, its representative and its beneficial owners (AML/CFT provisions); no tipping off | 5.3, 5.15, 8.15 | CC5.1, CC6.1, CC6.3 | the company record (RFC, razón social, acta constitutiva, folio mercantil, the representative with their own verified KYC and power of attorney); the beneficial owners with their CURP, ownership, control mechanism and identity document, append-only, at most 100 % declared and at least one to verify; a verdict in the console's Corporate KYC tab by an `OPERADOR` with two-step verification, on the submission reviewed and never on their own company, kept with its operator; a rejection reason the database refuses if it names AML; each person acting for the company limited to their role, every write recorded with the person and the role (`kyc.operaciones_empresa`); documents are typed references, not uploads (risk 68) | `tests/db/0036_fideicomiso_oro_y_b2b.sql`; `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql`; `backend/tests/empresa.rs`; §10.12 |
| Agreements with clients and the privacy notice (migration `0037`) | the contract's terms disclosed and accepted (fintech provisions); the privacy notice (LFPDPPP) | 5.31, 5.34 | CC2.3, P2.1 | the full text of each version, immutable, with the SHA-256 the database computes; each acceptance with its digest, step-up session, IP and browser, immutable; a deterministic signed PDF sealed with the SHA-256 of its record; demonstration texts refused outside `MODO_DEMO`; operating does not yet require the version in force (risk 72) | `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql`; `backend/tests/contratos.rs`; §10.14 |

The AML/CFT controls themselves (risk matrix, monitoring, UIF reports, four-eyes) are
documented in `README.md`, "AML/CFT monitoring". The compliance team owns the mapping
to the specific provisions.

---

## 12. Residual risks and open items

| # | Item | Impact | Mitigation now | Next step (owner) |
|---|---|---|---|---|
| 1 | **Closed by the transactional email provider (`CorreoHttp`, `backend/src/auth/correo.rs`).** Password-reset email was simulated: outside `MODO_DEMO` the link was neither sent nor logged | none left in code. Until `CORREO_*` is configured, `forgot` answers 503 `CORREO_NO_DISPONIBLE` for every address alike, and no new staff member can enroll (item 3); the provider receives the client's address and the link | the link goes out over HTTPS (Resend's contract, an idempotency key, 3 tries in the background, at most 64 in flight); the token travels only in the link's fragment, is stored hashed and is never logged; the 202 is the same for unknown addresses; startup refuses an incomplete set, a provider with `MODO_DEMO` and an `http://` frontend (§10.10) | choose a provider that meets the data-residency requirement, verify the sending domain and send the go-live test (§9) (operations, compliance) |
| 2 | **Narrowed by migration `0040`:** staff can add a passkey of an approved model, with its maker's certificate verified, and use it instead of the TOTP code; the list of models starts empty, and the TOTP stays on as a second way in. A client who lost every factor is recovered by two operators (risk 48) | until a model is approved, and for whoever still types codes, a TOTP code can be phished in real time; a staff member's lost phone needs a DBA reset (identity check, second approver) | the password always comes first; replay protection, account lock after 5 failed codes or passwords, staff sessions of at most 30 minutes, every enrollment, passkey, code and reset in the immutable audit table; withdrawing a model stops its passkeys at once | buy the keys, approve their model (§10.3) and then decide whether the TOTP is removed for whoever has two of them (security) |
| 3 | **Closed in code:** the first authenticator app or passkey also needs a code sent to the account's email | someone with both the password and the mailbox could still bind their own authenticator; for a client with neither factor the mailbox alone is enough, since it also resets the password | without an email provider nobody enrolls (503); staff who have not enrolled cannot reset their password by email; a secret not confirmed in 15 minutes expires; promotion and enrollment in the same ticket (§10.3); the audit table records each enrollment's IP | deliver initial credentials out of band; check the `MFA_ACTIVADO` event |
| 4 | **Narrowed on a single host** by the opt-in pgaudit profile (§5.13). Otherwise PostgreSQL logs DDL but not the data changes a DBA makes (for example a role change); AWS has no pgaudit | where it is off, the database itself keeps no record of who changed what; where it is on, a superuser can still turn their own logging off | pgaudit for the `postgres` and owner roles; on AWS, CloudTrail and the connection log show who connected and when (§4.1) and the ticket holds each statement and its output | pgaudit for the RDS master user; ship the single host's log off the host (database, operations) |
| 5 | Single-host topology: no high availability, a limit of the topology that no setting removes; recovery point = backup interval | an outage, or data loss since the last dump | encrypted daily dumps, off-site copies, tested restore | use AWS for production; WAL archiving (e.g. pgBackRest) if the single host must carry production |
| 6 | **Narrowed:** once egress is enabled, a host firewall restricts it (`scripts/egress-firewall.sh`, §5.11): TCP 443 to the listed ranges (7024 for STP on a staging host) | the rules filter by address, so a provider behind a CDN needs broad ranges; nothing re-applies them if Docker recreates the chain | the script refuses anything wider than /8 and replaces its chain atomically; default stays no egress | persist and apply the rules with configuration management (operations) |
| 7 | **Closed where it is turned on:** TLS between backend and database is an opt-in profile (`DB_TLS`, §5.12). By default it is `sslmode=disable` | with the default, traffic is in clear on the host's internal bridge | internal network, same host; the profile verifies the CA and name and refuses plaintext | turn it on for a shared host (operations) |
| 8 | Fargate cannot set `no-new-privileges` | — | non-root, no capabilities, distroless (nothing to escalate to) | none (platform limit) |
| 9 | The ALB cannot add Referrer-Policy, Permissions-Policy, COOP or CORP | headers missing on API responses on AWS | pages get the first two from `next.config.ts` | add them in the backend (backend) |
| 10 | RDS Proxy pins every backend connection (session `SET`, prepared statements, `SET LOCAL ROLE`) | no multiplexing | the proxy still gives failover, a connection cap and a public-CA certificate | size `backend_max_tasks × backend_db_max_connections` under the proxy cap |
| 11 | Migrations run with `statement_timeout = 30s` | a long migration statement fails | per-migration `SET LOCAL` (§6) | none |
| 12 | Third-party image findings: `gosu` (Go stdlib) in postgres; curl and brotli in nginx | none reachable: gosu never runs (db starts as uid 70); nginx never invokes curl | path-scoped, dated exception for the CRITICAL gosu finding; weekly scan | take Dependabot's digest bumps (infrastructure) |
| 13 | Single host: nginx's default uid 101 maps to a host account | with the default, that account can read the nginx logs and TLS key | warning from `hardening.sh`; `NGINX_UID` sets the uid in one place (§5.2) | set an unused uid at deployment (operations) |
| 14 | Single host: buffered KYC uploads (up to 13 MB) use nginx's memory-backed `/tmp`, 128 MB by default | many simultaneous uploads could exhaust it (413 or 500) | 2 concurrent uploads per address; mounted `noexec,nosuid,nodev`; its size and the memory limit are settings (§5.3) | raise `NGINX_TMP_SIZE` and `NGINX_MEMORY_LIMIT` with traffic |
| 15 | **Closed in code:** the operator provisioned with a generated password must replace it before writing anything (§5.8) | the password still has to be handed over securely, and until it is changed whoever holds it and the mailbox can sign in and read the operations console | 0400 root-readable file; it only creates the account; two-step verification at the first sign-in; 403 `CAMBIO_CONTRASENA_REQUERIDO` on every operator write until changed; `migrate` logs `ALERTA:` while it still works | none planned (the rule covers operators; compliance and audit accounts are provisioned by promotion, §10.3) |
| 16 | WAF blocks Tor and anonymising proxies (`waf_block_anonymous_ips`) | some legitimate users cannot connect | — | business confirmation |
| 17 | **Closed for scripts:** neither edge replaces the app's Content-Security-Policy. Pages carry the frontend's: scripts run only with the response's nonce; **styles keep `'unsafe-inline'`** (Next.js's own pages need it). The API carries `default-src 'none'`. The session is in an HttpOnly, `SameSite=Strict` cookie (`__Host-sc_sesion_<id>`) | an injected style could restyle a page, not run code. **The cookie needs the app and the API on the same site:** one host, or `app.` and `api.` under one registrable domain; two `*.vercel.app` hosts are different sites and sign-in fails | React escapes all output; no raw-HTML sinks; `frame-ancestors 'none'`; the cookie authenticates nothing without `X-Sesion-Id`. An ALB listener applied before this keeps its old policy until it is removed by hand (`terraform/README.md`, Edge). Release the backend and frontend with or before the edge: an older frontend that sends no policy would get nginx's, which loads nothing | drop `'unsafe-inline'` styles when Next.js allows it (frontend) |
| 18 | **Narrowed:** for every image it builds, CI writes an SPDX SBOM (the backend's crates come from `Cargo.lock`) and SLSA provenance, kept as a 30-day artifact; on pushes to `main` it also signs them without a key (`ci.yml`, job `attest`). **The images that run are not those:** release images are still built and pushed by hand (§3), with no SBOM or signature, and nothing verifies one at deploy time | registry tampering is not detected at deploy time | digest pinning end to end; ECR tags are immutable | build, push and sign the release images in CI, and verify the signature before deploy (infrastructure) |
| 19 | The `dba-tunnel` policy restricts DBAs, not account administrators: a principal allowed `ssm:StartSession` on every instance could open a shell on the bastion | a shell inside the VPC with a path to the database port, still without the owner password | the instance role holds only `AmazonSSMManagedInstanceCore`, and the bastion holds no secret | an SCP that denies shell sessions on instances tagged `Component = dba-access` (account baseline) |
| 20 | **Narrowed:** the per-IP limiter sits behind a trait (`AlmacenLimites`) and trusts `X-Forwarded-For` only from the proxy's networks (`HTTP_PROXY_REDES`), but it still counts in each process | with N tasks behind the ALB, an address can make up to N times the quota | the WAF's rate-based rules are global per IP; nginx counts once on a single host; the account lockout is in the database | a shared store (Redis or ElastiCache) behind the trait, if exact global limits are needed (backend, platform) |
| 21 | RLS keys on a transaction-local setting that the backend writes | SQL injection inside a client transaction could rewrite `sc.cliente_actual` | every query is parameterized (sqlx binds); `sc_cliente` only reads; the policies stop wrong-id and missing-`WHERE` bugs; tests prove that the setting never reaches the next request on the same connection, not even after an error or a cancelled request (`tests/aislamiento.rs`) | none planned: per-client database roles do not scale |
| 22 | **Closed for Rust:** `cargo audit` runs with no exceptions since sqlx 0.9 (RUSTSEC-2023-0071 and RUSTSEC-2026-0459 are gone from the lockfiles). Six moderate npm findings remain in lint tooling (minimatch, GHSA-g3hv-75wg-m249) | none: they are in dev-only tooling, below the gate's threshold | dev tooling never reaches an image; a vulnerable Rust crate, compiled or not, fails the backend image build | take the eslint update when `eslint-config-next` supports it; the `picomatch` exception (GHSA-fc5q-39xc-vjpf) was removed on 2026-11-23, when npm stopped reporting it |
| 23 | **Closed in code by the versioned agreements (migration `0037`, §10.14).** The onboarding agreements were shown as summaries: the full legal texts were not served, and the client got no signed copy | none left in code. Until legal's texts are published, outside `MODO_DEMO` no agreement is listed, and none can be accepted | each version's full text is immutable, with the SHA-256 the database computes; the client reads it in full (the browser checks it against its digest) and accepts it behind step-up, with the IP, the browser and the session recorded; the signed copy is a deterministic PDF sealed with the SHA-256 of its record; demonstration texts are refused outside `MODO_DEMO`; the KYC submission still records the onboarding acceptance (version, time, IP and browser) | legal delivers the full text of each agreement and of the privacy notice, and the schema owner publishes them before launch (§9, §10.14) (legal, operations) |
| 24 | **Closed in code by migration `0040`:** clients verified before `0017` are asked on their dashboard for the declarations missing from their file (occupation, source of funds, PEP), once and without reopening it | whoever does not answer stays without them: nothing is blocked | the list (§10.7); a declared PEP raises the client to High at once, as in the onboarding; the AML engine applies its risk matrix to everyone, and an operator can raise a client's risk level | decide how to insist with whoever does not answer (compliance) |
| 25 | Asset positions are committed in the reserve cut, but no custody attestation of the underlying assets is published. **Closed in code for the allocated gold (migration `0036`)** | a client can prove that their position is included and counted, not that the asset behind it is held | the market trades only with `MODO_DEMO` (simulated prices); each asset root publishes the units owed to clients, and the Reserve tab says inclusion, not backing. The gold is attested: each cut commits the gold accounts in their own tree with the trusts' reserve, and publishes per trust the bars in custody (serial number, refiner, fineness, fine weight, trust folio; never the location) with an inventory hash the browser recomputes, beside the fiduciary's latest attestation; the database keeps the clients' gold within those bars at every COMMIT | publish a custodian attestation per asset and compare it with each root's total before the market trades for real (treasury, backend) — **blocker for live trading**. Gold: sign the trust, register its real bars and each attestation (items 61 and 62, §10.11) |
| 26 | `kyc.sesiones` keeps every session ever opened (rows are never deleted: they are the audit trail of each sign-in) | the table grows by one row per sign-in | small rows, indexed by client and time; per-request checks read by primary key | a retention policy (for example monthly partitions archived after the legal retention period) once volumes justify it (database, compliance) |
| 27 | A session's device name and IP are what the request reports: the server summarizes the User-Agent, which a client can set, and takes the IP by the rate limiter's rule (`X-Forwarded-For` only behind our own proxy) | a device name or IP in the Security page or the log is a hint, not evidence | neither is used to authorize anything; the session itself (its token) is what is checked and revoked | none planned; a risk signal (new device, new country) would build on them (security) |
| 28 | **Closed in code by migration `0040`:** each closed month is stored once, the first time it is read, with its SC-EDC-v1 hash recomputed by the database; the inbox covers 60 months at a time (`?before=`), with the latest 200 trade confirmations | the current month is still added up on each read; older confirmations are reachable only through the statements | the row is immutable; the detail of each month is still read from the ledgers, by indexed client keys | page the confirmations (backend) |
| 29 | **Narrowed by migration `0033`'s release:** the server now writes the PDFs, but they carry no digital signature, and neither a statement nor the Constancia is a CFDI | a PDF is evidence that the client and an auditor can check, not a signed legal document or a tax receipt | trade confirmations, statements and the Constancia are drawn by the server (pdf-writer, pure Rust, deterministic bytes) from the same JSON the API serves; each carries the SHA-256 of that JSON (also in `X-Document-Digest`), its ledger reference and the reserve seal's Merkle root; for a closed period the digest can be recomputed at any time (a document still in progress changes with its period); the JSON download is the document as served | an advanced electronic signature on the server's PDFs (the institution's e.firma or a qualified seal, PAdES), and the SAT's CFDI for interest and withholdings with the Tax Center (roadmap 26) (backend, legal) |
| 30 | **Closed in code by migration `0040`:** the owner gets an email, and a notification in the app, when their beneficiaries or linked bank accounts change; the change itself leaves the email in an outbox, so a backend that dies does not lose it | a lockout sends no email; without an email provider only the notification remains; an email the provider refuses for about 4 hours is given up, with an `ALERTA` | saving needs a fresh step-up on that session (roadmap 22, migration `0022`), re-checked by the database; every try counts in the sign-in lockout; every version is immutable, chained and in the security log with its session, IP and device; the same idempotency key on every attempt, so a retry never arrives twice | configure the provider and the alert (operations) |
| 31 | **Closed by migration `0033`.** The SOFOM paid mutuum interest gross, without withholding ISR (LISR art. 54) | none left: only contracts settled before `0033` (demo data) have no withholding, and the Tax Center estimates theirs | at settlement the SOFOM withholds ISR on the capital at each year's LIF rate (`RETENCION_ISR`), credits the vault the net interest and books the ISR in the immutable payable `sofom.isr_retenido`; the database computes the same withholding and refuses a settlement without it; a year without its rate stops the payment instead of guessing it; the operator records each payment to the SAT (`ENTERO_ISR`), never more than a month withheld; the Tax Center, the CSV, the Constancia and its PDF show what was withheld (§6.1, §10.8) | load each year's rate when the LIF is published (§10.8); the returns, the payment deadlines and the annual information on interest paid (LISR art. 55, with real interest) stay with the tax advisor (treasury, tax) |
| 32 | The tax treatment of the synthetic instruments is provisional: equities and funds are estimated at the art. 129 rate, commodities and fixed income go to the annual return; RFCs are not validated against the SAT's registry | an estimate could differ from what tax counsel decides for synthetic, unlisted instruments | the page and the Constancia preview say they are estimates, not a tax determination; the rates are data per year, cited by article | a tax opinion on the classification, and the SAT's RFC validation service at onboarding (legal, tax, backend) |
| 33 | The Constancia de Retenciones is a preview: there is no CFDI de Retenciones (no PAC, no fiscal stamp), and real interest is not computed (it needs the INPC) | clients cannot file with the preview | the preview says it is not a CFDI; the CSV and the summary carry the nominal figures and their ledger hashes | issue the CFDI de Retenciones through a PAC after each year closes, with real interest from the INPC (backend, tax) |
| 34 | The W-8BEN is collected electronically but not yet given to a US withholding agent, and its electronic signature has not been reviewed against the IRS requirements for electronic forms | the form may not be accepted by a US custodian as is | each version is immutable, chained and in the security log with its session, IP and device; Part I comes from the verified file | review the electronic signature process with US tax counsel, and transmit the forms when a US custodian exists (legal, backend) |
| 35 | **Narrowed by migration `0027`, and closed for whoever has a strong factor:** the step-up check is the account password only for a client with neither a passkey nor two-step verification | such a client's stolen session **and** phished password pass the check | the check takes the strongest credential enrolled: with a passkey, only the passkey (biometrics or PIN on the device, bound to our domain, so it cannot be phished) or a recovery code; with two-step on, the authenticator code or a recovery code; the password alone is refused, and it no longer enrolls a new authenticator, generates recovery codes or, with only a passkey, changes the password; codes and passwords count in the sign-in lockout and the try that locks closes the session; every check, passed or failed, is in the security log with its IP and device; the Security page, the check and the sign-in page invite clients to add a passkey | require a passkey or two-step verification before a first withdrawal (security, frontend, backend) |
| 36 | **Closed by migrations `0038` and `0040`.** Each SPEI order, transfer in pesos, transfer of gold and payment with gold records the session that asked for it (`sesion_id`); the functions that write them refuse to run without one, the database requires it to belong to whoever pays or approves and to have an open step-up window, and since `0040` a `CHECK` refuses any new row without it, a company's or an individual's | the rows from before `0038` have no session: the constraints are `NOT VALID` and must not be validated | the step-up check runs before anything else in each of the six routes; `backend/tests/empresa.rs`, `backend/tests/step_up.rs` and `backend/tests/endurecimiento.rs` cover it | none |
| 37 | Savings plans have no market calendar: a purchase falls on its date, weekends and holidays included, and an asset that is not trading then skips it (`MERCADO_CERRADO`) instead of waiting for the next session | with live prices, a client's purchase on a market holiday is skipped, not deferred | prices are simulated and every asset trades in demo mode; a skipped purchase says why on the Vault, and the plan carries on at its next date | a trading calendar per asset and the purchase deferred to the next session (backend) |
| 38 | **Narrowed by migration `0028`:** a savings plan's purchases, and its skipped ones, reach the client only inside the app (no email or Web Push) | a client who does not open the app may not learn that a purchase was skipped (not enough cash, the market closed) | the Notification Center lists every purchase, made or skipped, with what it bought or why it did not happen in neutral words (an internal rule says only that it was not available), and the bell's badge rises as soon as it happens; the Vault still shows the last purchase; each purchase has its trade confirmation in the Document Inbox; every purchase, made or skipped, is an immutable event | email and Web Push delivery of the same notifications once item 1 is resolved (roadmap 30 leaves push and volatility warnings) |
| 39 | Purchases depend on the backend running: if no backend task runs for longer than a plan's period, the dates that passed are not bought and leave no skipped event (the next purchase is the first date still to come) | a long outage loses scheduled purchases silently, apart from the gap in the plan's periods | due purchases run as soon as a task is back (one per plan, at that moment's price); every pass logs what it did and errors are logged per plan; the plan's event log numbers its periods, so a gap is visible | record each missed period as skipped (`SERVICIO_NO_DISPONIBLE`) and alarm on a scheduler that has not run (backend, operations) |
| 40 | Price alerts reach the client only in the app: no push or email, and the "Price target reached" notice is remembered per device (browser storage) | a client learns that a target was reached only when they open the dashboard; on a new device the last day's are announced again | the asset's Price alerts card lists the targets reached in the last 30 days with their price and time; every alert keeps its reference price, the price that reached it and when | Web Push and email notices (Push Notification Center, roadmap 30, and item 1) (frontend, backend) |
| 41 | Discover shows the prices read when it opened, and the Vault's Watchlist those read when the dashboard loaded or the vault last moved: neither follows every price change | a watched asset's price can be minutes old on screen | the asset's page reads a fresh quote; orders and price targets are always checked against the catalog price on the server | stream catalog prices over the vault's WebSocket (backend, frontend) |
| 42 | The order history is read and sorted from the client's whole history for each page (the cursor seeks in the result), and the alerts' pass scans the active alerts every 5 s | read cost grows with an account's history, and the pass with the number of active alerts | 50 active alerts per client; an index on active alerts by asset; at most 500 clients per pass; pages of at most 100 orders | an index on each table's closing time per client, and checking only the assets whose price moved (backend, database) |
| 43 | **Narrowed:** a CEP that the relay posts must match its cent (tracking key, account, amount and date, when sent) before it links an account, but the backend fetches none, and withdrawals and transfers have no CEP on file: the Transfers page gives the details Banxico's lookup asks for and opens Banxico's page, where the client checks it | a client sees the CEP only on Banxico's site, and nothing confirms automatically that Banxico holds one | the details come from the order and the provider's notices (tracking key, operation date, banks, amount); the link can only open `https://www.banxico.org.mx/cep/` (the frontend's parser refuses any other); a simulated transfer says it has no CEP | once STP says how it delivers the CEP: turn on the interface (`backend/src/spei/cep.rs`) and keep each settled transfer's CEP, which needs a migration (backend) |
| 44 | **Narrowed further by migration `0040`:** the note that closes a clarification or a deposit claim is a text a compliance officer approved, or one a second operator approved word for word. An operator's KYC rejection reason and a company record's are still free text by one operator | two operators could still miss a paraphrase, and one could disclose an AML matter in a rejection reason | operators see no AML data, so they cannot read a freeze or an alert to disclose; the database refuses AML words in every text (its list is the console's since `0033`, risk 56), and the console checks them as they are typed; the backend also refuses control, invisible and non-Latin characters | write and approve the texts (compliance); the same rule for the two rejection reasons (backend, database) |
| 45 | **Narrowed further by migration `0040`:** clarifications are tracked against a 45-day target counted in calendar days from opening, the operators are reminded by email and in the log, and each case keeps a record of its reminders | an answer could still come late if nobody watches the log and no email provider is configured (the LTOSF, art. 23, bounds the time to answer) | the desk lists the active ones oldest first with each target date, and counts those due within 7 days and those overdue; the reminders of §10.7; the client sees each step and the note; every step is in the client's security log and the immutable staff trail | the alert on the ERROR line, and compliance's confirmation of the deadline and how it is counted (operations, compliance) |
| 46 | **Closed in code by migration `0040`:** a client claims a deposit that never arrived from the Transfers page; it opens a numbered case with its states and staff trail, answered from the operations console | the claims have no target date or reminders of their own | the lookup checks the client's own deposits first and never says that one is held; one active claim per deposit; the case tells the operator, not the client, when a notice with that key waits for review | confirm whether the 45 days apply to them (compliance) |
| 47 | **Narrowed for staff by migration `0040`:** a staff passkey needs a model on the approved list and its maker's certificate verified. For clients any authenticator is still accepted, and its `aaguid` is informative only | a client may keep a passkey in a weaker store (a password manager without hardware protection) or a synced one whose safety rests on the provider account (Apple, Google); certificate revocation lists are not checked: withdraw the model instead | user verification (biometrics or PIN) is required on every use; a passkey is bound to our RP ID, so a look-alike site cannot use it; the signature counter refuses a cloned key that counts; each passkey shows whether it is synced and where it was added; any can be removed at once | approve the staff models (security); the same rule for high-value clients, if wanted (product) |
| 48 | **Closed in code by migration `0040`.** A client who lost every passkey, authenticator app and recovery code is recovered from the operations console: one operator checks who they are and asks, another approves, and it happens 24 hours later | the identity check is a person's judgement; two colluding operators could remove a client's factors, but not sign in: the password is still needed, and a new factor takes a code sent to the client's email | the database enforces the two people, their open step-up and the wait, and cancels it if either lost the role; the client is told of each step by email and in the app and can cancel it; every step is in the client's log and in `nucleo.pasos_cuatro_ojos`; the removal closes every session | write the identity check operators must follow (operations, compliance) |
| 49 | **Closed in code, not yet tried on a real device:** Safari opens a passkey prompt only straight from a tap | if Safari still refuses one, the person taps once more | the ceremony is ready before the tap (when the check opens, or the pointer or the focus reaches the sign-in button), and stays ready for another tap; one prompt at a time; the automated tests simulate Safari's rule on Chromium | try it on an iPhone and a Mac before launch (§9) (frontend, QA) |
| 50 | The investor profile gates nothing yet (margin and options, modules 5 and 29, do not exist), so saving it needs no step-up check | when the gates arrive, someone holding a client's open session could change the profile to unlock products | every version is immutable, chained and in the security log with its session, IP and device; the Notification Center announces each one at once in every open tab; only a verified client answers, with their own session; the score and the tier are computed by the database, never sent | require the step-up check (migration `0022`) before saving as soon as the profile gates a product, and a yearly reminder to review it (backend, frontend) |
| 51 | The suitability methodology `SC-PERFIL-v1` (five questions, fixed points and caps, three tiers) is the engineering team's: compliance has not approved it, and the guidance by asset class is a fixed table | the profile may not meet the documented methodology the CNBV expects of investment services, or may classify differently than compliance would | the methodology is versioned in every row and in every hash; it is one SQL function and one Rust function tested against each other over all 1,024 answer sets; the page never presents the guidance as advice on a specific security | compliance review and sign-off of the questions, points, caps and guidance; a change ships as `SC-PERFIL-v2` beside the old versions (compliance, backend) |
| 52 | **Closed in code by migration `0040`:** each client's activity totals are kept in the database, updated with the ledger in the same transaction | until the new backend fills in an account that had movements, its totals are added up on each read | the fill runs one account at a time, outside the migration; pages of at most 200 movements through the ledger's (account, sequence) indexes; the totals come from the same snapshot as the page; `backend/tests` compares them with the ledger after every flow | none |
| 53 | **The rate feed is closed in code by the price oracle (`OraculoPreciosHttp`, migration `0037`, §10.13); the regulatory sign-off is not.** Dollar custody and conversion (migration `0030`) have no regulatory sign-off. An IFPE's operations in foreign currency need Banco de México's authorization and its rules for them; the dollars can only be converted back to pesos (no dollar deposit or withdrawal) | offering it in production without that standing would be a regulatory breach; a stale or wrong rate would price clients unfairly | outside `MODO_DEMO` a simulated rate never quotes (503); the oracle writes USD/MXN as `ORACULO` through `sc_oraculo` alone, checked in Rust and again in the database (fresh, coherent with the gold quotes within 0.5 %, no jump of more than 10 %); a rate older than its maximum age stops quoting, and `operable` closes it at once; the database fixes every quote's bid and ask from the mid and the spread, converts only the credit the client saw, and keeps Σ dollars = custody at every COMMIT, in the reserve cut and in its own chained ledger; buying dollars is evaluated by AML before any write | legal review and Banco de México's authorization for foreign-currency operations; the relay's market data provider under contract (Banxico FIX or a liquidity provider); daily reconciliation of the dollar custody, and limits per client if the authorization sets them (compliance, operations, treasury) |
| 54 | The corporate calendar's market events are a catalog the operations team keeps by hand; the seed is sample dates relative to the migration (two quarters at most) and outside `MODO_DEMO` only assets with a real price show | an outdated catalog shows a client no upcoming date, or a date the issuer has moved | every issuer date says Confirmed or Estimated; the clients' own fixed-term maturities are projected from their contracts and never go stale; the table is read-only for every application role | an issuer and Banxico feed (auction calendar, earnings dates, dividends and coupons with record and ex-dates) behind the oracle (operations, backend) |
| 55 | Conversions are not in the Tax Center: the gain or loss on dollars held (Mexican tax on foreign-exchange gains) is neither computed nor exported | a client's annual return or constancia misses the FX result of their conversions | every conversion keeps the exact rate, the mid and the spread cost, immutable and chained, so the computation can be added from the record | FX gain and loss per conversion (average cost of the dollars held) in the Tax Center and its CSV export, after tax review (tax, backend) |
| 56 | **Closed by migration `0033`.** The database's rule for the texts a client reads (`ifpe.nota_neutral`) missed words the console refused | none left: the database and the console refuse the same words | the rule now has the console's whole list (laundering, illicit funds, terrorism, sanctions, OFAC and the blocked persons list, monitoring, restrictions, in Spanish and English) for clarification notes and operators' KYC reasons; before enforcing it, the migration audited the texts clients already read (zero failing in every database here; on production it stops and names them, §6.1) and re-checks every stored note; the console uses one list, the database's (`TIPPING_OFF_TERMS`, `frontend/src/lib/operations.ts`) | add a word to both together: a migration and the console (backend, compliance) |
| 57 | **Closed by the STP gateway (`backend/src/spei/stp.rs`).** The SPEI participant's client was not integrated: the backend shipped only the simulated gateway, which moves no money | until STP is certified and configured, withdrawals, SPEI transfers and linking answer 503 outside `MODO_DEMO`, before anything is written; the CEP comes through your relay (item 60) | `registraOrden` and `consultaOrden` as STP's official SDK specifies them (its cadena original reproduced byte for byte in the tests), signed with the company's RSA key over mutual TLS; only a validation error STP documents is refunded, anything else is queried before resending; the 34 states map conservatively; outside `MODO_DEMO` the simulated gateway never runs, and without STP nothing is sent (503 `SPEI_NO_DISPONIBLE`, `VINCULACION_NO_DISPONIBLE`); startup refuses an incomplete set, a key that does not match its certificate, and CLABEs that are not STP's (§10.9) | certify on STP's test environment, then configure production (§9); keep third-party payments off until the treasury approves them (`SPEI_TRANSFERENCIAS_TERCEROS=false`) (treasury, operations) |
| 58 | **Closed by migration `0035`** where the bank reports the beneficiary's RFC or CURP. The bank's confirmation compared names only, so a CLABE held by someone with exactly the client's name linked | a namesake still links when the receiving bank reports no RFC or CURP (`ND`), or only a generic SAT RFC; a bank that reports the holder differently (abbreviated, a surname missing) fails the match, and the client cannot link that account | a reported RFC or CURP must be the client's (CURP, RFC, or RFC without homoclave), in the database and in the backend, which must agree; otherwise `RECHAZADA_TITULAR` (a namesake) or `FALLIDA` (a malformed value, quarantined); plus the name rule, the CLABE active for no other client, at most 5 verifications a day in the security log, and withdrawals only after the client's own step-up (§6.3) | ask STP which banks report the RFC or CURP on the CEP; a reviewed path for a holder that differs only in format (compliance, backend) |
| 59 | The operating account that pays the cents is outside the client ledger: its balance, the participant's fees and the returned cents are reconciled by the treasury, not by the database | an empty account makes every verification fail; a cent nobody reconciles goes unnoticed | one row per cent in `ifpe.verificaciones_clabe` (tracking key, date, result) to reconcile against the participant's statement; at most 5 cents per client a day; a returned cent comes back to the account (§6.2) | an alert on the account's balance and a monthly reconciliation in the treasury's routine (treasury) |
| 60 | STP's notifications and each cent's CEP reach the backend through a relay the institution runs: STP does not sign its notifications with HMAC, and `consultaOrden` documents no CEP | while the relay is down, deposits are not credited and cents are not verified; the relay holds the webhook secret; it translates STP's notifications into this backend's contract (§10.9), which no STP document fixes: `causaDevolucion`, for one, is not in STP's SDK, so it is accepted as a number or as numeric text | outbound orders are followed by `consultaOrden` without the relay; every webhook is signed, time-limited, idempotent and allowlisted; a verification without its CEP fails after `SPEI_VERIFICACION_ESPERA_HORAS` and the client tries again; a malformed notification is quarantined (§10.9) | build the relay with STP's notification contract, certify it with the gateway, alert on its lag, and reconcile deposits daily against STP's statement (operations, backend) |
| 61 | **Closed in code by the price oracle (`OraculoPreciosHttp`, role `sc_oraculo`, migration `0037`, §10.13).** Allocated gold (migration `0036`) ran on a simulated price: no XAU/MXN feed was integrated | none left in code. Until the relay is in service, outside `MODO_DEMO` gold does not quote (503 `ORO_NO_DISPONIBLE`) | the oracle polls the institution's relay over HTTPS with an API key, checks each observation in Rust and again in the database (fresh, at most 5 s in the future, newer than the last, the three quotes coherent within 0.5 %, no jump of more than 10 % against a price in force) and writes it through `sc_oraculo`, which can insert observations and nothing else; the database derives the price per gram; a price older than its maximum age stops quoting, `operable` halts it at once, and an ERROR alert repeats while no fresh price arrives; the observations are an immutable history | before gold is offered: the relay in service with its market data provider under contract (a liquidity provider or a published fixing), `ORACULO_*` configured and the alert paged (§9) (operations, treasury) |
| 62 | Trusts, bars and the fiduciary's attestations are registered by the schema owner through the DBA path, until migration `0039` (not on `main`), which adds a console screen where one operator requests a bar or an attestation and another approves it, and the lock that keeps a purchase and a bar leaving at once from crossing; the only trust today is the demo one (`MODO_DEMO`), whose bars do not exist; neither the product nor its structure has had a legal review | without a signed trust there is no real backing, yet the Vault's gold card already describes the trust; a mistyped bar or attestation stays in the record (rows cannot be edited; a bar can only be taken out) | every row is checked (format, fineness, weight, one serial per refiner) and immutable; the database keeps the clients' gold within the bars in custody at every COMMIT and refuses to take out a bar that backs it; each cut publishes the bars and the inventory hash; demo trusts are ignored outside `MODO_DEMO` and marked `DEMOSTRACION` in the inventory; §10.11 asks for a ticket and a second approver | a legal review (whether the institution may offer allocated gold, and a trust that keeps the bars outside its balance sheet and estate), the signed trust, and a reconciliation with the fiduciary's inventory at each attestation (legal, treasury, backend, frontend) — **blocker for offering gold** |
| 63 | An operation uses one trust: a purchase goes to the first active trust with free gold, a sale or a fee comes from the first with enough of its clients' gold | with several trusts, a sale larger than any one trust's clients' gold is refused (503 `ORO_NO_DISPONIBLE`) even when the sum covers it | one trust is expected at launch; the refusal moves nothing and is logged (`ningún fideicomiso tiene el oro de la operación`) | split an operation across trusts, or rebalance the clients' gold between trusts with the fiduciary (backend, treasury) |
| 64 | No physical delivery: neither the API nor a console deposits or redeems bars for a client; the ledger's `DEPOSITO_ORO` and `RETIRO_ORO` are reserved to the schema owner and have no AML evaluation | a client can sell their gold or transfer it to another client, but cannot take the metal | the API's role cannot write them (`tx_oro_sin_fisicos`), and §10.11 forbids using them for clients | design delivery with the vault operator: minimum weights, fees, logistics, the withdrawal's KYC and AML evaluation, and its tax lot (product, compliance, backend) |
| 65 | The gold's tax lots give the nominal result only: the weighted-average cost and the gain or loss of each disposition, with no inflation adjustment (INPC), no withholding and no CFDI | a client's annual return may need figures the platform does not compute; if the law requires the institution to withhold on, or report, an individual's disposition, it is not done | triggers write the lots from the ledger, and they add up to each gold account at COMMIT; the Tax Center, the CSV and the Constancia show the nominal figures and say they are not a tax determination | tax counsel's opinion on the gold's treatment (the real gain with the INPC, and any withholding, report or CFDI the institution owes), then compute it (tax, backend) |
| 66 | The custody fee (40 bp a year, Actual/365 on each day's closing balance, charged monthly in gold) is a commercial parameter; a vault that cannot be debited waits, and what the balance no longer covers is waived | a frozen vault's months are charged when it is released; waived fees are revenue lost | the database computes each month from the ledger and accepts no other amount; every month is recorded, even at zero, with the rate, the fee, what was charged and what was waived; a new rate is a new version from the first day of a month | the business approves the rate and its disclosure in the contract; a report of waived fees for the treasury (business, backend) |
| 67 | **Closed in code by four eyes on every payment out of a company (migration `0038`, §6.6); the process around it is not.** A person with a treasury role submits a payment and another treasury admin approves it, each from their own sign-in; the company's own sign-in does neither. That sign-in still grants the roles | whoever holds the company's password chooses who has the two roles; notices of a waiting payment are in the app only; while acting, opening a SPEI clarification or marking notifications as read is refused (403) | the database refuses a company's payment without a pending request, a different approver with the role and a step-up window, and the same data; the submitter's role and limits are checked again when it is paid; every step is recorded with its person and session (`kyc.solicitudes_pago_empresa`, `kyc.operaciones_empresa`) | decide whether granting a treasury role also needs a second person, whether small payments go without approval, notices by email, and clarifications opened while acting (compliance, legal, backend, frontend) |
| 68 | **Partly closed by the beneficial owners and the console's Corporate KYC tab (`0037`), and by the registered documents and the change of representative with two operators (`0039`, not on `main`).** Only a document's metadata and SHA-256 are kept, because there is no file storage, and new company data (razón social, RFC, deed) still has no route | the desk receives the files outside the platform and compares them with the registered SHA-256; a company that changes its name or deed cannot update its record | the record is validated (a 12-character RFC with its check digit, dates, deed numbers); the beneficial owners are captured with their CURP, ownership, control mechanism and identity document, append-only, at most 100 % declared, with at least one to verify and to stay verified; the desk works in the console, where a verdict needs the representative's acceptance and verified KYC and a beneficial owner, keeps its operator, and never comes from the company's own operator; the rejection reason passes `ifpe.nota_neutral`; companies verified before `0037` declare their owners afterwards (§6.5) | file storage (encrypted, with malware scanning and retention) for the documents, and a route to change the company data with a new review (compliance, backend, frontend) |
| 69 | The AML engine screens gold as pesos: a purchase is the `COMPRA_ORO` channel, a transfer between clients `ORO_ENVIADO` and `ORO_RECIBIDO` (entity `ORO`), valued at the mid | the rules for precious metals under the LFPIORPI, and any threshold or notice they set, are not applied | gold enters the structuring bands, the rapid pass-through (R11), the circular flows (R25) and the batch monitor like pesos; both sides of a transfer are evaluated and covered at COMMIT; a frozen client cannot debit gold | compliance's analysis of the LFPIORPI and the IFPE provisions for gold, then their rules and thresholds in the engine (compliance, backend) |
| 70 | The rebrand removed "bank" from the client-facing texts, the metadata and the PDFs, but LIC art. 105 also reserves other terms (such as *crédito*, *ahorro* or *fiduciario*), and their equivalents in any language, to authorized institutions, with exceptions | a name or text that uses a reserved term without authorization could breach the law | the platform calls itself a custody vault and treasury (*Bóveda de Custodia Patrimonial y Tesorería*); the smoke test checks the landing and its metadata, and a PDF test each page, for that descriptor and no bank wording; references to the client's own bank stay | legal review of the name, the domain, the texts and the PDFs against the article and its exceptions before launch (legal, frontend) |
| 71 | The price relay is in the repository (`services/price-relay/`, §10.13), but no market data provider is chosen or contracted | until it runs, gold and the dollar do not quote outside `MODO_DEMO`; a relay that passes a wrong price that stays coherent and within 10 % of the last one would be applied | the database refuses stale, future, out-of-order, incoherent and jumping observations; `operable` halts either price at once; every observation is kept with its source label | choose and contract the provider, add a second source to compare against, deploy the relay and monitor it (operations, treasury, backend) |
| 72 | **Closed in code by migration `0039` (not on `main`), off until legal publishes the texts** (`CONTRATOS_EXIGIR_ACEPTACION`). While it is off, accepting the agreements in force is recorded, but operating does not require it: a client who has not accepted a new version keeps operating | a client could operate under a version they did not accept | the KYC submission still records the onboarding acceptance; each new acceptance is immutable, with its digest, session, IP and browser; the Agreements page shows each version to accept | legal publishes the real texts and confirms which agreement gates which operation; then turn it on (§10.14) (legal, operations) |
| 73 | No post-quantum key exchange on the connections that use `ring`: the backend's outbound HTTPS (STP, email, the price relay) and its database connections, and the price relay's TLS. `ring` is intentionally retained for now; `rustls` marks `crypto::ring::default_provider` deprecated for this reason, and the warning is silenced only on the statements that choose it (`backend/src/https.rs`, `backend/src/spei/stp.rs`, `backend/tests/https.rs`, `services/price-relay/src/server.rs`) | traffic recorded today could be decrypted later by an attacker with a capable quantum computer | TLS with classical key exchange; inbound, the single host's nginx offers the hybrid `X25519MLKEM768`, and on AWS `alb_ssl_policy` can select a `-PQ-` policy (the default does not) | move to a `rustls` provider with hybrid key exchange (for example `aws-lc-rs`), first checking the build, the distroless image and each provider's compatibility, then remove the `allow(deprecated)` attributes (backend, infrastructure) |

### 12.1 Path B: what stays open to reactivate the `depositum` Warehouse

On 2026-12-22 the code was frozen at tag `freeze-boveda-8360044` ([`docs/PACTUM_ROADMAP.md`](docs/PACTUM_ROADMAP.md)). The freeze closes nothing, and `main` has moved on since (below). Before the Warehouse operates again, these remain open:

- **Risk 4:** no `pgaudit` on AWS; on a single host it is opt-in (§5.13).
- **Biometric KYC:** no provider is integrated (`ProveedorNoConfigurado`, so onboarding answers 503). It is an external prerequisite (§2.2), not a numbered row above.
- **Risks 61 and 71:** the price oracle and the price relay are both in the repository, but no market data provider is chosen or contracted, so no real gold price runs.
- **Risk 62:** no signed fiduciary trust, real bars or legal review.
- **Risks 66 and 67:** the custody fee needs business approval and disclosure; on `main` a company payment needs no second person (draft PR #76, below).
- **Risk 69:** the precious-metals rules of the `LFPIORPI` are not analyzed or applied.
- **Risk 70:** the legal review under art. 105 of the `LIC` is pending.

Every other open row above, and the checklist in §9, still applies.

**On `main` since the freeze** (synced 2026-12-23):

- **Tests:** the company end-to-end checks no longer race ([#61](https://github.com/Adex90/dex-project/pull/61): `X-Empresa-Id` calls are recorded from the navigation, not the click), and the smoke test waits for the company form's details and the withdrawal sheet's layout ([#72](https://github.com/Adex90/dex-project/pull/72)).
- **`there is already a transaction in progress`:** fixed ([#64](https://github.com/Adex90/dex-project/pull/64)): a request cancelled during `BEGIN` leaves no transaction in the pool.
- **Route A surface:** the mocked "Sovereign Yield" and cashback card are hidden (`SHOW_MOCK_PRODUCTS = false`, [#62](https://github.com/Adex90/dex-project/pull/62)), and the modules outside Route A are off unless `MODULOS_PROTOTIPO` and `NEXT_PUBLIC_MODULOS_PROTOTIPO` are `true` ([#63](https://github.com/Adex90/dex-project/pull/63); Appendix A).
- **Price relay:** `services/price-relay/` is in the repository, with its own CI job, and the screens say when gold has no price ([#65](https://github.com/Adex90/dex-project/pull/65)). No provider is contracted (row 71).
- **Sign-in:** the browser's session is in an HttpOnly cookie, with a nonce-based CSP ([#75](https://github.com/Adex90/dex-project/pull/75); row 17). Backend and frontend must be released together.
- **Treasury:** the page loads while someone acts for a company ([#77](https://github.com/Adex90/dex-project/pull/77)).
- **Backend operations:** guardrails without migrations for rows 20, 21, 24, 28, 30, 43 to 46 and 52 ([#87](https://github.com/Adex90/dex-project/pull/87)). Its description has the schema proposed for what is left.

**Not on `main`:**

- **Draft [PR #76](https://github.com/Adex90/dex-project/pull/76):** four eyes on company payments and the session behind each payment, with migration `0038` (risks 67 and 36). It waits for legal to confirm the `ifpe.cuentas` model, because migrations are forward-only.
- **Risk 60 (STP webhook relay):** code is committed on the unmerged branch `feat/m4-stp-relay-and-ci-hardening`; no pull request, not reviewed or run in CI. On `main` the risk stands as written. Updating that branch will meet `nginx/allowlist/spei-webhook.conf`, which now starts closed.
- **Hardening of `deploy-frontend.yml`** (OIDC, actions pinned by SHA): not done. The workflow still uses static AWS keys and `@v4` tags.

**Dated exceptions in force** (§3):

| Advisory | Where | Expires | What enforces the date | Accepted by |
|---|---|---|---|---|
| `CVE-2025-68121` (Go standard library in the postgres image's `gosu`) | `.github/trivyignore.yaml`, `expired_at` | 2027-01-31 | Trivy: the gate fails again after it | no person is named: "whoever approves that change" (proposed 2026-10-28) |

### 12.2 Pre-code risks for Pactum Clearing (independent repository)

These belong to a separate product in a separate repository. They are not residual risks of this code, so they are lettered `P1`–`P5` and are not part of the numbering above. Evaluate all five before writing the Pactum MVP.

| Ref | Risk to evaluate |
|---|---|
| P1 | **Arbitrator collusion**, and the design of the arbitrators' own capital at risk (`stake`) |
| P2 | **The physical oracle problem:** logistics inspection, documentary evidence, and shrinkage and loss tolerances |
| P3 | **Enforceability of awards** under the 1958 New York Convention, and compatibility with Mexican law for real businesses |
| P4 | **Tax treatment** (`CFDI`, `ISR`, `IVA`) of transactions cleared in a single non-fiat or asset-backed unit |
| P5 | **No custom cryptography in the MVP:** only already-audited multisig tools; no custom `PSBT` / `Miniscript`, and no premature multi-asset migration `0038` |

---

## Appendix A. Configuration reference

- **Backend variables:** `.env.example`. Every variable `NAME` also accepts
  `NAME_FILE`. README, "Production database users", explains the container contract.
- **Single host:** `deploy/compose.env.example` holds the non-secret settings, and
  `scripts/generate-secrets.sh --help` explains the secrets.
- **AWS:** `terraform/variables.tf`, documented in `terraform/README.md` (Inputs), with
  an example in `terraform/terraform.tfvars.example`.
- **Edge:** `nginx/` (rate-limit table in `nginx/snippets/rate-limits.conf`; webhook
  allowlists in `nginx/allowlist/`).
- **The proxy's networks:** `HTTP_PROXY_REDES`, comma-separated (`10.0.1.0/24`). With
  `HTTP_PROXY_CONFIABLE=true`, `X-Forwarded-For` counts only on a connection from one of
  them. Unset, they are the private, shared (`100.64.0.0/10`), link-local and loopback
  ranges, which cover the Docker networks and the default VPC (`10.40.0.0/16`): set it
  only if the proxy connects from another address. A value replaces the default, and an
  invalid one stops the service at startup.
- **The clarification reminders:** `ACLARACIONES_RECORDATORIO_INTERVALO_SEG`, in seconds
  (21600 by default; 0 turns them off), explained in §10.7.
- **Staff passkeys:** `WEBAUTHN_RAICES_ATESTACION_FILE`, a PEM file with the makers'
  attestation roots, explained in §10.3. Unset, staff cannot add a passkey.
- **Setting the proxy's networks or the reminders:** `app_environment` on AWS, `deploy/compose.env` on a
  single host.
- **Single host only** (`deploy/compose.env`): `NGINX_UID`, `NGINX_TMP_SIZE` and
  `NGINX_MEMORY_LIMIT` (§5.2, §5.3); `DB_TLS` and `COMPOSE_FILE` (§5.12, §5.13).
- **Linking bank accounts (migration `0034`):** `SPEI_VERIFICACION_CLABE`,
  `SPEI_VERIFICACION_NOMBRE`, `SPEI_VERIFICACION_RFC` and
  `SPEI_VERIFICACION_ESPERA_HORAS`, explained in §6.2 (`app_environment` on AWS,
  `deploy/compose.env` on a single host).
- **The SPEI participant (STP):** `STP_URL_BASE`, `STP_URL_CONSULTA`, `STP_EMPRESA`,
  `STP_LLAVE_PRIVADA_PEM_FILE`, `STP_CLAVE_PRIVADA_PASS_FILE`,
  `STP_CERTIFICADO_PEM_FILE`, and the webhooks' `SPEI_WEBHOOK_SECRETO_FILE` (or
  `STP_WEBHOOK_SECRETO_FILE`), explained in §10.9 (`enable_stp` on AWS).
- **Transactional email:** `CORREO_API_URL`, `CORREO_API_KEY_FILE` and
  `CORREO_REMITENTE`, explained in §10.10 (`enable_email_provider` on AWS).
- **The price oracle (gold and the dollar):** `ORACULO_PRECIOS_URL`,
  `ORACULO_PRECIOS_API_KEY_FILE` and `ORACULO_MAX_ANTIGUEDAD_SEG`, explained in §10.13
  (`enable_price_oracle` on AWS, `deploy/compose.env` and
  `secrets/price_oracle_api_key` on a single host).
- **Agreements before operating:** `CONTRATOS_EXIGIR_ACEPTACION`, `false` by default,
  explained in §10.14 (`app_environment` on AWS, `deploy/compose.env` on a single host).
- **Allocated gold's custody fee:** `CUSTODIA_ORO_INTERVALO_SEG`, the seconds between
  the worker's passes (3600 by default; 0 turns it off), explained in §10.11
  (`app_environment` on AWS, `deploy/compose.env` on a single host). The price, the
  trusts, the bars and the fee's rate are rows in the database, not variables.
- **Prototype modules, outside Route A:** `MODULOS_PROTOTIPO` (backend) and
  `NEXT_PUBLIC_MODULOS_PROTOTIPO` (frontend, read when it is built). Both are off by
  default: with nothing set, fixed-term mutuum (SOFOM), the securities market,
  dollars and the W-8BEN have no routes, pages or background tasks. `true` turns
  them on, and only on both sides together. Turn them off only on a database with
  no mutuum contracts, market positions or dollar balances: their holders would
  have no way to take them out. The investor profile is part of them: its route and
  page exist only with them. `docker-compose.yml` passes both, `false` unless the
  env file says otherwise; the frontend's half needs the image rebuilt.

## Appendix B. Version pins outside Dependabot

Dependabot updates the npm lockfiles, Cargo, GitHub Actions, the Dockerfile and compose
base images (digests included) and the Terraform providers. These pins are bumped by
hand:

| Pin | Where |
|---|---|
| Rust toolchain `1.97` | `ci.yml` (`RUST_TOOLCHAIN`); keep in step with the `rust:1.97.x` builder in `backend/Dockerfile` |
| Node major `22` | `ci.yml` (`NODE_VERSION`); runtime `nodejs22` base |
| Trivy, Terraform, tflint, hadolint, ShellCheck, actionlint versions and checksums | `ci.yml` / `security.yml` `env:` |
| SBOM generator (`docker/buildkit-syft-scanner`, by digest) | `ci.yml`, job `docker`; §3 |
| tflint AWS ruleset | `.github/linters/.tflint.hcl` |
| PostgreSQL major (16) | `docker-compose*.yml` tag, `db_engine_version` in Terraform |
| RDS CA (`rds-ca-rsa2048-g1`) | `terraform/rds.tf` |

## Appendix C. Verification evidence

Gathered while preparing this document, in a sandbox with Docker 29.8 and compose 5.6.

**Single-host stack** (`docker-compose.yml`, production-mode secrets owned by root):

- **Start-up:** a fresh volume came up in about 12 s. migrate exited 0. db, backend,
  frontend and nginx were healthy.
- **Containers:** db ran as 70:70, backend and frontend as 65532:65532, nginx as
  101:101. Every container had `ReadonlyRootfs=true`, `CapDrop=[ALL]`,
  `no-new-privileges`, and memory, CPU and PID limits. Only nginx published ports.
- **Isolation:** nginx and the frontend could neither resolve nor reach the database.
  The frontend could neither resolve nor reach the backend, by name or by address. The
  frontend, the database and the backend's egress network (internal by default) had no
  internet access. nginx reached the frontend and the backend. The backend reached the
  database.
- **Database roles:**
  - `postgres` is the only superuser.
  - `synthetic_owner` has LOGIN and CREATEROLE but not SUPERUSER, CREATEDB or BYPASSRLS,
    and owns the database and every schema.
  - `sc_app` is NOINHERIT and holds 8 memberships with `INHERIT FALSE, SET TRUE` (9
    since migration `0010`, below).
  - Every password is stored as a SCRAM-SHA-256 verifier, and the backend connects as
    `sc_app`.
- **Secrets:** no secret value appears in `docker inspect` or in the image history.
- **Edge:**
  - TLS 1.3 with HTTP/2; TLS 1.2 refused; the handshake refused for an unknown SNI.
  - HTTP is redirected to HTTPS with a 301.
  - HSTS, CSP, X-Frame-Options DENY, nosniff, Referrer-Policy and Permissions-Policy
    are present.
- **Browser end-to-end tests through the TLS edge:** AML suite 113/113, smoke suite
  47/47.
- **Rotations:**
  - Owner and superuser passwords changed in the database; migrate and superuser logins
    worked with the new values, and the old superuser password was refused.
  - `app`, `jwt` and `spei` recreated the backend healthy, and the old webhook secret
    moved to `_previous`.
  - `--clear-previous` emptied it.
- **Backup and restore** into a fresh volume: `pg_restore --exit-on-error` exited 0.
  migrate exited 0 and the backend was ready. The migrations and every non-empty
  table's row count were identical. `aml.verificar_bitacora()` reported `valido = t`
  (105 rows, 2 seals) on both databases.
- **Certificate hook:** a certbot-style renewal swapped the served certificate
  (fingerprint changed) without restarting nginx.

**Two-step verification and password reset** (migration `0010`): the same single-host
stack, both images rebuilt from this change, production mode (`MODO_DEMO=false`), every
request through the TLS edge:

- **Start-up:** from a fresh volume, migrate exited 0 and every service was healthy.
  `sc_app` holds 9 memberships with `INHERIT FALSE, SET TRUE` (`sc_auth` added) and
  cannot read `totp_secret`.
- **Enrollment of the bootstrap operator:**
  - The password alone answered `MFA_ENROLLMENT_REQUIRED`, and that token was refused
    on `/api/v1/aml/*`.
  - Setup returned the secret and an SVG QR code with `Cache-Control: no-store`.
  - The database held only a `v1:` envelope. It decrypts with `mfa_encryption_key`
    under this account's associated data, and not under another account's.
  - A wrong first code was refused. The first valid code enabled MFA and started the
    session, and the enrollment token stopped working.
- **Sign-in:** `2FA_REQUIRED`, then `verify-mfa`. A code already used was refused. The
  access token carried `mfa: true` and lasted 30 minutes.
- **Password reset:** the same 202 for an account and for an unknown email. Only the
  token's SHA-256 was stored, and neither the link nor the token reached the logs.
- **Audit:** `kyc.eventos_autenticacion` recorded the secret's generation, the rejected
  code, the activation, the verification and the reset request.
- **Key rotation** (§8.2): `--rotate mfa`, then recreating migrate and the backend,
  re-encrypted the secret (`recifrados=1`). Sign-in worked with both keys loaded, and
  again after `--clear-previous mfa`.
- **Pages:** `/auth/login`, `/auth/mfa-setup`, `/auth/forgot-password` and
  `/auth/reset-password` answered 200 through nginx. The CSP allows the `data:` QR image.
- **Browser end-to-end tests** (local stack, `e2e/aml-stack.sh`): AML suite 121/121, now
  enrolling every staff account at its first sign-in and retrying after a wrong code;
  smoke suite 47/47.

**DBA access path** (`terraform/bastion.tf`, `scripts/db-tunnel.sh`). No AWS account was
available, so Session Manager itself was not exercised. Everything around it was:

- **Terraform checks:**
  - `terraform validate` passes.
  - tflint is clean. Its AWS ruleset is active: it flags a misspelt instance type when
    one is planted.
  - checkov passes every check on the bastion: IMDSv2 only, no public address, encrypted
    root volume, detailed monitoring, no ingress rule, rule descriptions, IAM least
    privilege.
  - Trivy finds nothing HIGH or CRITICAL. It flags `http_tokens = "optional"` when that
    is planted.
- **Mocked `terraform test`** (mock AWS provider; the test is not committed). Four runs
  apply the whole configuration:
  - **Default:** a `t4g.nano` in the first app subnet with the arm64 AMI; the
    `ssmmessages` and `ec2messages` endpoints; 5432 from the bastion into the database
    group; every `dba_tunnel` field.
  - **Non-burstable x86 type in another zone, with a session KMS key:** the x86_64 AMI;
    no CPU-credit setting; the KMS policy.
  - **Unknown zone:** refused by the precondition.
  - **Switched off:** no bastion resource, rule, endpoint or policy; null outputs; the
    `ssm` endpoint and the EBS key kept.
- **`scripts/db-tunnel.sh`:** 26 checks against PostgreSQL 16 with TLS and SCRAM. The
  AWS CLI, the Session Manager plugin and Terraform were stubbed.
  - **psql mode:** connected as the master user over TLS 1.3 with `verify-full`.
    `start-session` received the instance, the document, the RDS host, 5432 and the
    local port. Afterwards the tunnel, the plugin and the temporary password file were
    gone.
  - **Outputs:** read when saved alone, as the whole `terraform output -json`, and live.
  - **TLS:** `verify-full` refused an unrelated CA and a certificate for another host
    name.
  - **Ctrl-C:** on a pseudo-terminal, Ctrl-C cancelled a running query, and the same
    session ran the next query through the same tunnel.
  - **Tunnel-only mode:** the printed psql command connected, and Ctrl-C closed the
    tunnel.
  - **Refusals:** a local port in use, a bastion unknown to Systems Manager or not
    online, a disabled bastion, no access to the secret, malformed outputs.
  - **CA bundle:** the regional RDS bundle was downloaded once into the cache.
  - **Password:** it contained `:`, `\` and `!`, and appeared in no output and no
    command line.
  - ShellCheck is clean.
- **Bootstrap SQL.** The database was migrated with every migration by an owner without
  superuser, like the RDS master user. The §4.1 promotion through the tunnel printed one
  row and `UPDATE 1`; repeated, it printed `UPDATE 0`. The check query listed the officer
  with `mfa_enabled = f`.

**Request hardening, rate limits, row-level security and dependency audits**
(migration `0011`):

- **Mass assignment.** `tests/entrada.rs` scans the source for every `Json`/`Query`
  request type and every struct nested in one, and finds `deny_unknown_fields` on all
  of them. With the attribute removed from a query struct and from a nested struct,
  the scan names both. Over HTTP, injected fields are rejected with 400 `VALIDACION`
  and nothing is created:
  - a sign-up with `"rol": "CUMPLIMIENTO"`;
  - a transfer with `cuenta_origen_id`, `comision` or `estado`;
  - a movements query with `cliente_id`;
  - a proof check with extra fields in the leaf or a step.
- **Rate limits** (`tests/limites.rs`, 8 tests, limits switched on):
  - **Sign-in:** limited per IP, with `429 REINTENTAR` and `Retry-After`; another IP
    is unaffected.
  - **Behind the proxy:** the last `X-Forwarded-For` hop counts, so rotating the
    client-written entries does not help, and two clients behind one proxy keep
    separate counts.
  - **Without a trusted proxy:** the header is ignored.
  - **IPv6:** counted per /64.
  - **KYC verification:** limited before authentication.
  - **Webhooks:** keep their own quota after the general one is used up.
  - **Health probes** are never limited, and with the limits off nothing is.
- **Row-level security:**
  - **`tests/rls.rs`** (5 tests), on data built through the app's own flows
    (verified clients, deposits, an internal transfer): a client-scoped transaction
    sees one user, one account and only its own movements. A transfer is visible to
    both sides. Asking for another client's rows returns nothing. Without a client
    the role sees nothing; with a value that is not a UUID the query fails.
    `sc_cliente` cannot update, delete or insert, nor read credentials.
  - **SQL suite** `tests/db/0011_rls_por_cliente.sql`: 17 checks, run with a role
    that is not a superuser, like the RDS master user.
  - **Earlier suites:** all six pass unchanged with RLS enabled on the six
    additional tables.
- **Dependency audits:**
  - **cargo audit:** on the lockfile as merged, it found 7 vulnerabilities and 1
    unsound warning: rustls (4 advisories), rustls-webpki and webpki-roots (both
    accepted distrusted intermediates), rsa, and tokio `AsyncFd`. The `cargo update`
    of rustls, rustls-webpki, webpki-roots and tokio fixed all but `rsa`, which has
    no fix and is never compiled; it is now an exception with a build-time guard.
    1,422 advisories, 309 crates, clean.
  - **npm audit:** runtime dependencies clean; 6 moderate findings in dev-only lint
    tooling, below the gate's threshold.
  - **In Docker, the backend `audit` stage:** passes on the current lockfile. On the
    pre-update lockfile it fails the build (6 vulnerabilities and the denied tokio
    warning).
  - **In Docker, the frontend `audit` stage:** passes on the current lockfile. It
    fails the build with `lodash@4.17.20` added as a runtime dependency.
  - **Full images:** both build through the gate (`COPY --from=audit`), and the
    marker is in neither runtime image.
  - **`rsa` guard:** passes when `rsa` is absent, as in the full backend build; fails
    when the crate is in the graph and when `cargo tree` errors.
- **Real server, limits on** (the binary with the default quotas):
  - **Sign-in:** ten bad sign-ins from one IP get 401, and the eleventh gets
    `429 REINTENTAR` with `Retry-After: 11`.
  - **Spoofed header:** a request with a forged `X-Forwarded-For` still gets 429.
  - **Health probes:** `/salud` and `/vivo` still answer 200.
- **Browser suites** (local stack with migration `0011`, limits off because every
  browser comes from 127.0.0.1):
  - **Results:** smoke passes all 47 checks, AML all 121.
  - **Fixed check:** the AML wrong-code check now skips Next.js's empty route
    announcer, which also has `role="alert"`. When the refusal arrived after the check
    ran, it had read the announcer and failed: 3 of 4 times on one run.
- **Backend:** rustfmt and clippy `-D warnings` clean; 314 tests passed, 0 failed.
  hadolint, actionlint and ShellCheck (with the CI settings) are clean.

**Step-up authentication** (migration `0022`, `/api/v1/auth/step-up`, the check
before withdrawals, transfers and saving the beneficiaries):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (17 suites), the new `tests/db/0022_verificacion_reforzada.sql` (51 checks)
  included; the 0020 suite now saves from sessions with an open window. It covers:
  - a session born without a window: `sc_auth` cannot set one, and the schema owner
    is refused too;
  - opening: whatever is written, the database stamps now + 5 minutes, never past
    the session's expiry (120 seconds for one ending in 2 minutes), on every write
    of the column (writing the same value again counts); a revoked session, an
    expired one or one revoked in the same statement opens none, for the owner
    either; with the trigger off, the CHECK still refuses a window past the
    expiry; NULL closes it without an event;
  - the log: one `STEP_UP_VERIFICADO` per window, with the session, the request's
    IP and device (the session's without them), the seconds and `sc_auth` as the
    author; `sc_auth` cannot log one without its window, with another client's or
    without a session; the detail stays numeric and the log immutable;
  - beneficiaries: a designation without a session, from one without a window,
    with another client's window, an expired window or a revoked session (even
    with its window), or from the owner without one, is refused
    (`SC_STEP_UP_REQUERIDO`) before the KYC rule; with its window it is saved, its
    session in the version and in the event, and nothing is left of the refused;
  - privileges: `sc_auth` updates only the window, last use and the revocation;
    `sc_kyc` reads the window and cannot write it; the client cannot read it; no
    other application role touches it.
- **Backend:** rustfmt and clippy `-D warnings` clean. 446 tests passed, 0 failed
  (438 before):
  - `tests/step_up.rs`: without a window, `/wealth/withdraw`, `/ifpe/retiros`,
    `/ifpe/transferencias`, `/spei/transfer` and `/kyc/beneficiarios` answer 403
    with the constant message and nothing moves or is saved, while reads stay
    open; with the password the same requests and keys pass (600 of 1,000 left);
    the window is 300 seconds, on that session only, and `GET` reports it; the
    failed and successful checks are in the security log with the session, the IP
    and the device, which the client reads; a success resets the counter; four
    refusals say 4, 3, 2 and 1 tries left, the fifth answers 423
    `SESION_BLOQUEADA` and closes the session (`BLOQUEO`), and the account then
    refuses the right password from another session and at sign-in (423
    `BLOQUEADO`, uncounted); with two-step on, the password, an empty body, a
    malformed code and both fields are refused without counting, a wrong code
    counts, a code with spaces passes and the same code fails on another session;
    an expired window is refused until the next check;
  - `tests/beneficiarios.rs`: the database refuses a designation from a session
    without a window or with another client's (403), and takes it with its own;
  - `tests/aml.rs`: without a window a frozen and an unfrozen client get the same
    bytes, the frozen one confirms like anyone, and `GET /auth/step-up` passes the
    tipping-off guard; the other suites confirm before moving money;
  - unit tests for the error mapping and the tries left in the error body.
- **Frontend:** typecheck, lint, 323 unit tests (311 before: the status and window
  parsers rejecting malformed answers whole, the request body, the feedback after
  a refusal, the descriptions of what waits, the two new log entries and the
  sign-in path after a lockout) and `next build`.
- **End to end** on a fresh stack: smoke 326 checks (316 before), AML 142 (139
  before).
  - The smoke run: the first save of the beneficiaries asks, naming both and
    their shares, and the next save in the window does not; another device
    cannot save without its own check (403), then confirms and saves; before the
    withdrawal the check opens above the drawer, focused, square under a gold
    rule; Cancel leaves it unsent and says so; a wrong password shows 4 tries
    left; the right one resumes the same withdrawal; with two-step on, the code is
    required and works once; the Security page lists "Identity confirmed". 13
    deliberate API failures, each announced; no other console error.
  - The AML run: without a check the frozen client's transfer answers 403
    `STEP_UP_REQUERIDO` with nothing to tip it off, the client confirms, and each
    operation is then refused with the identical constant answer; client B
    confirms before its refused SPEI; after the release the client confirms
    again and transfers. 12 console errors, all deliberate 4xx calls; 0 failed
    requests. One run recorded two requests aborted by the script's own reload
    in phase 3 (the dashboard refresh after the last deposit was still loading);
    the script now waits for in-flight requests before reloading, and the rerun
    had none.
  - On a phone (390 px): the check is a bottom sheet across the width, focused,
    without horizontal scroll; Cancel leaves the withdrawal unsent; with two-step
    on it takes the code; a wrong code shows 4 tries left; the fifth ends the
    session and the sign-in page says why.

**Savings plans** (migration `0023`, `order_type: "savings_plan"` on
`/api/v1/market/order`, `/api/v1/market/savings-plans`, the scheduler in the
trigger engine's pass, the checkout and the Vault's Savings plans):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (18 suites), the new `tests/db/0023_planes_ahorro.sql` (62 checks) included. It
  covers:
  - the calendar: 9:00 a.m. Mexico City (15:00 UTC) every 7 or 14 days or on the
    anchor's day of each month, the 31st on the last day of February (the 29th in
    a leap year) and back on the 31st in March, and the next purchase always the
    first date still to come;
  - creation: born active, anchored on the Mexico City day, its first purchase due
    at once, its `CREADO` event and the vault's version raised; refused when
    `sc_mercado` sets the anchor or the state, born paused (even by the owner),
    without verified KYC (RLS), from another client's vault, with another
    frequency, fractions of a cent or an amount that buys no increment, on a
    suspended asset, on a vault frozen by an operator or by AML (the constant
    error), and past 20 open plans (a cancelled one frees a place);
  - purchases: made with the order of its period (its key, the plan's terms, the
    position and the chained ledger), then the next date; refused before the date,
    with the order of another period or other terms, an order with a plan key and
    no record (at COMMIT), a skip without a code or with free text, a made one with
    a code; a skip keeps the plan active on its next date; a plan behind several
    dates records one purchase and moves to the first date still to come;
  - pause (no date), recording while paused refused, resume (its next date), dates
    written by the owner ignored, terms immutable (for the owner too), cancel
    (final: no resume, no purchase), the full event log in order, the vault's
    version raised by every event;
  - events never updated or deleted, plans never deleted or truncated;
    `sc_mercado` inserts only the terms and updates only the state and the
    purchase record, never the events; the client only reads; no other
    application role touches either table; RLS shows each client only their own.
- **Backend:** rustfmt and clippy `-D warnings` clean. 456 tests passed, 0 failed
  (446 before):
  - `tests/planes.rs`: a weekly 500 MXN gold plan answers 201 with its first
    purchase (0.31 AUG1 for 499.84, the key `plan:<id>:0`, its IFPE movement and
    its AML evaluation) and its next three dates a week apart at 15:00 UTC; the
    list returns it as created; the same key answers 200 and buys nothing more;
    the key reused for other terms or for an order (and an order's key for a plan)
    is 409; a reserve cut and the market chain still verify. The rules: 400 for a
    missing or unknown frequency, a sell, prices, cents or out of range; 422 for
    an amount below one increment, a suspended asset and no KYC; 404 for an
    unknown ticker; 503 without demo mode; 403 for staff; at most 20 plans. The
    scheduler: nothing before its date; a due purchase without cash is skipped
    (`SALDO_INSUFICIENTE`, no order, no AML) and the plan keeps its next date;
    with cash and another price the next one buys (0.3125 AUG1 for 500.00); a
    suspended asset skips (`MERCADO_CERRADO`). Pause, resume and cancel, each
    repeated, 409 on a cancelled plan, 404 for another client's, a long pause
    resuming at the first date still to come. A PLD freeze: a new plan answers
    the constant error identical to any blocked operation, the due purchase is
    skipped with it without counting an attempt, nothing in the plans' JSON tips
    the client off, and pausing and cancelling still work. Concurrent creations
    with one key make one plan; two concurrent passes buy once; a pause racing a
    purchase leaves the plan coherent;
  - `tests/aml.rs`: the plans' list passes the tipping-off guard for a frozen
    client whose purchase was skipped, and the source scan lists the plan's one
    AML call; `tests/ordenes_avanzadas.rs`: the plan's validation errors;
  - unit tests for the purchase key, what skips a purchase, the frequency's
    contract and the error mapping (`PLAN_CANCELADO` 409, `SC_PLAN_*` invariants
    500).
- **Frontend:** typecheck, lint, 341 unit tests (323 before: plans validated whole
  and rejected when incoherent, dates in Mexico City built from parts, the
  cadence, the monthly total, the skip reasons, which never use the words of an
  AML hold, and the store's optimistic pause, resume and cancel with their
  rollbacks, a plan cancelled elsewhere and a stale load) and `next build`.
- **End to end** on a fresh stack: smoke 343 checks (326 before), AML 148 (142
  before).
  - The smoke run: the checkout offers Savings plan as a live type; a plan larger
    than the cash warns that its first purchase would be skipped; a weekly 500.00
    gold plan shows its first purchase now, then every week at 9:00 AM and about
    $2,166.67 a month; Create Savings Plan answers the receipt with 0.31 AUG1 at
    $1,612.40 ($499.84 charged) and the next date the API reports; the position
    arrives over the WebSocket; the Vault lists the plan before the assets; a
    monthly CETES plan made on another device appears live, newest first, and the
    month's total becomes $2,266.67; Pause and Resume are instant and say so;
    Cancel asks once more with Keep focused, then removes the plan for good (a
    resume from the other device answers 409); with no plans the section leaves
    the Vault; the two first purchases are all the plans charged, and selling
    them returns the cash to the cent. 13 deliberate API failures, each
    announced; no other console error.
  - The AML run: a plan created before any deposit skips its first purchase and
    stays active; once the client is frozen, the plans' JSON and the Vault (its
    skipped purchase in neutral words) carry no tipping-off word; a new plan is
    refused with the identical constant answer of every other operation; pausing
    still works. 13 console errors, all deliberate 4xx calls; 0 failed requests.
    One run recorded two loads aborted by the app itself: creating a plan commits
    twice (the plan, then its first purchase or skip), so two vault pushes arrived
    milliseconds apart and each list's reload aborted the one before; both Vault
    lists (Open orders and Savings plans) now reload once per burst of pushes, and
    the reruns had none.
  - On a phone (390 px): the plan form, the receipt (the plan's id included) and
    the Vault's panel fit the width without horizontal scroll; Pause and Cancel
    stack under each other at one width, and so do Keep and Yes, cancel; no
    console error.

**Watchlist, price alerts and order history** (migration `0024`,
`/api/v1/market/watchlist`, `/api/v1/market/alerts`,
`/api/v1/market/orders/history`, the alerts' check in the trigger engine's
pass, the stars, the Price alerts card, the reached-target notice, the
Vault's Watchlist and the Orders page):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (19 suites), the new `tests/db/0024_seguimiento_alertas.sql` (48 checks) included. It
  covers:
  - the watchlist: a follow dated by the database, once per asset, only for
    catalog assets, without KYC, never edited (the schema owner included),
    deleted to unfollow, at most 50 (one removed frees a place), and every
    change raising the vault's version;
  - creation: born active with the catalog price as its reference and the
    database's time, one per idempotency key, without KYC; refused for a
    target the price has already reached on either side, another direction,
    and past 50 active (a cancelled one frees a place);
  - triggering: refused before the price meets the target (the backend then
    retries at the new price); `sc_mercado` cannot write the price, the
    database records the catalog price and the time, and the vault's version
    rises; a triggered alert cannot be cancelled, and an active one changes
    only by triggering or cancelling (the schema owner included);
  - cancelling: final, with its time and no price (what a caller writes is
    ignored); the terms and the reference never change, for the owner too;
  - alerts never deleted or truncated; `sc_mercado` inserts the terms and
    changes only the state, follows and unfollows; the client only reads; no
    other application role touches either table; RLS (RESTRICTIVE for the
    client) on both.
- **Backend:** rustfmt and clippy `-D warnings` clean. 465 tests passed, 0 failed
  (456 before):
  - `tests/seguimiento.rs`: the watchlist (no body flips it, `{"watched"}`
    sets it and a repeat changes nothing, newest first with the catalog's
    listing, each change raising the vault's version once; unknown tickers
    and malformed bodies refused; staff 403; each client sees only its own;
    without demo mode a simulated asset is neither listed nor followed, but
    can be unfollowed; at most 50). Alerts: 201 with the reference price, the
    same key 200, other terms 409; the side and range rules (422
    `AVISO_YA_ALCANZADO` either way, 400 for the shape), 503 without demo
    mode, staff 403; cancel 404 for another client's or an unknown one, 400
    for a malformed id, idempotent, cancelled ones not listed; at most 50
    active. The engine: nothing before the price moves; gold at 1,701.20
    triggers both clients' targets above (each vault notified), at that
    price; a triggered one is 409 to cancel and never triggers again; at
    1,490 the target below; without demo mode a simulated price triggers
    nothing; two passes at once trigger once. A PLD freeze: following,
    setting and the engine work as for anyone, and no route's answer
    carries a compliance word. The history: every kind (market, a limit's
    fill with its source order, a savings plan purchase, cancelled and
    rejected orders with their codes), newest first, cursor pages, limits.
  - `tests/aml.rs` adds the three routes to the tipping-off scan.
- **Frontend:** lint and typecheck clean; 366 unit tests passed (25
  new: validation of the three payloads, the words with no tipping off, the
  stores' optimistic changes, rollbacks, stale loads and pages); `next build`
  succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 377 checks passed (343 before), with only its 13
    deliberate refusals in the console. New: a star on a Discover row turns
    solid gold without opening the asset and the server follows it; the
    asset's header says Watching; a target at the current price
    cannot be set and the card says why; two targets either side of
    silver's 548.20 (560.00 above, 540.00 below), listed nearest first; the
    test moves silver to 560.35 in the database and within seconds the
    Vault shows "Price target reached: AGT1 rose to $560.35, past your
    $560.00 target." (the price restored after); View AGT1 shows it reached
    with nothing to cancel; dismissed, it stays gone after a reload, and a
    new browser in the second pass announces it once; the Vault's Watchlist
    after the assets (AGT1, $548.20, Falls to $540.00), on a phone too;
    Cancel and unfollowing from the header leave no Watchlist; Order history
    opens the Orders page on History, with the Vault still the current tab:
    every order, pages of 3 with Load more, exactly as the API lists them,
    the newest a CETES28 market sale, savings plan purchases and cancelled
    orders labelled, the phone layout without horizontal scroll; Open with
    no orders, kept by a reload. The first full run stopped at the second
    pass's phone check of AUG1's page: the Price alerts card's target field
    kept a text input's intrinsic width and pushed the card past a 390 px
    screen. The field now shrinks (`w-0` in a `minmax(0, 1fr)` column), and
    the rerun passed.
  - A separate phone pass (390 px, a new device) found the reached-target
    notice, the Price alerts card (Notify me across the card, Cancel on its
    row) and the history within the width, with no console error.
  - `aml.mjs`: 156 of 156 checks passed, with only the deliberate 4xx calls in the console. New: a client who follows AUG1 and set a
    target before the review sees, while frozen, the Watchlist with its
    target, the Orders page and AUG1's Price alerts card with no
    tipping-off words, and the three reads carry no AML wording; under
    review the client still unfollows, sets and cancels targets, and
    nothing says why.

**Passkeys and recovery codes** (migration `0027`, `/api/v1/auth/passkeys/*`,
`/api/v1/auth/recovery-codes*`, the step-up's new methods, the sign-in page and the
Security page):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (22 suites), the new `tests/db/0027_llaves_acceso_recuperacion.sql` (107
  checks) included. It covers:
  - structure, privileges and RLS: RLS on the five tables, RESTRICTIVE for the
    client on the three it reads; the client and the auditor read names, dates
    and uses, never public keys, credential ids, hashes or challenges; `sc_auth`
    changes only a use and the revocation, never the time of a use; no other
    application role writes;
  - the log: `sc_auth` cannot write `PASSKEY_REGISTRADA`, `PASSKEY_REVOCADA`,
    `INICIO_SESION_PASSKEY`, `CODIGOS_RECUPERACION_GENERADOS` or
    `CODIGO_RECUPERACION_USADO` without the change in the same transaction; the
    rejections it may write; an event outside the catalog is refused;
  - the user handle: 32 bytes, one per client, never for staff, never changed or
    deleted;
  - registering: from the client's own live session with an open window only (not
    without a window, from another client's session, from an expired one, or for
    staff), born unused and unrevoked with the database's time, a credential id
    unique across the platform, ES256, EdDSA and RS256 only, a name of 1 to 60
    characters without control characters, coherent backup flags, known
    transports, at most 10 active (a revocation frees a place);
  - using: the counter must advance (the same value twice, a lower one or a return
    to zero refused as a clone, within one transaction too), an authenticator that
    never counts used again and again, uses counted one at a time, the time set by
    the database; nothing else changes, for the schema owner too;
  - revoking: from a session with a window, not a use, final; without a session
    only the schema owner (support), logged without a session; never deleted or
    truncated;
  - challenges: 5 minutes from the database's clock, bound to a client's live
    session for a registration or a step-up and to no one for a sign-in, 32
    bytes, unique, used once, not after expiry, deleted only a day after expiry;
  - recovery codes: exactly 8 per set (7 and 9 refused at commit), from a session
    with a window, clients only; a new set replaces the last, whose codes stop
    working; a code used once, in a session of its client; sets and codes never
    deleted; the events carry the session, IP, device and what is left.
- **Backend:** rustfmt and clippy `-D warnings` clean. 510 tests passed, 0 failed
  (478 before):
  - unit: the CBOR reader (RFC 8949 examples, tags, floats, indefinite lengths,
    duplicate keys, invalid UTF-8, lengths the input does not carry, depth and
    value caps); the WebAuthn verifier with a software authenticator (ES256 and
    Ed25519 registration and use, a replayed response, a cloned key's counter,
    another key's signature, another origin, challenge or ceremony type,
    cross-origin, missing user presence or verification, a backup-eligibility
    change, our RP ID, `none` attestation with a statement, a credential id that
    does not match, COSE keys refused) and an RS256 assertion signed offline;
    recovery codes (alphabet, grouping, typing tolerance, hashing); the step-up
    method order; the WebAuthn configuration (defaults from `FRONTEND_ORIGIN`,
    origins outside the RP ID refused);
  - `tests/llaves.rs`, against the API with a software authenticator: register
    behind the step-up window, the options (random user handle, resident key,
    user verification, no attestation, exclusions), a replayed ceremony refused,
    the same authenticator twice refused (409), names and an EdDSA key, a
    phishing origin refused, the log with the session, IP and device; revoke
    (window, not someone else's, once); staff refused everywhere; sign-in with
    the passkey alone (a normal session verified as two-step,
    `INICIO_SESION_PASSKEY`, the counter stored), a clone refused and logged
    without counting toward the lockout, an impostor key, another origin and an
    unknown passkey refused, the lockout and the blocked list respected, a
    revoked passkey refused; a TOTP client signs in with a passkey too; the
    step-up prefers the passkey (the password refused, uncounted), a forged
    signature refused uncounted, the window opened by the passkey; recovery
    codes shown once (`no-store`, only hashes stored), replaced by a new set,
    used at sign-in (typed in lower case with spaces) and as the step-up
    fallback, once, counted when wrong; without a strong factor the codes do not
    replace the password;
  - `tests/aml.rs` adds the two new reads to the tipping-off scan; `tests/step_up.rs`
    reads the accepted methods.
  - Found on the way: the first full run failed one test, `tests/entrada.rs`, which
    requires `#[serde(deny_unknown_fields)]` on every request type. The WebAuthn
    responses accepted fields they do not read (the registration response escaped
    the scan behind an import alias). They now take exactly the fields of the WebAuthn
    Level 3 JSON forms and, of the extension outputs, only `credProps`; a unit test
    pins it, and the run above is the one after the fix.
- **Frontend:** lint and typecheck clean; 412 unit tests passed (396 before: the
  WebAuthn bridge's base64url, the strict validation of the options, ceremonies and
  passkey list, the JSON forms of what the authenticator returns, the browser's
  errors in words; recovery codes' formatting, validation and saved file; the
  step-up's methods and bodies; the new log entries, with no tipping-off words);
  `next build` succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 415 checks passed (401 before), with only its deliberate refusals
    in the console. New, in the first pass, on Chromium's virtual authenticator: the
    sign-in page offers "Sign in with a passkey"; Security starts at 0 of 10 and
    sees the device's authenticator; adding a passkey asks for the password first
    (no passkey or two-step yet), then the device keeps a discoverable passkey,
    listed by its name, not used yet, with a suggestion to save codes; eight
    distinct codes are shown once and saved to a text file, then leave the page;
    the passkey alone signs in (a session verified as two-step), after which the
    check offers the passkey with a recovery code as the other way and never the
    password; a new set replaces the last (an old code refused, a current one
    confirming once, typed any way); the passkey shows its two uses; removing it
    brings the password back, and the log tells the passkey's story.
  - `aml.mjs`: 162 of 162 checks passed (the same 162: its Security check now also
    reads the passkeys, the recovery codes and the step-up methods), with only the
    deliberate 4xx calls in the console. A frozen client's new reads carry no AML
    wording, and its Security page, with the new panels, shows no tipping-off words.
  - A phone probe at 390 px: the sign-in page, the Security page with a passkey and
    with the codes shown (each code on one line), and the check as a sheet along the
    bottom (the passkey first, a recovery code a tap away) fit the width.

**The Notification Center** (migration `0028`, `/api/v1/wealth/notifications`,
the header's bell with its drawer and `/dashboard/notifications`):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (23 suites), the new `tests/db/0028_centro_notificaciones.sql` (83
  checks) included. It covers:
  - the view: it reads only the ten tables that already hold the facts and
    none of `aml`, and not the cause or motive of a returned SPEI, a
    clarification's note or description, the account's state or who wrote a
    log entry; it runs with the privileges of whoever reads it
    (`security_invoker`), and only the client's role may;
  - what shows up: a price target with the price that reached it, its target
    and its direction; a scheduled purchase with what it bought, at what
    price and for how much, and a skipped one with the amount and a
    client-facing reason, any other rule as `NO_DISPONIBLE`; a settled,
    returned or rejected send and a received or returned deposit, each with
    the counterparty's name, bank and last four digits and never a cause;
    every step of a clarification with its case number and the SPEI it is
    about; each account change in its client-facing kind with the device, the
    IP and its detail;
  - what does not: a target still active, a plan created or paused, an order
    pending or sent, a failed sign-in, a step-up, a two-step code, a sign-out,
    and the sessions an operator closed (no session of the client's own);
  - a sign-in from a device the account had not used in 180 days, never the
    first sign-in of all, and not a device used again within the window;
  - the window: 90 days (91 days old is out, 89 in), and everything before the
    migration counts as read;
  - the marks: only `sc_kyc` writes them and only for the client of the
    transaction (without the variable, nothing; another client's, refused by
    RLS), the database sets the time (the schema owner's too), the same mark
    twice is refused, an id outside the view's shape is refused, something
    that has not happened yet is refused; the client writes nothing, no other
    application role writes, nobody updates (the schema owner included), and
    a mark is deleted only once what it marked leaves the 90 days (each
    client only their own);
  - the announcements: the log's notifiable events (a row trigger listing them,
    without the failed sign-ins, the step-ups or the rejected codes) and the
    marks (one per client and statement) call `sc_boveda`, neither function
    `SECURITY DEFINER` and neither executable by `PUBLIC`;
  - a client whose funds are on hold: their skipped purchase says only
    `NO_DISPONIBLE`, their returned deposit carries no cause, and no
    notification of theirs names AML, the UIF, a freeze, an alert, a
    suspicion, a risk or a hold.
- **Backend:** rustfmt and clippy `-D warnings` clean. 530 tests passed, 0 failed
  (510 before):
  - unit: the opaque cursor (it round-trips an id that holds a UUID, and
    refuses what is not one); the categories and their names in the contract;
    an unknown kind or detail is never invented; an internal rule never
    leaves the API as itself; the detail in the same words the rest of the API
    uses (`above`, `weekly`, `withdrawal`...); and no kind, detail or reason
    carries a word a client may not read;
  - `tests/notificaciones.rs`, against the API: a new account has none, and
    its first sign-in is not a new device; a deposit, a price target reached,
    a plan's purchase and its skip, a settled send and its return, every step
    of a clarification, the security changes and a new device, each with its
    own fields and its deep link; the filters (each one its own category, the
    counts unchanged by the filter) and the pages (one by one with the cursor:
    the same list, nothing repeated or missed), the limits and the refusals
    (`limit` outside 1..100, a cursor that is not one, an unknown category, an
    unknown query field); marking one (the badge drops, it stays read, marking
    it again marks nothing), marking all (what arrives later stays unread),
    and `{}`, `{"id": null}` and an empty body all meaning every one; another
    client's notification is a 404 and marking does not reach it; unknown ids
    refused; the staff have no notification center and an unverified client
    does; a client with funds on hold reads theirs like anyone else and
    nothing says why a purchase was skipped;
  - the WebSocket: a sign-in from a new device pushes `notifications.changed`
    with the counts and no `seq`, and marking read in another session pushes
    the cleared counts to the open socket;
  - `tests/aml.rs` adds the four notification reads (all and each category) to
    the tipping-off scan.
- **Frontend:** lint and typecheck clean; 440 unit tests passed (412 before: the
  strict validation of a page, its counts and each notification, including the
  coherence between kind and category and what each kind must carry; the badge
  (9+), the bell's label, the filters' counts, the day grouping, the words of
  every kind with no tipping-off term, the deep links, and the counts frame of
  the WebSocket; the store's loading, paging, optimistic marking and its
  rollback, the counts the socket pushes and the reset on sign-out);
  `next build` succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 428 checks passed (415 before), with only its deliberate refusals
    in the console. New: dismissing the "Price target reached" notice marks that
    target read in the center, and the bell counts exactly what the API says is
    unread; the drawer lists what happened with its filters, one row marked read
    drops the badge (and marking it again marks nothing), "Mark all as read"
    empties it; "See all" opens the page, which groups by day, and a transfer
    notification opens its transfer; a sign-in from another browser makes the
    badge appear by itself, naming the device, with no reload.
  - `aml.mjs`: 165 checks passed, with only the deliberate 4xx calls in the console.
    The frozen client's notifications, in every category, carry no AML wording, their
    Notification Center shows no tipping-off words, and their bell is where it always is.
  - A phone probe at 390 px (11 checks): the header's bell with its badge inside the
    screen, the drawer as a sheet along the bottom with its four filters, the
    notifications page with each row's title whole, and "Mark all as read" emptying
    the badge there too; no page errors.

**The investor profile and the activity feed** (migration `0029`,
`/api/v1/kyc/investor-profile`, `/api/v1/wealth/activity`,
`/dashboard/investor-profile` and `/dashboard/activity`):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (24 suites), the new `tests/db/0029_perfil_inversionista_actividad.sql`
  (94 checks) included, and the suites of the objects `0029` replaces (`0019`,
  `0020`, `0021`, `0028`) unchanged. It covers:
  - the methodology over all 1,024 answer sets: every one valid, its score the sum
    of its positions (0 to 15), the cut-offs, the four caps, a more willing answer
    never lowering the tier, and the distribution (502 Conservative, 421
    Moderate, 101 Growth); answers that are incomplete, extra, unknown, of another
    question, in lower case, a number, a null or not an object are refused;
  - the versions: only a verified client, with their own session; the database
    sets the version, the date, the score, the tier and the chain whatever the
    writer sends (the schema owner included), and with the trigger switched off
    the `CHECK` still ties score and tier to the answers; the same answers again
    (in any key order) save nothing; the canonical payload field by field and its
    SHA-256; nothing is corrected, deleted or truncated, and a change made around
    the trigger (a device, or other answers with the same score) breaks the chain
    at that version;
  - the security log: one `PERFIL_INVERSIONISTA_ACTUALIZADO` per version with its
    session, IP and device, written by `sc_kyc`, which can write it only for a
    version that exists, with that version's own device, once; the 31 earlier
    events still allowed; the client reads their versions and events and writes
    nothing; the Notification Center lists each version and its trigger announces
    it;
  - the activity view: `security_invoker`, read only by `sc_cliente`, reading ten
    tables and none of `aml`, and no concept, cause, motive, key, external
    reference or account state; a deposit with its sender, bank and last four
    digits; market, limit and savings-plan buys and a sale with their asset,
    quantity, price, order type and order; a withdrawal, a payment and its refund
    with the same transfer; a transfer between clients naming no one; a
    fixed-term investment and its maturity with the interest paid; no order
    commitment, no release and no hold; it adds up to the vault's total balance
    (held funds included) for a client and for a frozen one; each client sees only
    their own.
- **Backend:** rustfmt and clippy `-D warnings` clean. 559 tests passed, 0 failed
  (530 before):
  - unit: the English contract and the Spanish database codes both ways, refused
    fields and options, the cut-offs and the caps, the 1,024 combinations and
    their distribution, monotonicity, the guidance table, the payload and a chain
    broken by any change; the activity's cursor, filters, kinds (none invented),
    totals and a scan for words that could tip anyone off;
  - `tests/perfil_inversionista.rs`, against the API: a first version with its
    score, tier, session, device, IP, genesis link and the payload of the
    database; the guidance by asset class; the security log and the Notification
    Center; the same answers (200, no event) and new ones (201, chained); the caps;
    the backend and the database scoring the 1,024 combinations alike; refusals
    (missing, extra, internal or unknown codes; an unverified client; staff; no
    session); isolation; a chain altered by the schema owner (`chain_verified`
    false); a frozen client answering like anyone else;
  - `tests/actividad.rs`, against the API: every kind of movement with its exact
    amount and its SPEI, order or contract (and the bank's name); the totals by
    category adding up to the vault; each client's own; the filters and the pages
    (the same list, nothing repeated or missed); refusals; staff; a frozen client
    whose held deposits show as deposits and whose activity still adds up;
  - `tests/aml.rs` adds the investor profile and the activity, in every category,
    to the tipping-off scan of a frozen client.
- **Frontend:** lint and typecheck clean; 465 unit tests passed (440 before: the
  methodology, the strict validation of a profile and its coherence, the payload
  in bytes, the seal with WebCrypto and with the fallback, a seal broken by a field
  or a link; the activity's validation, words, signed amounts, links, totals and
  day groups in every time zone; the activity store's pages, filters, refresh on a
  vault move and reset); `next build` succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 451 checks passed (428 before), with only its deliberate refusals
    in the console. New: the Vault's "All activity" opens the ledger, which lists
    the API's movements in the ledger's order with the API's amounts to the cent,
    adds up to the vault's cash as its Net figure says, filters by category (the
    pills' counts), opens a trade's confirmation and a deposit's transfer, fits a
    phone, and opened from the Account page says "Back to account"; the investor
    profile counts the answers, previews Growth (15) and then Conservative (12, the
    horizon cap, explained), saves version 1 (computed by the database, verified by
    the browser, in the security log and the Notification Center), shows the
    guidance, saves version 2 chained to it, refuses the same answers again, fails
    the seal when a field is altered in transit, and fits a phone with one account
    strip; the strip and the sidebar list seven account pages.
  - `aml.mjs`: 171 checks passed, with only the deliberate 4xx calls in the console and
    no failed request. The frozen client saves an investor profile (201), and neither
    it nor their activity, in any category, carries AML wording or a hold; the
    activity adds up to the vault, held funds included; neither page shows a
    tipping-off word, not even "risk". Its first run caught one aborted request on
    opening the activity page: the vault store's timestamp changed after the page
    mounted (the first snapshot, then the socket's) and each change restarted the
    first page in flight. Fixed before this record: the page reacts only to a rise of
    the vault's version (`seq`), and the store never aborts a page on its way for a
    move, it reads it again once it lands (a unit test covers it).
  - A phone and desktop probe (20 checks): both pages at 390 px, the profile's
    preview, save and seal, the activity's filters, one account strip on the
    profile and on the notifications page; no page errors. Its screenshots showed
    the strip twice on the notifications page at phone width: the page rendered
    its own copy on top of the dashboard shell's since the Notification Center
    (`0028`). Removed; the smoke test now checks for exactly one.

**Pesos and dollars, and the corporate calendar** (migrations `0030` and `0031`,
`/api/v1/wealth/fx/quote`, `/api/v1/wealth/fx/convert`,
`/api/v1/market/corporate-events`, the converter on the Vault and the Account
page, `/dashboard/calendar`):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (26 suites), the new `tests/db/0030_divisas_usd.sql` (91 checks) and
  `tests/db/0031_eventos_corporativos.sql` (21 checks) included, and the suites of
  the functions `0030` replaces (`0009`, `0013`, `0015`) unchanged; the `0029`
  suite now counts eleven tables behind the activity view (the conversions). They
  cover:
  - the rate: four decimals, a bounded spread, written only by the schema owner;
    an oracle rate past its maximum age, or one not operable, does not quote;
  - quotes: the database sets the mid, bid, ask, spread, source and expiry
    whoever writes them; never corrected or deleted; each client reads only their
    own;
  - the dollar account: tied to its client's MXN vault, born at zero, never
    changing hands, its balance always what its ledger justifies;
  - conversions: one movement on each side in the same transaction, at the rates
    of an unexpired quote of the client's own, used once; 1,000.00 MXN buy 54.03
    USD at 18.5054 (the spread costs 3.1465 MXN) and 20.00 USD bring 367.89 MXN at
    18.3946 (1.1100 MXN); an unverified or frozen client converts nothing; only
    `sc_divisas` writes these movements, and only these; buying passes through AML
    (`COMPRA_DIVISAS`); the vault's version rises once;
  - the dollar ledger chained (`SC-FX-v1`) and immutable, and Σ client dollars =
    dollar custody at COMMIT;
  - the cut: once a dollar has moved, every cut commits the dollar tree exactly as
    the accounts stand, with the custody and the ledger's anchor;
  - the activity shows each conversion and still adds up to the client's pesos;
  - the calendar: each event of a market asset, of one of the four types, once per
    asset, type and date, with at most the one estimate its type allows; the
    sample events of the five assets on dates to come and on their calendar's
    weekday, with no invented dividend or coupon; only the owner writes, the
    client and the market read.
- **Backend:** rustfmt and clippy `-D warnings` clean. 581 tests passed, 0 failed
  (559 before):
  - unit: the conversion arithmetic in integers against the golden figures above,
    rounding down to the cent, the spread's exact cost, amounts that buy not a cent;
  - `tests/divisas.rs`, against the API: the quote with its spread, reused while
    it holds; without `MODO_DEMO` only a fresh oracle rate quotes; both directions
    exact with the receipt, the vault and both ledgers; a repeated key returns its
    conversion and a quote serves once; what does not convert (expired,
    another client's, a different credit, too many decimals, not enough balance);
    a frozen client quotes but converts in neither direction; the cut commits the
    dollars and the client's proof includes them; each client's dollars are their
    own;
  - `tests/eventos_corporativos.rs`: the catalog in date order with its types and
    estimates; My portfolio with what the client holds, follows and has at a
    fixed term; without `MODO_DEMO`, only assets with a real price; refusals;
  - `tests/aml.rs` adds the quote to the frozen client's allowed reads and the
    conversion to their refused operations, without a word about why; the vault's
    exact JSON in the market tests now carries the dollar fields.
  - The service's startup check of its database login now reads the role list
    from the same constant `migrar` grants from, so a login missing `sc_divisas`
    is reported.
- **Frontend:** lint and typecheck clean; 479 unit tests passed (465 before: the
  conversion arithmetic in BigInt against the backend's golden figures, the quote
  and receipt validation, the countdown, the dollar Merkle leaf, the calendar's
  validation, scopes, day labels and an asset's next dates); `next build`
  succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 482 checks passed (451 before), with only its deliberate refusals
    in the console. New: the Account page shows no dollars yet; the live quote
    (mid 18.4500, ask 18.5054, bid 18.3946, 30 bps a side, the countdown) checked
    against the test's own arithmetic; 1,000 MXN to 54.03 USD from the Account page
    and 20 USD back to 367.89 MXN from the Vault, each exact to the cent with its
    spread cost, receipt and live balances; Max; the bottom sheet on a phone; both
    conversions in the activity; a new reserve cut with a dollar tree whose leaf the
    browser hashes up to the published root. The calendar lists the API's 18
    events in date order with their legend, the client's fixed term against its
    contract in the database, keeps My portfolio & watchlist across a reload,
    opens a ticker's asset, which lists its next three dates, and fits a phone.
  - `aml.mjs`: 176 checks passed, with only the deliberate 4xx calls in the console
    and no failed request. The frozen client reads the calendar (17 and 2 events)
    and a quote like anyone; converting gets the constant `OPERACION_NO_DISPONIBLE`
    in the drawer; neither screen shows a tipping-off word.
  - Two earlier smoke runs stopped at a navigation that never happened (a link
    clicked, the address unchanged after 30 s): once after the 503 notice of an
    asset's page, once on the Vault's Account tab. Both steps precede the new
    sections and passed on the rerun; the first had failed the same way twice
    before this work (November). Not explained yet.

**The operations console** (migration `0032`, `GET /api/v1/operaciones/kyc/{cliente_id}`,
`GET /api/v1/operaciones/spei/aclaraciones/{id}`, the richer clarification queue,
`/admin/operaciones`):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (27 suites), the new `tests/db/0032_consola_operaciones.sql` (34 checks) included.
  The `0025` and `0028` suites now name the operator when they move a clarification
  as `sc_spei`, as the backend does, with their checks unchanged. The new suite
  covers:
  - the staff trail: opening a clarification records a step without an operator;
    `sc_spei` cannot move one without naming an operator, nor by naming a text that
    is not an id, the client, a compliance officer or an id that does not exist,
    and a refused attempt leaves no step; each accepted step keeps its operator, the
    role and the note in force; a note refused by `0025` leaves no step; the schema
    owner closes one without an operator and the step keeps its database user;
  - the trail is immutable (no update, delete or truncate), no application role
    writes it or runs its functions, only the SPEI operator and the auditor read
    it, and the client's own security log still names no staff;
  - the KYC reason: an operator cannot reject with a reason that names AML (in
    Spanish or English) or calls the client a PEP, and a refused attempt leaves the
    file as it was; a neutral reason is kept with its operator; rejections without
    an operator are unchanged.
- **Backend:** rustfmt and clippy `-D warnings` clean. 583 tests passed, 0 failed
  (581 before):
  - `tests/kyc.rs`: the operator reads the file they decide (identity,
    declarations with the PEP answer, the account, thresholds, the provider's
    result for the submission under review, the history oldest first) and never
    the risk level, the compliance PEP flag or an alert; only an operator, 404 for
    an unknown file; a reason naming AML is refused; a PEP approved with Low stays
    `ALTO` without an error that would tell; the history names the operator, and a
    closed file can still be read;
  - `tests/aclaraciones.rs`: the queue carries the amount and direction, the
    client, the reviewer and the 45-day target; the case carries the transfer as
    the client sees it (a returned deposit's cause as a short code, never the
    internal reason that names the blocked persons list) and every step with its
    operator; a closed one leaves the queue but can still be read; only an
    operator; nothing in the queue or the case gives away an AML matter.
- **Frontend:** lint and typecheck clean; 497 unit tests passed (479 before: the
  tiers a file allows, what blocks an approval, the text check with the database's
  words and the console's, lengths as the database counts them, due dates and the
  desk's counts, the operator error messages, the next states of a
  clarification); `next build` succeeded (`/admin/operaciones`).
- **End to end** (`aml-stack.sh`, fresh database, smoke then AML on the same stack
  as in CI):
  - `smoke.mjs`: 482 checks passed, with only its deliberate refusals in the
    console. Its stand-in for the SPEI operator, two SQL statements that move the
    client's clarification to review and to resolved, now names the seeded
    operator as the backend does; without that, migration `0032` refused it
    (`SC_ACLARACION_SIN_OPERADOR`), as it should.
  - `aml.mjs`: 206 checks passed (176 before), with only the deliberate 4xx calls
    in the console and no failed request. New:
    - routing: a client opening `/admin/operaciones` lands on the dashboard and an
      officer on `/admin/aml`, neither page calls an operator route, and both get
      403 from it directly; an operator signing in lands on the console, and
      `/admin/aml` sends them back to it;
    - two clients declare being PEPs and wait in the queue (the PEP tile counts
      them); the first file opens from its link with the declaration on top, High
      is the only tier, and the approval sends High with the submission reviewed;
      the file leaves the queue and the client is verified; the operator's file
      carries no risk level, PEP flag, alert or freeze;
    - the second: the database refuses a reason naming compliance (422
      `KYC_MOTIVO`); the console flags "AML" and "compliance" as they are typed
      and sends nothing; the "Unreadable INE" template rejects it, and the client
      reads that reason, with no tipping-off word;
    - the frozen client's clarification from phase 3 is on the desk, and neither
      the drawer nor the API's case says anything of the freeze; starting the
      review puts the operator's email on the staff trail; a note naming the
      freeze is flagged and not sent, the database refuses one naming compliance
      (422 `ACLARACION_NOTA`), and a neutral note resolves it; the client reads it
      resolved with that note; the closed case opens read-only from its link; the
      console made no `/api/v1/aml` request.

**ISR withholding and the server's PDFs** (migration `0033`,
`GET /api/v1/wealth/documentos/{id}/pdf`, `GET /api/v1/wealth/impuestos/constancia[.pdf]`,
`GET /api/v1/operaciones/isr`, `POST /api/v1/operaciones/isr/enteros`, Download PDF in the
Document Inbox and the Tax Center):

- **Risk 56 audit:** the migration's own audit ran on every database it migrated here,
  the end-to-end stack's included: 0 clarification notes, 0 operators' rejection
  reasons and 0 staff-trail notes failed the new rule (the `NOTICE` in §6.1). The same
  check, run with the new list over every local database that already held
  clarifications, found 3 stored notes, no operator rejection and 2 staff-trail notes,
  none failing.
- **Database:** every SQL suite passes on its own fresh database with all migrations
  (28 suites), the new `tests/db/0033_retencion_isr_nota_neutral.sql` (70 checks)
  included. It covers:
  - the client-text rule: the new words in Spanish and English, with accents and in
    capitals, refused in a clarification's note and in an operator's KYC reason,
    neutral texts accepted, and the constraint validated again on the stored notes;
  - the withholding: the term split by calendar year with each year's rate; a year
    without its rate refused for a settlement and projected (marked) otherwise;
    integer arithmetic to 10⁻⁸, never above the interest;
  - the settlement: with its exact withholding only (not with another amount, before
    maturity, twice, without it or with the gross return); the vault credited
    principal + interest − ISR, the reserve 1:1 and the shadows reconciled; no
    withholding without interest; the liquidity requirement covering the ISR owed;
  - the payments to the SAT: only with their `ENTERO_ISR`, a declared operator, a valid
    reference and within what their month withheld; the movement alone refused;
  - the payable: immutable (no update, delete or truncate), never written directly; a
    client reads only its own rows, and its activity carries each maturity's ISR; no
    application role runs the triggers' functions.
- **Backend:** rustfmt and clippy `-D warnings` clean. 599 tests passed, 0 failed
  (583 before). New:
  - `tests/isr.rs`: Rust's withholding equals the database's for terms starting
    across 2025 and 2026 (projected years included), and a term crossing the year is
    split (100,000 × (0.50 % × 12 + 0.90 % × 16) / 365 = 55.89041096); a term in a
    year without a rate is not settled until a migration loads it; an operator's
    payment to the SAT, its cap and its operator;
  - `tests/documentos.rs`: the PDFs carry the document's figures, the SHA-256 of its
    JSON (equal to `X-Document-Digest`) and the seal's Merkle root, the same bytes
    on every request; another client's document or PDF is 404;
  - `tests/impuestos.rs`: the summary's withheld ISR and net interest, the CSV's
    `isr_withheld`, and the Constancia as JSON and as a PDF;
  - the settlement, position, calendar, activity and ledger-verifier tests with the
    net figures (the verifier replays the new movements and reconciles the payable).
- **Frontend:** lint and typecheck clean; 502 unit tests passed (497 before: the PDF's
  file name, digest header and type checks; the summary's net-interest identity and
  the CSV's withheld ISR in the reconciliation; the activity row's ISR; one word list
  for the console, the database's); `next build` succeeded.
- **End to end** (`aml-stack.sh`, fresh database, smoke then AML on the same stack as
  in CI):
  - `smoke.mjs`: 491 checks passed (482 before), with only its deliberate refusals in
    the console. New:
    - a new contract's receipt shows the gross interest, the ISR at maturity
      (projected) and the net, as the position projects them;
    - the Document Inbox's Download PDF saves `synthetic-capital-CO-00000002.pdf`,
      the server's PDF byte for byte on every request, printed with the SHA-256 of
      the JSON document and the seal's Merkle root;
    - a second contract, $7,300.00 for 28 days, aged in the database past maturity;
      a stand-in for the SOFOM operator contributes capital (the stack starts with
      none, and the SOFOM pays interest from its own); collected from its card, it
      paid $25.55 of interest and the SOFOM withheld $5.04 of ISR (28 days of 2026
      at 0.90 %), booked in `sofom.isr_retenido`, and the vault received
      $7,320.51; the card shows the interest, the ISR and the net, exact;
    - the Tax Center: the summary matches the ledger with the contract paid and its
      ISR withheld (nothing left to estimate on interest), the page shows $5.04
      exact, the CSV's maturity row carries the ISR, and the Constancia preview and
      its PDF (`synthetic-capital-constancia-2026.pdf`: the ISR withheld at payment,
      its contract, the digest and the seal) show it; Activity lists the maturity
      with its ISR;
    - the second pass's vault figures include the 20.51 of net interest the first
      pass collected;
    - made robust: the notification drawer's check waits for the reload the bell
      starts when its badge moved, instead of reading the rows shown a moment before
      (it failed once that way).
  - `aml.mjs`: 210 checks passed (206 before), with only the deliberate 4xx calls in
    the console and no failed request (one earlier run had one: the onboarding page's
    `GET /api/v1/kyc/expediente` aborted by the navigation to the dashboard). New:
    - the frozen client's statement PDF from the server says nothing of the freeze:
      held funds only as "Funds on hold (still fully backed)";
    - the frozen client's Constancia, as JSON, on screen and as the server's PDF,
      carries no AML wording;
    - since `0033` the database refuses a KYC reason naming laundering, monitoring or
      OFAC (422 `KYC_MOTIVO`), and a clarification note with each of the console's
      other terms: lavado, ilícito, terrorismo, sanciones, OFAC, LPB, monitoreo,
      restricciones (422 `ACLARACION_NOTA`).

**Linking a bank account with a 1-cent check** (migration `0034`,
`POST /api/v1/wealth/linked-accounts/link`, `POST /api/v1/wealth/linked-accounts/{id}/retire`,
`POST /api/v1/spei/webhook/cep`, the Linked bank accounts section and the link step in
Withdraw):

- **The migration's audit** passed on every database it migrated here: fresh ones (each
  SQL suite, the end-to-end stack) and the long-lived database of the backend tests. No
  active `VERIFICACION` account lacked a verification (§6.2).
- **Database:** every SQL suite passes on its own fresh database with all migrations
  (29 suites), the new `tests/db/0034_verificacion_clabe.sql` (117 checks) included. It
  covers:
  - asking: only from the client's own live session with its step-up window (not
    another client's, a revoked one or one without the window), with KYC verified, a
    CLABE with its check digit and its bank, external (not a client's, not the
    operating account), the cent leaving an account that is no client's for the client
    by name, and the simulated gateway only with `MODO_DEMO`;
  - the states: no jumps (a cent never sent is never settled); `VERIFICADA` only with
    the bank's name and only when it is the client's (accents, capitals and double
    spaces ignored; SPEI's 40-character cut, never a shorter start, not even padded
    with spaces); `RECHAZADA_TITULAR` only when it is not; `FALLIDA` only with its
    reason. Finished rows, the cent's order and who asked never change; nothing is
    deleted or truncated;
  - the link, in the same transaction as `VERIFICADA`: no `VERIFICACION` account
    without its verification (not even by the schema owner), a verification backs one
    account only, no demo account outside `MODO_DEMO` and no withdrawal to one, while
    a verified account receives withdrawals without `MODO_DEMO`; a namesake cannot
    verify a CLABE linked to another client;
  - the limits: 3 accounts active or in verification, 5 verifications in 24 hours;
  - retirement: only from the client's session with its window, final, with who asked;
    the institution retires as the schema owner, without a session;
  - the security log: each step's event, written only by its role (`sc_ifpe` the
    request and the retirement, `sc_spei` the bank's answers), with the session, IP
    and device where the client acted;
  - what the client reads: its own verifications' status and dates (RLS, failing
    closed without a client), never the holder the bank reported or the internal
    reason; a client role asks for none.
- **Backend:** rustfmt and clippy `-D warnings` clean. 616 tests passed, 0 failed
  (599 before). New:
  - `tests/vinculacion.rs`: linking needs the step-up window and a valid external
    CLABE; the cent and the CEP link the account (the cent leaves the operating
    account, and the client's balance and the reserve stay put); the CEP's holder
    decides (accents, the 40-character cut, another holder); a cent refused or
    returned fails; no CEP within the deadline fails; retries never send a second
    cent; the limits; a CLABE belongs to one client; the provider's signed webhooks
    (the holder on `estado`, the `cep` webhook, an inconsistent CEP refused, a bad
    signature); retiring an account (step-up, final, another client's is 404);
    outside `MODO_DEMO` only with a real gateway (503 with the simulated one, and
    demo accounts neither listed nor paid);
  - `tests/step_up.rs` (linking and unlinking answer 403 without the window),
    `tests/patrimonio.rs` (an account retired by its client receives no withdrawal
    by either route) and `tests/aml.rs` (a frozen client links as anyone does).
- **Frontend:** lint and typecheck clean; 526 unit tests passed (502 before: the
  answers' validation, the bank catalog and CLABE entry, the store's ordering of
  answers, the badges' and messages' wording against the tip-off list, the limits and
  the next attempt, the security log's four events, the step-up wording); `next build`
  succeeded. The CLABE's four groups, measured with the compiled CSS from 256 to 408 px
  wide, keep every label and the account's 11 digits whole.
- **End to end** (`aml-stack.sh`, fresh database, smoke then AML on the same stack as
  in CI):
  - `smoke.mjs`: 523 checks passed (491 before), with only its deliberate refusals
    in the console. New, with the dispatcher off and the provider played through its
    signed webhooks:
    - the Account page lists the demo account, In your name, with 1 of 3 accounts and
      5 of 5 verifications left; the form names the bank as the CLABE is typed (638 is
      Nu México; 032, outside the catalog, still links), keeps a pasted CLABE's digits
      and catches a wrong check digit without sending anything;
    - the vault's own CLABE, after "Confirm it's you" (which names the account and the
      cent), is refused at no cost;
    - Nu México: Sending 1¢, then Verifying once the cent settles, then Linked when the
      CEP names the client, In your name;
    - Mercado Pago with another holder: Not in your name, and neither the page nor the
      API names that holder; Santander's returned cent: Not verified;
    - from Withdraw, a BBVA account linked and straight on to the amount; with 3
      accounts, linking waits and says why;
    - unlinking Nu México asks first, then confirms it's you; the account leaves the
      list and the API, and linking is back;
    - four cents later the client's balance has not moved; the section fits a phone;
      the security log lists the nine steps newest first (started and unlinked from
      this device, the bank's answers without a device), with no tip-off words.
  - `aml.mjs`: 212 checks passed (210 before), with only the deliberate 4xx calls in
    the console. New: under review, the client still links an account in their name as
    anyone does (201, sending), and neither the answers nor the Account page say
    anything.

**The production STP gateway, transactional email and the RFC or CURP on the CEP**
(migration `0035`, `backend/src/spei/stp.rs`, `backend/src/https.rs`,
`backend/src/auth/correo.rs`; branch `feat/prod-stp-and-gold-vault`):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (30 suites), the new `tests/db/0035_stp_cep_rfc.sql` (55 checks) included. It covers:
  - the column: `VARCHAR(18)`, optional; `sc_spei` writes it with the holder, `sc_ifpe`
    cannot choose it, the client never reads it and the auditor does;
  - the rule on 21 vectors: no value, the two generic RFCs, the client's CURP and RFC,
    a namesake's born the same day, an RFC without its homoclave, a file without RFC or
    CURP, a business's RFC, and 10, 11 and 17 characters. It is never NULL;
  - the format: stored normalized only (no lower case, hyphens, spaces or `ND`), and only
    an RFC or a CURP (11 characters, an invalid sex or more than 18 are refused);
  - the decision: `VERIFICADA` with a namesake's CURP or RFC is refused; the namesake's
    CEP ends `RECHAZADA_TITULAR`, links nothing and keeps the value as evidence, which
    not even the schema owner can change; the client's own name and CURP cannot end
    `RECHAZADA_TITULAR`; `VERIFICADA` links the account in the same transaction; an RFC
    without homoclave verifies; a generic RFC leaves it to the name; a value the file
    lacks fails closed;
  - the linked accounts' trigger: a retired account is not linked again with its
    verification.
- **Backend:** rustfmt and clippy `-D warnings` clean. 671 tests passed, 0 failed (616
  before): 296 unit tests in `src/` and 375 integration tests in 38 binaries. New:
  - `src/spei/stp.rs`: the cadena original equals the example in STP's SDK byte for
    byte, and the signature equals `openssl dgst -sha256 -sign`'s; credentials that do
    not load (a wrong passphrase, named but not shown; a 1024-bit key; another
    certificate; a key that is not PKCS#8, with the conversion that fixes it), the text
    a `.p12` export puts before the key ignored, and a `Debug` that hides the key; the
    order's fields and body; the query's cadena and dates; the answers of both calls;
    every STP state; transport errors that tell "not sent" from "unknown outcome";
  - `tests/https.rs`, against a local TLS server with a test PKI (DER fixtures; no PEM
    private key in the repository): mutual TLS from the encrypted PKCS#8 key; no client
    certificate, no service; an untrusted server receives nothing; no connection or no
    TLS is "not sent"; no answer in time and an oversized answer are "unknown"; the STP
    gateway end to end against a simulated STP that checks each order's and query's
    RSA signature with its own cadena; an order whose signature STP does not accept
    is a rejection with a neutral reason (the dispatcher refunds it), and its query an
    unknown outcome;
  - `src/auth/correo.rs` and `tests/correo.rs`: the provider's contract (bearer key,
    idempotency key, the link only in the body), the sender and key validation,
    transient errors retried with the same key and final ones not, at most 64 in
    flight; the provider receives the link and the log does not; `forgot` does not wait
    for the provider; without one, 503 for every address alike; the demo mailbox keeps
    the link without logging it;
  - `src/config.rs`: `STP_*` and `CORREO_*` all or nothing, never with `MODO_DEMO`,
    https only, the 646 rules, the webhook secret and its alias, `_FILE`;
  - `src/patrimonio/verificacion.rs`, `src/routes/spei.rs` and `tests/vinculacion.rs`:
    the RFC or CURP normalized or refused and compared on the SQL suite's 21 vectors;
    namesakes told apart through the gateway and through both webhooks; the Rust and SQL
    rules agree on every combination, and on the format; the notified state as a word or
    one of STP's codes; the return cause as a number or as text; without a settlement
    participant nothing leaves (503 `SPEI_NO_DISPONIBLE`, `VINCULACION_NO_DISPONIBLE`).
  - `cargo tree -i rsa` and `-i libsqlite3-sys` print nothing: neither is built.
  - `cargo audit` (cargo-audit 0.22.2 with `backend/.cargo/audit.toml`, as in the
    Dockerfile): 323 crates against 1,645 advisories, nothing beyond the two exceptions
    in `audit.toml`. One allowed warning: `chrono` is unmaintained (RUSTSEC-2026-0543,
    2026-09-14); it predates this branch.
- **Frontend:** unchanged. Lint and typecheck clean, 526 unit tests passed, `next build`
  succeeded.
- **End to end** (`aml-stack.sh`, fresh database, smoke then AML on the same stack as in
  CI; Playwright 1.63.0, the version installed here, where CI pins 1.56.1): `smoke.mjs`
  523 checks and `aml.mjs` 212 checks passed, the same suites as at `0034` (the frontend
  did not change), with only the deliberate refusals in the console and no error in the
  backend's log. The stack runs with `MODO_DEMO`, so it exercises the simulated gateway
  and mailbox; STP and the email provider are covered by the backend tests above. Their
  CEPs report no RFC or CURP: the name decided the three verifications a CEP answered
  (two linked, one with another holder) as before `0035`, the new column stayed empty
  and nothing went to quarantine.
- **Deployment files:**
  - `docker compose config` (compose v5.7.1) renders `docker-compose.yml` with
    `deploy/compose.env.example`: the `STP_*` and `CORREO_*` settings and the four
    provider secrets;
  - `scripts/generate-secrets.sh` (ShellCheck 0.11.0 clean), in a scratch directory: the
    first run creates the four provider files empty; a filled one is kept, also through
    `--rotate app,jwt,spei,kyc,mfa`; a link in their place stops the run before anything
    is written;
  - Terraform 1.16.7, with the locked providers from a local mirror checked against
    `.terraform.lock.hcl`: `fmt`, `validate` and tflint (bundled ruleset; the AWS ruleset
    could not be fetched here, CI runs it) pass. `terraform plan` on the variables alone
    accepted the valid combinations and refused, 9 of 13 cases, a flag without its
    settings, settings without their flag, and a secret's name in `app_environment`;
  - the key conversions in §10.9, with throwaway keys and OpenSSL 3.0.13: the
    traditional encrypted key and a `.p12` export both come out as encrypted PKCS#8.

**Allocated gold in a fideicomiso, its custody fee, and Business Treasury** (migration
`0036`, `backend/src/oro/`, `backend/src/kyc/empresa.rs`, `backend/src/reserva.rs`, the
frontend's gold, reserve, verification and treasury screens; branch
`feat/prod-stp-and-gold-vault`, milestone 2):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (31 suites), the new `tests/db/0036_fideicomiso_oro_y_b2b.sql` (270 checks)
  included. Its seventeen sections cover:
  - the price and its quotes; the trusts and their bars; the gold accounts; a
    client's bars deposited and withdrawn by the schema owner;
  - purchases and sales to the microgram and the cent; the gold ledger's chain;
    transfers between clients, with AML on both sides; the payment by SPEI with
    gold;
  - the custody fee against a day-by-day reference; the tax lots at weighted-average
    cost; each trust's backing by its bars;
  - a persona moral's record, its representative, the desk's verdict (a rejection
    reason that names AML is refused, `SC_KYC_MOTIVO`) and its treasury roles;
  - a frozen client; the activity and the AML file; the cut's gold tree and bars
    with pinned leaf and inventory vectors; the batch monitor over the gold ledger;
    the privileges of every role.
- **Backend:** rustfmt and clippy `-D warnings` clean. 718 tests passed, 0 failed (671
  before): 318 unit tests in `src/` and 400 integration tests in 40 binaries. New:
  - `src/oro/calculo.rs`: the database's arithmetic for the bid and ask, a purchase,
    a sale, a payment's exact gold and the value at the mid;
  - `tests/oro.rs` (21 tests, against the real HTTP server): quotes and their reuse;
    outside `MODO_DEMO`, only an `ORACULO` price and only real bars; exact
    purchases and sales with their receipt, account, lots and ledger; conversions
    with dollars, both legs together; idempotency; refusals; no free bars; free
    transfers behind step-up; a frozen client neither sends nor pays but receives;
    the ledger audited and a tampered row seen; the cut's gold tree, its bars and
    the client's proof, a tampered leaf or bar detected; the custody fee once per
    closed month, waiting while a vault is frozen, and waived when the balance runs
    out; paying by SPEI with the exact gold, to a third party by name, and its
    disposition in the Tax Center;
  - `tests/empresa.rs` (3 tests): a company's sign-up, record, representative,
    rejection (a reason naming AML refused with 422 `KYC_MOTIVO`), correction and
    verification, then a SPEI received and gold bought; treasury roles granted,
    accepted and revoked behind step-up; the representative's role; no compliance
    wording in any client response.
  - `cargo audit` (cargo-audit 0.22.2 with `backend/.cargo/audit.toml`): 323 crates
    against 1,651 advisories, nothing beyond the two exceptions; the same allowed
    warning as milestone 1 (`chrono`, RUSTSEC-2026-0543). The milestone added no
    Rust or npm dependency.
- **Frontend:** lint and typecheck clean, 564 unit tests passed (526 before), among
  them `lib/gold` (the same figures as the database, in BigInt), `lib/gold-reserve`
  (the inventory hash and its checks) and `lib/company` (the 12-character RFC and
  the record's validation). `next build` succeeded, `/dashboard/treasury` included.
- **End to end** (`aml-stack.sh`, fresh database, smoke then AML on the same stack as
  in CI; Playwright 1.63.0 here, where CI pins 1.56.1): `smoke.mjs` 567 checks and
  `aml.mjs` 212 checks passed, with only the deliberate refusals in the console.
  The smoke's new blocks:
  - the landing and its metadata name a custody vault and treasury, never a bank;
  - allocated gold: a purchase, a sale and a payment by SPEI with gold, each to the
    cent with its receipt; the gold leaf and the trust's bars verified in the
    browser in a new cut; the Tax Center's gold and its CSV rows;
  - Business Treasury: a company signs up and files its record, the main client
    accepts as representative, the desk verifies it, and Treasury invites and
    revokes an external auditor behind step-up.

  The stack runs with `MODO_DEMO`, so it exercises the simulated price and the demo
  trust; `tests/oro.rs` covers the production rules.

**Acting for a company by role, beneficial owners, the price oracle and the agreements**
(migration `0037`, `backend/src/oraculo.rs`, `backend/src/routes/actuacion.rs`,
`backend/src/kyc/controladores.rs`, `backend/src/kyc/contratos.rs`, the console's Corporate
KYC tab and the verify, treasury and agreements pages; branch
`feat/b2b-rbac-oracle-contracts`, milestone 3):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (32 suites), the new `tests/db/0037_b2b_rbac_oraculo_y_contratos.sql` (126 assertions)
  included. Its seven sections cover:
  - the oracle: a fresh observation applied as `ORACULO`, with the price per gram
    derived; observations from the future, stale, repeated, older than the last,
    incoherent or jumping more than 10 % refused; quotes on a stale price refused;
    the history immutable; `sc_oraculo` unable to write a price directly or read a
    client;
  - the beneficial owners: no verification without one; a Mexican national without a
    CURP, more than 100 %, a duplicate CURP and a registrant without their step-up
    session refused; removals recorded, and the last one of a verified company kept;
  - the limits: only on `OPERADOR_PAGOS`, consistent, and never changed;
  - acting for the company: the auditor, a person without a role and an operator
    without limits move nothing; an operator within their limit per operation and per
    day, an admin without limits; credits need a role too; the gold and dollar ledgers
    guarded the same way; every write in `kyc.operaciones_empresa`, immutable;
  - the administrator's writes: only an admin grants and revokes roles, registers and
    removes beneficial owners and accepts an agreement for the company, from their own
    session;
  - the agreements: the SHA-256 computed by the database, versions in order, published
    only by the schema owner and immutable; an acceptance only of the version in force,
    with its digest and a step-up session, once; demonstration texts refused without the
    simulated provider;
  - RLS on the four client tables, and the application login's membership of
    `sc_oraculo`.
- **Backend:** rustfmt and clippy `--all-targets -D warnings` clean. 735 tests passed, 0
  failed (718 before): 328 unit tests in `src/` and 407 integration tests in 42 binaries.
  New:
  - `tests/oraculo.rs` (2 tests): outside `MODO_DEMO`, simulated prices do not quote;
    the relay's observation published (the gram and the dollar derived), a repeat from
    another task not duplicated, a price older than `ORACULO_MAX_ANTIGUEDAD_SEG` not
    quoted while the dollar still is, the next observation restoring it; a relay that
    fails or lies writes nothing, and the jump guard holds;
  - `tests/contratos.rs` (2 tests): the five texts with their SHA-256, the acceptance
    behind step-up (only the version in force, with its digest), the signed agreements,
    the PDF's identical bytes and seal, another client's agreement not found; outside
    `MODO_DEMO`, the demonstration texts neither listed nor accepted, and a text the
    schema owner publishes accepted;
  - `tests/empresa.rs` (5 tests): the beneficial owners, and each role acting for the
    company with its own permissions: every read route served to the auditor in
    read-only transactions, gold counted against an operator's limits, the delegated
    log, an agreement accepted by the admin;
  - `tests/https.rs`: the oracle adapter against a local TLS server (a GET with the
    Bearer key and no body, and a relay answering 503).
  - `cargo audit` (cargo-audit 0.22.2 with `backend/.cargo/audit.toml`): 323 crates
    against 1,673 advisories, nothing beyond the two exceptions; the same allowed
    warning (`chrono`, RUSTSEC-2026-0543).
- **Frontend:** lint and typecheck clean, 576 unit tests passed (564 before), among them
  `lib/acting-for` (its route table compared with the Rust file, and the header on every
  signed-in call but the person's own session), `lib/beneficial-owners` and `lib/legal`;
  `next build` succeeded, `/dashboard/agreements` included.
- **Infrastructure:** `terraform fmt` and `validate` (1.16.7, with the lock file's
  providers) pass with `enable_price_oracle`; `docker compose config` renders the
  `ORACULO_*` settings and the `price_oracle_api_key` secret.
- **End to end** (`aml-stack.sh`, fresh databases; Playwright 1.63.0 here, where CI pins
  1.56.1): `smoke.mjs` 576 checks, then `aml.mjs` 216 checks on a stack of its own,
  passed with only the deliberate refusals in the console. New:
  - smoke: the company declares its beneficial owner behind step-up before the desk
    verifies it; Treasury shows the owners and the delegated activity; the
    representative operates as the company under its banner, reads an agreement's full
    text checked against its SHA-256 in the browser, accepts it behind step-up and
    downloads the signed PDF; every one of that tab's 26 API calls carries
    `X-Empresa-Id` but the person's own session and the public texts;
  - AML: a company filed through the API (its beneficial owner refused without step-up,
    then registered) appears in the console's Corporate KYC tab with its razón social,
    RFC and owners; its case shows the deed, the folio mercantil and the owner, with no
    AML wording; the operator verifies it, and the company's record and account read
    verified.

  The stack runs with `MODO_DEMO`, so the agreements are the demonstration texts and the
  prices are simulated; `tests/oraculo.rs` and `tests/contratos.rs` cover the production
  rules.

**SPEI tracker and clarifications** (migrations `0025` and `0026`,
`/api/v1/wealth/spei/transfers`, `/api/v1/wealth/spei/disputes`, the SPEI
operator's `/api/v1/operaciones/spei/aclaraciones`, the Transfers page):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (21 suites), the new `tests/db/0025_aclaraciones_spei.sql` (70 checks) and
  `tests/db/0026_avisos_spei.sql` (23 checks) included. They cover:
  - opening: born ABIERTA without a note, for a verified client's own order
    or a deposit credited or returned to their account (not the return of an
    order, not another client's), with the next case number, the movement's
    tracking key, and the session's IP and device; refused past 90 days (89
    accepted), for a second active one on the same movement (the partial
    unique index too), past 10 active, without KYC, from another client's
    session, and with "other" and no description;
  - the states: ABIERTA -> EN_REVISION -> RESUELTA | RECHAZADA, an ABIERTA one
    closing directly, closed ones final; the terms immutable for the schema
    owner too; the note required to close, 10 to 500 characters, refused when
    it names AML, the UIF, a freeze, an alert, a suspicion or a risk; never
    deleted or truncated;
  - the security log: one event per case and step, written by `sc_ifpe` (with
    the session, IP and device) or `sc_spei` (without them), and nothing else;
    each step raises the client's vault version;
  - privileges and RLS: `sc_ifpe` inserts the terms only, `sc_spei` changes
    only the state and the note, the client and the auditor read; RESTRICTIVE
    RLS for the client;
  - 0026: each change of state or operation date of an order, made by
    `sc_spei` (which cannot update accounts), raises its account's vault
    version once and no other's; a reschedule that changes nothing and the
    order's internal columns stay silent; a deposit returned to the sender
    raises it, one returned without an account raises none, and a credited
    one does not take this path.
- **Backend:** rustfmt and clippy `-D warnings` clean. 478 tests passed, 0 failed
  (465 before):
  - `tests/aclaraciones.rs`: the tracker (a deposit from BBVA with its CEP
    and its masked counterparty; a withdrawal through every stage, the vault
    version raised by each, its return cause as a short code; a deposit
    returned to the sender with no cause or reason, in the tracker and in the
    older client routes `/spei/recibidos` and `/spei/transferencias`; a demo
    deposit marked simulated; one transfer by its id or any of its ledger
    movements; cursor pages); the clarifications (opening, idempotency, the
    rules, another client's transfer as 404, the history); the operator's
    queue and transitions with the note's rules; the limits (10 active, 90
    days); and a frozen client, who opens one like anyone.
  - `tests/aml.rs` adds the two routes to the tipping-off scan.
  - Found on the way: `GET /api/v1/spei/recibidos` (a client route since the SPEI integration)
    returned a returned deposit's reason, which for a client on the blocked
    persons list named the list. The two older client routes no longer carry
    internal reasons or a returned deposit's cause.
- **Frontend:** lint and typecheck clean; 396 unit tests passed (30 new: the
  strict validation of the three payloads, coherence included; the timeline
  of every stage; the words, with no tipping off; the CEP's link and copied
  details; the clarification rules and request; the store's pages, refreshes,
  inspector and the clarification just opened); `next build` succeeded.
- **End to end** (`aml-stack.sh`, fresh database):
  - `smoke.mjs`: 401 checks passed (377 before), with only its 13
    deliberate refusals in the console. New, in the second pass: a SPEI from
    BBVA signed as the provider signs it is credited, live; the Account
    ledger's Track link opens the withdrawal in the inspector (Processing,
    its tracking key copied in one tap, waiting to be sent to Banxico via
    STP, no CEP yet); Report a delay opens case #1 (Something else first
    asks for 10 characters), and a second one from another device is refused
    with 409; the deposit's CEP inspector lists what Banxico asks for,
    copies it with the amount to the cent, and links only to Banxico's page;
    the provider settles the withdrawal and the row turns Settled live
    (migration `0026`), with no CEP for the demo's simulated gateway; the
    operator's review and resolution reach the row live, and Clarifications
    shows case #1 resolved with the team's note and its history; the
    Security log lists the three steps; on a phone, Transfers is gold in the
    account pages' strip, the list fits, and the inspector is a sheet along
    the bottom; all on the vault's one WebSocket. Earlier runs stopped twice. One stopped at the phone check of the inspector,
    measured during its 200 ms slide-in (the check now waits for it). One stopped
    in the first pass at Go to your vault after the 503 notice, a step this change
    does not touch, which passed in both runs that followed (and in every earlier
    recorded run). The phone screenshot also showed the list's titles cut short
    beside the amounts: on phones the amount now goes under the title, and the
    final run, on a fresh stack, passed whole.
  - `aml.mjs`: 162 of 162 checks passed (156 before), with only the deliberate
    4xx calls in the console. New: the frozen client's transfers and
    clarifications carry no AML wording, the Transfers page, the inspector
    and the clarifications show no tipping-off words, and a clarification on
    a deposit still opens (201).

**Tax Center: fiscal year, W-8BEN and accounting export** (migration `0021`, the
routes `/api/v1/wealth/impuestos`, `/impuestos/w8ben` and `/impuestos/export.csv`,
the Taxes page):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (16 suites), the new `tests/db/0021_centro_fiscal.sql` (39 checks) included. It
  covers:
  - the 2025 and 2026 rates (0.50% and 0.90% a year on capital, 10% on listed
    shares, 10% and 30% US withholding), immutable for the schema owner too, a
    treaty rate never above the statutory one, and no writes from `sc_kyc`;
  - Part I from the file: the legal name normalized with ICU (spaces, NFC,
    accents in upper case) and the address on one line;
  - a valid certification: Part I copied, the signature normalized and equal to
    the legal name, the signing time and the validity (December 31 of the third
    year after signing) set by the database, the hash recomputable, and its
    `W8BEN_CERTIFICADO` event written by `sc_kyc`;
  - refusals: another signature or none, any of the three statements false, a
    US citizen, an unverified client, a business, a non-resident, no RFC; and
    `sc_kyc` choosing Part I, the validity or the version;
  - a renewal chained to the first version, an event per version and none for a
    refused one; immutability; `sc_kyc` unable to write another event, an event
    for a missing version or another device, or a second one for a version;
  - row-level security, no other application role on the two tables, and an
    extended validity detected by the chain.
- **Backend:** rustfmt and clippy `-D warnings` clean. 438 tests passed, 0
  failed (427 before):
  - `tests/impuestos.rs`: equities sold at a gain and gold at a loss after price
    moves, a fixed-term contract settled and another open; every figure of the
    summary against the database (sales, average cost released, gains, losses,
    interest, the withholding estimate computed independently by day); the
    profile as the database normalizes it; years validated; the CSV's headers,
    RFC 4180 quoting, row kinds and order, its totals and the last balance
    against the account; the W-8BEN refused for a wrong signature, an
    unconfirmed statement or an extra field, certified with a lower-case
    signature, renewed, both in the security log, outdated after the address
    changes, and tampering detected; a US citizen and an unverified client
    refused by the API and the database; 401 and 403;
  - the tipping-off guard reading the summary and the CSV; unit tests for the
    fiscal year's bounds, the days of a term per year, the per-year withholding,
    the signature, RFC 4180, the four W-8BEN states and who may certify.
- **Frontend:** typecheck, lint, 311 unit tests (304 before: every answer
  validated whole, the rates and dates in words, the signature, RFC 4180 parsing,
  the export reconciled to the unit, the Constancia figures, security-log codes
  with digits, and no tipping-off word) and `next build`.
- **End to end** on a fresh stack: smoke 316 checks (301 before) and AML
  console 139 (137 before).
  - The smoke run, after the documents and beneficiaries:
    - the fiscal year's summary against the cash ledger: sales, purchases, zero
      commissions, the fixed-term contract open, nothing withheld; the tiles and
      each asset on the page;
    - fiscal status: the RFC, residence in México, no W-8BEN (US dividends at
      30%); certified through the page: Part I from the file, the statements all
      required, a wrong signature refused and the legal name in lower case
      accepted; version 1 valid through December 31 three years on, US dividends
      at 10%, the chain verified; renewed through the API as version 2, both in
      the security log, which the Security page then shows;
    - the accounting CSV saved only after it reconciles, identical to the API's,
      with a row per balance-changing movement of the year;
    - the Constancia preview (fiscal year, ISR withheld, the summary's hash, "not
      a CFDI"), printed alone on paper and saved as PDF; the phone layout.
  - The AML run reads a frozen client's Tax Center and both tax endpoints: no
    tipping-off words; the same 11 deliberate console errors as before, 0 failed
    requests.
  - The first run found a real bug, fixed before this record: the security log
    rejected event codes with digits, so after a W-8BEN certification the
    Security page could not load.

**Legal beneficiaries and the Document Inbox** (migration `0020`, the routes
`/api/v1/kyc/beneficiarios` and `/api/v1/wealth/documentos`, the Beneficiaries and
Documents pages):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (15 suites), the new `tests/db/0020_beneficiarios.sql` (53 checks) included.
  It covers:
  - a valid designation: the version, time and chain set by the database, and the
    hash recomputable from the canonical payload;
  - shares that do not add up to exactly 100 % (60 + 30, 60 + 50), a declared total
    that does not match, a sixth beneficiary, a gap in the positions, a share of 0
    or with three decimals (never rounded in silence): all refused at commit;
  - who each beneficiary is: CURP or date of birth, a CURP whose date and century
    match, no future date or one before 1900, no repeated CURP, never the holder,
    only relationships from the catalog;
  - versions chained 1, 2, 3 (the last one empty, withdrawing the designation), the
    version and hash not chosen by `sc_kyc`, no beneficiary added to a saved
    version, and no designation for an unverified client;
  - immutability for the schema owner too, and row-level security: each client
    reads only their own versions and writes none;
  - the security log: one `BENEFICIARIOS_DESIGNADOS` event per saved version with
    its IP, device and version, written by `sc_kyc`; none for a refused version;
    `sc_kyc` cannot write another event, one for a version that does not exist or
    with another device, or a second one for the same version;
  - tampering outside the application (triggers disabled) breaking the chain at
    that version.
- **Backend:** rustfmt and clippy `-D warnings` clean. 427 tests passed, 0 failed
  (412 before):
  - `tests/beneficiarios.rs`: versions and their chain through the API, a save on
    top of an old version (409), withdrawing, every rule (count, sum, holder,
    duplicates, identity, names), only a verified client and only their own
    designation, the database refusing a sum the backend let through, a tampered
    row detected on read, and every version in the security log with its session;
  - `tests/documentos.rs`: a market buy, a limit buy filled at once and a sale,
    each confirmation's figures against the orders and the ledgers, the statement's
    balances, entries and trades, the seal pending and then sealed by a new cut,
    404 for another client's or a malformed id, 401 without a session and 403 for
    staff;
  - the tipping-off guard also reading the beneficiaries, the inbox and every
    document; unit tests for the months, the entries and the name and share rules.
- **Frontend:** typecheck, lint, 304 unit tests (292 before: every answer
  validated whole, the allocation in cents, the rules as the server applies them,
  the request, times in Mexico City, the log entry in words, and no tipping-off
  word) and `next build`.
- **End to end** on a fresh stack: smoke 301 checks (261 before) and AML
  console 137 (133 before).
  - The smoke run, after the trades:
    - one trade confirmation per settlement in the cash ledger and a statement for
      the month, in progress, as the API serves them, newest first;
    - the STSLA sale: "Sold 0.2264 STSLA at $4,415.30 MXN", a $0.00 commission
      marked Zero commission, net equal to gross, its folio and reference hash;
    - the reserve seal pending, then, after a new snapshot, sealed with that cut's
      Merkle root and anchors past the trade;
    - Download (.json) equal to the API's document; printing shows the document
      alone, black on white, the hashes in full; both documents printed to PDF;
    - the statement closing at the account's balance, with every balance-changing
      movement of the month and its trades;
    - `?id=` opening a document and Escape closing it; on a phone, the strip of
      account pages and the viewer full screen;
    - beneficiaries: 60 % + 30 % reading "90% allocated · 10% left" with Save off,
      60 % + 40 % saved as version 1, a valid CURP filling in the date of birth,
      the editor after a reload, Split evenly into 33.34, 33.33 and 33.33, a save
      refused (409) after another device saved, saved again on top, the API
      refusing 99 %, and every version in the security log with its device.
  - The AML run checks a frozen client's statement (425,000.00 on hold, shown only
    as "Funds on hold (still fully backed)"), the Documents and Beneficiaries pages
    and their API reads: no tipping-off words; the same 11 deliberate console
    errors as before, 0 failed requests.

**Security Center and per-device sessions** (migration `0019`, the routes
`/api/v1/auth/sessions`, `/auth/logout`, `/auth/password/change` and
`/auth/security/*`, the Security page):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (14 suites), the new `tests/db/0019_sesiones_seguridad.sql` (62 checks) included.
  It covers:
  - a session born valid with the database's timestamps (`sc_auth` can neither
    choose them nor open one already revoked), its device summary's length, an
    expiry after opening, a revocation with its reason, and only reasons from the
    catalog;
  - immutability, for the schema owner too: last use only moves forward; no
    extending a session, gaining the second factor, or changing device, IP or
    owner; a revocation is final; no deletes or truncation;
  - the inactivity preference (5, 15, 30 or 60) and who may write it;
  - the new events with a numeric detail, still append-only, and still unreadable
    by `sc_auth`;
  - privileges: `sc_kyc` reads only what validation needs, no other application
    role touches the three tables, and a client reads only their own rows and
    writes none.
- **Backend:** rustfmt and clippy `-D warnings` clean. 412 tests passed, 0
  failed (393 before):
  - `tests/sesiones.rs`:
    - devices and IPs from real sign-ins and sign-up;
    - tokens refused without a live session of their own: an invented one,
      another person's, none (as before 0019), or an expired one;
    - revoking one session (404 when gone or foreign), all the others (idle ones
      closed but not counted) and one's own;
    - revocation by an operator and by a password reset;
    - the inactivity timeout: the choice, and idle sessions closed so a longer
      timeout revives nothing;
    - last use marked at most once a minute, never by the socket's revalidation;
    - the password change: policy, same password, a wrong current one counted,
      success signing out the others and voiding a reset link; with two-step
      verification, the code required, refused when wrong, never reused; the
      lockout ending the session that caused it;
    - failed sign-ins and the lockout in the log, tries during a lockout not
      logged; paging; staff sessions.
  - the vault socket closing for a session revoked from another device while
    the other stays open; the tipping-off guard reading the three new client
    endpoints; unit tests for the device summary and the `sid` claim.
- **Frontend:** typecheck, lint, 292 unit tests (279 before: every answer of
  the new endpoints validated; the log in words, with no tipping-off word; the
  password rules; the idle check and its sign-in notice) and `next build`.
- **End to end** on a fresh stack: smoke 261 checks (242 before) and AML console
  133 (130 before).
  - The smoke run, on the Security page:
    - every session listed, this browser first under the only gold, square
      "Current device" badge, the API's phone and laptop by name;
    - Revoke and "Sign out all other devices" (one confirmation, with the
      count) checked against those devices' tokens (401);
    - the inactivity timeout surviving a reload;
    - a wrong current password refused, then the change; afterwards the old
      password no longer signs in and the new one does;
    - the log showing all of it, newest first;
    - on a phone, another client opens Security from the header's gold lock
      (the tab bar keeps five tabs) and turns two-step verification on from
      there; at a 5-minute timeout, a fake clock six minutes on signs them out
      here and on the server, and the sign-in page says why.
  - The AML run checks a frozen client's Security tab and its three API reads:
    no tipping-off words.

**Cryptographic Solvency Explorer: asset positions in the reserve cut** (migration
`0018`, `GET /api/v1/reserva/prueba` and the public cuts extended, the Reserve tab):

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (13 suites), the new `tests/db/0018_reserva_posiciones.sql` (29 checks) included.
  It covers:
  - cuts that omit the gold tree, carry a quantity other than the live one, give one
    client's position to another, put gold in the silver tree, add a tree nobody
    holds, declare a wrong total, start indices at 1, or invent a leaf hash;
  - the market anchor: not the head, missing, or behind a published one after the
    market ledger is truncated;
  - the cash breakdown: missing, not adding up, or not the account's;
  - the honest cut, built from the reference vector, and its immutability.
- **Backend:** rustfmt and clippy `-D warnings` clean. 393 tests passed, 0
  failed (387 before):
  - exact reference vectors for cash and position leaves, computed separately from
    the spec;
  - positions in the cut, their proofs and the public verifier;
  - tampering after publication, and a cut that omits positions.
- **Frontend:** typecheck, lint, 279 unit tests (the verifier's vectors, path shape
  and malformed proofs; the verdict with positions; the explorer's helpers) and
  `next build`.
- **End to end** on a fresh stack: smoke 242 checks (223 before) and AML console
  130 (125 before).
  - The smoke run checks the explorer on fresh snapshots:
    - the root, Copy root, the 100.00% ratio, equal custody and liabilities, and
      both anchors;
    - the leaf as published and its 15,000.00;
    - Verify My Inclusion, the trace and the match seal;
    - after trading, on a phone: every position listed and hashing up to its
      asset's published root, with no horizontal scroll;
    - a private root or another client's leaf refused.
  - The AML run checks a frozen client's leaf: its funds on hold shown in the
    neutral copy, the proof still verified, and no tipping-off words on the Reserve
    tab.

**Identity verification: declarations, agreements and the wizard** (migration `0017`, the
extended `POST /api/v1/kyc/verificar`, `/dashboard/verify`), and third-party SPEI payments off
by default:

- **Database:** every SQL suite passes on its own fresh database with all migrations
  (12 suites), the new `tests/db/0017_kyc_declaraciones.sql` (22 checks) included. It
  covers:
  - a submission without declarations, with half of them, with a source of funds outside
    the list or an empty occupation;
  - a submission without the agreements or with an older version, and the acceptance
    time, which only the database sets;
  - the answers frozen after submission, the owner included;
  - a declared PEP: no automatic verification even with an approving result, review,
    an operator's approval, then PEP with risk `ALTO` and the AML log's
    `RIESGO_CLIENTE_ELEVADO` (`BAJO` to `ALTO`);
  - occupation and source of funds copied to the client.

  The 0006 and 0007 suites now declare before they submit, as the backend does.
- **Backend:** rustfmt and clippy `-D warnings` clean. 387 tests passed, 0 failed (383
  before), among them:
  - `tests/kyc.rs`: the declarations and the agreements travel with the submission,
    refusals included, and a declared PEP is approved by an operator;
  - `tests/patrimonio.rs`: `/spei/transfer` refused by default, accepted when enabled;
  - the PEP rule of `kyc/verificacion.rs`.
- **Frontend:** typecheck, lint, 268 unit tests (routing between the steps,
  declarations, agreements, the PEP notice in English) and `next build`.
- **End to end** on a fresh stack: smoke 223 checks (198 before) and AML console 125
  (123 before).
  - The smoke run goes through the whole wizard:
    - the gold progress bar of square segments;
    - the date of birth and nationality read from the CURP;
    - the passport shown as not yet available, and the back of the INE dropped onto its
      card;
    - the liveness frames kept in the page until the review;
    - the declarations with no defaults;
    - the review, the three agreements (two are not enough) and the gold submit;
    - the request's declarations and agreements, and the file keeping them.

    After the approval the header reads Verified, and deposits, withdrawals and the
    fixed-term investment are unlocked in the same document: no page reload.
  - The AML run checks the declarations step and the review, the agreements' collapsed
    text included, for tipping-off words.
- **Phone** (390 px wide): the four steps and the in-review status have no horizontal
  scroll.

**Linked accounts and withdrawals** (migration `0016`, `GET /api/v1/wealth/linked-accounts`,
`POST /api/v1/wealth/withdraw`, the withdrawal drawer):

- **Database:** every SQL suite passes on a fresh database with all
  migrations, the new `tests/db/0016_cuentas_vinculadas.sql` included. It
  covers:
  - the holder being the client, without accents or case;
  - KYC, our own CLABEs, and one active client per CLABE (homonyms);
  - immutability and final retirement;
  - the order's link (other client, other CLABE, other payee, retired
    account, the 40-character SPEI name);
  - RLS.

  The 0011 suite now names its 8 tables, since later migrations add their
  own.
- **Backend:** rustfmt and clippy `-D warnings` clean. 383 tests passed, 0
  failed; 10 are new:
  - `tests/patrimonio.rs`: the demo account, a withdrawal and its
    idempotency, available vs. held cash, the whitelist on both routes, a
    frozen client's neutral refusal, KYC, input;
  - the WebSocket push in `tests/boveda.rs`;
  - the demo CLABE.

  `comun::retirar` links its destination first, as the real flow requires.
- **Frontend:** typecheck, lint, 264 unit tests (8 new, `lib/withdrawal.ts`)
  and `next build`.
- **End to end** on a fresh stack: smoke 198 checks (12 new) and AML console
  123 checks.
  - The new smoke checks run the whole withdrawal:
    - the linked account in the client's verified name;
    - only the available cash offered while an order holds 100.00;
    - Max, and one cent more refused;
    - the numpad, the review and the gold confirm;
    - the receipt with its tracking key, and the new balance pushed by the
      socket;
    - the focus returning to Withdraw, and the ledger row;
    - the phone sheet.
  - The AML run still sees the neutral refusal for a frozen client's
    withdrawal, and no tipping-off words.

**Account: the Sovereign Yield counter and the debit card, as previews** (frontend only, no migration):

- **Frontend:** typecheck, lint, 256 unit tests (11 new: the Mexico City month,
  the ACT/360 accrual exact to 10^-8, the counter's decimals, the saveback and
  its cap, the name on the card, and the card store) and `next build`.
- **End to end** on a fresh stack: smoke 186 checks and AML console 123
  checks. The new smoke checks cover:
  - the counter against the exact accrual at the instant it is read, ticking
    up, with a day's yield and the uninvested cash;
  - the card: the holder's name, no number before it is issued, Lock (kept
    across tabs), the PIN's place closing by itself, the settings' switches
    and the saveback tracker;
  - the Account tab on a phone, without sideways scroll.
- The first AML run failed two checks: the card's "Freeze" control used a
  word an AML hold must never show a client (`e2e/aml.mjs` TIP_OFF). The
  control became Lock / Unlock, and the AML suite passed again in full.
- **Backend:** unchanged (373 tests).

**Discover: top movers, collections and the asset screener** (frontend only, no migration):

- **Frontend:** typecheck, lint, 245 unit tests (9 new: the screener's
  classes, directions, cross-filter counts, toggles and their summary,
  collections as presets with their equal-weight change, the top movers and
  their ties; and the filters kept in the market store) and `next build`.
- **End to end** on a fresh stack: smoke 174 checks and AML console 123
  checks. The new smoke checks cover:
  - the top movers (gold up 0.84 %, the synthetic Tesla down 2.40 %) and the
    collections with their assets and equal-weight change;
  - a collection presetting the screener, a toggle narrowing it, the counts,
    and a toggle that would leave nothing disabled;
  - the empty state of a search the filters exclude, and its way out;
  - the screener kept on the way back from an asset, no request beyond the
    catalog, and the rows that swipe on a phone without sideways scroll.
- **Backend:** unchanged (373 tests).

**Pro chart and portfolio allocation** (frontend only, no migration):

- **Frontend:** typecheck, lint, 236 unit tests (22 new: candles from the
  quote's history, simulated wicks and volume, exact grouping, each range's
  window and time axis, run in six time zones; the allocation's parts, Other,
  and shares that add up to 100.00 %) and `next build`.
- **End to end** on a fresh stack: smoke 165 checks and AML console 123
  checks. The new smoke checks cover:
  - the asset chart as a line and as candles, the crosshair's price matching
    the headline and the candle's prices in the legend;
  - keyboard reading, the candle period of each range, and the chart type
    remembered on the next asset's page;
  - the Vault's allocation against the shares the vault's own figures give,
    following a deposit and a buy live;
  - the chart on a phone, without sideways scroll.
- **Backend:** unchanged (373 tests).

**Open orders and limit and stop orders in the checkout** (frontend only, no migration):

- **Frontend:** typecheck, lint, 214 unit tests (13 new: how an order is
  described, and the open orders store: validated loads, optimistic cancel,
  its rollback, the 409 and a stale load) and `next build`.
- **End to end** on a fresh stack: smoke 152 checks and AML console 123
  checks. The new smoke checks cover:
  - a limit buy placed in the checkout, with what it holds before and after;
  - the order listed on the Vault above the assets, with the cash it holds;
  - a stop-loss placed on another device appearing there live, newest first;
  - both cancelled from the list, the cash coming back through the WebSocket;
  - the rows on a phone, without sideways scroll.
- **Backend:** unchanged (373 tests).

**Limit and stop orders** (migration `0015`, the polymorphic `POST /api/v1/market/order`,
`GET /api/v1/market/orders/pending`, `POST /api/v1/market/orders/{id}/cancel`, the trigger engine):

- **SQL suites:** all ten pass on a freshly migrated database, as a role that is
  not a superuser: the earlier nine unchanged (39, 47, 17, 40, 409, 32, 17, 24
  and 66 checks; two `0013` checks now count only their own tables, and its
  truncate check uses `CASCADE`, now that pending orders reference executed
  ones) and the new `tests/db/0015_ordenes_avanzadas.sql` with 101 checks:
  - **Holds:** a buy's cash moves from available to held by a chained
    `COMPROMISO_ORDEN` (shadow, liabilities, Merkle leaf and reserve
    unchanged); a sell's units are held in the position.
  - **Pairing at COMMIT**, each deferred check tested on its own (`SET
    CONSTRAINTS <name> IMMEDIATE`): a hold without its order, an order
    without its hold, a hold for another amount, held cash without a ledger
    movement, a release of an order still pending, held cash or units that
    differ from the pending orders.
  - **Placement rules:** KYC, another client's account, a frozen account, a
    suspended asset, a stop already reached on either side, prices by type,
    cents, units beyond the free ones or off the increment.
  - **Lifecycle:** terms immutable (even for the owner), closing only once,
    no delete or truncate; a frozen account still gets its cash back.
  - **Fills:** a limit never above its price, a stop never before its price,
    the order's amount, exactly the held units; market sales only of free
    units, with average cost over all units held. The numbers match the Rust
    tests: 1,250 at 1,590 buys 0.7861 g for 1,249.90; 0.2941 g sell at 1,710
    for 502.91.
- **Backend:** rustfmt and clippy `-D warnings` clean; 373 tests passed, 0
  failed (22 binaries). New:
  - `tests/ordenes_avanzadas.rs` (11): a limit buy holds its cash (exact JSON,
    the vault's `held_cash`, the pending list, idempotency, keys shared with
    market orders refused, a reserve cut and the client's Merkle proof
    counting held cash); the engine fills each order at its price
    (limit buy, limit sell, stop buy, stop sell) with the SQL suite's numbers;
    a reachable limit fills when placed; 21 validation cases and the cap of
    50 open orders; cancelling (idempotent, another client's 404, a filled
    one 409, staff 403, a frozen account still released); market sales of
    free units only; rejections that release (stop gapped past the amount,
    KYC revoked, operator freeze) and a suspended asset that keeps the order
    pending; an AML preventive freeze (constant error, fill rejected, cash
    released); two orders racing for the same cash and a cancel racing a
    fill (one close only); the auditor's verifier catching held cash without
    an order.
  - `tests/boveda.rs`: placing, cancelling and filling, each pushed over the
    WebSocket, a sell order included.
  - The invariants every money-path test checks now include held cash
    (liabilities, ledger replay, held = pending orders); the AML source scan
    registers the fill's evaluation.
- **Frontend:** typecheck, lint, 201 unit tests (held fields, the pending
  order parser, free units for the checkout's Max, hold movements in the cash
  history) and `next build`.
- **End to end** on a fresh stack: smoke 142 checks (a limit buy from
  another device shows its held cash and ledger hold live; cancelling
  releases both; a reserve cut afterwards succeeds) and AML console 123
  checks.

**Market Explorer** (migration `0014`, `GET /api/v1/market/assets`, the Discover tab):

- **SQL suites:** all nine pass on a database migrated through `0014`. The
  `0013` suite now checks its own three assets and compares what a client
  sees with the whole catalog, instead of fixed counts.
- **`backend/tests/mercado.rs`** (12 tests, three new):
  - **Catalog:** the five assets by ticker, each entry equal to its quote's
    `MarketAsset` plus `price_source`; the exact JSON for `STSLA` and
    `CETES28`; staff can read it; 401 without a session.
  - **Tradable:** 1,000 buys 0.2264 `STSLA` for 999.62 and 100 `CETES28` for
    994.39, and the invariants hold (reserve cut replay included).
  - **Production guard:** without `MODO_DEMO` and only simulated prices, 503
    `MERCADO_NO_DISPONIBLE`; with one `ORACULO` price, only that asset.
- **Frontend:** typecheck, lint, 188 unit tests (catalog validation, search
  and ranking, the market store) and `next build`.
- **End to end** on a fresh stack: smoke 128 checks (Discover on both
  layouts, its search, a first buy from it sold back from the Vault, no
  sideways scroll at 390 px) and AML console 123 checks.

**Market engine** (migration `0013`, `GET /api/v1/market/quote/{ticker}` and
`POST /api/v1/market/order`):

- **SQL suite** `tests/db/0013_mercado_valores.sql`: 66 checks, on a freshly
  migrated database, as a role that is not a superuser. The other eight suites pass
  unchanged (39, 47, 17, 40, 409, 32, 17 and 24 checks). The `0011` suite now counts
  only its own tables.
- **`backend/tests/mercado.rs`** (9 tests, through the router):
  - **Quote:** the exact `MarketAsset` contract, a year of history ending at the
    price, and 404 for unknown or lowercase tickers. Without a session it is 401.
  - **Orders:**
    - A buy fills 0.7752 g for 1,249.93 out of 1,250, with zero commission.
    - The IFPE movement and the order reference each other, and AML evaluated
      the buy online.
    - The vault shows the holding, the invested market value and the P&L.
    - A partial sale releases the average cost. Selling what the rest is worth
      sells all of it.
    - Buying and selling everything at the same price returns exactly the cash
      paid.
  - **Idempotency:** a repeat returns 200 with the same receipt. The same key
    with another order, or one used for a transfer, is 409. Two clients can use
    the same key.
  - **Rules:**
    - 422 for insufficient cash, less than one increment, more than the position
      is worth, a suspended asset, no KYC (including KYC revoked after buying),
      and an AML freeze. A frozen client's blocked buy is recorded; its sale
      never reaches AML.
    - 400 for fractions of a cent, numbers, unknown fields and an unknown side.
    - 403 for staff placing orders. The ledger audit is for staff only.
  - **Concurrency:** two simultaneous 15,000 buys on 20,000 cash: one fills, the
    other gets `SALDO_INSUFICIENTE`.
  - **Tampering:** with the owner's triggers disabled, an edited position or
    order is caught by `GET /api/v1/auditoria/ledger/mercado`.
  - **Production guard:** without `MODO_DEMO`, simulated prices answer 503. An
    `ORACULO` price trades.
- **`backend/tests/boveda.rs`:** an order through the API pushes `vault.snapshot`
  with the next `seq`, the cash, the holding and the invested value. A repeated
  key pushes nothing, and selling everything empties the holdings.
- Every money-path test's invariants now include the market chain, its replayed
  positions and its IFPE pairs. The AML source scan lists the market buy's one
  `aml::evaluar` call.
- **End to end:** on a fresh stack that migrates through `0013`, the smoke suite
  (79 checks) and the AML console suite (123 checks) pass unchanged.

**Sovereign Vault backend** (migration `0012`, `GET /api/v1/vault` and its WebSocket):

- **SQL suite** `tests/db/0012_boveda_tiempo_real.sql`: 24 checks, on a freshly
  migrated database, as a role that is not a superuser. The other seven suites pass
  unchanged (39, 47, 17, 40, 409, 32 and 17 checks).
- **`backend/tests/boveda.rs`** (13 tests, against the real HTTP server):
  - **Versions:**
    - `seq` goes up once per transaction: deposits, an internal transfer (both
      accounts) and an investment. A reserve cut does not move it.
    - `NOTIFY sc_boveda` arrives on commit, carrying the transaction id stamped on
      the SPEI credit. A rolled-back change notifies nothing. A cut notifies its id.
  - **REST:** the exact JSON contract: invested principal counted in the total, the
    proof `pending` (64 zeros) before the first cut and `verified` with the cut's
    root after it. 401 without a session, 403 for staff.
  - **WebSocket, end to end:**
    - a snapshot on open, and again when `LISTEN` starts;
    - an inbound SPEI arrives as `spei.transfer` (`inbound`/`settled`, bank `012`);
    - an internal transfer and an outgoing order's hold arrive as snapshots;
    - the order is rejected by the bank: its refund arrives as `spei.transfer`
      (`outbound`/`returned`);
    - a requested resync and a published cut arrive as snapshots with the same `seq`;
    - another client's deposit never arrives;
    - on shutdown the socket closes with 1001, `LISTEN` releases its connection and
      no socket is left.
  - **Fan-out and recovery:**
    - Two tabs receive the same change.
    - The `LISTEN` backend is killed with `pg_terminate_backend`: the task
      reconnects, the socket gets a snapshot that includes the deposit made in
      between, and notifications resume.
  - **Handshake:**
    - 401: no token, a tampered token, a revoked session;
    - 403: a foreign `Origin`, a staff token;
    - 400: no `sc.vault.v1` subprotocol, a plain GET;
    - a non-browser client with `Authorization` is accepted;
    - the token is never echoed in the response.
  - **Caps and limits:**
    - A client's sixth socket gets 429 `DEMASIADAS_CONEXIONES`; another client is
      unaffected. Closing a socket frees its slot, and the server answers the
      close.
    - The task cap gives 503 while plain HTTP is still served.
    - The per-IP `API` limit refuses the third handshake with 429 and
      `Retry-After`.
    - Ten resync requests in a row produce one immediate snapshot and one more
      after the 1 s floor.
  - **Session and heartbeat (shortened timers):**
    - A revoked session closes the open socket with 4001.
    - A client that answers pings stays connected. One that never reads gets pings
      and then 1001 `sin respuesta`, checked on the raw frames.
  - **Stability:** 10 consecutive runs of the file passed.
  - **Not covered end to end:** the close at JWT expiry (4001 `sesión vencida`),
    because token lifetimes are in minutes.
- **Backend:** rustfmt and clippy `-D warnings` clean; 327 tests passed, 0 failed.
- **`cargo audit`:** clean on 312 crates, including the new `tokio-tungstenite`,
  `tungstenite` and `data-encoding`. The advisory database was from 2026-11-08.
- **Frontend:** lint and typecheck clean. 126 unit tests passed, among them the
  store's handling of same-`seq` snapshots.
- **nginx:** `nginx -t` passes in the pinned image with the WebSocket location
  (`/api/v1/vault/ws`).

**Images and scans:**

- **Images:** both rebuilt on Debian 13 bases, backend 58 MB and frontend 269 MB.
- **Trivy, fixable HIGH or CRITICAL:** 0 in both images. Before the move, the debian12
  nodejs22 base carried the CRITICAL libssl3 CVE-2026-31789 plus six HIGH OpenSSL
  findings, and the cc base one HIGH.
- **CRITICAL gates** with the trivyignore file: pass for postgres and nginx.

**Code and infrastructure checks** (the same tools and settings as CI, re-run with
migration `0010`):

- **Backend:** rustfmt and clippy `-D warnings` clean; 294 tests passed, 0 failed,
  among them the 11 of `tests/mfa.rs`.
- **SQL invariant suites:** all six passed on freshly migrated databases
  (`0010_auth_mfa`: 32 checks).
- **Frontend:** lint and typecheck clean; 83 unit tests passed; `next build` succeeded.
- **Terraform:** fmt, init and validate pass, with the lock file unchanged. tflint is
  clean. checkov: 461 passed, 0 failed, 16 skipped (each skip justified inline). checkov
  does not expand the `for_each` of `aws_secretsmanager_secret.backend` (its `merge`
  holds two conditional maps), so it reports CKV_AWS_149 (passed) and CKV2_AWS_57
  (skipped) once for the resource instead of once per secret.
- **Trivy:** 0 HIGH or CRITICAL misconfigurations; the secret scan of the tracked tree
  is clean.

**Static checks:**

- ShellCheck is clean on every script.
- actionlint is clean.
- hadolint is clean on both Dockerfiles.
