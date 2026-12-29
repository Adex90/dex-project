/**
 * Logic of the operations console (src/lib/operations.ts). The rules it
 * mirrors are the database's (migrations 0006, 0017, 0025 and 0032), which
 * has the final word; these tests pin the console to them.
 *
 * Run with: npm test   (Node >= 22.18 strips TypeScript types natively)
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { CasoKyc, ResultadoBiometrico } from "../types/operations.ts";
import {
  isOpenRemoval,
  waitsForApproval,
  CLIENT_TEXT_MAX,
  NOTE_TEMPLATES,
  REJECTION_TEMPLATES,
  allowedRiskTiers,
  approvalBlockers,
  checkClientText,
  clarificationStepActor,
  clientTextError,
  currentResult,
  databaseRefuses,
  defaultRiskTier,
  deskSummary,
  dueStatus,
  findTippingOffTerms,
  formatScore,
  isStaleOpsError,
  kycName,
  kycStepActor,
  nextStates,
  opsErrorMessage,
  scoreBand,
  textLength,
} from "./operations.ts";

// -----------------------------------------------------------------------------
// Text the client reads
// -----------------------------------------------------------------------------

test("every term of the database's rule (ifpe.nota_neutral) is refused, as the database refuses it", () => {
  for (const text of [
    "Tu operación tiene una alerta.",
    "Detectamos alertas en tu cuenta.",
    "Under AML review.",
    "Revisión PLD en curso.",
    "Reportada a la UIF.",
    "Como PEP, necesitas otra revisión.",
    "Received an alert about it.",
    "Our alerts flagged it.",
    "El área de cumplimiento lo revisa.",
    "Our compliance team is on it.",
    "Una operación sospechosa.",
    "A suspicious transfer.",
    "Tu cuenta está congelada.",
    "The account is frozen.",
    "We had to freeze it.",
    "Un bloqueo preventivo.",
    "Está en investigación.",
    "Por riesgo de la operación.",
    "A risk review.",
    "Several risks were found.",
    "El monto quedó retenido.",
    "Una operación inusual.",
  ]) {
    assert.equal(databaseRefuses(text), true, text);
    assert.ok(findTippingOffTerms(text).length > 0, text);
  }
});

test("the database's word-boundary terms do not catch other words", () => {
  for (const text of ["Habló AMLO en la mañanera.", "Compré pepinos.", "A brisk walk.", "El uifbank no existe."]) {
    assert.equal(databaseRefuses(text), false, text);
    assert.deepEqual(findTippingOffTerms(text), [], text);
  }
});

test("since 0033 the database refuses everything the console does (risk 56)", () => {
  for (const [text, label] of [
    ["Por lavado de dinero.", "lavado"],
    ["Possible money laundering.", "laundering"],
    ["Recursos de procedencia ilícita.", "ilícito"],
    ["Illicit funds.", "ilícito"],
    ["Financiamiento al terrorismo.", "terrorismo"],
    ["Aplican sanciones.", "sanción"],
    ["On a sanctions list.", "sanción"],
    ["Listed by OFAC.", "OFAC"],
    ["Estás en la Lista de Personas Bloqueadas.", "personas bloqueadas"],
    ["On the blocked persons list.", "personas bloqueadas"],
    ["Coincidencia en la LPB.", "personas bloqueadas"],
    ["Por monitoreo transaccional.", "monitoreo"],
    ["Transaction monitoring flagged it.", "monitoreo"],
    ["Tu cuenta está restringida.", "restricción"],
    ["The account is restricted.", "restricción"],
  ] as const) {
    assert.equal(databaseRefuses(text), true, `${text}: the database's rule refuses it`);
    assert.deepEqual(findTippingOffTerms(text), [label], text);
  }
});

test("terms are listed once each, in order", () => {
  assert.deepEqual(findTippingOffTerms("AML alert: the account is frozen, frozen again."), ["AML", "alert", "frozen"]);
});

test("neutral notes pass, including a bank's own blocked account", () => {
  for (const text of [
    "El banco receptor confirmó el abono del 24 de noviembre.",
    "La cuenta destino estaba bloqueada por el banco receptor; el dinero ya está en tu cuenta.",
    "The receiving bank confirmed the credit on November 24.",
  ]) {
    assert.equal(checkClientText(text).ok, true, text);
  }
});

test("every template passes, as written", () => {
  for (const t of [...NOTE_TEMPLATES.RESUELTA, ...NOTE_TEMPLATES.RECHAZADA, ...REJECTION_TEMPLATES]) {
    const check = checkClientText(t.text);
    assert.equal(check.ok, true, `${t.label}: ${JSON.stringify(check)}`);
  }
});

test("length is counted as the database counts it: trimmed, in characters", () => {
  assert.equal(textLength("  Listo.  "), 6);
  assert.equal(textLength("👍".repeat(10)), 10);
  assert.equal(checkClientText("Listo.").tooShort, true);
  assert.equal(checkClientText("a".repeat(CLIENT_TEXT_MAX)).ok, true);
  assert.equal(checkClientText("a".repeat(CLIENT_TEXT_MAX + 1)).tooLong, true);
});

test("the error names what to remove first, then the length", () => {
  assert.equal(
    clientTextError(checkClientText("The account is frozen for review.")),
    "The client reads this text. Remove “frozen”: it must not mention compliance reviews, monitoring or restrictions.",
  );
  assert.equal(clientTextError(checkClientText("Listo.")), "Write at least 10 characters.");
  assert.equal(clientTextError(checkClientText("x".repeat(501))), "Use at most 500 characters.");
  assert.equal(clientTextError(checkClientText("El banco confirmó el abono.")), null);
});

test("operator errors have their own English, and stale ones ask for a reload", () => {
  assert.match(opsErrorMessage("ACLARACION_NOTA") ?? "", /The client reads this note/);
  assert.match(opsErrorMessage("KYC_MOTIVO") ?? "", /The client reads this reason/);
  assert.equal(opsErrorMessage("SALDO_INSUFICIENTE"), undefined, "everything else goes to the app-wide map");
  assert.equal(isStaleOpsError(409, "ACLARACION_CERRADA"), true);
  assert.equal(isStaleOpsError(409, "KYC_DICTAMEN_DESACTUALIZADO"), true);
  assert.equal(isStaleOpsError(422, "KYC_TRANSICION"), true);
  assert.equal(isStaleOpsError(422, "ACLARACION_NOTA"), false);
  assert.equal(isStaleOpsError(400, "VALIDACION"), false);
});

// -----------------------------------------------------------------------------
// KYC files
// -----------------------------------------------------------------------------

const UMBRALES = { umbral_score_minimo: "0.8500", umbral_revision: "0.7000", max_intentos: 3 };

function resultado(over: Partial<ResultadoBiometrico> = {}): ResultadoBiometrico {
  return {
    verificacion_id: "11111111-1111-4111-8111-111111111111",
    proveedor: "simulado",
    referencia_proveedor: "ref-1",
    score_similitud: "0.7800",
    prueba_vida_exitosa: true,
    documento_valido: true,
    curp_ocr: "PUSA850101MDFRNN09",
    clave_elector_ocr: "PRSNAN85010109M100",
    coincide_identidad: true,
    resultado: "REVISION",
    umbral_aplicado: "0.8500",
    umbral_revision_aplicado: "0.7000",
    evaluado_en: "2026-12-08T16:00:00Z",
    detalles_fallo: [],
    en_curso: true,
    ...over,
  };
}

function caso(over: Partial<CasoKyc> = {}, result: Partial<ResultadoBiometrico> | null = {}): CasoKyc {
  return {
    cliente_id: "22222222-2222-4222-8222-222222222222",
    nombres: "Ana",
    apellido_paterno: "Prueba",
    apellido_materno: "Sintética",
    apellidos: null,
    curp: "PUSA850101MDFRNN09",
    rfc: "PUSA850101AB1",
    fecha_nacimiento: "1985-01-01",
    sexo: "M",
    entidad_nacimiento: "DF",
    nacionalidad: "MEX",
    domicilio: {},
    ine_clave_elector: "PRSNAN85010109M100",
    ine_cic: "123456789",
    ine_identificador_ciudadano: null,
    ine_emision: 2020,
    ine_vigencia: 2030,
    estado_kyc: "EN_REVISION",
    intentos: 1,
    verificacion_en_curso: "11111111-1111-4111-8111-111111111111",
    enviado_en: "2026-12-08T16:00:00Z",
    metadata_proveedor: {},
    motivo_rechazo: null,
    verificado_en: null,
    revisado_por: null,
    creado_en: "2026-12-08T15:00:00Z",
    actualizado_en: "2026-12-08T16:00:00Z",
    ocupacion: "Economista",
    origen_recursos: "SALARIO",
    declara_pep: false,
    contratos_version: "2026-11",
    contratos_aceptados_en: "2026-12-08T16:00:00Z",
    email: "ana@example.mx",
    tipo_persona: "FISICA",
    estatus_cliente: "EN_REVISION",
    nivel_cuenta: 1,
    umbrales: UMBRALES,
    resultados: result === null ? [] : [resultado(result)],
    historial: [],
    declaraciones: "COMPLETAS",
    declaraciones_complementarias: null,
    ...over,
  };
}

test("a file in review with a sound result in the review band can be approved", () => {
  assert.deepEqual(approvalBlockers(caso()), []);
  assert.equal(currentResult(caso())?.verificacion_id, "11111111-1111-4111-8111-111111111111");
});

test("approving mirrors the database's evidence rule", () => {
  const blockers = (r: Partial<ResultadoBiometrico>) => approvalBlockers(caso({}, r));
  assert.deepEqual(blockers({ prueba_vida_exitosa: false }), ["The liveness check failed."]);
  assert.deepEqual(blockers({ documento_valido: false }), ["The provider did not accept the INE as a valid document."]);
  assert.deepEqual(blockers({ coincide_identidad: false }), ["The provider could not match the person to the INE."]);
  assert.match(blockers({ curp_ocr: "XXXX850101MDFRNN09" })[0] ?? "", /CURP read from the INE \(XXXX850101MDFRNN09\)/);
  assert.match(blockers({ clave_elector_ocr: null })[0] ?? "", /voter key read from the INE \(none\)/);
  assert.match(blockers({ score_similitud: "0.6999" })[0] ?? "", /below the review threshold 0\.70: no one can verify/);
  assert.match(blockers({ score_similitud: null })[0] ?? "", /Face similarity — is below the review threshold/);
  assert.equal(blockers({ score_similitud: "0.7000" }).length, 0, "the threshold itself is enough");
});

test("no result for the submission on file, or a file not in review, cannot be approved", () => {
  assert.deepEqual(approvalBlockers(caso({}, null)), [
    "The provider has not returned a result for this submission yet.",
  ]);
  assert.deepEqual(approvalBlockers(caso({}, { en_curso: false })), [
    "The provider has not returned a result for this submission yet.",
  ]);
  assert.deepEqual(approvalBlockers(caso({ estado_kyc: "VERIFICADO" })), [
    "Only a file in review can be approved (this one is verified).",
  ]);
});

test("a declared PEP can only be approved at High risk", () => {
  assert.deepEqual(allowedRiskTiers(caso({ declara_pep: true })), ["ALTO"]);
  assert.equal(defaultRiskTier(caso({ declara_pep: true })), "ALTO");
  assert.deepEqual(allowedRiskTiers(caso()), ["BAJO", "MEDIO", "ALTO"]);
  assert.equal(defaultRiskTier(caso()), null, "the operator chooses");
  assert.deepEqual(allowedRiskTiers(caso({ declara_pep: null })), ["BAJO", "MEDIO", "ALTO"]);
});

test("score bands follow the thresholds, inclusive", () => {
  assert.equal(scoreBand("0.8500", UMBRALES), "auto");
  assert.equal(scoreBand("0.8499", UMBRALES), "review");
  assert.equal(scoreBand("0.7000", UMBRALES), "review");
  assert.equal(scoreBand("0.6999", UMBRALES), "below");
  assert.equal(scoreBand(null, UMBRALES), "none");
  assert.equal(formatScore("0.7800"), "0.78");
  assert.equal(formatScore(null), "—");
});

test("names and actors", () => {
  assert.equal(kycName(caso()), "Ana Prueba Sintética");
  assert.equal(kycName(caso({ nombres: null, apellido_paterno: null, apellido_materno: null })), "ana@example.mx");
  const paso = { operador_email: null, operador_id: null };
  assert.equal(kycStepActor({ ...paso, rol: "sc_kyc" }), "Client");
  assert.equal(kycStepActor({ ...paso, rol: "sc_kyc_verificador" }), "Verification provider");
  assert.equal(
    kycStepActor({ ...paso, operador_email: "op@synthetic.mx", rol: "sc_kyc_verificador" }),
    "op@synthetic.mx",
  );
  assert.equal(kycStepActor({ ...paso, rol: "postgres" }), "Database user (postgres)");
  assert.equal(clarificationStepActor({ ...paso, rol: "sc_ifpe" }), "Client");
  assert.equal(
    clarificationStepActor({ ...paso, operador_email: "op@synthetic.mx", rol: "sc_spei" }),
    "op@synthetic.mx",
  );
  assert.equal(clarificationStepActor({ ...paso, rol: "sc_spei" }), "SPEI operations (before the staff trail)");
});

// -----------------------------------------------------------------------------
// SPEI clarifications
// -----------------------------------------------------------------------------

test("transitions follow the database: open can close directly, closed ones stay closed", () => {
  assert.deepEqual(nextStates("ABIERTA"), ["EN_REVISION", "RESUELTA", "RECHAZADA"]);
  assert.deepEqual(nextStates("EN_REVISION"), ["RESUELTA", "RECHAZADA"]);
  assert.deepEqual(nextStates("RESUELTA"), []);
  assert.deepEqual(nextStates("RECHAZADA"), []);
});

test("the 45-day target date in Mexico City days", () => {
  const now = new Date("2026-12-08T18:00:00Z"); // noon in Mexico City
  assert.deepEqual(dueStatus("2026-12-20T18:00:00Z", now), {
    days: 12,
    overdue: false,
    soon: false,
    text: "12 days left",
  });
  assert.deepEqual(dueStatus("2026-12-15T18:00:00Z", now), {
    days: 7,
    overdue: false,
    soon: true,
    text: "7 days left",
  });
  assert.deepEqual(dueStatus("2026-12-09T05:00:00Z", now), { days: 0, overdue: false, soon: true, text: "Due today" });
  assert.deepEqual(dueStatus("2026-12-07T18:00:00Z", now), {
    days: -1,
    overdue: true,
    soon: false,
    text: "Overdue by 1 day",
  });
  assert.equal(dueStatus("2026-12-09T18:00:00Z", now).text, "1 day left");
});

test("the desk summary counts states and dates", () => {
  const now = new Date("2026-12-08T18:00:00Z");
  const summary = deskSummary(
    [
      { estado: "ABIERTA", vence_en: "2027-01-10T18:00:00Z" },
      { estado: "ABIERTA", vence_en: "2026-12-10T18:00:00Z" },
      { estado: "EN_REVISION", vence_en: "2026-12-01T18:00:00Z" },
    ],
    now,
  );
  assert.deepEqual(summary, { open: 2, inReview: 1, overdue: 1, dueSoon: 1 });
});

test("a change with free text waits for a second operator; one with an approved text does not", () => {
  assert.equal(waitsForApproval({ nota_por_aprobar: { id: "n" } }), true);
  for (const done of [{ id: "a", estado: "RESUELTA" }, null, undefined, "ok"]) assert.equal(waitsForApproval(done), false);
});

test("a removal of lost factors is open until it is decided against, cancelled or done", () => {
  assert.deepEqual(
    (["SOLICITADO", "EN_ESPERA", "RECHAZADO", "CANCELADO", "EJECUTADO"] as const).filter(isOpenRemoval),
    ["SOLICITADO", "EN_ESPERA"],
  );
});
