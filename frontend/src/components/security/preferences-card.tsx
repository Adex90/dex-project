"use client";

import { useState } from "react";
import Link from "next/link";
import { ShieldCheck, SlidersHorizontal, Timer } from "lucide-react";

import { Badge, Card, CardHeader, Skeleton, cx } from "@/components/ui/primitives";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { INACTIVITY_OPTIONS, TWO_STEP_SETUP_PATH, inactivityLabel, isInactivityMinutes } from "@/lib/security";
import type { InactivityMinutes, SecurityPreferences } from "@/types/security";
import { t } from "@/lib/i18n";

/*
 * Session security preferences (roadmap item 20):
 *
 * - The inactivity timeout: saved as soon as it is picked. The server ends
 *   a session unused that long, and this tab signs out after that long
 *   without a click, key or touch.
 * - Two-step verification: on, or a way to turn it on (the enrollment page).
 *
 * Passkeys and recovery codes have their own panels (passkeys-card.tsx,
 * recovery-codes-card.tsx).
 */

const OPTIONS = INACTIVITY_OPTIONS.map((minutes) => ({ value: String(minutes), label: inactivityLabel(minutes) }));

export function PreferencesCard({
  preferences,
  onSaveTimeout,
}: {
  /** Null while loading. */
  preferences: SecurityPreferences | null;
  /** Saves the timeout; rejects with the API's error. */
  onSaveTimeout: (minutes: InactivityMinutes) => Promise<void>;
}) {
  const [shown, setShown] = useState<InactivityMinutes | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const timeout = shown ?? preferences?.inactivityMinutes ?? null;

  const choose = async (value: string) => {
    const minutes = Number(value);
    if (!isInactivityMinutes(minutes) || !preferences || minutes === timeout) return;
    const previous = timeout;
    setShown(minutes);
    setSaving(true);
    setStatus(null);
    try {
      await onSaveTimeout(minutes);
      setStatus({ tone: "ok", text: t("security.saved_timeout", { time: inactivityLabel(minutes) }) });
    } catch (error) {
      setShown(previous);
      setStatus({ tone: "error", text: error instanceof Error ? error.message : t("security.the_timeout_could_not_be_saved") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card data-testid="preferences-card">
      <CardHeader
        icon={<SlidersHorizontal className="size-[18px]" aria-hidden />}
        eyebrow={t("security.preferences")}
        title={t("security.session_security")}
      />
      <div className="divide-y divide-border">
        <section className="space-y-3 px-5 py-4" aria-labelledby="timeout-title">
          <div className="flex items-start gap-2.5">
            <Timer className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
            <div className="min-w-0">
              <h3 id="timeout-title" className="text-sm font-semibold text-ink">
                {t("security.sign_out_after_inactivity")}
              </h3>
              <p className="text-xs leading-relaxed text-muted">
                {t("security.on_every_device_no_activity_for")}
              </p>
            </div>
          </div>
          {timeout === null ? (
            <div aria-busy="true"><Skeleton className="h-10 w-full" /></div>
          ) : (
            <SegmentedControl
              legend={t("security.sign_out_after_inactivity")}
              options={OPTIONS}
              value={String(timeout)}
              onChange={(value) => void choose(value)}
              disabled={saving}
              testId="timeout-control"
            />
          )}
          <p
            className={cx("min-h-4 text-xs", status?.tone === "error" ? "text-danger" : "text-ink-2")}
            aria-live="polite"
            data-testid="timeout-status"
          >
            {status?.text ?? ""}
          </p>
        </section>

        <section className="space-y-2 px-5 py-4" aria-labelledby="two-step-title" data-testid="two-step-status">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <ShieldCheck className="size-4 shrink-0 text-synthetic-yellow" aria-hidden />
              <h3 id="two-step-title" className="text-sm font-semibold text-ink">
                {t("security.two_step_verification")}
              </h3>
            </div>
            {preferences === null ? (
              <div aria-busy="true"><Skeleton className="h-5 w-12" /></div>
            ) : preferences.twoStepEnabled ? (
              <Badge tone="accent" className="bg-synthetic-yellow text-black">
                {t("security.on")}
              </Badge>
            ) : (
              <Badge tone="neutral">{t("security.off")}</Badge>
            )}
          </div>
          {preferences?.twoStepEnabled ? (
            <p className="text-xs leading-relaxed text-muted">
              {t("security.every_sign_in_asks_for_a")}
            </p>
          ) : preferences ? (
            <div className="space-y-3">
              <p className="text-xs leading-relaxed text-muted">
                {t("security.add_a_code_from_your_phone")}
              </p>
              <Link
                href={TWO_STEP_SETUP_PATH}
                className="inline-flex h-10 w-full items-center justify-center gap-2 border border-synthetic-yellow px-4 text-sm font-semibold text-synthetic-yellow transition-colors hover:bg-synthetic-yellow hover:text-black focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
                data-testid="two-step-setup"
              >
                {t("security.turn_on_two_step_verification")}
              </Link>
            </div>
          ) : null}
        </section>
      </div>
    </Card>
  );
}
