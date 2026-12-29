/**
 * Real-stack end-to-end test of the AML/PLD flow: a client structures deposits
 * just under the reporting threshold -> alert -> CONGELADO_PREVENTIVO with the
 * funds held, while the client sees nothing (no tipping off) -> officer 1
 * proposes a false positive -> officer 2 approves -> the client operates again.
 * Also: manual freeze, escalate, confirm, UIF folio, four-eyes requests, the
 * AUDITOR read-only and CLIENTE / OPERADOR locked out of the console, and the
 * operator's own console (/admin/operaciones): a declared PEP approved with
 * the High tier, a rejection whose tipping-off reason the console and the
 * database refuse, and the frozen client's SPEI clarification reviewed and
 * resolved without the operator ever seeing the freeze. Under
 * review, the client's watchlist, price targets and order history read and
 * work as anyone's (the Vault's Watchlist, the Orders page, an asset's Price
 * alerts card) and never say why, and so do the SPEI tracker and its
 * clarifications (one opens on a deposit as for anyone), and linking a bank
 * account in their own name (the 1-cent check starts as for anyone: it moves
 * none of their money). Staff sign
 * in with two-step verification (TOTP): the first sign-in of each one enrolls
 * an authenticator through the UI or the API, as a person would, and every
 * later sign-in answers the code (RFC 6238, computed here).
 *
 *   e2e/aml-stack.sh start          # fresh database, backend :8080 (MODO_DEMO + officers), next start :3000
 *   NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
 *     node e2e/aml.mjs [out-dir]
 *   e2e/aml-stack.sh stop
 *
 * Writes to out-dir (default e2e/out, git-ignored):
 *   network.json  every request the browser made to the API (method, url, bodies, status)
 *   results.json  every check with pass/fail, console errors, failed requests
 *   *.png         screenshots of each step
 * Checks are soft: a failure is recorded and the run continues when it can.
 * Exit code 1 if any check failed. The only expected console errors are the
 * browser's own lines for the deliberate 4xx calls (refused operations, the
 * AUDITOR POST, CLIENTE / OPERADOR calls, the deliberately wrong authenticator
 * codes).
 */
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Node >= 22.18 strips TypeScript types: the app's own KYC library builds a
// valid identity for each run, as in smoke.mjs.
import { curpCheckDigit, rfcCheckDigit, sampleIdentity, SAMPLE_IDENTITY_SPACE, todayInMexicoCity } from "../src/lib/kyc.ts";
// And its exact decimals, to check that the activity ledger adds up to the vault.
import { toUnits } from "../src/lib/decimal.ts";
import { pdfText } from "./pdf-text.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.FRONTEND_URL ?? "http://localhost:3000";
const API = process.env.API_URL ?? "http://localhost:8080";
const OUT = process.argv[2] ?? join(HERE, "out");
mkdirSync(OUT, { recursive: true });

const OFFICER1 = { email: "oficial1@cumplimiento.mx", password: "cumplimiento-e2e-2026" };
const OFFICER2 = { email: "oficial2@cumplimiento.mx", password: "cumplimiento-e2e-2026" };
const AUDITOR = { email: "auditor@synthetic.mx", password: "auditor-e2e-2026" };
const OPERATOR = { email: "operador@synthetic.mx", password: "operador-e2e-2026" };
/** The second pair of eyes (migration 0039); e2e/aml-stack.sh creates it. */
const OPERATOR2 = { email: "operador2@synthetic.mx", password: "operador-e2e-2026" };
/** Registered with their own password, then promoted (e2e/aml-stack.sh). */
const PROMOTED_OPERATOR = { email: "operador-alta@synthetic.mx", password: "operador-alta-e2e-2026" };
const GENERIC = "This operation is not available right now. If you need help, please contact support.";
const DEPOSIT = process.env.DEPOSIT_AMOUNT ?? "140000"; // in the R05 band (>= 0.80 x 150,000) and under the 150,000 threshold

const runId = Date.now();
const client = { email: `e2e-client-${runId}@example.mx`, password: "austrian-school-1926" };
const identity = sampleIdentity(runId % SAMPLE_IDENTITY_SPACE, todayInMexicoCity());

const checks = [];
const traffic = [];
const consoleErrors = [];
const failedRequests = [];
let step = "setup";

function check(ok, message, extra) {
  checks.push({ step, ok: Boolean(ok), message, ...(extra === undefined ? {} : { extra }) });
  console.log(`${ok ? "ok  " : "FAIL"} [${step}] ${message}${!ok && extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`);
  return Boolean(ok);
}
function phase(name) {
  step = name;
  console.log(`\n=== ${name}`);
}
async function shot(page, name) {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Direct API calls from Node (oracle / setup only: not part of the console traffic).
// ---------------------------------------------------------------------------
async function apiCall(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}
// ---------------------------------------------------------------------------
// Two-step verification: the authenticator app of each staff member.
// ---------------------------------------------------------------------------
function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text.replace(/[\s=]/g, "").toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error(`not base32: ${ch}`);
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
/** RFC 6238 (HMAC-SHA1, 6 digits, 30 s): what any authenticator app shows for `step`. */
function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}
const authenticators = new Map(); // email -> { secret, last }
function enrollAuthenticator(email, base32) {
  authenticators.set(email, { secret: base32Decode(base32), last: 0 });
}
/** A code for a step the server has not seen yet: it never accepts a code twice. */
async function nextCode(email) {
  const app = authenticators.get(email);
  if (!app) throw new Error(`no authenticator for ${email}`);
  for (;;) {
    const now = Math.floor(Date.now() / 30_000);
    const step = Math.max(now, app.last + 1);
    if (step <= now + 1) {
      app.last = step;
      return totpCode(app.secret, step);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** A 6-digit code that is valid for none of the steps the server accepts. */
function wrongCode(email) {
  const app = authenticators.get(email);
  const now = Math.floor(Date.now() / 30_000);
  const valid = new Set([-2, -1, 0, 1, 2].map((d) => totpCode(app.secret, now + d)));
  for (let n = 0; ; n++) {
    const candidate = String(n).padStart(6, "0");
    if (!valid.has(candidate)) return candidate;
  }
}
/** Enters a wrong code first: it must be refused with a message, on the same screen. */
async function wrongCodeIsRefused(page, email, where) {
  await page.fill("#totp-code", wrongCode(email));
  await page.click("button[type=submit]");
  // Next.js keeps its own role="alert" (the empty route announcer) on every page: read the page's messages only,
  // once the refusal has had time to arrive, or the check races the response.
  const alerts = page.locator('[role="alert"]:not(#__next-route-announcer__)');
  await alerts
    .filter({ hasText: /not valid/i })
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => undefined);
  const text = (await alerts.allTextContents()).join(" | ");
  check(/not valid/i.test(text), `${where}: a wrong code is refused (${JSON.stringify(text)})`);
  check((await page.locator("#totp-code").count()) > 0, `${where}: the same screen asks for the code again`);
}

/** Sign-in by API: enrolls the authenticator the first time, then answers the code. */
async function apiLogin({ email, password }) {
  const r = await apiCall("POST", "/api/v1/auth/login", { body: { email, password } });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  let session = r.body;
  if (r.body.estado === "MFA_ENROLLMENT_REQUIRED") {
    const token = r.body.token_inscripcion;
    // The first authenticator takes the code sent to the account's email (in the answer, in a demo).
    const sent = await apiCall("POST", "/api/v1/auth/mfa/email-code", { token });
    const proof = { email_token: sent.body.email_token, email_code: sent.body.demo_code };
    const setup = await apiCall("POST", "/api/v1/auth/mfa/setup", { token, body: proof });
    if (setup.status !== 200) throw new Error(`mfa setup ${email}: ${setup.status} ${JSON.stringify(setup.body)}`);
    enrollAuthenticator(email, setup.body.secreto);
    session = (await apiCall("POST", "/api/v1/auth/mfa/enable", { token, body: { codigo: await nextCode(email) } })).body;
  } else if (r.body.estado === "2FA_REQUIRED") {
    const body = { token_mfa: r.body.token_mfa, codigo: await nextCode(email) };
    session = (await apiCall("POST", "/api/v1/auth/verify-mfa", { body })).body;
  }
  if (session?.estado !== "OK") throw new Error(`login ${email}: ${JSON.stringify(session)}`);
  return session;
}
function clabeWithCheck(d17) {
  const w = [3, 7, 1];
  const s = [...d17].reduce((acc, c, i) => acc + ((Number(c) * w[i % 3]) % 10), 0);
  return d17 + String((10 - (s % 10)) % 10);
}

// ---------------------------------------------------------------------------
// Browser contexts with network capture.
// ---------------------------------------------------------------------------
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });

/** API requests each context has in flight: a reload in the middle would abort them (net::ERR_ABORTED). */
const inFlight = new Map();

/** Waits until `label`'s context has had no API request in flight for 300 ms (at most `timeout` ms). */
async function apiQuiet(page, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    if ((inFlight.get(label) ?? 0) > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= 300) return;
    await page.waitForTimeout(50);
  }
}

async function newContext(label, options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ["camera"], ...options });
  const settled = (req) => {
    if (req.url().startsWith(API)) inFlight.set(label, Math.max(0, (inFlight.get(label) ?? 0) - 1));
  };
  ctx.on("request", (req) => {
    if (req.url().startsWith(API)) inFlight.set(label, (inFlight.get(label) ?? 0) + 1);
  });
  ctx.on("requestfinished", settled);
  ctx.on("response", async (res) => {
    const req = res.request();
    const url = req.url();
    if (!url.startsWith(API) || req.method() === "OPTIONS") return;
    const entry = { label, step, t: Date.now(), method: req.method(), url, status: res.status() };
    const u = new URL(url);
    entry.path = u.pathname;
    entry.query = Object.fromEntries(u.searchParams);
    try {
      entry.reqBody = req.postDataJSON();
    } catch {
      entry.reqBody = req.postData();
    }
    traffic.push(entry);
    try {
      const text = await res.text();
      entry.resBody = text ? JSON.parse(text) : null;
    } catch (e) {
      entry.resBody = `<<unreadable: ${e.message}>>`;
    }
  });
  ctx.on("requestfailed", (req) => {
    settled(req);
    if (!req.url().startsWith(API)) return;
    failedRequests.push({ label, step, method: req.method(), url: req.url(), error: req.failure()?.errorText });
  });
  ctx.on("page", (page) => {
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push({ label, step, text: m.text(), url: m.location().url || null });
    });
    page.on("pageerror", (e) => consoleErrors.push({ label, step, text: `pageerror: ${e.message}` }));
  });
  return ctx;
}
/**
 * Sign-in through the UI. Staff then either answer the code on the sign-in
 * page or, the first time, enroll an authenticator: the e2e reads the
 * manual-entry key from the page, as a person would type it into an app.
 */
async function uiLogin(page, { email, password }) {
  await page.goto(`${BASE}/auth/login`);
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page
    .waitForFunction(() => location.pathname !== "/auth/login" || document.querySelector("#totp-code"), null, {
      timeout: 15_000,
    })
    .catch(() => undefined);
  if (new URL(page.url()).pathname === "/auth/mfa-setup") {
    const emailed = page.getByTestId("email-code-demo");
    await emailed.waitFor({ timeout: 15_000 });
    const key = page.getByTestId("mfa-secret");
    check((await key.count()) === 0, `${email} enrollment: no key before the code sent to the account's email`);
    await page.getByTestId("email-code-input").fill(await emailed.innerText());
    await page.getByRole("button", { name: "Continue" }).click();
    await key.waitFor({ timeout: 15_000 });
    enrollAuthenticator(email, (await key.textContent()) ?? "");
    await wrongCodeIsRefused(page, email, `${email} enrollment`);
    await page.fill("#totp-code", await nextCode(email));
    await page.click("button[type=submit]");
    return "enrolled";
  }
  if ((await page.locator("#totp-code").count()) > 0) {
    await wrongCodeIsRefused(page, email, `${email} two-step sign-in`);
    await page.fill("#totp-code", await nextCode(email));
    await page.click("button[type=submit]");
    return "verified";
  }
  return "password";
}
/** fetch() from inside the page with the page's own session (what a curious client could do from devtools). */
async function pageFetch(page, method, path, body) {
  return page.evaluate(
    async ({ api, method, path, body }) => {
      const session = JSON.parse(sessionStorage.getItem("synthetic-capital-session") ?? "{}")?.state?.token;
      const r = await fetch(`${api}${path}`, {
        method,
        credentials: "include",
        headers: { "content-type": "application/json", "x-sesion-id": session },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const t = await r.text();
      let j = null;
      try {
        j = t ? JSON.parse(t) : null;
      } catch {
        j = t;
      }
      return { status: r.status, body: j };
    },
    { api: API, method, path, body },
  );
}
/** A feed row by folio (exact match on the folio cell; row text runs cells together, e.g. "#41 min ago"). */
const alertRow = (page, folio) =>
  page.getByTestId("aml-alert-row").filter({ has: page.locator("td:first-child", { hasText: new RegExp(`^#${folio}$`) }) });
const lastResponse = (pred) => [...traffic].reverse().find(pred);
/** Runs `action` while waiting for the matching response; never leaves a dangling rejection. */
async function withResponse(page, pred, action, timeout = 20_000) {
  const [r] = await Promise.all([page.waitForResponse(pred, { timeout }), action()]);
  return r;
}
/** Opens a client dashboard tab from its main navigation (the sidebar at this viewport). */
async function openTab(page, name) {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true }).click();
  await page.waitForURL(name === "Vault" ? "**/dashboard" : `**/dashboard/${name.toLowerCase()}`);
}
/** The tipping-off words in the text of the client page on screen. */
async function tipOffWords(page) {
  return [...(await page.locator("main").innerText()).matchAll(TIP_OFF)].map((m) => m[0]);
}
async function demoDeposit(page, amount) {
  // The demo deposit lives on the Account tab's vault card.
  if (new URL(page.url()).pathname !== "/dashboard/account") await openTab(page, "Account");
  await page.getByRole("button", { name: /Add funds/ }).click();
  await page.fill("#demo-amount", amount);
  const r = await withResponse(page, (x) => x.url().includes("/ifpe/depositos/simulados") && x.request().method() === "POST", () =>
    page.getByRole("button", { name: "Deposit", exact: true }).click(),
  );
  await page.locator("#demo-amount").waitFor({ state: "detached", timeout: 10_000 }).catch(() => undefined);
  return { status: r.status(), body: await r.json().catch(() => null) };
}

