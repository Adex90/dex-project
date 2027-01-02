/**
 * Logic of the gold custody tab of the operations console: reading a pasted
 * bar list and checking a form before it is sent. The API and then the
 * database check everything again (backend/src/oro/fideicomisos.rs, migration
 * 0036); this only tells the operator sooner. Pure functions with relative
 * `.ts` imports, so `node --test` runs them.
 */
import { scaled, unscaled } from "./gold.ts";
import type { BarFields } from "./gold-reserve.ts";
import type { AttestationInput, BarBatchInput, CustodyBar, CustodyTrust, NewBar } from "../types/gold-custody.ts";
import { t } from "./i18n/index.ts";
import { isOne } from "./i18n/format.ts";

/** Bars per batch, as the API (`MAX_LOTE`). */
export const MAX_BATCH = 200;
/** The columns of a pasted line, in order. */
export const BAR_COLUMNS = t("ops.serial_refiner_fineness_fine_weight_mg");

const SERIAL = /^[A-Z0-9][A-Z0-9-]{1,39}$/;
const SHA256 = /^[0-9a-f]{64}$/i;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** The API's shape of a free text: 1 to `max` characters, without | \ or control characters. */
function textProblem(value: string, max: number): boolean {
  return value === "" || [...value].length > max || /[|\\\u0000-\u001f\u007f-\u009f]/.test(value);
}

/** A weight in mg as typed: positive, exact to the microgram, without separators. */
function weightUnits(value: string): bigint | null {
  if (!/^\d+(\.\d{1,3})?$/.test(value)) return null;
  const units = scaled(value, 3);
  return units !== null && units > 0n ? units : null;
}

/** One bar per line, its fields separated by ";" or tabs (a spreadsheet's paste). */
export function parseBars(text: string): Parsed<NewBar[]> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return fail(t("ops.paste_at_least_one_bar"));
  if (lines.length > MAX_BATCH) return fail(t("ops.a_batch_takes_at_most_bars", { MAX_BATCH }));
  const bars: NewBar[] = [];
  const seen = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const at = t("ops.line", { value: i + 1 });
    const cells = line.split(line.includes("\t") ? "\t" : ";").map((c) => c.trim());
    if (cells.length !== 5) return fail(t("ops.expected_5_fields_found", { at, BAR_COLUMNS, length: cells.length }));
    const [serial, refiner, fineness, weight, location] = cells as [string, string, string, string, string];
    if (!SERIAL.test(serial)) return fail(t("ops.a_serial_number_has_2_to", { at }));
    if (textProblem(refiner, 120)) return fail(t("ops.the_refiner_has_1_to_120", { at }));
    if (scaled(fineness, 4) !== 9_999_000n) return fail(t("ops.only_gold_of_999_9_fineness", { at }));
    if (weightUnits(weight) === null) {
      return fail(t("ops.the_fine_weight_is_in_milligrams", { at }));
    }
    if (textProblem(location, 200)) return fail(t("ops.the_vault_location_has_1_to", { at }));
    const key = `${refiner.toLowerCase().replace(/\s+/g, " ")}|${serial}`;
    if (seen.has(key)) return fail(t("ops.is_repeated_in_the_list", { at, serial }));
    seen.add(key);
    bars.push({ numero_serie: serial, refinador: refiner, ley: "999.9", peso_fino_mg: weight, ubicacion_boveda: location });
  }
  return { ok: true, value: bars };
}

function sumMg(weights: readonly string[]): string {
  return unscaled(
    weights.reduce((sum, w) => sum + (weightUnits(w) ?? 0n), 0n),
    3,
  );
}

interface Totals {
  count: string;
  weightMg: string;
  hash: string;
}

function parseTotals(entry: Totals): Parsed<{ count: number; weightMg: string; hash: string | null }> {
  const [count, weightMg, hash] = [entry.count.trim(), entry.weightMg.trim(), entry.hash.trim().toLowerCase()];
  if (!/^\d{1,6}$/.test(count)) return fail(t("ops.enter_how_many_bars_the_fiduciary"));
  if (weightUnits(weightMg) === null) {
    return fail(t("ops.enter_the_total_fine_weight_the"));
  }
  if (hash !== "" && !SHA256.test(hash)) return fail(t("ops.the_inventory_hash_has_64_hexadecimal"));
  return { ok: true, value: { count: Number(count), weightMg, hash: hash === "" ? null : hash } };
}

/** The batch, once its own sums match the totals of the fiduciary's document. */
export function parseBatch(form: Totals & { text: string }): Parsed<BarBatchInput> {
  const bars = parseBars(form.text);
  if (!bars.ok) return bars;
  const totals = parseTotals(form);
  if (!totals.ok) return totals;
  const { count, weightMg, hash } = totals.value;
  if (bars.value.length !== count) return fail(t(isOne(bars.value.length) ? "ops.the_list_has_one_bar_the_document" : "ops.the_list_has_bars_the_document", { length: bars.value.length, count }));
  const sum = sumMg(bars.value.map((b) => b.peso_fino_mg));
  if (scaled(sum, 3) !== scaled(weightMg, 3)) {
    return fail(t("ops.the_list_adds_up_to_mg", { sum, weightMg }));
  }
  return {
    ok: true,
    value: { lingotes: bars.value, num_lingotes: count, peso_fino_total_mg: weightMg, hash_inventario: hash },
  };
}

export function parseAttestation(
  form: Totals & { date: string; documentHash: string; reference: string },
): Parsed<AttestationInput> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return fail(t("ops.enter_the_date_of_the_attestation"));
  const totals = parseTotals(form);
  if (!totals.ok) return totals;
  const documentHash = form.documentHash.trim().toLowerCase();
  if (!SHA256.test(documentHash)) return fail(t("ops.the_signed_document_s_sha_256"));
  const reference = form.reference.trim();
  if (textProblem(reference, 120)) return fail(t("ops.the_document_reference_has_1_to"));
  return {
    ok: true,
    value: {
      fecha_constancia: form.date,
      num_lingotes: totals.value.count,
      peso_fino_total_mg: totals.value.weightMg,
      hash_inventario: totals.value.hash,
      documento_sha256: documentHash,
      referencia_documento: reference,
    },
  };
}

/** The bars in custody as the inventory commits to them, to rehash them in the browser. */
export function inventoryFields(
  trust: Pick<CustodyTrust, "institucion_fiduciaria" | "folio_fideicomiso">,
  bars: readonly CustodyBar[],
): BarFields[] {
  return bars
    .filter((b) => b.estado === "EN_CUSTODIA")
    .map((b) => ({
      institucion_fiduciaria: trust.institucion_fiduciaria,
      folio_fideicomiso: trust.folio_fideicomiso,
      refinador: b.refinador,
      numero_serie: b.numero_serie,
      ley: b.ley,
      peso_fino_mg: b.peso_fino_mg,
      es_demostracion: b.es_demostracion,
    }));
}

/** What a trust is, in one badge: demo is never shown as live. */
export function trustKind(trust: Pick<CustodyTrust, "es_demostracion" | "en_uso" | "activo">): {
  label: string;
  tone: "verified" | "warning" | "neutral";
} {
  if (trust.es_demostracion) {
    return { label: trust.en_uso ? t("ops.demo_bars_do_not_exist") : t("ops.demo_not_in_use"), tone: "warning" };
  }
  return trust.activo ? { label: t("ops.live"), tone: "verified" } : { label: t("ops.live_inactive"), tone: "neutral" };
}
