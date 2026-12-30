"use client";

import { BadgeCheck, Check, Landmark, X } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import {
  VERIFICATION_LABELS,
  bankName,
  isInFlight,
  maskedClabe,
  verificationMessage,
  verificationTone,
  type VerificationTone,
} from "@/lib/linked-accounts";
import type { ClabeVerification, ClabeVerificationStatus } from "@/types/wealth";
import { t } from "@/lib/i18n";
import { dateFormat } from "@/lib/i18n/format";

/*
 * The pieces the Account page's linked-accounts section and the Withdrawal
 * Drawer share (Sovereign Gold: square, black and charcoal, gold for what is
 * in progress, green for what is confirmed in the client's name).
 */

const TONES: Record<VerificationTone, string> = {
  progress: "border-synthetic-yellow/50 bg-synthetic-yellow/10 text-synthetic-yellow",
  success: "border-verified/40 bg-verified-soft text-verified",
  danger: "border-danger/40 bg-danger-soft text-danger",
  muted: "border-border-strong bg-surface-2 text-muted",
};

/** A verification's status as a square badge; in flight, with a pulse. */
export function VerificationBadge({ status }: { status: ClabeVerificationStatus }) {
  const tone = verificationTone(status);
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center gap-1.5 border px-2 py-1 text-[10px] font-semibold tracking-[0.16em] uppercase",
        TONES[tone],
      )}
      data-testid="verification-badge"
      data-status={status}
    >
      {tone === "progress" ? (
        <span aria-hidden className="size-1.5 bg-synthetic-yellow motion-safe:animate-pulse" />
      ) : null}
      {VERIFICATION_LABELS[status]}
    </span>
  );
}

/** The seal of an account the bank confirmed in the client's name. */
export function InYourNameSeal() {
  return (
    <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold tracking-[0.18em] text-gain uppercase">
      <BadgeCheck className="size-3.5" aria-hidden />
      {t("account.verification.in_name")}
    </span>
  );
}

/** Linked automatically in the demo: never in production. */
export function DemoTag() {
  return (
    <span
      className="border border-border-strong px-1.5 py-0.5 text-[9px] font-semibold tracking-[0.18em] text-muted uppercase"
      title={t("account.verification.demo_title")}
    >
      {t("account.verification.demo")}
    </span>
  );
}

/** The bank's square mark: gold, or grey for an account that was not linked. */
export function BankMark({ muted = false }: { muted?: boolean }) {
  return (
    <span
      aria-hidden
      className={cx(
        "grid size-10 shrink-0 place-items-center border border-border bg-surface-2",
        muted ? "text-muted" : "text-synthetic-yellow",
      )}
    >
      <Landmark className="size-5" />
    </span>
  );
}

const SHORT_DATE = dateFormat({
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "Dec 8, 14:05", in the reader's time zone. */
export function shortWhen(iso: string): string {
  return SHORT_DATE.format(new Date(iso));
}

/** One verification as a row: the bank, the CLABE's ending, the status and what it means. */
export function VerificationRow({ verification }: { verification: ClabeVerification }) {
  const { status } = verification;
  return (
    <li className="flex items-start gap-3.5 px-5 py-4" data-testid="verification-row" data-status={status}>
      <BankMark muted={!isInFlight(verification)} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p className="min-w-0 truncate font-semibold">
            {bankName(verification)}{" "}
            <span className="font-mono text-sm font-normal text-ink-2 tabular-nums">{maskedClabe(verification)}</span>
          </p>
          <VerificationBadge status={status} />
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted">{verificationMessage(status)}</p>
        <p className="mt-1 text-[11px] text-muted tabular-nums">
          {t("account.verification.requested")} {shortWhen(verification.requested_at)}
          {verification.completed_at ? ` · ${t("account.verification.finished")} ${shortWhen(verification.completed_at)}` : null}
        </p>
      </div>
    </li>
  );
}

type StepState = "done" | "current" | "todo" | "stopped";

const STEPS = [t("account.verification.requested"), t("account.verification.sent"), t("account.verification.holder"), t("account.verification.linked")] as const;

function stepStates(status: ClabeVerificationStatus): StepState[] {
  switch (status) {
    case "sending":
      return ["done", "current", "todo", "todo"];
    case "verifying":
      return ["done", "done", "current", "todo"];
    case "verified":
      return ["done", "done", "done", "done"];
    // The bank answered with someone else: it stopped at the holder.
    case "name_mismatch":
      return ["done", "done", "stopped", "todo"];
    // The cent did not arrive, or the holder never came: it stopped on the way.
    case "failed":
      return ["done", "stopped", "todo", "todo"];
  }
}

/** The four steps of a verification as a square timeline. */
export function VerificationProgress({ status }: { status: ClabeVerificationStatus }) {
  const states = stepStates(status);
  return (
    <ol className="grid grid-cols-4 gap-1.5" aria-label={t("account.verification.steps")} data-testid="verification-progress">
      {STEPS.map((label, i) => {
        const state = states[i] ?? "todo";
        return (
          <li key={label} className="min-w-0" aria-current={state === "current" ? "step" : undefined}>
            <span
              aria-hidden
              className={cx(
                "block h-0.5",
                state === "done" && (status === "verified" ? "bg-verified" : "bg-synthetic-yellow"),
                state === "current" && "bg-synthetic-yellow/60 motion-safe:animate-pulse",
                state === "stopped" && "bg-danger",
                state === "todo" && "bg-surface-2",
              )}
            />
            <span
              className={cx(
                "mt-1.5 flex items-center gap-1 text-[10px] leading-tight font-semibold tracking-[0.12em] uppercase",
                state === "done" ? "text-ink-2" : state === "current" ? "text-synthetic-yellow" : "text-muted",
                state === "stopped" && "text-danger",
              )}
            >
              {state === "done" ? <Check className="size-3 shrink-0" aria-hidden /> : null}
              {state === "stopped" ? <X className="size-3 shrink-0" aria-hidden /> : null}
              <span className="min-w-0">
                <span className="sr-only">{state === "done" ? t("account.linked.step_done") : state === "stopped" ? t("account.linked.step_stopped") : ""}</span>
                {label}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
