/**
 * Logic of the gold custody tab of the operations console: reading a pasted
 * bar list and checking a form before it is sent. The API and then the
 * database check everything again (backend/src/oro/fideicomisos.rs, migration
 * 0036); this only tells the operator sooner. Pure functions with relative
 * `.ts` imports, so `node --test` runs them.
 */
import { scaled, unscaled } from "./gold.ts";
import type { BarFields } from "./gold-reserve.ts";
import type {
  AttestationInput,
  BarBatchInput,
  CustodyBar,
  CustodyRequest,
  CustodyRequestState,
  CustodyTrust,
  NewBar,
} from "../types/gold-custody.ts";
import type { StepUpRequest } from "../types/step-up.ts";

/** Bars per batch, as the API (`MAX_LOTE`). */
export const MAX_BATCH = 200;
/** The columns of a pasted line, in order. */
export const BAR_COLUMNS = "serial; refiner; fineness; fine weight (mg); vault location";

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
  if (lines.length === 0) return fail("Paste at least one bar.");
  if (lines.length > MAX_BATCH) return fail(`A batch takes at most ${MAX_BATCH} bars.`);
  const bars: NewBar[] = [];
  const seen = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const at = `Line ${i + 1}: `;
    const cells = line.split(line.includes("\t") ? "\t" : ";").map((c) => c.trim());
    if (cells.length !== 5) return fail(`${at}expected 5 fields (${BAR_COLUMNS}), found ${cells.length}.`);
    const [serial, refiner, fineness, weight, location] = cells as [string, string, string, string, string];
    if (!SERIAL.test(serial)) return fail(`${at}a serial number has 2 to 40 capital letters, digits or hyphens.`);
    if (textProblem(refiner, 120)) return fail(`${at}the refiner has 1 to 120 characters, without | or \\.`);
    if (scaled(fineness, 4) !== 9_999_000n) return fail(`${at}only gold of 999.9 fineness is accepted.`);
    if (weightUnits(weight) === null) {
      return fail(`${at}the fine weight is in milligrams, with up to 3 decimals and no thousands separators.`);
    }
    if (textProblem(location, 200)) return fail(`${at}the vault location has 1 to 200 characters, without | or \\.`);
    const key = `${refiner.toLowerCase().replace(/\s+/g, " ")}|${serial}`;
    if (seen.has(key)) return fail(`${at}${serial} is repeated in the list.`);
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

function parseTotals(t: Totals): Parsed<{ count: number; weightMg: string; hash: string | null }> {
  const [count, weightMg, hash] = [t.count.trim(), t.weightMg.trim(), t.hash.trim().toLowerCase()];
  if (!/^\d{1,6}$/.test(count)) return fail("Enter how many bars the fiduciary's document states.");
  if (weightUnits(weightMg) === null) {
    return fail("Enter the total fine weight the document states, in milligrams with up to 3 decimals.");
  }
  if (hash !== "" && !SHA256.test(hash)) return fail("The inventory hash has 64 hexadecimal digits.");
  return { ok: true, value: { count: Number(count), weightMg, hash: hash === "" ? null : hash } };
}

/** The batch, once its own sums match the totals of the fiduciary's document. */
export function parseBatch(form: Totals & { text: string }): Parsed<BarBatchInput> {
  const bars = parseBars(form.text);
  if (!bars.ok) return bars;
  const totals = parseTotals(form);
  if (!totals.ok) return totals;
  const { count, weightMg, hash } = totals.value;
  if (bars.value.length !== count) return fail(`The list has ${bars.value.length} bars; the document states ${count}.`);
  const sum = sumMg(bars.value.map((b) => b.peso_fino_mg));
  if (scaled(sum, 3) !== scaled(weightMg, 3)) {
    return fail(`The list adds up to ${sum} mg; the document states ${weightMg} mg.`);
  }
  return {
    ok: true,
    value: { lingotes: bars.value, num_lingotes: count, peso_fino_total_mg: weightMg, hash_inventario: hash },
  };
}

export function parseAttestation(
  form: Totals & { date: string; documentHash: string; reference: string },
): Parsed<AttestationInput> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return fail("Enter the date of the attestation.");
  const totals = parseTotals(form);
  if (!totals.ok) return totals;
  const documentHash = form.documentHash.trim().toLowerCase();
  if (!SHA256.test(documentHash)) return fail("The signed document's SHA-256 has 64 hexadecimal digits.");
  const reference = form.reference.trim();
  if (textProblem(reference, 120)) return fail("The document reference has 1 to 120 characters, without | or \\.");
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

export const REQUEST_LABELS: Readonly<Record<CustodyRequest["tipo"], string>> = {
  ALTA_LINGOTES: "New bars",
  RETIRO_LINGOTES: "Bars taken out",
  CONSTANCIA: "Fiduciary attestation",
};

export const REQUEST_STATE_LABELS: Readonly<Record<CustodyRequestState, string>> = {
  PENDIENTE: "Waiting for a second operator",
  EJECUTADA: "Approved and registered",
  RECHAZADA: "Rejected",
  CANCELADA: "Cancelled",
  VENCIDA: "Expired",
};

/** "2 bars": how much a request moves or attests to. */
export function requestCount(request: Pick<CustodyRequest, "lingotes" | "constancia">): string {
  const n = request.constancia?.num_lingotes ?? request.lingotes.length;
  return `${n} ${n === 1 ? "bar" : "bars"}`;
}

/** The waiting requests first, oldest first; then the decided ones as the API orders them. */
export function splitRequests(rows: readonly CustodyRequest[]): { waiting: CustodyRequest[]; decided: CustodyRequest[] } {
  return {
    waiting: rows.filter((r) => r.estado === "PENDIENTE").sort((a, b) => a.creada_en.localeCompare(b.creada_en)),
    decided: rows.filter((r) => r.estado !== "PENDIENTE"),
  };
}

/** The check before approving: what gets registered, and where. */
export function approveRequestCheck(request: CustodyRequest): StepUpRequest {
  return {
    action: `Approve: ${REQUEST_LABELS[request.tipo].toLowerCase()} (${requestCount(request)})`,
    detail: `${request.institucion_fiduciaria}, ${request.folio_fideicomiso}`,
    cancelled: "Not confirmed: nothing was registered.",
  };
}

/** What a trust is, in one badge: demo is never shown as live. */
export function trustKind(trust: Pick<CustodyTrust, "es_demostracion" | "en_uso" | "activo">): {
  label: string;
  tone: "verified" | "warning" | "neutral";
} {
  if (trust.es_demostracion) {
    return { label: trust.en_uso ? "Demo · bars do not exist" : "Demo · not in use", tone: "warning" };
  }
  return trust.activo ? { label: "Live", tone: "verified" } : { label: "Live · inactive", tone: "neutral" };
}
