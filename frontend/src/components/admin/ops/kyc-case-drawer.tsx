"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, BadgeCheck, FileWarning, History, IdCard, ScanFace, ScrollText, ShieldX } from "lucide-react";

import { Dialog } from "@/components/admin/aml/dialog";
import { Choice, Facts, MxTime, Section } from "@/components/admin/aml/parts";
import {
  CheckItem,
  ClientTextField,
  ConfirmDialog,
  KycStateBadge,
  PepBadge,
  ProviderResultBadge,
} from "@/components/admin/ops/parts";
import { opsMessage, useOpsSubmit } from "@/components/admin/ops/use-ops-submit";
import { sourceOfFundsLabel } from "@/components/onboarding/logic";
import { Alert, Badge, Button, Skeleton, cx } from "@/components/ui/primitives";
import { ApiError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { Domicilio, NivelRiesgo, Sexo, TipoPersona, Uuid } from "@/lib/api/types";
import { ENTIDADES } from "@/lib/kyc";
import {
  KYC_STATE_LABELS,
  REJECTION_TEMPLATES,
  RISK_TIERS,
  RISK_TIER_LABELS,
  allowedRiskTiers,
  approvalBlockers,
  checkClientText,
  currentResult,
  formatScore,
  kycName,
  kycStepActor,
  scoreBand,
  type ScoreBand,
} from "@/lib/operations";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { CasoKyc, ResultadoBiometrico, UmbralesKyc } from "@/types/operations";

const SEX_LABELS: Readonly<Record<Sexo, string>> = { H: "Male (H)", M: "Female (M)", X: "Non-binary (X)" };
const PERSON_LABELS: Readonly<Record<TipoPersona, string>> = { FISICA: "Individual", MORAL: "Company" };
const ACCOUNT_STATUS_LABELS: Readonly<Record<CasoKyc["estatus_cliente"], string>> = {
  ...KYC_STATE_LABELS,
  SUSPENDIDO: "Suspended",
};

const TIER_HINTS: Readonly<Record<NivelRiesgo, string>> = {
  BAJO: "Standard due diligence.",
  MEDIO: "Closer review of the account's activity.",
  ALTO: "Enhanced due diligence. Required for a declared politically exposed person.",
};

function birthState(code: string | null): string | null {
  if (!code) return null;
  const entidad = ENTIDADES.find((e) => e.code === code);
  return entidad ? `${entidad.name} (${code})` : code;
}

function addressLine(d: Partial<Domicilio>): string | null {
  if (!d.calle) return null;
  const street = [d.calle, d.numero_exterior, d.numero_interior ? `int. ${d.numero_interior}` : null]
    .filter(Boolean)
    .join(" ");
  return [street, d.colonia, d.municipio, d.estado, d.codigo_postal ? `CP ${d.codigo_postal}` : null]
    .filter(Boolean)
    .join(", ");
}

const BAND_TEXT: Readonly<Record<ScoreBand, (u: UmbralesKyc) => string>> = {
  auto: (u) => `At or above the automatic verification threshold (${formatScore(u.umbral_score_minimo)}).`,
  review: (u) =>
    `Between the review threshold (${formatScore(u.umbral_revision)}) and automatic verification (${formatScore(u.umbral_score_minimo)}): an operator decides.`,
  below: (u) => `Below the review threshold (${formatScore(u.umbral_revision)}): no one can verify this submission.`,
  none: () => "The provider returned no comparable face.",
};

const BAND_FILL: Readonly<Record<ScoreBand, string>> = {
  auto: "bg-verified",
  review: "bg-accent",
  below: "bg-danger",
  none: "bg-muted",
};

/** The similarity on a 0–1 bar with ticks at the review and automatic thresholds. */
function SimilarityMeter({ score, umbrales }: { score: string | null; umbrales: UmbralesKyc }) {
  const band = scoreBand(score, umbrales);
  const pct = (value: string | null) => Math.max(0, Math.min(100, Number(value ?? 0) * 100));
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline gap-3">
        <span className="font-mono text-2xl font-semibold text-ink tabular-nums" data-testid="ops-kyc-score">
          {formatScore(score)}
        </span>
        <span className="text-xs text-muted">face similarity</span>
      </div>
      <span
        role="meter"
        aria-label="Face similarity"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={Number(score ?? 0)}
        aria-valuetext={`${formatScore(score)}. ${BAND_TEXT[band](umbrales)}`}
        className="relative block h-2 w-full max-w-md overflow-hidden bg-surface-2 ring-1 ring-border"
      >
        <span className={cx("absolute inset-y-0 left-0", BAND_FILL[band])} style={{ width: `${pct(score)}%` }} />
        {[umbrales.umbral_revision, umbrales.umbral_score_minimo].map((t) => (
          <span key={t} className="absolute inset-y-0 w-px bg-ink/70" style={{ left: `${pct(t)}%` }} aria-hidden />
        ))}
      </span>
      <p className={cx("text-xs", band === "below" ? "text-danger" : "text-ink-2")}>{BAND_TEXT[band](umbrales)}</p>
    </div>
  );
}

