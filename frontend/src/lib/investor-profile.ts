/**
 * The investor profile (roadmap item 19, migration 0029;
 * types/investor-profile.ts): the questions and their words, the
 * methodology `SC-PERFIL-v1` (the same as the database's and the backend's),
 * strict validation of what the API answers, and the browser's own check of
 * the version chain.
 *
 * - **The methodology.** Each answer is worth its position (0 to 3); the
 *   score is the sum (0 to 15): 0-5 Conservative, 6-10 Moderate, 11-15
 *   Growth. Two caps rule over the score: money needed within a year, or all
 *   of it within the year, is Conservative; no market experience, or selling
 *   everything after a 20% fall, is at most Moderate. The page previews the
 *   tier as the client answers; the database decides it on save.
 * - **Validation.** A payload is accepted whole or not at all: each
 *   version's score and tier must be the ones its answers give, its
 *   timestamps must agree, the history must be consecutive and the current
 *   version must be the newest.
 * - **The seal.** Every version's hash is recomputed here with WebCrypto from
 *   the fields the page shows (`SC-PERFIL-v1` payload, the database codes in
 *   Spanish), and each link to the previous version is checked down to the
 *   genesis. The server checks the same chain on its side (`chain_verified`).
 * - **Words.** Never "risk": on a client's screen the word belongs to no one
 *   (tipping-off rules), so the tiers are simply Conservative, Moderate and
 *   Growth, and the questions speak of time, needs and price swings.
 *
 * Pure functions with relative `.ts` imports, so `node --test` runs them.
 */

import { bytesToHex, sha256, type Engine } from "./merkle-verifier.ts";
import { isOneOf, isRecord, isText } from "./vault.ts";
import {
  ASSET_CLASSES,
  DRAWDOWN_REACTIONS,
  EXPERIENCE_LEVELS,
  HORIZONS,
  LIQUIDITY_NEEDS,
  OBJECTIVES,
  PROFILE_TIERS,
  SUITABILITIES,
  type AssetClass,
  type AssetClassGuidance,
  type InvestorProfile,
  type InvestorProfileAnswers,
  type InvestorProfileVersion,
  type ProfileTier,
  type Suitability,
} from "../types/investor-profile.ts";

/** The investor profile page, in the Account group of the navigation. */
export const INVESTOR_PROFILE_PATH = "/dashboard/investor-profile";
export const METHODOLOGY = "SC-PERFIL-v1";
export const MAX_SCORE = 15;
/** The first version's previous hash. */
export const GENESIS = "0".repeat(64);

// ---------------------------------------------------------------------------
// The questions
// ---------------------------------------------------------------------------

export type QuestionKey = keyof InvestorProfileAnswers;

export interface QuestionOption<V extends string = string> {
  value: V;
  label: string;
}

export interface Question<V extends string = string> {
  key: QuestionKey;
  /** The short name: "Time horizon". */
  title: string;
  /** What the client is asked. */
  prompt: string;
  /** From the most cautious (0 points) to the most willing (3). */
  options: readonly QuestionOption<V>[];
}

export const QUESTIONS: readonly Question[] = [
  {
    key: "horizon",
    title: "Time horizon",
    prompt: "When will you need most of this money?",
    options: [
      { value: "LESS_THAN_1_YEAR", label: "Within a year" },
      { value: "ONE_TO_THREE_YEARS", label: "In 1 to 3 years" },
      { value: "THREE_TO_FIVE_YEARS", label: "In 3 to 5 years" },
      { value: "MORE_THAN_FIVE_YEARS", label: "In more than 5 years" },
    ],
  },
  {
    key: "objective",
    title: "Primary objective",
    prompt: "What matters most for this money?",
    options: [
      { value: "PRESERVE_CAPITAL", label: "Keeping what I have" },
      { value: "INCOME", label: "A steady income" },
      { value: "BALANCED", label: "A balance of income and growth" },
      { value: "GROWTH", label: "Growth over the long term" },
    ],
  },
  {
    key: "liquidity",
    title: "Liquidity needs",
    prompt: "How much of it might you need in the next 12 months?",
    options: [
      { value: "ALL", label: "All of it" },
      { value: "MORE_THAN_HALF", label: "More than half" },
      { value: "LESS_THAN_HALF", label: "Less than half" },
      { value: "NONE", label: "None of it" },
    ],
  },
  {
    key: "experience",
    title: "Market experience",
    prompt: "How much have you invested in markets?",
    options: [
      { value: "NONE", label: "Not yet" },
      { value: "BASIC", label: "Some: savings and fixed income" },
      { value: "INTERMEDIATE", label: "Regularly: funds and stocks" },
      { value: "ADVANCED", label: "A lot: I follow markets closely" },
    ],
  },
  {
    key: "drawdown",
    title: "Drawdown tolerance",
    prompt: "If your investments fell 20% in a month, what would you do?",
    options: [
      { value: "SELL_ALL", label: "Sell everything" },
      { value: "SELL_SOME", label: "Sell some" },
      { value: "HOLD", label: "Hold and wait" },
      { value: "BUY_MORE", label: "Buy more" },
    ],
  },
];

