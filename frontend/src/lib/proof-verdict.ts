/**
 * Verdict of the in-browser Proof of Reserve audit, as a pure function so it
 * can be unit-tested without a browser.
 *
 * Recomputing the Merkle path is not enough on its own. More checks keep a
 * dishonest server from fooling the customer:
 *
 * 1. **The leaf is this customer's.** The account id is hashed into every
 *    leaf. Without comparing it to the logged-in account, a custodian that left
 *    this customer out could show them another customer's genuine leaf with
 *    the same balance.
 * 2. **The roots are the public ones.** The cut in the authenticated proof,
 *    its asset roots included, must match the copy anyone can fetch without
 *    logging in (`GET /reserva/cortes/{id}`). Otherwise the custodian could build a
 *    private tree and root just for this customer.
 * 3. **The path has the leaf's shape.** Its left and right turns are the ones
 *    the leaf's index dictates in a tree of the published size.
 *
 * Positions (migration 0018) are judged one by one, each against its asset's
 * root, and so is each currency balance (migration 0030: the dollars) against
 * its currency's root, whose custody must also cover what is owed in it; the
 * audit passes only if the cash, every position and every currency pass. The
 * gold (migration 0036) is judged the same way against the gold tree's root,
 * and the snapshot's gold must be backed: the reserve held in trust covers the
 * milligrams owed, and the bars in custody weigh at least that reserve.
 */
import { compareAmounts } from "./decimal.ts";

export type VerdictIssue =
  | "ROOT_MISMATCH"
  | "TOTAL_MISMATCH"
  | "LEAF_HASH_MISMATCH"
  | "PATH_SHAPE_MISMATCH"
  | "WRONG_ACCOUNT"
  | "RESERVE_SHORT"
  | "ASSET_ROOT_MISSING"
  | "CURRENCY_ROOT_MISSING"
  | "GOLD_ROOT_MISSING"
  | "GOLD_BACKING_SHORT"
  | "PUBLIC_CUT_MISMATCH"
  | "PUBLIC_CUT_UNAVAILABLE";

export interface AssetAnchor {
  ticker: string;
  merkle_root: string;
  num_hojas: number;
  total_cantidad: string;
}

/** The tree of a currency in a cut (0030): its root, its total, its custody and its ledger anchor. */
export interface CurrencyAnchor {
  moneda: string;
  merkle_root: string;
  num_hojas: number;
  total_pasivo: string;
  total_reserva: string;
  secuencia_ledger: number;
  hash_ledger: string;
}

/** The gold tree of a cut (0036): its root, the milligrams owed, the reserve in trust, the bars and the gold ledger anchor. */
export interface GoldAnchor {
  metal: string;
  merkle_root: string;
  num_hojas: number;
  total_pasivo_mg: string;
  total_reserva_mg: string;
  num_lingotes: number;
  total_lingotes_mg: string;
  hash_inventario: string;
  secuencia_ledger: number;
  hash_ledger: string;
}

export interface CutAnchor {
  id: string;
  merkle_root: string;
  num_hojas: number;
  total_pasivo: string;
  total_reserva: string;
  secuencia_ledger: number;
  hash_ledger: string;
  /** Market ledger anchor and asset roots (0018); absent or empty before. */
  secuencia_mercado?: number | null;
  hash_mercado?: string | null;
  activos?: AssetAnchor[];
  /** One tree per currency (0030); absent or empty before. */
  divisas?: CurrencyAnchor[];
  /** The gold tree (0036); absent or null before. */
  oro?: GoldAnchor | null;
}

/** What the browser computed for one tree. */
export interface LocalCheck {
  valid: boolean;
  rootMatches: boolean;
  totalMatches: boolean;
  leafHashMatches: boolean | null;
  shapeMatches?: boolean | null;
}

export interface PositionInput {
  ticker: string;
  cuenta_id: string;
  local: LocalCheck;
}

export interface CurrencyInput {
  moneda: string;
  cuenta_id: string;
  local: LocalCheck;
}

export interface GoldInput {
  cuenta_id: string;
  local: LocalCheck;
}

