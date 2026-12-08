import assert from "node:assert/strict";
import { test } from "node:test";

import { isPdf, pdfFileName, readDigest, readPdf, shortDigest } from "./pdf.ts";

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const DIGEST = "a".repeat(64);
const PDF = bytes("%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n");

test("a PDF starts with %PDF-", () => {
  assert.equal(isPdf(PDF), true);
  assert.equal(isPdf(bytes("%PDF")), false);
  assert.equal(isPdf(bytes("")), false);
  assert.equal(isPdf(bytes("<!doctype html><title>Bad gateway</title>")), false);
  assert.equal(isPdf(bytes('{"error":"NO_ENCONTRADO"}')), false);
});

test("the file name is the server's when it is a plain one, never a path", () => {
  const fallback = "synthetic-capital-document.pdf";
  assert.equal(
    pdfFileName('attachment; filename="synthetic-capital-CO-00000001.pdf"', fallback),
    "synthetic-capital-CO-00000001.pdf",
  );
  assert.equal(
    pdfFileName('attachment; filename="synthetic-capital-constancia-2026.pdf"', fallback),
    "synthetic-capital-constancia-2026.pdf",
  );
  for (const disposition of [
    "",
    "attachment",
    'attachment; filename=""',
    'attachment; filename="../../etc/passwd.pdf"',
    'attachment; filename="/tmp/statement.pdf"',
    'attachment; filename="C:\\\\statement.pdf"',
    'attachment; filename=".hidden.pdf"',
    'attachment; filename="statement.exe"',
    'attachment; filename="state ment.pdf"',
    `attachment; filename="${"a".repeat(130)}.pdf"`,
  ]) {
    assert.equal(pdfFileName(disposition, fallback), fallback, disposition);
  }
});

test("the digest header is read only when it is a SHA-256 in hex", () => {
  assert.equal(readDigest(DIGEST), DIGEST);
  assert.equal(readDigest(` ${"AB".repeat(32)} `), "ab".repeat(32));
  for (const bad of ["", "a".repeat(63), "a".repeat(65), "g".repeat(64), `sha256=${DIGEST}`]) {
    assert.equal(readDigest(bad), null, bad);
  }
});

test("only a real PDF is saved, with its name and digest", () => {
  const file = {
    bytes: PDF,
    contentType: "application/pdf",
    disposition: 'attachment; filename="synthetic-capital-ES-2026-11.pdf"',
    digest: DIGEST,
  };
  assert.deepEqual(readPdf(file, "fallback.pdf"), {
    bytes: PDF,
    name: "synthetic-capital-ES-2026-11.pdf",
    digest: DIGEST,
  });
  assert.equal(
    readPdf({ ...file, contentType: "Application/PDF; charset=binary" }, "x.pdf")?.name,
    "synthetic-capital-ES-2026-11.pdf",
  );
  // Without the header the file is still saved, just without a digest to show.
  assert.equal(readPdf({ ...file, digest: "" }, "x.pdf")?.digest, null);
  // A proxy's error page or JSON is never saved as a PDF.
  assert.equal(readPdf({ ...file, contentType: "text/html" }, "x.pdf"), null);
  assert.equal(readPdf({ ...file, bytes: bytes("<html></html>") }, "x.pdf"), null);
  assert.equal(readPdf({ ...file, bytes: bytes("") }, "x.pdf"), null);
});

test("a digest is shortened for a confirmation line", () => {
  assert.equal(shortDigest("0123456789abcdef".repeat(4)), "0123456789ab…");
});
