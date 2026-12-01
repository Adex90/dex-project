"use client";

import { Badge, cx, type Tone } from "@/components/ui/primitives";
import { CLASS_WORDS, MAX_SCORE, SUITABILITY_WORDS, TIER_WORDS, appliedCaps } from "@/lib/investor-profile";
import type { AssetClassGuidance, InvestorProfileAnswers, ProfileTier, Suitability } from "@/types/investor-profile";

/*
 * The result: the tier as a square gold badge, the score on a 15-cell meter,
 * what the tier means, the caps that applied, and what the profile allows
 * of each asset class with the assets that make it up today.
 */

const SUITABILITY_TONE: Readonly<Record<Suitability, Tone>> = {
  SUITABLE: "accent",
  LIMITED: "neutral",
  NOT_SUITABLE: "neutral",
};

/** The tier badge: the word in gold capitals inside a square frame. */
export function TierBadge({ tier, size = "lg" }: { tier: ProfileTier; size?: "lg" | "sm" }) {
  return (
    <span
      data-testid="profile-tier"
      data-tier={tier}
      className={cx(
        "inline-flex items-center border-2 border-synthetic-yellow font-mono font-bold tracking-[0.18em] text-synthetic-yellow uppercase",
        size === "lg" ? "px-3 py-1.5 text-lg" : "px-1.5 py-0.5 text-[10px]",
      )}
    >
      {TIER_WORDS[tier].label}
    </span>
  );
}

/** The score as fifteen square cells, the first `score` filled. */
export function ScoreMeter({ score }: { score: number }) {
  return (
    <div className="space-y-1.5">
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={MAX_SCORE}
        aria-valuenow={score}
        aria-label={`Score ${score} of ${MAX_SCORE}`}
        className="grid grid-cols-[repeat(15,minmax(0,1fr))] gap-0.5"
      >
        {Array.from({ length: MAX_SCORE }, (_, i) => (
          <span
            key={i}
            className={cx(
              "h-3",
              i < score ? "bg-synthetic-yellow" : "bg-surface-2",
              // The tier cut-offs: after 5 and after 10.
              i === 5 || i === 10 ? "ml-0.5" : "",
            )}
          />
        ))}
      </div>
      <div className="flex justify-between font-mono text-[10px] text-muted tabular-nums">
        <span>0</span>
        <span>
          <span data-testid="profile-score" className="font-semibold text-ink">
            {score}
          </span>{" "}
          / {MAX_SCORE}
        </span>
      </div>
    </div>
  );
}

/** The tier, the meter, the meaning and the caps of a set of answers. */
export function TierSummary({
  tier,
  score,
  answers,
}: {
  tier: ProfileTier;
  score: number;
  answers: InvestorProfileAnswers;
}) {
  const caps = appliedCaps(answers);
  return (
    <div className="space-y-4">
      <TierBadge tier={tier} />
      <ScoreMeter score={score} />
      <p className="text-sm leading-relaxed text-ink-2">{TIER_WORDS[tier].summary}</p>
      {caps.length > 0 ? (
        <div className="border-l-2 border-synthetic-yellow pl-3" data-testid="profile-caps">
          <p className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">Set by your answers</p>
          <ul className="mt-1 space-y-0.5 text-xs text-ink-2">
            {caps.map((cap) => (
              <li key={cap}>{cap}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/** What the profile allows of each asset class, steadiest first. */
export function SuitabilityGuidance({ guidance }: { guidance: AssetClassGuidance[] }) {
  return (
    <ul className="divide-y divide-border border border-border" data-testid="profile-guidance">
      {guidance.map((g) => (
        <li
          key={g.asset_class}
          data-testid="profile-guidance-row"
          data-class={g.asset_class}
          data-suitability={g.suitability}
          className={cx(
            "flex items-start justify-between gap-3 px-3 py-2.5",
            g.suitability === "NOT_SUITABLE" ? "opacity-70" : "",
          )}
        >
          <div className="min-w-0">
            <p className="text-sm font-semibold text-ink">{CLASS_WORDS[g.asset_class].label}</p>
            <p className="text-xs text-muted">{CLASS_WORDS[g.asset_class].detail}</p>
            {g.tickers.length > 0 ? (
              <p className="mt-1 font-mono text-[11px] text-ink-2">{g.tickers.join(" · ")}</p>
            ) : null}
          </div>
          <Badge tone={SUITABILITY_TONE[g.suitability]} className="shrink-0">
            {SUITABILITY_WORDS[g.suitability]}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
