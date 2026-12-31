"use client";

import { useState } from "react";
import { Check, Copy, Download, ListChecks, TriangleAlert } from "lucide-react";

import { Alert, Button, Card, CardHeader, Skeleton, cx } from "@/components/ui/primitives";
import { writeToClipboard } from "@/lib/clipboard";
import { saveFile } from "@/lib/download";
import { isRunningLow, recoveryCodesFile, recoveryCodesFileName, remainingLabel } from "@/lib/recovery-codes";
import { formatWhen } from "@/lib/security";
import type { RecoveryCodes, RecoveryStatus } from "@/types/passkeys";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Recovery codes (roadmap item 19, migration 0027): eight single-use codes for
 * when the client cannot reach their passkey or authenticator app.
 *
 * - Generating them asks to confirm it's you first (step-up). The codes show
 *   here once, with Copy and Download; the server keeps only a hash of each, so
 *   once this panel is closed nobody can show them again.
 * - A new set replaces the last one: its unused codes stop working. That asks
 *   once before going ahead.
 * - The badge counts the unused codes left; two or fewer is time for a new set.
 */

export function RecoveryCodesCard({
  status,
  strongFactor,
  account,
  onGenerate,
}: {
  /** Null while loading. */
  status: RecoveryStatus | null;
  /** The client has a passkey or two-step verification: the codes back those up. */
  strongFactor: boolean;
  /** The account's email, for the saved file. */
  account: string | null;
  /** Generates a new set; rejects with a message in English. */
  onGenerate: () => Promise<RecoveryCodes>;
}) {
  const [fresh, setFresh] = useState<RecoveryCodes | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<{ tone: "error" | "success"; text: string } | null>(null);

  const generate = async () => {
    setGenerating(true);
    setNotice(null);
    try {
      const codes = await onGenerate();
      setFresh(codes);
      setConfirming(false);
      setCopied(false);
    } catch (error) {
      setNotice({ tone: "error", text: error instanceof Error ? error.message : t("security.new_codes_could_not_be_generated") });
    } finally {
      setGenerating(false);
    }
  };

  const copy = async () => {
    if (!fresh) return;
    setCopied(await writeToClipboard(fresh.codes.join("\n")));
  };

  const download = () => {
    if (!fresh) return;
    saveFile(
      recoveryCodesFileName(fresh.generatedAt),
      recoveryCodesFile(fresh.codes, fresh.generatedAt, account),
      "text/plain",
    );
  };

  const low = status !== null && isRunningLow(status);

  return (
    <Card id="recovery-codes" data-testid="recovery-codes-card" className="scroll-mt-24">
      <CardHeader
        icon={<ListChecks className="size-[18px]" aria-hidden />}
        eyebrow={t("security.backup")}
        title={t("security.recovery_codes")}
        action={
          status === null ? null : (
            <span
              className={cx(
                "inline-flex items-center px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] uppercase tabular-nums",
                status.generatedAt === null
                  ? "border border-border text-muted"
                  : low
                    ? "border border-warning/50 bg-warning-soft text-warning"
                    : "bg-synthetic-yellow text-black",
              )}
              data-testid="recovery-remaining"
              data-remaining={status.remaining}
            >
              {remainingLabel(
                fresh ? { ...status, remaining: fresh.remaining, generatedAt: fresh.generatedAt } : status,
              )}
            </span>
          )
        }
      />

      <div className="space-y-4 px-5 py-4">
        <p className="text-sm leading-relaxed text-ink-2">
          {t("security.single_use_codes_for_when_you")}
        </p>

        {status === null ? (
          <div aria-busy="true"><Skeleton className="h-10 w-full" /></div>
        ) : fresh ? (
          <div className="@container space-y-3" data-testid="recovery-fresh">
            <div className="flex gap-2.5 border border-synthetic-yellow/50 bg-synthetic-yellow/[0.06] px-3 py-3 text-sm text-ink">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
              <p>
                {tx("security.keep_them_offline_somewhere_only_you", { mark: <span className="font-semibold">{t("security.save_these_now_they_won_t")}</span> })}
              </p>
            </div>
            <ol
              className="grid grid-cols-1 gap-px border border-border bg-border @md:grid-cols-2"
              aria-label={t("security.your_new_recovery_codes")}
            >
              {fresh.codes.map((code, i) => (
                <li
                  key={code}
                  className="flex items-center gap-2 bg-bg px-3 py-2.5 font-mono text-sm tracking-[0.06em] text-ink tabular-nums"
                  data-testid="recovery-code"
                >
                  <span className="w-4 text-right text-[11px] text-muted">{i + 1}</span>
                  <span className="min-w-0 whitespace-nowrap select-all" data-testid="recovery-code-value">
                    {code}
                  </span>
                </li>
              ))}
            </ol>
            <div className="grid gap-2 sm:grid-cols-2">
              <Button variant="secondary" onClick={() => void copy()} data-testid="recovery-copy">
                {copied ? (
                  <Check className="size-4 text-synthetic-yellow" aria-hidden />
                ) : (
                  <Copy className="size-4" aria-hidden />
                )}
                {copied ? t("security.copied") : t("security.copy_all")}
              </Button>
              <Button variant="secondary" onClick={download} data-testid="recovery-download">
                <Download className="size-4" aria-hidden />
                {t("security.download_txt")}
              </Button>
            </div>
            <Button
              className="w-full bg-synthetic-yellow font-semibold tracking-wide text-black uppercase hover:bg-synthetic-yellow-hover"
              onClick={() => {
                setFresh(null);
                setNotice({ tone: "success", text: t("security.your_recovery_codes_are_saved_each") });
              }}
              data-testid="recovery-done"
            >
              {t("security.i_ve_saved_them")}
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            {status.generatedAt ? (
              <p className="text-xs text-muted tabular-nums" data-testid="recovery-generated-at">
                {tx("security.generated", { generatedAt: formatWhen(status.generatedAt), choice: status.remaining === 0
                  ? t("security.every_code_has_been_used_generate")
                  : low
                    ? t("security.running_low_generate_a_new_set")
                    : null })}
              </p>
            ) : null}
            {strongFactor ? null : (
              <p className="text-xs leading-relaxed text-muted" data-testid="recovery-needs-factor">
                {t("security.codes_stand_in_for_a_passkey")}
              </p>
            )}
            {confirming ? (
              <div
                className="space-y-3 border border-warning/40 bg-warning-soft/40 p-3"
                role="group"
                aria-label={t("security.confirm_new_recovery_codes")}
              >
                <p className="text-sm text-ink">
                  {tx("security.generate_a_new_set_your_working", { choice: status.remaining === 1 ? t("security.unused_code_stops") : t("security.unused_codes_stop", { remaining: status.remaining }) })}
                </p>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Button
                    onClick={() => void generate()}
                    loading={generating}
                    className="bg-synthetic-yellow font-semibold text-black hover:bg-synthetic-yellow-hover"
                    data-testid="recovery-confirm"
                  >
                    {t("security.generate_new_codes")}
                  </Button>
                  <Button variant="secondary" onClick={() => setConfirming(false)} disabled={generating}>
                    {t("security.cancel")}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                size="lg"
                className="w-full bg-synthetic-yellow font-semibold tracking-wide text-black uppercase hover:bg-synthetic-yellow-hover"
                loading={generating}
                disabled={!strongFactor}
                onClick={() => {
                  setNotice(null);
                  if (status.generatedAt !== null && status.remaining > 0) setConfirming(true);
                  else void generate();
                }}
                data-testid="recovery-generate"
              >
                {status.generatedAt === null ? t("security.generate_recovery_codes") : t("security.generate_new_codes")}
              </Button>
            )}
          </div>
        )}

        {notice ? (
          <Alert tone={notice.tone} className="text-left">
            <span data-testid="recovery-status">{notice.text}</span>
          </Alert>
        ) : null}
      </div>
    </Card>
  );
}
