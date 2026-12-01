"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Gauge, RotateCcw } from "lucide-react";

import { ProfileHistory, ProfileSeal } from "@/components/investor-profile/profile-seal";
import { SuitabilityGuidance, TierSummary } from "@/components/investor-profile/profile-result";
import { Questionnaire } from "@/components/investor-profile/questionnaire";
import { useDashboard } from "@/components/layout/dashboard-shell";
import { Alert, Button, Skeleton } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import {
  QUESTIONS,
  answersEqual,
  completeAnswers,
  parseInvestorProfile,
  scoreAnswers,
  type DraftAnswers,
  type QuestionKey,
} from "@/lib/investor-profile";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import type { InvestorProfile } from "@/types/investor-profile";

const UNREADABLE = "Your investor profile could not be read. Please try again.";
const SAVED_UNREADABLE = "Your answers were saved, but the answer could not be read. Showing what is on record.";

/*
 * Investor profile (roadmap item 19): the suitability assessment that tells
 * which investments fit the client, in the Account group.
 *
 * - Five questions: time horizon, primary objective, liquidity needs,
 *   market experience and drawdown tolerance. As they are answered, the
 *   panel previews the profile they add up to (methodology SC-PERFIL-v1);
 *   saving sends only the answers, and the database computes the score and
 *   the profile, kept as a new, immutable version chained to the one before.
 *   The same answers again save nothing.
 * - The result: the profile (Conservative, Moderate or Growth) as a square
 *   gold badge, the score on a 15-cell meter, the caps that applied, and
 *   what it allows of each asset class with today's assets.
 * - The version seal: every version's hash recomputed in this browser with
 *   WebCrypto, each link checked down to the first; the server's own check
 *   beside it. Then the history, each version with its answers.
 * - Only verified clients answer; the page says how to get verified. Never
 *   the word "risk" on screen (tipping-off rules): the profile speaks of
 *   time, needs and price swings.
 *
 * Layout: one column on phones (questions, result, seal, history); from xl,
 * the questions in two thirds and the result beside them.
 */
