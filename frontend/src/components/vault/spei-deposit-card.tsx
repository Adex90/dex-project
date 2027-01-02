"use client";

import { placeholderRef } from "@/lib/motion";
import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Check, Copy } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { formatClabe, isValidClabe } from "@/lib/clabe";
import { writeToClipboard } from "@/lib/clipboard";
import { t } from "@/lib/i18n";

/*
 * SPEI Deposit Card: where the client sees, and copies in one tap, the CLABE
 * that receives transfers into the vault.
 *
 * A deposit slip on the lightest paper, under an ink bar: the CLABE in full,
 * who receives it, at which institution, and the one primary action, Copy
 * CLABE, over a perforated edge.
 *
 * The CLABE is grouped for reading (bank · plaza · account · check digit)
 * but copied as the 18 bare digits banks expect. It is checked against its
 * check digit before the copy button appears: a corrupted CLABE would send
 * money nowhere, so the card warns instead of offering it.
 */

/** How long "Copied!" stays before the button returns to "Copy". */
const FEEDBACK_MS = 2000;

type CopyState = "idle" | "copied" | "failed";

export interface SpeiDepositCardProps {
  /** The client's 18-digit CLABE, unformatted. */
  clabe: string;
  /** The account holder's name, as the sender has to write it. */
  beneficiary: string | null;
  /** The institution that holds the CLABE, as the sender's bank shows it. */
  bankName: string;
  className?: string;
}

export function SpeiDepositCard({ clabe, beneficiary, bankName, className }: SpeiDepositCardProps) {
  const titleId = useId();
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const resetTimer = useRef<number | null>(null);
  const valid = isValidClabe(clabe);

  // Never leave a pending reset behind when the card unmounts.
  useEffect(
    () => () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    },
    [],
  );

  async function copyClabe() {
    const copied = await writeToClipboard(clabe);
    setCopyState(copied ? "copied" : "failed");
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopyState("idle"), FEEDBACK_MS);
  }

  return (
    <section
      aria-labelledby={titleId}
      className={cx("border-t-2 border-ink bg-slip p-5 text-ink sm:p-6", className)}
    >
      <h2 id={titleId} className="text-base font-semibold tracking-tight">
        {t("dashboard.spei.title")}
      </h2>
      <p className="mt-1 text-sm text-muted">{t("dashboard.spei.send")}</p>

      <div className="mt-5 border-t border-rule pt-4">
        <p className="text-[11px] font-medium tracking-[0.18em] text-muted uppercase">CLABE</p>
        {/* Never truncated: the full number must be readable before anyone sends money to it. */}
        <p
          className="mt-2 font-mono text-lg tracking-[0.06em] text-ink tabular-nums select-all sm:text-xl"
          data-testid="spei-clabe"
        >
          {formatClabe(clabe)}
        </p>
        {valid ? <CopyButton copied={copyState === "copied"} onCopy={copyClabe} /> : null}

        {valid && copyState === "failed" ? (
          <p className="mt-3 text-xs text-danger">
            {t("dashboard.spei.copy_failed_select")}
          </p>
        ) : null}
        {!valid ? (
          <p className="mt-3 flex gap-2 text-xs leading-relaxed text-danger" role="alert">
            <AlertTriangle className="mt-px size-4 shrink-0" aria-hidden />
            {t("dashboard.spei.bad_clabe")}
          </p>
        ) : null}
      </div>

      <dl className="mt-5 space-y-2 text-sm">
        {beneficiary ? (
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <dt className="text-muted">{t("dashboard.spei.beneficiary")}</dt>
            <dd className="text-right font-medium break-words text-ink" data-testid="spei-beneficiary">
              {beneficiary}
            </dd>
          </div>
        ) : null}
        <div className="flex flex-wrap items-baseline justify-between gap-x-4">
          <dt className="text-muted">{t("dashboard.spei.institution")}</dt>
          <dd className="text-right font-medium text-ink" data-testid="spei-bank">
            {bankName === "STP" ? "Sistema de Transferencias y Pagos (STP)" : bankName}
          </dd>
        </div>
      </dl>

      <p className="mt-4 text-xs leading-relaxed text-muted">{t("dashboard.spei.enter")}</p>
      <p className="mt-4 border-t border-dashed border-control pt-3 text-xs font-medium text-ink-2" data-testid="spei-terms">
        {t("dashboard.spei.terms")}
      </p>

      {/* Announced to screen readers: the visible t("dashboard.spei.copied") alone may not be. */}
      <p className="sr-only" role="status">
        {copyState === "copied"
          ? t("dashboard.spei.copied_sr")
          : copyState === "failed"
            ? t("dashboard.spei.copy_failed")
            : ""}
      </p>
    </section>
  );
}

/* ------------------------------------------------------------------------ */

function CopyButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  return (
    <button
      type="button"
      onClick={onCopy}
      data-testid="spei-copy"
      className={cx(
        // Full width and 44 px tall: one obvious, comfortable tap target at any card width.
        "mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 px-4 text-sm font-semibold transition",
        // Solid brand yellow, black text: the primary action. Pressing darkens it; the
        // confirmation keeps the yellow and swaps the icon and the words.
        "bg-action text-action-ink hover:bg-action-hover",
        "focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none",
        "active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100",
      )}
    >
      {/* Keyed so that the new words fade in over the old ones' place. */}
      <span key={String(copied)} className="copy-swap inline-flex items-center gap-2">
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {copied ? t("dashboard.spei.copied") : t("dashboard.spei.copy")}
      </span>
    </button>
  );
}

/** Placeholder with the same footprint, for while the account loads. */
export function SpeiDepositCardSkeleton({ className }: { className?: string }) {
  return (
    <div className={cx("bg-surface p-5 sm:p-6", className)} role="status" aria-busy="true">
      <span className="sr-only">{t("dashboard.spei.loading")}</span>
      <div ref={placeholderRef} aria-hidden className="skeleton">
        <div>
          <div className="space-y-2 pt-1">
            <div className="h-4 w-36 bg-surface-2" />
            <div className="h-3 w-3/4 bg-surface-2" />
          </div>
        </div>
        <div className="mt-6 h-[92px] bg-surface-2" />
        <div className="mt-5 h-4 bg-surface-2" />
      </div>
    </div>
  );
}
