import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExpedienteEmpresa, PapelEnEmpresa } from "./api/types.ts";
import {
  COMPANY_MESSAGES,
  COMPANY_RULES,
  EMPTY_COMPANY_DRAFT,
  checkCompanyDraft,
  checkGrant,
  companyDraftFrom,
  companyFieldForMessage,
  companyProblem,
  companyStage,
  companyWarningInEnglish,
  grantCheck,
  normalizeEmail,
  revokeCheck,
  rfcDates,
  rfcMatchesIncorporation,
  roleHolder,
  sameAsRecord,
  splitRoles,
  treasuryProblem,
  validateCompanyRfc,
  type CompanyDraft,
} from "./company.ts";
import { KYC_MESSAGES, kycMessageInEnglish } from "./kyc.ts";

const TODAY = "2026-12-15";

/** SAT's own RFC (rfc.rs checks its digit against it): incorporated 1 July 1997. */
const DRAFT: CompanyDraft = {
  rfc: "SAT970701NN3",
  razonSocial: "  Servicio   de Administración  Tributaria ",
  fechaConstitucion: "1997-07-01",
  actaNumero: "12345/97",
  fedatarioNombre: "Lic. Ana María Pérez",
  fedatarioNumero: "151",
  entidad: "Ciudad de México",
  folioMercantil: "N-2019012345",
  representanteEmail: "  Rep@Example.MX ",
  poderNumero: "67890",
  poderFecha: "2020-05-04",
};

function record(overrides: Partial<ExpedienteEmpresa> = {}): ExpedienteEmpresa {
  return {
    rfc: "SAT970701NN3",
    razon_social: "Servicio de Administración Tributaria",
    fecha_constitucion: "1997-07-01",
    acta: {
      numero_escritura: "12345/97",
      fedatario_nombre: "Lic. Ana María Pérez",
      fedatario_numero: "151",
      entidad: "Ciudad de México",
    },
    folio_mercantil: "N-2019012345",
    representante: {
      email: "rep@example.mx",
      nombre: null,
      poder_numero_escritura: "67890",
      poder_fecha: "2020-05-04",
      aceptacion: "PENDIENTE",
    },
    estado: "EN_REVISION",
    motivo_rechazo: null,
    enviado_en: "2026-12-01T10:00:00Z",
    revisado_en: null,
    ...overrides,
  };
}

function role(overrides: Partial<PapelEnEmpresa> = {}): PapelEnEmpresa {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    persona: { email: "ana@example.mx", nombre: null },
    rol: "OPERADOR_PAGOS",
    es_representante: false,
    estado: "PENDIENTE",
    limite_operacion: "1000.00",
    limite_diario: "5000.00",
    otorgado_en: "2026-12-02T10:00:00Z",
    respondido_en: null,
    revocado_en: null,
    ...overrides,
  };
}

test("a company's RFC is checked like rfc::validar_persona_moral", () => {
  assert.deepEqual(validateCompanyRfc(" sat970701nn3 "), { ok: true, value: "SAT970701NN3" });
  assert.deepEqual(validateCompanyRfc("PME380607P35"), { ok: true, value: "PME380607P35" });
  assert.equal(validateCompanyRfc("SAT970701NN").ok, false);
  const short = validateCompanyRfc("SAT970701NN");
  assert.equal(!short.ok && short.code, "LENGTH");
  const individual = validateCompanyRfc("GODE561231GR8");
  assert.equal(!individual.ok && individual.code, "LENGTH");
  const structure = validateCompanyRfc("SA1970701NN3");
  assert.equal(!structure.ok && structure.code, "STRUCTURE");
  const date = validateCompanyRfc("SAT971301NN3");
  assert.equal(!date.ok && date.code, "DATE");
  assert.equal(!date.ok && date.error, KYC_MESSAGES.rfcDate);
  const digit = validateCompanyRfc("SAT970701NN4");
  assert.equal(!digit.ok && digit.code, "CHECK_DIGIT");
  assert.equal(!digit.ok && digit.error, KYC_MESSAGES.rfcCheckDigit);
});

test("the RFC's date stands for a day in the 1900s or the 2000s, as the backend reads it", () => {
  assert.deepEqual(rfcDates("SAT970701NN3"), ["1997-07-01", "2097-07-01"]);
  // 29 February: 1900 was not a leap year, 2000 was.
  assert.deepEqual(rfcDates("ABC000229XY1"), ["2000-02-29"]);
  assert.deepEqual(rfcDates("SAT971301NN3"), []);
  assert.deepEqual(rfcDates("SAT9707O1NN3"), []);
  assert.equal(rfcMatchesIncorporation("SAT970701NN3", "1997-07-01"), true);
  assert.equal(rfcMatchesIncorporation("SAT970701NN3", "1997-07-02"), false);
});

