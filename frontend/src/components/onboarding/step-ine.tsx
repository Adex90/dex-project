"use client";

import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Camera, CheckCircle2, IdCard, Loader2, Upload } from "lucide-react";

import { Alert, Button, cx } from "@/components/ui/primitives";
import { cleanIdInput, todayInMexicoCity, type CredentialField, type ParsedCurp } from "@/lib/kyc";

import { CameraCapture } from "./camera-capture";
import {
  ACCEPTED_IMAGE_TYPES,
  CREDENTIAL_FIELDS,
  CREDENTIAL_INPUT_IDS,
  ID_MAX_SIDE,
  checkCredentialDraft,
  checkIneImages,
  expectedClaveDate,
  type IneDraft,
} from "./logic";
import { ImageError, reencodeImageFile } from "./media";
import { FormField, OkNote } from "./parts";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

type Side = "frente" | "reverso";

const SIDES: Record<Side, { title: string; label: string; contents: string; guide: string }> = {
  frente: {
    title: t("verify.front"),
    label: t("verify.ine_front"),
    contents: t("verify.your_photo_name_address_and_voter"),
    guide: t("verify.fit_the_front_of_your_ine"),
  },
  reverso: {
    title: t("verify.back"),
    label: t("verify.ine_back"),
    contents: t("verify.the_qr_codes_and_the_machine"),
    guide: t("verify.fit_the_back_of_your_ine"),
  },
};

/** Length at which a field's error appears without waiting for blur. */
const COMPLETE_AT: Record<CredentialField, number> = {
  clave_elector: 18,
  cic: 9,
  identificador_ciudadano: 13,
  emision: 4,
  vigencia: 4,
};

/**
 * Step 2: the official ID. The INE (voting credential): both sides, by camera,
 * upload or drag and drop, previewed at once (re-encoded in the browser), and
 * its printed details. A passport is shown but not offered yet: remote
 * verification checks the INE, and the backend verifies no other document.
 */
