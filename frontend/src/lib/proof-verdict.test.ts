/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import { proofVerdict, type CutAnchor, type LocalCheck, type VerdictInput } from "./proof-verdict.ts";

const cut: CutAnchor = {
  id: "c0000000-0000-4000-8000-000000000001",
  merkle_root: "ab".repeat(32),
  num_hojas: 3,
  total_pasivo: "1000.50000000",
  total_reserva: "1000.50000000",
  secuencia_ledger: 14,
  hash_ledger: "cd".repeat(32),
  secuencia_mercado: 2,
  hash_mercado: "ef".repeat(32),
  activos: [
    { ticker: "AGT1", merkle_root: "01".repeat(32), num_hojas: 1, total_cantidad: "12.00000000" },
    { ticker: "AUG1", merkle_root: "02".repeat(32), num_hojas: 2, total_cantidad: "2.53100000" },
  ],
};
const ACCOUNT = "a0000000-0000-4000-8000-000000000001";
const passed = (): LocalCheck => ({
  valid: true,
  rootMatches: true,
  totalMatches: true,
  leafHashMatches: true,
  shapeMatches: true,
});

const honest = (): VerdictInput => ({
  local: passed(),
  proof: { hoja: { cuenta_id: ACCOUNT }, corte: structuredClone(cut) },
  positions: [
    { ticker: "AGT1", cuenta_id: ACCOUNT, local: passed() },
    { ticker: "AUG1", cuenta_id: ACCOUNT, local: passed() },
  ],
  accountId: ACCOUNT,
  // The public copy, with the same amounts written differently and the assets in another order.
  publicCut: { ...structuredClone(cut), total_pasivo: "1000.5", activos: [...structuredClone(cut.activos!)].reverse() },
});

test("an honest proof for the customer's own account and positions verifies", () => {
  const v = proofVerdict(honest());
  assert.deepEqual(v, {
    ok: true,
    issues: [],
    positions: [
      { ticker: "AGT1", ok: true, issues: [] },
      { ticker: "AUG1", ok: true, issues: [] },
    ],
    currencies: [],
    gold: null,
  });
});

test("a cut from before positions (no anchor, no asset roots) still verifies the cash", () => {
  const old: CutAnchor = { ...cut, secuencia_mercado: null, hash_mercado: null, activos: [] };
  const v = proofVerdict({
    ...honest(),
    proof: { hoja: { cuenta_id: ACCOUNT }, corte: old },
    positions: [],
    publicCut: old,
  });
  assert.deepEqual(v, { ok: true, issues: [], positions: [], currencies: [], gold: null });
});

test("another customer's genuine leaf is rejected", () => {
  const input = honest();
  input.proof.hoja.cuenta_id = "b0000000-0000-4000-8000-000000000002";
  assert.deepEqual(proofVerdict(input).issues, ["WRONG_ACCOUNT"]);
  assert.equal(proofVerdict({ ...honest(), accountId: null }).ok, false);
  // The same for a position.
  const position = honest();
  position.positions![1]!.cuenta_id = "b0000000-0000-4000-8000-000000000002";
  const v = proofVerdict(position);
  assert.equal(v.ok, false);
  assert.deepEqual(v.positions[1], { ticker: "AUG1", ok: false, issues: ["WRONG_ACCOUNT"] });
});

test("a private root that differs from the public cut is rejected", () => {
  const input = honest();
  input.proof.corte.merkle_root = "ef".repeat(32);
  assert.deepEqual(proofVerdict(input).issues, ["PUBLIC_CUT_MISMATCH"]);
  const total = honest();
  total.publicCut = { ...cut, total_pasivo: "1001.50000000" };
  assert.deepEqual(proofVerdict(total).issues, ["PUBLIC_CUT_MISMATCH"]);
});