test("emails are normalized and refused like kyc::email_valido", () => {
  assert.equal(normalizeEmail("  Rep@Example.MX "), "rep@example.mx");
  for (const bad of [
    "",
    "rep",
    "rep@",
    "@example.mx",
    "rep@example",
    "rep@.mx",
    "rep@mx.",
    "a b@example.mx",
    "a@b@c.mx",
  ]) {
    assert.equal(normalizeEmail(bad), null, bad);
  }
  // The last byte of the domain, counted in bytes: "ñ." is three of them.
  assert.equal(normalizeEmail("a@ñ."), null);
  assert.equal(normalizeEmail("a@ñ.mx"), "a@ñ.mx");
  assert.equal(normalizeEmail(`${"a".repeat(245)}@example.mx`), null);
});

test("a valid record becomes the body of POST /kyc/empresa, trimmed as the backend stores it", () => {
  const check = checkCompanyDraft(DRAFT, TODAY, "empresa@example.mx");
  assert.deepEqual(check.errors, {});
  assert.deepEqual(check.warnings, []);
  assert.deepEqual(check.input, {
    rfc: "SAT970701NN3",
    razon_social: "Servicio de Administración Tributaria",
    fecha_constitucion: "1997-07-01",
    acta: {
      numero_escritura: "12345/97",
      fedatario_nombre: "Lic. Ana María Pérez",
      fedatario_numero: "151",
      entidad: "Ciudad de México",
    },
    folio_mercantil: "N-2019012345",
    representante: { email: "rep@example.mx", poder_numero_escritura: "67890", poder_fecha: "2020-05-04" },
  });
});

test("an RFC dated other than the incorporation only warns: the KYC desk reviews it", () => {
  const check = checkCompanyDraft({ ...DRAFT, fechaConstitucion: "1997-07-02" }, TODAY);
  assert.deepEqual(check.errors, {});
  assert.deepEqual(check.warnings, [COMPANY_MESSAGES.rfcDateMismatch]);
  assert.notEqual(check.input, null);
});

test("every field is checked like empresa::validar", () => {
  const empty = checkCompanyDraft(EMPTY_COMPANY_DRAFT, TODAY);
  assert.equal(empty.input, null);
  assert.deepEqual(Object.keys(empty.errors).sort(), Object.keys(EMPTY_COMPANY_DRAFT).sort());
  assert.equal(empty.errors.rfc, "Escribe el RFC de la empresa.");
  assert.equal(empty.errors.fechaConstitucion, COMPANY_MESSAGES.incorporationRequired);
  assert.equal(empty.errors.poderFecha, COMPANY_MESSAGES.powerRequired);

  const bad = checkCompanyDraft(
    {
      ...DRAFT,
      razonSocial: "A",
      fechaConstitucion: "1899-12-31",
      actaNumero: "12 345",
      fedatarioNumero: "12345678901",
      folioMercantil: "*N-2019",
      poderNumero: "Núm-1",
      poderFecha: "2027-01-01",
    },
    TODAY,
  );
  assert.equal(bad.input, null);
  assert.equal(bad.errors.razonSocial, "Razón social debe tener al menos 2 caracteres.");
  assert.equal(bad.errors.fechaConstitucion, COMPANY_MESSAGES.incorporationRange);
  assert.equal(bad.errors.actaNumero, COMPANY_RULES.actaNumero);
  assert.equal(bad.errors.fedatarioNumero, COMPANY_RULES.fedatarioNumero);
  assert.equal(bad.errors.folioMercantil, COMPANY_RULES.folioMercantil);
  assert.equal(bad.errors.poderNumero, COMPANY_RULES.poderNumero);
  assert.equal(bad.errors.poderFecha, COMPANY_MESSAGES.powerRange);
  assert.equal(
    COMPANY_RULES.folioMercantil,
    "Folio mercantil: hasta 40 letras o dígitos, sin acentos ni espacios (también * / y -).",
  );

  // A power of attorney older than the company; a future incorporation; the company's own email.
  const order = checkCompanyDraft({ ...DRAFT, poderFecha: "1997-06-30" }, TODAY);
  assert.equal(order.errors.poderFecha, COMPANY_MESSAGES.powerRange);
  assert.equal(
    checkCompanyDraft({ ...DRAFT, fechaConstitucion: "2026-12-16" }, TODAY).errors.fechaConstitucion,
    COMPANY_MESSAGES.incorporationRange,
  );
  assert.equal(
    checkCompanyDraft({ ...DRAFT, fechaConstitucion: "2026-02-30" }, TODAY).errors.fechaConstitucion,
    COMPANY_MESSAGES.incorporationRange,
  );
  const own = checkCompanyDraft(DRAFT, TODAY, "REP@example.mx");
  assert.equal(own.errors.representanteEmail, COMPANY_MESSAGES.ownEmail);
  assert.equal(own.input, null);
  // Control characters and lengths.
  assert.ok(checkCompanyDraft({ ...DRAFT, fedatarioNombre: "Ana\u0007" }, TODAY).errors.fedatarioNombre);
  assert.ok(checkCompanyDraft({ ...DRAFT, razonSocial: "x".repeat(251) }, TODAY).errors.razonSocial);
  assert.equal(checkCompanyDraft({ ...DRAFT, razonSocial: "x".repeat(250) }, TODAY).errors.razonSocial, undefined);
  assert.equal(checkCompanyDraft({ ...DRAFT, fedatarioNumero: "1234567890" }, TODAY).errors.fedatarioNumero, undefined);
});

