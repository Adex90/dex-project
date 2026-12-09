"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { ArrowRight, Check, Loader2, RotateCcw, ShieldCheck, X } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { VerificationBadge, VerificationProgress } from "@/components/wealth/linked-account-parts";
import { describeError } from "@/lib/api/client";
import { clabeDigits, clabeEntryProblem, clabeInstitution } from "@/lib/clabe";
import { accountLabel, isInFlight, verificationMessage } from "@/lib/linked-accounts";
import type { ClabeVerification, LinkingLimits } from "@/types/wealth";

/*
 * Link a bank account (migration 0034): the client types the 18-digit CLABE
 * of an account in their own name; the bank sends it 1 cent by SPEI and, once
 * the receiving bank confirms who holds it, the account is linked.
 *
 * - The institution shows as soon as the first three digits are typed
 *   (Banxico's participant code, lib/banks.ts); the four groups of the CLABE
 *   (bank, plaza, account, check digit) fill in as it is typed, and the check
 *   digit is checked on the spot (the backend checks it again).
 * - Sending asks "Confirm it's you" first (step-up, the page's guard).
 * - Then the form follows that verification live (the store reloads on every
 *   step the vault's WebSocket announces, and every few seconds while it is in
 *   flight): sent, holder confirmed, linked; or not in the client's name, or
 *   not verified, with a way to try another CLABE.
 * - Never the name the bank reported: only whether it is the client's.
 */

export interface LinkAccountFormProps {
  /** Starts the verification (asking for step-up first); rejects with the error to show. */
  onLink: (clabe: string) => Promise<ClabeVerification>;
  /** The live verifications (store/linked-accounts.ts): the one started here is followed in it. */
  verifications: readonly ClabeVerification[];
  limits: LinkingLimits | null;
  /** The client's name as their verified identity has it: the account must be in it. */
  holderName: string | null;
  /** The verification ended linked; `label` names the action ("Withdraw to it", "Done"). */
  onLinked: (verification: ClabeVerification) => void;
  linkedLabel: string;
  /** Leaves the form (the section's Cancel, the drawer's back arrow). */
  onCancel?: () => void;
  /** Focus the CLABE field when the form appears. */
  autoFocus?: boolean;
}

const PRIMARY =
  "inline-flex h-12 min-w-0 flex-1 items-center justify-center gap-2 bg-synthetic-yellow px-4 text-sm font-bold tracking-[0.16em] text-black uppercase transition-colors hover:bg-synthetic-yellow-hover active:bg-synthetic-yellow-pressed focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40";

const SECONDARY =
  "inline-flex h-12 shrink-0 items-center justify-center gap-2 border border-border-strong px-4 text-sm font-semibold tracking-[0.12em] text-ink uppercase transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:opacity-40";

/** The CLABE's four groups and how many digits each takes. */
const GROUPS = [
  { label: "Bank", from: 0, to: 3 },
  { label: "Plaza", from: 3, to: 6 },
  { label: "Account", from: 6, to: 17 },
  { label: "Check", from: 17, to: 18 },
] as const;