test("a private asset root, a missing one or a different market anchor is rejected", () => {
  const root = honest();
  root.proof.corte.activos![1]!.merkle_root = "ff".repeat(32);
  assert.deepEqual(proofVerdict(root).issues, ["PUBLIC_CUT_MISMATCH"]);
  const total = honest();
  total.proof.corte.activos![0]!.total_cantidad = "11.00000000";
  assert.deepEqual(proofVerdict(total).issues, ["PUBLIC_CUT_MISMATCH"]);
  const dropped = honest();
  dropped.publicCut!.activos = dropped.publicCut!.activos!.slice(1);
  assert.deepEqual(proofVerdict(dropped).issues, ["PUBLIC_CUT_MISMATCH"]);
  const anchor = honest();
  anchor.publicCut!.secuencia_mercado = 1;
  assert.deepEqual(proofVerdict(anchor).issues, ["PUBLIC_CUT_MISMATCH"]);
});

test("a position whose asset has no root in the cut fails on its own", () => {
  const input = honest();
  input.positions!.push({
    ticker: "CETES28",
    cuenta_id: ACCOUNT,
    local: { ...passed(), valid: false, rootMatches: false },
  });
  const v = proofVerdict(input);
  assert.equal(v.ok, false);
  assert.deepEqual(v.issues, []);
  assert.deepEqual(v.positions[2], { ticker: "CETES28", ok: false, issues: ["ROOT_MISMATCH", "ASSET_ROOT_MISSING"] });
});

test("without the public cut the verdict cannot be positive", () => {
  const v = proofVerdict({ ...honest(), publicCut: null });
  assert.equal(v.ok, false);
  assert.deepEqual(v.issues, ["PUBLIC_CUT_UNAVAILABLE"]);
});

test("path, shape, leaf hash and reserve failures are reported", () => {
  const input = honest();
  input.local = { valid: false, rootMatches: false, totalMatches: false, leafHashMatches: false, shapeMatches: false };
  input.proof.corte.total_reserva = "1000.00000000";
  input.publicCut = structuredClone(input.proof.corte);
  assert.deepEqual(proofVerdict(input).issues, [
    "ROOT_MISMATCH",
    "TOTAL_MISMATCH",
    "LEAF_HASH_MISMATCH",
    "PATH_SHAPE_MISMATCH",
    "RESERVE_SHORT",
  ]);
  const position = honest();
  position.positions![0]!.local = { ...passed(), valid: false, shapeMatches: false };
  assert.deepEqual(proofVerdict(position).positions[0], { ticker: "AGT1", ok: false, issues: ["PATH_SHAPE_MISMATCH"] });
});