test("the form starts from the record on file, else from the account", () => {
  assert.deepEqual(companyDraftFrom(null, { nombre: "Acme SA de CV", rfc: null }), {
    ...EMPTY_COMPANY_DRAFT,
    razonSocial: "Acme SA de CV",
  });
  const filed = companyDraftFrom(record(), { nombre: "ignored", rfc: "IGNORED" });
  assert.equal(filed.razonSocial, "Servicio de Administración Tributaria");
  assert.equal(filed.representanteEmail, "rep@example.mx");
  assert.equal(sameAsRecord(filed, record(), TODAY), true);
  assert.equal(sameAsRecord(DRAFT, record(), TODAY), true, "the same values, once trimmed");
  assert.equal(sameAsRecord({ ...DRAFT, poderNumero: "67891" }, record(), TODAY), false);
  assert.equal(sameAsRecord(DRAFT, null, TODAY), false);
});

test("the backend's refusals of a record, in English and on their field", () => {
  assert.equal(
    companyFieldForMessage("acta.numero_escritura: hasta 30 letras o dígitos (sin acentos ni espacios; también / -)"),
    "actaNumero",
  );
  assert.equal(companyFieldForMessage("razon_social debe tener al menos 2 caracteres"), "razonSocial");
  assert.equal(companyFieldForMessage("representante.email inválido"), "representanteEmail");
  assert.equal(
    companyFieldForMessage("representante.poder_fecha: no anterior a la constitución de la empresa y no futura"),
    "poderFecha",
  );
  assert.equal(companyFieldForMessage("el dígito verificador del RFC no corresponde"), "rfc");
  assert.equal(companyFieldForMessage("algo más"), null);

  assert.deepEqual(companyProblem("VALIDACION", "el RFC de persona moral tiene 12 caracteres"), {
    message: COMPANY_MESSAGES.rfcLength,
    field: "rfc",
    reload: false,
  });
  assert.deepEqual(
    companyProblem("VALIDACION", "folio_mercantil: hasta 40 letras o dígitos (sin acentos ni espacios; también * / -)"),
    { message: COMPANY_RULES.folioMercantil, field: "folioMercantil", reload: false },
  );
  assert.deepEqual(companyProblem("PERSONA_NO_REGISTRADA", "el representante legal debe tener..."), {
    message: COMPANY_MESSAGES.representativeUnknown,
    field: "representanteEmail",
    reload: false,
  });
  assert.equal(companyProblem("IDENTIDAD_REGISTRADA", "ese RFC ya está registrado en otra cuenta")?.field, "rfc");
  assert.equal(companyProblem("EMPRESA_VERIFICADA", "...")?.reload, true);
  assert.equal(companyProblem("RED", "..."), null);
  assert.equal(
    companyWarningInEnglish(
      "la fecha del RFC no coincide con la fecha de constitución del acta; la mesa de KYC lo revisará",
    ),
    COMPANY_MESSAGES.rfcDateMismatch,
  );
});

test("a company sent to the individuals' biometric check is told how companies are verified", () => {
  assert.equal(
    kycMessageInEnglish(
      "la identificación biométrica remota es para personas físicas; una persona moral se verifica con el expediente de su empresa",
    ),
    "La verificación biométrica a distancia es solo para personas físicas. Una empresa se verifica con el expediente de la empresa.",
  );
});

