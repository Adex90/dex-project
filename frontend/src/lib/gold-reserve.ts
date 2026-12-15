/**
 * The bars behind the allocated gold (migration 0036), checked in the browser.
 *
 * Each Proof of Reserve snapshot publishes the list of the bars in custody
 * (fiduciary, trust folio, refiner, serial number, fineness and fine weight;
 * never where a bar sits in the vault) and commits to it with a hash:
 *
 *   inventory = SHA256(field("SC-POR-v1:lingotes") | field(n) | bar_1 | ... | bar_n)
 *   bar       = field(fiduciary) | field(folio) | field(refiner) | field(serial number)
 *               | field(fineness, 1 decimal) | field(fine weight in mg, 8 decimals)
 *               | field("CUSTODIA", or "DEMOSTRACION" for a demo bar)
 *   field(v)  = <length of v in UTF-8 bytes> ":" v
 *
 * over the bars in the canonical order: folio, refiner and serial number,
 * byte by byte. It is `hash_inventario` in backend/src/reserva.rs and the
 * database's `ifpe.hash_inventario_corte`; over one trust's bars, it is the
 * hash its fiduciary can attest to.
 *
 * The browser rehashes the public list and compares it, with the number and
 * the fine weight of the bars, with what the snapshot published; checks that
 * the bars weigh at least the reserve held in trust and that the reserve
 * covers the gold owed to clients; and compares each trust's bars with the
 * latest attestation of its fiduciary. An attestation predates the snapshot,
 * so a difference with it is reported, never treated as a failure.
 */

import { compareAmounts } from "./decimal.ts";
import { scaled, unscaled } from "./gold.ts";
import { bytesToHex, defaultEngine, sha256, type Engine } from "./merkle-verifier.ts";
import type { GoldAnchor } from "./proof-verdict.ts";
import type { FideicomisoCorte, InventarioCorte, LingoteCorteVista } from "./api/types.ts";

/** What a bar commits to, in the inventory's encoding. */
export type BarFields = Pick<
  LingoteCorteVista,
  | "institucion_fiduciaria"
  | "folio_fideicomiso"
  | "refinador"
  | "numero_serie"
  | "ley"
  | "peso_fino_mg"
  | "es_demostracion"
>;

export type InventoryIssue =
  /** The list does not hash to the snapshot's inventory hash. */
  | "HASH_MISMATCH"
  /** It holds another number of bars than the snapshot published. */
  | "COUNT_MISMATCH"
  /** Its bars weigh another fine weight than the snapshot published. */
  | "WEIGHT_MISMATCH"
  /** The bars are not in the canonical order, or not numbered from 0. */
  | "ORDER_INVALID"
  /** The list's own totals (snapshot, hash, owed, reserve) are not the snapshot's. */
  | "TOTALS_MISMATCH"
  /** A trust's bars do not add up to what the list says of it, or a bar belongs to no listed trust. */
  | "TRUSTS_MISMATCH"
  /** The bars weigh less than the reserve held in trust. */
  | "BARS_SHORT"
  /** The reserve held in trust is less than the gold owed to clients. */
  | "RESERVE_SHORT";

export interface TrustAudit {
  institution: string;
  folio: string;
  contract: string;
  irrevocable: boolean;
  demo: boolean;
  /** Recomputed from the list. */
  bars: number;
  weightMg: string;
  hash: string;
  /** The list's figures for this trust are the recomputed ones. */
  matchesList: boolean;
  /** The fiduciary's latest attestation against the recomputed figures. */
  attestation: "matches" | "differs" | "none";
}

export interface InventoryAudit {
  /** Recomputed from the list. */
  hash: string;
  bars: number;
  weightMg: string;
  issues: InventoryIssue[];
  trusts: TrustAudit[];
  /** Any bar is a demo bar: it does not exist. */
  demo: boolean;
  ok: boolean;
  engine: Engine;
}

const encoder = new TextEncoder();