function Findings({ result }: { result: ResultadoBiometrico }) {
  if (result.detalles_fallo.length === 0) return null;
  return (
    <ul className="space-y-1.5" aria-label="Provider findings (as recorded, in Spanish)">
      {result.detalles_fallo.map((d, i) => (
        <li key={i} className="flex items-start gap-2 text-[13px]">
          <Badge tone={d.tipo === "ERROR" ? "danger" : "warning"}>{d.tipo === "ERROR" ? "Error" : "Warning"}</Badge>
          <span className="min-w-0 text-ink-2" lang="es">
            {d.mensaje}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ProviderSection({ caso }: { caso: CasoKyc }) {
  const result = currentResult(caso);
  return (
    <Section title="Provider result · submission in review" icon={<ScanFace className="size-3.5" aria-hidden />}>
      {result === null ? (
        <p className="text-sm text-ink-2">The verification provider has not answered for this submission yet.</p>
      ) : (
        <div className="space-y-4" data-testid="ops-kyc-provider">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <ProviderResultBadge resultado={result.resultado} />
            <span>
              {result.proveedor}
              {result.referencia_proveedor ? ` · ${result.referencia_proveedor}` : ""}
            </span>
            <span aria-hidden>·</span>
            <MxTime at={result.evaluado_en} />
          </div>
          <SimilarityMeter score={result.score_similitud} umbrales={caso.umbrales} />
          <ul className="grid gap-2 sm:grid-cols-2">
            <CheckItem ok={result.prueba_vida_exitosa} label="Liveness check" />
            <CheckItem ok={result.documento_valido} label="INE accepted as a valid document" />
            <CheckItem ok={result.coincide_identidad} label="Selfie matches the INE photo" />
            <CheckItem
              ok={result.curp_ocr !== null && result.curp_ocr === caso.curp}
              label="CURP on the INE matches the declared CURP"
              detail={
                <>
                  Read <span className="font-mono">{result.curp_ocr ?? "nothing"}</span> · declared{" "}
                  <span className="font-mono">{caso.curp ?? "nothing"}</span>
                </>
              }
            />
            <CheckItem
              ok={result.clave_elector_ocr !== null && result.clave_elector_ocr === caso.ine_clave_elector}
              label="Voter key on the INE matches the declared one"
              detail={
                <>
                  Read <span className="font-mono">{result.clave_elector_ocr ?? "nothing"}</span> · declared{" "}
                  <span className="font-mono">{caso.ine_clave_elector ?? "nothing"}</span>
                </>
              }
            />
          </ul>
          <Findings result={result} />
        </div>
      )}
    </Section>
  );
}

function IdentitySection({ caso }: { caso: CasoKyc }) {
  const mono = (v: string | null) => (v ? <span className="font-mono">{v}</span> : null);
  return (
    <Section title="Declared identity" icon={<IdCard className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          ["Name", kycName(caso)],
          ["CURP", mono(caso.curp)],
          ["RFC", mono(caso.rfc)],
          ["Date of birth", caso.fecha_nacimiento],
          ["Sex", caso.sexo ? SEX_LABELS[caso.sexo] : null],
          ["Birth state", birthState(caso.entidad_nacimiento)],
          ["Nationality", caso.nacionalidad],
          ["Person type", PERSON_LABELS[caso.tipo_persona]],
          ["Address", addressLine(caso.domicilio)],
          ["INE voter key", mono(caso.ine_clave_elector)],
          ["INE CIC", mono(caso.ine_cic)],
          ["Citizen identifier", mono(caso.ine_identificador_ciudadano)],
          ["INE issued · valid until", caso.ine_emision ? `${caso.ine_emision} · ${caso.ine_vigencia ?? "—"}` : null],
        ]}
      />
    </Section>
  );
}

function DeclarationsSection({ caso }: { caso: CasoKyc }) {
  // A client verified before they were asked for may have answered afterwards (0040).
  const late = caso.declaraciones_complementarias;
  const { ocupacion, origen_recursos, declara_pep } = late ?? caso;
  return (
    <Section title="The client's declarations" icon={<ScrollText className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          ["Occupation", ocupacion],
          ["Source of funds", origen_recursos ? sourceOfFundsLabel(origen_recursos) : null],
          [
            "Politically exposed person",
            declara_pep === null ? null : declara_pep ? <PepBadge /> : "No (declared)",
          ],
          ...(late
            ? ([["Answered after verification", <MxTime key="late" at={late.creada_en} />]] as [string, ReactNode][])
            : []),
          [
            "Agreements",
            caso.contratos_version ? (
              <>
                Version {caso.contratos_version}
                {caso.contratos_aceptados_en ? (
                  <>
                    {" "}
                    · accepted <MxTime at={caso.contratos_aceptados_en} />
                  </>
                ) : null}
              </>
            ) : null,
          ],
          ["Account", `${ACCOUNT_STATUS_LABELS[caso.estatus_cliente]} · level ${caso.nivel_cuenta}`],
          ["Signed up", <MxTime key="creado" at={caso.creado_en} />],
        ]}
      />
    </Section>
  );
}

function HistorySection({ caso }: { caso: CasoKyc }) {
  return (
    <Section title="History" icon={<History className="size-3.5" aria-hidden />}>
      {caso.historial.length === 0 ? (
        <p className="text-sm text-muted">No changes recorded yet.</p>
      ) : (
        <ol className="space-y-2.5" data-testid="ops-kyc-history">
          {caso.historial.map((paso, i) => (
            <li key={i} className="border-l-2 border-border pl-3 text-[13px]">
              <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-medium text-ink">
                  {paso.estado_anterior ? `${KYC_STATE_LABELS[paso.estado_anterior]} → ` : ""}
                  {KYC_STATE_LABELS[paso.estado_nuevo]}
                </span>
                <span className="text-xs text-muted">
                  <MxTime at={paso.ocurrido_en} />
                </span>
              </p>
              <p className="text-xs text-muted">
                {kycStepActor(paso)} · attempt {paso.intentos}
              </p>
              {paso.motivo ? <p className="mt-1 text-xs text-ink-2">“{paso.motivo}”</p> : null}
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}

function EarlierResults({ caso }: { caso: CasoKyc }) {
  const earlier = caso.resultados.filter((r) => !r.en_curso);
  if (earlier.length === 0) return null;
  return (
    <Section title={`Earlier submissions (${earlier.length})`} icon={<FileWarning className="size-3.5" aria-hidden />}>
      <ul className="divide-y divide-border border border-border">
        {earlier.map((r) => (
          <li key={r.verificacion_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[13px]">
            <ProviderResultBadge resultado={r.resultado} />
            <span className="font-mono text-ink tabular-nums">{formatScore(r.score_similitud)}</span>
            <span className="text-xs text-muted">
              Liveness {r.prueba_vida_exitosa ? "passed" : "failed"} · INE {r.documento_valido ? "valid" : "not valid"}
              {" · "}identity {r.coincide_identidad ? "matched" : "not matched"}
            </span>
            <span className="ml-auto text-xs text-muted">
              <MxTime at={r.evaluado_en} />
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

type Mode = "approve" | "reject";

function DecisionSection({
  caso,
  token,
  onDecided,
  onStale,
}: {
  caso: CasoKyc;
  token: string;
  onDecided: (message: string) => void;
  onStale: (message: string) => void;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [tier, setTier] = useState<NivelRiesgo | null>(null);
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const submit = useOpsSubmit({
    onStale: (message) => {
      setConfirming(false);
      onStale(message);
    },
  });

  const blockers = approvalBlockers(caso);
  const allowed = allowedRiskTiers(caso);
  // A declared PEP gets High: the only tier the database accepts for them.
  const chosenTier = caso.declara_pep ? "ALTO" : tier;
  const reasonCheck = checkClientText(reason);
  const name = kycName(caso);

  const decide = async () => {
    const verificacion = caso.verificacion_en_curso;
    const ok = await submit.run(async () => {
      if (mode === "approve") {
        if (!verificacion || !chosenTier) throw new Error("Choose a risk tier.");
        await api.opsKycDecide(token, caso.cliente_id, {
          estatus_kyc: "VERIFICADO",
          verificacion_id: verificacion,
          nivel_riesgo_pld: chosenTier,
        });
      } else {
        await api.opsKycDecide(token, caso.cliente_id, { estatus_kyc: "RECHAZADO", motivo: reason.trim() });
      }
      return true;
    });
    if (!ok) return;
    setConfirming(false);
    onDecided(
      mode === "approve"
        ? `${name}'s identity is verified. Their account is open.`
        : `${name}'s submission was rejected. They read your reason and can submit again.`,
    );
  };

  const modeButton = (value: Mode, label: string, icon: ReactNode) => (
    <button
      type="button"
      aria-pressed={mode === value}
      onClick={() => {
        setMode(value);
        submit.setError(null);
      }}
      className={cx(
        "inline-flex h-10 flex-1 items-center justify-center gap-2 border px-4 text-xs font-semibold tracking-[0.12em] uppercase transition",
        "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
        mode === value
          ? value === "approve"
            ? "border-accent bg-accent text-accent-ink"
            : "border-danger bg-danger-soft text-danger"
          : "border-border-strong text-ink-2 hover:bg-surface-2",
      )}
      data-testid={`ops-kyc-mode-${value}`}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <Section title="Decision" icon={<BadgeCheck className="size-3.5" aria-hidden />} className="bg-surface-2/40">
      <div className="flex gap-2" role="group" aria-label="Decision">
        {modeButton("approve", "Approve", <BadgeCheck className="size-4" aria-hidden />)}
        {modeButton("reject", "Reject", <ShieldX className="size-4" aria-hidden />)}
      </div>

      {mode === "approve" ? (
        blockers.length > 0 ? (
          <Alert tone="warning" title="This submission cannot be approved">
            <ul className="list-disc space-y-1 pl-4" data-testid="ops-kyc-blockers">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </Alert>
        ) : (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-xs font-medium text-ink-2">Onboarding risk tier</legend>
            {RISK_TIERS.map((t) => (
              <Choice
                key={t}
                name={`tier-${caso.cliente_id}`}
                value={t}
                checked={chosenTier === t}
                onChange={(v) => setTier(v as NivelRiesgo)}
                label={RISK_TIER_LABELS[t]}
                hint={TIER_HINTS[t]}
                disabled={!allowed.includes(t)}
              />
            ))}
            {caso.declara_pep ? (
              <p className="text-xs text-warning" data-testid="ops-kyc-pep-tier">
                The client declared being a politically exposed person: the tier is High and cannot be lowered.
              </p>
            ) : null}
            <div className="flex justify-end pt-2">
              <Button
                onClick={() => setConfirming(true)}
                disabled={!chosenTier || !caso.verificacion_en_curso}
                data-testid="ops-kyc-approve"
              >
                Approve file
              </Button>
            </div>
          </fieldset>
        )
      ) : null}

      {mode === "reject" ? (
        <div className="space-y-3">
          <ClientTextField
            id={`reason-${caso.cliente_id}`}
            label="Reason the client reads"
            value={reason}
            onChange={setReason}
            templates={REJECTION_TEMPLATES}
            placeholder="What was wrong and what to do: e.g. new photos of the INE in good light."
            testId="ops-kyc-reason"
          />
          <div className="flex justify-end">
            <Button
              variant="danger"
              onClick={() => setConfirming(true)}
              disabled={!reasonCheck.ok}
              data-testid="ops-kyc-reject"
            >
              Reject file
            </Button>
          </div>
        </div>
      ) : null}

      {mode === null ? (
        <p className="text-xs text-muted">
          Approve to verify the client&apos;s identity and open their account, or reject with a reason they can act on.
          Your decision is recorded with your email in the file&apos;s history.
        </p>
      ) : null}

      {submit.error && !confirming ? <Alert tone="error">{submit.error}</Alert> : null}

      <ConfirmDialog
        open={confirming}
        title={mode === "approve" ? `Verify ${name}?` : `Reject ${name}'s submission?`}
        confirmLabel={mode === "approve" ? "Verify identity" : "Reject submission"}
        danger={mode === "reject"}
        busy={submit.busy}
        error={submit.error}
        onConfirm={() => void decide()}
        onCancel={() => {
          setConfirming(false);
          submit.setError(null);
        }}
        testId="ops-kyc-confirm"
      >
        {mode === "approve" ? (
          <>
            <p>
              Their account opens for deposits, transfers and investing, with a{" "}
              <strong className="text-ink">{chosenTier ? RISK_TIER_LABELS[chosenTier] : "—"}</strong> onboarding risk
              tier.
            </p>
            <p className="text-xs text-muted">
              This verifies the submission the provider evaluated (attempt {caso.intentos}). If the client submitted
              again meanwhile, nothing is changed and the file reloads.
            </p>
          </>
        ) : (
          <>
            <p>They read this reason in their app and can submit again while they have attempts left:</p>
            <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-ink whitespace-pre-wrap">
              {reason.trim()}
            </blockquote>
            <p className="text-xs text-muted">
              Attempts used: {caso.intentos} of {caso.umbrales.max_intentos}.
            </p>
          </>
        )}
      </ConfirmDialog>
    </Section>
  );
}

function StatusSection({ caso }: { caso: CasoKyc }) {
  return (
    <Section title="Status" icon={<BadgeCheck className="size-3.5" aria-hidden />}>
      <p className="text-sm text-ink-2" data-testid="ops-kyc-closed">
        {caso.estado_kyc === "VERIFICADO" ? (
          <>
            Verified
            {caso.verificado_en ? (
              <>
                {" "}
                on <MxTime at={caso.verificado_en} />
              </>
            ) : null}
            . There is nothing to decide.
          </>
        ) : caso.estado_kyc === "RECHAZADO" ? (
          <>Rejected. The client read: “{caso.motivo_rechazo ?? "—"}”</>
        ) : (
          <>The client has not submitted this file for review. There is nothing to decide.</>
        )}
      </p>
    </Section>
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * One KYC file in a drawer, for the decision: the provider's result for the
 * submission in review against the thresholds, the declared identity, the
 * client's declarations (their PEP declaration first), the history and the
 * earlier submissions. Approving needs a risk tier (High for a declared PEP);
 * rejecting needs a reason the client reads, checked live against
 * tipping-off terms. The database re-checks everything (0006, 0017, 0032).
 */
export function KycCaseDrawer({
  clienteId,
  token,
  onClose,
  onDecided,
  onQueueStale,
}: {
  clienteId: Uuid;
  token: string;
  onClose: () => void;
  /** After a decision: the page's notice, a queue reload and closing the drawer. */
  onDecided: (message: string) => void;
  /** The file changed under the operator: the queue reloads too. */
  onQueueStale: () => void;
}) {
  const router = useRouter();
  const [caso, setCaso] = useState<CasoKyc | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reloads, setReloads] = useState(0);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    api.opsKycCase(token, clienteId, controller.signal).then(
      (c) => {
        if (!controller.signal.aborted) setCaso(c);
      },
      (e) => {
        if (isAbort(e) || controller.signal.aborted) return;
        if (e instanceof ApiError && e.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return;
        }
        setLoadError(e);
      },
    );
    return () => controller.abort();
  }, [token, clienteId, reloads, router]);

  const onStale = useCallback(
    (message: string) => {
      setStaleNotice(message);
      setReloads((n) => n + 1);
      onQueueStale();
    },
    [onQueueStale],
  );

  const shown = caso?.cliente_id === clienteId ? caso : null;
  const notFound = loadError instanceof ApiError && loadError.status === 404;

  return (
    <Dialog
      open
      variant="drawer"
      onClose={onClose}
      title={shown ? kycName(shown) : "KYC file"}
      description={
        shown ? (
          <span className="flex flex-wrap items-center gap-2">
            <span>{shown.email}</span>
            <KycStateBadge estado={shown.estado_kyc} />
            <span className="text-xs text-muted">
              Attempt {shown.intentos} of {shown.umbrales.max_intentos}
            </span>
            {shown.enviado_en ? (
              <span className="text-xs text-muted">
                · submitted <MxTime at={shown.enviado_en} />
              </span>
            ) : null}
          </span>
        ) : undefined
      }
    >
      <div data-testid="ops-kyc-case" data-cliente-id={clienteId} data-estado={shown?.estado_kyc}>
        {staleNotice ? (
          <div className="px-5 pt-4">
            <Alert tone="info">{staleNotice}</Alert>
          </div>
        ) : null}
        {loadError && !shown ? (
          <div className="p-5">
            <Alert tone="error" title={notFound ? "File not found" : "Could not load the file"}>
              {notFound ? "There is no KYC file for this client." : opsMessage(loadError)}{" "}
              {notFound ? null : (
                <Button variant="ghost" size="sm" onClick={() => setReloads((n) => n + 1)}>
                  Retry
                </Button>
              )}
            </Alert>
          </div>
        ) : !shown ? (
          <div className="space-y-3 p-5" aria-busy="true">
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        ) : (
          <>
            {shown.declara_pep ? (
              <div className="px-5 pt-4" data-testid="ops-kyc-pep-banner">
                <div className="flex gap-3 border border-warning/40 bg-warning-soft px-4 py-3 text-sm text-warning">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                  <div className="space-y-1">
                    <p className="font-semibold">Declared politically exposed person (PEP)</p>
                    <p className="text-[13px] leading-relaxed">
                      The client declared holding, or having held, a prominent public function, or being a close
                      relative or associate of someone who does. Approving gives them the High risk tier (enhanced due
                      diligence).
                    </p>
                  </div>
                </div>
              </div>
            ) : null}
            <ProviderSection caso={shown} />
            <IdentitySection caso={shown} />
            <DeclarationsSection caso={shown} />
            <HistorySection caso={shown} />
            <EarlierResults caso={shown} />
            {shown.estado_kyc === "EN_REVISION" ? (
              <DecisionSection
                key={shown.verificacion_en_curso ?? "none"}
                caso={shown}
                token={token}
                onDecided={onDecided}
                onStale={onStale}
              />
            ) : (
              <StatusSection caso={shown} />
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
