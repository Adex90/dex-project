"use client";

import { PrintableReceipt } from "@/components/ui/printable-receipt";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Divide, Plus, Users } from "lucide-react";

import { AllocationBar } from "@/components/beneficiaries/allocation-bar";
import { BeneficiaryCard, type DraftField } from "@/components/beneficiaries/beneficiary-card";
import { DesignationRecord } from "@/components/beneficiaries/designation-record";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Button, Skeleton } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  FULL,
  MAX_BENEFICIARIES,
  allocation,
  centsToPercent,
  designationProblem,
  designationRequest,
  draftErrors,
  draftsFrom,
  emptyDraft,
  hasErrors,
  isDirty,
  parseBeneficiaries,
  splitEvenly,
} from "@/lib/beneficiaries";
import { todayInMexicoCity } from "@/lib/kyc";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { designationCheck } from "@/lib/step-up";
import { useAuthStore } from "@/store/auth";
import type { BeneficiariesView, BeneficiaryDraft } from "@/types/beneficiaries";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

const UNREADABLE = t("beneficiaries.your_beneficiaries_could_not_be_read");
const SAVED_UNREADABLE = t("beneficiaries.your_beneficiaries_were_saved_but_the");

/*
 * Legal beneficiaries (roadmap item 25): who receives the account, in what
 * shares, should the holder die.
 *
 * - Up to five people, each with their legal name, relationship, CURP or date
 *   of birth, and a share. The shares must add up to exactly 100%: the gold
 *   bar shows the sum live, counted in cents of a percent, and Save stays off
 *   until it is exact. An empty list withdraws the designation.
 * - Saving is atomic: the whole designation becomes a new, immutable,
 *   hash-chained version on the server (the database refuses any other sum),
 *   on top of the version this page loaded. If another session saved first,
 *   the server answers 409: the newer version shows on the right and the
 *   edits stay, to review and save again.
 * - Only verified clients can designate; the page says how to get verified.
 * - Saving asks "Confirm it's you" first unless this session confirmed in
 *   the last 5 minutes (step-up, roadmap item 22): the server, and its
 *   database, refuse a designation without that check.
 *
 * Layout: one column on phones (editor, record, history); from xl, the
 * editor in two thirds and the record beside it.
 */
