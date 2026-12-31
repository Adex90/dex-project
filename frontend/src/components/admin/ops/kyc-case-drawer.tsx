"use client";

import { ActionButton } from "@/components/admin/stale";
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
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

const SEX_LABELS: Readonly<Record<Sexo, string>> = { H: t("ops.male_h"), M: t("ops.female_m"), X: t("ops.non_binary_x") };
const PERSON_LABELS: Readonly<Record<TipoPersona, string>> = { FISICA: t("ops.individual"), MORAL: t("ops.company") };
const ACCOUNT_STATUS_LABELS: Readonly<Record<CasoKyc["estatus_cliente"], string>> = {
  ...KYC_STATE_LABELS,
  SUSPENDIDO: t("ops.suspended"),
};

const TIER_HINTS: Readonly<Record<NivelRiesgo, string>> = {
  BAJO: t("ops.standard_due_diligence"),
  MEDIO: t("ops.closer_review_of_the_account_s"),
  ALTO: t("ops.enhanced_due_diligence_required_for_a"),
};

function birthState(code: string | null): string | null {
  if (!code) return null;
  const entidad = ENTIDADES.find((e) => e.code === code);
  return entidad ? `${entidad.name} (${code})` : code;
}

function addressLine(d: Partial<Domicilio>): string | null {
  if (!d.calle) return null;
  const street = [d.calle, d.numero_exterior, d.numero_interior ? t("ops.int", { numero_interior: d.numero_interior }) : null]
    .filter(Boolean)
    .join(" ");
  return [street, d.colonia, d.municipio, d.estado, d.codigo_postal ? t("ops.cp", { codigo_postal: d.codigo_postal }) : null]
    .filter(Boolean)
    .join(", ");
}

