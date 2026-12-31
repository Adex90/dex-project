"use client";

import { useEffect, useState } from "react";
import { ShieldCheck, ShieldQuestion } from "lucide-react";

import { TierBadge } from "@/components/investor-profile/profile-result";
import { mexicoCityFormat } from "@/lib/time";
import { cx } from "@/components/ui/primitives";
import { QUESTIONS, answerLabel, verifyProfileChain, type ChainCheck } from "@/lib/investor-profile";
import { shortHash } from "@/lib/vault";
import type { InvestorProfile } from "@/types/investor-profile";

/*
 * The version seal and the history.
 *
 * The seal is computed here, in the browser: every version's hash is
 * recomputed with WebCrypto from the fields on screen (the `SC-PERFIL-v1`
 * payload) and every link checked down to the genesis. The server's own
 * check (`chain_verified`) shows beside it. Neutral words either way: a
 * record that does not verify "could not be verified".
 */

const WHEN = mexicoCityFormat(
  {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  },
  "en-US",
);

export function ProfileSeal({ profile }: { profile: InvestorProfile }) {
  const [check, setCheck] = useState<ChainCheck | null>(null);

  useEffect(() => {
    let alive = true;
    setCheck(null);
    verifyProfileChain(profile)
      .then((result) => {
        if (alive) setCheck(result);
      })
      .catch(() => {
        if (alive) setCheck({ status: "broken", checked: 0, complete: false, brokenAt: null });
      });
    return () => {
      alive = false;
    };
  }, [profile]);

  const current = profile.current;
  if (current === null) return null;
  const verified = check?.status === "verified" && profile.chain_verified;
  const Icon = verified || check === null ? ShieldCheck : ShieldQuestion;

  return (
    <section
      className={cx("border bg-bg p-4", verified ? "border-synthetic-yellow" : "border-border")}
      data-testid="profile-seal"
      data-status={check === null ? "checking" : verified ? "verified" : "unverified"}
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <Icon className={cx("mt-0.5 size-5 shrink-0", verified ? "text-synthetic-yellow" : "text-muted")} aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">Version seal</p>
          <p className="text-sm font-semibold text-ink">
            {check === null
              ? "Checking every version in your browser…"
              : verified
                ? `Version ${current.version} verified in your browser`
                : "This record could not be verified"}
          </p>
          <p className="text-xs leading-relaxed text-muted">
            {check === null
              ? "Recomputing SHA-256 of each version and its link to the one before."
              : check.status === "verified"
                ? `${check.checked} ${check.checked === 1 ? "version" : "versions"} recomputed with SHA-256, each linked to the one before${check.complete ? ", down to the first" : ""}. Server check: ${profile.chain_verified ? "verified" : "not verified"}.`
                : `Version ${check.brokenAt ?? "?"} does not match its seal. Contact support before relying on it.`}
          </p>
          <p className="font-mono text-[11px] break-all text-ink-2" title={current.hash}>
            {current.hash}
          </p>
        </div>
      </div>
    </section>
  );
}

export function ProfileHistory({ profile }: { profile: InvestorProfile }) {
  if (profile.history.length === 0) return null;
  return (
    <section className="border border-border bg-surface" aria-labelledby="profile-history-title">
      <header className="flex items-center justify-between border-b border-border px-4 py-3 sm:px-5">
        <h3 id="profile-history-title" className="text-sm font-semibold text-ink">
          History
        </h3>
        <span className="text-xs text-muted tabular-nums">
          {profile.versions} {profile.versions === 1 ? "version" : "versions"}
        </span>
      </header>
      <ol className="divide-y divide-border">
        {profile.history.map((v) => (
          <li key={v.version} data-testid="profile-history-row" data-version={v.version}>
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none focus-visible:ring-inset sm:px-5">
                <span className="w-8 shrink-0 font-mono text-xs font-semibold text-synthetic-yellow">v{v.version}</span>
                <TierBadge tier={v.risk_profile} size="sm" />
                <span className="font-mono text-xs text-ink-2 tabular-nums">{v.score}/15</span>
                <span className="ml-auto min-w-0 truncate text-right text-xs text-muted">
                  {WHEN.format(new Date(v.created_at))}
                </span>
              </summary>
              <div className="space-y-2 bg-bg px-4 pt-1 pb-4 sm:px-5">
                <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                  {QUESTIONS.map((q) => (
                    <div key={q.key} className="flex min-w-0 justify-between gap-2 sm:block">
                      <dt className="text-muted">{q.title}</dt>
                      <dd className="text-right text-ink sm:text-left">{answerLabel(q.key, v.answers[q.key])}</dd>
                    </div>
                  ))}
                </dl>
                <p className="text-[11px] text-muted">
                  {[v.device, v.ip].filter(Boolean).join(" · ") || "Recorded without a session"}
                </p>
                <p className="font-mono text-[11px] text-ink-2">
                  {shortHash(v.hash, 10, 8)} ← {shortHash(v.previous_hash, 10, 8)}
                </p>
              </div>
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}