export function StepIne({
  curp,
  draft,
  onChange,
  previousAttempt,
  onViewStatus,
  onBack,
  onContinue,
}: {
  /** CURP saved in step 1: the credential must belong to the same person. */
  curp: ParsedCurp;
  draft: IneDraft;
  onChange: (update: (draft: IneDraft) => IneDraft) => void;
  /** Reasons of the last rejected attempt, when the customer is retrying. */
  previousAttempt: { errors: string[]; remaining: number } | null;
  onViewStatus: () => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const [camera, setCamera] = useState<Side | null>(null);
  const [touched, setTouched] = useState<Partial<Record<CredentialField, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);

  const today = useMemo(() => todayInMexicoCity(), []);
  const check = useMemo(() => checkCredentialDraft(draft, curp, today), [draft, curp, today]);
  const imageErrors = submitted ? checkIneImages(draft) : {};

  const errorFor = (field: CredentialField) =>
    submitted || touched[field] || draft[field].length >= COMPLETE_AT[field] ? check.fieldErrors[field] : undefined;
  const set = (field: CredentialField, value: string) => onChange((d) => ({ ...d, [field]: value }));
  const touch = (field: CredentialField) => setTouched((t) => (t[field] ? t : { ...t, [field]: true }));

  const onSubmit = () => {
    setSubmitted(true);
    const missing = checkIneImages(draft);
    const firstSide = (["frente", "reverso"] as const).find((s) => missing[s]);
    if (firstSide) {
      document.getElementById(`ine-${firstSide}-camera`)?.focus();
      return;
    }
    if (!check.input) {
      const first = CREDENTIAL_FIELDS.find((f) => check.fieldErrors[f]);
      if (first) document.getElementById(CREDENTIAL_INPUT_IDS[first])?.focus();
      return;
    }
    setCamera(null);
    onContinue();
  };

  const claveOk = draft.clave_elector.length === 18 && !check.fieldErrors.clave_elector;

  return (
    <div className="space-y-6">
      {previousAttempt ? (
        <Alert tone="warning" title={t("verify.your_previous_attempt_was_not_approved")}>
          {previousAttempt.errors.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-4">
              {previousAttempt.errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          ) : null}
          <p className="mt-1">
            {tx("verify.retake_the_photos_if_needed_you", { remaining: previousAttempt.remaining, choice: previousAttempt.remaining === 1 ? t("verify.attempt_word") : t("verify.attempts_word") })}{" "}
            <button type="button" onClick={onViewStatus} className="font-semibold underline underline-offset-2">
              {t("verify.view_details")}
            </button>
          </p>
        </Alert>
      ) : null}

      <fieldset>
        <legend className="mb-3 text-sm font-semibold text-ink">{t("verify.document")}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex items-start gap-3 border-2 border-synthetic-yellow bg-synthetic-yellow/[0.05] p-4">
            <input type="radio" name="documento" value="INE" checked readOnly className="sr-only" />
            <IdCard className="mt-0.5 size-5 shrink-0 text-synthetic-yellow" aria-hidden />
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink">{t("verify.ine")}</span>
              <span className="block text-xs text-muted">{t("verify.voting_credential_front_and_back")}</span>
            </span>
          </label>
          <label className="flex cursor-not-allowed items-start gap-3 border-2 border-dashed border-border p-4 opacity-60">
            <input
              type="radio"
              name="documento"
              value="PASAPORTE"
              disabled
              aria-describedby="documento-pasaporte-nota"
              className="sr-only"
            />
            <BookOpen className="mt-0.5 size-5 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-sm font-semibold text-ink">
                {tx("verify.passport", { mark: <span className="border border-border-strong px-1.5 py-px text-[10px] font-semibold tracking-[0.14em] text-muted uppercase">
                  {t("verify.not_yet")}
                </span> })}
              </span>
              <span className="block text-xs text-muted">{t("verify.photo_page")}</span>
            </span>
          </label>
        </div>
        <p id="documento-pasaporte-nota" className="mt-2 text-xs text-muted" data-testid="passport-note">
          {t("verify.remote_verification_checks_your_ine_against")}
        </p>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-1 text-sm font-semibold text-ink">{t("verify.photos_of_your_credential")}</legend>
        <ul className="mb-3 list-disc space-y-0.5 pl-4 text-xs text-muted">
          <li>{t("verify.use_your_original_ine_not_a")}</li>
          <li>{t("verify.good_light_no_glare_all_four")}</li>
          <li>{t("verify.photos_are_re_encoded_on_your")}</li>
        </ul>
        {(["frente", "reverso"] as const).map((side) => (
          <IdSide
            key={side}
            side={side}
            value={draft[side]}
            error={imageErrors[side] ?? null}
            cameraOpen={camera === side}
            onOpenCamera={() => setCamera(side)}
            onCloseCamera={() => setCamera(null)}
            onImage={(dataUrl) => {
              setCamera(null);
              onChange((d) => ({ ...d, [side]: dataUrl }));
            }}
          />
        ))}
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-3 text-sm font-semibold text-ink">{t("verify.credential_details")}</legend>
        <FormField
          id="clave-elector"
          label={t("verify.voter_key_clave_de_elector")}
          value={draft.clave_elector}
          onChange={(e) => set("clave_elector", cleanIdInput(e.target.value).slice(0, 18))}
          onBlur={() => touch("clave_elector")}
          error={errorFor("clave_elector")}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          inputClassName="font-mono tracking-wide uppercase"
          placeholder={t("verify.18_characters")}
          note={claveOk ? <OkNote>{t("verify.birth_date_and_sex_match_your")}</OkNote> : null}
          hint={t("verify.on_the_front_clave_de_elector", { curp: expectedClaveDate(curp) })}
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField
            id="cic"
            label={t("verify.cic")}
            value={draft.cic}
            onChange={(e) => set("cic", e.target.value.replace(/\D/g, "").slice(0, 9))}
            onBlur={() => touch("cic")}
            error={errorFor("cic")}
            autoComplete="off"
            inputMode="numeric"
            inputClassName="font-mono tabular-nums"
            placeholder={t("verify.9_digits")}
            hint={t("verify.on_the_back_the_9_digits")}
          />
          <FormField
            id="identificador"
            label={t("verify.citizen_identifier")}
            optional
            value={draft.identificador_ciudadano}
            onChange={(e) => set("identificador_ciudadano", e.target.value.replace(/\D/g, "").slice(0, 13))}
            onBlur={() => touch("identificador_ciudadano")}
            error={errorFor("identificador_ciudadano")}
            autoComplete="off"
            inputMode="numeric"
            inputClassName="font-mono tabular-nums"
            placeholder={t("verify.9_or_13_digits")}
            hint={t("verify.the_last_9_digits_of_that")}
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <FormField
            id="emision"
            label={t("verify.issue_year_emision")}
            value={draft.emision}
            onChange={(e) => set("emision", e.target.value.replace(/\D/g, "").slice(0, 4))}
            onBlur={() => touch("emision")}
            error={errorFor("emision")}
            autoComplete="off"
            inputMode="numeric"
            inputClassName="tabular-nums"
            placeholder={t("verify.yyyy")}
          />
          <FormField
            id="vigencia"
            label={t("verify.expiry_year_vigencia")}
            value={draft.vigencia}
            onChange={(e) => set("vigencia", e.target.value.replace(/\D/g, "").slice(0, 4))}
            onBlur={() => touch("vigencia")}
            error={errorFor("vigencia")}
            autoComplete="off"
            inputMode="numeric"
            inputClassName="tabular-nums"
            placeholder={t("verify.yyyy")}
            hint={t("verify.valid_through_december_31_of_that")}
          />
        </div>
        {check.warnings.length > 0 ? (
          <Alert tone="warning" title={t("verify.please_double_check")}>
            {tx("verify.you_can_continue_a_person_will", { value: check.warnings.join(" ") })}
          </Alert>
        ) : null}
      </fieldset>

      <div className="flex gap-3">
        <Button type="button" variant="secondary" size="lg" onClick={onBack}>
          <ArrowLeft className="size-4" aria-hidden />
          {t("verify.back")}
        </Button>
        <Button type="button" size="lg" className="flex-1" onClick={onSubmit}>
          {t("verify.continue")}
          <ArrowRight className="size-4" aria-hidden />
        </Button>
      </div>
    </div>
  );
}