async function renderJpeg(page, label, hue) {
  const dataUrl = await page.evaluate(
    ({ label, hue }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1012;
      canvas.height = 638;
      const ctx = canvas.getContext("2d");
      const g = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      g.addColorStop(0, `hsl(${hue} 60% 85%)`);
      g.addColorStop(1, `hsl(${(hue + 60) % 360} 50% 55%)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < 1500; i++) {
        ctx.fillStyle = `hsla(${Math.floor(Math.random() * 360)} 50% 40% / 0.35)`;
        ctx.fillRect(Math.random() * canvas.width, Math.random() * canvas.height, 6, 6);
      }
      ctx.fillStyle = "#111";
      ctx.font = "bold 56px sans-serif";
      ctx.fillText(label, 60, 120);
      return canvas.toDataURL("image/jpeg", 0.9);
    },
    { label, hue },
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

async function renderDataUrl(page, label, hue) {
  return `data:image/jpeg;base64,${(await renderJpeg(page, label, hue)).toString("base64")}`;
}
/**
 * Registers and verifies a client through the API (simulated provider), for the scenarios that need a second client.
 * With `pep`, the client declares being politically exposed: the database sends the file to an operator (EN_REVISION).
 */
async function apiOnboard(page, seed, email, { pep = false } = {}) {
  const id = sampleIdentity(seed % SAMPLE_IDENTITY_SPACE, todayInMexicoCity());
  const reg = await apiCall("POST", "/api/v1/auth/registro", {
    body: { tipo_persona: "FISICA", nombre: id.profile.nombres, apellido_paterno: id.profile.apellido_paterno, email, password: client.password },
  });
  if (reg.status !== 201) throw new Error(`registro ${email}: ${reg.status} ${JSON.stringify(reg.body)}`);
  const token = reg.body.sesion.token;
  const perfil = await apiCall("POST", "/api/v1/kyc/perfil", { token, body: id.profile });
  if (perfil.status >= 300) throw new Error(`perfil ${email}: ${perfil.status} ${JSON.stringify(perfil.body)}`);
  const imgs = [];
  for (const [label, hue] of [["INE F", 200], ["INE R", 20], ["S1", 90], ["S2", 130], ["S3", 170]]) imgs.push(await renderDataUrl(page, `${label} ${seed}`, hue));
  // The declarations and the agreements in force (migration 0017) travel with the submission.
  const file = await apiCall("GET", "/api/v1/kyc/expediente", { token });
  const ver = await apiCall("POST", "/api/v1/kyc/verificar", {
    token,
    body: {
      ine: { ...id.credential, frente: imgs[0], reverso: imgs[1] },
      selfie: { frames: imgs.slice(2) },
      consentimiento_biometrico: true,
      declaraciones: { ocupacion: pep ? "Diputada local" : "Economista", origen_recursos: "SALARIO", declara_pep: pep },
      contratos: {
        version: file.body.contratos_vigentes,
        documentos: ["CONTRATO_CUENTA", "AVISO_PRIVACIDAD", "DECLARACION_VERACIDAD"],
      },
    },
  });
  const expected = pep ? "EN_REVISION" : "VERIFICADO";
  if (ver.body?.resultado?.estado_kyc !== expected) throw new Error(`verificar ${email}: ${ver.status} ${JSON.stringify(ver.body).slice(0, 300)}`);
  return { email, token, id: reg.body.sesion.cliente_id, clabe: reg.body.cuenta_ifpe.clabe, nombre: `${id.profile.nombres} ${id.profile.apellido_paterno}` };
}

/** Words that would tip a client off if they appeared on the client's own screens. */
const TIP_OFF = /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/gi;

let exitCode = 0;
let officer1Token;
let clientId;
let freeze = null;
const state = {};

try {
  officer1Token = (await apiLogin(OFFICER1)).token;

  // =========================================================================
  phase("1-client-signup-onboarding");
  // =========================================================================
  const clientCtx = await newContext("client");
  const cp = await clientCtx.newPage();
  await cp.goto(`${BASE}/auth/register`);
  await cp.fill("#nombre", "Ludwig");
  await cp.fill("#paterno", "Mises");
  await cp.fill("#email", client.email);
  await cp.fill("#password", client.password);
  await cp.fill("#confirm", client.password);
  await cp.click("button[type=submit]");
  await cp.waitForURL("**/dashboard/verify");
  await cp.getByTestId("onboarding-step-1").waitFor();
  check(true, "client signs up and lands on the verification wizard (step 1)");
  clientId = await cp.evaluate(() => JSON.parse(sessionStorage.getItem("synthetic-capital-session")).state.clientId);

  const p = identity.profile;
  const d = p.domicilio;
  await cp.fill("#nombres", p.nombres);
  await cp.fill("#apellido-paterno", p.apellido_paterno);
  await cp.fill("#apellido-materno", p.apellido_materno ?? "");
  await cp.fill("#curp", p.curp);
  await cp.fill("#rfc", p.rfc);
  await cp.fill("#calle", d.calle);
  await cp.fill("#numero-exterior", d.numero_exterior);
  await cp.fill("#colonia", d.colonia);
  await cp.fill("#municipio", d.municipio);
  await cp.fill("#estado", d.estado);
  await cp.fill("#codigo-postal", d.codigo_postal);
  await cp.getByTestId("onboarding-step-1").getByText("Check digit OK").waitFor();
  await cp.getByRole("button", { name: "Save and continue" }).click();
  const step2 = cp.getByTestId("onboarding-step-2");
  await step2.waitFor();
  const front = await renderJpeg(cp, "INE FRENTE", 200);
  const back = await renderJpeg(cp, "INE REVERSO", 20);
  await cp.setInputFiles("#ine-frente-file", { name: "f.jpg", mimeType: "image/jpeg", buffer: front });
  await cp.setInputFiles("#ine-reverso-file", { name: "r.jpg", mimeType: "image/jpeg", buffer: back });
  await step2.getByAltText("Captured front of your INE").waitFor();
  await step2.getByAltText("Captured back of your INE").waitFor();
  const c = identity.credential;
  await cp.fill("#clave-elector", c.clave_elector);
  await cp.fill("#cic", c.cic);
  await cp.fill("#identificador", c.identificador_ciudadano);
  await cp.fill("#emision", String(c.emision));
  await cp.fill("#vigencia", String(c.vigencia));
  await step2.getByText("Birth date and sex match your CURP").waitFor();
  await step2.getByRole("button", { name: "Continue" }).click();
  const step3 = cp.getByTestId("onboarding-step-3");
  await step3.waitFor();
  await cp.check("#consentimiento");
  await step3.getByRole("button", { name: "Start liveness check" }).click();
  await step3.getByTestId("liveness-captured").waitFor({ timeout: 60_000 });
  await cp.fill("#ocupacion", "Economist");
  await cp.selectOption("#origen-recursos", "SALARIO");
  await cp.check("#declara-pep-no");
  // What regulation asks the client is worded for the client: no compliance vocabulary.
  const declarationsHits = [...((await step3.textContent()) ?? "").matchAll(TIP_OFF)].map((m) => m[0]);
  check(declarationsHits.length === 0, `the liveness and declarations step has no tipping-off words${declarationsHits.length ? `: ${declarationsHits.join(", ")}` : ""}`);
  await step3.getByTestId("step3-continue").click();
  const step4 = cp.getByTestId("onboarding-step-4");
  await step4.waitFor();
  // textContent: the agreements' collapsed text counts too.
  const reviewHits = [...((await step4.textContent()) ?? "").matchAll(TIP_OFF)].map((m) => m[0]);
  check(reviewHits.length === 0, `the review and the agreements have no tipping-off words${reviewHits.length ? `: ${reviewHits.join(", ")}` : ""}`);
  await cp.check("#acuerdo-contrato-cuenta");
  await cp.check("#acuerdo-aviso-privacidad");
  await cp.check("#acuerdo-declaracion-veracidad");
  const verify = cp.waitForResponse((r) => r.url().includes("/kyc/verificar") && r.request().method() === "POST", { timeout: 60_000 });
  await step4.getByTestId("submit-verification").click();
  const vr = await verify;
  const verdict = await vr.json();
  check(vr.status() === 200 && verdict.resultado?.resultado === "APROBADO", `KYC verification ${vr.status()} ${verdict.resultado?.resultado ?? JSON.stringify(verdict)}`);
  const status = cp.getByTestId("onboarding-status");
  await status.waitFor();
  await status.getByTestId("kyc-status-badge").and(cp.locator("[data-status=VERIFICADO]")).waitFor({ timeout: 30_000 });
  await status.getByRole("button", { name: "Go to dashboard" }).click();
  await cp.waitForURL("**/dashboard");
  await cp.getByTestId("kyc-header-badge").and(cp.locator("[data-status=VERIFICADO]")).waitFor();
  check(true, "client completes onboarding (VERIFICADO) and reaches the dashboard");
  // A savings plan (migration 0023) before any cash: its first purchase is skipped and the plan carries on.
  // Once the account is under review, neither the plan nor the Vault's Savings plans say anything about it.
  const plan = await pageFetch(cp, "POST", "/api/v1/market/order", {
    ticker: "AUG1",
    side: "buy",
    amount: "500.00",
    idempotency_key: crypto.randomUUID(),
    order_type: "savings_plan",
    frequency: "monthly",
  });
  state.plan = plan.body;
  check(
    plan.status === 201 && plan.body?.status === "active" && plan.body?.failure_reason === "SALDO_INSUFICIENTE",
    `a savings plan created before any deposit answered ${plan.status}: active, its first purchase skipped (${plan.body?.failure_reason})`,
    plan.body,
  );
  // The watchlist and a price target (migration 0024), before the review: under it, both keep working
  // like anyone's and never say why.
  const watched = await pageFetch(cp, "POST", "/api/v1/market/watchlist/AUG1/toggle", { watched: true });
  const target = await pageFetch(cp, "POST", "/api/v1/market/alerts", {
    ticker: "AUG1",
    target_price: "1800.00",
    direction: "above",
    idempotency_key: crypto.randomUUID(),
  });
  state.target = target.body;
  check(
    watched.status === 200 &&
      watched.body?.watched === true &&
      target.status === 201 &&
      target.body?.status === "active",
    `the client follows AUG1 (${watched.status}) and sets a price target at 1,800.00 (${target.status} ${target.body?.status})`,
    [watched.body, target.body],
  );
  // Client B: verified through the API; the internal-transfer recipient here and the subject of scenario B.
  state.b = await apiOnboard(cp, runId + 1, `e2e-b-${runId}@example.mx`);
  check(true, `client B ${state.b.nombre} verified through the API (CLABE ${state.b.clabe})`);

  // =========================================================================
  phase("2-structured-deposits");
  // =========================================================================
  state.deposits = [];
  // A first, ordinary deposit outside the band: it stays available, so the invest form can be submitted later.
  const first = await demoDeposit(cp, "20000");
  check(first.status === 201, `opening deposit of 20,000 answered ${first.status}`, first.status === 201 ? undefined : first.body);
  for (let i = 1; i <= 6 && !freeze; i++) {
    const r = await demoDeposit(cp, DEPOSIT);
    state.deposits.push({ i, ...r });
    check(r.status === 201, `deposit #${i} of ${DEPOSIT} answered ${r.status}`, r.status === 201 ? undefined : r.body);
    const f = await apiCall("GET", `/api/v1/aml/congelamientos?cliente_id=${clientId}`, { token: officer1Token });
    freeze = f.body?.congelamientos?.[0] ?? null;
    const al = await apiCall("GET", `/api/v1/aml/alertas?cliente_id=${clientId}&estado=TODOS`, { token: officer1Token });
    console.log(
      `   after #${i}: alerts=${JSON.stringify((al.body?.alertas ?? []).map((a) => [a.folio, a.regla.codigo, a.nivel_riesgo, a.puntaje, a.estado]))} freeze=${freeze ? `${freeze.folio} held ${freeze.retenido_vigente}` : "none"}`,
    );
  }
  check(freeze?.estado === "ACTIVO", "an AML alert fired and the account was frozen preventively", freeze ?? state.deposits);
  // A deposit while frozen: credited, then held.
  if (freeze) {
    const r = await demoDeposit(cp, "5000");
    state.frozenDeposit = r;
    check(r.status === 201, `a deposit while frozen is accepted (${r.status}) like any other`, r.body);
    const depJson = JSON.stringify(state.frozenDeposit.body ?? {});
    TIP_OFF.lastIndex = 0;
    check(!/RETEN|CONGEL|AML|ALERT/i.test(depJson), "the deposit response itself does not reveal the hold or the freeze", state.frozenDeposit.body);
  }

  // =========================================================================
  phase("3-client-sees-nothing");
  // =========================================================================
  // The last deposit's live refresh may still be loading: let it finish, or the reload aborts it.
  await apiQuiet(cp, "client");
  await cp.reload();
  await cp.getByTestId("vault-available").waitFor();
  await cp.waitForTimeout(1500);
  const tablero = lastResponse((e) => e.label === "client" && e.path === "/api/v1/tablero" && e.status === 200);
  check(tablero?.resBody?.boveda?.estado === "ACTIVA", `GET /tablero shows boveda.estado ${tablero?.resBody?.boveda?.estado} (must be ACTIVA)`);
  const tabJson = JSON.stringify(tablero?.resBody ?? {});
  check(!/CONGELADO|nivel_riesgo|es_pep|retenido_aml|alerta/i.test(tabJson), "GET /tablero carries no freeze, risk or alert field", tablero?.resBody);
  const yo = await pageFetch(cp, "GET", "/api/v1/yo");
  check(!/nivel_riesgo|es_pep|congel|alerta/i.test(JSON.stringify(yo.body)), "GET /yo carries no risk, PEP or freeze field", yo.body);
  const cuenta = await pageFetch(cp, "GET", "/api/v1/ifpe/cuenta");
  check(cuenta.body?.estado === "ACTIVA", `GET /ifpe/cuenta estado ${cuenta.body?.estado}`, cuenta.body);
  const movs = await pageFetch(cp, "GET", "/api/v1/ifpe/movimientos");
  state.clientMovements = movs.body;
  const movJson = JSON.stringify(movs.body ?? []);
  check(!/aml|pld|congel|alerta|cumplimiento/i.test(movJson), "client movements carry no AML wording (descriptions, keys)", movs.body);
  const vaultText = await cp.locator("main").innerText();
  check((await cp.getByText(/Account (congelad|frozen|restrict)/i).count()) === 0, "vault shows no 'Account ...' restriction banner");
  const holdLine = await cp.getByText(/MXN on hold \(still fully backed\)/).count();
  check(holdLine > 0 || /0\.00/.test(tablero?.resBody?.boveda?.saldo_bloqueado ?? ""), `held funds use the neutral hold copy (${holdLine} line(s))`);
  const hits = [...vaultText.matchAll(TIP_OFF)].map((m) => m[0]);
  check(hits.length === 0, `dashboard text has no tipping-off words (${hits.join(", ") || "none"})`, hits);
  await shot(cp, "client-dashboard-frozen");
  // The Vault's Savings plans (migration 0023): the plan, active, its skipped purchase in neutral words.
  await openTab(cp, "Vault");
  const planRow = cp.getByTestId("savings-plan").and(cp.locator(`[data-plan-id="${state.plan?.plan_id}"]`));
  await planRow.waitFor({ timeout: 10_000 }).catch(() => undefined);
  const plans = await pageFetch(cp, "GET", "/api/v1/market/savings-plans");
  check(
    plans.status === 200 &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv|riesgo/i.test(
        JSON.stringify(plans.body),
      ),
    "the client's savings plans from the API carry no AML wording",
    plans.body,
  );
  check(
    (await planRow.count()) === 1 &&
      (await planRow.getAttribute("data-status")) === "active" &&
      (await planRow.getByTestId("savings-plan-last").innerText()).includes("not enough available cash"),
    "the Vault lists the plan, active, its skipped purchase in neutral words",
    (await planRow.count()) === 1 ? await planRow.innerText() : "no row",
  );
  // The Watchlist (migration 0024): AUG1, not held, with its price target; the reads say nothing either.
  const watchRow = cp.getByTestId("watchlist-row").and(cp.locator("[data-ticker=AUG1]"));
  await watchRow.waitFor({ timeout: 10_000 }).catch(() => undefined);
  const following = {
    watchlist: await pageFetch(cp, "GET", "/api/v1/market/watchlist"),
    "price targets": await pageFetch(cp, "GET", "/api/v1/market/alerts"),
    "order history": await pageFetch(cp, "GET", "/api/v1/market/orders/history"),
  };
  for (const [what, read] of Object.entries(following)) {
    check(
      read.status === 200 &&
        !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv|riesgo/i.test(
          JSON.stringify(read.body),
        ),
      `the client's ${what} from the API (${read.status}) carries no AML wording`,
      read.body,
    );
  }
  check(
    (await watchRow.count()) === 1 &&
      (await watchRow.getByTestId("watchlist-row-target").innerText()) === "Rises to $1,800.00",
    "the Vault's Watchlist lists AUG1 with its price target, as for anyone",
    (await watchRow.count()) === 1 ? await watchRow.innerText() : "no row",
  );
  const vaultHits = await tipOffWords(cp);
  check(
    vaultHits.length === 0,
    `the Vault, its savings plans and watchlist included, has no tipping-off words (${vaultHits.join(", ") || "none"})`,
    vaultHits,
  );
  await shot(cp, "client-vault-plans-frozen");
  // The Orders page (its history) and the asset's Price alerts card: nothing there either.
  await cp.getByTestId("vault-order-history").click();
  await cp.waitForURL("**/dashboard/orders?tab=history");
  await cp.getByTestId("order-history").waitFor({ timeout: 10_000 }).catch(() => undefined);
  const ordersHits = await tipOffWords(cp);
  check(
    (await cp.getByTestId("order-history").count()) === 1 && ordersHits.length === 0,
    `the Orders page's history has no tipping-off words (${ordersHits.join(", ") || "none"})`,
    ordersHits,
  );
  await shot(cp, "client-orders-frozen");
  // The SPEI tracker (roadmap item 17): the client's transfers and clarifications read as anyone's,
  // the Transfers page and the inspector say nothing, and a clarification still opens (it moves no
  // money; refusing it would tell).
  const trackerReads = {
    transfers: await pageFetch(cp, "GET", "/api/v1/wealth/spei/transfers"),
    clarifications: await pageFetch(cp, "GET", "/api/v1/wealth/spei/disputes"),
  };
  for (const [what, read] of Object.entries(trackerReads)) {
    check(
      read.status === 200 &&
        !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv|riesgo/i.test(
          JSON.stringify(read.body),
        ),
      `the client's SPEI ${what} from the API (${read.status}) carry no AML wording`,
      read.body,
    );
  }
  check(
    (trackerReads.transfers.body?.transfers ?? []).some((t) => t.kind === "deposit" && t.status === "settled"),
    "the deposits made while frozen are in the tracker, settled, like anyone's",
    trackerReads.transfers.body,
  );
  await openTab(cp, "Transfers");
  const depositRow = cp
    .getByTestId("transfer-row")
    .and(cp.locator("[data-direction=incoming][data-status=settled]"))
    .first();
  await depositRow.waitFor({ timeout: 10_000 });
  const transfersHits = await tipOffWords(cp);
  check(
    transfersHits.length === 0,
    `the Transfers page has no tipping-off words (${transfersHits.join(", ") || "none"})`,
    transfersHits,
  );
  await shot(cp, "client-transfers-frozen");
  await depositRow.click();
  const inspector = cp.getByTestId("transfer-inspector");
  await inspector.and(cp.locator("[data-status=ready]")).waitFor({ timeout: 10_000 });
  await inspector.getByTestId("clarification-start").click();
  await inspector.getByTestId("clarification-reason").and(cp.locator("[data-reason=not_recognized]")).click();
  const clarified = await withResponse(
    cp,
    (x) => x.url().endsWith("/api/v1/wealth/spei/disputes") && x.request().method() === "POST",
    () => inspector.getByTestId("clarification-submit").click(),
  );
  await inspector.getByTestId("clarification-opened").waitFor({ timeout: 10_000 });
  state.frozenClarification = await clarified.json().catch(() => null);
  const inspectorHits = [...(await inspector.innerText()).matchAll(TIP_OFF)].map((m) => m[0]);
  check(
    clarified.status() === 201 && inspectorHits.length === 0,
    `a clarification opens on a deposit as for anyone (${clarified.status()}); the inspector has no tipping-off words (${inspectorHits.join(", ") || "none"})`,
    inspectorHits,
  );
  await shot(cp, "client-clarification-frozen");
  await cp.keyboard.press("Escape");
  await inspector.waitFor({ state: "detached" });
  await cp
    .getByTestId("transfers-tabs")
    .getByText(/^Clarifications/)
    .click();
  await cp.getByTestId("clarification").first().waitFor({ timeout: 10_000 });
  const clarificationsHits = await tipOffWords(cp);
  check(
    clarificationsHits.length === 0,
    `the client's clarifications have no tipping-off words (${clarificationsHits.join(", ") || "none"})`,
    clarificationsHits,
  );
  await cp.goto(`${BASE}/dashboard/asset/AUG1`);
  const targetRow = cp.getByTestId("price-alert").and(cp.locator(`[data-alert-id="${state.target?.alert_id}"]`));
  await targetRow.waitFor({ timeout: 10_000 }).catch(() => undefined);
  const assetHits = await tipOffWords(cp);
  check(
    (await targetRow.count()) === 1 &&
      (await targetRow.getAttribute("data-status")) === "active" &&
      (await cp.getByTestId("watch-toggle").getAttribute("aria-pressed")) === "true" &&
      assetHits.length === 0,
    `AUG1's page shows the star and the active target, with no tipping-off words (${assetHits.join(", ") || "none"})`,
    assetHits,
  );
  await shot(cp, "client-price-alerts-frozen");
  // The Reserve tab on a fresh snapshot (a new client's first proof cuts again,
  // over every account): the held funds are in the leaf, with the neutral copy,
  // and the proof still verifies.
  const cutClient = { email: `e2e-cut-${runId}@example.mx`, password: client.password };
  const cutReg = await apiCall("POST", "/api/v1/auth/registro", {
    body: { tipo_persona: "FISICA", nombre: "Corte", apellido_paterno: "Nuevo", email: cutClient.email, password: cutClient.password },
  });
  const cutProof = await apiCall("GET", "/api/v1/reserva/prueba", { token: (await apiLogin(cutClient)).token });
  check(cutReg.status === 201 && cutProof.status === 200, `a fresh reserve snapshot is cut (proof ${cutProof.status})`);
  const ownProof = await pageFetch(cp, "GET", "/api/v1/reserva/prueba");
  check(!/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido/i.test(JSON.stringify(ownProof.body ?? {})), "the client's reserve proof carries no AML wording", ownProof.body);
  await openTab(cp, "Reserve");
  await cp.getByTestId("leaf-total").waitFor();
  const holdRow = cp.getByTestId("balance-line").and(cp.locator("[data-key=hold]"));
  const heldAtCut = Number(ownProof.body?.desglose?.bloqueado ?? 0);
  check(
    heldAtCut > 0 ? (await holdRow.innerText()).includes("Funds on hold (still fully backed)") : (await holdRow.count()) === 0,
    `held funds in the leaf use the neutral hold copy (${ownProof.body?.desglose?.bloqueado ?? "no breakdown"} on hold)`,
  );
  await cp.getByTestId("verify-inclusion").click();
  await cp.getByTestId("proof-verdict").and(cp.locator("[data-status=verified]")).waitFor({ timeout: 20_000 });
  check(true, "a client with funds on hold still verifies their inclusion in the reserve");
  const reserveHits = await tipOffWords(cp);
  check(reserveHits.length === 0, `the Reserve tab has no tipping-off words (${reserveHits.join(", ") || "none"})`, reserveHits);
  await shot(cp, "client-reserve-held");
  // The Security tab (migration 0019): the devices, the credentials and the
  // security log tell a client under review nothing either, on screen or in
  // what the API answers.
  await openTab(cp, "Security");
  await cp.getByTestId("session-row").first().waitFor();
  await cp.getByTestId("security-event").first().waitFor();
  // Passkeys and recovery codes (migration 0027) load with the rest.
  await cp.getByTestId("passkeys-empty").waitFor();
  await cp.getByTestId("recovery-generate").waitFor();
  const securityReads = await Promise.all(
    [
      "/api/v1/auth/sessions",
      "/api/v1/auth/security/events",
      "/api/v1/auth/security/preferences",
      "/api/v1/auth/passkeys",
      "/api/v1/auth/recovery-codes",
      "/api/v1/auth/step-up",
    ].map((path) => pageFetch(cp, "GET", path)),
  );
  check(
    securityReads.every((r) => r.status === 200) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(securityReads.map((r) => r.body)),
      ),
    "the client's sessions, security log, preferences, passkeys, recovery codes and step-up methods carry no AML wording",
    securityReads.map((r) => r.body),
  );
  check(
    await cp.getByTestId("session-row").first().getByTestId("current-device-badge").isVisible(),
    "a client with funds on hold still sees their devices, this one marked current",
  );
  const securityHits = await tipOffWords(cp);
  check(securityHits.length === 0, `the Security tab has no tipping-off words (${securityHits.join(", ") || "none"})`, securityHits);
  await shot(cp, "client-security-frozen");
  // The Document Inbox and Legal Beneficiaries (migration 0020): the month's
  // statement shows held funds with the neutral copy only, and neither page,
  // nor what the API answers, tells a client under review anything.
  await openTab(cp, "Documents");
  const statementRow = cp.getByTestId("document-row").and(cp.locator("[data-kind=account_statement]")).first();
  await statementRow.waitFor();
  const statementId = await statementRow.getAttribute("data-id");
  await statementRow.click();
  const documentViewer = cp.getByTestId("document-viewer");
  await documentViewer.getByTestId("statement-closing").waitFor();
  const documentReads = await Promise.all(
    ["/api/v1/wealth/documentos", `/api/v1/wealth/documentos/${statementId}`, "/api/v1/kyc/beneficiarios"].map((path) =>
      pageFetch(cp, "GET", path),
    ),
  );
  check(
    documentReads.every((r) => r.status === 200) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        // The holder's own name is not the bank's wording.
        JSON.stringify(documentReads.map((r) => r.body), (key, value) => (key === "holder" ? undefined : value)),
      ),
    "the client's documents, statement and beneficiaries carry no AML wording",
    documentReads.map((r) => r.body),
  );
  const onHold = documentReads[1].body?.closing_breakdown?.on_hold ?? "0";
  const statementText = await documentViewer.getByTestId("document-screen").innerText();
  check(
    Number(onHold) > 0 ? statementText.includes("Funds on hold (still fully backed)") : !statementText.includes("on hold"),
    `the statement shows held funds only as "Funds on hold (still fully backed)" (${onHold} on hold)`,
  );
  const documentHits = await tipOffWords(cp);
  check(documentHits.length === 0, `the Documents page and its statement have no tipping-off words (${documentHits.join(", ") || "none"})`, documentHits);
  await shot(cp, "client-statement-frozen");
  // The statement as the server's PDF (migration 0033's Download PDF): held funds with the same neutral
  // words, and nothing else a client under review could read anything into.
  const [frozenStatementPdf] = await Promise.all([
    cp.waitForEvent("download"),
    documentViewer.getByTestId("document-pdf").click(),
  ]);
  const frozenStatementBytes = readFileSync(await frozenStatementPdf.path());
  const frozenStatementText = pdfText(frozenStatementBytes);
  const frozenStatementHits = [...frozenStatementText.matchAll(TIP_OFF)].map((m) => m[0]);
  check(
    frozenStatementBytes.subarray(0, 5).toString() === "%PDF-" &&
      frozenStatementHits.length === 0 &&
      !/congel|alerta|cumplimiento|sospech|preventiv|\buif\b|\bpld\b|\baml\b/i.test(frozenStatementText) &&
      (Number(onHold) > 0
        ? frozenStatementText.includes("Funds on hold (still fully backed)")
        : !/on hold/i.test(frozenStatementText)),
    `the statement's PDF from the server says nothing either: held funds only as "Funds on hold (still fully backed)" (${frozenStatementHits.join(", ") || "no tipping-off words"})`,
    frozenStatementHits,
  );
  await cp.keyboard.press("Escape");
  await documentViewer.waitFor({ state: "detached" });
  await openTab(cp, "Beneficiaries");
  await cp.getByTestId("designation-history").waitFor();
  const beneficiaryHits = await tipOffWords(cp);
  check(beneficiaryHits.length === 0, `the Beneficiaries page has no tipping-off words (${beneficiaryHits.join(", ") || "none"})`, beneficiaryHits);
  await shot(cp, "client-beneficiaries-frozen");
  // The Tax Center (migration 0021): the summary, the W-8BEN and the
  // accounting CSV tell a client under review nothing either.
  await openTab(cp, "Taxes");
  await cp.getByTestId("tax-summary").waitFor();
  await cp.getByTestId("w8ben-panel").waitFor();
  const taxRead = await pageFetch(cp, "GET", "/api/v1/wealth/impuestos");
  const taxCsv = await cp.evaluate(async (api) => {
    const session = JSON.parse(sessionStorage.getItem("synthetic-capital-session") ?? "{}")?.state?.token;
    const r = await fetch(`${api}/api/v1/wealth/impuestos/export.csv`, {
      credentials: "include",
      headers: { "x-sesion-id": session },
    });
    return { status: r.status, text: await r.text() };
  }, API);
  check(
    taxRead.status === 200 &&
      taxCsv.status === 200 &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(taxRead.body, (key, value) => (key === "profile" ? undefined : value)) + taxCsv.text,
      ),
    "the client's tax summary, W-8BEN and accounting CSV carry no AML wording",
    { body: taxRead.body, csv: taxCsv.text.slice(0, 400) },
  );
  const taxHits = await tipOffWords(cp);
  check(taxHits.length === 0, `the Tax Center has no tipping-off words (${taxHits.join(", ") || "none"})`, taxHits);
  await shot(cp, "client-taxes-frozen");
  // The Constancia de Retenciones (migration 0033): as JSON, on screen and as the server's PDF, the same
  // as for anyone. The recipient block is the client's own name and address, not the bank's wording.
  const constanciaRead = await pageFetch(cp, "GET", "/api/v1/wealth/impuestos/constancia");
  await cp.getByTestId("tax-constancia").click();
  const frozenConstancia = cp.getByTestId("constancia-viewer");
  await frozenConstancia.getByTestId("constancia-screen").waitFor();
  const [frozenConstanciaPdf] = await Promise.all([
    cp.waitForEvent("download"),
    frozenConstancia.getByTestId("constancia-pdf").click(),
  ]);
  const frozenConstanciaBytes = readFileSync(await frozenConstanciaPdf.path());
  const frozenConstanciaText = pdfText(frozenConstanciaBytes);
  const frozenConstanciaHits = [
    ...frozenConstanciaText.matchAll(TIP_OFF),
    ...(await frozenConstancia.innerText()).matchAll(TIP_OFF),
  ].map((m) => m[0]);
  check(
    constanciaRead.status === 200 &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(constanciaRead.body, (key, value) => (key === "recipient" ? undefined : value)),
      ) &&
      frozenConstanciaBytes.subarray(0, 5).toString() === "%PDF-" &&
      frozenConstanciaHits.length === 0 &&
      !/congel|alerta|cumplimiento|sospech|preventiv|\buif\b|\bpld\b|\baml\b/i.test(frozenConstanciaText),
    `the Constancia, as JSON, on screen and as the server's PDF, carries no AML wording (${frozenConstanciaHits.join(", ") || "no tipping-off words"})`,
    { hits: frozenConstanciaHits, folio: constanciaRead.body?.folio },
  );
  await shot(cp, "client-constancia-frozen");
  await cp.keyboard.press("Escape");
  await frozenConstancia.waitFor({ state: "detached" });
  // The Notification Center (migration 0028): a client with funds on hold
  // reads their notifications like anyone else, and neither the page nor what
  // the API answers says why anything was unavailable.
  const notificationReads = await Promise.all(
    [
      "/api/v1/wealth/notifications",
      "/api/v1/wealth/notifications?category=MARKET",
      "/api/v1/wealth/notifications?category=TRANSFERS",
      "/api/v1/wealth/notifications?category=SECURITY",
    ].map((path) => pageFetch(cp, "GET", path)),
  );
  check(
    notificationReads.every((r) => r.status === 200) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(notificationReads.map((r) => r.body)),
      ),
    "the client's notifications, in every category, carry no AML wording",
    notificationReads.map((r) => r.body.unread),
  );
  await cp.goto(`${BASE}/dashboard/notifications`);
  await cp.getByTestId("notification-center").waitFor();
  const notificationHits = await tipOffWords(cp);
  check(
    notificationHits.length === 0,
    `the Notification Center has no tipping-off words (${notificationHits.join(", ") || "none"})`,
    notificationHits,
  );
  check(
    await cp.getByTestId("notification-bell").isVisible(),
    "a client with funds on hold still has their notification bell",
  );
  await shot(cp, "client-notifications-frozen");
  // The investor profile (migration 0029): a client with funds on hold answers
  // it like anyone else (it moves no money, and refusing would tell), and
  // neither the page nor the API says anything about the review.
  await cp.goto(`${BASE}/dashboard/investor-profile`);
  await cp.getByTestId("profile-question").first().waitFor();
  for (const [key, label] of [
    ["horizon", "In more than 5 years"],
    ["objective", "Growth over the long term"],
    ["liquidity", "Less than half"],
    ["experience", "Regularly: funds and stocks"],
    ["drawdown", "Hold and wait"],
  ]) {
    await cp.locator(`[data-testid=profile-question][data-key=${key}]`).getByText(label, { exact: true }).click();
  }
  const profileSaved = cp.waitForResponse(
    (r) => r.url().includes("/api/v1/kyc/investor-profile") && r.request().method() === "POST",
  );
  await cp.getByTestId("profile-save").click();
  check(
    (await profileSaved).status() === 201,
    "a client with funds on hold saves their investor profile like anyone else (201)",
  );
  await cp.waitForFunction(
    () => document.querySelector("[data-testid=profile-seal]")?.getAttribute("data-status") === "verified",
  );
  const profileRead = await pageFetch(cp, "GET", "/api/v1/kyc/investor-profile");
  check(
    profileRead.status === 200 &&
      profileRead.body.current?.risk_profile === "GROWTH" &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(profileRead.body),
      ),
    "the client's investor profile carries no AML wording",
    profileRead.body?.current,
  );
  const profileHits = await tipOffWords(cp);
  check(
    profileHits.length === 0,
    `the Investor profile page has no tipping-off words, not even "risk" (${profileHits.join(", ") || "none"})`,
    profileHits,
  );
  await shot(cp, "client-investor-profile-frozen");
  // The activity ledger (migration 0029): the deposits that are on hold show as
  // deposits, the holds themselves never, and it still adds up to the vault.
  const activityReads = await Promise.all(
    ["", "?category=DEPOSITS", "?category=WITHDRAWALS", "?category=TRADES", "?category=YIELD"].map((query) =>
      pageFetch(cp, "GET", `/api/v1/wealth/activity${query}`),
    ),
  );
  check(
    activityReads.every((r) => r.status === 200) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|retenci|sospech|uif|preventiv/i.test(
        JSON.stringify(activityReads.map((r) => r.body)),
      ),
    "the client's activity, in every category, carries no AML wording and no hold",
    activityReads[0].body?.totals,
  );
  const frozenVault = (await pageFetch(cp, "GET", "/api/v1/tablero")).body.boveda;
  const frozenTotals = activityReads[0].body.totals.all;
  check(
    toUnits(frozenTotals.inflow) - toUnits(frozenTotals.outflow) ===
      toUnits(frozenVault.saldo_disponible) +
        toUnits(frozenVault.saldo_bloqueado) +
        toUnits(frozenVault.saldo_comprometido ?? "0"),
    "the activity adds up to the vault's cash, the funds on hold included",
    { totals: frozenTotals, vault: frozenVault },
  );
  await cp.goto(`${BASE}/dashboard/activity`);
  await cp.getByTestId("activity-row").first().waitFor();
  const activityHits = await tipOffWords(cp);
  check(
    activityHits.length === 0,
    `the Activity ledger has no tipping-off words (${activityHits.join(", ") || "none"})`,
    activityHits,
  );
  await shot(cp, "client-activity-frozen");
  // The corporate calendar (migration 0031) moves no money: the market's dates and the client's own
  // fixed terms read the same with funds on hold, and nothing on it says otherwise.
  const calendarReads = await Promise.all(
    ["ALL", "MY_PORTFOLIO"].map((scope) => pageFetch(cp, "GET", `/api/v1/market/corporate-events?scope=${scope}`)),
  );
  check(
    calendarReads.every((r) => r.status === 200 && Array.isArray(r.body?.events) && r.body.events.length > 0) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv/i.test(
        JSON.stringify(calendarReads.map((r) => r.body)),
      ),
    `the client's corporate calendar answers as for anyone (${calendarReads.map((r) => r.body?.events?.length).join(" and ")} events) and carries no AML wording`,
    calendarReads.map((r) => r.status),
  );
  await cp.goto(`${BASE}/dashboard/calendar`);
  await cp.getByTestId("calendar-event").first().waitFor();
  const calendarHits = await tipOffWords(cp);
  check(
    calendarHits.length === 0,
    `the Corporate calendar has no tipping-off words (${calendarHits.join(", ") || "none"})`,
    calendarHits,
  );
  await shot(cp, "client-calendar-frozen");
  // The Vault home (balance, reserve seal, deposit card, chart) must not tip off either.
  await openTab(cp, "Vault");
  await cp.getByTestId("vault-total").waitFor();
  await cp.getByTestId("spei-copy").waitFor();
  const homeHits = await tipOffWords(cp);
  check(homeHits.length === 0, `vault home text has no tipping-off words (${homeHits.join(", ") || "none"})`, homeHits);
  await shot(cp, "client-vault-frozen");

  // =========================================================================
  phase("4-client-operations-refused");
  // =========================================================================
  // Invest through the UI.
  await openTab(cp, "Invest");
  await cp.fill("#bridge-amount", "1000");
  await cp.getByText("182d").click();
  await cp.getByLabel(/no early withdrawal/).check();
  const lockEnabled = await cp.getByRole("button", { name: /Lock funds/ }).isEnabled();
  check(lockEnabled, "invest form can be submitted (available balance outside the held pattern)");
  const invR = await withResponse(cp, (r) => r.url().endsWith("/api/v1/sofom/mutuos") && r.request().method() === "POST", () =>
    cp.getByRole("button", { name: /Lock funds/ }).click({ timeout: 5000 }),
  );
  const invBody = await invR.json().catch(() => null);
  check(invBody?.error?.codigo === "OPERACION_NO_DISPONIBLE", `invest answered ${invR.status()} ${invBody?.error?.codigo}`, invBody);
  await cp.getByText(GENERIC).first().waitFor({ timeout: 5000 }).catch(() => undefined);
  check((await cp.getByText(GENERIC).count()) > 0, "the invest form shows only the constant OPERACION_NO_DISPONIBLE message");
  await shot(cp, "client-invest-refused");
  // Pesos to dollars (migration 0030): the converter shows the live rate as for anyone (a quote moves no
  // money), and converting gets the same constant refusal, in the drawer, without a word about why.
  await openTab(cp, "Account");
  await cp.getByTestId("account-fx-convert").click();
  const fxDrawer = cp.getByTestId("fx-drawer");
  await fxDrawer.getByTestId("fx-quote").waitFor({ timeout: 10_000 });
  await fxDrawer.getByTestId("fx-amount").fill("100");
  await fxDrawer.getByTestId("fx-credit").filter({ hasText: "USD" }).waitFor();
  const fxR = await withResponse(
    cp,
    (r) => r.url().endsWith("/api/v1/wealth/fx/convert") && r.request().method() === "POST",
    () => fxDrawer.getByTestId("fx-confirm").click(),
  );
  const fxBody = await fxR.json().catch(() => null);
  await fxDrawer
    .getByTestId("fx-error")
    .waitFor({ timeout: 5000 })
    .catch(() => undefined);
  const fxShown = await fxDrawer
    .getByTestId("fx-error")
    .innerText()
    .catch(() => "");
  check(
    fxBody?.error?.codigo === "OPERACION_NO_DISPONIBLE" && fxShown.trim() === GENERIC,
    `converting pesos to dollars answered ${fxR.status()} ${fxBody?.error?.codigo}; the drawer shows only the constant message`,
    { body: fxBody, shown: fxShown },
  );
  const fxHits = await tipOffWords(cp);
  check(fxHits.length === 0, `the converter has no tipping-off words (${fxHits.join(", ") || "none"})`, fxHits);
  await shot(cp, "client-fx-refused");
  await cp.keyboard.press("Escape");
  await fxDrawer.waitFor({ state: "detached" });
  // Transfer, SPEI send and withdrawal through the API with the client's own session.
  const internalClabe = state.b.clabe;
  const externalClabe = clabeWithCheck("01218000123456789");
  // Money leaving needs a fresh check first (step-up, migration 0022), asked before any AML rule:
  // without it any client gets the same 403, and the check itself works and says nothing.
  const unconfirmed = await pageFetch(cp, "POST", "/api/v1/ifpe/transferencias", {
    clabe_destino: internalClabe,
    monto: "100.00",
    clave_idempotencia: crypto.randomUUID(),
  });
  const confirmed = await pageFetch(cp, "POST", "/api/v1/auth/step-up", { password: client.password });
  check(
    unconfirmed.status === 403 &&
      unconfirmed.body?.error?.codigo === "STEP_UP_REQUERIDO" &&
      confirmed.status === 200 &&
      confirmed.body?.metodo === "CONTRASENA" &&
      !/aml|pld|congel|alerta|cumplimiento|retenido|sospech|uif|preventiv|riesgo/i.test(JSON.stringify([unconfirmed.body, confirmed.body])),
    `without a fresh check a transfer answers ${unconfirmed.status} ${unconfirmed.body?.error?.codigo}; the client confirms like anyone (${confirmed.status}), and neither answer says anything`,
    [unconfirmed.body, confirmed.body],
  );
  const attempts = {
    transferencia: await pageFetch(cp, "POST", "/api/v1/ifpe/transferencias", { clabe_destino: internalClabe, monto: "100.00", clave_idempotencia: crypto.randomUUID() }),
    spei: await pageFetch(cp, "POST", "/api/v1/spei/transfer", {
      clabe_destino: externalClabe,
      beneficiario_nombre: "Proveedor Externo SA",
      monto: "100.00",
      clave_idempotencia: crypto.randomUUID(),
    }),
    retiro: await pageFetch(cp, "POST", "/api/v1/ifpe/retiros", { clabe_destino: externalClabe, monto: "100.00", clave_idempotencia: crypto.randomUUID() }),
    inversion: { status: invR.status(), body: invBody },
    conversion: { status: fxR.status(), body: fxBody },
    // A new savings plan (migration 0023): refused like everything else, before any purchase.
    plan: await pageFetch(cp, "POST", "/api/v1/market/order", {
      ticker: "AUG1",
      side: "buy",
      amount: "100.00",
      idempotency_key: crypto.randomUUID(),
      order_type: "savings_plan",
      frequency: "weekly",
    }),
  };
  state.refusals = attempts;
  for (const [k, v] of Object.entries(attempts)) {
    check(v.body?.error?.codigo === "OPERACION_NO_DISPONIBLE", `${k} attempt answered ${v.status} ${v.body?.error?.codigo}: ${v.body?.error?.mensaje}`, v.body);
  }
  const shapes = new Set(Object.values(attempts).map((v) => JSON.stringify([v.status, v.body])));
  check(shapes.size === 1, "every refused operation gets the identical status and body", [...shapes]);
  // Stopping purchases moves no money: pausing the existing plan works as for anyone.
  const paused = await pageFetch(cp, "POST", `/api/v1/market/savings-plans/${state.plan?.plan_id}/pause`);
  check(
    paused.status === 200 && paused.body?.status === "paused",
    `the client under review can still pause a savings plan (${paused.status} ${paused.body?.status})`,
    paused.body,
  );
  // Following and price targets move no money: they work as for anyone (refusing them would tip off).
  const followingChanges = {
    unfollow: await pageFetch(cp, "POST", "/api/v1/market/watchlist/AUG1/toggle", { watched: false }),
    "new target": await pageFetch(cp, "POST", "/api/v1/market/alerts", {
      ticker: "AUG1",
      target_price: "1500.00",
      direction: "below",
      idempotency_key: crypto.randomUUID(),
    }),
    "cancel target": await pageFetch(cp, "POST", `/api/v1/market/alerts/${state.target?.alert_id}/cancel`),
  };
  check(
    followingChanges.unfollow.status === 200 &&
      followingChanges.unfollow.body?.watched === false &&
      followingChanges["new target"].status === 201 &&
      followingChanges["cancel target"].status === 200 &&
      followingChanges["cancel target"].body?.status === "cancelled" &&
      !/aml|pld|congel|alerta|cumplimiento|retenido|sospech|uif|preventiv|riesgo|OPERACION_NO_DISPONIBLE/i.test(
        JSON.stringify(Object.values(followingChanges).map((r) => r.body)),
      ),
    `under review the client still unfollows (${followingChanges.unfollow.status}), sets (${followingChanges["new target"].status}) and cancels (${followingChanges["cancel target"].status}) price targets, and nothing says why`,
    Object.fromEntries(Object.entries(followingChanges).map(([k, v]) => [k, [v.status, v.body]])),
  );
  // Linking a bank account in their own name moves none of their money either (the cent leaves the
  // institution's operating account, migration 0034): it starts as for anyone, and neither the answers
  // nor the Account page say anything. A CLABE smoke.mjs never links: a CLABE is active for one client
  // only, and a smoke run that stops before unlinking its own must not fail this check.
  const linking = await pageFetch(cp, "POST", "/api/v1/wealth/linked-accounts/link", {
    clabe: clabeWithCheck("63818000001357913"),
  });
  const linkedRead = await pageFetch(cp, "GET", "/api/v1/wealth/linked-accounts");
  check(
    linking.status === 201 &&
      linking.body?.verification?.status === "sending" &&
      linkedRead.status === 200 &&
      linkedRead.body?.verifications?.some((v) => v.id === linking.body?.verification?.id) &&
      !/aml|pld|congel|alerta|cumplimiento|nivel_riesgo|es_pep|retenido|sospech|uif|preventiv|riesgo|OPERACION_NO_DISPONIBLE/i.test(
        JSON.stringify([linking.body, linkedRead.body]),
      ),
    `under review the client still links an account in their name, as anyone (${linking.status} ${linking.body?.verification?.status}), and neither answer says anything`,
    [linking.status, linking.body, linkedRead.body],
  );
  const verificationOnPage = cp.getByTestId("linked-accounts").getByTestId("verification-row");
  await verificationOnPage
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => undefined);
  const linkedHits = await tipOffWords(cp);
  check(
    (await verificationOnPage.count()) === 1 && linkedHits.length === 0,
    `the Account page shows the verification as for anyone, with no tipping-off words (${linkedHits.join(", ") || "none"})`,
    linkedHits,
  );
  await shot(cp, "client-linked-accounts-frozen");

  // =========================================================================
  phase("5-officer1-console");
  // =========================================================================
  const o1Ctx = await newContext("officer1");
  const o1 = await o1Ctx.newPage();
  await uiLogin(o1, OFFICER1);
  await o1.waitForURL("**/admin/aml", { timeout: 15_000 }).catch(() => undefined);
  check(new URL(o1.url()).pathname === "/admin/aml", `officer 1 lands on ${new URL(o1.url()).pathname}`);
  const rows = o1.getByTestId("aml-alert-row");
  await rows.first().waitFor({ timeout: 20_000 }).catch(() => undefined);
  const nRows = await rows.count();
  check(nRows > 0, `the feed lists ${nRows} alert row(s)`);
  await shot(o1, "officer1-feed");
  const feedPage = lastResponse((e) => e.label === "officer1" && e.path === "/api/v1/aml/alertas" && !e.query.actualizadas_desde && e.status === 200);
  const clientAlerts = (feedPage?.resBody?.alertas ?? []).filter((a) => a.cliente.id === clientId);
  check(clientAlerts.length > 0, `the client's alerts are in the feed page (${clientAlerts.map((a) => `#${a.folio} ${a.regla.codigo} ${a.nivel_riesgo} ${a.puntaje}`).join("; ")})`);
  const critical = clientAlerts.find((a) => a.congelamiento) ?? clientAlerts[0];
  state.criticalAlert = critical;
  if (critical) {
    const row = alertRow(o1, critical.folio).first();
    const rowText = (await row.innerText().catch(() => "")).replace(/\s+/g, " ");
    check(rowText.includes(critical.regla.codigo), `feed row #${critical.folio} shows rule ${critical.regla.codigo}`, rowText);
    check(rowText.includes(String(Math.round(Number(critical.puntaje)))) || rowText.includes(critical.puntaje), `feed row shows the score ${critical.puntaje}`, rowText);
    check((await row.getAttribute("data-level")) === critical.nivel_riesgo, `feed row level ${critical.nivel_riesgo}`);
    // Summary bar.
    const summary = lastResponse((e) => e.label === "officer1" && e.path === "/api/v1/aml/resumen" && e.status === 200);
    check(summary?.resBody?.congelamientos_activos >= 1, `summary counts ${summary?.resBody?.congelamientos_activos} active freeze(s)`, summary?.resBody);

    // Case file.
    await row.click();
    const drawer = o1.getByRole("dialog");
    await drawer.waitFor();
    await drawer.getByText("Score breakdown").waitFor({ timeout: 10_000 }).catch(() => undefined);
    check(o1.url().includes(`alerta=${critical.id}`), "opening a row deep-links ?alerta=<id>");
    const detail = lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/alertas/${critical.id}`);
    check(detail?.status === 200, `GET /aml/alertas/{id} answered ${detail?.status}`, detail?.resBody);
    state.detail = detail?.resBody;
    const dText = (await drawer.innerText()).replace(/\s+/g, " ");
    for (const s of ["Score breakdown", "Transaction context", "Client", "Resolution", "History"]) {
      check(dText.toLowerCase().includes(s.toLowerCase()), `case file has the "${s}" section`);
    }
    check((detail?.resBody?.movimientos ?? []).length > 0, `case file lists ${(detail?.resBody?.movimientos ?? []).length} pattern movement(s)`);
    check(/Client restricted|Preventive restriction|restriction/i.test(dText), "case file shows the client is restricted");
    await shot(o1, "officer1-casefile");

    // Take.
    await drawer.getByRole("button", { name: "Take for review" }).click();
    await drawer.getByText("is assigned to you").waitFor({ timeout: 10_000 }).catch(() => undefined);
    const take = lastResponse((e) => e.label === "officer1" && e.path.endsWith("/resolver") && e.reqBody?.accion === "TOMAR");
    check(take?.status === 201 && take?.resBody?.alerta?.estado === "EN_REVISION", `TOMAR answered ${take?.status} ${take?.resBody?.alerta?.estado ?? JSON.stringify(take?.resBody)}`);

    // False positive with an unfreeze request.
    await drawer.getByText("Clear as false positive").first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    await drawer.getByRole("radio", { name: /Clear as false positive/ }).check();
    await drawer.getByLabel("Dictamen").fill("Depósitos de la venta documentada de un inmueble; escritura pública y estado de cuenta verificados.");
    const releaseChoice = drawer.getByRole("radio", { name: /Release held funds/ });
    check((await releaseChoice.count()) > 0, "restricted client: the form offers lifting with release of held funds");
    if (await releaseChoice.count()) await releaseChoice.check();
    await drawer.getByRole("button", { name: "Clear as false positive" }).click();
    const confirm = o1.getByRole("dialog", { name: "Clear as false positive?" });
    await confirm.waitFor({ timeout: 5000 }).catch(() => undefined);
    await shot(o1, "officer1-confirm-fp");
    await confirm.getByRole("button", { name: "Clear alert" }).click();
    await o1.getByText(/False positive proposed on alert|cleared as a false positive/).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    const fp = lastResponse((e) => e.label === "officer1" && e.path.endsWith("/resolver") && e.reqBody?.accion === "FALSO_POSITIVO");
    state.fp = fp;
    check(fp?.status === 201 && fp?.resBody?.solicitud?.estado === "PENDIENTE", `FALSO_POSITIVO answered ${fp?.status}, request ${fp?.resBody?.solicitud?.folio} ${fp?.resBody?.solicitud?.estado ?? JSON.stringify(fp?.resBody)}`);
    const shownFp = await o1.getByText(/False positive proposed on alert/).count();
    check(shownFp > 0, "the case file confirms the false-positive proposal and the pending request");
    await shot(o1, "officer1-after-fp");

    // Other open high-risk alerts of the client block the lift: propose them too.
    const others = (await apiCall("GET", `/api/v1/aml/alertas?cliente_id=${clientId}`, { token: officer1Token })).body?.alertas ?? [];
    const blocking = others.filter((a) => a.id !== critical.id && ["ALTO", "CRITICO"].includes(a.nivel_riesgo) && !a.resolucion_propuesta);
    state.blocking = blocking.map((a) => `#${a.folio} ${a.regla.codigo} ${a.nivel_riesgo}`);
    for (const a of blocking) {
      await o1.goto(`${BASE}/admin/aml?alerta=${a.id}`);
      const dr = o1.getByRole("dialog");
      await dr.getByRole("button", { name: "Take for review" }).click();
      await dr.getByText("is assigned to you").waitFor({ timeout: 10_000 }).catch(() => undefined);
      await dr.getByRole("radio", { name: /Clear as false positive/ }).check();
      await dr.getByLabel("Dictamen").fill("Mismo origen documentado que la alerta principal: venta de inmueble con escritura pública.");
      await dr.getByRole("button", { name: "Clear as false positive" }).click();
      await o1.getByRole("dialog", { name: "Clear as false positive?" }).getByRole("button", { name: "Clear alert" }).click();
      await o1.getByText(/False positive proposed on alert|cleared as a false positive/).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
      const r = lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/alertas/${a.id}/resolver` && e.reqBody?.accion === "FALSO_POSITIVO");
      check(r?.status === 201, `second high alert #${a.folio} (${a.regla.codigo}) proposed as false positive: ${r?.status} ${r?.resBody?.alerta?.resolucion_propuesta ?? JSON.stringify(r?.resBody)}`);
    }
    await o1.keyboard.press("Escape");

    // Officer 1 must not be able to approve their own request.
    await o1.goto(`${BASE}/admin/aml?tab=aprobaciones`);
    await o1.getByTestId("aml-request").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
    const reqRow = o1.getByTestId("aml-request").filter({ hasText: new RegExp(`#${state.fp?.resBody?.solicitud?.folio}(?!\\d)`) }).first();
    const approveDisabled = await reqRow.getByRole("button", { name: "Approve" }).isDisabled().catch(() => null);
    check(approveDisabled === true, `officer 1 sees the request with Approve disabled (${approveDisabled})`);
    await shot(o1, "officer1-approvals");
    // Let a poll cycle run with the console open.
    await o1.goto(`${BASE}/admin/aml`);
    await o1.waitForTimeout(23_000);
    const polls = traffic.filter((e) => e.label === "officer1" && e.path === "/api/v1/aml/alertas" && e.query.actualizadas_desde);
    check(polls.length >= 1 && polls.every((e) => e.status === 200), `poll requests: ${polls.length}, statuses ${[...new Set(polls.map((e) => e.status))].join(",")}`, polls.filter((e) => e.status !== 200).map((e) => e.resBody));
  }

  // =========================================================================
  phase("6-auditor-read-only");
  // =========================================================================
  const auCtx = await newContext("auditor");
  const au = await auCtx.newPage();
  await uiLogin(au, AUDITOR);
  await au.waitForURL("**/admin/aml", { timeout: 15_000 }).catch(() => undefined);
  check(new URL(au.url()).pathname === "/admin/aml", `auditor lands on ${new URL(au.url()).pathname}`);
  await au.getByText("Auditor · read-only").waitFor({ timeout: 10_000 }).catch(() => undefined);
  check((await au.getByText("Auditor · read-only").count()) > 0, "header badge says Auditor · read-only");
  await au.getByTestId("aml-alert-row").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  await shot(au, "auditor-feed");
  if (state.criticalAlert) {
    await au.goto(`${BASE}/admin/aml?alerta=${state.criticalAlert.id}`);
    const dr = au.getByRole("dialog");
    await dr.getByText("Score breakdown").waitFor({ timeout: 10_000 }).catch(() => undefined);
    const t = await dr.innerText();
    check(!/Take for review|Clear as false positive|Freeze client|Request lift|Release held/i.test(t), "auditor case file has no action controls");
    check((await dr.getByRole("button", { name: /Take|Clear|Confirm|Escalate|Freeze|Approve|Reject|Request/ }).count()) === 0, "auditor case file has no action buttons");
    await shot(au, "auditor-casefile");
    await au.keyboard.press("Escape");
  }
  await au.goto(`${BASE}/admin/aml?tab=aprobaciones`);
  await au.getByTestId("aml-request").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  check((await au.getByTestId("aml-request").count()) > 0, "auditor sees the pending four-eyes request");
  // e2e#4: bootstrapped officers have distinct names, so an auditor can tell the requester apart.
  const auReqText = (await au.getByTestId("aml-request").first().innerText().catch(() => "")).replace(/\s+/g, " ");
  check(/Cumplimiento oficial1/.test(auReqText), `auditor sees who requested it by a distinct name ("${(auReqText.match(/Requested by [^·]+/) ?? [auReqText.slice(0, 80)])[0]}")`);
  check((await au.getByRole("button", { name: /^(Approve|Reject)$/ }).count()) === 0, "auditor has no Approve / Reject buttons");
  await shot(au, "auditor-approvals");
  await au.goto(`${BASE}/admin/aml?tab=congelamientos`);
  await au.getByTestId("aml-freeze-row").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  if (await au.getByTestId("aml-freeze-row").count()) {
    await au.getByTestId("aml-freeze-row").first().click();
    const dr = au.getByRole("dialog");
    await dr.waitFor();
    check((await dr.getByRole("button", { name: /Request|Lift|Release|Approve|Reject/ }).count()) === 0, "auditor freeze drawer has no request controls");
    await shot(au, "auditor-freeze");
    await au.keyboard.press("Escape");
  }
  const auPost = await pageFetch(au, "POST", `/api/v1/aml/alertas/${state.criticalAlert?.id}/resolver`, { accion: "LIBERAR", clave_idempotencia: crypto.randomUUID() });
  check(auPost.status === 403, `auditor POST /resolver answered ${auPost.status} ${auPost.body?.error?.codigo}`);

  // =========================================================================
  phase("7-cliente-and-operador-locked-out");
  // =========================================================================
  const before = traffic.length;
  await cp.goto(`${BASE}/admin/aml`);
  await cp.getByText("This console is for compliance officers and auditors.").waitFor({ timeout: 10_000 }).catch(() => undefined);
  check((await cp.getByText("This console is for compliance officers and auditors.").count()) > 0, "CLIENTE opening /admin/aml gets the staff-only notice");
  check(!traffic.slice(before).some((e) => e.label === "client" && e.path.startsWith("/api/v1/aml")), "CLIENTE page makes no /aml request");
  await shot(cp, "cliente-admin-blocked");
  const cliAml = await pageFetch(cp, "GET", "/api/v1/aml/alertas");
  check(cliAml.status === 403, `CLIENTE GET /aml/alertas answered ${cliAml.status}`);
  const beforeOpsClient = traffic.length;
  await cp.goto(`${BASE}/admin/operaciones`);
  await cp.waitForURL("**/dashboard", { timeout: 15_000 }).catch(() => undefined);
  check(
    new URL(cp.url()).pathname === "/dashboard",
    `CLIENTE opening /admin/operaciones is sent to their dashboard (at ${new URL(cp.url()).pathname})`,
  );
  check(
    !traffic.slice(beforeOpsClient).some((e) => e.label === "client" && e.path.startsWith("/api/v1/operaciones")),
    "CLIENTE page makes no /operaciones request",
  );
  const cliOps = await pageFetch(cp, "GET", "/api/v1/operaciones/kyc/pendientes");
  check(cliOps.status === 403, `CLIENTE GET /operaciones/kyc/pendientes answered ${cliOps.status}`);
  // A compliance officer opening it is sent to the compliance console.
  const beforeOpsOfficer = traffic.length;
  await o1.goto(`${BASE}/admin/operaciones`);
  await o1.waitForURL("**/admin/aml", { timeout: 15_000 }).catch(() => undefined);
  check(
    new URL(o1.url()).pathname === "/admin/aml",
    `officer 1 opening /admin/operaciones is sent to the compliance console (at ${new URL(o1.url()).pathname})`,
  );
  check(
    !traffic.slice(beforeOpsOfficer).some((e) => e.label === "officer1" && e.path.startsWith("/api/v1/operaciones")),
    "officer 1's page makes no /operaciones request",
  );
  const offOps = await pageFetch(o1, "GET", "/api/v1/operaciones/spei/aclaraciones");
  check(offOps.status === 403, `CUMPLIMIENTO GET /operaciones/spei/aclaraciones answered ${offOps.status}`);
  await cp.goto(`${BASE}/dashboard/account`);
  await cp.getByTestId("vault-available").waitFor();

  const opCtx = await newContext("operator");
  const op = await opCtx.newPage();
  await uiLogin(op, OPERATOR);
  // Risk 15: the bootstrap operator still has the password someone else chose.
  await op.waitForURL("**/auth/change-password", { timeout: 15_000 }).catch(() => undefined);
  check(
    new URL(op.url()).pathname === "/auth/change-password",
    `the bootstrap operator is sent to change their password first (at ${new URL(op.url()).pathname})`,
  );
  await op.getByTestId("initial-password").waitFor({ timeout: 15_000 });
  await shot(op, "operator-initial-password");
  const unchanged = await apiLogin(OPERATOR);
  const writeBefore = await apiCall("POST", "/api/v1/operaciones/depositos", { token: unchanged.token, body: {} });
  check(
    writeBefore.status === 403 && writeBefore.body?.error?.codigo === "CAMBIO_CONTRASENA_REQUERIDO",
    `before the change the API refuses their writes (${writeBefore.status} ${writeBefore.body?.error?.codigo})`,
  );
  const ownPassword = "operador-propia-e2e-2026";
  await op.fill("#current-password", OPERATOR.password);
  await op.fill("#new-password", ownPassword);
  await op.fill("#confirm-password", ownPassword);
  await op.fill("#password-code", await nextCode(OPERATOR.email));
  await op.getByTestId("password-submit").click();
  await op.waitForURL("**/admin/operaciones", { timeout: 15_000 }).catch(() => undefined);
  OPERATOR.password = ownPassword;
  const changed = await apiLogin(OPERATOR);
  const writeAfter = await apiCall("POST", "/api/v1/operaciones/depositos", { token: changed.token, body: {} });
  check(
    writeAfter.body?.error?.codigo !== "CAMBIO_CONTRASENA_REQUERIDO" && writeAfter.status !== 403,
    `after the change the same write reaches the console's own checks (${writeAfter.status})`,
  );
  check(
    new URL(op.url()).pathname === "/admin/operaciones",
    `OPERADOR sign-in lands on the operations console (at ${new URL(op.url()).pathname})`,
  );
  await apiQuiet(op, "operator");
  const opSession = await apiLogin(OPERATOR);
  const opCookie = `sc_sesion_${opSession.sesion_id.replaceAll("-", "")}`;
  await opCtx.addCookies([{ name: opCookie, value: opSession.token, url: API, httpOnly: true, sameSite: "Strict" }]);
  await op.evaluate((s) => {
    sessionStorage.setItem(
      "synthetic-capital-session",
      JSON.stringify({ state: { token: s.sesion_id, expiresAt: s.expira_en, clientId: s.cliente_id, role: s.rol, email: "operador@synthetic.mx" }, version: 1 }),
    );
  }, opSession);
  const beforeOp = traffic.length;
  await op.goto(`${BASE}/admin/aml`);
  await op.getByText("This console is for compliance officers and auditors.").waitFor({ timeout: 10_000 }).catch(() => undefined);
  check((await op.getByText("This console is for compliance officers and auditors.").count()) > 0, "OPERADOR session opening /admin/aml gets the staff-only notice");
  check((await op.getByRole("link", { name: "Open the operations console" }).count()) === 1, "the notice points the operator to their own console");
  check(!traffic.slice(beforeOp).some((e) => e.label === "operator" && e.path.startsWith("/api/v1/aml")), "OPERADOR page makes no /aml request");
  await shot(op, "operador-admin-blocked");

  const promotedCtx = await newContext("operator-promoted");
  const promoted = await promotedCtx.newPage();
  await uiLogin(promoted, PROMOTED_OPERATOR);
  await promoted.waitForURL("**/admin/operaciones", { timeout: 15_000 }).catch(() => undefined);
  await promoted.getByTestId("ops-refresh").waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    new URL(promoted.url()).pathname === "/admin/operaciones" && (await promoted.getByTestId("ops-refresh").count()) === 1,
    "an operator who chose their own password goes straight to the console",
  );
  await promotedCtx.close();
  const opAml = await pageFetch(op, "GET", "/api/v1/aml/resumen");
  check(opAml.status === 403, `OPERADOR GET /aml/resumen answered ${opAml.status}`);

  // =========================================================================
  phase("7b-operations-console");
  // =========================================================================
  // Two clients declare being politically exposed: the database sends both files to an operator.
  state.pepA = await apiOnboard(op, runId + 2, `e2e-pep-a-${runId}@example.mx`, { pep: true });
  state.pepB = await apiOnboard(op, runId + 3, `e2e-pep-b-${runId}@example.mx`, { pep: true });
  const opToken = opSession.token;
  const beforeOps = traffic.length;
  await op.goto(`${BASE}/admin/operaciones`);
  const kycRow = (id) => op.getByTestId("ops-kyc-row").and(op.locator(`[data-cliente-id="${id}"]`));
  await kycRow(state.pepA.id)
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  check(
    (await kycRow(state.pepA.id).count()) === 1 && (await kycRow(state.pepB.id).count()) === 1,
    "both declared-PEP files are in the operator's KYC queue",
  );
  const pepTile = Number(await op.getByTestId("ops-stat-pep").textContent());
  check(pepTile >= 2, `the summary counts the declared-PEP files (${pepTile})`);
  await shot(op, "ops-kyc-queue");

  // A: the case file shows the declaration first; for a declared PEP the tier is High and cannot be lowered.
  await kycRow(state.pepA.id).getByTestId("ops-kyc-open").click();
  const caseA = op
    .getByTestId("ops-kyc-case")
    .and(op.locator(`[data-cliente-id="${state.pepA.id}"][data-estado=EN_REVISION]`));
  await caseA
    .getByTestId("ops-kyc-provider")
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  check(
    (await caseA.getByTestId("ops-kyc-pep-banner").count()) === 1,
    "the case file opens with the client's PEP declaration on top",
  );
  check(
    new URL(op.url()).searchParams.get("expediente") === state.pepA.id,
    `the open file is in the URL (${op.url()})`,
  );
  await apiQuiet(op, "operator");
  const caseRead = lastResponse(
    (e) => e.label === "operator" && e.method === "GET" && e.path === `/api/v1/operaciones/kyc/${state.pepA.id}`,
  );
  check(
    caseRead?.status === 200 &&
      !/nivel_riesgo|es_pep|alerta|congel|cumplimiento|uif|sospech|preventiv/i.test(JSON.stringify(caseRead?.resBody)),
    `the operator's case file carries no compliance determination (${caseRead?.status})`,
    caseRead?.resBody,
  );
  await shot(op, "ops-kyc-case-pep");
  await op.getByTestId("ops-kyc-mode-approve").click();
  const highTier = op.getByRole("radio", { name: /^High/ });
  const lowTier = op.getByRole("radio", { name: /^Low/ });
  check(
    (await highTier.isChecked()) && (await lowTier.isDisabled()),
    "a declared PEP gets the High tier, which cannot be lowered",
  );
  await op.getByTestId("ops-kyc-approve").click();
  await op.getByTestId("ops-kyc-confirm").waitFor({ timeout: 5_000 });
  await shot(op, "ops-kyc-approve-confirm");
  const approved = await withResponse(
    op,
    (x) => x.url().endsWith(`/api/v1/operaciones/kyc/${state.pepA.id}`) && x.request().method() === "POST",
    () => op.getByTestId("ops-kyc-confirm-button").click(),
  );
  const approvedBody = approved.request().postDataJSON();
  check(
    approved.status() === 200 &&
      approvedBody?.estatus_kyc === "VERIFICADO" &&
      approvedBody?.nivel_riesgo_pld === "ALTO" &&
      typeof approvedBody?.verificacion_id === "string",
    `the operator approves A with the High tier (${approved.status()} ${JSON.stringify(approvedBody)})`,
  );
  await op
    .getByTestId("ops-notice")
    .waitFor({ timeout: 10_000 })
    .catch(() => undefined);
  await kycRow(state.pepA.id)
    .waitFor({ state: "detached", timeout: 15_000 })
    .catch(() => undefined);
  check((await kycRow(state.pepA.id).count()) === 0, "a decided file leaves the queue");
  const meA = await apiCall("GET", "/api/v1/yo", { token: state.pepA.token });
  check(meA.body?.estatus_kyc === "VERIFICADO", `client A is verified (${meA.body?.estatus_kyc})`);

  // B: a reason that would tip the client off is refused by the database, and by the console as it is typed.
  const reasonProbe = await apiCall("POST", `/api/v1/operaciones/kyc/${state.pepB.id}`, {
    token: opToken,
    body: { estatus_kyc: "RECHAZADO", motivo: "Rechazado por revisión de cumplimiento PLD." },
  });
  check(
    reasonProbe.status === 422 && reasonProbe.body?.error?.codigo === "KYC_MOTIVO",
    `the database refuses a rejection reason that names compliance (${reasonProbe.status} ${reasonProbe.body?.error?.codigo})`,
  );
  // Risk 56 (migration 0033): the database's rule is now the console's whole list.
  const widerReasons = [];
  for (const motivo of [
    "Rechazado por sospecha de lavado de dinero.",
    "Rechazado por monitoreo transaccional.",
    "Rechazado por coincidencia en la lista OFAC.",
  ]) {
    const r = await apiCall("POST", `/api/v1/operaciones/kyc/${state.pepB.id}`, {
      token: opToken,
      body: { estatus_kyc: "RECHAZADO", motivo },
    });
    widerReasons.push(`${r.status} ${r.body?.error?.codigo}`);
  }
  check(
    widerReasons.every((r) => r === "422 KYC_MOTIVO"),
    `since 0033 the database refuses a reason naming laundering, monitoring or OFAC too (${[...new Set(widerReasons)].join(", ")})`,
    widerReasons,
  );
  await kycRow(state.pepB.id).getByTestId("ops-kyc-open").click();
  await op
    .getByTestId("ops-kyc-case")
    .and(op.locator(`[data-cliente-id="${state.pepB.id}"][data-estado=EN_REVISION]`))
    .getByTestId("ops-kyc-provider")
    .waitFor({ timeout: 15_000 });
  await op.getByTestId("ops-kyc-mode-reject").click();
  const opPosts = () => traffic.filter((e) => e.label === "operator" && e.method === "POST").length;
  const postsBeforeReject = opPosts();
  await op.getByTestId("ops-kyc-reason").fill("Your file is under compliance review for AML reasons.");
  const reasonError =
    (await op
      .getByTestId("ops-kyc-reason-error")
      .textContent()
      .catch(() => null)) ?? "";
  check(
    /Remove/.test(reasonError) && /AML/.test(reasonError) && (await op.getByTestId("ops-kyc-reject").isDisabled()),
    `a tipping-off reason is flagged as it is typed and cannot be sent (${reasonError})`,
  );
  await shot(op, "ops-kyc-reject-tipoff");
  await op.getByRole("button", { name: "Unreadable INE" }).click();
  const reasonText = await op.getByTestId("ops-kyc-reason").inputValue();
  await op.getByTestId("ops-kyc-reject").click();
  await op.getByTestId("ops-kyc-confirm").waitFor({ timeout: 5_000 });
  const rejected = await withResponse(
    op,
    (x) => x.url().endsWith(`/api/v1/operaciones/kyc/${state.pepB.id}`) && x.request().method() === "POST",
    () => op.getByTestId("ops-kyc-confirm-button").click(),
  );
  check(
    rejected.status() === 200 &&
      rejected.request().postDataJSON()?.motivo === reasonText &&
      opPosts() === postsBeforeReject + 1,
    `B is rejected with the neutral reason, the only POST sent (${rejected.status()})`,
  );
  const fileB = await apiCall("GET", "/api/v1/kyc/expediente", { token: state.pepB.token });
  check(
    fileB.body?.estado_kyc === "RECHAZADO" &&
      fileB.body?.motivo_rechazo === reasonText &&
      [...reasonText.matchAll(TIP_OFF)].length === 0,
    `client B reads the neutral reason (${fileB.body?.estado_kyc}: ${fileB.body?.motivo_rechazo})`,
  );

  // The corporate KYC queue (personas morales, migrations 0036 and 0037). A company files its record through the
  // API, its legal representative (a verified client) accepts, and it declares one beneficial owner behind the
  // check; the desk then verifies it from the console's own tab.
  const representative = await apiOnboard(op, runId + 6, `e2e-rep-${runId}@example.mx`);
  const companyName = "Comercializadora Áurea Boreal, S.A. de C.V.";
  const companyRfcBase = `CAB150302${(runId % 1296).toString(36).toUpperCase().padStart(2, "0")}`;
  const companyRfc = `${companyRfcBase}${rfcCheckDigit(companyRfcBase)}`;
  const companyReg = await apiCall("POST", "/api/v1/auth/registro", {
    body: { tipo_persona: "MORAL", nombre: companyName, rfc: companyRfc, email: `e2e-company-${runId}@example.mx`, password: client.password },
  });
  if (companyReg.status !== 201) throw new Error(`company registro: ${companyReg.status} ${JSON.stringify(companyReg.body)}`);
  const companyToken = companyReg.body.sesion.token;
  const companyId = companyReg.body.sesion.cliente_id;
  const filed = await apiCall("POST", "/api/v1/kyc/empresa", {
    token: companyToken,
    body: {
      rfc: companyRfc,
      razon_social: companyName,
      fecha_constitucion: "2015-03-02",
      acta: { numero_escritura: "45678", fedatario_nombre: "Lic. Ana Notaria Pública", fedatario_numero: "151", entidad: "Ciudad de México" },
      folio_mercantil: "N-2015045678",
      representante: { email: representative.email, poder_numero_escritura: "45678/2", poder_fecha: "2016-01-10" },
    },
  });
  if (filed.status >= 300) throw new Error(`company record: ${filed.status} ${JSON.stringify(filed.body)}`);
  const invitation = (await apiCall("GET", "/api/v1/empresa/usuarios", { token: representative.token })).body?.papeles?.find(
    (p) => p.empresa.cliente_id === companyId && p.estado === "PENDIENTE",
  );
  const accepted = await apiCall("POST", `/api/v1/empresa/usuarios/${invitation?.id}/aceptar`, { token: representative.token });
  const ownerCurpBase = "BORS850101MDFRCC0";
  const ownerBody = {
    nombre_completo: "Socia Mayoritaria Boreal",
    curp: `${ownerCurpBase}${curpCheckDigit(ownerCurpBase)}`,
    rfc: null,
    nacionalidad: "MX",
    tipo_participacion: "DIRECTA",
    porcentaje_participacion: "100.00",
    mecanismo_control: "PROPIEDAD",
    descripcion_control: null,
    documento_tipo: "INE",
    documento_numero: "IDMEX-E2E-2",
  };
  const ownerUnconfirmed = await apiCall("POST", "/api/v1/kyc/empresa/beneficiarios-controladores", { token: companyToken, body: ownerBody });
  await apiCall("POST", "/api/v1/auth/step-up", { token: companyToken, body: { password: client.password } });
  const owner = await apiCall("POST", "/api/v1/kyc/empresa/beneficiarios-controladores", { token: companyToken, body: ownerBody });
  check(
    accepted.status === 200 &&
      ownerUnconfirmed.status === 403 &&
      ownerUnconfirmed.body?.error?.codigo === "STEP_UP_REQUERIDO" &&
      owner.status === 201,
    `a company in review: the representative accepted, and its beneficial owner registered only after the check (${ownerUnconfirmed.status}, then ${owner.status})`,
  );

  await op.getByTestId("ops-tab-empresas").click();
  await op.waitForURL(/tab=empresas/, { timeout: 10_000 }).catch(() => undefined);
  const companyQueue = op.getByTestId("ops-company-queue");
  await companyQueue.waitFor({ timeout: 15_000 });
  // The queues loaded with the page, before the company filed: the operator refreshes them.
  await withResponse(
    op,
    (r) => r.request().method() === "GET" && r.url().includes("/api/v1/operaciones/kyc/empresas/pendientes"),
    () => op.getByTestId("ops-refresh").click(),
  );
  const companyRow = companyQueue.getByTestId("ops-company-row").and(op.locator(`[data-id="${companyId}"]`));
  await companyRow.waitFor({ timeout: 15_000 });
  const companyRowText = await companyRow.innerText();
  check(
    companyRowText.includes(companyName) &&
      companyRowText.includes(companyRfc) &&
      companyRowText.includes("Beneficial owners: 1") &&
      [...(await companyQueue.innerText()).matchAll(TIP_OFF)].length === 0,
    "the console's Corporate KYC tab lists the company in review: its razón social, its RFC and its beneficial owners",
  );
  await shot(op, "ops-company-queue");
  await companyRow.click();
  const companyCase = op.getByTestId("ops-company-case");
  await companyCase.getByTestId("ops-company-owner").first().waitFor({ timeout: 15_000 });
  const companyCaseText = await companyCase.innerText();
  check(
    companyCaseText.includes(companyRfc) &&
      companyCaseText.includes("45678") &&
      companyCaseText.includes("N-2015045678") &&
      (await companyCase.getByTestId("ops-company-owner").innerText()).includes("Socia Mayoritaria Boreal") &&
      [...companyCaseText.matchAll(TIP_OFF)].length === 0,
    "the company's case shows its RFC, its deed, its folio mercantil and its beneficial owner, with no AML wording",
  );
  await shot(op, "ops-company-case");
  await op.getByTestId("ops-company-verify").click();
  await withResponse(
    op,
    (r) => r.request().method() === "POST" && r.url().endsWith(`/api/v1/operaciones/kyc/empresas/${companyId}`),
    () => op.getByTestId("ops-company-verify-confirm-button").click(),
  );
  await companyCase.waitFor({ state: "detached", timeout: 15_000 });
  const verifiedCompany = await apiCall("GET", "/api/v1/kyc/empresa", { token: companyToken });
  check(
    verifiedCompany.body?.expediente?.estado === "VERIFICADA" && verifiedCompany.body?.estatus_cuenta === "VERIFICADO",
    "verified from the console: the company's record and account are verified",
  );

  // The SPEI desk: the clarification the frozen client opened in phase 3 reads as anyone's.
  const frozenKey = state.frozenClarification?.tracking_key;
  await op.getByTestId("ops-tab-aclaraciones").click();
  await op.waitForURL(/tab=aclaraciones/, { timeout: 10_000 }).catch(() => undefined);
  const deskRow = op.getByTestId("ops-clarification-row").and(op.locator(`[data-clave="${frozenKey}"]`));
  await deskRow.waitFor({ timeout: 15_000 }).catch(() => undefined);
  check((await deskRow.count()) === 1, `the frozen client's clarification is on the desk (${frozenKey})`);
  await shot(op, "ops-clarifications-desk");
  await deskRow.getByTestId("ops-clarification-open").click();
  const opsCase = op.getByTestId("ops-clarification-case");
  await opsCase.and(op.locator("[data-estado=ABIERTA]")).waitFor({ timeout: 15_000 });
  const caseId = await opsCase.getAttribute("data-id");
  const OPS_LEAK =
    /\b(frozen|freez\w*|congel\w*|alerts?|alerta\w*|suspicious|sospech\w*|UIF|PLD|AML|restrict\w*|preventiv\w*|retenid\w*|compliance)\b/gi;
  await apiQuiet(op, "operator");
  const caseLeaks = [...(await opsCase.innerText()).matchAll(OPS_LEAK)].map((m) => m[0]);
  const clarificationRead = lastResponse(
    (e) => e.label === "operator" && e.method === "GET" && e.path === `/api/v1/operaciones/spei/aclaraciones/${caseId}`,
  );
  check(
    caseLeaks.length === 0 &&
      !/aml|pld|alerta|cumplimiento|uif|sospech|congel|preventiv|riesgo|retenid/i.test(
        JSON.stringify(clarificationRead?.resBody),
      ),
    `the operator's view of the frozen client's clarification says nothing of the freeze (${caseLeaks.join(", ") || "none"})`,
    caseLeaks,
  );
  await shot(op, "ops-clarification-case");
  const started = await withResponse(
    op,
    (x) => x.url().endsWith(`/api/v1/operaciones/spei/aclaraciones/${caseId}`) && x.request().method() === "POST",
    () => op.getByTestId("ops-clarification-start").click(),
  );
  await opsCase
    .and(op.locator("[data-estado=EN_REVISION]"))
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  const trailText =
    (await op
      .getByTestId("ops-clarification-trail")
      .innerText()
      .catch(() => "")) ?? "";
  check(
    started.status() === 200 && /operador@synthetic\.mx/.test(trailText),
    `the review starts with the operator's email on the staff trail (${started.status()})`,
  );
  await op.getByRole("radio", { name: /^Resolved/ }).check();
  await op.getByTestId("ops-clarification-note").fill("Your transfer was frozen during a compliance review.");
  const noteError =
    (await op
      .getByTestId("ops-clarification-note-error")
      .textContent()
      .catch(() => null)) ?? "";
  check(
    /Remove/.test(noteError) &&
      /frozen/.test(noteError) &&
      (await op.getByTestId("ops-clarification-close").isDisabled()),
    `a tipping-off note is flagged as it is typed and cannot be sent (${noteError})`,
  );
  await shot(op, "ops-clarification-note-tipoff");
  const noteProbe = await apiCall("POST", `/api/v1/operaciones/spei/aclaraciones/${caseId}`, {
    token: opToken,
    body: { estado: "RESUELTA", nota: "Se retuvo por una alerta de cumplimiento." },
  });
  check(
    noteProbe.status === 422 && noteProbe.body?.error?.codigo === "ACLARACION_NOTA",
    `the database refuses a note that names compliance (${noteProbe.status} ${noteProbe.body?.error?.codigo})`,
  );
  // Risk 56 (migration 0033): until then only the console refused these; now the database does, each one.
  const widerNotes = [];
  for (const nota of [
    "Revisamos un posible lavado de dinero.",
    "Recursos de procedencia ilícita descartados.",
    "Descartamos financiamiento al terrorismo.",
    "Revisada contra las listas de sanciones.",
    "Validada contra la lista OFAC.",
    "Validada contra la LPB del banco.",
    "Detectada por el monitoreo transaccional.",
    "La cuenta tiene restricciones vigentes.",
  ]) {
    const r = await apiCall("POST", `/api/v1/operaciones/spei/aclaraciones/${caseId}`, {
      token: opToken,
      body: { estado: "RESUELTA", nota },
    });
    widerNotes.push(`${r.status} ${r.body?.error?.codigo}`);
  }
  check(
    widerNotes.every((r) => r === "422 ACLARACION_NOTA"),
    `since 0033 (risk 56) the database refuses each of the console's other terms in a note: lavado, ilícito, terrorismo, sanciones, OFAC, LPB, monitoreo, restricciones (${[...new Set(widerNotes)].join(", ")})`,
    widerNotes,
  );
  const neutralNote =
    "We confirmed the details of this deposit with the sending bank; they match the transfer's CEP receipt.";
  await op.getByTestId("ops-clarification-note").fill(neutralNote);
  check(await op.getByTestId("ops-clarification-close").isEnabled(), "a neutral note can be sent");
  await op.getByTestId("ops-clarification-close").click();
  await op.getByTestId("ops-clarification-confirm").waitFor({ timeout: 5_000 });
  const closedCase = await withResponse(
    op,
    (x) => x.url().endsWith(`/api/v1/operaciones/spei/aclaraciones/${caseId}`) && x.request().method() === "POST",
    () => op.getByTestId("ops-clarification-confirm-button").click(),
  );
  // Risk 44 (migration 0040): free text waits for another operator; until then nothing changes for the client.
  const draft = (await closedCase.json())?.nota_por_aprobar;
  const readCase = async () => {
    const list = await pageFetch(cp, "GET", "/api/v1/wealth/spei/disputes");
    return (list.body?.clarifications ?? []).find((c) => c.clarification_id === caseId);
  };
  const waiting = await readCase();
  const ownNote = op.locator(`[data-testid=ops-note][data-id="${draft?.id}"]`);
  await ownNote.waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    closedCase.status() === 202 &&
      waiting?.status === "in_review" &&
      waiting?.resolution_note === null &&
      (await ownNote.count()) === 1 &&
      (await ownNote.getByTestId("ops-note-approve").count()) === 0,
    `the note waits for another operator, whoever wrote it cannot approve it, and the client sees nothing (${closedCase.status()})`,
    waiting,
  );
  await shot(op, "ops-note-waiting");
  const selfNote = await apiCall("POST", `/api/v1/operaciones/notas/${draft?.id}/aprobar`, {
    token: opToken,
    body: { huella: draft?.huella },
  });
  check(selfNote.status === 403, `the server refuses their approval too (${selfNote.status})`);
  const op2Ctx = await newContext("operator2");
  const op2 = await op2Ctx.newPage();
  await uiLogin(op2, OPERATOR2);
  await op2.waitForURL("**/admin/operaciones", { timeout: 15_000 }).catch(() => undefined);
  /** Clicks what needs a fresh check, answers it with the authenticator, and returns the final answer. */
  const stepUpThen = async (page, email, path, click) => {
    const done = page.waitForResponse((x) => x.url().endsWith(path) && x.status() !== 403, { timeout: 90_000 });
    await click();
    const code = page.getByTestId("step-up-code");
    await Promise.race([code.waitFor({ timeout: 15_000 }), done]).catch(() => undefined);
    if (await code.isVisible()) {
      await code.fill(await nextCode(email));
      // A complete code may submit by itself.
      await page.getByTestId("step-up-submit").click({ timeout: 2_000 }).catch(() => undefined);
    }
    return done;
  };
  await op2.goto(`${BASE}/admin/operaciones?tab=aclaraciones`);
  const theirNote = op2.locator(`[data-testid=ops-note][data-id="${draft?.id}"]`);
  await theirNote.getByTestId("ops-note-approve").click();
  await shot(op2, "ops-note-approve");
  const noteApproved = await withResponse(
    op2,
    (x) => x.url().endsWith(`/api/v1/operaciones/notas/${draft?.id}/aprobar`),
    () => op2.getByTestId("ops-note-decision-button").click(),
  );
  check(noteApproved.status() === 204, `a second operator approves it, word for word (${noteApproved.status()})`);
  const resolved = await readCase();
  check(
    resolved?.status === "resolved" && resolved?.resolution_note === neutralNote,
    `the client reads the clarification resolved with the operator's note (${resolved?.status})`,
    resolved,
  );
  // A closed clarification opens from its link, read-only.
  await op.goto(`${BASE}/admin/operaciones?tab=aclaraciones&aclaracion=${caseId}`);
  await op
    .getByTestId("ops-clarification-closed")
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  check(
    (
      (await op
        .getByTestId("ops-clarification-closed")
        .textContent()
        .catch(() => null)) ?? ""
    ).includes(neutralNote) && (await op.getByTestId("ops-clarification-start").count()) === 0,
    "a closed clarification opens from its link, read-only, with the note",
  );
  await shot(op, "ops-clarification-closed");
  check(
    !traffic.slice(beforeOps).some((e) => e.label === "operator" && e.path.startsWith("/api/v1/aml")),
    "the operations console makes no /aml request",
  );
  await op.keyboard.press("Escape");

  // Gold custody: the demo trust is marked as such, its hash is recomputed in
  // the browser, and a checked change ends in a statement, never in a write.
  await op.goto(`${BASE}/admin/operaciones?tab=oro`);
  await op
    .locator("[data-testid=ops-gold-hash-check][data-ok]")
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  const goldBars = op.locator("[data-testid=ops-gold-bar][data-estado=EN_CUSTODIA]");
  const barsBefore = await goldBars.count();
  check(barsBefore === 5, `the gold tab lists the demo trust's bars in custody (${barsBefore})`);
  const kinds = await op.getByTestId("ops-gold-trust-kind").allTextContents();
  check(kinds.length === 1 && kinds[0].startsWith("Demo"), `the demo trust is never shown as live (${kinds.join(", ")})`);
  check(
    (await op.getByTestId("ops-gold-hash-check").getAttribute("data-ok").catch(() => null)) === "true",
    "the browser recomputes the trust's SC-POR-v1:lingotes hash and it matches",
  );
  check(
    /40 basis points a year from 2026-01-01 \(in force\)/.test((await op.getByTestId("ops-gold-fees").textContent()) ?? ""),
    "the custody fee is shown, read-only",
  );
  await shot(op, "ops-gold-custody");
  const checkAnswer = (what) =>
    op.waitForResponse((x) => x.request().method() === "POST" && x.url().endsWith(`/${what}/revision`), { timeout: 15_000 });
  await op.getByTestId("ops-gold-check-batch").click();
  const goldDialog = op.getByRole("dialog");
  const batch = async (serial) => {
    await goldDialog.getByLabel("Bars, one per line").fill(`${serial}; Refinadora de demostración; 999.9; 1000.125; Vault 1`);
    await goldDialog.getByLabel("Number of bars").fill("1");
    await goldDialog.getByLabel("Total fine weight (mg)").fill("1000.125");
    const answered = checkAnswer("lingotes");
    await op.getByTestId("ops-gold-submit").click();
    return (await answered).status();
  };
  const duplicate = await batch("DEMO-KB-0001");
  await op.getByTestId("ops-gold-error").waitFor({ timeout: 5_000 }).catch(() => undefined);
  const duplicateText = (await op.getByTestId("ops-gold-error").textContent().catch(() => null)) ?? "";
  check(duplicate === 409 && duplicateText.includes("DEMO-KB-0001"), `a registered serial is refused by name (${duplicate})`, duplicateText);
  const valid = await batch(`DEMO-${runId}`);
  await op.getByTestId("ops-gold-review").waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(
    valid === 200 &&
      (await op.getByTestId("ops-gold-statement").count()) === 0 &&
      (await op.getByTestId("ops-gold-request-submit").isDisabled()),
    `a valid batch passes; requesting it waits for the confirmation (${valid})`,
  );
  await goldDialog.getByLabel(/I compared every serial number/).check();
  const statement = (await op.getByTestId("ops-gold-statement").textContent().catch(() => null)) ?? "";
  check(
    statement.includes(`DEMO-${runId}`) && statement.includes("hash_inventario_lingotes") && (await op.getByTestId("ops-gold-request-submit").isEnabled()),
    "confirmed, it can be requested; the statement for the database owner is there for when the console cannot be used",
  );
  await shot(op, "ops-gold-batch-checked");

  // Four eyes (migration 0039): requesting registers nothing, whoever requested cannot approve, and a second
  // operator does, from their own sign-in and after confirming it's them.
  const goldRequest = await withResponse(
    op,
    (x) => x.request().method() === "POST" && x.url().endsWith("/solicitudes"),
    () => op.getByTestId("ops-gold-request-submit").click(),
  );
  const requested = await goldRequest.json();
  const ownRequest = op.locator(`[data-testid=ops-gold-request][data-id="${requested.id}"]`);
  await ownRequest.waitFor({ timeout: 15_000 });
  check(
    goldRequest.status() === 201 &&
      (await goldBars.count()) === barsBefore &&
      (await ownRequest.getByTestId("ops-gold-request-approve").count()) === 0 &&
      (await ownRequest.getByTestId("ops-gold-request-cancel").count()) === 1,
    `the batch is requested, nothing is registered, and whoever requested it can only cancel it (${goldRequest.status()})`,
  );
  await shot(op, "ops-gold-requested");
  const approvePath = `/api/v1/operaciones/oro/solicitudes/${requested.id}/aprobar`;
  const selfApproval = await apiCall("POST", approvePath, { token: opSession.token, body: { huella: requested.huella } });
  check(
    selfApproval.status === 403 && selfApproval.body?.error?.codigo === "CUATRO_OJOS",
    `the server refuses their approval too (${selfApproval.status} ${selfApproval.body?.error?.codigo})`,
  );

  await op2.goto(`${BASE}/admin/operaciones?tab=oro`);
  const theirs = op2.locator(`[data-testid=ops-gold-request][data-id="${requested.id}"]`);
  await theirs.waitFor({ timeout: 15_000 });
  check((await theirs.innerText()).includes(`DEMO-${runId}`), "the second operator sees the bars requested, by serial number");
  await theirs.getByTestId("ops-gold-request-approve").click();
  await shot(op2, "ops-gold-approve");
  const goldApproved = await stepUpThen(op2, OPERATOR2.email, approvePath, () =>
    op2.getByTestId("ops-gold-decision-button").click(),
  );
  await theirs.waitFor({ state: "detached", timeout: 15_000 }).catch(() => undefined);
  const bars2 = op2.locator("[data-testid=ops-gold-bar][data-estado=EN_CUSTODIA]");
  await bars2.nth(barsBefore).waitFor({ timeout: 15_000 }).catch(() => undefined);
  await op2.locator("[data-testid=ops-gold-hash-check][data-ok=true]").waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    goldApproved.status() === 200 &&
      (await bars2.count()) === barsBefore + 1 &&
      (await op2.getByTestId("ops-gold-inventory-hash").textContent()) === requested.hash_inventario &&
      (await op2.getByTestId("ops-gold-hash-check").getAttribute("data-ok")) === "true",
    `approved by the second operator, the bar is registered and the inventory is the one checked (${goldApproved.status()})`,
  );
  await shot(op2, "ops-gold-registered");

  // The company verified above names a new legal representative (0039): they accept, one operator reviews, the
  // other approves. The roles are swapped here on purpose: this time the second operator goes first.
  const successor = await apiOnboard(op, runId + 7, `e2e-rep2-${runId}@example.mx`);
  await apiCall("POST", "/api/v1/auth/step-up", { token: companyToken, body: { password: client.password } });
  const power = await apiCall("POST", "/api/v1/kyc/empresa/documentos", {
    token: companyToken,
    body: { tipo: "PODER_NOTARIAL", nombre_archivo: "poder.pdf", mime: "application/pdf", tamano_bytes: 1024, sha256: "ab".repeat(32) },
  });
  const change = await apiCall("POST", "/api/v1/kyc/empresa/representante", {
    token: companyToken,
    body: { email: successor.email, poder_numero_escritura: "99001/1", poder_fecha: "2026-06-01", documento_poder_id: power.body?.id },
  });
  await apiCall("POST", "/api/v1/auth/step-up", { token: successor.token, body: { password: client.password } });
  const agreed = await apiCall("POST", `/api/v1/empresa/representaciones/${change.body?.id}/aceptar`, { token: successor.token });
  check(
    power.status === 201 && change.status === 201 && agreed.status === 200,
    `a new legal representative is requested with their power of attorney, and accepts (${power.status}, ${change.status}, ${agreed.status})`,
    JSON.stringify([power.body, change.body, agreed.body]),
  );
  const changePath = `/api/v1/operaciones/kyc/representantes/${change.body?.id}`;
  await op2.goto(`${BASE}/admin/operaciones?tab=empresas`);
  const changeRow = (page) => page.locator(`[data-testid=ops-representative][data-id="${change.body?.id}"]`);
  await changeRow(op2).getByTestId("ops-representative-review").click();
  const reviewed = await stepUpThen(op2, OPERATOR2.email, `${changePath}/revisar`, () =>
    op2.getByTestId("ops-representative-decision-button").click(),
  );
  await changeRow(op2).getByTestId("ops-representative-review").waitFor({ state: "detached", timeout: 15_000 }).catch(() => undefined);
  check(
    reviewed.status() === 200 &&
      (await changeRow(op2).getByTestId("ops-representative-approve").count()) === 0 &&
      (await changeRow(op2).innerText()).includes("another operator has to approve it"),
    `reviewed: whoever reviewed it cannot approve it (${reviewed.status()})`,
  );
  await shot(op2, "ops-representative-reviewed");
  await op.goto(`${BASE}/admin/operaciones?tab=empresas`);
  await changeRow(op).getByTestId("ops-representative-approve").click();
  const replaced = await stepUpThen(op, OPERATOR.email, `${changePath}/aprobar`, () =>
    op.getByTestId("ops-representative-decision-button").click(),
  );
  const roles = (await apiCall("GET", "/api/v1/empresa/usuarios", { token: companyToken })).body?.usuarios ?? [];
  const role = (email, estado) => roles.some((u) => u.persona.email === email && u.es_representante && u.estado === estado);
  check(
    replaced.status() === 200 && role(successor.email, "ACTIVO") && role(representative.email, "REVOCADO"),
    `approved by the other operator: the new representative is in effect and the previous one stays on record (${replaced.status()})`,
  );
  await changeRow(op).waitFor({ state: "detached", timeout: 15_000 }).catch(() => undefined);
  await op.goto(`${BASE}/admin/operaciones?tab=empresas&empresa=${companyId}`);
  await op.getByTestId("ops-company-changes").waitFor({ timeout: 15_000 }).catch(() => undefined);
  const history = (await op.getByTestId("ops-company-changes").innerText().catch(() => "")) ?? "";
  check(
    [representative.email, successor.email, OPERATOR.email, OPERATOR2.email].every((e) => history.includes(e)),
    "the company's case keeps both representatives and who took each step",
    history,
  );
  await shot(op, "ops-company-changes");

  // Risk 48 (migration 0040): a client who lost every factor. One operator asks, the other approves, it waits
  // 24 hours, and the client (who had not lost anything) sees it and stops it.
  const lost = { email: successor.email, password: client.password };
  await apiCall("POST", "/api/v1/auth/step-up", { token: successor.token, body: { password: lost.password } });
  const codeSent = await apiCall("POST", "/api/v1/auth/mfa/email-code", { token: successor.token });
  const authenticator = await apiCall("POST", "/api/v1/auth/mfa/setup", {
    token: successor.token,
    body: { email_token: codeSent.body?.email_token, email_code: codeSent.body?.demo_code },
  });
  enrollAuthenticator(lost.email, authenticator.body?.secreto ?? "");
  const enabled = await apiCall("POST", "/api/v1/auth/mfa/enable", {
    token: successor.token,
    body: { codigo: await nextCode(lost.email) },
  });
  check(enabled.status === 200, `a client turns on their authenticator app (${enabled.status})`, enabled.body);
  await apiQuiet(op, "operator");
  await op.goto(`${BASE}/admin/operaciones?tab=factores`);
  await op.getByLabel("Client's email").fill(lost.email);
  await op.getByLabel(/How you checked who they are/).fill("Video call with their INE, compared with the photo on file.");
  const removalAsked = await stepUpThen(op, OPERATOR.email, "/api/v1/operaciones/factores", () =>
    op.getByTestId("ops-factors-request").click(),
  );
  const removal = (page) => page.getByTestId("ops-factor-removal").filter({ hasText: lost.email });
  await removal(op).waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    removalAsked.status() === 201 && (await removal(op).getByTestId("ops-factor-approve").count()) === 0,
    `one operator asks to remove a client's lost factors and cannot approve it (${removalAsked.status()})`,
    await removalAsked.json().catch(() => null),
  );
  await op2.goto(`${BASE}/admin/operaciones?tab=factores`);
  await removal(op2).getByTestId("ops-factor-approve").click();
  const removalId = (await removalAsked.json().catch(() => null))?.id;
  const removalApproved = await stepUpThen(op2, OPERATOR2.email, `/api/v1/operaciones/factores/${removalId}/decidir`, () =>
    op2.getByTestId("ops-factor-decision-button").click(),
  );
  await op2.locator("[data-testid=ops-factor-removal][data-estado=EN_ESPERA]").waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(removalApproved.status() === 200, `the other operator approves it: the 24-hour wait starts (${removalApproved.status()})`);
  await shot(op2, "ops-factor-waiting");
  const lostCtx = await newContext("lost-client");
  const lostPage = await lostCtx.newPage();
  await uiLogin(lostPage, lost);
  // The sign-in lands here: opening another page before it would abort it.
  await lostPage.waitForURL("**/dashboard", { timeout: 15_000 });
  await apiQuiet(lostPage, "lost-client");
  await lostPage.goto(`${BASE}/dashboard/security`);
  const recovery = lostPage.getByTestId("factor-recovery-notice");
  await recovery.waitFor({ timeout: 15_000 }).catch(() => undefined);
  await shot(lostPage, "client-factor-recovery");
  const stopped = await withResponse(
    lostPage,
    (x) => x.url().endsWith(`/api/v1/auth/factor-recovery/${removalId}/cancel`) && x.request().method() === "POST",
    () => lostPage.getByTestId("factor-recovery-cancel").click(),
  );
  await recovery.waitFor({ state: "detached", timeout: 10_000 }).catch(() => undefined);
  const untouched = await apiCall("POST", "/api/v1/auth/login", { body: lost });
  check(
    stopped.status() === 204 && untouched.body?.estado === "2FA_REQUIRED",
    `the client still signs in with their factor, sees the removal and stops it: nothing was removed (${stopped.status()} ${untouched.body?.estado})`,
  );
  await lostCtx.close();

  // Risk 46: a deposit the client says never arrived. The operator answers it in phase 8 with an approved text.
  const claimed = await pageFetch(cp, "POST", "/api/v1/wealth/spei/deposit-claims", {
    idempotency_key: crypto.randomUUID(),
    tracking_key: `PERDIDO${runId}`,
    sent_on: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10),
    amount: "900.50",
    sender_bank: "012",
  });
  check(claimed.status === 201 && claimed.body?.claim?.status === "open", `a client claims a deposit that is not in their account (${claimed.status})`, claimed.body);

  // Risks 2 and 47: staff add only the security keys the bank approved, and it starts with none.
  await apiQuiet(op2, "operator2");
  await op2.getByTestId("staff-security-link").click();
  await op2.getByTestId("passkeys-no-models").waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    (await op2.getByTestId("passkeys-no-models").count()) === 1 && (await op2.getByTestId("passkey-add").count()) === 0,
    "with no approved model, staff cannot add a passkey: they keep their authenticator app",
  );
  await shot(op2, "staff-security");
  await op2Ctx.close();

  // =========================================================================
  phase("8-officer2-approves");
  // =========================================================================
  const o2Ctx = await newContext("officer2");
  const o2 = await o2Ctx.newPage();
  await uiLogin(o2, OFFICER2);
  await o2.waitForURL("**/admin/aml", { timeout: 15_000 }).catch(() => undefined);
  await o2.getByRole("tab", { name: /Approvals/ }).click();
  const req2 = o2.getByTestId("aml-request").filter({ hasText: new RegExp(`#${state.fp?.resBody?.solicitud?.folio}(?!\\d)`) }).first();
  await req2.waitFor({ timeout: 15_000 }).catch(() => undefined);
  await shot(o2, "officer2-approvals");
  const approve = req2.getByRole("button", { name: "Approve" });
  check((await approve.count()) > 0 && (await approve.isEnabled()), "officer 2 can approve the request");
  await approve.click();
  const dlg = o2.getByRole("dialog");
  await dlg.getByLabel("Comment").fill("Expediente revisado: el origen de los fondos está documentado y es consistente.");
  await dlg.getByRole("button", { name: "Approve" }).click();
  await o2.getByText(/Request #\d+ approved/).waitFor({ timeout: 10_000 }).catch(() => undefined);
  const dec = lastResponse((e) => e.label === "officer2" && e.path.endsWith("/decision"));
  state.decision = dec;
  check(dec?.status === 201 && dec?.resBody?.congelamiento?.estado === "LEVANTADO", `decision answered ${dec?.status}: freeze ${dec?.resBody?.congelamiento?.estado ?? JSON.stringify(dec?.resBody)}`);
  check((await o2.getByText(/Request #\d+ approved/).count()) > 0, `approval notice: ${(await o2.getByText(/Request #\d+ approved/).first().innerText().catch(() => "none"))}`);
  const reqBy = dec?.resBody?.solicitud?.solicitada_por?.nombre_completo;
  const decBy = dec?.resBody?.solicitud?.decidida_por?.nombre_completo;
  check(Boolean(reqBy && decBy && reqBy !== decBy), `requester and approver have distinct names ("${reqBy}" / "${decBy}")`);
  await shot(o2, "officer2-approved");
  await o2.getByRole("tab", { name: /Frozen clients/ }).click();
  await o2.waitForTimeout(2000);
  const clientName = state.detail?.cliente?.nombre_completo ?? "~none~";
  check((await o2.getByTestId("aml-freeze-row").filter({ hasText: clientName }).count()) === 0, `Frozen clients tab (ACTIVO) no longer lists ${clientName}`);
  const after = (await apiCall("GET", `/api/v1/aml/alertas?cliente_id=${clientId}&estado=TODOS`, { token: officer1Token })).body?.alertas ?? [];
  check(after.every((a) => a.estado === "FALSO_POSITIVO"), `client alerts after approval: ${after.map((a) => `#${a.folio} ${a.estado}`).join(", ")}`);

  // Risk 44: the officer approves a text; with it, one operator answers the deposit claim at once.
  const TEMPLATE = "We could not find that deposit. Ask the sending bank for its CEP receipt and write to us with it.";
  await o2.getByRole("tab", { name: "Texts for clients" }).click();
  await o2.getByLabel("Code").fill("DEPOSIT_NOT_FOUND");
  await o2.getByTestId("aml-template-text").fill(TEMPLATE);
  const templateApproved = await stepUpThen(o2, OFFICER2.email, "/api/v1/aml/notas/plantillas", () =>
    o2.getByTestId("aml-template-approve").click(),
  );
  // By its text: the smoke test, on the same database, leaves another one.
  const approvedText = o2.getByTestId("aml-note-template").filter({ hasText: TEMPLATE });
  await approvedText.waitFor({ timeout: 10_000 }).catch(() => undefined);
  check(
    [200, 201].includes(templateApproved.status()) && (await approvedText.count()) === 1,
    `an officer approves a text for clients (${templateApproved.status()})`,
    await templateApproved.json().catch(() => null),
  );
  await shot(o2, "officer2-note-template");
  const claimId = claimed.body?.claim?.claim_id;
  await op.goto(`${BASE}/admin/operaciones?tab=aclaraciones&reclamo=${claimId}`);
  const claimCase = op.getByTestId("ops-claim-case");
  await claimCase.getByRole("radio", { name: /^Not found/ }).check();
  await claimCase.getByTestId("ops-claim-note-template").filter({ hasText: TEMPLATE }).click();
  await shot(op, "ops-claim-case");
  const claimClosed = await withResponse(
    op,
    (x) => x.url().endsWith(`/api/v1/operaciones/spei/reclamos-deposito/${claimId}`) && x.request().method() === "POST",
    () => claimCase.getByTestId("ops-claim-close").click(),
  );
  const clientPage = cp.url();
  await apiQuiet(cp, "client");
  await cp.goto(`${BASE}/dashboard/transfers/deposit-claims`);
  const answered = cp.locator("[data-testid=deposit-claim][data-status=not_found]");
  await answered.waitFor({ timeout: 15_000 }).catch(() => undefined);
  check(
    claimClosed.status() === 200 && ((await answered.textContent().catch(() => "")) ?? "").includes(TEMPLATE),
    `with the approved text the claim closes at once, and the client reads it (${claimClosed.status()})`,
  );
  const claimWords = await tipOffWords(cp);
  check(claimWords.length === 0, `the claims page has no tipping-off words (${claimWords.join(", ") || "none"})`);
  await shot(cp, "client-deposit-claims");
  await apiQuiet(cp, "client");
  await cp.goto(clientPage);

  // =========================================================================
  phase("9-client-operates-again");
  // =========================================================================
  await apiQuiet(cp, "client");
  await cp.reload();
  await cp.getByTestId("vault-available").waitFor();
  await cp.waitForTimeout(1500);
  const tab2 = lastResponse((e) => e.label === "client" && e.path === "/api/v1/tablero" && e.status === 200);
  check(/^0(\.0+)?$/.test(tab2?.resBody?.boveda?.saldo_bloqueado ?? "x"), `held funds released (saldo_bloqueado ${tab2?.resBody?.boveda?.saldo_bloqueado})`);
  check((await cp.getByText(/on hold \(still fully backed\)/).count()) === 0, "no hold line on the vault after release");
  await openTab(cp, "Invest");
  await cp.fill("#bridge-amount", "1000");
  await cp.getByText("182d").click();
  await cp.getByLabel(/no early withdrawal/).check();
  const inv2R = await withResponse(cp, (r) => r.url().endsWith("/api/v1/sofom/mutuos") && r.request().method() === "POST", () =>
    cp.getByRole("button", { name: /Lock funds/ }).click({ timeout: 5000 }),
  );
  check(inv2R.status() === 201, `invest after the approval answered ${inv2R.status()}`, await inv2R.json().catch(() => null));
  await cp.getByText(/Contract #\d+ created/).waitFor({ timeout: 10_000 }).catch(() => undefined);
  // A fresh check again (the first one may have run out), then the transfer goes through.
  const confirmedAgain = await pageFetch(cp, "POST", "/api/v1/auth/step-up", { password: client.password });
  check(confirmedAgain.status === 200, `the client confirms it's them again (${confirmedAgain.status})`, confirmedAgain.body);
  const tr2 = await pageFetch(cp, "POST", "/api/v1/ifpe/transferencias", { clabe_destino: internalClabe, monto: "100.00", clave_idempotencia: crypto.randomUUID() });
  check(tr2.status === 201 && tr2.body?.error?.codigo === undefined, `transfer after the approval answered ${tr2.status} ${tr2.body?.error?.codigo ?? "ok"}`, tr2.body);
  // The ledger (Account) and the Vault home, after it all.
  await openTab(cp, "Account");
  await cp.getByTestId("vault-available").waitFor();
  await cp.locator("tbody tr").first().waitFor();
  const hits2 = await tipOffWords(cp);
  check(hits2.length === 0, `dashboard after release has no tipping-off words (${hits2.join(", ") || "none"})`);
  await shot(cp, "client-dashboard-released");
  await openTab(cp, "Vault");
  await cp.getByTestId("vault-total").waitFor();
  const homeHits2 = await tipOffWords(cp);
  check(homeHits2.length === 0, `vault home after release has no tipping-off words (${homeHits2.join(", ") || "none"})`, homeHits2);

  // =========================================================================
  phase("10-new-alert-reaches-open-console");
  // =========================================================================
  // Officer 2 keeps the Alerts tab open while client B structures two deposits (R02, no freeze).
  const B = state.b;
  await o2.goto(`${BASE}/admin/aml`);
  await o2.getByTestId("aml-alert-row").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  await o2.waitForTimeout(1500);
  for (const monto of ["100000.00", "60000.00"]) {
    const r = await apiCall("POST", "/api/v1/ifpe/depositos/simulados", { token: B.token, body: { monto, clave_idempotencia: crypto.randomUUID() } });
    check(r.status === 201, `client B deposit ${monto} answered ${r.status}`, r.status === 201 ? undefined : r.body);
  }
  const bAlerts = (await apiCall("GET", `/api/v1/aml/alertas?cliente_id=${B.id}`, { token: officer1Token })).body?.alertas ?? [];
  state.bAlerts = bAlerts.map((a) => `#${a.folio} ${a.regla.codigo} ${a.nivel_riesgo} ${a.puntaje}`);
  check(bAlerts.length > 0, `client B has an open alert (${state.bAlerts.join("; ")})`);
  const bAlert = bAlerts[0];
  const pill = o2.getByRole("button", { name: /\d+ new alerts?/ });
  await pill.waitFor({ timeout: 30_000 }).catch(() => undefined);
  check((await pill.count()) > 0, `the open console shows the "${await pill.innerText().catch(() => "N new alerts")}" pill after a poll`);
  if (await pill.count()) {
    await pill.click();
    await o2.waitForTimeout(500);
    check((await alertRow(o2, bAlert?.folio).count()) > 0, `merging the pill shows alert #${bAlert?.folio}`);
  }
  await shot(o2, "officer2-new-alert");

  if (bAlert) {
    // =======================================================================
    phase("11-officer1-full-case-B");
    // =======================================================================
    await o1.goto(`${BASE}/admin/aml?alerta=${bAlert.id}`);
    const dr = o1.getByRole("dialog").first();
    await dr.getByRole("button", { name: "Take for review" }).waitFor({ timeout: 15_000 }).catch(() => undefined);
    // Client review.
    await dr.getByRole("button", { name: "Open client review" }).click();
    const review = o1.getByRole("dialog", { name: /Client review/ });
    await review.getByText(/Activity/i).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    const rv = lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/clientes/${B.id}`);
    check(rv?.status === 200, `GET /aml/clientes/{id} answered ${rv?.status}`, rv?.resBody);
    await shot(o1, "officer1-client-review");
    await o1.keyboard.press("Escape");
    await o1.waitForTimeout(300);
    check((await o1.getByRole("dialog").count()) === 1, "Esc closes only the client review, the case file stays open");
    const resolveRes = (accion) => lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/alertas/${bAlert.id}/resolver` && e.reqBody?.accion === accion);
    // Take, release, take again.
    await dr.getByRole("button", { name: "Take for review" }).click();
    await dr.getByText("is assigned to you").waitFor({ timeout: 10_000 }).catch(() => undefined);
    await dr.getByRole("button", { name: "Release", exact: true }).click();
    await dr.getByText("is back in the pending queue").waitFor({ timeout: 10_000 }).catch(() => undefined);
    check(resolveRes("LIBERAR")?.status === 201 && resolveRes("LIBERAR")?.resBody?.alerta?.estado === "PENDIENTE", `LIBERAR answered ${resolveRes("LIBERAR")?.status} ${resolveRes("LIBERAR")?.resBody?.alerta?.estado ?? JSON.stringify(resolveRes("LIBERAR")?.resBody)}`);
    await dr.getByRole("button", { name: "Take for review" }).click();
    await dr.getByText("is assigned to you").waitFor({ timeout: 10_000 }).catch(() => undefined);
    // Escalate (no restriction).
    await dr.getByRole("radio", { name: /Escalate/ }).check();
    await dr.getByLabel("Dictamen").fill("Escalamiento: patrón de fraccionamiento que requiere revisión del oficial titular.");
    await dr.getByRole("button", { name: "Escalate", exact: true }).click();
    await dr.getByText(/escalated to critical/).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const esc = resolveRes("ESCALAR");
    check(esc?.status === 201 && esc?.resBody?.alerta?.escalada === true, `ESCALAR answered ${esc?.status}, nivel ${esc?.resBody?.alerta?.nivel_riesgo}, escalada ${esc?.resBody?.alerta?.escalada}`, esc?.resBody?.error);
    // Manual freeze linked to the open alert.
    await dr.getByRole("button", { name: "Freeze client" }).click();
    const fz = o1.getByRole("dialog", { name: "Freeze client" });
    await fz.getByLabel("Reason").fill("Congelamiento preventivo manual: fraccionamiento escalado sin documentación del origen.");
    await fz.getByRole("button", { name: "Restrict client" }).click();
    await o1.getByText(/Restriction #\d+ applied|already restricted/).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
    const man = lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/clientes/${B.id}/congelar`);
    check(man?.status === 201 && man?.resBody?.congelamiento?.estado === "ACTIVO", `manual freeze answered ${man?.status} ${man?.resBody?.congelamiento?.estado ?? JSON.stringify(man?.resBody)}`);
    state.bFreeze = man?.resBody?.congelamiento;
    // Client B, now frozen: a deposit is held, an SPEI send is refused with the constant error.
    const dep = await apiCall("POST", "/api/v1/ifpe/depositos/simulados", { token: B.token, body: { monto: "5000.00", clave_idempotencia: crypto.randomUUID() } });
    check(dep.status === 201, `frozen client B deposit answered ${dep.status}`);
    const bConfirmed = await apiCall("POST", "/api/v1/auth/step-up", { token: B.token, body: { password: client.password } });
    check(bConfirmed.status === 200, `frozen client B confirms it's them before sending (${bConfirmed.status})`, bConfirmed.body);
    const sp = await apiCall("POST", "/api/v1/spei/transfer", {
      token: B.token,
      body: { clabe_destino: clabeWithCheck("01218000123456789"), beneficiario_nombre: "Proveedor Externo SA", monto: "10.00", clave_idempotencia: crypto.randomUUID() },
    });
    check(sp.body?.error?.codigo === "OPERACION_NO_DISPONIBLE", `frozen client B SPEI answered ${sp.status} ${sp.body?.error?.codigo}`);
    const bTab = await apiCall("GET", "/api/v1/tablero", { token: B.token });
    check(bTab.body?.boveda?.estado === "ACTIVA", `frozen client B /tablero estado ${bTab.body?.boveda?.estado}, saldo_bloqueado ${bTab.body?.boveda?.saldo_bloqueado}`);
    // Confirm suspicious activity (urgent), then record the UIF folio.
    await o1.goto(`${BASE}/admin/aml?alerta=${bAlert.id}`);
    const dr2 = o1.getByRole("dialog").first();
    await dr2.getByRole("radio", { name: /Confirm suspicious activity/ }).waitFor({ timeout: 15_000 }).catch(() => undefined);
    await dr2.getByRole("radio", { name: /Confirm suspicious activity/ }).check();
    await dr2.getByLabel(/Urgent: 24-hour report/).check();
    await dr2.getByLabel("Dictamen").fill("Se confirma operación inusual: fraccionamiento sin justificación documental del origen de los recursos.");
    await dr2.getByRole("button", { name: "Confirm suspicious activity" }).click();
    await o1.getByRole("dialog", { name: "Confirm suspicious activity?" }).getByRole("button", { name: "Confirm", exact: true }).click();
    await o1.getByText(/Suspicious activity confirmed on alert/).waitFor({ timeout: 10_000 }).catch(() => undefined);
    const conf = resolveRes("CONFIRMAR");
    check(conf?.status === 201 && conf?.resBody?.alerta?.estado === "CONFIRMADO", `CONFIRMAR answered ${conf?.status} ${conf?.resBody?.alerta?.estado ?? JSON.stringify(conf?.resBody)}`);
    await shot(o1, "officer1-B-confirmed");
    const folioInput = dr2.getByLabel("UIF folio");
    await folioInput.waitFor({ timeout: 10_000 }).catch(() => undefined);
    check((await folioInput.count()) > 0, "after confirming, the UIF folio form is offered");
    if (await folioInput.count()) {
      await folioInput.fill(`SITI-${runId % 1_000_000}`);
      await dr2.getByRole("button", { name: "Record UIF folio" }).click();
      await o1.getByText(/UIF folio .* recorded/).waitFor({ timeout: 10_000 }).catch(() => undefined);
      const uif = lastResponse((e) => e.label === "officer1" && e.path === `/api/v1/aml/alertas/${bAlert.id}/reporte-uif`);
      check(uif?.status === 201 && uif?.resBody?.alerta?.folio_uif, `reporte-uif answered ${uif?.status} folio ${uif?.resBody?.alerta?.folio_uif ?? JSON.stringify(uif?.resBody)}`);
    }
    // Request unfreeze keeping the held funds.
    const requestUnfreeze = async (page, scope, keep) => {
      await scope.getByRole("button", { name: /Request unfreeze|Release kept funds/ }).first().click();
      const dlg = page.getByRole("dialog", { name: /Request unfreeze|Release kept funds/ });
      await dlg.waitFor({ timeout: 5000 });
      if (keep) await dlg.getByRole("radio", { name: /Lift but keep funds held/ }).check();
      await dlg.getByLabel("Justification").fill("Reporte a la UIF presentado; la restricción preventiva ya no es necesaria para la investigación.");
      const r = await withResponse(page, (x) => /\/aml\/congelamientos\/[^/]+\/solicitudes$/.test(new URL(x.url()).pathname), () => dlg.getByRole("button", { name: "Send for approval" }).click());
      await page.getByText(/Request #\d+ sent/).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
      return { status: r.status(), body: await r.json().catch(() => null) };
    };
    const decide = async (folio, aprobar) => {
      await o2.goto(`${BASE}/admin/aml?tab=aprobaciones`);
      const row = o2.getByTestId("aml-request").filter({ hasText: new RegExp(`#${folio}(?!\\d)`) }).first();
      await row.waitFor({ timeout: 15_000 });
      await row.getByRole("button", { name: aprobar ? "Approve" : "Reject" }).click();
      const dlg = o2.getByRole("dialog");
      await dlg.getByLabel("Comment").fill(aprobar ? "Revisado: procede conforme a la política vigente." : "No procede todavía: falta el acuse del reporte.");
      const r = await withResponse(o2, (x) => new URL(x.url()).pathname.endsWith("/decision"), () => dlg.getByRole("button", { name: aprobar ? "Approve" : "Reject" }).click());
      await o2.getByText(new RegExp(`Request #${folio} (approved|rejected)`)).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
      return { status: r.status(), body: await r.json().catch(() => null), notice: await o2.getByText(new RegExp(`Request #${folio} (approved|rejected)`)).first().innerText().catch(() => null) };
    };
    const req1 = await requestUnfreeze(o1, dr2, true);
    check(req1.status === 201 && req1.body?.solicitud?.tipo === "LEVANTAR_CONSERVANDO_RETENCIONES", `unfreeze request answered ${req1.status} ${req1.body?.solicitud?.tipo ?? JSON.stringify(req1.body)}`);

    // =======================================================================
    phase("12-four-eyes-reject-approve-release");
    // =======================================================================
    if (req1.body?.solicitud) {
      const rej = await decide(req1.body.solicitud.folio, false);
      check(rej.status === 201 && rej.body?.solicitud?.estado === "RECHAZADA", `reject answered ${rej.status} ${rej.body?.solicitud?.estado ?? JSON.stringify(rej.body)} (${rej.notice})`);
      await o1.goto(`${BASE}/admin/aml?alerta=${bAlert.id}`);
      const dr3 = o1.getByRole("dialog").first();
      await dr3.getByRole("button", { name: "Request unfreeze" }).waitFor({ timeout: 15_000 }).catch(() => undefined);
      const req2 = await requestUnfreeze(o1, dr3, true);
      check(req2.status === 201, `second unfreeze request answered ${req2.status}`, req2.body);
      if (req2.body?.solicitud) {
        const ap = await decide(req2.body.solicitud.folio, true);
        check(ap.status === 201 && ap.body?.congelamiento?.estado === "LEVANTADO", `approve (keep holds) answered ${ap.status}: freeze ${ap.body?.congelamiento?.estado}, held ${ap.body?.congelamiento?.retenido_vigente} (${ap.notice})`, ap.body?.error);
        const bTab2 = await apiCall("GET", "/api/v1/tablero", { token: B.token });
        state.bAfterLift = bTab2.body?.boveda;
        check(Number(bTab2.body?.boveda?.saldo_bloqueado) > 0, `client B keeps ${bTab2.body?.boveda?.saldo_bloqueado} held after a lift that keeps holds`);
        // Release the kept funds from the Frozen clients tab (Lifted).
        await o1.goto(`${BASE}/admin/aml?tab=congelamientos`);
        await o1.getByRole("group", { name: "Restriction state" }).getByRole("button", { name: "Lifted" }).click();
        const frow = o1.getByTestId("aml-freeze-row").filter({ hasText: B.nombre.split(" ")[0] }).first();
        await frow.waitFor({ timeout: 15_000 }).catch(() => undefined);
        check((await frow.count()) > 0, "the Lifted filter lists client B's restriction");
        if (await frow.count()) {
          await frow.click();
          const fd = o1.getByRole("dialog").first();
          await fd.getByRole("button", { name: "Release kept funds" }).waitFor({ timeout: 10_000 }).catch(() => undefined);
          await shot(o1, "officer1-B-lifted-freeze");
          check((await fd.getByRole("button", { name: "Release kept funds" }).count()) > 0, "a lifted restriction with holds offers Release kept funds");
          if (await fd.getByRole("button", { name: "Release kept funds" }).count()) {
            const req3 = await requestUnfreeze(o1, fd, false);
            check(req3.status === 201 && req3.body?.solicitud?.tipo === "LIBERAR_RETENCIONES", `release request answered ${req3.status} ${req3.body?.solicitud?.tipo ?? JSON.stringify(req3.body)}`);
            if (req3.body?.solicitud) {
              const ap3 = await decide(req3.body.solicitud.folio, true);
              check(ap3.status === 201 && ap3.body?.liberaciones?.length > 0, `approve release answered ${ap3.status}: ${ap3.body?.liberaciones?.length} release(s) (${ap3.notice})`, ap3.body?.error);
              const bTab3 = await apiCall("GET", "/api/v1/tablero", { token: B.token });
              check(Number(bTab3.body?.boveda?.saldo_bloqueado) === 0, `client B held balance after release: ${bTab3.body?.boveda?.saldo_bloqueado}`);
            }
          }
        }
      }
    }
  }

  // =========================================================================
  phase("13-contract-probes");
  // =========================================================================
  // Endpoints typed in endpoints.ts without a console screen yet: called from an officer page so they land in network.json.
  await o1.goto(`${BASE}/admin/aml`);
  await o1.waitForTimeout(1000);
  const probes = {};
  probes.notificaciones = await pageFetch(o1, "GET", "/api/v1/aml/notificaciones?limite=200");
  probes.reglasTodas = await pageFetch(o1, "GET", "/api/v1/aml/reglas?incluir_inactivas=true");
  probes.relevantes = await pageFetch(o1, "GET", "/api/v1/aml/relevantes");
  probes.bitacora = await pageFetch(o1, "GET", "/api/v1/aml/bitacora/verificacion");
  probes.congelamientosTodos = await pageFetch(o1, "GET", "/api/v1/aml/congelamientos?estado=TODOS");
  probes.solicitudesTodas = await pageFetch(o1, "GET", "/api/v1/aml/solicitudes?estado=TODOS");
  probes.propuesta = await pageFetch(o1, "POST", "/api/v1/aml/propuestas", {
    tipo: "PARAMETROS",
    cambios: { dias_aviso_plazo: 8 },
    justificacion: "Prueba e2e: ampliar el aviso de plazo UIF a ocho días naturales.",
    clave_idempotencia: crypto.randomUUID(),
  });
  probes.propuestas = await pageFetch(o1, "GET", "/api/v1/aml/propuestas");
  if (probes.propuesta.body?.propuesta?.id) {
    probes.decisionPropuesta = await pageFetch(o2, "POST", `/api/v1/aml/propuestas/${probes.propuesta.body.propuesta.id}/decision`, {
      aprobar: false,
      comentario: "Rechazada: solo es una prueba e2e del contrato.",
      clave_idempotencia: crypto.randomUUID(),
    });
  }
  for (const [k, v] of Object.entries(probes)) check(v.status < 300, `probe ${k} answered ${v.status}`, v.status < 300 ? undefined : v.body);
  check(probes.bitacora.body?.valido === true, `audit log verification: ${JSON.stringify(probes.bitacora.body)}`);
} catch (e) {
  check(false, `aborted: ${e.stack ?? e}`);
} finally {
  await new Promise((r) => setTimeout(r, 1000));
  await browser.close();
  const amlTraffic = traffic.filter((e) => e.path?.startsWith("/api/v1/aml"));
  writeFileSync(`${OUT}/network.json`, JSON.stringify(traffic, null, 1));
  writeFileSync(
    `${OUT}/results.json`,
    JSON.stringify({ runId, client: client.email, clientId, checks, consoleErrors, failedRequests, state, amlRequests: amlTraffic.length }, null, 1),
  );
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed; ${consoleErrors.length} console error(s); ${failedRequests.length} failed request(s)`);
  for (const e of consoleErrors) console.log(`  console [${e.label}/${e.step}] ${e.text}${e.url ? ` (${e.url})` : ""}`);
  for (const f of failedRequests) console.log(`  failed  [${f.label}/${f.step}] ${f.method} ${f.url} ${f.error}`);
  exitCode = failed.length ? 1 : 0;
}
process.exit(exitCode);
