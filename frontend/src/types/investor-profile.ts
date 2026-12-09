/**
 * Wire types of the investor profile (roadmap item 19, migration 0029;
 * backend/src/kyc/perfil_inversionista.rs):
 *
 * - `GET /api/v1/kyc/investor-profile`: the current version, the history
 *   (newest first), whether the chain re-computed on the server holds, and
 *   what the current profile allows of each asset class (`InvestorProfile`).
 * - `POST /api/v1/kyc/investor-profile`: the five answers
 *   (`InvestorProfileAnswers`); 201 with a new version, 200 when they are the
 *   answers already on record. Verified clients only.
 *
 * The score and the tier are computed by the database (methodology
 * `SC-PERFIL-v1`) and recomputed by the backend; lib/investor-profile.ts
 * recomputes them once more and verifies every hash of the chain in the
 * browser, so each version carries every field of its payload.
 *
 * Validated whole by lib/investor-profile.ts before anything renders it.
 */

/** When the client will need most of this money. */
export const HORIZONS = [
  "LESS_THAN_1_YEAR",
  "ONE_TO_THREE_YEARS",
  "THREE_TO_FIVE_YEARS",
  "MORE_THAN_FIVE_YEARS",
] as const;
export type Horizon = (typeof HORIZONS)[number];

/** What matters most for this money. */
export const OBJECTIVES = ["PRESERVE_CAPITAL", "INCOME", "BALANCED", "GROWTH"] as const;
export type Objective = (typeof OBJECTIVES)[number];

/** How much of it the client might need in the next 12 months. */
export const LIQUIDITY_NEEDS = ["ALL", "MORE_THAN_HALF", "LESS_THAN_HALF", "NONE"] as const;
export type LiquidityNeed = (typeof LIQUIDITY_NEEDS)[number];

/** How much the client has invested in markets. */
export const EXPERIENCE_LEVELS = ["NONE", "BASIC", "INTERMEDIATE", "ADVANCED"] as const;
export type ExperienceLevel = (typeof EXPERIENCE_LEVELS)[number];

/** What the client would do if the portfolio fell 20% in a month. */
export const DRAWDOWN_REACTIONS = ["SELL_ALL", "SELL_SOME", "HOLD", "BUY_MORE"] as const;
export type DrawdownReaction = (typeof DRAWDOWN_REACTIONS)[number];

/** The five answers, each option worth its position (0 to 3). */
export interface InvestorProfileAnswers {
  horizon: Horizon;
  objective: Objective;
  liquidity: LiquidityNeed;
  experience: ExperienceLevel;
  drawdown: DrawdownReaction;
}

/** The profile the answers give. */
export const PROFILE_TIERS = ["CONSERVATIVE", "MODERATE", "GROWTH"] as const;
export type ProfileTier = (typeof PROFILE_TIERS)[number];

/** The asset classes the guidance covers, from the steadiest to the most volatile. */
export const ASSET_CLASSES = ["FIXED_INCOME", "FIXED_TERM", "COMMODITIES", "FUNDS", "EQUITIES"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export const SUITABILITIES = ["SUITABLE", "LIMITED", "NOT_SUITABLE"] as const;
export type Suitability = (typeof SUITABILITIES)[number];

/** One version of the profile, with every field its hash covers. */
export interface InvestorProfileVersion {
  version: number;
  answers: InvestorProfileAnswers;
  /** 0 to 15. */
  score: number;
  /** The wire name the backend gives the tier. */
  risk_profile: ProfileTier;
  methodology: string;
  /** ISO 8601, microseconds included. */
  created_at: string;
  /** `created_at` in microseconds since 1970, exact: the value in the payload. */
  created_at_micros: string;
  /** The session, IP and device that answered. */
  session_id: string | null;
  ip: string | null;
  device: string | null;
  previous_hash: string;
  hash: string;
}

/** An asset class, what the current profile allows of it, and the assets that make it up today. */
export interface AssetClassGuidance {
  asset_class: AssetClass;
  suitability: Suitability;
  tickers: string[];
}

export interface InvestorProfile {
  /** Part of every version's payload. */
  client_id: string;
  methodology: string;
  max_score: number;
  /** The client may answer (identity verified). */
  can_submit: boolean;
  current: InvestorProfileVersion | null;
  /** Newest first (the latest 100). */
  history: InvestorProfileVersion[];
  /** How many versions exist in all. */
  versions: number;
  /** The server re-computed every hash and link from the genesis. */
  chain_verified: boolean;
  /** Empty until the first answers. */
  guidance: AssetClassGuidance[];
}