export interface VerdictInput {
  local: LocalCheck;
  proof: { hoja: { cuenta_id: string }; corte: CutAnchor };
  positions?: PositionInput[];
  currencies?: CurrencyInput[];
  /** The gold balance's check, when the proof carries one (0036). */
  gold?: GoldInput | null;
  /** The logged-in customer's IFPE account id, from their own dashboard. */
  accountId: string | null;
  /** The same cut fetched from the public, unauthenticated endpoint. */
  publicCut: CutAnchor | null;
}

export interface PositionVerdict {
  ticker: string;
  ok: boolean;
  issues: VerdictIssue[];
}

export interface CurrencyVerdict {
  moneda: string;
  ok: boolean;
  issues: VerdictIssue[];
}

export interface GoldVerdict {
  ok: boolean;
  issues: VerdictIssue[];
}

export interface Verdict {
  ok: boolean;
  /** The cash leaf and the cut as a whole. */
  issues: VerdictIssue[];
  positions: PositionVerdict[];
  currencies: CurrencyVerdict[];
  /** Null when the proof carries no gold. */
  gold: GoldVerdict | null;
}

function sameAssets(a: AssetAnchor[] = [], b: AssetAnchor[] = []): boolean {
  if (a.length !== b.length) return false;
  const byTicker = new Map(b.map((x) => [x.ticker, x]));
  return a.every((x) => {
    const y = byTicker.get(x.ticker);
    return (
      y !== undefined &&
      x.merkle_root === y.merkle_root &&
      x.num_hojas === y.num_hojas &&
      compareAmounts(x.total_cantidad, y.total_cantidad) === 0
    );
  });
}

function sameCurrencies(a: CurrencyAnchor[] = [], b: CurrencyAnchor[] = []): boolean {
  if (a.length !== b.length) return false;
  const byCurrency = new Map(b.map((x) => [x.moneda, x]));
  return a.every((x) => {
    const y = byCurrency.get(x.moneda);
    return (
      y !== undefined &&
      x.merkle_root === y.merkle_root &&
      x.num_hojas === y.num_hojas &&
      compareAmounts(x.total_pasivo, y.total_pasivo) === 0 &&
      compareAmounts(x.total_reserva, y.total_reserva) === 0 &&
      x.secuencia_ledger === y.secuencia_ledger &&
      x.hash_ledger === y.hash_ledger
    );
  });
}

function sameGold(a: GoldAnchor | null = null, b: GoldAnchor | null = null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.metal === b.metal &&
    a.merkle_root === b.merkle_root &&
    a.num_hojas === b.num_hojas &&
    compareAmounts(a.total_pasivo_mg, b.total_pasivo_mg) === 0 &&
    compareAmounts(a.total_reserva_mg, b.total_reserva_mg) === 0 &&
    a.num_lingotes === b.num_lingotes &&
    compareAmounts(a.total_lingotes_mg, b.total_lingotes_mg) === 0 &&
    a.hash_inventario === b.hash_inventario &&
    a.secuencia_ledger === b.secuencia_ledger &&
    a.hash_ledger === b.hash_ledger
  );
}

/** The gold in trust covers what is owed, and the bars in custody weigh at least that reserve. */
export function goldBacked(oro: GoldAnchor): boolean {
  return (
    compareAmounts(oro.total_reserva_mg, oro.total_pasivo_mg) >= 0 &&
    compareAmounts(oro.total_lingotes_mg, oro.total_reserva_mg) >= 0
  );
}

function sameCut(a: CutAnchor, b: CutAnchor): boolean {
  return (
    a.id === b.id &&
    a.merkle_root === b.merkle_root &&
    a.num_hojas === b.num_hojas &&
    compareAmounts(a.total_pasivo, b.total_pasivo) === 0 &&
    compareAmounts(a.total_reserva, b.total_reserva) === 0 &&
    a.secuencia_ledger === b.secuencia_ledger &&
    a.hash_ledger === b.hash_ledger &&
    (a.secuencia_mercado ?? null) === (b.secuencia_mercado ?? null) &&
    (a.hash_mercado ?? null) === (b.hash_mercado ?? null) &&
    sameAssets(a.activos, b.activos) &&
    sameCurrencies(a.divisas, b.divisas) &&
    sameGold(a.oro, b.oro)
  );
}