export default function BeneficiariesPage() {
  const router = useRouter();
  const { token, client } = useDashboard();
  const guard = useStepUp();
  const [view, setView] = useState<BeneficiariesView | null>(null);
  const [drafts, setDrafts] = useState<BeneficiaryDraft[]>([]);
  const [touched, setTouched] = useState<Record<string, ReadonlySet<DraftField>>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedVersion, setSavedVersion] = useState<number | null>(null);
  const focusKey = useRef<string | null>(null);
  const nameInputs = useRef(new Map<string, HTMLInputElement>());
  const today = todayInMexicoCity();
  const holderCurp = client?.curp ?? null;

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  /** Loads what is on record; `keepDrafts` leaves the editor as it is (after a 409). */
  const load = useCallback(
    async ({ signal, keepDrafts = false }: { signal?: AbortSignal; keepDrafts?: boolean } = {}) => {
      try {
        const parsed = parseBeneficiaries(await api.beneficiaries(token, signal));
        if (!parsed) throw new Error(UNREADABLE);
        setView(parsed);
        if (!keepDrafts) {
          setDrafts(draftsFrom(parsed.current));
          setTouched({});
        }
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          endSession();
          return;
        }
        setLoadError(describeError(error));
      }
    },
    [token, endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load({ signal: controller.signal });
    return () => controller.abort();
  }, [load]);

  // A beneficiary just added gets the focus on its name.
  useEffect(() => {
    if (!focusKey.current) return;
    nameInputs.current.get(focusKey.current)?.focus();
    focusKey.current = null;
  }, [drafts]);

  const current = view?.current ?? null;
  const live = useMemo(() => allocation(drafts), [drafts]);
  const dirty = isDirty(drafts, current);
  const canDesignate = view?.canDesignate ?? false;
  const problem = useMemo(() => {
    const invalid = drafts.findIndex((d) => hasErrors(draftErrors(d, today, holderCurp)));
    if (invalid >= 0) {
      const first = Object.values(draftErrors(drafts[invalid]!, today, holderCurp))[0];
      return t("beneficiaries.beneficiary", { value: invalid + 1, first });
    }
    return designationProblem(drafts, today, holderCurp);
  }, [drafts, today, holderCurp]);
  const canSave = canDesignate && dirty && problem === null && !saving;

  function edit(next: BeneficiaryDraft) {
    setDrafts((list) => list.map((d) => (d.key === next.key ? next : d)));
    setSavedVersion(null);
    setSaveError(null);
  }

  function touch(key: string, field: DraftField) {
    setTouched((all) => {
      const fields = all[key] ?? new Set<DraftField>();
      if (fields.has(field)) return all;
      return { ...all, [key]: new Set([...fields, field]) };
    });
  }

  function add() {
    if (drafts.length >= MAX_BENEFICIARIES) return;
    // The first takes 100%; the next ones, whatever is left.
    const left = FULL - live.allocated;
    const draft = emptyDraft(drafts.length === 0 ? "100" : left > 0 ? centsToPercent(left) : "");
    focusKey.current = draft.key;
    setDrafts((list) => [...list, draft]);
    setSavedVersion(null);
  }

  function remove(key: string) {
    setDrafts((list) => list.filter((d) => d.key !== key));
    nameInputs.current.delete(key);
    setSavedVersion(null);
  }

  function splitShares() {
    const shares = splitEvenly(drafts.length);
    setDrafts((list) => list.map((d, i) => ({ ...d, percent: shares[i] ?? d.percent })));
    setSavedVersion(null);
  }

  function discard() {
    setDrafts(draftsFrom(current));
    setTouched({});
    setSaveError(null);
  }

  async function save() {
    if (!view || !canSave) return;
    setSaving(true);
    setSaveError(null);
    setSavedVersion(null);
    let body: unknown;
    try {
      const request = designationRequest(drafts, view.version);
      body = await guard(() => api.saveBeneficiaries(token, request), designationCheck(drafts));
    } catch (error) {
      setSaving(false);
      if (error instanceof ApiError && error.isUnauthorized) {
        endSession();
        return;
      }
      // Saved elsewhere first: show the newer version, keep the edits to save on top of it.
      if (error instanceof ApiError && error.status === 409) await load({ keepDrafts: true });
      setSaveError(describeError(error));
      return;
    }
    const parsed = parseBeneficiaries(body);
    if (parsed) {
      setView(parsed);
      setDrafts(draftsFrom(parsed.current));
      setTouched({});
      setSavedVersion(parsed.version);
    } else {
      // A 2xx means it is saved: never claim otherwise. Show what the server holds.
      setSaveError(SAVED_UNREADABLE);
      await load();
    }
    setSaving(false);
  }

  return (
    <div className="space-y-6" data-testid="beneficiaries-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">
          {t("beneficiaries.legal_beneficiaries")}
        </p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("beneficiaries.who_receives_your_account")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {tx("beneficiaries.name_up_to_people_to_receive", { MAX_BENEFICIARIES })}
        </p>
      </div>

      {loadError ? (
        <Alert tone="error" title={t("beneficiaries.could_not_load_your_beneficiaries")}>
          {loadError}{" "}
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            {t("beneficiaries.retry")}
          </Button>
        </Alert>
      ) : null}

      {view && !canDesignate ? (
        <Alert tone="info" title={t("beneficiaries.verify_your_identity_to_name_beneficiaries")}>
          {tx("beneficiaries.beneficiaries_can_be_designated_once_your", { link: <Link href={ONBOARDING_PATH} className="font-semibold underline underline-offset-4">
            {t("beneficiaries.verify_your_identity")}
          </Link> })}
        </Alert>
      ) : null}

      {view === null ? (
        loadError ? null : (
          <div className="grid gap-6 xl:grid-cols-3" aria-busy="true">
            <Skeleton className="h-96 xl:col-span-2" />
            <Skeleton className="h-64" />
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
          <section
            className="min-w-0 bg-surface xl:col-span-2"
            aria-labelledby="designation-title"
          >
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
              <div className="flex items-center gap-2">
                <Users className="size-4 text-synthetic-yellow" aria-hidden />
                <h3 id="designation-title" className="text-sm font-semibold text-ink">
                  {t("beneficiaries.designation")}
                </h3>
              </div>
              <span className="text-xs text-muted tabular-nums">
                {tx("beneficiaries.of", { length: drafts.length, MAX_BENEFICIARIES })}
              </span>
            </header>

            <div className="space-y-5 px-4 py-5 sm:px-5">
              <AllocationBar value={live} />

              {drafts.length === 0 ? (
                <p className="border border-dashed border-border-strong px-4 py-8 text-center text-sm text-muted">
                  {current && current.beneficiaries.length > 0
                    ? t("beneficiaries.saving_now_withdraws_every_beneficiary")
                    : t("beneficiaries.no_beneficiaries_yet_add_the_first")}
                </p>
              ) : (
                <div className="space-y-4">
                  {drafts.map((draft, index) => (
                    <BeneficiaryCard
                      key={draft.key}
                      index={index}
                      draft={draft}
                      errors={draftErrors(draft, today, holderCurp)}
                      touched={touched[draft.key] ?? new Set()}
                      today={today}
                      disabled={!canDesignate || saving}
                      nameRef={(el) => {
                        if (el) nameInputs.current.set(draft.key, el);
                      }}
                      onChange={edit}
                      onBlur={(field) => touch(draft.key, field)}
                      onRemove={() => remove(draft.key)}
                    />
                  ))}
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  onClick={add}
                  disabled={!canDesignate || saving || drafts.length >= MAX_BENEFICIARIES}
                >
                  <Plus className="size-4" aria-hidden />{" "}{t("beneficiaries.add_beneficiary")}
                </Button>
                {drafts.length >= 2 ? (
                  <Button variant="ghost" onClick={splitShares} disabled={!canDesignate || saving}>
                    <Divide className="size-4" aria-hidden />{" "}{t("beneficiaries.split_evenly")}
                  </Button>
                ) : null}
              </div>
            </div>

            <footer className="space-y-3 border-t border-border px-4 py-4 sm:px-5">
              {savedVersion !== null ? (
                <Alert tone="success" title={t("beneficiaries.saved_as_version", { savedVersion })}>
                  {t("beneficiaries.your_beneficiaries_are_on_record_signed")}{" "}
                  <span className="mt-3 block max-w-xs">
                    <PrintableReceipt
                      title={t("beneficiaries.designation_receipt", { savedVersion })}
                      rows={drafts.map((draft, i) => [`${i + 1}. ${draft.fullName}`, `${draft.percent}%`] as const)}
                    />
                  </span>
                </Alert>
              ) : null}
              {saveError ? (
                <Alert tone="error" title={t("beneficiaries.not_saved")}>
                  {saveError}
                </Alert>
              ) : null}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
                <p id="designation-status" className="min-h-5 text-xs text-muted" data-testid="designation-status">
                  {!dirty ? t("beneficiaries.no_unsaved_changes") : (problem ?? t("beneficiaries.ready_to_save"))}
                </p>
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  {dirty ? (
                    <Button variant="ghost" size="lg" onClick={discard} disabled={saving}>
                      {t("beneficiaries.discard_changes")}
                    </Button>
                  ) : null}
                  <Button
                    size="lg"
                    onClick={() => void save()}
                    disabled={!canSave}
                    loading={saving}
                    aria-describedby="designation-status"
                    className="min-w-56 font-semibold"
                    data-testid="save-beneficiaries"
                  >
                    {drafts.length === 0 && current && current.beneficiaries.length > 0
                      ? t("beneficiaries.save_with_no_beneficiaries")
                      : t("beneficiaries.save_beneficiaries")}
                  </Button>
                </div>
              </div>
            </footer>
          </section>

          <div className="min-w-0">
            <DesignationRecord view={view} />
          </div>
        </div>
      )}
    </div>
  );
}
