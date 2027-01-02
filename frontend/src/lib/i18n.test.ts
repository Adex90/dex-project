import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

import { CATALOG, t, type Message, type MessageKey } from "./i18n/index.ts";

/**
 * Wording that regulation reserves. Its Spanish ships in the PR 4 draft for
 * Legal to approve (art. 105 LIC, risk 70; docs/legal-copy-review-pr4.md), and
 * every such message keeps its [LEGAL_REVIEW] mark, checked below.
 */
const REGULATED =
  /\b(vaults?|custody|custodian|trust|fideicomiso|IFPE|SOFOM|deposits?|deposited|savings|credit(ed|s)?|yield|b[oó]veda|custodia|dep[oó]sito|ahorro|cr[eé]dito|rendimientos?)\b/i;

const messages = Object.entries(CATALOG) as [string, Message][];
const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();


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
  // So are the consent and acceptance texts of verification (biometric data, the signature itself).
  const sworn = new Set([
    // The agreements' names, and pieces of the Reserve verdict's legal sentence.
    "accept.contract_brokerage",
    "accept.contract_ifpe",
    "accept.contract_privacy",
    "reserve.fragment_one_position",
    "reserve.fragment_positions",
    "reserve.fragment_root",
    "reserve.fragment_roots",
    "reserve.fragment_see_the_bars",
    // The landing page is commercial copy as a whole: legal approves its Spanish together.
    "shell.landing.headline",
    "shell.landing.headline_accent",
    "shell.landing.lending_body",
    "shell.landing.proof_body",
    "shell.landing.proof_title",
    "shell.landing.reserve_mismatch",
    "shell.landing.reserve_ratio",
    // "Investment returns": its Spanish would be "rendimientos", a reserved word.
    "verify.investment_returns",
    // Closes two English (legal) paragraphs on the dashboard: the pair stays in one language.
    "dashboard.kyc.regulatory",
    "verify.are_you_or_have_you_been",
    "verify.biometric_data_notice",
    "verify.to_open_your_account_remotely_we",
    "verify.sensitive_personal_data",
    "verify.identity_verification_liveness_check_and_1",
    "verify.purpose",
    "verify.synthetic_capital_and_its_identity_verification",
    "verify.who_processes_it",
    "verify.not_the_images_themselves_but_a",
    "verify.what_we_keep",
    "verify.anti_money_laundering_rules_require_us",
    "verify.how_long",
    "verify.remote_verification_requires_this_consent_if",
    "verify.your_choice",
    "verify.i_consent_to_synthetic_capital_processing",
    "verify.accepting_is_your_electronic_signature_we",
    "verify.accept_the_account_agreement_the_privacy",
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

// The Spanish is proposed beside it for Legal to sign off (docs/legal-copy-review-pr4.md); any change to
// the English, the wording clients have accepted, fails here and needs Legal too.
test("the agreements keep their English word for word", () => {
  const english = messages
    .filter(([key]) => key.startsWith("agreements."))
    .map(([key, message]) => `${key}=${message.en}`)
    .sort()
    .join("\n");
  assert.equal(createHash("sha256").update(english).digest("hex"), "74ad856dc9c63725362d24b5af424294ecce8dc4021470a1320141a7b7251a1c");
});

test("es-MX is the default, English the fallback", () => {
  assert.equal(t("shell.nav.transfers"), "Transferencias");
  assert.equal(t("shell.nav.vault"), "Bóveda");
  assert.equal(t("account.linked.count", { n: 1, max: 3 }), "1 de 3 cuentas vinculadas");
  const untranslated = messages.find(([, m]) => m.es === undefined);
  if (untranslated) assert.equal(t(untranslated[0] as MessageKey), untranslated[1].routeA?.en ?? untranslated[1].en);
});

test("no client wording in Spanish tips anyone off", () => {
  // The API error texts for compliance staff (AML_*) name alerts; no client can receive them.
  const tipOff =
    /congel|cuenta retenida|fondos retenidos|saldo retenido|operaci[oó]n retenida|retenci[oó]n preventiva|sospech|\bUIF\b|\bPLD\b|lavado|alerta/i;
  // Any other "retenid-" tips off; "ISR retenido" is the SAT's term for tax withheld.
  const held = /(?<!ISR (estimado · no )?)retenid/i;
  // The compliance and operations consoles are for staff: no client can open them.
  const staff = /^(aml|ops)\./;
  for (const [key, message] of messages) {
    // And the general statement of why identification is required, shown to everyone alike.
    if (staff.test(key) || key.startsWith("error.AML_") || key === "error.RETENCION_PROTEGIDA" || key === "dashboard.kyc.regulatory") continue;
    assert.doesNotMatch(message.es ?? "", tipOff, key);
    if (!key.startsWith("taxes.")) assert.doesNotMatch(message.es ?? "", held, key);
  }
});

test("without the prototype modules, no message promises them", () => {
  // The unit tests run with the modules off, as the app ships.
  const prototype = /\b(invest(ing|ments?)?|trading|fixed-term|price targets?|scheduled purchases?|inver(tir|siones)|plazo fijo|precios? objetivo|compras? programadas?)\b/i;
  const variants = messages.filter(([, m]) => m.routeA);
  assert.ok(variants.length >= 16);
  for (const [key, m] of variants) {
    assert.doesNotMatch(m.routeA!.en, prototype, key);
    assert.equal(m.routeA!.es === undefined, m.es === undefined, `${key}: Spanish in both or in neither`);
    assert.doesNotMatch(t(key as MessageKey), prototype, key);
    assert.equal(holes(m.routeA!.en), holes(m.en), key);
  }
});