test("where a record stands: filed, waiting on its representative, in review, verified or not approved", () => {
  assert.equal(companyStage({ expediente: null }), "file");
  assert.equal(companyStage({ expediente: record() }), "representative");
  const answer = (aceptacion: ExpedienteEmpresa["representante"]["aceptacion"]) =>
    companyStage({ expediente: record({ representante: { ...record().representante, aceptacion } }) });
  assert.equal(answer(null), "representative");
  assert.equal(answer("ACTIVO"), "review");
  assert.equal(answer("RECHAZADO"), "declined");
  assert.equal(companyStage({ expediente: record({ estado: "VERIFICADA" }) }), "verified");
  assert.equal(
    companyStage({ expediente: record({ estado: "RECHAZADA", motivo_rechazo: "falta el folio" }) }),
    "rejected",
  );
});

test("invitations: a valid email, not the company's own, and nobody's current role twice", () => {
  const roles = [
    role({ persona: { email: "ana@example.mx", nombre: "Ana López" }, estado: "ACTIVO" }),
    role({ id: "2", persona: { email: "old@example.mx", nombre: null }, estado: "REVOCADO" }),
  ];
  assert.deepEqual(checkGrant(" Luis@Example.mx ", "AUDITOR_EXTERNO", { roles }), {
    error: null,
    input: { email: "luis@example.mx", rol: "AUDITOR_EXTERNO" },
  });
  assert.equal(checkGrant("nope", "AUDITOR_EXTERNO", { roles }).error, COMPANY_MESSAGES.email);
  assert.equal(checkGrant("luis@example.mx", null, { roles }).error, "Elige un rol.");
  assert.match(
    checkGrant("EMPRESA@example.mx", "AUDITOR_EXTERNO", { ownEmail: "empresa@example.mx", roles }).error ?? "",
    /correo de esta cuenta de empresa/,
  );
  assert.equal(
    checkGrant("ana@example.mx", "OPERADOR_PAGOS", { roles }).error,
    "ana@example.mx ya tiene este rol (activo).",
  );
  assert.match(checkGrant("ana@example.mx", "AUDITOR_EXTERNO", { roles }).error ?? "", /Revócalo antes de/);
  // A revoked role is history: the person can be invited again; a payments operator goes with their limits.
  const limits = { perOperation: "1,000", perDay: "5000.50" };
  assert.deepEqual(checkGrant("old@example.mx", "OPERADOR_PAGOS", { roles }, limits), {
    error: null,
    input: { email: "old@example.mx", rol: "OPERADOR_PAGOS", limite_operacion: "1000", limite_diario: "5000.50" },
  });
  assert.match(checkGrant("old@example.mx", "OPERADOR_PAGOS", { roles }).error ?? "", /límites del operador de pagos/);
  assert.match(
    checkGrant("old@example.mx", "OPERADOR_PAGOS", { roles }, { perOperation: "6000", perDay: "5000" }).error ?? "",
    /no puede pasar/,
  );
  assert.match(
    checkGrant("old@example.mx", "OPERADOR_PAGOS", { roles }, { perOperation: "1.001", perDay: "5000" }).error ?? "",
    /dos decimales/,
  );

  const { current, past } = splitRoles(roles);
  assert.deepEqual(
    current.map((r) => r.persona.email),
    ["ana@example.mx"],
  );
  assert.deepEqual(
    past.map((r) => r.persona.email),
    ["old@example.mx"],
  );
  assert.equal(roleHolder(roles[0]!), "Ana López");
  assert.equal(roleHolder(roles[1]!), "old@example.mx");
});

test("the treasury's refusals, in English, and the checks before inviting or revoking", () => {
  assert.equal(treasuryProblem("PAPEL_RESPONDIDO", "ya rechazaste ese papel"), "Ya rechazaste este rol.");
  assert.equal(
    treasuryProblem("PAPEL_RESPONDIDO", "otra cosa"),
    "Este rol ya fue respondido. Recarga para ver en qué quedó.",
  );
  assert.match(treasuryProblem("EMPRESA_NO_VERIFICADA", "") ?? "", /cuando nuestra mesa de KYC verifique/);
  assert.match(treasuryProblem("KYC_NO_VERIFICADO", "") ?? "", /Primero verifica tu identidad/);
  assert.equal(treasuryProblem("VALIDACION", "email inválido"), COMPANY_MESSAGES.email);
  assert.equal(treasuryProblem("RED", ""), null);
  assert.deepEqual(grantCheck("luis@example.mx", "AUDITOR_EXTERNO"), {
    action: "Invitar a luis@example.mx como Auditor externo",
    detail: "Acepta el rol desde su propia cuenta",
    cancelled: "Sin confirmar: no se invitó a nadie.",
  });
  assert.equal(revokeCheck("Ana López", "OPERADOR_PAGOS").action, "Revocar el rol de Ana López");
});
