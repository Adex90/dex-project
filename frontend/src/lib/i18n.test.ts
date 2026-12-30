import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

import { CATALOG, t, type Message } from "./i18n/index.ts";

/** Wording that regulation reserves: its Spanish is for legal to approve (art. 105 LIC, risk 70). */
const REGULATED =
  /\b(vaults?|custody|custodian|trust|fideicomiso|IFPE|SOFOM|deposits?|deposited|savings|credit(ed|s)?|yield|b[oó]veda|custodia|dep[oó]sito|ahorro|cr[eé]dito|rendimiento)\b/i;

const messages = Object.entries(CATALOG) as [string, Message][];
const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();

test("regulated wording is left in English until legal reviews it", () => {
  for (const [key, message] of messages) {
    if (REGULATED.test(message.en) || REGULATED.test(message.es ?? "")) assert.equal(message.es, undefined, key);
  }
});

test("each regulated message is marked for legal review in the source", () => {
  const dir = new URL("./i18n/", import.meta.url);
  const marked = new Set<string>();
  for (const file of readdirSync(dir)) {
    const lines = readFileSync(new URL(file, dir), "utf8").split("\n");
    lines.forEach((line, i) => {
      const key = /^\s*"([\w.]+)":/.exec(line)?.[1];
      if (key && lines[i - 1]?.includes("[LEGAL_REVIEW] art. 105 LIC (Risk 70)")) marked.add(key);
    });
  }
  // The agreements are legal wording as a whole, and so are the W-8BEN's sworn statements. The custody
  // fee's sentence has a second half that carries no regulated word on its own.
  const sworn = new Set([
    "dashboard.gold.on_gold",
    "taxes.a_year_on_the_capital_by",
    "taxes.i_am_the_individual_who_is",
    "taxes.i_am_not_a_u_s",
    "taxes.i_am_a_resident_of_mexico",
    "taxes.under_penalties_of_perjury_i_declare",
  ]);
  const legal = (key: string, m: Message) => REGULATED.test(m.en) || key.startsWith("agreements.") || sworn.has(key);
  const expected = messages.filter(([key, m]) => legal(key, m)).map(([key]) => key);
  assert.deepEqual([...marked].sort(), expected.sort());
});

test("the Spanish keeps the placeholders of the English", () => {
  for (const [key, message] of messages) if (message.es !== undefined) assert.equal(holes(message.es), holes(message.en), key);
});

test("the agreements stay word for word in English", () => {
  for (const [key, message] of messages) if (key.startsWith("agreements.")) assert.equal(message.es, undefined, key);
});

test("es-MX is the default, English the fallback", () => {
  assert.equal(t("shell.nav.transfers"), "Transferencias");
  assert.equal(t("shell.nav.vault"), "Vault");
  assert.equal(t("account.linked.count", { n: 1, max: 3 }), "1 de 3 cuentas vinculadas");
});

test("no client wording in Spanish tips anyone off", () => {
  // The API error texts for compliance staff (AML_*) name alerts; no client can receive them.
  const tipOff =
    /congel|cuenta retenida|fondos retenidos|saldo retenido|operaci[oó]n retenida|retenci[oó]n preventiva|sospech|\bUIF\b|\bPLD\b|lavado|alerta/i;
  // Elsewhere any "retenid-" tips off; the Tax Center's "ISR retenido" is the SAT's term for tax withheld.
  const held = /retenid/i;
  for (const [key, message] of messages) {
    // And the general statement of why identification is required, shown to everyone alike.
    if (key.startsWith("error.AML_") || key === "error.RETENCION_PROTEGIDA" || key === "dashboard.kyc.regulatory") continue;
    assert.doesNotMatch(message.es ?? "", tipOff, key);
    if (!key.startsWith("taxes.")) assert.doesNotMatch(message.es ?? "", held, key);
  }
});
