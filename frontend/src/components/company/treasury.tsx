"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { Building2, Check, History, ListChecks, Lock, MailPlus, UserRoundCheck, UserRoundX, Users } from "lucide-react";

import { useStepUp } from "@/components/security/step-up-provider";
import { DataTable, formatDateTime } from "@/components/ui/data";
import { Alert, Badge, Button, Input, cx, type Tone } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type {
  Cliente,
  EstadoPapel,
  OperacionDelegada,
  PapelEnEmpresa,
  PapelPropio,
  RolEmpresa,
  VistaUsuarios,
} from "@/lib/api/types";
import {
  COMPANY_STATE_LABELS,
  ROLES,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  ROLE_RESTRICTIONS,
  ROLE_STATE_LABELS,
  actionLabel,
  checkGrant,
  limitsText,
  grantCheck,
  revokeCheck,
  roleHolder,
  splitRoles,
  treasuryProblem,
} from "@/lib/company";
import { formatMoney } from "@/lib/decimal";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * The treasury roles of a company (persona moral, migration 0036), on
 * /dashboard/treasury.
 *
 * - A company's session (`TreasuryUsers`): once its record is verified, it
 *   invites registered individuals by the email of their own account, as
 *   treasury admin, payments operator or external auditor, and revokes a
 *   role at any time (not its legal representative's: that one changes with
 *   the record). Both need a fresh check (step-up), and revoking asks first.
 * - An individual's session (`CompanyRoles`): the invitations waiting for
 *   them, with Accept (their identity verified first) and Decline, and the
 *   roles they hold or held.
 *
 * Since migration 0037 an active role lets the person act for the company
 * from their own sign-in ("Operate as this company", lib/acting-for.ts), with
 * what the role allows: a treasury admin everything, a payments operator
 * payments and conversions within the limits set when the role was granted, an
 * external auditor reading only. The backend and the database enforce it on
 * every request; these views show each role's badge and what it may do, and
 * the company's log of what each person did for it (`DelegatedActivity`).
 */

const STATE_TONES: Readonly<Record<EstadoPapel, Tone>> = {
  PENDIENTE: "warning",
  ACTIVO: "verified",
  RECHAZADO: "neutral",
  REVOCADO: "neutral",
};

const ROLE_SCOPE =
  t("treasury.each_person_acts_for_your_company");

const ROLE_TONES: Readonly<Record<RolEmpresa, Tone>> = {
  ADMIN_TESORERIA: "accent",
  OPERADOR_PAGOS: "info",
  AUDITOR_EXTERNO: "neutral",
};

/** A treasury role's badge, with what it allows as its title. */
export function RoleBadge({ rol }: { rol: RolEmpresa }) {
  return (
    <span title={ROLE_RESTRICTIONS[rol]} data-testid="role-badge" data-role={rol}>
      <Badge tone={ROLE_TONES[rol]} className="uppercase tracking-[0.08em]">
        {ROLE_LABELS[rol]}
      </Badge>
    </span>
  );
}

function RoleState({ estado }: { estado: EstadoPapel }) {
  return (
    <Badge tone={STATE_TONES[estado]} className="uppercase tracking-[0.08em]">
      {ROLE_STATE_LABELS[estado]}
    </Badge>
  );
}

function RepresentativeBadge() {
  return (
    <Badge tone="accent" className="uppercase tracking-[0.08em]">
      {t("treasury.legal_representative")}
    </Badge>
  );
}

/** "Invited Dec 02, 2026, 10:00 · accepted Dec 03, 2026, 09:12". */
function roleDates(role: Pick<PapelEnEmpresa, "estado" | "otorgado_en" | "respondido_en" | "revocado_en">): string {
  const parts = [t("treasury.invited", { otorgado_en: formatDateTime(role.otorgado_en) })];
  if (role.respondido_en) {
    const when = formatDateTime(role.respondido_en);
    parts.push(role.estado === "RECHAZADO" ? t("treasury.declined_on", { when }) : t("treasury.accepted_on", { when }));
  }
  if (role.revocado_en) parts.push(t("treasury.revoked", { revocado_en: formatDateTime(role.revocado_en) }));
  return parts.join(" · ");
}