export function LinkAccountForm({
  onLink,
  verifications,
  limits,
  holderName,
  onLinked,
  linkedLabel,
  onCancel,
  autoFocus = false,
}: LinkAccountFormProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const inputId = useId();
  const hintId = useId();
  const [digits, setDigits] = useState("");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [started, setStarted] = useState<ClabeVerification | null>(null);

  // The one started here, as the store has it now (the answer to the request until the list has it).
  const live = started ? (verifications.find((v) => v.id === started.id) ?? started) : null;
  const problem = clabeEntryProblem(digits);
  const institution = clabeInstitution(digits);
  const showProblem = problem !== null && problem !== "empty" && (tried || digits.length === 18);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  // Following a verification: its status takes the focus, so a screen reader hears it.
  useEffect(() => {
    if (started) statusRef.current?.focus();
  }, [started]);

  function onType(event: ChangeEvent<HTMLInputElement>) {
    const next = clabeDigits(event.target.value);
    if (next === null || busy) return;
    setDigits(next);
    setError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setTried(true);
    if (problem !== null) {
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setStarted(await onLink(digits));
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  function another() {
    setStarted(null);
    setDigits("");
    setTried(false);
    setError(null);
    // After the re-render shows the field again.
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }

  if (live) {
    const done = !isInFlight(live);
    return (
      <div className="space-y-4" data-testid="link-following" data-status={live.status}>
        <div
          ref={statusRef}
          tabIndex={-1}
          role="status"
          aria-live="polite"
          className="border border-border bg-surface-2 p-4 outline-none"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">{accountLabel(live)}</p>
            <VerificationBadge status={live.status} />
          </div>
          <div className="mt-4">
            <VerificationProgress status={live.status} />
          </div>
          <p className="mt-4 text-sm leading-relaxed text-ink-2" data-testid="link-following-message">
            {verificationMessage(live.status)}
          </p>
          {done ? null : (
            <p className="mt-2 text-xs leading-relaxed text-muted">
              You can close this: the verification carries on, and its status shows with your linked bank accounts.
            </p>
          )}
        </div>
        {live.status === "verified" ? (
          <div className="flex gap-2">
            <button type="button" onClick={() => onLinked(live)} className={PRIMARY} data-testid="link-linked-action">
              {linkedLabel}
              <ArrowRight className="size-4" aria-hidden />
            </button>
          </div>
        ) : (
          <div className="flex gap-2">
            {onCancel ? (
              <button
                type="button"
                onClick={onCancel}
                className={done ? SECONDARY : cx(SECONDARY, "flex-1")}
                data-testid="link-close"
              >
                Close
              </button>
            ) : null}
            {done ? (
              <button type="button" onClick={another} className={PRIMARY} data-testid="link-try-another">
                <RotateCcw className="size-4" aria-hidden />
                Try another CLABE
              </button>
            ) : null}
          </div>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4" data-testid="link-form">
      <div>
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={inputId} className="text-[11px] font-semibold tracking-[0.24em] text-muted uppercase">
            CLABE · 18 digits
          </label>
          <span className="font-mono text-[11px] text-muted tabular-nums" aria-hidden data-testid="link-count">
            {digits.length}/18
          </span>
        </div>
        <input
          ref={inputRef}
          id={inputId}
          value={digits}
          onChange={onType}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          placeholder="18 digits"
          aria-describedby={hintId}
          aria-invalid={showProblem || undefined}
          readOnly={busy}
          className={cx(
            "mt-2 h-14 w-full border bg-black px-4 font-mono text-lg tracking-[0.12em] text-ink tabular-nums caret-synthetic-yellow",
            "placeholder:text-muted/40 focus-visible:outline-none",
            showProblem ? "border-danger" : "border-border-strong focus:border-synthetic-yellow",
          )}
          data-testid="link-clabe"
        />
        <ClabeGroups digits={digits} problem={problem} recognized={institution?.name != null} />
        <p id={hintId} className="mt-3 min-h-5 text-sm" data-testid="link-bank" aria-live="polite">
          {institution ? (
            <span className="inline-flex flex-wrap items-baseline gap-x-2">
              <span className="font-semibold text-ink">{institution.name ?? `Bank ${institution.code}`}</span>
              <span className="font-mono text-xs text-muted">
                {institution.name ? `Banxico code ${institution.code}` : "Not in our list: any bank in Mexico works"}
              </span>
            </span>
          ) : (
            <span className="text-xs text-muted">The first 3 digits name the bank.</span>
          )}
        </p>
        {showProblem ? (
          <p className="mt-1 text-sm font-medium text-danger" data-testid="link-problem">
            {problem === "incomplete"
              ? `A CLABE has 18 digits; this one has ${digits.length}.`
              : "That isn't a valid CLABE: the last digit doesn't match. Check for a mistyped digit."}
          </p>
        ) : null}
      </div>

      <div className="flex items-start gap-2.5 border border-border bg-surface-2 px-3.5 py-3 text-xs leading-relaxed text-ink-2">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-synthetic-yellow" aria-hidden />
        <p>
          To confirm the account is yours, we send it 1 cent (MXN 0.01) by SPEI and your bank reports who holds it. It
          links only if the holder is you
          {holderName ? (
            <>
              , <span className="font-semibold text-ink">{holderName}</span>
            </>
          ) : null}
          . Your balance doesn&apos;t change.
        </p>
      </div>

      {limits ? (
        <p className="text-[11px] text-muted tabular-nums" data-testid="link-attempts">
          {limits.attempts_left} of {limits.attempts_per_day} verifications left in 24 hours
        </p>
      ) : null}

      {error !== null ? (
        <p
          role="alert"
          className="border border-danger/40 bg-danger-soft px-3 py-2.5 text-sm text-danger"
          data-testid="link-error"
        >
          {describeError(error)}
        </p>
      ) : null}

      <div className="flex gap-2">
        {onCancel ? (
          <button type="button" onClick={onCancel} disabled={busy} className={SECONDARY}>
            Cancel
          </button>
        ) : null}
        <button type="submit" disabled={busy || problem === "empty"} className={PRIMARY} data-testid="link-submit">
          {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
          {busy ? "Sending…" : "Verify with 1¢"}
        </button>
      </div>
    </form>
  );
}

/** The CLABE in its four groups, filling in as it is typed. */
function ClabeGroups({
  digits,
  problem,
  recognized,
}: {
  digits: string;
  problem: ReturnType<typeof clabeEntryProblem>;
  recognized: boolean;
}) {
  return (
    <div aria-hidden className="mt-2 grid grid-cols-[auto_auto_minmax(0,1fr)_auto] gap-1" data-testid="link-groups">
      {GROUPS.map((group) => {
        const part = digits.slice(group.from, group.to);
        const full = part.length === group.to - group.from;
        const check = group.label === "Check" && full;
        return (
          <div
            key={group.label}
            className={cx(
              "min-w-0 border px-1.5 py-1.5",
              check && problem === null
                ? "border-verified/50"
                : check
                  ? "border-danger/60"
                  : group.label === "Bank" && full && recognized
                    ? "border-synthetic-yellow/60"
                    : full
                      ? "border-border-strong"
                      : "border-border",
            )}
          >
            <span className="flex items-center gap-1 truncate font-mono text-xs text-ink-2 tabular-nums">
              {part || <span className="text-muted/40">{"·".repeat(Math.min(group.to - group.from, 3))}</span>}
              {check ? (
                problem === null ? (
                  <Check className="size-3 shrink-0 text-verified" />
                ) : (
                  <X className="size-3 shrink-0 text-danger" />
                )
              ) : null}
            </span>
            <span className="mt-0.5 block truncate text-[9px] font-semibold tracking-[0.16em] text-muted uppercase">
              {group.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
