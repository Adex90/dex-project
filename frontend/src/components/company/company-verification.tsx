"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Check,
  FilePenLine,
  Hourglass,
  RefreshCw,
  Send,
  ShieldCheck,
  UserRoundX,
  XCircle,
} from "lucide-react";

import { FormField, OkNote } from "@/components/onboarding/parts";
import { formatDate, formatDateTime } from "@/components/ui/data";
import { Alert, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { Cliente, ExpedienteEmpresa, VistaEmpresa } from "@/lib/api/types";
import {
  COMPANY_FIELDS,
  COMPANY_INPUT_IDS,
  COMPANY_LABELS,
  COMPANY_STATE_LABELS,
  EMPTY_COMPANY_DRAFT,
  NOTARY_STATES,
  TREASURY_PATH,
  checkCompanyDraft,
  companyDraftFrom,
  companyProblem,
  companyStage,
  companyWarningInEnglish,
  rfcMatchesIncorporation,
  sameAsRecord,
  validateCompanyRfc,
  type CompanyDraft,
  type CompanyField,
  type CompanyProblem,
  type CompanyStage,
} from "@/lib/company";
import { cleanIdInput, describeKycMessage, todayInMexicoCity } from "@/lib/kyc";

/*
 * A company's verification (persona moral, migration 0036), on
 * /dashboard/verify: where its record stands, in three steps, and the record.
 *
 * 1. The record: razón social and RFC, the acta constitutiva (deed number,
 *    notary and the notary's state), the folio mercantil, and the legal
 *    representative: the email of their own individual account and their
 *    power of attorney. POST /kyc/empresa files it; a correction files it
 *    again, as a new submission.
 * 2. The representative accepts the role from their own account, where the
 *    invitation waits for them (their own identity verified first).
 * 3. Our KYC desk reviews the record. Verified unlocks the company's vault
 *    (the dashboard reloads its summary); not approved comes with the
 *    reason, and the company corrects the record.
 *
 * While the record waits on the representative or the desk, the page asks
 * for news every 15 s while it is visible, and on returning to it.
 */

const POLL_MS = 15_000;

const STEPS: readonly { key: "record" | "representative" | "review"; label: string }[] = [
  { key: "record", label: "Company record" },
  { key: "representative", label: "Representative" },
  { key: "review", label: "KYC review" },
];

/** How far the record got: steps before this index are done. */
const STAGE_INDEX: Readonly<Record<CompanyStage, number>> = {
  file: 0,
  representative: 1,
  declined: 1,
  review: 2,
  rejected: 2,
  verified: 3,
};

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function CompanyVerification({
  token,
  client,
  onVerified,
  onStageChange,
  onUnauthorized,
}: {
  token: string;
  client: Cliente | null;
  /** The record was verified while this page was open: the dashboard reloads its summary. */
  onVerified: () => void;
  /** Where the record stands, each time it changes (filed, accepted, ruled on): what depends on it reloads. */
  onStageChange?: (stage: CompanyStage | null) => void;
  onUnauthorized: () => void;
}) {
  const [view, setView] = useState<VistaEmpresa | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<CompanyDraft>(EMPTY_COMPANY_DRAFT);
  const [touched, setTouched] = useState<ReadonlySet<CompanyField>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<CompanyProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const prefilled = useRef(false);
  const unlocked = useRef(false);
  const statusRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<VistaEmpresa | null> => {
      try {
        const fresh = await api.companyFile(token, signal);
        setView(fresh);
        setLoadError(null);
        setLastChecked(new Date());
        return fresh;
      } catch (error) {
        if (isAbort(error)) return null;
        if (error instanceof ApiError && error.isUnauthorized) {
          onUnauthorized();
          return null;
        }
        setLoadError(describeError(error));
        return null;
      }
    },
    [token, onUnauthorized],
  );

  // First load: nothing filed yet opens the form.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then((fresh) => {
      if (!fresh) return;
      if (fresh.expediente) {
        prefilled.current = true;
        setDraft(companyDraftFrom(fresh.expediente, null));
      } else {
        setEditing(true);
      }
    });
    return () => controller.abort();
  }, [load]);

  // An empty form starts from the account's legal name and RFC, once.
  useEffect(() => {
    if (prefilled.current || !client || !view || view.expediente) return;
    prefilled.current = true;
    setDraft((d) => companyDraftFrom(null, { nombre: d.razonSocial || client.nombre, rfc: d.rfc || client.rfc }));
  }, [client, view]);

  const stage = view ? companyStage(view) : null;

  useEffect(() => {
    onStageChange?.(stage);
  }, [stage, onStageChange]);

  // Verified while open: the dashboard reloads its summary once, which unlocks the vault everywhere.
  useEffect(() => {
    if (stage !== "verified" || unlocked.current || client?.estatus_kyc === "VERIFICADO") return;
    unlocked.current = true;
    onVerified();
  }, [stage, client?.estatus_kyc, onVerified]);

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      await load();
    } finally {
      setChecking(false);
    }
  }, [load]);

  const polling = !editing && (stage === "representative" || stage === "review");
  useEffect(() => {
    if (!polling) return;
    const tick = () => {
      if (document.visibilityState === "visible") void checkNow();
    };
    const id = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [polling, checkNow]);

  const today = useMemo(() => todayInMexicoCity(), []);
  const check = useMemo(() => checkCompanyDraft(draft, today, client?.email), [draft, today, client?.email]);

  const set = (field: CompanyField, value: string) => {
    setDraft((d) => ({ ...d, [field]: value }));
    setNotice(null);
    setProblem((p) => (p?.field === field ? null : p));
  };
  const touch = (field: CompanyField) => setTouched((t) => (t.has(field) ? t : new Set(t).add(field)));
  const errorFor = (field: CompanyField): string | undefined =>
    (problem?.field === field ? problem.message : undefined) ??
    (submitted || touched.has(field) ? check.errors[field] : undefined);

  const startEditing = (focus?: CompanyField) => {
    if (view?.expediente) setDraft(companyDraftFrom(view.expediente, null));
    setEditing(true);
    setSubmitted(false);
    setTouched(new Set());
    setProblem(null);
    setNotice(null);
    requestAnimationFrame(() => document.getElementById(COMPANY_INPUT_IDS[focus ?? "razonSocial"])?.focus());
  };

  const cancelEditing = () => {
    setEditing(false);
    setProblem(null);
    requestAnimationFrame(() => statusRef.current?.focus());
  };

  /** Files the record: the draft, or (`again`) the record on file, which invites its representative again. */
  const file = async (again = false) => {
    const input =
      again && view?.expediente ? checkCompanyDraft(companyDraftFrom(view.expediente, null), today).input : check.input;
    if (!input) return;
    setSaving(true);
    setProblem(null);
    setNotice(null);
    try {
      const saved = await api.companySave(token, input);
      setView(saved);
      setDraft(companyDraftFrom(saved.expediente, null));
      setEditing(false);
      setSubmitted(false);
      setTouched(new Set());
      const filed = saved.expediente;
      setNotice(
        filed && companyStage(saved) === "representative"
          ? `Record filed. ${filed.representante.email} accepts the representation from their own account: let them know it is waiting for them.`
          : "Record filed. Our KYC desk will review it.",
      );
      requestAnimationFrame(() => statusRef.current?.focus());
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.isUnauthorized) {
          onUnauthorized();
          return;
        }
        const found = companyProblem(error.code, error.message);
        if (found) {
          setProblem(found);
          if (found.reload) {
            setEditing(false);
            await load();
          } else if (found.field) {
            if (!editing) setEditing(true);
            const id = COMPANY_INPUT_IDS[found.field];
            requestAnimationFrame(() => document.getElementById(id)?.focus());
          }
          return;
        }
      }
      setProblem({ message: describeError(error), field: null, reload: false });
    } finally {
      setSaving(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!check.input) {
      const first = COMPANY_FIELDS.find((f) => check.errors[f]);
      if (first) document.getElementById(COMPANY_INPUT_IDS[first])?.focus();
      return;
    }
    void file();
  };

  if (!view) {
    return loadError ? (
      <Alert tone="error" title="Could not load your company's record">
        <p>{loadError}</p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="mt-2"
          onClick={() => void checkNow()}
          loading={checking}
        >
          Retry
        </Button>
      </Alert>
    ) : (
      <div className="space-y-4" role="status" aria-busy="true">
        <span className="sr-only">Loading your company&apos;s record…</span>
        <Skeleton className="h-2 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  const record = view.expediente;
  const current = stage ?? "file";
  const index = STAGE_INDEX[current];
  const warnings = view.advertencias.map(companyWarningInEnglish);
  const unchanged = sameAsRecord(draft, record, today);

  return (
    <div className="space-y-6" data-testid="company-verification" data-stage={current}>
      <CompanySteps index={index} stage={current} />
      {loadError ? <Alert tone="warning">Could not refresh your record: {loadError}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {problem && !problem.field ? <Alert tone="error">{problem.message}</Alert> : null}

      {record && !editing ? (
        <section
          aria-labelledby="company-status-title"
          data-testid="company-status"
          className="space-y-5 border border-border bg-surface p-5 sm:p-7"
        >
          <StageSummary
            stage={current}
            record={record}
            headingRef={statusRef}
            polling={polling ? { checking, lastChecked, onCheckNow: () => void checkNow() } : null}
          />
          {warnings.length > 0 && current !== "verified" ? (
            <Alert tone="warning" title="Our KYC desk will look at this">
              <ul className="list-disc space-y-0.5 pl-4">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          <div className="flex flex-wrap gap-3">
            {current === "declined" ? (
              <>
                <Button type="button" onClick={() => void file(true)} loading={saving} data-testid="company-reinvite">
                  <Send className="size-4" aria-hidden />
                  Invite {record.representante.email} again
                </Button>
                <Button type="button" variant="secondary" onClick={() => startEditing("representanteEmail")}>
                  Name another representative
                </Button>
              </>
            ) : null}
            {current === "verified" ? (
              <Link
                href={TREASURY_PATH}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-accent px-4 text-sm font-medium text-accent-ink shadow-sm transition hover:brightness-110 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none"
              >
                Set up your treasury users
                <ArrowRight className="size-4" aria-hidden />
              </Link>
            ) : (
              <Button
                type="button"
                variant={current === "rejected" ? "primary" : "secondary"}
                onClick={() => startEditing()}
                data-testid="company-edit"
              >
                <FilePenLine className="size-4" aria-hidden />
                {current === "rejected" ? "Correct the record" : "Edit the record"}
              </Button>
            )}
          </div>
          <RecordDetails record={record} />
        </section>
      ) : (
        <section
          aria-labelledby="company-form-title"
          data-testid="company-form"
          className="space-y-6 border border-border bg-surface p-5 sm:p-7"
        >
          <div className="space-y-1.5">
            <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
              {record ? "Correct your record" : "Step 1 of 3"}
            </p>
            <h2 id="company-form-title" className="text-xl font-semibold tracking-tight text-ink">
              Your company&apos;s record
            </h2>
            <p className="text-sm text-muted">
              Exactly as on the acta constitutiva and the power of attorney. Keep both deeds at hand.
            </p>
          </div>
          {record && current !== "rejected" ? (
            <Alert tone="info">
              Filing a correction sends the record back to our KYC desk as a new submission
              {current === "review" ? ", and the review in progress no longer applies" : ""}.
            </Alert>
          ) : null}
          {record?.motivo_rechazo ? (
            <Alert tone="error" title="Why it was not approved">
              {describeKycMessage(record.motivo_rechazo)}
            </Alert>
          ) : null}
          <CompanyForm
            draft={draft}
            check={check}
            errorFor={errorFor}
            set={set}
            touch={touch}
            submitted={submitted}
            onSubmit={onSubmit}
            saving={saving}
            submitLabel={record ? "File the corrected record" : "File the record"}
            unchanged={record !== null && unchanged && (current === "representative" || current === "review")}
            onCancel={record ? cancelEditing : null}
          />
        </section>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
// The three steps
// -----------------------------------------------------------------------------

function CompanySteps({ index, stage }: { index: number; stage: CompanyStage }) {
  return (
    <nav aria-label="Company verification steps" data-testid="company-steps">
      <ol className="grid grid-cols-3 gap-1.5">
        {STEPS.map(({ key, label }, i) => {
          const done = i < index;
          const isCurrent = i === index;
          const failed = isCurrent && ((stage === "declined" && key === "representative") || stage === "rejected");
          return (
            <li key={key} aria-current={isCurrent ? "step" : undefined} className="min-w-0">
              <span
                aria-hidden
                className={cx(
                  "block h-1.5 w-full transition-colors",
                  failed ? "bg-danger" : done || isCurrent ? "bg-synthetic-yellow" : "bg-surface-2",
                )}
              />
              <span className="mt-2 flex min-w-0 items-baseline gap-1.5">
                <span
                  aria-hidden
                  className={cx(
                    "font-mono text-[11px] font-semibold tabular-nums",
                    done || isCurrent ? "text-synthetic-yellow" : "text-muted",
                  )}
                >
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span
                  className={cx(
                    "truncate text-[10px] font-semibold tracking-[0.16em] uppercase",
                    isCurrent ? "text-ink" : done ? "text-ink-2" : "text-muted",
                  )}
                >
                  {label}
                  <span className="sr-only">{isCurrent ? " (current step)" : done ? " (completed)" : ""}</span>
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// -----------------------------------------------------------------------------
// Where the record stands
// -----------------------------------------------------------------------------

function StageSummary({
  stage,
  record,
  headingRef,
  polling,
}: {
  stage: CompanyStage;
  record: ExpedienteEmpresa;
  headingRef: Ref<HTMLHeadingElement>;
  polling: { checking: boolean; lastChecked: Date | null; onCheckNow: () => void } | null;
}) {
  const rep = record.representante;
  const copy: Record<Exclude<CompanyStage, "file">, { icon: ReactNode; title: string; body: ReactNode }> = {
    representative: {
      icon: <Hourglass className="size-5" aria-hidden />,
      title: "Waiting for your legal representative",
      body: (
        <>
          We asked <span className="font-medium break-all text-ink">{rep.email}</span> to accept the representation.
          They sign in to their own account, where the invitation waits for them, and accept it there; their own
          identity must be verified first. Let them know.
        </>
      ),
    },
    declined: {
      icon: <UserRoundX className="size-5" aria-hidden />,
      title: "Your legal representative declined",
      body: (
        <>
          <span className="font-medium break-all text-ink">{rep.email}</span> declined the representation. Invite them
          again with the same record, or name another representative.
        </>
      ),
    },
    review: {
      icon: <Hourglass className="size-5" aria-hidden />,
      title: "Our KYC desk is reviewing your record",
      body: (
        <>
          {rep.nombre ?? rep.email} accepted the representation. Deposits, transfers and investments unlock as soon as
          the record is verified; this page updates on its own.
        </>
      ),
    },
    verified: {
      icon: <ShieldCheck className="size-5" aria-hidden />,
      title: "Your company is verified",
      body: (
        <>Your vault is unlocked. To change the legal representative from now on, use Treasury; for the rest of the record, contact our KYC desk.</>
      ),
    },
    rejected: {
      icon: <XCircle className="size-5" aria-hidden />,
      title: "Your record was not approved",
      body: record.motivo_rechazo ? (
        <>
          <span className="font-semibold">Reason:</span> {describeKycMessage(record.motivo_rechazo)} Correct the record
          and file it again.
        </>
      ) : (
        "Correct the record and file it again."
      ),
    },
  };
  const { icon, title, body } = copy[stage === "file" ? "representative" : stage];
  const tone =
    stage === "verified"
      ? "bg-verified/15 text-verified"
      : stage === "rejected" || stage === "declined"
        ? "bg-danger/15 text-danger"
        : "bg-synthetic-yellow/15 text-synthetic-yellow";
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <div className={cx("flex size-10 shrink-0 items-center justify-center", tone)}>{icon}</div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          {COMPANY_STATE_LABELS[record.estado]}
          {record.revisado_en
            ? ` · ${formatDateTime(record.revisado_en)}`
            : ` · filed ${formatDateTime(record.enviado_en)}`}
        </p>
        <h2
          id="company-status-title"
          ref={headingRef}
          tabIndex={-1}
          className="text-xl font-semibold tracking-tight text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
        >
          {title}
        </h2>
        <p className="text-sm leading-relaxed text-ink-2" data-testid="company-status-body">
          {body}
        </p>
        {polling ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted" aria-live="polite">
            <span>
              {polling.lastChecked
                ? `Checked ${polling.lastChecked.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
                : null}
            </span>
            <button
              type="button"
              onClick={polling.onCheckNow}
              disabled={polling.checking}
              className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline disabled:opacity-50"
            >
              <RefreshCw className={cx("size-3", polling.checking && "animate-spin")} aria-hidden />
              Check now
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** The record as filed. */
function RecordDetails({ record }: { record: ExpedienteEmpresa }) {
  const rep = record.representante;
  const rows: readonly (readonly [string, ReactNode, string?])[] = [
    [COMPANY_LABELS.razonSocial, record.razon_social],
    [
      COMPANY_LABELS.rfc,
      <span key="rfc" className="font-mono">
        {record.rfc}
      </span>,
      "rfc",
    ],
    [COMPANY_LABELS.fechaConstitucion, formatDate(record.fecha_constitucion)],
    [
      "Acta constitutiva",
      `Deed ${record.acta.numero_escritura} · Notary ${record.acta.fedatario_numero}, ${record.acta.fedatario_nombre} (${record.acta.entidad})`,
    ],
    [
      COMPANY_LABELS.folioMercantil,
      <span key="folio" className="font-mono">
        {record.folio_mercantil}
      </span>,
    ],
    [
      "Legal representative",
      <>
        {rep.nombre ? `${rep.nombre} · ` : null}
        <span className="break-all">{rep.email}</span>
        {rep.aceptacion === "ACTIVO" ? (
          <span className="ml-1.5 inline-flex items-center gap-0.5 text-xs font-semibold text-verified">
            <Check className="size-3" aria-hidden />
            Accepted
          </span>
        ) : null}
      </>,
      "representative",
    ],
    ["Power of attorney", `Deed ${rep.poder_numero_escritura} · ${formatDate(rep.poder_fecha)}`],
  ];
  return (
    <dl className="grid grid-cols-1 gap-px bg-border ring-1 ring-border sm:grid-cols-2" data-testid="company-record">
      {rows.map(([label, value, testid]) => (
        <div key={label} className="min-w-0 bg-surface-2 px-4 py-3">
          <dt className="text-[11px] font-medium tracking-[0.16em] text-muted uppercase">{label}</dt>
          <dd className="mt-1 text-sm text-ink" data-testid={testid ? `company-record-${testid}` : undefined}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// -----------------------------------------------------------------------------
// The form
// -----------------------------------------------------------------------------

function CompanyForm({
  draft,
  check,
  errorFor,
  set,
  touch,
  submitted,
  onSubmit,
  saving,
  submitLabel,
  unchanged,
  onCancel,
}: {
  draft: CompanyDraft;
  check: ReturnType<typeof checkCompanyDraft>;
  errorFor: (field: CompanyField) => string | undefined;
  set: (field: CompanyField, value: string) => void;
  touch: (field: CompanyField) => void;
  submitted: boolean;
  onSubmit: (event: FormEvent) => void;
  saving: boolean;
  submitLabel: string;
  /** The draft is the record on file: filing it changes nothing. */
  unchanged: boolean;
  onCancel: (() => void) | null;
}) {
  const field = (
    name: CompanyField,
    extra: Omit<Parameters<typeof FormField>[0], "id" | "label" | "value" | "onChange" | "onBlur" | "error"> & {
      clean?: (value: string) => string;
    } = {},
  ) => {
    const { clean, ...rest } = extra;
    return (
      <FormField
        id={COMPANY_INPUT_IDS[name]}
        label={COMPANY_LABELS[name]}
        value={draft[name]}
        onChange={(e) => set(name, clean ? clean(e.target.value) : e.target.value)}
        onBlur={() => touch(name)}
        error={errorFor(name)}
        {...rest}
      />
    );
  };
  const rfc = validateCompanyRfc(draft.rfc);
  const summary = submitted ? COMPANY_FIELDS.filter((f) => errorFor(f)) : [];

  return (
    <form onSubmit={onSubmit} className="space-y-6" noValidate>
      {summary.length > 0 ? (
        <Alert tone="error" title={summary.length === 1 ? "Check 1 field" : `Check ${summary.length} fields`}>
          <ul className="list-disc space-y-0.5 pl-4">
            {summary.map((f) => (
              <li key={f}>
                <a
                  href={`#${COMPANY_INPUT_IDS[f]}`}
                  className="underline underline-offset-2"
                  onClick={(e) => {
                    e.preventDefault();
                    document.getElementById(COMPANY_INPUT_IDS[f])?.focus();
                  }}
                >
                  {COMPANY_LABELS[f]}: {errorFor(f)}
                </a>
              </li>
            ))}
          </ul>
        </Alert>
      ) : null}

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">The company</legend>
        {field("razonSocial", {
          autoComplete: "organization",
          hint: "The legal name, including its type (S.A. de C.V., S.A.P.I., S.C.…).",
        })}
        <div className="grid gap-4 sm:grid-cols-2">
          {field("rfc", {
            clean: (v) => cleanIdInput(v).slice(0, 12),
            autoComplete: "off",
            autoCapitalize: "characters",
            spellCheck: false,
            inputClassName: "font-mono tracking-wide uppercase",
            placeholder: "12 characters",
            note:
              rfc.ok && !errorFor("rfc") ? (
                <OkNote>
                  Check digit OK
                  {rfcMatchesIncorporation(rfc.value, draft.fechaConstitucion)
                    ? " · matches the incorporation date"
                    : ""}
                </OkNote>
              ) : null,
          })}
          {field("fechaConstitucion", { type: "date", max: todayInMexicoCity(), min: "1900-01-01" })}
        </div>
        {check.warnings.length > 0 ? (
          <Alert tone="warning" title="Please double-check">
            <ul className="list-disc space-y-0.5 pl-4">
              {check.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">Acta constitutiva</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("actaNumero", {
            autoComplete: "off",
            spellCheck: false,
            inputClassName: "font-mono",
            hint: "The public deed's number.",
          })}
          {field("fedatarioNumero", {
            autoComplete: "off",
            spellCheck: false,
            inputClassName: "font-mono",
            hint: "The notary's or commercial notary's number.",
          })}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("fedatarioNombre", { autoComplete: "off" })}
          {field("entidad", {
            autoComplete: "off",
            list: "company-notary-states",
            hint: "Where the notary practices.",
          })}
        </div>
        <datalist id="company-notary-states">
          {NOTARY_STATES.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        {field("folioMercantil", {
          autoComplete: "off",
          spellCheck: false,
          inputClassName: "font-mono",
          hint: "The electronic commercial folio of the Registro Público de Comercio.",
        })}
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">Legal representative</legend>
        <p className="text-sm text-ink-2">
          An individual with their own account here, and their identity verified. Name them by that account&apos;s
          email: they accept the representation from it.
        </p>
        {field("representanteEmail", { type: "email", autoComplete: "off", spellCheck: false })}
        <div className="grid gap-4 sm:grid-cols-2">
          {field("poderNumero", {
            autoComplete: "off",
            spellCheck: false,
            inputClassName: "font-mono",
            hint: "The deed that grants the power.",
          })}
          {field("poderFecha", {
            type: "date",
            max: todayInMexicoCity(),
            min: draft.fechaConstitucion || "1900-01-01",
          })}
        </div>
      </fieldset>

      {unchanged ? <p className="text-xs text-muted">Nothing changed yet: this is the record on file.</p> : null}
      <div className="flex flex-col-reverse gap-3 sm:flex-row">
        {onCancel ? (
          <Button type="button" variant="secondary" size="lg" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button
          type="submit"
          size="lg"
          className="flex-1"
          loading={saving}
          disabled={unchanged}
          data-testid="company-submit"
        >
          <Send className="size-4" aria-hidden />
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