const OPTIONS: Readonly<Record<QuestionKey, readonly string[]>> = {
  horizon: HORIZONS,
  objective: OBJECTIVES,
  liquidity: LIQUIDITY_NEEDS,
  experience: EXPERIENCE_LEVELS,
  drawdown: DRAWDOWN_REACTIONS,
};

/** The codes the database stores (and the payload hashes), position by position. */
const DB_CODES: Readonly<Record<QuestionKey, readonly string[]>> = {
  horizon: ["MENOS_DE_1", "DE_1_A_3", "DE_3_A_5", "MAS_DE_5"],
  objective: ["PRESERVAR", "INGRESOS", "EQUILIBRIO", "CRECIMIENTO"],
  liquidity: ["TODO", "MAS_DE_LA_MITAD", "MENOS_DE_LA_MITAD", "NADA"],
  experience: ["NINGUNA", "BASICA", "INTERMEDIA", "AVANZADA"],
  drawdown: ["VENDER_TODO", "VENDER_PARTE", "MANTENER", "COMPRAR_MAS"],
};

const TIER_DB: Readonly<Record<ProfileTier, string>> = {
  CONSERVATIVE: "CONSERVADOR",
  MODERATE: "MODERADO",
  GROWTH: "CRECIMIENTO",
};

const KEYS: readonly QuestionKey[] = ["horizon", "objective", "liquidity", "experience", "drawdown"];

/** An answer's points: its position among the options (0 to 3). */
export function points(key: QuestionKey, value: string): number {
  return OPTIONS[key].indexOf(value);
}

// ---------------------------------------------------------------------------
// SC-PERFIL-v1
// ---------------------------------------------------------------------------

/** The score and the tier the answers give (as `kyc.puntaje_perfil` and `kyc.nivel_perfil`). */
export function scoreAnswers(a: InvestorProfileAnswers): { score: number; tier: ProfileTier } {
  const score = KEYS.reduce((sum, key) => sum + points(key, a[key]), 0);
  let tier: ProfileTier;
  if (a.horizon === "LESS_THAN_1_YEAR" || a.liquidity === "ALL" || score <= 5) tier = "CONSERVATIVE";
  else if (score <= 10 || a.experience === "NONE" || a.drawdown === "SELL_ALL") tier = "MODERATE";
  else tier = "GROWTH";
  return { score, tier };
}

/** The answers so far: complete ones only. */
export type DraftAnswers = Partial<InvestorProfileAnswers>;

/** The answers when every question has one; null otherwise. */
export function completeAnswers(draft: DraftAnswers): InvestorProfileAnswers | null {
  for (const key of KEYS) {
    if (!isOneOf(OPTIONS[key], draft[key])) return null;
  }
  return draft as InvestorProfileAnswers;
}

export function answersEqual(a: InvestorProfileAnswers, b: InvestorProfileAnswers): boolean {
  return KEYS.every((key) => a[key] === b[key]);
}

