/** Run with: npm test */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  GENESIS,
  QUESTIONS,
  answerLabel,
  answersEqual,
  appliedCaps,
  completeAnswers,
  parseInvestorProfile,
  parseProfileVersion,
  profilePayload,
  scoreAnswers,
  verifyProfileChain,
  versionHash,
} from "./investor-profile.ts";
import {
  DRAWDOWN_REACTIONS,
  EXPERIENCE_LEVELS,
  HORIZONS,
  LIQUIDITY_NEEDS,
  OBJECTIVES,
  type InvestorProfileAnswers,
  type InvestorProfileVersion,
  type ProfileTier,
} from "../types/investor-profile.ts";

const CLIENT = "a0000000-0000-0000-0000-00000000000a";
const SESSION = "5a000000-0000-0000-0000-000000000001";

const MODERATE: InvestorProfileAnswers = {
  horizon: "THREE_TO_FIVE_YEARS",
  objective: "BALANCED",
  liquidity: "LESS_THAN_HALF",
  experience: "BASIC",
  drawdown: "SELL_SOME",
};
const GROWTH: InvestorProfileAnswers = {
  horizon: "MORE_THAN_FIVE_YEARS",
  objective: "GROWTH",
  liquidity: "NONE",
  experience: "ADVANCED",
  drawdown: "BUY_MORE",
};

