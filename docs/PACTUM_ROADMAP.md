# Pactum Clearing roadmap (Path B)

> **Repository decision.** The next iteration, **Pactum Clearing**, lives in an **independent repository**. It is not mixed into `main` and does not sit alongside `StrawberrySwap`. `Adex90/dex-project` stays frozen at `freeze-boveda-8360044` (commit `8360044116975b96a972aa25e8ad089a0853b810`, migrations `0001`–`0037`).
> The freeze covers the bank only: `strawberryswap/` and its two workflows (`ci.yml`, `deploy-frontend.yml`) continue in this repository.

The reasoning and the three-perimeter boundary are in [`SYSTEM_SPEC.md` §1.3](SYSTEM_SPEC.md#13-theoretical-synthesis-and-three-perimeter-separation-strategic-decision).

## Stage gates

A stage starts only when the one before it has met its exit criterion.

| Stage | Work | Exit criterion |
|---|---|---|
| **0–1. Commercial validation** | Interview 5 to 10 B2B companies. Select **one single** circular settlement asset | Verified demand and real ticket size, before writing code |
| **2. MVP without custom cryptography** | Operate Pactum with already-audited multisig tools, no custom cryptographic code, and signed `JSON` portable reputation receipts | Proposed: real operations settled end to end by validated companies |
| **3. Arbitration and mutualization** | Onboard independent sector arbitrators with `stake`; a physical oracle protocol (inspection and shrinkage); a mutual fund with bilateral admission rules | Proposed: a dispute resolved under the protocol and the fund's rules agreed |
| **4. Selective reactivation of `8360044`** | Extract only the `depositum` core (`ifpe.*_oro`, `SC-POR-v1` / `SC-POR-v1:oro` proofs, `SC_RESERVA_ORO_100` / `SC_LINGOTES_RESPALDO_100` invariants, `SC-ORO-v1`, `X-Document-Digest`, `KYB`) via a regulated partner and several competing vaults. `STP`, `USD` and `pay-spei` stay an optional gateway | Proposed: the open items of `DEPLOYMENT.md` §12.1 closed and the partner contracted |
| **5. Eventual expansion** | Evaluate a standalone license. Keep the `mutuum` compartment (`sofom` / `mercado`) strictly separate | Proposed: a written licensing decision |

The exit criteria marked "Proposed" are suggestions to confirm or replace; only the one for stages 0–1 was decided.

Before writing the Pactum MVP, evaluate risks `P1`–`P5` in [`DEPLOYMENT.md` §12.2](../DEPLOYMENT.md#122-pre-code-risks-for-pactum-clearing-independent-repository).

## What is salvaged from `8360044`

| Salvaged, at Stage 4 | Stays out |
|---|---|
| Allocated gold ledger and its invariants (`ifpe.*_oro`, `SC-ORO-v1`, `SC_RESERVA_ORO_100`, `SC_LINGOTES_RESPALDO_100`) | `sofom` / `SOFOM_MUTUO` (lending) |
| Proof of Reserve (`SC-POR-v1`, `SC-POR-v1:oro`) | `mercado` (synthetic market) |
| `X-Document-Digest` | `STP`, `USD`, `pay-spei` (optional fiat gateway, later) |
| `KYB` (`kyc.empresas_perfil`, `kyc.beneficiarios_controladores`) | Pactum Clearing itself, which is built elsewhere |

Extraction is not a copy: the salvaged parts depend on the rest of the schema (roles, clients, monitoring), so Stage 4 starts by mapping those dependencies.

See [`SYSTEM_SPEC.md`](SYSTEM_SPEC.md) and [`DEPLOYMENT.md` §11–12](../DEPLOYMENT.md#11-compliance-mapping).