function SectionHeader({ icon, title, id, aside }: { icon: ReactNode; title: string; id: string; aside?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
      <div className="flex items-center gap-2">
        <span className="text-synthetic-yellow">{icon}</span>
        <h3 id={id} className="text-sm font-semibold text-ink">
          {title}
        </h3>
      </div>
      {aside}
    </header>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return treasuryProblem(error.code, error.message) ?? describeError(error);
  return describeError(error);
}

// -----------------------------------------------------------------------------
// A company's session
// -----------------------------------------------------------------------------

export function TreasuryUsers({
  token,
  client,
  view,
  onChange,
  onUnauthorized,
  canAdminister = true,
}: {
  token: string;
  client: Cliente;
  view: VistaUsuarios;
  /** Reloads the roles after a change. */
  onChange: () => Promise<void>;
  onUnauthorized: () => void;
  /** The company's own sign-in, or its treasury admin acting for it; otherwise the list is read only. */
  canAdminister?: boolean;
}) {
  const guard = useStepUp();
  const [email, setEmail] = useState("");
  const [rol, setRol] = useState<RolEmpresa | null>(null);
  const [perOperation, setPerOperation] = useState("");
  const [perDay, setPerDay] = useState("");
  const [tried, setTried] = useState(false);
  const [sending, setSending] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);

  const company = view.empresa;
  const verified = company?.estado === "VERIFICADA";
  const { current, past } = splitRoles(view.usuarios);
  const grant = checkGrant(email, rol, { ownEmail: client.email, roles: view.usuarios }, { perOperation, perDay });

  const invite = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    setNotice(null);
    setGrantError(null);
    if (!grant.input) return;
    const input = grant.input;
    setSending(true);
    try {
      await guard(() => api.grantTreasuryRole(token, input), grantCheck(input.email, input.rol));
      setEmail("");
      setRol(null);
      setPerOperation("");
      setPerDay("");
      setTried(false);
      setNotice(
        t("treasury.invitation_sent_accepts_the_role_of", { email: input.email, ROLE_LABELS: ROLE_LABELS[input.rol] }),
      );
      await onChange();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setGrantError(errorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const revoke = async (role: PapelEnEmpresa) => {
    setRevoking(role.id);
    setRowError(null);
    setNotice(null);
    try {
      await guard(() => api.revokeTreasuryRole(token, role.id), revokeCheck(roleHolder(role), role.rol));
      setConfirming(null);
      setNotice(t("treasury.no_longer_has_the_role_of", { role: roleHolder(role), ROLE_LABELS: ROLE_LABELS[role.rol] }));
      await onChange();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setRowError({ id: role.id, message: errorMessage(error) });
    } finally {
      setRevoking(null);
    }
  };

  const shownError = tried ? grant.error : null;

  return (
    <div className="space-y-6" data-testid="treasury-users">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("treasury.business_treasury")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("treasury.treasury_users")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {tx("treasury.who_takes_part_in_s_treasury", { value: company?.razon_social ?? t("treasury.your_company") })}
        </p>
      </div>

      {company ? (
        <dl
          className="grid grid-cols-1 gap-px border-y border-rule bg-rule sm:grid-cols-3"
          data-testid="treasury-company"
          data-status={company.estado}
        >
          <div className="min-w-0 bg-surface px-4 py-3">
            <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{t("treasury.razon_social")}</dt>
            <dd className="mt-1 truncate text-sm font-semibold text-ink">{company.razon_social}</dd>
          </div>
          <div className="min-w-0 bg-surface px-4 py-3">
            <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{t("treasury.rfc")}</dt>
            <dd className="mt-1 font-mono text-sm text-ink">{company.rfc}</dd>
          </div>
          <div className="min-w-0 bg-surface px-4 py-3">
            <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{t("treasury.company_record")}</dt>
            <dd className={cx("mt-1 text-sm font-semibold", verified ? "text-verified" : "text-warning")}>
              {COMPANY_STATE_LABELS[company.estado]}
            </dd>
          </div>
        </dl>
      ) : (
        <Alert tone="info" title={t("treasury.file_your_company_s_record_first")}>
          {tx("treasury.your_treasury_opens_once_your_company", { link: <Link href={ONBOARDING_PATH} className="font-semibold underline underline-offset-4">
            {t("treasury.file_the_record")}
          </Link> })}
        </Alert>
      )}

      {company && !verified ? (
        <Alert tone="info" title={t("treasury.invitations_open_once_your_company_is")}>
          {tx("treasury.our_kyc_desk_reviews_your_company", { link: <Link href={ONBOARDING_PATH} className="font-semibold underline underline-offset-4">
            {t("treasury.see_where_it_stands")}
          </Link> })}
        </Alert>
      ) : null}

      {notice ? <Alert tone="success">{notice}</Alert> : null}

      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
        <section
          aria-labelledby="treasury-roles-title"
          className="min-w-0 bg-surface xl:col-span-2"
          data-testid="treasury-roles"
        >
          <SectionHeader
            icon={<Users className="size-4" aria-hidden />}
            title={t("treasury.people_and_roles")}
            id="treasury-roles-title"
            aside={<span className="text-xs text-muted tabular-nums">{tx("treasury.current", { length: current.length })}</span>}
          />
          {current.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted sm:px-5">{t("treasury.no_one_has_a_role_yet")}</p>
          ) : (
            <ul className="divide-y divide-rule">
              {current.map((role) => (
                <li
                  key={role.id}
                  className="space-y-3 px-4 py-4 sm:px-5"
                  data-testid="treasury-role"
                  data-email={role.persona.email}
                  data-status={role.estado}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <p className="truncate text-sm font-semibold text-ink">{roleHolder(role)}</p>
                      {role.persona.nombre ? <p className="truncate text-xs text-muted">{role.persona.email}</p> : null}
                      <p className="text-xs text-ink-2">{ROLE_RESTRICTIONS[role.rol]}</p>
                      {limitsText(role) ? (
                        <p className="text-xs text-ink-2 tabular-nums" data-testid="treasury-role-limits">
                          {tx("treasury.limits", { role: limitsText(role) })}
                        </p>
                      ) : null}
                      <p className="text-[11px] text-muted">{roleDates(role)}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <RoleBadge rol={role.rol} />
                      {role.es_representante ? <RepresentativeBadge /> : null}
                      <RoleState estado={role.estado} />
                    </div>
                  </div>
                  {!canAdminister ? null : role.es_representante ? (
                    <p className="text-xs text-muted">
                      {t("treasury.your_legal_representative_s_role_changes")}
                    </p>
                  ) : confirming === role.id ? (
                    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("treasury.confirm_revoking")}>
                      <p className="text-xs text-ink-2">
                        {tx("treasury.revoke_s_role_they_would_need", { role: roleHolder(role) })}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        loading={revoking === role.id}
                        onClick={() => void revoke(role)}
                        data-testid="treasury-revoke-confirm"
                      >
                        {t("treasury.revoke")}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                        {t("treasury.keep")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setConfirming(role.id);
                        setRowError(null);
                      }}
                      data-testid="treasury-revoke"
                    >
                      {role.estado === "PENDIENTE" ? t("treasury.withdraw_invitation") : t("treasury.revoke_role")}
                    </Button>
                  )}
                  {rowError?.id === role.id ? <Alert tone="error">{rowError.message}</Alert> : null}
                </li>
              ))}
            </ul>
          )}
          <RoleHistory
            roles={past.map((r) => ({
              id: r.id,
              who: roleHolder(r),
              rol: r.rol,
              estado: r.estado,
              detail: roleDates(r),
            }))}
          />
        </section>

        {canAdminister ? (
        <section
          aria-labelledby="treasury-invite-title"
          className="min-w-0 bg-surface"
          data-testid="treasury-invite"
        >
          <SectionHeader
            icon={<MailPlus className="size-4" aria-hidden />}
            title={t("treasury.invite_someone")}
            id="treasury-invite-title"
          />
          <form onSubmit={invite} className="space-y-4 px-4 py-5 sm:px-5" noValidate>
            <div className="space-y-1.5">
              <label htmlFor="treasury-email" className="block text-xs font-medium text-ink-2">
                {t("treasury.email_of_their_account")}
              </label>
              <Input
                id="treasury-email"
                type="email"
                autoComplete="off"
                spellCheck={false}
                value={email}
                disabled={!verified}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setGrantError(null);
                }}
                invalid={Boolean(shownError)}
                aria-describedby="treasury-email-hint"
              />
              <p id="treasury-email-hint" className="text-xs text-muted">
                {t("treasury.they_need_their_own_individual_account")}
              </p>
            </div>
            <fieldset className="space-y-2" disabled={!verified}>
              <legend className="mb-1 text-xs font-medium text-ink-2">{t("treasury.role")}</legend>
              {ROLES.map((value) => (
                <label
                  key={value}
                  className={cx(
                    "flex cursor-pointer gap-3 border px-3 py-2.5 transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-synthetic-yellow",
                    rol === value
                      ? "border-synthetic-yellow bg-synthetic-yellow/10"
                      : "border-border hover:bg-surface-2",
                    !verified && "cursor-not-allowed opacity-60",
                  )}
                >
                  <input
                    type="radio"
                    name="treasury-role"
                    value={value}
                    checked={rol === value}
                    onChange={() => {
                      setRol(value);
                      setGrantError(null);
                    }}
                    className="mt-1 accent-synthetic-yellow"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-ink">{ROLE_LABELS[value]}</span>
                    <span className="block text-xs text-muted">{ROLE_DESCRIPTIONS[value]}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {rol === "OPERADOR_PAGOS" ? (
              <fieldset className="grid grid-cols-2 gap-3" disabled={!verified} data-testid="treasury-limits">
                <legend className="col-span-2 mb-1 text-xs font-medium text-ink-2">{t("treasury.payment_limits_mxn")}</legend>
                <div className="space-y-1.5">
                  <label htmlFor="treasury-limit-operation" className="block text-xs text-muted">
                    {t("treasury.per_operation")}
                  </label>
                  <Input
                    id="treasury-limit-operation"
                    inputMode="decimal"
                    value={perOperation}
                    onChange={(e) => setPerOperation(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="treasury-limit-day" className="block text-xs text-muted">
                    {t("treasury.per_day")}
                  </label>
                  <Input id="treasury-limit-day" inputMode="decimal" value={perDay} onChange={(e) => setPerDay(e.target.value)} />
                </div>
                <p className="col-span-2 text-xs text-muted">
                  {t("treasury.they_never_change_to_set_others")}
                </p>
              </fieldset>
            ) : null}
            {shownError || grantError ? <Alert tone="error">{grantError ?? shownError}</Alert> : null}
            <Button
              type="submit"
              className="w-full"
              loading={sending}
              disabled={!verified}
              data-testid="treasury-invite-submit"
            >
              <MailPlus className="size-4" aria-hidden />
              {t("treasury.send_invitation")}
            </Button>
            <p className="text-xs leading-relaxed text-muted">{ROLE_SCOPE}</p>
          </form>
        </section>
        ) : (
          <p className="border border-border bg-surface px-4 py-5 text-xs leading-relaxed text-muted sm:px-5" data-testid="treasury-read-only">
            {t("treasury.your_role_does_not_change_who")}
          </p>
        )}
      </div>
    </div>
  );
}

/** What each person did for the company from their own sign-in (GET /empresa/operaciones). */
export function DelegatedActivity({ operations }: { operations: readonly OperacionDelegada[] }) {
  return (
    <section aria-labelledby="delegated-activity-title" className="min-w-0 bg-surface" data-testid="delegated-activity">
      <SectionHeader
        icon={<ListChecks className="size-4" aria-hidden />}
        title={t("treasury.delegated_activity")}
        id="delegated-activity-title"
        aside={<span className="text-xs text-muted tabular-nums">{tx("treasury.recent", { length: operations.length })}</span>}
      />
      <DataTable
        caption={t("treasury.delegated_activity")}
        rows={operations}
        rowKey={(o) => String(o.id)}
        rowProps={() => ({ "data-testid": "delegated-operation" })}
        minWidth="40rem"
        empty={<p className="px-4 py-8 text-center text-sm text-muted sm:px-5">{t("treasury.no_one_has_acted_for_the")}</p>}
        columns={[
          { key: "date", header: t("account.ledger.date"), width: "12rem", cell: (o) => <span className="tabular-nums">{formatDateTime(o.creado_en)}</span> },
          {
            key: "concept",
            header: t("account.ledger.concept"),
            stack: "primary",
            cell: (o) => (
              <span className="block min-w-0">
                <span className="block font-medium text-ink">{actionLabel(o.accion)}</span>
                <span className="block truncate text-xs text-muted">{o.persona_nombre || o.persona_email}</span>
              </span>
            ),
          },
          {
            key: "amount",
            header: t("account.ledger.amount"),
            unit: "MXN",
            width: "10rem",
            numeric: true,
            stack: "amount",
            cell: (o) => (o.monto_mxn ? <span className="font-semibold text-ink">{formatMoney(o.monto_mxn)}</span> : null),
          },
          { key: "role", header: t("treasury.role"), width: "11rem", cell: (o) => <RoleBadge rol={o.rol} /> },
        ]}
      />
    </section>
  );
}

// -----------------------------------------------------------------------------
// An individual's session
// -----------------------------------------------------------------------------

export function CompanyRoles({
  token,
  client,
  kycLocked,
  view,
  onChange,
  onUnauthorized,
  onActAs,
}: {
  token: string;
  client: Cliente;
  /** Their own identity is not verified yet: accepting waits for it. */
  kycLocked: boolean;
  view: VistaUsuarios;
  onChange: () => Promise<void>;
  onUnauthorized: () => void;
  /** Starts acting for the company of an active role (lib/acting-for.ts). */
  onActAs: (role: PapelPropio) => void;
}) {
  const [busy, setBusy] = useState<{ id: string; accept: boolean } | null>(null);
  const [declining, setDeclining] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const invitations = view.papeles.filter((p) => p.estado === "PENDIENTE");
  const active = view.papeles.filter((p) => p.estado === "ACTIVO");
  const past = view.papeles.filter((p) => p.estado === "RECHAZADO" || p.estado === "REVOCADO");

  const answer = async (role: PapelPropio, accept: boolean) => {
    setBusy({ id: role.id, accept });
    setRowError(null);
    setNotice(null);
    try {
      await api.answerTreasuryRole(token, role.id, accept);
      setDeclining(null);
      setNotice(
        accept
          ? t("treasury.you_accepted_the_role_of_at", { ROLE_LABELS: ROLE_LABELS[role.rol], razon_social: role.empresa.razon_social })
          : t("treasury.you_declined_the_role_at", { razon_social: role.empresa.razon_social }),
      );
      await onChange();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) {
        onUnauthorized();
        return;
      }
      setRowError({ id: role.id, message: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6" data-testid="company-roles">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">{t("treasury.business_treasury")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("treasury.company_roles")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {tx("treasury.companies_that_invited_you_to_take", { email: <span className="break-all text-ink-2">{client.email}</span> })}
        </p>
      </div>

      {notice ? <Alert tone="success">{notice}</Alert> : null}

      <section
        aria-labelledby="company-invitations-title"
        className="min-w-0 bg-surface"
        data-testid="company-invitations"
      >
        <SectionHeader
          icon={<MailPlus className="size-4" aria-hidden />}
          title={t("treasury.invitations")}
          id="company-invitations-title"
          aside={<span className="text-xs text-muted tabular-nums">{tx("treasury.waiting", { length: invitations.length })}</span>}
        />
        {invitations.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted sm:px-5">{t("treasury.no_invitations_are_waiting_for_you")}</p>
        ) : (
          <ul className="divide-y divide-rule">
            {invitations.map((role) => (
              <li
                key={role.id}
                className="space-y-3 px-4 py-4 sm:px-5"
                data-testid="company-invitation"
                data-rfc={role.empresa.rfc}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <p className="truncate text-sm font-semibold text-ink">{role.empresa.razon_social}</p>
                    <p className="font-mono text-xs text-muted">{role.empresa.rfc}</p>
                    <p className="text-xs text-ink-2">
                      {ROLE_LABELS[role.rol]} · {ROLE_DESCRIPTIONS[role.rol]}
                    </p>
                    <p className="text-[11px] text-muted">{tx("treasury.invited", { otorgado_en: formatDateTime(role.otorgado_en) })}</p>
                  </div>
                  {role.es_representante ? <RepresentativeBadge /> : null}
                </div>
                {role.es_representante ? (
                  <p className="text-xs leading-relaxed text-ink-2">
                    {t("treasury.the_company_named_you_its_legal")}
                  </p>
                ) : null}
                {kycLocked ? (
                  <p
                    className="flex items-start gap-1.5 text-xs leading-relaxed text-muted"
                    id={`invitation-${role.id}-lock`}
                  >
                    <Lock className="mt-0.5 size-3 shrink-0" aria-hidden />
                    <span>
                      {tx("treasury.accepting_needs_your_identity_verified", { link: <Link href={ONBOARDING_PATH} className="font-medium text-accent underline underline-offset-2">
                        {t("treasury.verify_your_identity")}
                      </Link> })}
                    </span>
                  </p>
                ) : null}
                {declining === role.id ? (
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("treasury.confirm_declining")}>
                    <p className="text-xs text-ink-2">{t("treasury.decline_it_the_company_would_have")}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      loading={busy?.id === role.id && !busy.accept}
                      onClick={() => void answer(role, false)}
                      data-testid="company-invitation-decline-confirm"
                    >
                      {t("treasury.decline")}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setDeclining(null)}>
                      {t("treasury.keep_it")}
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={kycLocked || busy !== null}
                      loading={busy?.id === role.id && busy.accept}
                      aria-describedby={kycLocked ? `invitation-${role.id}-lock` : undefined}
                      onClick={() => void answer(role, true)}
                      data-testid="company-invitation-accept"
                    >
                      <UserRoundCheck className="size-4" aria-hidden />
                      {t("treasury.accept")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={busy !== null}
                      onClick={() => {
                        setDeclining(role.id);
                        setRowError(null);
                      }}
                      data-testid="company-invitation-decline"
                    >
                      <UserRoundX className="size-4" aria-hidden />
                      {t("treasury.decline")}
                    </Button>
                  </div>
                )}
                {rowError?.id === role.id ? <Alert tone="error">{rowError.message}</Alert> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        aria-labelledby="company-active-title"
        className="min-w-0 bg-surface"
        data-testid="company-active-roles"
      >
        <SectionHeader icon={<Check className="size-4" aria-hidden />} title={t("treasury.your_roles")} id="company-active-title" />
        {active.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted sm:px-5">{t("treasury.you_hold_no_role_in_a")}</p>
        ) : (
          <ul className="divide-y divide-rule">
            {active.map((role) => (
              <li
                key={role.id}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-4 sm:px-5"
                data-testid="company-active-role"
              >
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-semibold text-ink">{role.empresa.razon_social}</p>
                  <p className="text-xs text-ink-2">{ROLE_RESTRICTIONS[role.rol]}</p>
                  {limitsText(role) ? <p className="text-xs text-ink-2 tabular-nums">{tx("treasury.limits", { role: limitsText(role) })}</p> : null}
                  <p className="text-[11px] text-muted">{roleDates(role)}</p>
                </div>
                <div className="flex flex-col items-end gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <RoleBadge rol={role.rol} />
                    {role.es_representante ? <RepresentativeBadge /> : null}
                    <RoleState estado={role.estado} />
                  </div>
                  <Button type="button" size="sm" onClick={() => onActAs(role)} data-testid="company-act-as">
                    <Building2 className="size-4" aria-hidden />
                    {t("treasury.operate_as_this_company")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted sm:px-5">
          {t("treasury.with_an_active_role_you_act")}
        </p>
        <RoleHistory
          roles={past.map((r) => ({
            id: r.id,
            who: r.empresa.razon_social,
            rol: r.rol,
            estado: r.estado,
            detail: roleDates(r),
          }))}
        />
      </section>
    </div>
  );
}

/** Declined and revoked roles, folded away. */
function RoleHistory({
  roles,
}: {
  roles: readonly { id: string; who: string; rol: RolEmpresa; estado: EstadoPapel; detail: string }[];
}) {
  if (roles.length === 0) return null;
  return (
    <details className="group border-t border-border" data-testid="role-history">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-xs font-medium text-ink-2 select-none sm:px-5">
        <History className="size-3.5" aria-hidden />
        {tx("treasury.history", { length: roles.length })}
      </summary>
      <ul className="divide-y divide-rule border-t border-rule">
        {roles.map((r) => (
          <li key={r.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 sm:px-5">
            <div className="min-w-0 space-y-0.5">
              <p className="truncate text-sm text-ink-2">{r.who}</p>
              <p className="text-xs text-muted">
                {ROLE_LABELS[r.rol]} · {r.detail}
              </p>
            </div>
            <RoleState estado={r.estado} />
          </li>
        ))}
      </ul>
    </details>
  );
}