function treeIssues(local: LocalCheck, cuentaId: string, accountId: string | null): VerdictIssue[] {
  const issues: VerdictIssue[] = [];
  if (!local.rootMatches) issues.push("ROOT_MISMATCH");
  if (!local.totalMatches) issues.push("TOTAL_MISMATCH");
  if (local.leafHashMatches === false) issues.push("LEAF_HASH_MISMATCH");
  if (local.shapeMatches === false) issues.push("PATH_SHAPE_MISMATCH");
  if (!accountId || cuentaId.toLowerCase() !== accountId.toLowerCase()) issues.push("WRONG_ACCOUNT");
  return issues;
}

export function proofVerdict({
  local,
  proof,
  positions = [],
  currencies = [],
  gold = null,
  accountId,
  publicCut,
}: VerdictInput): Verdict {
  const issues = treeIssues(local, proof.hoja.cuenta_id, accountId);
  const shortCurrency = (proof.corte.divisas ?? []).some((d) => compareAmounts(d.total_reserva, d.total_pasivo) < 0);
  if (compareAmounts(proof.corte.total_reserva, proof.corte.total_pasivo) < 0 || shortCurrency)
    issues.push("RESERVE_SHORT");
  if (proof.corte.oro && !goldBacked(proof.corte.oro)) issues.push("GOLD_BACKING_SHORT");
  if (!publicCut) issues.push("PUBLIC_CUT_UNAVAILABLE");
  else if (!sameCut(proof.corte, publicCut)) issues.push("PUBLIC_CUT_MISMATCH");

  const roots = new Set((proof.corte.activos ?? []).map((a) => a.ticker));
  const perPosition = positions.map((p) => {
    const found = treeIssues(p.local, p.cuenta_id, accountId);
    if (!roots.has(p.ticker)) found.push("ASSET_ROOT_MISSING");
    return { ticker: p.ticker, ok: p.local.valid && found.length === 0, issues: found };
  });
  const currencyRoots = new Set((proof.corte.divisas ?? []).map((d) => d.moneda));
  const perCurrency = currencies.map((c) => {
    const found = treeIssues(c.local, c.cuenta_id, accountId);
    if (!currencyRoots.has(c.moneda)) found.push("CURRENCY_ROOT_MISSING");
    return { moneda: c.moneda, ok: c.local.valid && found.length === 0, issues: found };
  });
  const perGold = gold
    ? (() => {
        const found = treeIssues(gold.local, gold.cuenta_id, accountId);
        if (!proof.corte.oro) found.push("GOLD_ROOT_MISSING");
        return { ok: gold.local.valid && found.length === 0, issues: found };
      })()
    : null;
  return {
    ok:
      local.valid &&
      issues.length === 0 &&
      perPosition.every((p) => p.ok) &&
      perCurrency.every((c) => c.ok) &&
      (perGold?.ok ?? true),
    issues,
    positions: perPosition,
    currencies: perCurrency,
    gold: perGold,
  };
}

/** Customer-facing explanation of each failed check. */
export const ISSUE_MESSAGES: Record<VerdictIssue, string> = {
  ROOT_MISMATCH: "The computed root does not match the published root.",
  TOTAL_MISMATCH: "The tree's total does not match the published total.",
  LEAF_HASH_MISMATCH: "Your leaf does not hash to the value our server sent.",
  PATH_SHAPE_MISMATCH: "The path's left and right turns do not match your leaf's position in the tree.",
  WRONG_ACCOUNT: "The proof is for a different account than yours.",
  RESERVE_SHORT: "The published cash in custody (pesos or dollars) is less than what is owed in it.",
  ASSET_ROOT_MISSING: "The snapshot publishes no root for this asset.",
  CURRENCY_ROOT_MISSING: "The snapshot publishes no root for this currency.",
  GOLD_ROOT_MISSING: "The snapshot publishes no root for gold.",
  GOLD_BACKING_SHORT:
    "The gold published as held in trust, or the bars backing it, weigh less than the gold owed to clients.",
  PUBLIC_CUT_MISMATCH: "The snapshot in your proof differs from the public copy of it.",
  PUBLIC_CUT_UNAVAILABLE: "The public copy of this snapshot could not be fetched, so the root cannot be confirmed.",
};