/** A field of the canonical payload: its length in UTF-8 bytes, a colon and the value (`nucleo.campo`). */
export function field(value: string): string {
  return `${encoder.encode(value).length}:${value}`;
}

/** Fields joined by "|", as the backend's `hash_campos` and the database's `concat_ws('|', ...)`. */
export function payload(fields: readonly string[]): string {
  return fields.map(field).join("|");
}

/** A decimal at exactly `scale` decimals, or an error: "999.9" at 1, "999900" at 8 is "999900.00000000". */
function canonical(value: string, scale: number, what: string): string {
  const units = scaled(value, scale);
  if (units === null) throw new Error(`invalid ${what}: ${value}`);
  return unscaled(units, scale);
}

/** The seven fields a bar commits to. */
export function barFields(bar: BarFields): string[] {
  return [
    bar.institucion_fiduciaria,
    bar.folio_fideicomiso,
    bar.refinador,
    bar.numero_serie,
    canonical(bar.ley, 1, "fineness"),
    canonical(bar.peso_fino_mg, 8, "fine weight"),
    bar.es_demostracion ? "DEMOSTRACION" : "CUSTODIA",
  ];
}

/** The inventory hash of these bars, in the order given. */
export async function inventoryHash(bars: readonly BarFields[], engine: Engine = defaultEngine()): Promise<string> {
  const fields = ["SC-POR-v1:lingotes", String(bars.length), ...bars.flatMap(barFields)];
  return bytesToHex(await sha256(encoder.encode(payload(fields)), engine));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

function orderKey(bar: BarFields): Uint8Array[] {
  return [bar.folio_fideicomiso, bar.refinador, bar.numero_serie].map((v) => encoder.encode(v));
}

/** Folio, refiner and serial number strictly increasing, byte by byte (`COLLATE "C"`): no bar twice. */
export function inCanonicalOrder(bars: readonly BarFields[]): boolean {
  for (let i = 1; i < bars.length; i++) {
    const [a, b] = [orderKey(bars[i - 1]!), orderKey(bars[i]!)];
    const c = compareBytes(a[0]!, b[0]!) || compareBytes(a[1]!, b[1]!) || compareBytes(a[2]!, b[2]!);
    if (c >= 0) return false;
  }
  return true;
}

/** The total fine weight of these bars, in milligrams at 8 decimals. */
export function totalWeightMg(bars: readonly BarFields[]): string {
  let units = 0n;
  for (const bar of bars) {
    const w = scaled(bar.peso_fino_mg, 8);
    if (w === null || w <= 0n) throw new Error(`invalid fine weight: ${bar.peso_fino_mg}`);
    units += w;
  }
  return unscaled(units, 8);
}

function sameHash(a: string | null | undefined, b: string): boolean {
  return typeof a === "string" && a.trim().toLowerCase() === b;
}

async function auditTrust(trust: FideicomisoCorte, bars: LingoteCorteVista[], engine: Engine): Promise<TrustAudit> {
  const hash = await inventoryHash(bars, engine);
  const weightMg = totalWeightMg(bars);
  const matchesList =
    bars.length === trust.num_lingotes &&
    compareAmounts(weightMg, trust.lingotes_mg) === 0 &&
    sameHash(trust.hash_inventario, hash);
  const a = trust.constancia;
  const attestation =
    a === null
      ? "none"
      : a.num_lingotes === bars.length &&
          compareAmounts(a.peso_fino_total_mg, weightMg) === 0 &&
          (a.hash_inventario === null || sameHash(a.hash_inventario, hash))
        ? "matches"
        : "differs";
  return {
    institution: trust.institucion_fiduciaria,
    folio: trust.folio_fideicomiso,
    contract: trust.tipo_contrato,
    irrevocable: trust.irrevocable,
    demo: trust.es_demostracion,
    bars: bars.length,
    weightMg,
    hash,
    matchesList,
    attestation,
  };
}

/**
 * The public list of a snapshot's bars, judged against the gold the snapshot
 * published (`cutId` and `gold`: from its public copy). Throws on a list
 * that cannot be read (a malformed weight or fineness).
 */
export async function auditInventory(
  inventory: InventarioCorte,
  cutId: string,
  gold: GoldAnchor,
  engine: Engine = defaultEngine(),
): Promise<InventoryAudit> {
  const bars = inventory.lingotes;
  const hash = await inventoryHash(bars, engine);
  const weightMg = totalWeightMg(bars);
  const issues: InventoryIssue[] = [];
  if (!sameHash(gold.hash_inventario, hash)) issues.push("HASH_MISMATCH");
  if (bars.length !== gold.num_lingotes) issues.push("COUNT_MISMATCH");
  if (compareAmounts(weightMg, gold.total_lingotes_mg) !== 0) issues.push("WEIGHT_MISMATCH");
  if (!inCanonicalOrder(bars) || !bars.every((bar, i) => bar.indice === i)) issues.push("ORDER_INVALID");
  if (
    inventory.corte_id !== cutId ||
    !sameHash(inventory.hash_inventario, gold.hash_inventario.trim().toLowerCase()) ||
    inventory.num_lingotes !== gold.num_lingotes ||
    compareAmounts(inventory.total_lingotes_mg, gold.total_lingotes_mg) !== 0 ||
    compareAmounts(inventory.total_pasivo_mg, gold.total_pasivo_mg) !== 0 ||
    compareAmounts(inventory.total_reserva_mg, gold.total_reserva_mg) !== 0
  ) {
    issues.push("TOTALS_MISMATCH");
  }

  // Each trust's bars, in the list's order (a subsequence of the canonical order).
  const byTrust = new Map<string, LingoteCorteVista[]>();
  const key = (institution: string, folio: string) => `${institution}\u0000${folio}`;
  for (const trust of inventory.fideicomisos)
    byTrust.set(key(trust.institucion_fiduciaria, trust.folio_fideicomiso), []);
  let orphan = false;
  for (const bar of bars) {
    const own = byTrust.get(key(bar.institucion_fiduciaria, bar.folio_fideicomiso));
    if (own) own.push(bar);
    else orphan = true;
  }
  const trusts = await Promise.all(
    inventory.fideicomisos.map((t) =>
      auditTrust(t, byTrust.get(key(t.institucion_fiduciaria, t.folio_fideicomiso)) ?? [], engine),
    ),
  );
  if (orphan || trusts.some((t) => !t.matchesList) || byTrust.size !== inventory.fideicomisos.length) {
    issues.push("TRUSTS_MISMATCH");
  }

  if (compareAmounts(weightMg, gold.total_reserva_mg) < 0) issues.push("BARS_SHORT");
  if (compareAmounts(gold.total_reserva_mg, gold.total_pasivo_mg) < 0) issues.push("RESERVE_SHORT");
  return {
    hash,
    bars: bars.length,
    weightMg,
    issues,
    trusts,
    demo: bars.some((b) => b.es_demostracion) || inventory.fideicomisos.some((t) => t.es_demostracion),
    ok: issues.length === 0,
    engine,
  };
}

/** Customer-facing explanation of each failed check of the bar list. */
export const INVENTORY_MESSAGES: Record<InventoryIssue, string> = {
  HASH_MISMATCH: "The list of bars does not hash to the inventory hash the snapshot published.",
  COUNT_MISMATCH: "The list holds a different number of bars than the snapshot published.",
  WEIGHT_MISMATCH: "The bars in the list weigh a different amount of fine gold than the snapshot published.",
  ORDER_INVALID: "The bars are not in the published order, or one appears twice.",
  TOTALS_MISMATCH: "The list's totals are not those of the published snapshot.",
  TRUSTS_MISMATCH: "A trust's bars do not add up to what the list says of it.",
  BARS_SHORT: "The bars weigh less than the gold held in trust.",
  RESERVE_SHORT: "The gold held in trust is less than the gold owed to clients.",
};