function all(): InvestorProfileAnswers[] {
  const out: InvestorProfileAnswers[] = [];
  for (const horizon of HORIZONS)
    for (const objective of OBJECTIVES)
      for (const liquidity of LIQUIDITY_NEEDS)
        for (const experience of EXPERIENCE_LEVELS)
          for (const drawdown of DRAWDOWN_REACTIONS) out.push({ horizon, objective, liquidity, experience, drawdown });
  return out;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A version as the API would send it, its hash computed by Node's own SHA-256. */
function version(n: number, answers: InvestorProfileAnswers, previous: string, micros: bigint): InvestorProfileVersion {
  const { score, tier } = scoreAnswers(answers);
  const v: InvestorProfileVersion = {
    version: n,
    answers,
    score,
    risk_profile: tier,
    methodology: "SC-PERFIL-v1",
    created_at: new Date(Number(micros / 1000n)).toISOString(),
    created_at_micros: micros.toString(),
    session_id: SESSION,
    ip: "203.0.113.7",
    device: "Chrome on macOS",
    previous_hash: previous,
    hash: "",
  };
  v.hash = sha(profilePayload(CLIENT, v));
  return v;
}

function chain(): [InvestorProfileVersion, InvestorProfileVersion] {
  const v1 = version(1, MODERATE, GENESIS, 1_795_000_000_123_456n);
  const v2 = version(2, GROWTH, v1.hash, 1_795_100_000_000_001n);
  return [v2, v1];
}

/** The API's answer with that history (newest first). */
function profile(history: InvestorProfileVersion[], versions = history.length): Record<string, unknown> {
  return {
    client_id: CLIENT,
    methodology: "SC-PERFIL-v1",
    max_score: 15,
    can_submit: true,
    current: history[0] ?? null,
    history,
    versions,
    chain_verified: true,
    guidance:
      history.length === 0
        ? []
        : [
            { asset_class: "FIXED_INCOME", suitability: "SUITABLE", tickers: ["CETES28", "SCT28"] },
            { asset_class: "FIXED_TERM", suitability: "SUITABLE", tickers: [] },
            { asset_class: "EQUITIES", suitability: "LIMITED", tickers: ["STSLA"] },
          ],
  };
}

test("five questions, four options each, in the order of the contract", () => {
  assert.deepEqual(
    QUESTIONS.map((q) => q.key),
    ["horizon", "objective", "liquidity", "experience", "drawdown"],
  );
  const contract = [HORIZONS, OBJECTIVES, LIQUIDITY_NEEDS, EXPERIENCE_LEVELS, DRAWDOWN_REACTIONS];
  QUESTIONS.forEach((q, i) => {
    assert.deepEqual(
      q.options.map((o) => o.value),
      [...(contract[i] ?? [])],
    );
    assert.ok(q.prompt.endsWith("?"));
  });
  assert.equal(answerLabel("drawdown", "HOLD"), "Hold and wait");
  // Never "risk" on a client's screen (tipping-off rules), nor the other words.
  const words = JSON.stringify(QUESTIONS).toLowerCase();
  for (const w of ["risk", "alert", "aml", "frozen", "suspicious"]) assert.ok(!words.includes(w), w);
});

test("the score is the sum of the positions, and the cut-offs", () => {
  assert.deepEqual(scoreAnswers(MODERATE), { score: 8, tier: "MODERATE" });
  assert.deepEqual(scoreAnswers(GROWTH), { score: 15, tier: "GROWTH" });
  const at = (horizon: InvestorProfileAnswers["horizon"], objective: InvestorProfileAnswers["objective"]) =>
    scoreAnswers({ horizon, objective, liquidity: "LESS_THAN_HALF", experience: "INTERMEDIATE", drawdown: "HOLD" });
  assert.deepEqual(at("THREE_TO_FIVE_YEARS", "BALANCED"), { score: 10, tier: "MODERATE" });
  assert.deepEqual(at("MORE_THAN_FIVE_YEARS", "BALANCED"), { score: 11, tier: "GROWTH" });
  assert.deepEqual(
    scoreAnswers({
      horizon: "ONE_TO_THREE_YEARS",
      objective: "INCOME",
      liquidity: "MORE_THAN_HALF",
      experience: "BASIC",
      drawdown: "SELL_SOME",
    }),
    { score: 5, tier: "CONSERVATIVE" },
  );
});

test("the caps rule over the score", () => {
  assert.deepEqual(scoreAnswers({ ...GROWTH, horizon: "LESS_THAN_1_YEAR" }), { score: 12, tier: "CONSERVATIVE" });
  assert.equal(scoreAnswers({ ...GROWTH, liquidity: "ALL" }).tier, "CONSERVATIVE");
  assert.equal(scoreAnswers({ ...GROWTH, experience: "NONE" }).tier, "MODERATE");
  assert.equal(scoreAnswers({ ...GROWTH, drawdown: "SELL_ALL" }).tier, "MODERATE");
  assert.deepEqual(appliedCaps({ ...GROWTH, horizon: "LESS_THAN_1_YEAR", drawdown: "SELL_ALL" }), [
    "You need most of this money within a year.",
    "You would sell everything after a 20% fall.",
  ]);
  assert.deepEqual(appliedCaps(GROWTH), []);
});

test("the 1,024 combinations split as the database's (502 / 421 / 101), and more willing never lowers the tier", () => {
  const combos = all();
  assert.equal(combos.length, 1024);
  const count = (t: ProfileTier) => combos.filter((a) => scoreAnswers(a).tier === t).length;
  assert.deepEqual([count("CONSERVATIVE"), count("MODERATE"), count("GROWTH")], [502, 421, 101]);
  const rank: Record<ProfileTier, number> = { CONSERVATIVE: 0, MODERATE: 1, GROWTH: 2 };
  const lists = {
    horizon: HORIZONS,
    objective: OBJECTIVES,
    liquidity: LIQUIDITY_NEEDS,
    experience: EXPERIENCE_LEVELS,
    drawdown: DRAWDOWN_REACTIONS,
  } as const;
  for (const a of combos) {
    for (const key of Object.keys(lists) as (keyof typeof lists)[]) {
      const options: readonly string[] = lists[key];
      const next = options[options.indexOf(a[key]) + 1];
      if (next === undefined) continue;
      const up = { ...a, [key]: next } as InvestorProfileAnswers;
      assert.ok(rank[scoreAnswers(up).tier] >= rank[scoreAnswers(a).tier], `${JSON.stringify(a)} ${key}`);
    }
  }
});

test("complete answers only, and equality ignores nothing", () => {
  assert.equal(completeAnswers({ horizon: "LESS_THAN_1_YEAR" }), null);
  assert.equal(completeAnswers({ ...MODERATE, drawdown: "PANIC" as never }), null);
  assert.deepEqual(completeAnswers({ ...MODERATE }), MODERATE);
  assert.ok(answersEqual(MODERATE, { ...MODERATE }));
  assert.ok(!answersEqual(MODERATE, { ...MODERATE, drawdown: "HOLD" }));
});

test("the payload is the database's, field by field (the same string the backend pins)", () => {
  const v = version(2, MODERATE, GENESIS, 1_795_000_000_123_456n);
  const nil = "00000000-0000-0000-0000-000000000000";
  assert.equal(
    profilePayload(nil, { ...v, session_id: null }),
    `12:SC-PERFIL-v1|36:${nil}|1:2|16:1795000000123456|8:DE_3_A_5|10:EQUILIBRIO|17:MENOS_DE_LA_MITAD` +
      `|6:BASICA|12:VENDER_PARTE|1:8|8:MODERADO|12:SC-PERFIL-v1|~|11:203.0.113.7|15:Chrome on macOS|64:${GENESIS}`,
  );
  // Lengths are in bytes, as octet_length counts them.
  assert.match(profilePayload(CLIENT, { ...v, device: "Teléfono" }), /\|9:Teléfono\|/);
});

test("the browser's hash is SHA-256 of the payload, with WebCrypto and with the fallback", async () => {
  const [v2] = chain();
  const expected = sha(profilePayload(CLIENT, v2));
  assert.equal(await versionHash(CLIENT, v2, "webcrypto"), expected);
  assert.equal(await versionHash(CLIENT, v2, "js"), expected);
});

test("a valid profile is accepted whole; no profile yet is valid too", () => {
  const p = parseInvestorProfile(profile(chain()));
  assert.ok(p);
  assert.equal(p.current?.version, 2);
  assert.equal(p.current?.risk_profile, "GROWTH");
  assert.equal(p.history.length, 2);
  assert.equal(p.guidance[2]?.suitability, "LIMITED");
  const none = parseInvestorProfile(profile([]));
  assert.ok(none);
  assert.equal(none.current, null);
});

test("anything incoherent rejects the whole profile", () => {
  const [v2, v1] = chain();
  const bad = (history: unknown[], extra: Record<string, unknown> = {}) =>
    parseInvestorProfile({ ...profile(chain()), history, current: history[0] ?? null, ...extra });
  // A score or a tier the answers do not give.
  assert.equal(bad([{ ...v2, score: 14 }, v1]), null);
  assert.equal(bad([{ ...v2, risk_profile: "MODERATE" }, v1]), null);
  // An answer outside the options, a missing one, an extra one.
  assert.equal(bad([{ ...v2, answers: { ...GROWTH, horizon: "MAS_DE_5" } }, v1]), null);
  const four: Record<string, unknown> = { ...GROWTH };
  delete four.drawdown;
  assert.equal(bad([{ ...v2, answers: four }, v1]), null);
  assert.equal(bad([{ ...v2, answers: { ...GROWTH, age: "30" } }, v1]), null);
  // Timestamps that disagree; a hash that is not one.
  assert.equal(bad([{ ...v2, created_at_micros: "1795100009000001" }, v1]), null);
  assert.equal(bad([{ ...v2, hash: "XYZ" }, v1]), null);
  // The history out of order, with a gap, or a current version that is not the newest.
  assert.equal(bad([v1, v2]), null);
  assert.equal(bad([v2], { versions: 3 }), null);
  assert.equal(parseInvestorProfile({ ...profile(chain()), current: v1 }), null);
  // Guidance without a profile; a class twice.
  assert.equal(parseInvestorProfile({ ...profile([]), guidance: profile(chain()).guidance }), null);
  const twice = [
    { asset_class: "EQUITIES", suitability: "LIMITED", tickers: [] },
    { asset_class: "EQUITIES", suitability: "SUITABLE", tickers: [] },
  ];
  assert.equal(parseInvestorProfile({ ...profile(chain()), guidance: twice }), null);
  // Another methodology.
  assert.equal(parseInvestorProfile({ ...profile(chain()), methodology: "SC-PERFIL-v2" }), null);
  assert.equal(parseProfileVersion({ ...v1, methodology: "X" }), null);
});

test("the seal: every hash and every link down to the genesis", async () => {
  const ok = parseInvestorProfile(profile(chain()));
  assert.ok(ok);
  assert.deepEqual(await verifyProfileChain(ok), { status: "verified", checked: 2, complete: true, brokenAt: null });

  // A field changed after the fact: its own hash no longer matches.
  const [v2, v1] = chain();
  const tampered = parseInvestorProfile(profile([v2, { ...v1, device: "Other" }]));
  assert.ok(tampered);
  assert.deepEqual(await verifyProfileChain(tampered), {
    status: "broken",
    checked: 2,
    complete: true,
    brokenAt: 1,
  });
  // A version re-linked elsewhere: its hash is recomputed for the new link, but the link breaks.
  const relinked = version(2, GROWTH, "f".repeat(64), 1_795_100_000_000_001n);
  const broken = parseInvestorProfile(profile([relinked, v1]));
  assert.ok(broken);
  assert.equal((await verifyProfileChain(broken)).brokenAt, 2);

  // Only the latest versions: verified as far as they go, not down to the genesis.
  const v3 = version(3, MODERATE, v2.hash, 1_795_200_000_000_000n);
  const partial = parseInvestorProfile(profile([v3, v2], 3));
  assert.ok(partial);
  assert.deepEqual(await verifyProfileChain(partial), {
    status: "verified",
    checked: 2,
    complete: false,
    brokenAt: null,
  });
  const empty = parseInvestorProfile(profile([]));
  assert.ok(empty);
  assert.equal((await verifyProfileChain(empty)).status, "empty");
});