/** Which caps applied: what the page explains under the result. */
export function appliedCaps(a: InvestorProfileAnswers): string[] {
  const caps: string[] = [];
  if (a.horizon === "LESS_THAN_1_YEAR") caps.push("You need most of this money within a year.");
  if (a.liquidity === "ALL") caps.push("You might need all of it within 12 months.");
  if (a.experience === "NONE") caps.push("You have not invested in markets yet.");
  if (a.drawdown === "SELL_ALL") caps.push("You would sell everything after a 20% fall.");
  return caps;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export const TIER_WORDS: Readonly<Record<ProfileTier, { label: string; summary: string }>> = {
  CONSERVATIVE: {
    label: "Conservative",
    summary: "Keeping your capital comes first: government fixed income at the core, little exposure to price swings.",
  },
  MODERATE: {
    label: "Moderate",
    summary: "A balance: fixed income at the core, room for commodities and fixed-term, and a small share of equities.",
  },
  GROWTH: {
    label: "Growth",
    summary: "Growth over the long term: every asset class fits, and you can ride out price swings.",
  },
};

export const CLASS_WORDS: Readonly<Record<AssetClass, { label: string; detail: string }>> = {
  FIXED_INCOME: { label: "Government fixed income", detail: "Treasury bills: a known yield, short terms." },
  FIXED_TERM: { label: "Fixed-term investments", detail: "A set rate until maturity, with no early withdrawal." },
  COMMODITIES: { label: "Commodities", detail: "Tokenized gold and silver: prices move every day." },
  FUNDS: { label: "Funds", detail: "A basket of assets in one position." },
  EQUITIES: { label: "Equities", detail: "Shares of companies: the widest price swings." },
};

export const SUITABILITY_WORDS: Readonly<Record<Suitability, string>> = {
  SUITABLE: "Suitable",
  LIMITED: "Small share",
  NOT_SUITABLE: "Not suitable",
};

/** The label of an answer, for the history and the summary. */
export function answerLabel(key: QuestionKey, value: string): string {
  return QUESTIONS.find((q) => q.key === key)?.options.find((o) => o.value === value)?.label ?? value;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MICROS_RE = /^-?[0-9]{1,19}$/;
const TICKER_RE = /^[A-Z0-9]{1,20}$/;

function parseAnswers(value: unknown): InvestorProfileAnswers | null {
  if (!isRecord(value)) return null;
  // Exactly the five: an unknown field is a payload we do not understand.
  if (Object.keys(value).length !== KEYS.length) return null;
  const draft: DraftAnswers = {};
  for (const key of KEYS) {
    const v = value[key];
    if (!isOneOf(OPTIONS[key], v)) return null;
    (draft as Record<QuestionKey, string>)[key] = v;
  }
  return draft as InvestorProfileAnswers;
}

function isNullableText(value: unknown, max: number): value is string | null {
  return value === null || isText(value, max);
}

export function parseProfileVersion(value: unknown): InvestorProfileVersion | null {
  if (!isRecord(value)) return null;
  const { version, score, risk_profile, methodology, created_at, created_at_micros, session_id, ip, device } = value;
  const { previous_hash, hash } = value;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null;
  const answers = parseAnswers(value.answers);
  if (answers === null) return null;
  if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > MAX_SCORE) return null;
  if (!isOneOf(PROFILE_TIERS, risk_profile) || methodology !== METHODOLOGY) return null;
  // The score and the tier are the ones the answers give: nothing else is believed.
  const expected = scoreAnswers(answers);
  if (expected.score !== score || expected.tier !== risk_profile) return null;
  if (!isText(created_at, 40) || !Number.isFinite(Date.parse(created_at))) return null;
  if (typeof created_at_micros !== "string" || !MICROS_RE.test(created_at_micros)) return null;
  // The exact microseconds and the timestamp agree (the timestamp to the millisecond).
  const micros = BigInt(created_at_micros);
  const millis = micros / 1000n - (micros < 0n && micros % 1000n !== 0n ? 1n : 0n);
  if (millis !== BigInt(Date.parse(created_at))) return null;
  if (!(session_id === null || (typeof session_id === "string" && UUID_RE.test(session_id)))) return null;
  if (!isNullableText(ip, 45) || !isNullableText(device, 80)) return null;
  if (typeof previous_hash !== "string" || !HASH_RE.test(previous_hash)) return null;
  if (typeof hash !== "string" || !HASH_RE.test(hash)) return null;
  return {
    version,
    answers,
    score,
    risk_profile,
    methodology,
    created_at,
    created_at_micros,
    session_id,
    ip,
    device,
    previous_hash,
    hash,
  };
}

function parseGuidance(value: unknown): AssetClassGuidance | null {
  if (!isRecord(value)) return null;
  const { asset_class, suitability, tickers } = value;
  if (!isOneOf(ASSET_CLASSES, asset_class) || !isOneOf(SUITABILITIES, suitability)) return null;
  if (!Array.isArray(tickers) || tickers.length > 100) return null;
  if (!tickers.every((t): t is string => typeof t === "string" && TICKER_RE.test(t))) return null;
  return { asset_class, suitability, tickers };
}

export function parseInvestorProfile(value: unknown): InvestorProfile | null {
  if (!isRecord(value)) return null;
  const { client_id, methodology, max_score, can_submit, versions, chain_verified } = value;
  if (typeof client_id !== "string" || !UUID_RE.test(client_id)) return null;
  if (methodology !== METHODOLOGY || max_score !== MAX_SCORE) return null;
  if (typeof can_submit !== "boolean" || typeof chain_verified !== "boolean") return null;
  if (typeof versions !== "number" || !Number.isSafeInteger(versions) || versions < 0) return null;
  if (!Array.isArray(value.history) || !Array.isArray(value.guidance)) return null;

  const history: InvestorProfileVersion[] = [];
  for (const raw of value.history) {
    const v = parseProfileVersion(raw);
    if (v === null) return null;
    history.push(v);
  }
  // Newest first, consecutive, ending at the newest version there is.
  if (history.length > versions) return null;
  if (history.some((v, i) => v.version !== versions - i)) return null;
  const current = value.current === null ? null : parseProfileVersion(value.current);
  if (value.current !== null && current === null) return null;
  if ((current === null) !== (versions === 0)) return null;
  if (current !== null && current.hash !== history[0]?.hash) return null;

  const guidance: AssetClassGuidance[] = [];
  for (const raw of value.guidance) {
    const g = parseGuidance(raw);
    if (g === null || guidance.some((x) => x.asset_class === g.asset_class)) return null;
    guidance.push(g);
  }
  // Guidance only once there is a profile.
  if ((guidance.length === 0) !== (current === null)) return null;

  return {
    client_id,
    methodology,
    max_score,
    can_submit,
    current,
    history,
    versions,
    chain_verified,
    guidance,
  };
}

// ---------------------------------------------------------------------------
// The seal: SC-PERFIL-v1, recomputed in the browser
// ---------------------------------------------------------------------------

function field(value: string | null): string {
  if (value === null) return "~";
  return `${new TextEncoder().encode(value).length}:${value}`;
}

/** The canonical payload of a version (as `kyc.payload_perfil`, migration 0029). */
export function profilePayload(clientId: string, v: InvestorProfileVersion): string {
  return [
    METHODOLOGY,
    clientId,
    String(v.version),
    v.created_at_micros,
    ...KEYS.map((key) => DB_CODES[key][points(key, v.answers[key])] ?? "?"),
    String(v.score),
    TIER_DB[v.risk_profile],
    v.methodology,
    v.session_id,
    v.ip,
    v.device,
    v.previous_hash,
  ]
    .map(field)
    .join("|");
}

export async function versionHash(clientId: string, v: InvestorProfileVersion, engine?: Engine): Promise<string> {
  return bytesToHex(await sha256(new TextEncoder().encode(profilePayload(clientId, v)), engine));
}

export interface ChainCheck {
  /** `empty`: nothing to check yet. */
  status: "verified" | "broken" | "empty";
  /** How many versions were recomputed. */
  checked: number;
  /** The history reaches the first version, so the check reached the genesis. */
  complete: boolean;
  /** The first version that does not hold, if any. */
  brokenAt: number | null;
}

/**
 * Recomputes each version's hash from its fields and checks each link: every
 * version points at the hash of the one before it, and the first at the
 * genesis.
 */
export async function verifyProfileChain(profile: InvestorProfile, engine?: Engine): Promise<ChainCheck> {
  const ascending = [...profile.history].reverse();
  const first = ascending[0];
  if (first === undefined) return { status: "empty", checked: 0, complete: true, brokenAt: null };
  const complete = first.version === 1;
  let previous: string | null = complete ? GENESIS : null;
  for (const v of ascending) {
    const linked = previous === null || v.previous_hash === previous;
    const own = (await versionHash(profile.client_id, v, engine)) === v.hash;
    if (!linked || !own) return { status: "broken", checked: ascending.length, complete, brokenAt: v.version };
    previous = v.hash;
  }
  return { status: "verified", checked: ascending.length, complete, brokenAt: null };
}