const BAND_TEXT: Readonly<Record<ScoreBand, (u: UmbralesKyc) => string>> = {
  auto: (u) => t("ops.at_or_above_the_automatic_verification", { umbral_score_minimo: formatScore(u.umbral_score_minimo) }),
  review: (u) =>
    t("ops.between_the_review_threshold_and_automatic", { umbral_revision: formatScore(u.umbral_revision), umbral_score_minimo: formatScore(u.umbral_score_minimo) }),
  below: (u) => t("ops.below_the_review_threshold_no_one", { umbral_revision: formatScore(u.umbral_revision) }),
  none: () => t("ops.the_provider_returned_no_comparable_face"),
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
        <span className="text-xs text-muted">{t("ops.face_similarity")}</span>
      </div>
      <span
        role="meter"
        aria-label={t("ops.face_similarity_2")}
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
    <ul className="space-y-1.5" aria-label={t("ops.provider_findings_as_recorded_in_spanish")}>
      {result.detalles_fallo.map((d, i) => (
        <li key={i} className="flex items-start gap-2 text-[13px]">
          <Badge tone={d.tipo === "ERROR" ? "danger" : "warning"}>{d.tipo === "ERROR" ? t("ops.error") : t("ops.warning")}</Badge>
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
    <Section title={t("ops.provider_result_submission_in_review")} icon={<ScanFace className="size-3.5" aria-hidden />}>
      {result === null ? (
        <p className="text-sm text-ink-2">{t("ops.the_verification_provider_has_not_answered")}</p>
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
            <CheckItem ok={result.prueba_vida_exitosa} label={t("ops.liveness_check")} />
            <CheckItem ok={result.documento_valido} label={t("ops.ine_accepted_as_a_valid_document")} />
            <CheckItem ok={result.coincide_identidad} label={t("ops.selfie_matches_the_ine_photo")} />
            <CheckItem
              ok={result.curp_ocr !== null && result.curp_ocr === caso.curp}
              label={t("ops.curp_on_the_ine_matches_the")}
              detail={
                <>
                  {tx("ops.read_declared", { value: <span className="font-mono">{result.curp_ocr ?? "nothing"}</span>, value2: <span className="font-mono">{caso.curp ?? "nothing"}</span> })}
                </>
              }
            />
            <CheckItem
              ok={result.clave_elector_ocr !== null && result.clave_elector_ocr === caso.ine_clave_elector}
              label={t("ops.voter_key_on_the_ine_matches")}
              detail={
                <>
                  {tx("ops.read_declared", { value: <span className="font-mono">{result.clave_elector_ocr ?? "nothing"}</span>, value2: <span className="font-mono">{caso.ine_clave_elector ?? "nothing"}</span> })}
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
    <Section title={t("ops.declared_identity")} icon={<IdCard className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          [t("ops.name"), kycName(caso)],
          ["CURP", mono(caso.curp)],
          ["RFC", mono(caso.rfc)],
          [t("ops.date_of_birth"), caso.fecha_nacimiento],
          [t("ops.sex"), caso.sexo ? SEX_LABELS[caso.sexo] : null],
          [t("ops.birth_state"), birthState(caso.entidad_nacimiento)],
          [t("ops.nationality"), caso.nacionalidad],
          [t("ops.person_type"), PERSON_LABELS[caso.tipo_persona]],
          [t("ops.address"), addressLine(caso.domicilio)],
          [t("ops.ine_voter_key"), mono(caso.ine_clave_elector)],
          [t("ops.ine_cic"), mono(caso.ine_cic)],
          [t("ops.citizen_identifier"), mono(caso.ine_identificador_ciudadano)],
          [t("ops.ine_issued_valid_until"), caso.ine_emision ? `${caso.ine_emision} · ${caso.ine_vigencia ?? "—"}` : null],
        ]}
      />
    </Section>
  );
}

function DeclarationsSection({ caso }: { caso: CasoKyc }) {
  return (
    <Section title={t("ops.the_client_s_declarations")} icon={<ScrollText className="size-3.5" aria-hidden />}>
      <Facts
        rows={[
          [t("ops.occupation"), caso.ocupacion],
          [t("ops.source_of_funds"), caso.origen_recursos ? sourceOfFundsLabel(caso.origen_recursos) : null],
          [
            t("ops.politically_exposed_person"),
            caso.declara_pep === null ? null : caso.declara_pep ? <PepBadge /> : t("ops.no_declared"),
          ],
          [
            t("ops.agreements"),
            caso.contratos_version ? (
              <>
                {tx("ops.version", { contratos_version: caso.contratos_version })}
                {caso.contratos_aceptados_en ? (
                  <>
                    {" "}{t("ops.accepted")}{" "}<MxTime at={caso.contratos_aceptados_en} />
                  </>
                ) : null}
              </>
            ) : null,
          ],
          [t("ops.account"), t("ops.level", { ACCOUNT_STATUS_LABELS: ACCOUNT_STATUS_LABELS[caso.estatus_cliente], nivel_cuenta: caso.nivel_cuenta })],
          [t("ops.signed_up"), <MxTime key="creado" at={caso.creado_en} />],
        ]}
      />
    </Section>
  );
}

function HistorySection({ caso }: { caso: CasoKyc }) {
  return (
    <Section title={t("ops.history")} icon={<History className="size-3.5" aria-hidden />}>
      {caso.historial.length === 0 ? (
        <p className="text-sm text-muted">{t("ops.no_changes_recorded_yet")}</p>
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
                {tx("ops.attempt", { paso: kycStepActor(paso), intentos: paso.intentos })}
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
    <Section title={t("ops.earlier_submissions", { length: earlier.length })} icon={<FileWarning className="size-3.5" aria-hidden />}>
      <ul className="divide-y divide-border border border-border">
        {earlier.map((r) => (
          <li key={r.verificacion_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[13px]">
            <ProviderResultBadge resultado={r.resultado} />
            <span className="font-mono text-ink tabular-nums">{formatScore(r.score_similitud)}</span>
            <span className="text-xs text-muted">
              {tx("ops.liveness_ine_identity", { choice: r.prueba_vida_exitosa ? t("ops.passed_word") : t("ops.failed_word"), choice2: r.documento_valido ? t("ops.valid_word") : t("ops.not_valid"), choice3: r.coincide_identidad ? t("ops.matched_word") : t("ops.not_matched") })}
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
        if (!verificacion || !chosenTier) throw new Error(t("ops.choose_a_risk_tier"));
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
        ? t("ops.s_identity_is_verified_their_account", { name })
        : t("ops.s_submission_was_rejected_they_read", { name }),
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
    <Section title={t("ops.decision")} icon={<BadgeCheck className="size-3.5" aria-hidden />} className="bg-surface-2/40">
      <div className="flex gap-2" role="group" aria-label={t("ops.decision")}>
        {modeButton("approve", t("ops.approve"), <BadgeCheck className="size-4" aria-hidden />)}
        {modeButton("reject", t("ops.reject"), <ShieldX className="size-4" aria-hidden />)}
      </div>

      {mode === "approve" ? (
        blockers.length > 0 ? (
          <Alert tone="warning" title={t("ops.this_submission_cannot_be_approved")}>
            <ul className="list-disc space-y-1 pl-4" data-testid="ops-kyc-blockers">
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </Alert>
        ) : (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-xs font-medium text-ink-2">{t("ops.onboarding_risk_tier")}</legend>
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
                {t("ops.the_client_declared_being_a_politically")}
              </p>
            ) : null}
            <div className="flex justify-end pt-2">
              <ActionButton
                onClick={() => setConfirming(true)}
                disabled={!chosenTier || !caso.verificacion_en_curso}
                data-testid="ops-kyc-approve"
              >
                {t("ops.approve_file")}
              </ActionButton>
            </div>
          </fieldset>
        )
      ) : null}

      {mode === "reject" ? (
        <div className="space-y-3">
          <ClientTextField
            id={`reason-${caso.cliente_id}`}
            label={t("ops.reason_the_client_reads")}
            value={reason}
            onChange={setReason}
            templates={REJECTION_TEMPLATES}
            placeholder={t("ops.what_was_wrong_and_what_to")}
            testId="ops-kyc-reason"
          />
          <div className="flex justify-end">
            <ActionButton
              variant="danger"
              onClick={() => setConfirming(true)}
              disabled={!reasonCheck.ok}
              data-testid="ops-kyc-reject"
            >
              {t("ops.reject_file")}
            </ActionButton>
          </div>
        </div>
      ) : null}

      {mode === null ? (
        <p className="text-xs text-muted">
          {t("ops.approve_to_verify_the_client_s")}
        </p>
      ) : null}

      {submit.error && !confirming ? <Alert tone="error">{submit.error}</Alert> : null}

      <ConfirmDialog
        open={confirming}
        title={mode === "approve" ? t("ops.verify_2", { name }) : t("ops.reject_s_submission", { name })}
        confirmLabel={mode === "approve" ? t("ops.verify_identity") : t("ops.reject_submission")}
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
              {tx("ops.their_account_opens_for_deposits_transfers", { choice: <strong className="text-ink">{chosenTier ? RISK_TIER_LABELS[chosenTier] : "—"}</strong> })}
            </p>
            <p className="text-xs text-muted">
              {tx("ops.this_verifies_the_submission_the_provider", { intentos: caso.intentos })}
            </p>
          </>
        ) : (
          <>
            <p>{t("ops.they_read_this_reason_in_their")}</p>
            <blockquote className="border-l-2 border-accent bg-surface-2 px-3 py-2 text-ink whitespace-pre-wrap">
              {reason.trim()}
            </blockquote>
            <p className="text-xs text-muted">
              {tx("ops.attempts_used_of", { intentos: caso.intentos, max_intentos: caso.umbrales.max_intentos })}
            </p>
          </>
        )}
      </ConfirmDialog>
    </Section>
  );
}

function StatusSection({ caso }: { caso: CasoKyc }) {
  return (
    <Section title={t("ops.status")} icon={<BadgeCheck className="size-3.5" aria-hidden />}>
      <p className="text-sm text-ink-2" data-testid="ops-kyc-closed">
        {caso.estado_kyc === "VERIFICADO" ? (
          <>
            {t("ops.verified")}
            {caso.verificado_en ? (
              <>
                {" "}{t("ops.on")}{" "}<MxTime at={caso.verificado_en} />
              </>
            ) : null}
            {t("ops.there_is_nothing_to_decide")}
          </>
        ) : caso.estado_kyc === "RECHAZADO" ? (
          <>{tx("ops.rejected_the_client_read", { value: caso.motivo_rechazo ?? "—" })}</>
        ) : (
          <>{t("ops.the_client_has_not_submitted_this")}</>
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
      title={shown ? kycName(shown) : t("ops.kyc_file")}
      description={
        shown ? (
          <span className="flex flex-wrap items-center gap-2">
            <span>{shown.email}</span>
            <KycStateBadge estado={shown.estado_kyc} />
            <span className="text-xs text-muted">
              {tx("ops.attempt_of", { intentos: shown.intentos, max_intentos: shown.umbrales.max_intentos })}
            </span>
            {shown.enviado_en ? (
              <span className="text-xs text-muted">
                {t("ops.submitted_2")}{" "}<MxTime at={shown.enviado_en} />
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
            <Alert tone="error" title={notFound ? t("ops.file_not_found") : t("ops.could_not_load_the_file")}>
              {notFound ? t("ops.there_is_no_kyc_file_for") : opsMessage(loadError)}{" "}
              {notFound ? null : (
                <Button variant="ghost" size="sm" onClick={() => setReloads((n) => n + 1)}>
                  {t("ops.retry")}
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
                    <p className="font-semibold">{t("ops.declared_politically_exposed_person_pep")}</p>
                    <p className="text-[13px] leading-relaxed">
                      {t("ops.the_client_declared_holding_or_having")}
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
