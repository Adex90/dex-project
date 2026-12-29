import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  EMPTY_CHANGE,
  MAX_DOCUMENT_BYTES,
  changeWaitsFor,
  describeFile,
  deskBlock,
  fileProblem,
  formatBytes,
  parseChange,
  powerDocuments,
  stepLabel,
} from "./representative.ts";
import type { CompanyDocument, RepresentativeChange } from "../types/representative.ts";

const pdf = { name: "poder-2026.pdf", type: "application/pdf", size: 1024 };

test("a file is refused before it is read: format, extension, size and name", () => {
  assert.equal(fileProblem(pdf), null);
  assert.equal(fileProblem({ name: "id.JPEG", type: "image/jpeg", size: 1 }), null);
  assert.match(fileProblem({ ...pdf, type: "text/html" })!, /PDF, JPEG or PNG/);
  assert.match(fileProblem({ ...pdf, name: "poder.exe" })!, /extension/);
  assert.match(fileProblem({ ...pdf, name: "pdf" })!, /extension/);
  assert.match(fileProblem({ ...pdf, size: 0 })!, /empty/);
  assert.equal(fileProblem({ ...pdf, size: MAX_DOCUMENT_BYTES }), null);
  assert.match(fileProblem({ ...pdf, size: MAX_DOCUMENT_BYTES + 1 })!, /20 MB/);
  assert.match(fileProblem({ ...pdf, name: "a/b.pdf" })!, /Rename/);
});

test("only a file's metadata and its SHA-256 leave the browser", async () => {
  const bytes = "contenido del poder";
  const sent = await describeFile(new File([bytes], " poder.pdf ", { type: "application/pdf" }), "PODER_NOTARIAL");
  assert.deepEqual(sent, {
    tipo: "PODER_NOTARIAL",
    nombre_archivo: "poder.pdf",
    mime: "application/pdf",
    tamano_bytes: 19,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
});

test("a change needs another person, the deed and its registered document", () => {
  const form = { email: " Nora@Example.mx ", deed: " 777/1 ", date: "2026-05-04", documentId: "d1" };
  assert.deepEqual(parseChange(form, "rosa@example.mx"), {
    ok: true,
    value: { email: "nora@example.mx", poder_numero_escritura: "777/1", poder_fecha: "2026-05-04", documento_poder_id: "d1" },
  });
  const error = (f: Partial<typeof form>, current: string | null = null) => {
    const r = parseChange({ ...form, ...f }, current);
    return r.ok ? null : r.error;
  };
  assert.match(error({}, "NORA@example.mx")!, /already/);
  assert.match(error({ email: "nora" })!, /email/);
  assert.match(error({ deed: " " })!, /deed number/);
  assert.match(error({ date: "" })!, /date/);
  assert.match(error({ documentId: "" })!, /document/);
  assert.equal(parseChange(EMPTY_CHANGE, null).ok, false);
});

const change = (c: Partial<RepresentativeChange>) =>
  ({
    estado: "SOLICITADA",
    aceptada_en: null,
    nuevo: { email: "nora@example.mx", nombre: "" },
    puede_revisar: false,
    puede_aprobar: false,
    ...c,
  }) as RepresentativeChange;

test("what a change waits for, and who cannot decide it", () => {
  assert.match(changeWaitsFor(change({}))!, /nora@example\.mx to accept/);
  assert.match(changeWaitsFor(change({ aceptada_en: "2026-12-01T00:00:00Z" }))!, /Two people/);
  assert.equal(changeWaitsFor(change({ estado: "EJECUTADA" })), null);
  assert.match(deskBlock(change({}))!, /has not accepted/);
  const accepted = { aceptada_en: "2026-12-01T00:00:00Z" };
  assert.equal(deskBlock(change({ ...accepted, puede_revisar: true })), null);
  assert.match(deskBlock(change({ ...accepted, estado: "REVISADA" }))!, /another operator/);
  assert.equal(deskBlock(change({ ...accepted, estado: "REVISADA", puede_aprobar: true })), null);
});

test("small helpers", () => {
  assert.deepEqual([formatBytes(12), formatBytes(2048), formatBytes(5 * 1024 * 1024)], ["12 B", "2.0 KB", "5.0 MB"]);
  assert.equal(stepLabel("EJECUTADA"), "Approved");
  assert.equal(stepLabel("NUEVO"), "NUEVO");
  const docs = [{ tipo: "PODER_NOTARIAL" }, { tipo: "OTRO" }] as CompanyDocument[];
  assert.equal(powerDocuments(docs).length, 1);
});