export default function InvestorProfilePage() {
  const router = useRouter();
  const { token } = useDashboard();
  const [profile, setProfile] = useState<InvestorProfile | null>(null);
  const [draft, setDraft] = useState<DraftAnswers>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ version: number; created: boolean } | null>(null);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const parsed = parseInvestorProfile(await api.investorProfile(token, signal));
        if (!parsed) throw new Error(UNREADABLE);
        setProfile(parsed);
        setDraft(parsed.current ? { ...parsed.current.answers } : {});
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
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const current = profile?.current ?? null;
  const answers = completeAnswers(draft);
  const answered = QUESTIONS.filter((q) => draft[q.key] !== undefined).length;
  const unchanged = answers !== null && current !== null && answersEqual(answers, current.answers);
  const preview = useMemo(() => (answers ? scoreAnswers(answers) : null), [answers]);
  const canSubmit = profile?.can_submit ?? false;
  const canSave = canSubmit && answers !== null && !unchanged && !saving;

  function answer(key: QuestionKey, value: string) {
    setDraft((d) => ({ ...d, [key]: value }));
    setSaved(null);
    setSaveError(null);
  }

  function discard() {
    setDraft(current ? { ...current.answers } : {});
    setSaveError(null);
  }

  async function save() {
    if (!profile || !answers || !canSave) return;
    setSaving(true);
    setSaveError(null);
    setSaved(null);
    const before = profile.versions;
    let body: unknown;
    try {
      body = await api.submitInvestorProfile(token, answers);
    } catch (error) {
      setSaving(false);
      if (error instanceof ApiError && error.isUnauthorized) {
        endSession();
        return;
      }
      setSaveError(describeError(error));
      return;
    }
    const parsed = parseInvestorProfile(body);
    if (parsed) {
      setProfile(parsed);
      setDraft(parsed.current ? { ...parsed.current.answers } : {});
      setSaved({ version: parsed.versions, created: parsed.versions > before });
    } else {
      // A 2xx means it is saved: never claim otherwise. Show what the server holds.
      setSaveError(SAVED_UNREADABLE);
      await load();
    }
    setSaving(false);
  }

  const status = !canSubmit
    ? "Answers can be saved once your identity is verified."
    : answers === null
      ? `${answered} of ${QUESTIONS.length} answered.`
      : unchanged
        ? "These are the answers on record."
        : "Ready to save.";

  return (
    <div className="space-y-6" data-testid="investor-profile-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.24em] text-synthetic-yellow uppercase">Investor profile</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">How you invest</h2>
        <p className="max-w-2xl text-sm text-muted">
          Five questions about your time horizon, your goals, the cash you may need, your experience and how you would
          react to a fall. Your answers set your investor profile and which asset classes suit you. Every answer is kept
          as a signed version, chained to the one before.
        </p>
      </div>

      {loadError ? (
        <Alert tone="error" title="Could not load your investor profile">
          {loadError}{" "}
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </Alert>
      ) : null}

      {profile && !canSubmit ? (
        <Alert tone="info" title="Verify your identity to set your investor profile">
          Your investor profile can be saved once your identity is verified.{" "}
          <Link href={ONBOARDING_PATH} className="font-semibold underline underline-offset-4">
            Verify your identity
          </Link>
        </Alert>
      ) : null}

      {profile === null ? (
        loadError ? null : (
          <div className="grid gap-6 xl:grid-cols-3" aria-busy="true">
            <Skeleton className="h-[32rem] xl:col-span-2" />
            <Skeleton className="h-80" />
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
          <section className="min-w-0 border border-border bg-surface xl:col-span-2" aria-labelledby="questions-title">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
              <div className="flex items-center gap-2">
                <Gauge className="size-4 text-synthetic-yellow" aria-hidden />
                <h3 id="questions-title" className="text-sm font-semibold text-ink">
                  Suitability assessment
                </h3>
              </div>
              <span className="font-mono text-xs text-muted tabular-nums" data-testid="profile-progress">
                {answered}/{QUESTIONS.length}
              </span>
            </header>

            <Questionnaire draft={draft} disabled={!canSubmit || saving} onAnswer={answer} />

            <footer className="space-y-3 border-t border-border px-4 py-4 sm:px-5">
              {saved !== null ? (
                <Alert tone="success" title={saved.created ? `Saved as version ${saved.version}` : "Nothing changed"}>
                  {saved.created
                    ? "Your investor profile is on record, signed and chained to the previous version."
                    : `These are already the answers of version ${saved.version}.`}
                </Alert>
              ) : null}
              {saveError ? (
                <Alert tone="error" title="Not saved">
                  {saveError}
                </Alert>
              ) : null}
              <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="min-h-5 text-xs text-muted" data-testid="profile-status">
                  {status}
                </p>
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  {current !== null && !unchanged && answered > 0 ? (
                    <Button variant="ghost" size="lg" onClick={discard} disabled={saving}>
                      <RotateCcw className="size-4" aria-hidden /> Back to saved answers
                    </Button>
                  ) : null}
                  <Button
                    size="lg"
                    onClick={() => void save()}
                    disabled={!canSave}
                    loading={saving}
                    data-testid="profile-save"
                  >
                    {current === null ? "Save profile" : "Save new version"}
                  </Button>
                </div>
              </div>
            </footer>
          </section>

          <div className="min-w-0 space-y-6">
            <section
              className="border border-border bg-surface"
              aria-labelledby="result-title"
              data-testid="profile-result"
            >
              <header className="border-b border-border px-4 py-3 sm:px-5">
                <h3 id="result-title" className="text-sm font-semibold text-ink">
                  {preview !== null && !unchanged ? "Your answers give" : "Your profile"}
                </h3>
              </header>
              <div className="space-y-5 px-4 py-5 sm:px-5">
                {preview !== null && answers !== null && !unchanged ? (
                  <div data-testid="profile-preview" className="space-y-2">
                    <TierSummary tier={preview.tier} score={preview.score} answers={answers} />
                    <p className="text-xs text-muted">Not saved yet: save to put this profile on record.</p>
                  </div>
                ) : current !== null ? (
                  <TierSummary tier={current.risk_profile} score={current.score} answers={current.answers} />
                ) : (
                  <p className="text-sm text-muted">
                    Answer the five questions to see your profile and which asset classes suit you.
                  </p>
                )}
                {current !== null ? (
                  <div className="space-y-2">
                    <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">
                      What version {current.version} allows
                    </p>
                    <SuitabilityGuidance guidance={profile.guidance} />
                  </div>
                ) : null}
              </div>
            </section>
            <ProfileSeal profile={profile} />
          </div>
        </div>
      )}

      {profile ? <ProfileHistory profile={profile} /> : null}
    </div>
  );
}