test("the gold balance (0036) is judged against the gold root, and the snapshot's gold must be backed", () => {
  const oro = {
    metal: "XAU",
    merkle_root: "9".repeat(64),
    num_hojas: 2,
    total_pasivo_mg: "6072.329",
    total_reserva_mg: "6072.32900000",
    num_lingotes: 5,
    total_lingotes_mg: "4999500",
    hash_inventario: "8".repeat(64),
    secuencia_ledger: 9,
    hash_ledger: "7".repeat(64),
  };
  const withGold: CutAnchor = { ...cut, oro };
  const input = (corte: CutAnchor, publicCut: CutAnchor | null = corte): VerdictInput => ({
    ...honest(),
    proof: { hoja: { cuenta_id: ACCOUNT }, corte },
    gold: { cuenta_id: ACCOUNT, local: passed() },
    publicCut,
  });
  assert.deepEqual(proofVerdict(input(withGold)).gold, { ok: true, issues: [] });
  assert.equal(proofVerdict(input(withGold)).ok, true);
  // A proof without gold has no gold verdict.
  assert.equal(proofVerdict(honest()).gold, null);
  // No gold root in the snapshot.
  assert.deepEqual(proofVerdict(input(cut)).gold?.issues, ["GOLD_ROOT_MISSING"]);
  // The public copy differs in the gold tree: its root, its bars or its inventory, or it has none.
  for (const change of [
    { merkle_root: "6".repeat(64) },
    { num_lingotes: 4 },
    { total_lingotes_mg: "4999499" },
    { hash_inventario: "5".repeat(64) },
    { hash_ledger: "4".repeat(64) },
  ]) {
    const publicCut = { ...withGold, oro: { ...oro, ...change } };
    assert.ok(proofVerdict(input(withGold, publicCut)).issues.includes("PUBLIC_CUT_MISMATCH"), JSON.stringify(change));
  }
  assert.ok(proofVerdict(input(withGold, { ...withGold, oro: null })).issues.includes("PUBLIC_CUT_MISMATCH"));
  // Less in trust than owed, or bars lighter than the reserve: the snapshot's gold is not backed.
  for (const short of [{ total_reserva_mg: "6072.328" }, { total_lingotes_mg: "6072.328" }]) {
    const verdict = proofVerdict(input({ ...withGold, oro: { ...oro, ...short } }));
    assert.ok(verdict.issues.includes("GOLD_BACKING_SHORT") && !verdict.ok, JSON.stringify(short));
  }
  // That fails a client without gold too: the snapshot as a whole is short.
  const unbacked = { ...withGold, oro: { ...oro, total_lingotes_mg: "1" } };
  const noGold = proofVerdict({
    ...honest(),
    proof: { hoja: { cuenta_id: ACCOUNT }, corte: unbacked },
    publicCut: unbacked,
  });
  assert.deepEqual([noGold.ok, noGold.gold, noGold.issues], [false, null, ["GOLD_BACKING_SHORT"]]);
  // Someone else's gold leaf; a root that does not match.
  const theirs = proofVerdict({
    ...input(withGold),
    gold: { cuenta_id: "b0000000-0000-4000-8000-000000000002", local: passed() },
  });
  assert.deepEqual([theirs.ok, theirs.gold?.issues], [false, ["WRONG_ACCOUNT"]]);
  const broken = proofVerdict({
    ...input(withGold),
    gold: { cuenta_id: ACCOUNT, local: { ...passed(), valid: false, rootMatches: false } },
  });
  assert.deepEqual([broken.ok, broken.gold], [false, { ok: false, issues: ["ROOT_MISMATCH"] }]);
});

test("a USD balance (0030) is judged against its currency's root, whose custody covers it", () => {
  const usd = {
    moneda: "USD",
    merkle_root: "c".repeat(64),
    num_hojas: 2,
    total_pasivo: "142.10",
    total_reserva: "142.10",
    secuencia_ledger: 3,
    hash_ledger: "d".repeat(64),
  };
  const withUsd: CutAnchor = { ...cut, divisas: [usd] };
  const input = (corte: CutAnchor, publicCut: CutAnchor | null = corte): VerdictInput => ({
    ...honest(),
    proof: { hoja: { cuenta_id: ACCOUNT }, corte },
    currencies: [{ moneda: "USD", cuenta_id: ACCOUNT, local: passed() }],
    publicCut,
  });
  assert.deepEqual(proofVerdict(input(withUsd)).currencies, [{ moneda: "USD", ok: true, issues: [] }]);
  assert.equal(proofVerdict(input(withUsd)).ok, true);
  // No root for it in the snapshot.
  assert.deepEqual(proofVerdict(input(cut)).currencies[0]?.issues, ["CURRENCY_ROOT_MISSING"]);
  // The public copy differs in the USD tree.
  const otherPublic = { ...withUsd, divisas: [{ ...usd, merkle_root: "e".repeat(64) }] };
  assert.ok(proofVerdict(input(withUsd, otherPublic)).issues.includes("PUBLIC_CUT_MISMATCH"));
  // Custody in dollars short of what is owed in dollars.
  const short = { ...withUsd, divisas: [{ ...usd, total_reserva: "142.09" }] };
  assert.ok(proofVerdict(input(short)).issues.includes("RESERVE_SHORT"));
  // Someone else's USD leaf.
  const theirs = {
    ...input(withUsd),
    currencies: [{ moneda: "USD", cuenta_id: "b0000000-0000-4000-8000-000000000002", local: passed() }],
  };
  assert.deepEqual(proofVerdict(theirs).currencies[0]?.issues, ["WRONG_ACCOUNT"]);
  assert.equal(proofVerdict(theirs).ok, false);
});