/** One side of the credential: thumbnail, camera capture or file upload. */
function IdSide({
  side,
  value,
  error,
  cameraOpen,
  onOpenCamera,
  onCloseCamera,
  onImage,
}: {
  side: Side;
  value: string | null;
  error: string | null;
  cameraOpen: boolean;
  onOpenCamera: () => void;
  onCloseCamera: () => void;
  onImage: (dataUrl: string) => void;
}) {
  const info = SIDES[side];
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Polite screen-reader announcement: processing, captured, replaced.
  const [announcement, setAnnouncement] = useState("");
  const message = uploadError ?? error;
  const titleId = `ine-${side}-title`;
  const messageId = `ine-${side}-error`;

  const accept = (dataUrl: string) => {
    setAnnouncement(t("verify.of_your_ine", { title: info.title, choice: value ? t("verify.replaced_word") : t("verify.captured_word") }));
    setUploadError(null);
    onImage(dataUrl);
  };

  /** Closing the camera unmounts the focused button: hand focus back to "Use camera". */
  const refocusCameraButton = () => requestAnimationFrame(() => cameraButtonRef.current?.focus());

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so choosing the same file again still fires a change.
    event.target.value = "";
    if (file) await processFile(file);
  };

  /** A photo dragged onto the card: the same path as an upload. */
  const carriesFile = (event: DragEvent) => Array.from(event.dataTransfer.types).includes(t("verify.files"));
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFile(event)) return;
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file && !busy && !cameraOpen) void processFile(file);
  };

  const processFile = async (file: File) => {
    setBusy(true);
    setUploadError(null);
    setAnnouncement(t("verify.processing_photo"));
    try {
      accept(await reencodeImageFile(file, ID_MAX_SIDE, info.label));
    } catch (e) {
      setAnnouncement("");
      setUploadError(e instanceof ImageError ? e.message : t("verify.we_could_not_read_that_file", { label: info.label }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      aria-describedby={message ? messageId : undefined}
      onDragOver={(event) => {
        if (!carriesFile(event) || busy || cameraOpen) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={cx(
        "space-y-4 border-2 p-4 transition-colors",
        dragging
          ? "border-dashed border-synthetic-yellow bg-synthetic-yellow/[0.05]"
          : message
            ? "border-dashed border-danger/60"
            : value
              ? "border-border-strong"
              : "border-dashed border-border-strong",
      )}
      data-testid={`ine-${side}-dropzone`}
      data-captured={value !== null}
    >
      <div className="flex items-start gap-4">
        <div className="flex aspect-[86/54] w-32 shrink-0 items-center justify-center overflow-hidden border border-border-strong bg-surface-2 sm:w-40">
          {value ? (
            // eslint-disable-next-line @next/next/no-img-element -- local data URL, nothing to optimize
            <img
              src={value}
              alt={t("verify.captured_of_your_ine", { toLowerCase: info.title.toLowerCase() })}
              className="size-full object-cover"
            />
          ) : busy ? (
            <Loader2 className="size-5 animate-spin text-muted" aria-hidden />
          ) : (
            <IdCard className="size-6 text-muted" aria-hidden />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p id={titleId} className="flex items-center gap-1.5 text-sm font-semibold text-ink">
            {tx("verify.of_your_ine_2", { title: info.title })}
            {value ? (
              <>
                <CheckCircle2 className="size-4 text-verified" aria-hidden />
                <span className="sr-only">{t("verify.captured")}</span>
              </>
            ) : null}
          </p>
          <p className="text-xs text-muted">{busy ? t("verify.processing_photo") : info.contents}</p>
          {!value && !busy ? (
            <p className="mt-2 hidden text-xs text-ink-2 sm:block">{t("verify.drop_a_photo_here_or_use")}</p>
          ) : null}
        </div>
      </div>

      {cameraOpen ? (
        <CameraCapture
          label={info.label}
          guide={info.guide}
          onCapture={(dataUrl) => {
            accept(dataUrl);
            refocusCameraButton();
          }}
          onCancel={() => {
            onCloseCamera();
            refocusCameraButton();
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            ref={cameraButtonRef}
            id={`ine-${side}-camera`}
            type="button"
            variant="secondary"
            size="sm"
            onClick={onOpenCamera}
            disabled={busy}
            aria-describedby={message ? messageId : undefined}
          >
            <Camera className="size-3.5" aria-hidden />
            {value ? t("verify.retake_with_camera") : t("verify.use_camera")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            aria-describedby={message ? messageId : undefined}
          >
            <Upload className="size-3.5" aria-hidden />
            {value ? t("verify.upload_another") : t("verify.upload")}
          </Button>
        </div>
      )}
      <input
        ref={fileRef}
        id={`ine-${side}-file`}
        type="file"
        accept={ACCEPTED_IMAGE_TYPES.join(",")}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => void onFile(e)}
      />

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      {message ? (
        <p id={messageId} role="alert" className="text-xs text-danger">
          {message}
        </p>
      ) : null}
    </div>
  );
}
