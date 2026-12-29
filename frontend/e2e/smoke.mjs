/**
 * End-to-end smoke test: drives the real app in Chromium against a running
 * backend (MODO_DEMO=true, so the simulated biometric provider and demo SPEI
 * deposits exist) and a Next.js server.
 *
 *   FRONTEND_URL=http://localhost:3000 node e2e/smoke.mjs [screenshot-dir]
 *
 * Requires the `playwright` package (resolved from NODE_PATH or a global
 * install) and a Chromium build (PLAYWRIGHT_BROWSERS_PATH). Chromium runs with
 * a fake camera (an animated test pattern), so the liveness frames differ.
 * And `psql` on the stack's database (e2e/aml-stack.sh's PG* variables and DB),
 * to move a price as the oracle will, and the stack's SPEI_WEBHOOK_SECRETO (its
 * environment or $AML_E2E_DIR/stack.env) to sign the SPEI provider's notices.
 *
 * First pass: landing -> sign-up -> KYC-locked dashboard -> the four-step
 * verification at /dashboard/verify (identity, INE photos and details,
 * liveness + declarations, review + agreements) -> VERIFICADO, unlocked
 * without a reload -> deposit, fixed-term investment, the Account tab (no mocked
 * yield or card), a withdrawal to the linked bank account, Proof of Reserve, ledger,
 * moving between the dashboard's tabs (Vault, Discover, Account, Invest,
 * Reserve), the Document Inbox (a trade confirmation per executed order and
 * the month's statement, reconciled with the ledgers; the zero-commission
 * breakdown, the reserve seal before and after a snapshot, the JSON download,
 * printing and Save as PDF), Legal Beneficiaries (the live allocation bar,
 * Save only at exactly 100%, Split evenly, versions, a save refused because
 * another device saved first, every version in the security log), the
 * Tax Center (the year's summary against the cash ledger, the W-8BEN
 * certified and renewed, the accounting CSV reconciled before it is saved,
 * the Constancia de Retenciones printed), Savings plans (created from the
 * checkout with its first purchase at once, the receipt's next dates, the
 * Vault's list live with a plan from another device, Pause, Resume and
 * Cancel), the watchlist and price alerts (a star on Discover and on the
 * asset's header, two targets either side of the price, one reached when the
 * test moves silver's price in the database: "Price target reached" on the
 * Vault, dismissed for good on this device; the Vault's Watchlist), the
 * Orders page (the whole history, 25 at a time, as the API lists it; Open),
 * the Corporate calendar (from Discover: the market's dates and the client's
 * fixed-term maturity against the API, My portfolio & watchlist kept in the
 * address, a ticker to its asset and the asset's own next dates)
 * and the Security page (devices signed in, Revoke and "Sign out all
 * other devices", the inactivity timeout, a password change, the security
 * log; passkeys and recovery codes on Chromium's virtual authenticator: a
 * passkey added behind the password check, eight codes shown once and
 * downloaded, a sign-in with the passkey alone, a check that asks for the
 * passkey and takes a code as the fallback, and the passkey removed; then,
 * for a client of its own on a phone, two-step verification turned
 * on from there and the inactivity sign-out on a fake clock). It ends on asset pages opened by their address (AUG1, an unknown
 * ticker, an address that is not a ticker, a market without live prices) and
 * on Discover: the catalog, its top movers and collections, its search and
 * its screener (a collection presets it, toggles narrow it), and a first buy
 * from it (a fraction of STSLA), sold back from the Vault with "Max". On AUG1 the pro chart is
 * read as a line and as candles (crosshair, legend, keyboard, ranges), and the
 * chart type it was left in is remembered on STSLA's page.
 * Second pass: signing in again lands directly on the Vault, which is live
 * over its WebSocket: a deposit made outside the browser reaches the screen
 * with REST blocked, a server restart (1001) reconnects, and a session the
 * server ends (4001) returns to sign-in. A target reached in the first pass
 * is announced once on this new device. The Vault's allocation shows the
 * shares its own figures give, exactly, and follows the deposit and the gold
 * buy live. In between, trading with REST for
 * the vault blocked: a gold buy on another device appears in the asset list,
 * its row opens the asset's page, a buy whose answer is lost is retried with
 * the same idempotency key and fills once, refusals show their reason; then,
 * on a phone-sized screen (bottom tab bar instead of the sidebar, Discover
 * included), "Max" sells the whole position. After the withdrawal, the SPEI
 * tracker: a deposit from BBVA through the provider's signed webhook, the
 * ledger's Track link to the withdrawal in the inspector (its steps, its
 * tracking key copied, no CEP yet), Report a delay opening case #1 (a second
 * one refused), the deposit's CEP inspector and its copied details, the
 * withdrawal settling live, the case reviewed and resolved by the SPEI
 * operator with the note on the Clarifications tab, each step in the Security
 * log, and the page on a phone. Then linked bank accounts (migration 0034):
 * the bank named from a CLABE's first digits, a wrong check digit caught, the
 * vault's own CLABE refused after "Confirm it's you", then 1 cent per account
 * with the test as the provider: Nu México linked once the CEP names the
 * client, Mercado Pago not linked (another holder, never shown), Santander not
 * verified (the cent returned), BBVA linked from Withdraw and withdrawn to at
 * once, the third account blocking a fourth, Nu México unlinked behind the
 * check, the balance never moved, and each step in the Security log. Last,
 * pesos and dollars: the live quote and
 * its spread, 1,000 MXN to dollars from the Account page and 20 USD back from
 * the Vault, each exact to the cent against the test's own arithmetic, the
 * receipts, Max, the sheet on a phone, both conversions in the activity, and
 * the client's USD leaf verified by the browser in a new reserve cut. Then
 * allocated gold (migration 0036): the Vault's gold card and its custody fee,
 * 1,000 MXN of gold bought and 100 mg sold at the live quote, exact to the
 * microgram and the cent against the test's own arithmetic, the allocation
 * following live, 100 MXN paid by SPEI with gold to a linked account behind
 * "Confirm it's you" (the gold sold rounded up to the microgram, the cost
 * basis released at the weighted average and the result, the tracking key),
 * the gold leaf and the custody trust's bars verified by the browser in a new
 * cut (the list of bars rehashed by the test too), and the year's gold in the
 * Tax Center and its reconciled CSV. Last, Business Treasury (persona moral):
 * a company signs up on a device of its own and files its record naming the
 * client as legal representative, who accepts from their own sign-in; the
 * KYC desk verifies it (in SQL, as the operations console's role would), the
 * company's dashboard unlocks, and its Treasury invites an external auditor
 * and withdraws the invitation, each behind "Confirm it's you".
 * The theme is dark only ("Sovereign Gold"); the passes still differ in the
 * browser's preferred color scheme, which must not change it.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

// Node >= 22.18 strips TypeScript types, so the app's own (framework-free)
// KYC library builds an identity that passes every frontend and backend check.
import {
  curpCheckDigit,
  rfcCheckDigit,
  sampleIdentity,
  SAMPLE_IDENTITY_SPACE,
  todayInMexicoCity,
} from "../src/lib/kyc.ts";
// And exact decimals, to read the documents' figures as the screens do.
import {
  addUnits,
  divRoundHalfEven,
  formatAmount,
  formatMoney,
  formatMoneyExact,
  fromUnits,
  isZero,
  toUnits,
} from "../src/lib/decimal.ts";
// And the activity ledger's signed amounts, to read its lines and its Net figure.
import { signedAmount, signedNet } from "../src/lib/activity.ts";
// And the Tax Center's RFC 4180 parser, to read the accounting export it saves.
import { CSV_HEADER, parseCsv } from "../src/lib/taxes.ts";
import { pdfText } from "./pdf-text.mjs";
// And the allocation's exact math, to know what the Vault must show for the figures the API gives.
import { allocation, formatShare } from "../src/lib/allocation.ts";
// And the savings plans' calendar words, to read the dates a plan shows in Mexico City time.
import { formatPlanDate, formatPlanDay } from "../src/lib/savings-plans.ts";
// And the order history's plain-English reasons, to read a rejected order's row.
import { rejectReasonText } from "../src/lib/order-history.ts";
// And the allocated gold's grams and the linked accounts' labels, as the Vault writes them.
import { formatGrams } from "../src/lib/gold.ts";
import { accountLabel } from "../src/lib/linked-accounts.ts";

// createRequire honors NODE_PATH (ESM imports do not), so a global install works.
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.FRONTEND_URL ?? "http://localhost:3000";
// The backend the frontend was built against (NEXT_PUBLIC_API_URL): for deposits made outside the browser.
const API = process.env.API_URL ?? "http://localhost:8080";
const OUT = process.argv[2] ?? ".";
mkdirSync(OUT, { recursive: true });

const runId = Date.now();
const email = `e2e-${runId}@example.mx`;
// Changed on the Security page at the end of the first pass: later sign-ins use the new one.
let password = "austrian-school-1926";
// CURP, RFC and voter key must be unique among verified files (IDENTIDAD_EN_USO),
// so every run uses a different identity. Seeds wrap at SAMPLE_IDENTITY_SPACE
// (~10^7): distinct for runs started more than a millisecond apart within ~2.7 h,
// and a collision needs the very same millisecond modulo that space.
const seed = runId % SAMPLE_IDENTITY_SPACE;
const identity = sampleIdentity(seed, todayInMexicoCity());
const errors = [];

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

/**
 * Whether `locator`'s element takes the focus within `timeout` ms. For focus that an effect or a
 * timer moves after the element shows (the CLABE field's), so reading it once would race the page.
 */
async function focused(locator, timeout = 5_000) {
  const element = await locator.elementHandle();
  try {
    await locator.page().waitForFunction((el) => el === document.activeElement, element, { timeout });
    return true;
  } catch {
    return false;
  } finally {
    await element?.dispose();
  }
}

/** Signs in through the API, as another device would: a session of its own (named after `userAgent`). */
async function apiLogin(emailAddress, secret, userAgent) {
  const response = await fetch(`${API}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
    body: JSON.stringify({ email: emailAddress, password: secret }),
  });
  const body = await response.json();
  if (body.estado !== "OK") throw new Error(`API sign-in failed: ${JSON.stringify(body)}`);
  return body.token;
}

/**
 * A fresh Proof of Reserve cut over every account, as it stands now: the stack
 * cuts on demand (CORTE_MIN_INTERVALO_SEG=0), and a new client's first proof
 * is not in the latest cut, so the server cuts again. Returns the public copy.
 */
async function freshCut(emailAddress, secret) {
  if ((await apiRegister(emailAddress, secret)) !== 201) throw new Error(`could not register ${emailAddress}`);
  const proof = await fetch(`${API}/api/v1/reserva/prueba`, {
    headers: { authorization: `Bearer ${await apiLogin(emailAddress, secret)}` },
  });
  if (proof.status !== 200) throw new Error(`the new client's proof answered ${proof.status}`);
  return (await fetch(`${API}/api/v1/reserva/cortes/ultimo`)).json();
}

/** The HTTP status of an authenticated GET: 200 while `token`'s session lives, 401 once it ended. */
async function apiStatus(path, token) {
  return (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } })).status;
}

/** Devices that sign in through the API on the Security page's tests. */
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.68";

/** A computed style once the element's CSS transitions (hover, current) have finished. */
async function settledStyle(locator, property) {
  return locator.evaluate(async (el, name) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
    return getComputedStyle(el)[name];
  }, property);
}

/** This page's session token, from its HttpOnly cookie: the browser's to send, no script's to read. */
async function pageToken(page) {
  const session = await page.evaluate(() => JSON.parse(sessionStorage.getItem("synthetic-capital-session")).state.token);
  const name = `sc_sesion_${session.replaceAll("-", "")}`;
  const cookie = (await page.context().cookies(API)).find((c) => c.name === name);
  if (!cookie?.httpOnly) throw new Error("this page has no HttpOnly session cookie");
  return cookie.value;
}
function sidOf(token) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sid;
}

/** RFC 4648 base32 (the authenticator key the setup page shows, spaces allowed). */
function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of text.replace(/[\s=]/g, "").toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error(`not base32: ${ch}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** The 6-digit TOTP code (RFC 6238: SHA-1, 30 s) of `secret` at time step `step`, as an authenticator app shows it. */
function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(counter).digest();
  const offset = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Registers a client through the API: a new account, still without KYC, holding nothing. */
async function apiRegister(emailAddress, secret) {
  const response = await fetch(`${API}/api/v1/auth/registro`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tipo_persona: "FISICA",
      nombre: "Corte",
      apellido_paterno: "Nuevo",
      email: emailAddress,
      password: secret,
    }),
  });
  return response.status;
}

/** An individual registered and verified through the API (simulated provider); returns their token. */
async function apiOnboard(page, identitySeed, emailAddress, secret) {
  const id = sampleIdentity(identitySeed % SAMPLE_IDENTITY_SPACE, todayInMexicoCity());
  const call = async (method, path, body, token) => {
    const response = await fetch(`${API}/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(answer)}`);
    return answer;
  };
  const { nombres, apellido_paterno } = id.profile;
  const { sesion } = await call("POST", "/auth/registro", {
    tipo_persona: "FISICA",
    nombre: nombres,
    apellido_paterno,
    email: emailAddress,
    password: secret,
  });
  await call("POST", "/kyc/perfil", id.profile, sesion.token);
  const images = [];
  for (const [label, hue] of [["INE F", 200], ["INE R", 20], ["S1", 90], ["S2", 130], ["S3", 170]]) {
    const jpeg = await renderJpeg(page, `${label} ${identitySeed}`, hue);
    images.push(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
  }
  const { contratos_vigentes } = await call("GET", "/kyc/expediente", null, sesion.token);
  const { resultado } = await call(
    "POST",
    "/kyc/verificar",
    {
      ine: { ...id.credential, frente: images[0], reverso: images[1] },
      selfie: { frames: images.slice(2) },
      consentimiento_biometrico: true,
      declaraciones: { ocupacion: "Tesorera", origen_recursos: "SALARIO", declara_pep: false },
      contratos: {
        version: contratos_vigentes,
        documentos: ["CONTRATO_CUENTA", "AVISO_PRIVACIDAD", "DECLARACION_VERACIDAD"],
      },
    },
    sesion.token,
  );
  if (resultado?.estado_kyc !== "VERIFICADO") throw new Error(`${emailAddress} was not verified`);
  return sesion.token;
}

/** A demo SPEI deposit through the API (MODO_DEMO), not through this browser. */
async function apiDeposit(token, monto) {
  const response = await fetch(`${API}/api/v1/ifpe/depositos/simulados`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ monto, clave_idempotencia: crypto.randomUUID() }),
  });
  return response.status;
}

/** A market order through the API, as another device would place it. */
async function apiOrder(token, order) {
  const response = await fetch(`${API}/api/v1/market/order`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...order, idempotency_key: crypto.randomUUID() }),
  });
  return { status: response.status, receipt: await response.json() };
}

/**
 * A notification of the SPEI provider (STP) to the stack's webhooks, signed as the provider signs
 * it (backend/src/spei/firma.rs: HMAC-SHA256 of "<t>.<body>" with SPEI_WEBHOOK_SECRETO, from the
 * environment or the stack.env e2e/aml-stack.sh writes into $AML_E2E_DIR).
 */
async function speiWebhook(kind, payload) {
  const dir = process.env.AML_E2E_DIR ?? `${process.env.TMPDIR ?? "/tmp"}/sc-aml-e2e`;
  const secret =
    process.env.SPEI_WEBHOOK_SECRETO ??
    readFileSync(`${dir}/stack.env`, "utf8")
      .split("\n")
      .find((line) => line.startsWith("SPEI_WEBHOOK_SECRETO="))
      ?.slice("SPEI_WEBHOOK_SECRETO=".length);
  if (!secret) throw new Error(`no SPEI_WEBHOOK_SECRETO in the environment or in ${dir}/stack.env`);
  const body = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return fetch(`${API}/api/v1/spei/webhook/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-spei-firma": `t=${t},v1=${signature}` },
    body,
  });
}

/** Collapses the whitespace `innerText` puts between a component's pieces. */
const flat = (text) => text.replace(/\s+/g, " ").trim();

/**
 * A statement on the stack's database (e2e/aml-stack.sh: the same PG* variables
 * and database name). The demo's simulated prices stand still, so the test
 * moves a price itself, as the price oracle will, to see a price target reached.
 */
function sql(statement) {
  const env = {
    ...process.env,
    PGHOST: process.env.PGHOST ?? "localhost",
    PGUSER: process.env.PGUSER ?? "synthetic",
    PGPASSWORD: process.env.PGPASSWORD ?? "synthetic",
  };
  const db = process.env.DB ?? "sc_e2e_aml";
  return execFileSync("psql", ["-d", db, "-v", "ON_ERROR_STOP=1", "-qAtc", statement], { env, encoding: "utf8" });
}

/**
 * The vault's allocation from its own figures (GET /api/v1/vault), through
 * the app's exact math (lib/allocation.ts): each part's key and share, and
 * the bar's blocks in basis points. What the Vault must show.
 */
async function expectedAllocation(token) {
  const response = await fetch(`${API}/api/v1/vault`, { headers: { authorization: `Bearer ${token}` } });
  const vault = await response.json();
  const split = allocation(vault.balance, vault.holdings);
  return {
    parts: split.parts.map((part) => [part.key, formatShare(part.basisPoints, part.value)]),
    bar: split.parts.filter((part) => part.basisPoints > 0).map((part) => part.basisPoints),
  };
}

/** Waits until the Vault's allocation reads exactly `expected` (`expectedAllocation`), in the list and in the bar. */
async function allocationShows(page, expected, timeout = 5_000) {
  await page.waitForFunction(
    (want) =>
      JSON.stringify({
        parts: [...document.querySelectorAll("[data-testid=allocation-part]")].map((row) => [
          row.getAttribute("data-key"),
          row.querySelector("[data-testid=allocation-share]")?.textContent ?? null,
        ]),
        bar: [...document.querySelectorAll("[data-testid=allocation-segment]")].map((block) =>
          Number(block.getAttribute("data-share")),
        ),
      }) === want,
    JSON.stringify(expected),
    { timeout },
  );
}

/**
 * An API refusal answered in the browser instead of by the backend, for
 * states a run cannot reach for real (the market closed, a conflicting key).
 * It carries the API's CORS headers, or the browser would hide the answer.
 */
function apiRefusal(status, codigo) {
  return {
    status,
    headers: {
      "access-control-allow-origin": new URL(BASE).origin,
      "access-control-allow-credentials": "true",
    },
    json: { error: { codigo, mensaje: "respuesta simulada por la prueba" } },
  };
}

// The browser logs its own "Failed to load resource" line for every API call
// that fails. The calls this test fails on purpose (a refused order, a lost
// answer, a ticker that does not exist) are announced first: each entry
// excuses one such line for that API path, and nothing else.
const deliberateFailures = [];
const expectFailure = (path) => deliberateFailures.push(path);

/** Waits for the header's stream indicator to read `status` ("live" only once a snapshot applied). */
async function streamStatus(page, status, timeout = 15_000) {
  await page.getByTestId("realtime-status").and(page.locator(`[data-status=${status}]`)).waitFor({ timeout });
}

/** The dashboard's main navigation (the sidebar from lg up, the bottom tab bar below). */
const mainNav = (page) => page.getByRole("navigation", { name: "Main" });

/** Opens a dashboard tab from the main navigation and checks it is marked current. */
async function openTab(page, name) {
  const link = mainNav(page).getByRole("link", { name, exact: true });
  await link.click();
  await page.waitForURL(name === "Vault" ? "**/dashboard" : `**/dashboard/${name.toLowerCase()}`);
  check((await link.getAttribute("aria-current")) === "page", `the ${name} tab is the current page`);
}

/**
 * Full-page screenshot once finite animations (step reveal, transitions) have
 * finished; `fullPage: false` keeps to the viewport, as a person sees a modal.
 */
async function shot(page, name, { fullPage = true } = {}) {
  await page.evaluate(() =>
    Promise.race([
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
          .map((a) => a.finished.catch(() => undefined)),
      ),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]),
  );
  // A full-page capture draws fixed and sticky parts (the sidebar, the header) at
  // the current scroll offset: capture from the top, then put the scroll back.
  const scrollY = fullPage
    ? await page.evaluate(() => {
        const y = window.scrollY;
        window.scrollTo({ top: 0, behavior: "instant" });
        return y;
      })
    : 0;
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage });
  if (scrollY > 0) await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), scrollY);
}

/**
 * A JPEG photo-like test image rendered in the page (a canvas with a
 * gradient, a label and per-image noise), so the two sides differ byte-wise
 * and comfortably exceed the API's 1 KB minimum.
 */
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
      ctx.font = "28px monospace";
      ctx.fillText("INSTITUTO NACIONAL ELECTORAL (TEST IMAGE)", 60, 200);
      return canvas.toDataURL("image/jpeg", 0.9);
    },
    { label, hue },
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
try {
  for (const colorScheme of ["light", "dark"]) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme,
      permissions: ["camera"],
    });
    const page = await context.newPage();
    // The resource URL matters: "Failed to load resource" messages do not name it in their text.
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`[${colorScheme}] ${m.text()} (${m.location().url || "no url"})`);
    });
    page.on("pageerror", (e) => errors.push(`[${colorScheme}] ${e.message}`));

    if (colorScheme === "dark") {
      // Second pass. Every vault WebSocket the page opens goes through this route:
      // forwarded to the real backend (same handshake), recorded, and closable by
      // the test as the server would close it.
      const vaultSockets = [];
      const frames = [];
      await page.routeWebSocket(/\/api\/v1\/vault\/ws$/, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((message) => {
          frames.push(JSON.parse(String(message)));
          ws.send(message);
        });
        vaultSockets.push(ws);
      });

      // A verified client signs in and lands directly on the dashboard.
      await page.goto(`${BASE}/auth/login`);
      await page.fill("#email", email);
      await page.fill("#password", password);
      await page.click("button[type=submit]");
      await page.waitForURL("**/dashboard");
      check(true, "a verified client signs in straight to the dashboard (no onboarding detour)");
      // The Vault home: 15,020.51 cash (the first pass's 15,000 and the 20.51 net interest of the contract it
      // collected, the ISR withheld) plus 10,000 invested, under the reserve seal of the first pass's cut.
      await page.getByTestId("vault-total").filter({ hasText: "25,020.51" }).waitFor();
      await page.getByTestId("reserve-badge").and(page.locator("[data-status=verified]")).waitFor();
      check(
        // Case-blind: the seal is set in capitals by CSS, which innerText reports.
        /100% reserve verified/i.test(await page.getByTestId("reserve-badge").innerText()),
        "the vault shows the verified reserve seal",
      );
      await page.getByTestId("kyc-header-badge").and(page.locator("[data-status=VERIFICADO]")).waitFor();
      check((await page.getByTestId("kyc-banner").count()) === 0, "second pass: no KYC banner for the verified client");
      // The price target the first pass reached is news on this device: announced once, then dismissed.
      const reachedElsewhere = page.getByTestId("price-target-notices");
      await reachedElsewhere.waitFor({ timeout: 5_000 });
      check(
        flat(await reachedElsewhere.innerText()).includes("AGT1 rose to $560.35, past your $560.00 target."),
        "a new device announces the price target reached in the first pass",
      );
      await reachedElsewhere.getByTestId("price-target-dismiss").click();
      await reachedElsewhere.waitFor({ state: "detached" });
      // The allocation: cash and the fixed-term contract, nothing in the market yet, in the
      // exact shares the vault's own figures give (they add up to 100.00 %).
      let split = await expectedAllocation(await apiLogin(email, password));
      await allocationShows(page, split);
      check(
        JSON.stringify(split.parts.map(([key]) => key)) === JSON.stringify(["cash", "fixed-term"]) &&
          split.bar.reduce((sum, share) => sum + share, 0) === 10_000 &&
          (await page.getByTestId("allocation-split").innerText()).includes(split.parts[0][1]),
        `the Vault's allocation splits it exactly: cash ${split.parts[0][1]}, fixed term ${split.parts[1][1]}`,
      );
      await streamStatus(page, "live");
      check(frames[0]?.type === "vault.snapshot", "the vault stream opens with a snapshot");
      await shot(page, "vault-desktop");

      // Live: a deposit made elsewhere reaches this screen over the WebSocket. REST
      // for the vault is blocked meanwhile, so nothing else could have brought it.
      await page.route("**/api/v1/vault", (route) => route.abort());
      const otherDevice = await apiLogin(email, password);
      check((await apiDeposit(otherDevice, "1234.56")) === 201, "a deposit of 1,234.56 is made outside this browser");
      await page.getByTestId("vault-total").filter({ hasText: "26,255.07" }).waitFor({ timeout: 5_000 });
      check(true, "the total updates live, without a reload or a REST call");
      const spei = frames.find((m) => m.type === "spei.transfer");
      check(
        spei?.transfer.direction === "inbound" && spei.transfer.amount === "1234.56000000" && spei.seq > frames[0].seq,
        `the deposit arrived as spei.transfer at a newer version (seq ${frames[0]?.seq} -> ${spei?.seq})`,
      );
      // The rest of the dashboard follows: the chart's cash reads the new balance.
      await page.getByTestId("portfolio-chart").filter({ hasText: "16,255.07" }).waitFor({ timeout: 5_000 });
      check(true, "the cash chart follows the deposit");
      split = await expectedAllocation(otherDevice);
      await allocationShows(page, split);
      check(true, `the allocation follows the deposit live: cash ${split.parts[0][1]}, fixed term ${split.parts[1][1]}`);
      await page.unroute("**/api/v1/vault");

      // A deploy: the server closes with 1001; the dashboard reconnects and catches up.
      await vaultSockets.at(-1).close({ code: 1001, reason: "el servidor se reinicia" });
      await streamStatus(page, "reconnecting", 5_000);
      await streamStatus(page, "live");
      check(vaultSockets.length === 2, "after the server goes away (1001) the dashboard reconnects on its own");
      await page.getByTestId("vault-total").filter({ hasText: "26,255.07" }).waitFor();

      await openTab(page, "Account");
      await page.getByTestId("vault-available").filter({ hasText: "16,255.07" }).waitFor();
      check(true, "the Account tab shows the cash balance, deposit included");
      check(vaultSockets.length === 2, "switching tabs keeps the same socket");

      // -------------------------------------------------------------------
      // Trading. REST for the vault stays blocked: the asset list, the
      // position and the cash on screen can only follow the WebSocket (an
      // order's commit raises the vault's seq), never a write by the page.
      // -------------------------------------------------------------------
      await openTab(page, "Vault");
      await page.getByTestId("asset-list-empty").waitFor();
      await page.route("**/api/v1/vault", (route) => route.abort());
      const elsewhere = await apiOrder(otherDevice, { ticker: "AUG1", side: "buy", amount: "1250.00" });
      check(
        elsewhere.status === 201 &&
          elsewhere.receipt.status === "filled" &&
          elsewhere.receipt.quantity === "0.77520000" &&
          elsewhere.receipt.amount === "1249.93000000",
        "a buy of 1,250.00 of gold on another device fills 0.7752 g for 1,249.93",
      );
      const goldRow = page.getByTestId("asset-row").and(page.locator("[data-ticker=AUG1]"));
      await goldRow.waitFor({ timeout: 5_000 });
      check((await goldRow.innerText()).includes("Tokenized gold"), "the holding appears in the asset list live");
      split = await expectedAllocation(otherDevice);
      await allocationShows(page, split);
      const goldPart = page.getByTestId("allocation-part").and(page.locator("[data-key=AUG1]"));
      check(
        JSON.stringify(split.parts.map(([key]) => key)) === JSON.stringify(["cash", "fixed-term", "AUG1"]) &&
          split.bar.reduce((sum, share) => sum + share, 0) === 10_000 &&
          (await goldPart.getByRole("link").getAttribute("href")) === "/dashboard/asset/AUG1",
        `the allocation gains AUG1 live (${split.parts[2][1]}), still adding up to 100.00 %; its row opens the asset`,
      );
      await page.getByTestId("allocation-segment").and(page.locator("[data-key=AUG1]")).hover();
      check(
        /^AUG1 ?Tokenized gold, 1 g/.test(flat(await page.getByTestId("allocation-readout").innerText())),
        "pointing at AUG1's block of the bar reads its name, value and share under it",
      );
      await page.mouse.move(0, 0);

      // A click anywhere on the row (here, its value) opens the asset's page inside the dashboard.
      await goldRow.locator("td").last().click();
      await page.waitForURL("**/dashboard/asset/AUG1");
      const detail = page.getByTestId("asset-detail");
      await detail.getByText("0.7752 AUG1").waitFor();
      check(vaultSockets.length === 2, "the row opens AUG1's page on the same socket, with the position (0.7752)");

      // Buy 1,250.00 more on the numpad. The first answer is lost on its way
      // back although the order filled; the retry carries the same
      // idempotency key and gets that order back, so it fills only once.
      await page.getByTestId("asset-buy").click();
      const checkout = page.getByTestId("order-checkout");
      for (const key of ["1", "2", "5", "0"]) await checkout.getByRole("button", { name: key, exact: true }).click();
      check(
        (await checkout.getByTestId("order-summary").innerText()).includes("0.7752 AUG1"),
        "the drawer estimates 0.7752 AUG1 for 1,250.00",
      );
      const sent = [];
      let retryStatus = 0;
      await page.route("**/api/v1/market/order", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        sent.push(JSON.parse(route.request().postData() ?? "{}"));
        const response = await route.fetch();
        if (sent.length === 1) return route.abort("connectionreset");
        retryStatus = response.status();
        return route.fulfill({ response });
      });
      expectFailure("/api/v1/market/order");
      await checkout.getByTestId("order-confirm").click();
      await checkout.getByRole("alert").filter({ hasText: "Cannot reach Synthetic Capital's servers" }).waitFor();
      await checkout.getByTestId("order-confirm").click();
      const receipt = checkout.getByTestId("order-receipt");
      await receipt.waitFor();
      await page.unroute("**/api/v1/market/order");
      check(
        sent.length === 2 &&
          sent.every((o) => o.ticker === "AUG1" && o.side === "buy" && o.amount === "1250.00") &&
          /^[0-9a-f-]{36}$/.test(sent[0].idempotency_key) &&
          sent[1].idempotency_key === sent[0].idempotency_key,
        "after a lost answer, the retry sends the same order with the same idempotency key",
      );
      check(retryStatus === 200, `the server answers the retry with the order it already filled (${retryStatus})`);
      const receiptText = await receipt.innerText();
      check(
        receiptText.includes("Order filled") && receiptText.includes("Bought 0.7752 AUG1 at $1,612.40."),
        "the receipt reads: bought 0.7752 AUG1 at $1,612.40",
      );
      await shot(page, "asset-receipt");
      await checkout.getByRole("button", { name: "Done" }).click();
      await checkout.waitFor({ state: "detached" });
      await detail.getByText("1.5504 AUG1").waitFor({ timeout: 5_000 });
      const latest = frames.findLast((m) => m.type === "vault.snapshot");
      check(
        latest?.vault.holdings.some((h) => h.ticker === "AUG1" && h.shares === "1.55040000") === true &&
          latest.vault.balance.available_cash === "13755.21000000",
        "the WebSocket brings the position (1.5504: filled once) and the cash (13,755.21)",
      );
      await page.mouse.move(0, 0);
      await shot(page, "asset-desktop-position");

      // Refusals, as the API would answer them, show their reason in the drawer.
      await page.getByTestId("asset-buy").click();
      await checkout.getByText("Available: $13,755.21").waitFor();
      check(true, "the drawer offers the cash left after both buys ($13,755.21)");
      for (const key of ["5", "0", "0"]) await checkout.getByRole("button", { name: key, exact: true }).click();
      for (const [status, codigo, reason] of [
        [400, "VALIDACION", "Enter an amount in pesos, with at most two decimals."],
        [409, "CLAVE_IDEMPOTENCIA_REUTILIZADA", "This request conflicts with a previous operation."],
        [422, "SALDO_INSUFICIENTE", "Insufficient available balance in your vault."],
        [503, "MERCADO_NO_DISPONIBLE", "The market opens once live prices are connected. No order was placed."],
      ]) {
        await page.route("**/api/v1/market/order", (route) =>
          route.request().method() === "POST" ? route.fulfill(apiRefusal(status, codigo)) : route.continue(),
        );
        expectFailure("/api/v1/market/order");
        await checkout.getByTestId("order-confirm").click();
        await checkout.getByRole("alert").filter({ hasText: reason }).waitFor();
        await page.unroute("**/api/v1/market/order");
      }
      check(true, "refused orders (400, 409, 422, 503) show their reason in the drawer");
      await checkout.getByRole("button", { name: "Close" }).click();
      await checkout.waitFor({ state: "detached" });
      check((await detail.getByText("1.5504 AUG1").count()) === 1, "a refused order leaves the position as it was");

      await page.getByTestId("asset-back").click();
      await page.waitForURL("**/dashboard");
      await goldRow.filter({ hasText: "1.5504" }).waitFor();
      await page.getByTestId("vault-total").filter({ hasText: "26,255.07" }).waitFor();
      check(vaultSockets.length === 2, "back on the Vault, the row reads 1.5504 and the total is unchanged");
      await page.mouse.move(0, 0);
      await shot(page, "vault-desktop-holding");
      await page.unroute("**/api/v1/vault");

      // A phone: the sidebar gives way to the bottom tab bar.
      await page.setViewportSize({ width: 390, height: 844 });
      const tabBar = mainNav(page);
      const box = await tabBar.boundingBox();
      check(box !== null && box.y + box.height >= 844 - 1 && box.width === 390, "phones get the bottom tab bar");
      await openTab(page, "Discover");
      await page.getByTestId("market-row").first().waitFor();
      const tabWidths = await tabBar.getByRole("link").evaluateAll((links) => links.map((l) => l.getBoundingClientRect().width));
      check(
        tabWidths.length === 5 && tabWidths.every((w) => w >= 44),
        `the tab bar fits five tabs, Discover included, each at least 44 px wide (${tabWidths.map(Math.round).join(", ")})`,
      );
      await shot(page, "discover-mobile");
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "Discover fits a phone's width: long names truncate, nothing scrolls sideways",
      );
      check(
        (await page.getByTestId("top-movers").locator("ul").evaluate((row) => row.scrollWidth > row.clientWidth)) &&
          (await page.getByTestId("collections").locator("ul").evaluate((row) => row.scrollWidth > row.clientWidth + 200)),
        "on a phone the top movers and the collections are rows that swipe sideways, inside the page",
      );
      await openTab(page, "Vault");
      await page.getByTestId("vault-total").filter({ hasText: "26,255.07" }).waitFor();
      await page.getByTestId("portfolio-line").waitFor();
      await shot(page, "vault-mobile");
      await openTab(page, "Account");
      await page.getByTestId("withdraw-open").waitFor();
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "on a phone the Account tab fits the width: the withdrawal and the account stack",
      );
      await shot(page, "account-mobile");
      // The Solvency Explorer on a fresh snapshot that holds this client's
      // positions: each one is a leaf in its asset's tree.
      const positionsCut = await freshCut(`e2e-${runId}-por2@example.mx`, password);
      const ownProof = await (
        await fetch(`${API}/api/v1/reserva/prueba`, {
          headers: { authorization: `Bearer ${await apiLogin(email, password)}` },
        })
      ).json();
      const held = ownProof.posiciones.map((x) => x.hoja.ticker);
      check(
        ownProof.corte.id === positionsCut.id && held.length > 0 && positionsCut.activos.length >= held.length,
        `the fresh snapshot has a tree per asset and this client's positions (${held.join(", ")})`,
      );
      await openTab(page, "Reserve");
      await page.getByTestId("position-row").first().waitFor();
      const listed = await page
        .getByTestId("position-row")
        .evaluateAll((rows) => rows.filter((r) => r.dataset.status === "included").map((r) => r.dataset.ticker));
      check(
        held.every((t) => listed.includes(t)),
        `the leaf auditor lists each position in the snapshot (${listed.join(", ")})`,
      );
      await page.getByTestId("verify-inclusion").click();
      await page.getByTestId("proof-verdict").and(page.locator("[data-status=verified]")).waitFor({ timeout: 15_000 });
      const tabs = page.getByTestId("trace-tab");
      check((await tabs.count()) === held.length + 1, "one proof trace per tree: the cash and each asset");
      for (const ticker of held) {
        await tabs.and(page.locator(`[data-key="${ticker}"]`)).click();
        await page.getByTestId("match-seal").and(page.locator("[data-status=match]")).waitFor();
        check(
          (await page.getByTestId("computed-root").innerText()).trim() ===
            positionsCut.activos.find((a) => a.ticker === ticker)?.merkle_root,
          `the ${ticker} position hashes up to the published ${ticker} root`,
        );
      }
      check(
        (await page.getByTestId("position-row").evaluateAll((rows) => rows.map((r) => r.innerText).join(" "))).includes(
          "Verified",
        ),
        "the verified positions are marked in the leaf auditor",
      );
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "on a phone the Solvency Explorer fits the width",
      );
      await page.waitForTimeout(500);
      await shot(page, "reserve-mobile");
      check(true, "the dashboard works on a phone-sized screen");

      // On the phone: the holding's name opens its page, and "Max" in the
      // bottom sheet sells the whole position (REST for the vault blocked again).
      await page.route("**/api/v1/vault", (route) => route.abort());
      await openTab(page, "Vault");
      const goldLink = page.getByTestId("asset-row-link").filter({ hasText: "Tokenized gold" });
      await goldLink.waitFor();
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "the Vault with a holding fits a phone's width",
      );
      await goldLink.click();
      await page.waitForURL("**/dashboard/asset/AUG1");
      await detail.getByText("1.5504 AUG1").waitFor();
      await shot(page, "asset-mobile");
      await page.getByTestId("chart-mode").getByRole("button", { name: "Candles" }).click();
      await page.getByTestId("pro-chart").and(page.locator("[data-mode=candles]")).waitFor();
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "on a phone the chart fits the width, as a line and as candles",
      );
      await shot(page, "asset-candles-mobile");
      await page.getByTestId("chart-mode").getByRole("button", { name: "Line" }).click();
      await page.getByRole("button", { name: "Sell", exact: true }).click();
      await checkout.getByTestId("order-type").getByText("Limit", { exact: true }).click();
      await checkout.getByTestId("order-price").waitFor();
      await shot(page, "checkout-limit-mobile");
      check(
        await checkout.evaluate((sheet) => sheet.scrollWidth <= sheet.clientWidth),
        "on a phone the order types and the price fit the sheet's width",
      );
      await checkout.getByTestId("order-type").getByText("Market", { exact: true }).click();
      await checkout.getByRole("button", { name: "Max" }).click();
      check(
        (await checkout.getByTestId("order-amount").inputValue()) === "2,499.86" &&
          (await checkout.getByTestId("order-summary").innerText()).includes("1.5504 AUG1"),
        "Max offers the position's whole value (2,499.86) and estimates all of it (1.5504 AUG1)",
      );
      await shot(page, "checkout-mobile");
      await checkout.getByTestId("order-confirm").click();
      await receipt.waitFor();
      check((await receipt.innerText()).includes("Sold 1.5504 AUG1 at $1,612.40."), "the sale fills the whole position");
      await checkout.getByRole("button", { name: "Done" }).click();
      await checkout.waitFor({ state: "detached" });
      await detail.getByText("Your position").waitFor({ state: "detached", timeout: 5_000 });
      check(await page.getByRole("button", { name: "Sell", exact: true }).isDisabled(), "with the position sold, Sell is disabled");
      await page.getByTestId("asset-back").click();
      await page.waitForURL("**/dashboard");
      await page.getByTestId("asset-list-empty").waitFor();
      await page.getByTestId("vault-total").filter({ hasText: "26,255.07" }).waitFor();
      await page.unroute("**/api/v1/vault");
      check(vaultSockets.length === 2, "the sale empties the asset list live; the whole loop ran on one socket");

      // The ledger lists each order's cash leg: the first pass's STSLA buy and
      // sale, its two savings plans' first purchases and their sales, then this
      // pass's two gold buys and the sale.
      await openTab(page, "Account");
      await page.getByText("Market sale", { exact: true }).nth(3).waitFor();
      check(
        (await page.getByText("Market buy", { exact: true }).count()) === 5 &&
          (await page.getByText("Market sale", { exact: true }).count()) === 4,
        "the ledger lists five market buys (two of them a savings plan's) and four market sales",
      );
      // A limit buy from another device: it waits below the price with its
      // cash held, and cancelling it releases the cash. Both legs reach this
      // tab live (after the holds of the other pass's orders, if it ran first).
      const holdRows = page.getByText("Held for order", { exact: true });
      const releaseRows = page.getByText("Order hold released", { exact: true });
      const [holdsBefore, releasesBefore] = [await holdRows.count(), await releaseRows.count()];
      const limitBuy = await apiOrder(otherDevice, {
        ticker: "AUG1",
        side: "buy",
        amount: "100.00",
        order_type: "limit",
        limit_price: "1500.0000",
      });
      check(
        limitBuy.status === 201 && limitBuy.receipt.status === "pending" && limitBuy.receipt.held_cash === "100.00000000",
        `a limit buy of 100.00 at 1,500 waits with its cash held (${limitBuy.status} ${limitBuy.receipt.status})`,
      );
      await page
        .getByTestId("vault-held-for-orders")
        .filter({ hasText: "100.00 MXN held for open orders" })
        .waitFor({ timeout: 5_000 });
      await holdRows.nth(holdsBefore).waitFor({ timeout: 5_000 });
      check(true, "the Account tab shows the cash held for the order, and the hold in the ledger");

      // Withdraw, while the limit buy holds 100.00: the off-ramp, by SPEI to the linked account in
      // the client's own name (in demo mode, BBVA México ending in 1234). Only the available cash
      // can leave (never what open orders hold), and it shows as processing. On a desktop
      // first: this pass is on a phone since its tab bar checks, and goes back to it after.
      await page.setViewportSize({ width: 1440, height: 1000 });
      const withdrawDrawer = page.getByTestId("withdrawal-drawer");
      const withdrawOpen = page.getByTestId("withdraw-open");
      // The holder is the verified identity's name (kyc.clientes), in capitals as a bank keeps it.
      const holder = [identity.profile.nombres, identity.profile.apellido_paterno, identity.profile.apellido_materno]
        .filter(Boolean)
        .join(" ")
        .toUpperCase();
      await withdrawOpen.click();
      const accountOption = withdrawDrawer.getByTestId("withdraw-account");
      await accountOption.waitFor();
      check(
        (await accountOption.count()) === 1 &&
          (await accountOption.getAttribute("data-checked")) === "true" &&
          (await accountOption.innerText()).includes("BBVA México") &&
          /in your name/i.test(await accountOption.innerText()) &&
          (await withdrawDrawer.getByTestId("withdraw-account-clabe").innerText()) === "•••• 1234" &&
          (await withdrawDrawer.getByTestId("withdraw-account-holder").innerText()) === holder,
        `Withdraw starts at the linked account, already selected: BBVA México •••• 1234, in the client's verified name (${holder})`,
      );
      await page.mouse.move(0, 0);
      await shot(page, "withdraw-account-desktop", { fullPage: false });
      const withdrawContinue = withdrawDrawer.getByTestId("withdraw-continue");
      await withdrawContinue.click();
      const withdrawAmount = withdrawDrawer.getByTestId("withdraw-amount");
      await withdrawAmount.waitFor();
      check(
        (await withdrawDrawer.getByTestId("withdraw-available").innerText()) === "$16,155.07" &&
          (await withdrawDrawer.getByTestId("withdraw-held").innerText()).startsWith("$100.00 held by your open orders") &&
          !(await withdrawContinue.isEnabled()) &&
          (await withdrawAmount.evaluate((el) => el === document.activeElement)),
        "the amount step offers only the available 16,155.07 (the 100.00 the limit buy holds stays), takes the keyboard's focus, and needs an amount",
      );
      await withdrawDrawer.getByTestId("withdraw-max").click();
      check((await withdrawAmount.inputValue()) === "16,155.07", "Max enters all the available cash, and nothing held");
      await withdrawAmount.fill("16155.08");
      check(
        (await withdrawDrawer.getByTestId("withdraw-amount-hint").innerText()).includes("More than your available cash") &&
          !(await withdrawContinue.isEnabled()),
        "one cent more than the available cash cannot go on",
      );
      await withdrawAmount.fill("");
      for (const key of ["1", "2", "5", "0", "Decimal point", "5"]) {
        await withdrawDrawer.getByRole("button", { name: key, exact: true }).click();
      }
      check((await withdrawAmount.inputValue()) === "1,250.5", "the numpad types 1,250.5");
      await withdrawContinue.click();
      const review = withdrawDrawer.getByTestId("withdraw-step-review");
      await review.waitFor();
      const withdrawSummary = await withdrawDrawer.getByTestId("withdraw-summary").innerText();
      check(
        (await withdrawDrawer.getByTestId("withdraw-review-amount").innerText()).replace(/\s+/g, "") === "$1,250.50MXN" &&
          withdrawSummary.includes("BBVA México •••• 1234") &&
          withdrawSummary.includes(holder) &&
          withdrawSummary.includes("$0.00") &&
          (await withdrawDrawer.getByTestId("withdraw-after").innerText()).includes("$14,904.57"),
        "Review: 1,250.50 to BBVA México •••• 1234 in the client's name, no fee, 14,904.57 left",
      );
      const confirmWithdrawal = withdrawDrawer.getByTestId("withdraw-confirm");
      await page.mouse.move(0, 0);
      check(
        (await confirmWithdrawal.evaluate((el) => getComputedStyle(el).backgroundColor)) === "rgb(234, 179, 8)" &&
          (await confirmWithdrawal.evaluate((el) => getComputedStyle(el).color)) === "rgb(0, 0, 0)" &&
          /confirm withdrawal/i.test(await confirmWithdrawal.innerText()),
        "Confirm withdrawal is the stark action: black on Synthetic Capital Yellow",
      );
      await shot(page, "withdraw-review-desktop", { fullPage: false });
      // Money leaving needs a fresh check (step-up, roadmap item 22): this session has none, so the
      // server sends nothing (403) and "Confirm it's you" opens above the drawer, naming the withdrawal.
      expectFailure("/api/v1/wealth/withdraw");
      await confirmWithdrawal.click();
      const stepUp = page.getByTestId("step-up-modal");
      await stepUp.and(page.locator("[data-method=password]")).waitFor();
      const stepUpPassword = stepUp.getByTestId("step-up-password");
      await stepUpPassword.waitFor();
      const waiting = await stepUp.getByTestId("step-up-action").innerText();
      check(
        waiting.includes("Withdraw $1,250.50") &&
          waiting.includes("To BBVA México •••• 1234, by SPEI") &&
          (await withdrawDrawer.isVisible()) &&
          (await stepUpPassword.evaluate((el) => el === document.activeElement)) &&
          !(await stepUp.getByTestId("step-up-submit").isEnabled()),
        "Confirm withdrawal first asks to confirm it's you: the withdrawal waits behind, named, and the password field has the focus",
      );
      check(
        (await settledStyle(stepUp, "borderTopColor")) === "rgb(234, 179, 8)" &&
          (await stepUp.evaluate((el) => getComputedStyle(el).borderRadius)) === "0px" &&
          (await settledStyle(stepUp.getByTestId("step-up-submit"), "backgroundColor")) === "rgb(234, 179, 8)",
        "the check is square, under a gold rule, with one gold action",
      );
      await shot(page, "step-up-withdraw-desktop", { fullPage: false });
      // Cancel: nothing is sent, the drawer says so, and Confirm asks again (the same withdrawal, the same key).
      await stepUp.getByTestId("step-up-cancel").click();
      await stepUp.waitFor({ state: "detached" });
      await withdrawDrawer.getByRole("alert").filter({ hasText: "Not confirmed: nothing was sent." }).waitFor();
      check(
        (await withdrawDrawer.getByTestId("withdraw-step-review").isVisible()) && (await confirmWithdrawal.isEnabled()),
        "Cancel closes the check: nothing was sent, the drawer says so and keeps the review to confirm again",
      );
      expectFailure("/api/v1/wealth/withdraw");
      await confirmWithdrawal.click();
      await stepUpPassword.waitFor();
      // A wrong password: refused and counted toward the sign-in lockout, and the screen says how many tries are left.
      expectFailure("/api/v1/auth/step-up");
      await stepUpPassword.fill("not-my-password-1926");
      await stepUp.getByTestId("step-up-submit").click();
      await stepUp.getByTestId("step-up-error").waitFor();
      check(
        (await stepUp.getByTestId("step-up-error").innerText()).includes("That password is not correct.") &&
          (await stepUp.getByTestId("step-up-attempts").innerText()) ===
            "4 attempts left before your account locks for 15 minutes." &&
          (await stepUpPassword.inputValue()) === "" &&
          (await stepUpPassword.evaluate((el) => el === document.activeElement)),
        "a wrong password is refused: 4 tries left before the lockout, the field cleared and focused again",
      );
      await shot(page, "step-up-refused-desktop", { fullPage: false });
      await stepUpPassword.fill(password);
      await stepUp.getByTestId("step-up-submit").click();
      await stepUp.waitFor({ state: "detached" });
      check(true, "the right password closes the check, and the same withdrawal goes on by itself");
      const withdrawReceipt = withdrawDrawer.getByTestId("withdraw-receipt");
      await withdrawReceipt.waitFor();
      const trackingKey = await withdrawDrawer.getByTestId("withdraw-tracking-key").locator("dd").innerText();
      check(
        (await withdrawReceipt.getAttribute("data-status")) === "processing" &&
          (await withdrawReceipt.innerText()).includes("$1,250.50 is on its way to BBVA México •••• 1234.") &&
          /^[A-Z0-9]{10,30}$/.test(trackingKey),
        `the receipt says processing, with the SPEI tracking key (${trackingKey})`,
      );
      // The vault's socket brings the new balance: the amount left the available cash at once.
      await page.getByTestId("vault-available").filter({ hasText: "14,904.57" }).waitFor();
      check(true, "the withdrawal leaves the available cash at once (14,904.57), pushed by the vault's socket");
      await shot(page, "withdraw-receipt-desktop", { fullPage: false });
      await withdrawDrawer.getByTestId("withdraw-done").click();
      await withdrawDrawer.waitFor({ state: "detached" });
      check(
        await withdrawOpen.evaluate((el) => el === document.activeElement),
        "Done closes the drawer and hands the focus back to Withdraw",
      );
      await page.getByRole("cell", { name: "Withdrawal" }).first().waitFor();
      check(true, "the ledger lists the withdrawal");

      // The SPEI tracker (roadmap item 17, migrations 0025 and 0026): every transfer in and out, its
      // settlement steps, its tracking key, its Banxico CEP, and the clarification a client opens on one.
      // Only links inside the app from here on: the vault keeps its one socket.
      const TRACKER_TIP_OFF =
        /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/i;
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
      const ownClabe = sql(
        `SELECT c.clabe FROM ifpe.cuentas c JOIN kyc.clientes k ON k.id = c.cliente_id WHERE k.email = '${email}'`,
      ).trim();
      const withdrawalId = sql(`SELECT id FROM ifpe.spei_outbound WHERE clave_rastreo = '${trackingKey}'`).trim();
      // A SPEI from BBVA through the provider's signed webhook: a real one, with a CEP at Banxico.
      const operationDay = todayInMexicoCity();
      const depositKey = `BBVA${runId}`;
      const availableBefore = (await page.getByTestId("vault-available").innerText()).replace(/[^0-9.]/g, "");
      const credited = await speiWebhook("inbound", {
        fechaOperacion: operationDay.replaceAll("-", ""),
        institucionOrdenante: "40012",
        claveRastreo: depositKey,
        monto: 2500,
        nombreOrdenante: "JUAN PEREZ LOPEZ",
        cuentaOrdenante: "012180009876543210",
        cuentaBeneficiario: ownClabe,
        conceptoPago: "Ahorro noviembre",
        referenciaNumerica: 1125,
        tipoPago: 1,
      });
      check(
        credited.status === 200 && (await credited.json()).mensaje === "confirmar",
        "a SPEI from BBVA, signed by the provider, is credited to the client's CLABE",
      );
      await page
        .getByTestId("vault-available")
        .filter({ hasText: formatAmount(toUnits(availableBefore) + toUnits("2500")) })
        .waitFor();
      // In the Account ledger, every SPEI movement links to its transfer.
      const withdrawalRow = page.getByRole("row").filter({ hasText: "Withdrawal" }).first();
      const trackWithdrawal = withdrawalRow.getByTestId("ledger-track");
      await trackWithdrawal.waitFor();
      check(
        (await page.getByTestId("ledger-track").count()) >= 2 &&
          (await trackWithdrawal.getAttribute("href")).startsWith("/dashboard/transfers?transfer="),
        "in the Account ledger the SPEI movements (the new deposit, the withdrawal) carry a Track link",
      );
      await trackWithdrawal.click();
      await page.waitForURL(/\/dashboard\/transfers\?transfer=[0-9a-f-]{36}$/);
      const inspector = page.getByTestId("transfer-inspector");
      await inspector.and(page.locator("[data-status=ready]")).waitFor();
      const steps = () =>
        inspector
          .getByTestId("timeline-step")
          .evaluateAll((all) => all.map((s) => `${s.dataset.step}:${s.dataset.state}`).join(" "));
      check(
        (await inspector.getAttribute("data-transfer-id")) === withdrawalId &&
          (await inspector.getByTestId("inspector-title").innerText()) === "Withdrawal to BBVA México •••• 1234" &&
          (await inspector.getByTestId("inspector-tracking-key").innerText()) === trackingKey &&
          (await inspector.getByTestId("transfer-status").getAttribute("data-status")) === "pending" &&
          (await steps()) === "initiated:done sent:current settled:upcoming" &&
          (await inspector.getByTestId("cep-notice").innerText()) ===
            "Banxico issues the CEP once the transfer settles." &&
          (await mainNav(page).getByRole("link", { name: "Transfers", exact: true }).getAttribute("aria-current")) ===
            "page",
        "Track opens the withdrawal in the inspector: Processing, its tracking key, waiting to be sent to Banxico via STP, no CEP yet",
      );
      await inspector.getByTestId("copy-tracking-key").click();
      await inspector.getByTestId("copy-tracking-key").and(page.locator("[data-copied=true]")).waitFor();
      check(
        (await page.evaluate(() => navigator.clipboard.readText())) === trackingKey,
        "one tap copies the clave de rastreo",
      );
      await shot(page, "transfer-inspector-desktop", { fullPage: false });

      // Report a delay: the reasons that fit a withdrawal on its way; "Something else" asks what happened.
      await inspector.getByTestId("clarification-start").click();
      const clarificationForm = inspector.getByTestId("clarification-form");
      await clarificationForm.waitFor();
      check(
        (await clarificationForm
          .getByTestId("clarification-reason")
          .evaluateAll((all) => all.map((r) => r.dataset.reason).join(" "))) === "delayed other" &&
          (await clarificationForm.locator("input[value=delayed]").isChecked()),
        "Report a delay opens the clarification form: taking too long (chosen) or something else",
      );
      await clarificationForm.getByTestId("clarification-reason").and(page.locator("[data-reason=other]")).click();
      await clarificationForm.getByTestId("clarification-submit").click();
      await clarificationForm.getByText("Tell us what happened, in at least 10 characters.").waitFor();
      check(true, "Something else needs ten characters of description before anything is sent");
      await clarificationForm.getByTestId("clarification-reason").and(page.locator("[data-reason=delayed]")).click();
      await clarificationForm.getByTestId("clarification-description").fill("My bank still doesn't show it.");
      await shot(page, "transfer-clarification-form-desktop", { fullPage: false });
      await clarificationForm.getByTestId("clarification-submit").click();
      const openedNotice = inspector.getByTestId("clarification-opened");
      await openedNotice.waitFor();
      const caseNumber = Number(/#(\d+)/.exec(await openedNotice.innerText())?.[1]);
      check(
        caseNumber === 1 && flat(await openedNotice.innerText()).startsWith("Clarification #1 opened"),
        "the clarification opens as case #1",
      );
      const again = await fetch(`${API}/api/v1/wealth/spei/disputes`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${otherDevice}` },
        body: JSON.stringify({
          transfer_id: withdrawalId,
          direction: "outgoing",
          reason: "other",
          description: "Asking again from another device.",
          idempotency_key: crypto.randomUUID(),
        }),
      });
      check(
        again.status === 409 && (await again.json()).error.codigo === "ACLARACION_ACTIVA",
        "a second clarification on the same transfer is refused while the first is open (409)",
      );
      await page.keyboard.press("Escape");
      await inspector.waitFor({ state: "detached" });
      const withdrawalListed = page
        .getByTestId("transfer-row")
        .and(page.locator(`[data-transfer-id="${withdrawalId}"]`));
      check(
        new URL(page.url()).pathname === "/dashboard/transfers" &&
          new URL(page.url()).search === "" &&
          flat(await withdrawalListed.getByTestId("transfer-clarification").innerText()).includes("#1") &&
          (await page.getByTestId("transfers-tabs").innerText()).toUpperCase().includes("CLARIFICATIONS · 1"),
        "Escape closes the inspector; the withdrawal's row shows clarification #1, and the tab counts one open",
      );

      // The deposit from BBVA: settled, and its CEP is ready to look up at Banxico.
      const depositListed = page.getByTestId("transfer-row").filter({ hasText: "JUAN PEREZ LOPEZ" });
      check(
        (await page.getByTestId("transfer-row").first().getAttribute("data-transfer-id")) ===
          (await depositListed.getAttribute("data-transfer-id")) &&
          (await depositListed.getAttribute("data-status")) === "settled",
        "the list starts with the newest transfer: the deposit, settled",
      );
      await shot(page, "transfers-desktop");
      await depositListed.click();
      await inspector.and(page.locator("[data-status=ready]")).waitFor();
      const cep = inspector.getByTestId("cep-inspector");
      const cepLink = cep.getByTestId("cep-link");
      const cepFields = flat(await cep.getByTestId("cep-fields").innerText());
      check(
        (await inspector.getByTestId("inspector-title").innerText()) === "Deposit from JUAN PEREZ LOPEZ" &&
          (await steps()) === "initiated:done sent:done settled:done" &&
          (await cep.getAttribute("data-available")) === "true" &&
          (await cepLink.getAttribute("href")) === "https://www.banxico.org.mx/cep/" &&
          (await cepLink.getAttribute("target")) === "_blank" &&
          (await cepLink.getAttribute("rel")) === "noopener noreferrer" &&
          [depositKey, "BBVA México (012)", `Synthetic Capital (${ownClabe.slice(0, 3)})`, ownClabe, "$2,500.00"].every(
            (part) => cepFields.includes(part),
          ),
        "the deposit's CEP inspector lists what Banxico asks for, and Verify on Banxico opens Banxico's own page",
      );
      await cep.getByTestId("copy-cep").click();
      await cep.getByTestId("copy-cep").and(page.locator("[data-copied=true]")).waitFor();
      const cepCopied = await page.evaluate(() => navigator.clipboard.readText());
      const cepExpected = [
        `Operation date: ${operationDay}`,
        `Tracking key: ${depositKey}`,
        "Sender: BBVA México (012)",
        `Receiver: Synthetic Capital (${ownClabe.slice(0, 3)})`,
        `Beneficiary account: ${ownClabe}`,
        "Amount: 2500.00 MXN",
      ].join("\n");
      check(
        cepCopied === cepExpected,
        `Copy details puts the CEP's fields on the clipboard, the amount to the cent${cepCopied === cepExpected ? "" : ` (got ${JSON.stringify(cepCopied)})`}`,
      );
      await cep.scrollIntoViewIfNeeded();
      await shot(page, "transfer-cep-desktop", { fullPage: false });
      check(!TRACKER_TIP_OFF.test(await inspector.innerText()), "the inspector never tips anything off");
      await page.keyboard.press("Escape");
      await inspector.waitFor({ state: "detached" });

      // STP settles the withdrawal: no money moves, yet the vault announces it (0026) and the row turns Settled.
      const settled = await speiWebhook("estado", {
        claveRastreo: trackingKey,
        estado: "LIQUIDADA",
        fechaOperacion: operationDay.replaceAll("-", ""),
      });
      check(settled.status === 200, "the provider reports the withdrawal settled (signed webhook)");
      await withdrawalListed.and(page.locator("[data-status=settled]")).waitFor();
      await withdrawalListed.click();
      await inspector.and(page.locator("[data-status=ready]")).waitFor();
      check(
        (await steps()) === "initiated:done sent:done settled:done" &&
          (await cep.getAttribute("data-available")) === "false" &&
          (await cep.getByTestId("cep-notice").innerText()).startsWith(
            "A simulated transfer: Banxico has no CEP for it.",
          ) &&
          (await cep.getByTestId("cep-link").count()) === 0 &&
          flat(await inspector.getByTestId("clarification-active").innerText()).includes("Clarification #1") &&
          (await inspector.getByTestId("clarification-start").count()) === 0,
        "live: the withdrawal settled (no CEP for the demo's simulated gateway), and case #1 stays open on it",
      );
      await page.keyboard.press("Escape");
      await inspector.waitFor({ state: "detached" });

      // Our team reviews and resolves it: the client sees each step and the note. The operations console
      // (e2e/aml.mjs drives it) does this as the SPEI operator's role, naming the operator for the staff trail
      // (migration 0032); the test does the same in SQL, so that it does not enroll the operator's authenticator.
      const clarificationId = sql(
        `SELECT a.id FROM ifpe.aclaraciones_spei a JOIN kyc.clientes k ON k.id = a.cliente_id WHERE k.email = '${email}' AND a.numero = 1`,
      ).trim();
      const asOperator = (statement) =>
        sql(
          `SELECT set_config('sc.operador_id', c.cliente_id::text, true) FROM kyc.credenciales c JOIN kyc.clientes k ON k.id = c.cliente_id WHERE c.rol = 'OPERADOR' AND k.email = 'operador@synthetic.mx'; SET ROLE sc_spei; ${statement}`,
        );
      const resolution = "The receiving bank confirmed the credit to your account. No further action is needed.";
      asOperator(`UPDATE ifpe.aclaraciones_spei SET estado = 'EN_REVISION' WHERE id = '${clarificationId}'`);
      await withdrawalListed.getByTestId("clarification-status").and(page.locator("[data-status=in_review]")).waitFor();
      // With a text compliance approved (migration 0040): free text would wait for a second operator.
      sql(
        `INSERT INTO ifpe.plantillas_nota (codigo, texto, aprobada_por) SELECT 'SMOKE_CREDIT_CONFIRMED', '${resolution}', cliente_id FROM kyc.credenciales WHERE rol = 'CUMPLIMIENTO' ORDER BY cliente_id LIMIT 1 ON CONFLICT DO NOTHING`,
      );
      asOperator(
        `UPDATE ifpe.aclaraciones_spei SET estado = 'RESUELTA', plantilla_nota = 'SMOKE_CREDIT_CONFIRMED', nota_resolucion = '${resolution}' WHERE id = '${clarificationId}'`,
      );
      await withdrawalListed.getByTestId("clarification-status").and(page.locator("[data-status=resolved]")).waitFor();
      check(true, "the row follows the clarification live: in review, then resolved");
      await page.getByTestId("transfers-tabs").getByText("Clarifications", { exact: true }).click();
      await page.waitForURL("**/dashboard/transfers?tab=clarifications");
      const caseCard = page.getByTestId("clarification").and(page.locator("[data-number='1']"));
      await caseCard.waitFor();
      check(
        (await caseCard.getAttribute("data-status")) === "resolved" &&
          (await caseCard.getByTestId("clarification-note").innerText()).includes(resolution) &&
          flat(await caseCard.getByTestId("clarification-history").innerText()).match(
            /^Opened .+ In review .+ Resolved /,
          ) !== null &&
          (await caseCard.getByTestId("clarification-reason-label").innerText()) === "It's taking too long" &&
          flat(await page.getByTestId("clarifications-count").innerText()) === "None open right now",
        "Clarifications: case #1 resolved, with the team's note and its history (opened, in review, resolved)",
      );
      check(
        !TRACKER_TIP_OFF.test(await page.getByTestId("transfers-page").innerText()),
        "the clarifications never tip anything off",
      );
      await shot(page, "transfers-clarifications-desktop");
      // "View transfer" opens the case's transfer in the inspector.
      await caseCard.getByTestId("clarification-open-transfer").click();
      await inspector.and(page.locator("[data-status=ready]")).waitFor();
      check(
        (await inspector.getAttribute("data-transfer-id")) === withdrawalId &&
          (await inspector.getByTestId("clarification-closed").innerText()).includes("Clarification #1"),
        "View transfer opens the withdrawal, which says its clarification was resolved",
      );
      await page.keyboard.press("Escape");
      await inspector.waitFor({ state: "detached" });

      // A deposit that never arrived (risk 46, migration 0040): what the sender's receipt says, checked before
      // it is sent; it is not in the account, so a claim opens, and the same deposit cannot be claimed twice.
      await mainNav(page).getByRole("link", { name: "Transfers", exact: true }).click();
      await page.getByTestId("deposit-claims-link").click();
      await page.waitForURL("**/dashboard/transfers/deposit-claims");
      await page.getByText("You have no claims.").waitFor();
      await page.getByTestId("deposit-claim-submit").click();
      check(
        (await page.getByTestId("deposit-claims-page").locator("[aria-invalid=true]").count()) === 4,
        "the claim says what is missing before it is sent",
      );
      await page.getByLabel("Tracking key (clave de rastreo)").fill("perdidosmoke");
      await page.getByLabel("Amount (MXN)").fill("1,250.50");
      await page.getByLabel("Sent on").fill(new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10));
      await page.getByLabel("Sending bank").fill("012");
      await page.getByTestId("deposit-claim-submit").click();
      await page.getByTestId("deposit-claim-opened").waitFor();
      const claimRow = page.locator("[data-testid=deposit-claim][data-status=open]");
      await claimRow.waitFor();
      check(
        flat(await claimRow.innerText()).includes("#1 · $1,250.50 MXN") &&
          (await claimRow.innerText()).includes("PERDIDOSMOKE") &&
          !TRACKER_TIP_OFF.test(await page.getByTestId("deposit-claims-page").innerText()),
        "the claim opens as #1 with the receipt's details, and nothing on the page tips anything off",
      );
      await shot(page, "deposit-claims-desktop");

      // Every step is in the client's security log, the institution's ones without a device or an IP.
      await mainNav(page).getByRole("link", { name: "Security", exact: true }).click();
      await page.waitForURL("**/dashboard/security");
      const caseEvents = page.getByTestId("security-event").filter({ hasText: "Case #1" });
      await caseEvents.nth(2).waitFor();
      check(
        JSON.stringify(await caseEvents.getByTestId("security-event-title").allInnerTexts()) ===
          JSON.stringify(["SPEI clarification resolved", "SPEI clarification in review", "SPEI clarification opened"]),
        "the security log lists the clarification's steps, newest first",
      );

      // On a phone: Transfers gold in the account pages' strip (eight links, two by two), the list fits,
      // and the inspector is a sheet along the bottom.
      await mainNav(page).getByRole("link", { name: "Transfers", exact: true }).click();
      await page.waitForURL("**/dashboard/transfers");
      await page.getByTestId("transfer-row").first().waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      const strip = page.getByRole("navigation", { name: "Account pages" });
      const transfersLink = strip.getByRole("link", { name: "Transfers" });
      await transfersLink.waitFor();
      const stripBox = await strip.boundingBox();
      const profileBox = await strip.getByRole("link", { name: "Investor profile" }).boundingBox();
      const securityBox = await strip.getByRole("link", { name: "Security" }).boundingBox();
      const lastBox = await strip.getByRole("link", { name: "Notifications" }).boundingBox();
      check(
        JSON.stringify(await strip.getByRole("link").allInnerTexts()) ===
          JSON.stringify([
            "Transfers",
            "Documents",
            "Agreements",
            "Taxes",
            "Beneficiaries",
            "Investor profile",
            "Security",
            "Notifications",
          ]) &&
          (await settledStyle(transfersLink, "backgroundColor")) === "rgb(234, 179, 8)" &&
          stripBox !== null &&
          lastBox !== null &&
          securityBox !== null &&
          profileBox !== null &&
          securityBox.y > profileBox.y + 2 &&
          Math.abs(lastBox.y - securityBox.y) <= 2 &&
          Math.abs(securityBox.width + lastBox.width - (stripBox.width - 1)) <= 2 &&
          (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
        "on a phone the account pages' strip has Transfers gold and four full rows, Security beside Notifications on the last; the list fits",
      );
      await shot(page, "transfers-phone");
      await withdrawalListed.click();
      await inspector.and(page.locator("[data-status=ready]")).waitFor();
      // Measured once it slid in (a 200 ms transition from 24 px lower).
      await inspector.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined))));
      const sheetBox = await inspector.boundingBox();
      check(
        sheetBox !== null &&
          Math.round(sheetBox.width) === 390 &&
          Math.abs(sheetBox.y + sheetBox.height - 844) <= 1 &&
          (await inspector.evaluate((el) => el.scrollWidth <= el.clientWidth)),
        "on a phone the inspector is a sheet along the bottom, as wide as the screen",
      );
      await shot(page, "transfer-inspector-phone", { fullPage: false });
      await page.keyboard.press("Escape");
      await inspector.waitFor({ state: "detached" });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await openTab(page, "Account");
      check(vaultSockets.length === 2, "the whole tracker ran on the vault's one socket");

      // On a phone the drawer is a bottom sheet with a large numpad, as wide as the screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await withdrawOpen.scrollIntoViewIfNeeded();
      await withdrawOpen.click();
      await accountOption.waitFor();
      await withdrawContinue.click();
      await withdrawAmount.waitFor();
      // Measured until the sheet and the page behind it, just resized, have settled; a layout that
      // never does fails with what was seen.
      let fits = false;
      let seen;
      for (const deadline = Date.now() + 5_000; !fits && Date.now() < deadline; ) {
        const sheet = await withdrawDrawer.boundingBox();
        const key = await withdrawDrawer.getByRole("button", { name: "5", exact: true }).boundingBox();
        seen = {
          width: sheet?.width,
          bottom: sheet && sheet.y + sheet.height,
          key: key?.height,
          overflow: await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        };
        fits = Math.round(seen.width) === 390 && Math.abs(seen.bottom - 844) <= 1 && seen.key >= 56 && seen.overflow <= 0;
        if (!fits) await page.waitForTimeout(100);
      }
      check(
        fits,
        `on a phone Withdraw opens as a bottom sheet across the width, with numpad keys 56 px tall${fits ? "" : `: ${JSON.stringify(seen)}`}`,
      );
      await shot(page, "withdraw-amount-mobile", { fullPage: false });
      await page.keyboard.press("Escape");
      await withdrawDrawer.waitFor({ state: "detached" });
      const cancelled = await fetch(`${API}/api/v1/market/orders/${limitBuy.receipt.order_id}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${otherDevice}` },
      });
      const cancelledOrder = await cancelled.json();
      check(
        cancelled.status === 200 && cancelledOrder.status === "cancelled" && cancelledOrder.held_cash === "0.00000000",
        "cancelling the limit buy releases its cash",
      );
      await releaseRows.nth(releasesBefore).waitFor({ timeout: 5_000 });
      await page.getByTestId("vault-held-for-orders").waitFor({ state: "detached" });
      check(true, "the release reaches the ledger and nothing stays held");

      // ---------------------------------------------------------------------
      // Linked bank accounts (roadmap item 16, migration 0034): an account links
      // only in the client's own name, and the receiving bank confirms it: 1 cent
      // (MXN 0.01) by SPEI from the institution's operating account, and the
      // holder in the bank's CEP must be the client's verified name. This stack's
      // dispatcher is off, so the test plays the provider: its signed notices move
      // each verification, and the page follows live over the vault's socket.
      // ---------------------------------------------------------------------
      await page.setViewportSize({ width: 1440, height: 1000 });
      const linkToken = await pageToken(page);
      const asLinkClient = async (path) =>
        (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${linkToken}` } })).json();
      const closeStepUpWindow = () =>
        sql(`UPDATE kyc.sesiones SET step_up_valido_hasta = NULL WHERE id = '${sidOf(linkToken)}'`);
      const operationDate = operationDay.replaceAll("-", "");
      const cashBeforeLinking = (await asLinkClient("/api/v1/vault")).balance.available_cash;
      // The holder as a bank writes it: capitals, no accents.
      const holderAsBank = holder.normalize("NFD").replace(/\p{M}/gu, "");
      const verificationKey = (clabe) =>
        sql(`SELECT clave_rastreo FROM ifpe.verificaciones_clabe WHERE clabe = '${clabe}'`).trim();
      const linkedSection = page.getByTestId("linked-accounts");
      const linkedRows = linkedSection.getByTestId("linked-account");
      const linkedLimits = linkedSection.getByTestId("linked-limits");
      const linkedAdd = linkedSection.getByTestId("linked-add");
      await linkedRows.first().waitFor();
      await linkedSection.scrollIntoViewIfNeeded();
      check(
        (await linkedRows.count()) === 1 &&
          (await linkedRows.first().getAttribute("data-source")) === "demo" &&
          flat(await linkedRows.first().innerText()).includes("BBVA México") &&
          /in your name/i.test(await linkedRows.first().innerText()) &&
          (await linkedRows.first().getByTestId("linked-account-clabe").innerText()) === "•••• 1234" &&
          (await linkedRows.first().getByTestId("linked-account-holder").innerText()) === holder &&
          flat(await linkedLimits.innerText()).includes("1 of 3 accounts linked") &&
          flat(await linkedLimits.innerText()).includes("5 of 5 verifications left in 24 hours") &&
          (await linkedSection.evaluate((el) => getComputedStyle(el).borderRadius)) === "0px",
        "Account lists the linked accounts: the demo's BBVA México •••• 1234, In your name, then 1 of 3 accounts and 5 verifications left in 24 hours",
      );
      await shot(page, "linked-accounts-desktop", { fullPage: false });

      // Link a bank account: the bank is named from the first three digits as they are typed, and a
      // CLABE is checked (18 digits, Banxico's check digit) before anything is sent.
      await linkedAdd.click();
      const linkPanel = linkedSection.getByTestId("linked-add-panel");
      const clabeField = linkPanel.getByTestId("link-clabe");
      const linkBank = linkPanel.getByTestId("link-bank");
      const linkSubmit = linkPanel.getByTestId("link-submit");
      await clabeField.waitFor();
      check(
        (await focused(clabeField)) && !(await linkSubmit.isEnabled()),
        "Link a bank account opens the form, the CLABE field focused and Verify waiting for digits",
      );
      await clabeField.pressSequentially("638");
      await linkBank.filter({ hasText: "Nu México" }).waitFor();
      check(
        flat(await linkBank.innerText()) === "Nu México Banxico code 638",
        "the first three digits name the bank as they are typed: 638 is Nu México in Banxico's SPEI catalog",
      );
      await clabeField.fill("032");
      await linkBank.filter({ hasText: "Bank 032" }).waitFor();
      check(
        flat(await linkBank.innerText()) === "Bank 032 Not in our list: any bank in Mexico works",
        "a code outside the catalog still links, as Bank 032",
      );
      await clabeField.fill("638 180 00004567891 3");
      const linkProblem = linkPanel.getByTestId("link-problem");
      await linkProblem.waitFor();
      await linkSubmit.click();
      check(
        (await clabeField.inputValue()) === "638180000045678913" &&
          (await linkPanel.getByTestId("link-count").innerText()) === "18/18" &&
          (await linkProblem.innerText()).includes("the last digit doesn't match") &&
          (await clabeField.getAttribute("aria-invalid")) === "true" &&
          (await linkPanel.getByTestId("link-following").count()) === 0 &&
          (await asLinkClient("/api/v1/wealth/linked-accounts")).verifications.length === 0,
        "a pasted CLABE keeps its digits (the printed groups dropped); a wrong check digit is caught, and nothing is sent",
      );
      await shot(page, "link-clabe-invalid-desktop", { fullPage: false });

      // The vault's own CLABE, after "Confirm it's you" (the withdrawal's window is closed first, as five
      // minutes would close it): refused, and it costs no verification.
      closeStepUpWindow();
      await clabeField.fill(ownClabe);
      expectFailure("/api/v1/wealth/linked-accounts/link");
      await linkSubmit.click();
      const linkCheck = page.getByTestId("step-up-modal");
      await linkCheck.getByTestId("step-up-password").waitFor();
      const linkWaiting = flat(await linkCheck.getByTestId("step-up-action").innerText());
      check(
        linkWaiting.includes(`Link Bank ${ownClabe.slice(0, 3)} •••• ${ownClabe.slice(-4)}`) &&
          linkWaiting.includes("We send it 1 cent to confirm it's in your name"),
        `Verify first asks to confirm it's you, naming the account and the cent (${linkWaiting})`,
      );
      await linkCheck.getByTestId("step-up-password").fill(password);
      expectFailure("/api/v1/wealth/linked-accounts/link");
      await linkCheck.getByTestId("step-up-submit").click();
      await linkCheck.waitFor({ state: "detached" });
      await linkPanel.getByTestId("link-error").waitFor();
      check(
        (await linkPanel.getByTestId("link-error").innerText()) ===
          "That CLABE belongs to a Synthetic Capital account. Link an account you hold at a bank." &&
          (await asLinkClient("/api/v1/wealth/linked-accounts")).limits.attempts_left === 5,
        "the vault's own CLABE is refused once confirmed, and the refusal costs no verification",
      );

      // A Nu México account in the client's name: within the window it goes straight through. The cent
      // leaves the institution's operating account; the client's balance never moves.
      const nuClabe = "638180000045678912";
      await clabeField.fill(nuClabe);
      await linkSubmit.click();
      const following = linkPanel.getByTestId("link-following");
      await following.waitFor();
      check(
        (await following.getAttribute("data-status")) === "sending" &&
          flat(await following.innerText()).includes("Nu México •••• 8912") &&
          (await following.getByTestId("verification-badge").textContent()) === "Sending 1¢" &&
          (await following.getByTestId("link-following-message").innerText()).includes("Your balance doesn't change") &&
          (await page.getByTestId("step-up-modal").count()) === 0,
        "within the window Verify goes straight through: Nu México •••• 8912, sending 1 cent, the balance untouched",
      );
      const nuKey = verificationKey(nuClabe);
      const nuSettled = await speiWebhook("estado", {
        claveRastreo: nuKey,
        estado: "LIQUIDADA",
        fechaOperacion: operationDate,
      });
      check(nuSettled.status === 200, "the provider reports the cent settled, without the holder yet (signed webhook)");
      await following.and(page.locator("[data-status=verifying]")).waitFor();
      check(
        (await following.getByTestId("verification-badge").textContent()) === "Verifying" &&
          (await following.getByTestId("link-following-message").innerText()).includes(
            "confirming who holds the account",
          ),
        "live: the cent arrived, and the bank is confirming who holds the account",
      );
      await shot(page, "link-verifying-desktop", { fullPage: false });
      // Banxico's CEP names the holder: the client.
      const nuCep = await speiWebhook("cep", {
        claveRastreo: nuKey,
        nombreBeneficiario: holderAsBank,
        cuentaBeneficiario: nuClabe,
        monto: "0.01",
        fechaOperacion: operationDate,
      });
      check(nuCep.status === 200, "the CEP names the holder (signed webhook)");
      await following.and(page.locator("[data-status=verified]")).waitFor();
      const nuRow = linkedRows.filter({ hasText: "•••• 8912" });
      await nuRow.waitFor();
      check(
        (await following.getByTestId("verification-badge").textContent()) === "Linked" &&
          (await following.getByTestId("link-following-message").innerText()).includes(
            "confirmed the account is in your name",
          ) &&
          (await nuRow.getAttribute("data-source")) === "verified" &&
          /in your name/i.test(await nuRow.innerText()) &&
          (await nuRow.getByTestId("linked-account-holder").innerText()) === holder,
        "live: the holder is the client, so Nu México •••• 8912 is linked, In your name",
      );
      await shot(page, "link-linked-desktop", { fullPage: false });
      await linkPanel.getByTestId("link-linked-action").click();
      await linkPanel.waitFor({ state: "detached" });

      // Mercado Pago, but the bank names someone else (sharing a name with the client, as people do): not
      // linked, and the page never says whose it is.
      const otherHolder = "MARIA FERNANDA OTRA PERSONA";
      const mpClabe = "722969000123499991";
      await linkedAdd.click();
      await clabeField.fill(mpClabe);
      await linkSubmit.click();
      await following.and(page.locator("[data-status=sending]")).waitFor();
      const mpSettled = await speiWebhook("estado", {
        claveRastreo: verificationKey(mpClabe),
        estado: "LIQUIDADA",
        fechaOperacion: operationDate,
        nombreBeneficiario: otherHolder,
      });
      check(mpSettled.status === 200, "the provider reports the cent settled, with another holder (signed webhook)");
      await following.and(page.locator("[data-status=name_mismatch]")).waitFor();
      const mismatch = flat(await following.innerText());
      const listAfterMismatch = JSON.stringify(await asLinkClient("/api/v1/wealth/linked-accounts"));
      check(
        mismatch.includes("Mercado Pago •••• 9991") &&
          (await following.getByTestId("verification-badge").textContent()) === "Not in your name" &&
          mismatch.includes("not in your name, so it was not linked") &&
          !/otra persona/i.test(await page.content()) &&
          !/otra persona/i.test(listAfterMismatch) &&
          (await linkedRows.count()) === 2,
        "another holder: Mercado Pago •••• 9991 is not linked, and neither the page nor the API says whose it is",
      );
      await shot(page, "link-not-in-name-desktop", { fullPage: false });

      // Santander: the bank returns the cent (no such account), so nothing confirms it.
      await linkPanel.getByTestId("link-try-another").click();
      await clabeField.waitFor();
      check(
        (await clabeField.inputValue()) === "" && (await focused(clabeField)),
        "Try another CLABE empties the field and focuses it",
      );
      const santanderClabe = "014180655000000002";
      await clabeField.fill(santanderClabe);
      await linkSubmit.click();
      await following.and(page.locator("[data-status=sending]")).waitFor();
      const returnedCent = await speiWebhook("estado", {
        claveRastreo: verificationKey(santanderClabe),
        estado: "DEVUELTA",
        causaDevolucion: 1,
        fechaOperacion: operationDate,
      });
      check(returnedCent.status === 200, "the provider reports the cent returned (signed webhook)");
      await following.and(page.locator("[data-status=failed]")).waitFor();
      check(
        flat(await following.innerText()).includes("Santander •••• 0002") &&
          (await following.getByTestId("verification-badge").textContent()) === "Not verified" &&
          (await following.getByTestId("link-following-message").innerText()).includes(
            "couldn't confirm this account, so it was not linked",
          ),
        "the cent came back: Santander •••• 0002 is not verified, nor linked",
      );
      await linkPanel.getByTestId("link-close").click();
      await linkPanel.waitFor({ state: "detached" });
      const verificationRows = linkedSection.getByTestId("linked-verifications").getByTestId("verification-row");
      await verificationRows.nth(1).waitFor();
      check(
        JSON.stringify(
          await verificationRows.evaluateAll((rows) =>
            rows.map((r) => r.querySelector("[data-testid=verification-badge]")?.getAttribute("data-status")),
          ),
        ) === JSON.stringify(["failed", "name_mismatch"]) &&
          flat(await linkedLimits.innerText()).includes("2 of 3 accounts linked") &&
          flat(await linkedLimits.innerText()).includes("2 of 5 verifications left in 24 hours"),
        "the verifications that linked nothing stay listed with their badges, newest first; 2 of 3 accounts, 2 verifications left",
      );
      await shot(page, "linked-verifications-desktop", { fullPage: false });

      // From Withdraw: link another account and send money to it straight away.
      await withdrawOpen.click();
      await accountOption.nth(1).waitFor();
      check(
        (await accountOption.count()) === 2 &&
          flat(await accountOption.nth(1).innerText()).includes("Nu México") &&
          /in your name/i.test(await accountOption.nth(1).innerText()) &&
          (await withdrawDrawer.getByTestId("withdraw-verifications").getByTestId("verification-row").count()) === 2,
        "Withdraw lists both linked accounts In your name, and the verifications that did not link one",
      );
      await withdrawDrawer.getByTestId("withdraw-link-another").click();
      const drawerLink = withdrawDrawer.getByTestId("withdraw-step-link");
      await drawerLink.getByTestId("link-clabe").waitFor();
      check(
        (await withdrawDrawer.getAttribute("data-step")) === "link" &&
          (await withdrawDrawer.getByRole("heading", { level: 2 }).innerText()) === "Link a bank account",
        "Link another bank account opens the link step inside Withdraw",
      );
      const bbvaClabe = "012180009876543215";
      await drawerLink.getByTestId("link-clabe").fill(bbvaClabe);
      await shot(page, "withdraw-link-desktop", { fullPage: false });
      await drawerLink.getByTestId("link-submit").click();
      const drawerFollowing = drawerLink.getByTestId("link-following");
      await drawerFollowing.and(page.locator("[data-status=sending]")).waitFor();
      // The provider's status notice can carry the holder itself: settled and confirmed at once.
      const bbvaSettled = await speiWebhook("estado", {
        claveRastreo: verificationKey(bbvaClabe),
        estado: "LIQUIDADA",
        fechaOperacion: operationDate,
        nombreBeneficiario: holderAsBank,
      });
      check(
        bbvaSettled.status === 200,
        "the provider reports the cent settled with the client as holder (signed webhook)",
      );
      await drawerFollowing.and(page.locator("[data-status=verified]")).waitFor();
      await drawerLink.getByTestId("link-linked-action").click();
      await withdrawDrawer.getByTestId("withdraw-step-amount").waitFor();
      check(
        flat(await withdrawDrawer.getByTestId("withdraw-step-amount").innerText()).includes("To BBVA México •••• 3215"),
        "Withdraw to it: the withdrawal goes on to the amount, to the account just linked",
      );
      await page.keyboard.press("Escape");
      await withdrawDrawer.waitFor({ state: "detached" });

      // Three accounts: no fourth until one is unlinked.
      await linkedRows.nth(2).waitFor();
      const linkedBlock = linkedSection.getByTestId("linked-block");
      check(
        (await linkedAdd.isDisabled()) &&
          (await linkedBlock.getAttribute("data-block")) === "max_accounts" &&
          (await linkedBlock.innerText()).includes("maximum of 3 linked accounts") &&
          flat(await linkedLimits.innerText()).includes("3 of 3 accounts linked") &&
          flat(await linkedLimits.innerText()).includes("1 of 5 verifications left in 24 hours"),
        "with 3 accounts linked, Link a bank account waits, and says why: unlink one to add another",
      );

      // Unlink Nu México: asked first, then "Confirm it's you" names it (its window closed first, as
      // five minutes would). For good: linking it again takes a new cent.
      closeStepUpWindow();
      const nuAccountId = (await asLinkClient("/api/v1/wealth/linked-accounts")).accounts.find(
        (a) => a.clabe_last4 === "8912",
      ).id;
      await nuRow.getByTestId("linked-unlink").click();
      const unlinkConfirm = nuRow.getByTestId("linked-unlink-confirm");
      await unlinkConfirm.waitFor();
      check(
        flat(await unlinkConfirm.innerText()).includes("Unlink Nu México •••• 8912?") &&
          flat(await unlinkConfirm.innerText()).includes("This is permanent"),
        "Unlink asks first: for good, withdrawals on their way still arrive",
      );
      await shot(page, "linked-unlink-desktop", { fullPage: false });
      expectFailure(`/api/v1/wealth/linked-accounts/${nuAccountId}/retire`);
      await unlinkConfirm.getByTestId("linked-unlink-confirm-button").click();
      const unlinkCheck = page.getByTestId("step-up-modal");
      await unlinkCheck.getByTestId("step-up-password").waitFor();
      const unlinkWaiting = flat(await unlinkCheck.getByTestId("step-up-action").innerText());
      check(
        unlinkWaiting.includes("Unlink Nu México •••• 8912") &&
          unlinkWaiting.includes("Withdrawals can no longer go to it"),
        `Unlink account asks to confirm it's you, naming the account (${unlinkWaiting})`,
      );
      await unlinkCheck.getByTestId("step-up-password").fill(password);
      await unlinkCheck.getByTestId("step-up-submit").click();
      await unlinkCheck.waitFor({ state: "detached" });
      await linkedSection.getByTestId("linked-notice").waitFor();
      await linkedRows.nth(2).waitFor({ state: "detached" });
      const linkedAfter = await asLinkClient("/api/v1/wealth/linked-accounts");
      check(
        (await linkedSection.getByTestId("linked-notice").innerText()) ===
          "Nu México •••• 8912 was unlinked. Withdrawals can no longer go to it." &&
          (await nuRow.count()) === 0 &&
          (await linkedAdd.isEnabled()) &&
          linkedAfter.accounts.map((a) => a.clabe_last4).join(",") === "1234,3215",
        "unlinked: Nu México •••• 8912 leaves the list and the API, and Link a bank account is back",
      );
      check(
        (await asLinkClient("/api/v1/vault")).balance.available_cash === cashBeforeLinking,
        "four cents sent and the client's balance never moved: each came from the institution's operating account",
      );

      // On a phone: the section fits.
      await page.setViewportSize({ width: 390, height: 844 });
      await linkedSection.scrollIntoViewIfNeeded();
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        "on a phone the linked accounts fit the width",
      );
      await shot(page, "linked-accounts-phone", { fullPage: false });
      await page.setViewportSize({ width: 1440, height: 1000 });

      // Each step is in the security log: started and unlinked from this device, the bank's answers
      // without a device or an IP.
      await mainNav(page).getByRole("link", { name: "Security", exact: true }).click();
      await page.waitForURL("**/dashboard/security");
      const bankEvents = page.getByTestId("security-event").filter({ hasText: "Bank account" });
      await bankEvents.nth(8).waitFor();
      const bankLog = await bankEvents.evaluateAll((rows) =>
        rows
          .slice(0, 9)
          .map((r) => [
            r.getAttribute("data-kind"),
            (r.innerText.match(/Ending in \d{4}/) ?? [""])[0],
            r.innerText.includes("This device"),
            r.innerText.includes("· IP"),
          ]),
      );
      check(
        isDeepStrictEqual(bankLog, [
          ["CUENTA_VINCULADA_RETIRADA", "Ending in 8912", true, true],
          ["CUENTA_VINCULADA", "Ending in 3215", false, false],
          ["CLABE_VERIFICACION_INICIADA", "Ending in 3215", true, true],
          ["CLABE_VERIFICACION_RECHAZADA", "Ending in 0002", false, false],
          ["CLABE_VERIFICACION_INICIADA", "Ending in 0002", true, true],
          ["CLABE_VERIFICACION_RECHAZADA", "Ending in 9991", false, false],
          ["CLABE_VERIFICACION_INICIADA", "Ending in 9991", true, true],
          ["CUENTA_VINCULADA", "Ending in 8912", false, false],
          ["CLABE_VERIFICACION_INICIADA", "Ending in 8912", true, true],
        ]),
        `the security log has every step, newest first: started and unlinked here, the bank's answers without a device (${JSON.stringify(bankLog)})`,
      );
      check(
        !TRACKER_TIP_OFF.test(await page.getByTestId("security-log").innerText()),
        "the security log never tips anything off",
      );
      await openTab(page, "Account");
      await page.getByTestId("linked-accounts").waitFor();
      check(
        !TRACKER_TIP_OFF.test(await page.getByTestId("linked-accounts").innerText()),
        "the linked accounts never tip anything off",
      );

      // ---------------------------------------------------------------------
      // Pesos and dollars (roadmap item 6): the live quote and its spread, a
      // conversion each way exact to the cent, the receipt, the dollars on the
      // Account page and the Vault, the ledger and the activity, and the
      // dollars' own leaf in a new Proof of Reserve cut. At the end of the
      // second pass: a round trip costs the spread, and nothing after it
      // counts the vault's pesos.
      // ---------------------------------------------------------------------
      await page.setViewportSize({ width: 1440, height: 1000 });
      const fxToken = await pageToken(page);
      const asFxClient = async (path) =>
        (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${fxToken}` } })).json();
      // The conversion's arithmetic, worked out here on its own: rates in steps of 0.0001, amounts in cents.
      const rateSteps = (s) => {
        const [whole, frac = ""] = s.split(".");
        return BigInt(whole) * 10_000n + BigInt(frac.padEnd(4, "0").slice(0, 4));
      };
      const showRate = (steps) => `${steps / 10_000n}.${String(steps % 10_000n).padStart(4, "0")}`;
      const showCents = (cents) => formatAmount(cents * 1_000_000n, 2);
      const accountUsd = page.getByTestId("account-usd");
      await accountUsd.waitFor();
      check(
        (await accountUsd.innerText()).includes("$0.00") && (await accountUsd.innerText()).includes("No dollars yet"),
        "the Account page shows the dollars beside the pesos: none yet",
      );
      const pesosBeforeFx = (await asFxClient("/api/v1/vault")).balance.available_cash;

      // The quote: mid, what a dollar costs (ask) and brings (bid), the spread a side, how long it holds.
      await page.getByTestId("account-fx-convert").click();
      const fxDrawer = page.getByTestId("fx-drawer");
      const fxQuotePanel = fxDrawer.getByTestId("fx-quote");
      await fxQuotePanel.waitFor();
      const liveQuote = await asFxClient("/api/v1/wealth/fx/quote");
      const mid = rateSteps(liveQuote.mid);
      const spreadBps = BigInt(liveQuote.spread_bps);
      const ask = (mid * (10_000n + spreadBps) + 9_999n) / 10_000n;
      const bid = (mid * (10_000n - spreadBps)) / 10_000n;
      check(
        rateSteps(liveQuote.ask) === ask &&
          rateSteps(liveQuote.bid) === bid &&
          (await fxQuotePanel.getByTestId("fx-mid").innerText()) === showRate(mid) &&
          (await fxQuotePanel.getByTestId("fx-ask").innerText()) === showRate(ask) &&
          (await fxQuotePanel.getByTestId("fx-bid").innerText()) === showRate(bid) &&
          (await fxQuotePanel.getByTestId("fx-spread").innerText()) ===
            `${(Number(spreadBps) / 100).toFixed(2)}% / side` &&
          /^Quote holds \d+s$/.test(await fxQuotePanel.getByTestId("fx-countdown").innerText()),
        `the live quote: mid ${showRate(mid)}, ${showRate(ask)} to buy a dollar and ${showRate(bid)} to sell one (${spreadBps} bps a side), and how long it holds`,
      );

      // 1,000 pesos to dollars: the credit rounded down to the cent, the spread's cost against the mid.
      const fxAmount = fxDrawer.getByTestId("fx-amount");
      const fxConfirm = fxDrawer.getByTestId("fx-confirm");
      await fxAmount.fill("99999999");
      await fxDrawer.getByTestId("fx-amount-error").filter({ hasText: "more than your available MXN" }).waitFor();
      check(await fxConfirm.isDisabled(), "more pesos than available are refused before anything is sent");
      await fxAmount.fill("1000");
      const usdBought = (100_000n * 10_000n) / ask;
      const buyCost = 100_000n * 10_000n - usdBought * mid; // in millionths of a peso
      await fxDrawer.getByTestId("fx-credit").filter({ hasText: "USD" }).waitFor();
      check(
        (await fxDrawer.getByTestId("fx-debit").innerText()) === "$1,000.00 MXN" &&
          (await fxDrawer.getByTestId("fx-credit").innerText()) === `$${showCents(usdBought)} USD` &&
          (await fxDrawer.getByTestId("fx-rate").innerText()) === `${showRate(ask)} MXN per USD` &&
          (await fxDrawer.getByTestId("fx-spread-cost").innerText()) === `${formatAmount(buyCost * 100n, 4)} MXN`,
        `1,000.00 MXN buys ${showCents(usdBought)} USD at ${showRate(ask)}, rounded down to the cent; the spread costs ${formatAmount(buyCost * 100n, 4)} MXN against the mid`,
      );
      await shot(page, "fx-drawer", { fullPage: false });
      await fxConfirm.click();
      const fxReceipt = fxDrawer.getByTestId("fx-receipt");
      await fxReceipt.waitFor();
      const pesosAfterBuy = toUnits(pesosBeforeFx) - toUnits("1000");
      check(
        (await fxReceipt.getByTestId("fx-receipt-debit").innerText()) === "$1,000.00 MXN" &&
          (await fxReceipt.getByTestId("fx-receipt-credit").innerText()) === `$${showCents(usdBought)} USD` &&
          (await fxReceipt.getByTestId("fx-receipt-rate").innerText()) === `${showRate(ask)} MXN per USD` &&
          (await fxReceipt.getByTestId("fx-receipt-spread").innerText()) === `${formatAmount(buyCost * 100n, 4)} MXN` &&
          (await fxReceipt.getByTestId("fx-receipt-usd").innerText()) === `$${showCents(usdBought)} USD` &&
          (await fxReceipt.getByTestId("fx-receipt-mxn").innerText()) === `$${formatAmount(pesosAfterBuy, 2)} MXN`,
        "the receipt at once: what left and arrived, the rate, the spread's cost and both balances now",
      );
      await shot(page, "fx-receipt", { fullPage: false });
      const toDollars = await fxReceipt.getAttribute("data-conversion");
      const vaultAfterBuy = (await asFxClient("/api/v1/vault")).balance;
      check(
        toUnits(vaultAfterBuy.usd_cash) === usdBought * 1_000_000n &&
          toUnits(vaultAfterBuy.available_cash) === pesosAfterBuy &&
          toUnits(vaultAfterBuy.usd_cash_mxn) === usdBought * mid * 100n,
        `the vault holds ${showCents(usdBought)} USD, worth ${formatMoney(vaultAfterBuy.usd_cash_mxn)} MXN at the mid, and 1,000.00 MXN less`,
      );
      await fxDrawer.getByTestId("fx-done").click();
      await fxDrawer.waitFor({ state: "detached" });
      await accountUsd.filter({ hasText: `$${showCents(usdBought)}` }).waitFor();
      await page.getByText("Converted to USD", { exact: true }).first().waitFor();
      check(
        (await accountUsd.innerText()).includes(`≈ ${formatMoney(vaultAfterBuy.usd_cash_mxn)} MXN at the mid rate`) &&
          (await page.getByTestId("account-fx-mid").innerText()) === showRate(mid),
        "the Account page follows live: the dollars, their worth at the mid rate, and the peso side in the ledger",
      );
      await shot(page, "account-currencies");

      // And back from the Vault: 20 dollars to pesos at the bid, rounded down to the cent.
      await openTab(page, "Vault");
      const vaultUsd = page.getByTestId("vault-usd");
      await vaultUsd.filter({ hasText: showCents(usdBought) }).waitFor();
      await page.getByTestId("vault-fx-convert").click();
      await fxQuotePanel.waitFor();
      await fxDrawer.locator("[data-testid=fx-direction][data-direction=USD_TO_MXN]").click();
      await fxAmount.fill("20");
      const pesosBack = (2_000n * bid) / 10_000n;
      const sellCost = 2_000n * mid - pesosBack * 10_000n;
      await fxDrawer.getByTestId("fx-credit").filter({ hasText: "MXN" }).waitFor();
      check(
        (await fxDrawer.getByTestId("fx-debit").innerText()) === "$20.00 USD" &&
          (await fxDrawer.getByTestId("fx-credit").innerText()) === `$${showCents(pesosBack)} MXN` &&
          (await fxDrawer.getByTestId("fx-rate").innerText()) === `${showRate(bid)} MXN per USD` &&
          (await fxDrawer.getByTestId("fx-spread-cost").innerText()) === `${formatAmount(sellCost * 100n, 4)} MXN`,
        `20.00 USD bring ${showCents(pesosBack)} MXN at ${showRate(bid)}; the spread costs ${formatAmount(sellCost * 100n, 4)} MXN`,
      );
      await fxConfirm.click();
      await fxReceipt.waitFor();
      const usdLeft = usdBought - 2_000n;
      check(
        (await fxReceipt.getAttribute("data-conversion")) !== toDollars &&
          (await fxReceipt.getByTestId("fx-receipt-credit").innerText()) === `$${showCents(pesosBack)} MXN` &&
          (await fxReceipt.getByTestId("fx-receipt-usd").innerText()) === `$${showCents(usdLeft)} USD` &&
          (await fxReceipt.getByTestId("fx-receipt-mxn").innerText()) ===
            `$${formatAmount(pesosAfterBuy + pesosBack * 1_000_000n, 2)} MXN`,
        `a second conversion of its own: ${showCents(usdLeft)} USD left, ${showCents(pesosBack)} MXN back`,
      );
      await fxDrawer.getByTestId("fx-done").click();
      await fxDrawer.waitFor({ state: "detached" });
      await vaultUsd.filter({ hasText: showCents(usdLeft) }).waitFor();
      check(true, `the Vault's dollars follow live: ${showCents(usdLeft)} USD`);

      // Max sells every dollar there is, rounded to the cent (and nothing is sent until Convert).
      await page.getByTestId("vault-fx-convert").click();
      await fxQuotePanel.waitFor();
      await fxDrawer.locator("[data-testid=fx-direction][data-direction=USD_TO_MXN]").click();
      await fxDrawer.getByTestId("fx-max").click();
      check(
        (await fxAmount.inputValue()) === showCents(usdLeft) &&
          (await fxDrawer.getByTestId("fx-credit").innerText()) === `$${showCents((usdLeft * bid) / 10_000n)} MXN`,
        `Max fills every dollar (${showCents(usdLeft)}) and shows what it would bring`,
      );
      // On a phone the drawer is a sheet along the bottom, as wide as the screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const fxSheet = await fxDrawer.boundingBox();
      check(
        fxSheet !== null && Math.round(fxSheet.width) === 390 && Math.abs(fxSheet.y + fxSheet.height - 844) <= 1,
        "on a phone the converter is a bottom sheet across the width",
      );
      await shot(page, "fx-drawer-phone", { fullPage: false });
      await page.keyboard.press("Escape");
      await fxDrawer.waitFor({ state: "detached" });
      await page.setViewportSize({ width: 1440, height: 1000 });

      // The activity: both conversions, the pesos that moved and the dollars bought and sold.
      await page.getByTestId("vault-activity").click();
      await page.waitForURL("**/dashboard/activity");
      const fxRows = page.getByTestId("activity-row").and(page.locator("[data-kind^=FX_TO_]"));
      await fxRows.nth(1).waitFor();
      const fxEntries = (await asFxClient("/api/v1/wealth/activity?category=TRADES&limit=200")).entries.filter((e) =>
        e.kind.startsWith("FX_TO_"),
      );
      check(
        fxEntries.length === 2 &&
          fxEntries[0].kind === "FX_TO_MXN" &&
          fxEntries[1].kind === "FX_TO_USD" &&
          fxEntries[1].conversion_id === toDollars &&
          (await fxRows.nth(0).innerText()).includes(`Sold $20.00 USD at ${showRate(bid)} MXN per USD`) &&
          (await fxRows.nth(1).innerText()).includes(
            `Bought $${showCents(usdBought)} USD at ${showRate(ask)} MXN per USD`,
          ) &&
          (await fxRows.nth(0).getByTestId("activity-amount").innerText()).replace(/\s+/g, "") ===
            `+$${showCents(pesosBack)}MXN` &&
          (await fxRows.nth(1).getByTestId("activity-amount").innerText()).replace(/\s+/g, "") === "−$1,000.00MXN",
        "the activity lists both conversions: the pesos in and out, the dollars and the rate of each",
      );
      await page.getByTestId("activity-back").click();
      await page.waitForURL("**/dashboard");

      // The dollars in the Proof of Reserve: a new cut has a USD tree backed 100%, and the browser verifies
      // this client's own leaf in it.
      const usdCut = await freshCut(`e2e-${runId}-usd@example.mx`, password);
      const usdTree = (usdCut.divisas ?? []).find((d) => d.moneda === "USD");
      check(
        usdTree !== undefined &&
          usdTree.total_reserva === usdTree.total_pasivo &&
          toUnits(usdTree.total_pasivo) >= usdLeft * 1_000_000n &&
          usdTree.num_hojas >= 1,
        `the new cut has a USD tree: ${usdTree?.num_hojas} leaves, ${usdTree?.total_pasivo} USD owed, the same in custody`,
      );
      await openTab(page, "Reserve");
      const auditorUsd = page.getByTestId("auditor-usd");
      await auditorUsd.waitFor();
      check(
        (await auditorUsd.innerText()).includes(`$${showCents(usdLeft)}`),
        `the leaf auditor shows this client's ${showCents(usdLeft)} USD at the snapshot`,
      );
      await page.getByTestId("verify-inclusion").click();
      await page.getByTestId("proof-verdict").and(page.locator("[data-status=verified]")).waitFor({ timeout: 15_000 });
      await page.getByTestId("trace-tab").and(page.locator('[data-key="USD"]')).click();
      await page.getByTestId("match-seal").and(page.locator("[data-status=match]")).waitFor();
      check(
        (await page.getByTestId("computed-root").innerText()).trim() === usdTree.merkle_root,
        "the browser hashes the dollars' leaf up to the published USD root",
      );
      await shot(page, "reserve-usd");
      await openTab(page, "Account");

      // ---------------------------------------------------------------------
      // Allocated gold (migration 0036): the Vault's gold card, a buy and a
      // sale at the live quote, each exact to the microgram and the cent
      // against the test's own arithmetic, the receipts and the balances it
      // pushes; pesos paid by SPEI with gold behind "Confirm it's you" (the
      // gold it sells rounded up to the microgram, the cost basis it releases
      // at the weighted average and the result, the tracking key); the
      // client's gold leaf and the custody trust's bars in a new reserve cut,
      // verified by the browser (the inventory rehashed here too); and the
      // gold in the Tax Center and its CSV.
      // ---------------------------------------------------------------------
      await openTab(page, "Vault");
      const goldCard = page.getByTestId("gold-card");
      await goldCard.getByTestId("gold-fee").waitFor();
      // Prices in steps of 0.0001 a gram (rateSteps reads them), pesos in cents, gold in micrograms.
      const showMg = (ug) => `${formatAmount(ug * 100_000n, 3)} mg`;
      const mgText = (ug) => `${ug / 1_000n}.${String(ug % 1_000n).padStart(3, "0")}`;
      const showPrice = (steps) => formatMoney(steps * 10_000n, 4);
      // Pesos at 10^-10 (what cents x 10^8 and micrograms x price steps both are) to 10^-8 and then to the
      // cent, as the drawers show a spread's cost.
      const showCost = (tenTen) => `${formatMoney(divRoundHalfEven(tenTen, 100n))} MXN`;
      const goldTerms = await asFxClient("/api/v1/ifpe/oro/cuenta");
      const feeLabel = `${(goldTerms.custody_fee.annual_bps / 100).toFixed(2)}% a year`;
      check(
        goldTerms.account_id === null &&
          toUnits(goldTerms.balance_mg) === 0n &&
          (await goldCard.getByTestId("gold-grams").innerText()) === "0.000 g" &&
          (await goldCard.getByTestId("gold-mg").innerText()) === "0.000 mg" &&
          (await goldCard.getByTestId("gold-value-mxn").innerText()) === "$0.00" &&
          (await goldCard.getByTestId("gold-buy").isEnabled()) &&
          (await goldCard.getByTestId("gold-sell").isDisabled()) &&
          (await goldCard.getByTestId("gold-pay").isDisabled()) &&
          (await goldCard.getByTestId("gold-fee").innerText()) === feeLabel &&
          (await goldCard.getByTestId("gold-price").innerText()) ===
            `Mid ${showPrice(rateSteps(goldTerms.price.mid))} / g · buy ${showPrice(rateSteps(goldTerms.price.ask))} · sell ${showPrice(rateSteps(goldTerms.price.bid))}`,
        `the Vault's gold card: no gold yet (Sell and Pay wait for some), its price per gram and the custody fee in force (${feeLabel})`,
      );
      const goldMxnBefore = toUnits((await asFxClient("/api/v1/vault")).balance.available_cash);

      // The quote: what a gram costs (ask) and brings (bid), the mid, and how long it holds.
      await goldCard.getByTestId("gold-buy").click();
      const goldDrawer = page.getByTestId("gold-trade-drawer");
      const goldQuotePanel = goldDrawer.getByTestId("gold-quote");
      await goldQuotePanel.waitFor();
      const goldQuote = await asFxClient("/api/v1/ifpe/oro/cotizacion");
      const goldMid = rateSteps(goldQuote.mid);
      const goldSpreadBps = BigInt(goldQuote.spread_bps);
      const goldAsk = (goldMid * (10_000n + goldSpreadBps) + 9_999n) / 10_000n;
      const goldBid = (goldMid * (10_000n - goldSpreadBps)) / 10_000n;
      const goldDirection = () =>
        goldDrawer.locator("[data-testid=gold-direction][aria-pressed=true]").getAttribute("data-direction");
      check(
        goldQuote.pair === "XAU/MXN" &&
          rateSteps(goldQuote.ask) === goldAsk &&
          rateSteps(goldQuote.bid) === goldBid &&
          (await goldQuotePanel.getByTestId("gold-ask").innerText()) === showPrice(goldAsk) &&
          (await goldQuotePanel.getByTestId("gold-mid").innerText()) === showPrice(goldMid) &&
          (await goldQuotePanel.getByTestId("gold-bid").innerText()) === showPrice(goldBid) &&
          /^\d+s$/.test(await goldQuotePanel.getByTestId("gold-quote-left").innerText()) &&
          (await goldDrawer.getAttribute("data-step")) === "trade" &&
          (await goldDirection()) === "MXN_TO_GOLD",
        `the live gold quote: ${showPrice(goldAsk)} to buy a gram, ${showPrice(goldBid)} to sell one, mid ${showPrice(goldMid)} (${goldSpreadBps} bps a side), and how long it holds`,
      );

      // 1,000 pesos of gold: the milligrams rounded down to the microgram, the spread's cost against the mid.
      const goldAmount = goldDrawer.getByTestId("gold-amount");
      const goldConfirm = goldDrawer.getByTestId("gold-confirm");
      await goldAmount.fill("99999999");
      await goldDrawer.getByTestId("gold-amount-error").filter({ hasText: "more than your available MXN" }).waitFor();
      check(await goldConfirm.isDisabled(), "more pesos than available buy no gold: refused before anything is sent");
      await goldAmount.fill("1000");
      const ugBought = (100_000n * 100_000_000n) / goldAsk;
      const goldBuyCost = 100_000n * 100_000_000n - ugBought * goldMid;
      await goldDrawer.getByTestId("gold-credit").filter({ hasText: "mg" }).waitFor();
      check(
        (await goldDrawer.getByTestId("gold-credit").innerText()) === showMg(ugBought) &&
          (await goldDrawer.getByTestId("gold-spread-cost").innerText()) === showCost(goldBuyCost) &&
          (await goldConfirm.isEnabled()),
        `1,000.00 MXN buys ${showMg(ugBought)} of fine gold at ${showPrice(goldAsk)} a gram, rounded down to the microgram; the spread costs ${showCost(goldBuyCost)} against the mid`,
      );
      await shot(page, "gold-buy-drawer", { fullPage: false });
      await goldConfirm.click();
      const goldReceipt = goldDrawer.getByTestId("gold-receipt");
      await goldReceipt.waitFor();
      check(
        (await goldDrawer.getAttribute("data-step")) === "done" &&
          (await goldReceipt.getByTestId("gold-receipt-mg").innerText()) === `+${showMg(ugBought)}` &&
          (await goldReceipt.getByTestId("gold-receipt-mxn").innerText()) === "−$1,000.00 MXN" &&
          (await goldReceipt.getByTestId("gold-receipt-balance").innerText()) === showMg(ugBought),
        "the receipt at once: the gold allocated, the pesos paid and the gold held now",
      );
      // The gold at the mid, rounded down to the cent, as the vault values it.
      const goldValueCents = (ug) => (ug * goldMid) / 100_000_000n;
      const vaultWithGold = (await asFxClient("/api/v1/vault")).balance;
      check(
        toUnits(vaultWithGold.gold_mg) === ugBought * 100_000n &&
          toUnits(vaultWithGold.gold_mxn) === goldValueCents(ugBought) * 1_000_000n &&
          rateSteps(vaultWithGold.gold_price_per_gram) === goldMid &&
          toUnits(vaultWithGold.available_cash) === goldMxnBefore - 100_000n * 1_000_000n,
        `the vault holds ${showMg(ugBought)} of gold, worth ${formatMoney(vaultWithGold.gold_mxn)} MXN at the mid, and 1,000.00 MXN less cash`,
      );
      await goldDrawer.getByTestId("gold-done").click();
      await goldDrawer.waitFor({ state: "detached" });
      await goldCard.getByTestId("gold-mg").filter({ hasText: showMg(ugBought) }).waitFor();
      const usdOfGold =
        (toUnits(vaultWithGold.gold_mxn) * 10_000n) / rateSteps(vaultWithGold.usd_mxn_rate) / 1_000_000n;
      check(
        (await goldCard.getByTestId("gold-grams").innerText()) === formatGrams(mgText(ugBought)) &&
          (await goldCard.getByTestId("gold-value-mxn").innerText()) === formatMoney(vaultWithGold.gold_mxn) &&
          (await goldCard.getByTestId("gold-value-usd").innerText()) === formatMoney(usdOfGold * 1_000_000n) &&
          (await goldCard.getByTestId("gold-sell").isEnabled()) &&
          (await goldCard.getByTestId("gold-pay").isEnabled()),
        `the gold card follows live: ${formatGrams(mgText(ugBought))}, ${formatMoney(vaultWithGold.gold_mxn)} MXN and about ${formatMoney(usdOfGold * 1_000_000n)} USD at the mid rates`,
      );
      const goldSplit = await expectedAllocation(fxToken);
      await allocationShows(page, goldSplit);
      const goldShare = goldSplit.parts.find(([key]) => key === "gold");
      check(
        goldShare !== undefined && goldSplit.bar.reduce((sum, share) => sum + share, 0) === 10_000,
        `the Vault's allocation gives the gold its own part, exactly: ${goldShare?.[1]}`,
      );
      await shot(page, "gold-card");

      // 100 mg back to pesos at the bid, rounded down to the cent. Max would sell every microgram.
      await goldCard.getByTestId("gold-sell").click();
      await goldQuotePanel.waitFor();
      await goldDrawer.getByTestId("gold-max").click();
      check(
        (await goldDirection()) === "GOLD_TO_MXN" && (await goldAmount.inputValue()) === mgText(ugBought),
        `Sell gold opens selling, and Max fills all of it (${mgText(ugBought)} mg)`,
      );
      await goldAmount.fill("100");
      const ugSold = 100_000n;
      const centsFromSale = (ugSold * goldBid) / 100_000_000n;
      const goldSellCost = ugSold * goldMid - centsFromSale * 100_000_000n;
      await goldDrawer.getByTestId("gold-credit").filter({ hasText: "MXN" }).waitFor();
      check(
        (await goldDrawer.getByTestId("gold-credit").innerText()) ===
          `${formatMoney(centsFromSale * 1_000_000n)} MXN` &&
          (await goldDrawer.getByTestId("gold-spread-cost").innerText()) === showCost(goldSellCost),
        `100.000 mg bring ${formatMoney(centsFromSale * 1_000_000n)} MXN at ${showPrice(goldBid)} a gram, rounded down to the cent; the spread costs ${showCost(goldSellCost)}`,
      );
      await goldConfirm.click();
      await goldReceipt.waitFor();
      const ugAfterSale = ugBought - ugSold;
      check(
        (await goldReceipt.getByTestId("gold-receipt-mg").innerText()) === `−${showMg(ugSold)}` &&
          (await goldReceipt.getByTestId("gold-receipt-mxn").innerText()) ===
            `+${formatMoney(centsFromSale * 1_000_000n)} MXN` &&
          (await goldReceipt.getByTestId("gold-receipt-balance").innerText()) === showMg(ugAfterSale),
        `the sale's receipt: 100.000 mg sold, ${formatMoney(centsFromSale * 1_000_000n)} MXN in, ${showMg(ugAfterSale)} left`,
      );
      await goldDrawer.getByTestId("gold-done").click();
      await goldDrawer.waitFor({ state: "detached" });
      await goldCard.getByTestId("gold-mg").filter({ hasText: showMg(ugAfterSale) }).waitFor();

      // Pay 100 pesos by SPEI with gold, to the client's own linked account: one operation sells the least
      // gold that yields them at the bid (rounded up to the microgram), records the disposition at the
      // weighted-average cost and sends the transfer, after "Confirm it's you".
      const goldLinked = (await asFxClient("/api/v1/wealth/linked-accounts")).accounts;
      await goldCard.getByTestId("gold-pay").click();
      const payDrawer = page.getByTestId("gold-pay-drawer");
      await payDrawer.getByTestId("gold-quote").waitFor();
      const payDestinations = payDrawer.getByTestId("gold-pay-destinations");
      const payRadios = payDestinations.locator("input[type=radio]");
      check(
        goldLinked.length >= 1 &&
          (await payRadios.count()) === goldLinked.length + 1 &&
          (await payRadios.first().isChecked()) &&
          flat(await payDestinations.innerText()).startsWith(`${accountLabel(goldLinked[0])} Your account`),
        `Pay with gold offers the client's ${goldLinked.length} linked account(s), ${accountLabel(goldLinked[0])} first and chosen, and someone else's CLABE`,
      );
      const payAmount = payDrawer.getByTestId("gold-pay-amount");
      await payAmount.fill("100000");
      await payDrawer.getByTestId("gold-pay-not-enough").waitFor();
      check(
        (await payDrawer.getByTestId("gold-pay-not-enough").innerText()).endsWith(`you hold ${showMg(ugAfterSale)}.`) &&
          (await payDrawer.getByTestId("gold-pay-confirm").isDisabled()),
        "more pesos than the gold yields are refused before anything is sent, saying how much gold it holds",
      );
      await payAmount.fill("100");
      const payCents = 10_000n;
      const ugToPay = (payCents * 100_000_000n + goldBid - 1n) / goldBid;
      const payProceeds = (ugToPay * goldBid) / 100_000_000n;
      const paySpreadCost = ugToPay * goldMid - payProceeds * 100_000_000n;
      // The weighted-average cost: 1,000.00 for all the gold bought; each disposition releases its share of
      // the cost still held, exact to 10^-8 and rounded half away from zero, as the tax lots book it.
      const roundedShare = (cost, part, whole) => (2n * cost * part + whole) / (2n * whole);
      const goldCost = 100_000n * 1_000_000n;
      const releasedBySale = roundedShare(goldCost, ugSold, ugBought);
      const releasedByPayment = roundedShare(goldCost - releasedBySale, ugToPay, ugAfterSale);
      const paymentResult = payProceeds * 1_000_000n - releasedByPayment;
      const showResult = (units) =>
        units === 0n ? formatMoney(0n) : units > 0n ? `+${formatMoney(units)}` : `−${formatMoney(-units)}`;
      const payPreview = payDrawer.getByTestId("gold-pay-preview");
      await payPreview.waitFor();
      check(
        (await payPreview.getByTestId("gold-pay-mg").innerText()) === showMg(ugToPay) &&
          (await payPreview.getByTestId("gold-pay-spread").innerText()) === showCost(paySpreadCost) &&
          (await payPreview.getByTestId("gold-pay-excess").count()) === (payProceeds > payCents ? 1 : 0) &&
          (await payPreview.getByTestId("gold-pay-basis").innerText()) === `${formatMoney(releasedByPayment)} MXN` &&
          (await payPreview.getByTestId("gold-pay-gain").innerText()) === showResult(paymentResult) &&
          (await payDrawer.getByTestId("gold-pay-confirm").innerText()) === "Pay $100.00 with gold",
        `paying 100.00 MXN sells ${showMg(ugToPay)} at the bid (rounded up to the microgram), releases ${formatMoney(releasedByPayment)} of cost basis and books ${showResult(paymentResult)} for the SAT`,
      );
      await shot(page, "gold-pay-drawer", { fullPage: false });
      closeStepUpWindow();
      expectFailure("/api/v1/wealth/gold/pay-spei");
      await payDrawer.getByTestId("gold-pay-confirm").click();
      const payCheck = page.getByTestId("step-up-modal");
      await payCheck.getByTestId("step-up-password").waitFor();
      const payWaiting = flat(await payCheck.getByTestId("step-up-action").innerText());
      check(
        payWaiting.includes("Pay $100.00 with gold") &&
          payWaiting.includes(`To ${accountLabel(goldLinked[0])}, by SPEI · sells ${showMg(ugToPay)}`) &&
          (await payDrawer.isVisible()),
        `Pay first asks to confirm it's you, naming the payment, the account and the gold it sells (${payWaiting})`,
      );
      await payCheck.getByTestId("step-up-password").fill(password);
      await payCheck.getByTestId("step-up-submit").click();
      await payCheck.waitFor({ state: "detached" });
      const payReceipt = payDrawer.getByTestId("gold-pay-receipt");
      await payReceipt.waitFor();
      const goldPayment = sql(
        `SELECT o.clave_rastreo || '|' || o.monto || '|' || o.beneficiario_clabe || '|' || o.cuenta_vinculada_id || '|' || c.monto_mg || '|' || p.excedente_mxn
           FROM ifpe.pagos_oro_spei p
           JOIN ifpe.spei_outbound o ON o.id = p.spei_outbound_id
           JOIN ifpe.conversiones_oro c ON c.id = p.conversion_oro_id
           JOIN kyc.clientes k ON k.id = p.cliente_id
          WHERE k.email = '${email}'`,
      )
        .trim()
        .split("|");
      const [payTracking, payMonto, payClabe, payLinkedId, payMg, payExcess] = goldPayment;
      const ugAfterPayment = ugAfterSale - ugToPay;
      check(
        (await payDrawer.getAttribute("data-step")) === "done" &&
          (await payReceipt.getByTestId("gold-pay-receipt-amount").innerText()) === "$100.00 MXN" &&
          (await payReceipt.getByTestId("gold-pay-tracking").innerText()).trim() === payTracking &&
          (await payReceipt.getByTestId("gold-pay-receipt-mg").innerText()) === showMg(ugToPay) &&
          toUnits(payMonto) === payCents * 1_000_000n &&
          payClabe.endsWith(goldLinked[0].clabe_last4) &&
          payLinkedId === goldLinked[0].id &&
          toUnits(payMg) === ugToPay * 100_000n &&
          toUnits(payExcess) === (payProceeds - payCents) * 1_000_000n,
        `the receipt: 100.00 MXN sent by SPEI (${payTracking}) to the linked account, the gold sold exactly as shown`,
      );
      await payDrawer.getByTestId("gold-pay-done").click();
      await payDrawer.waitFor({ state: "detached" });
      await goldCard.getByTestId("gold-mg").filter({ hasText: showMg(ugAfterPayment) }).waitFor();
      const vaultAfterGold = (await asFxClient("/api/v1/vault")).balance;
      check(
        toUnits(vaultAfterGold.gold_mg) === ugAfterPayment * 100_000n &&
          toUnits(vaultAfterGold.available_cash) ===
            goldMxnBefore - 100_000n * 1_000_000n + centsFromSale * 1_000_000n + (payProceeds - payCents) * 1_000_000n,
        `the vault after the payment: ${showMg(ugAfterPayment)} of gold, and the pesos it sent never touched the cash`,
      );

      // The gold in the Proof of Reserve: a new cut has a gold tree whose reserve in trust equals what clients
      // hold and is covered by the trust's numbered bars. The test rehashes the published list of bars itself;
      // the browser verifies the client's gold leaf and the same list.
      const goldCut = await freshCut(`e2e-${runId}-gold@example.mx`, password);
      const goldTree = goldCut.oro;
      const goldInventory = await (await fetch(`${API}/api/v1/reserva/cortes/${goldCut.id}/lingotes`)).json();
      const field = (value) => `${Buffer.byteLength(value, "utf8")}:${value}`;
      const fixed = (value, scale) => {
        const [whole, frac = ""] = String(value).split(".");
        return `${whole}.${frac.padEnd(scale, "0").slice(0, scale)}`;
      };
      const inventoryHash = (bars) =>
        createHash("sha256")
          .update(
            [
              "SC-POR-v1:lingotes",
              String(bars.length),
              ...bars.flatMap((b) => [
                b.institucion_fiduciaria,
                b.folio_fideicomiso,
                b.refinador,
                b.numero_serie,
                fixed(b.ley, 1),
                fixed(b.peso_fino_mg, 8),
                b.es_demostracion ? "DEMOSTRACION" : "CUSTODIA",
              ]),
            ]
              .map(field)
              .join("|"),
            "utf8",
          )
          .digest("hex");
      const barsWeight = goldInventory.lingotes.reduce((sum, b) => sum + toUnits(b.peso_fino_mg), 0n);
      check(
        goldTree !== null &&
          goldTree !== undefined &&
          goldTree.total_reserva_mg === goldTree.total_pasivo_mg &&
          toUnits(goldTree.total_pasivo_mg) >= ugAfterPayment * 100_000n &&
          toUnits(goldTree.total_lingotes_mg) >= toUnits(goldTree.total_reserva_mg) &&
          goldTree.num_hojas >= 1 &&
          goldInventory.corte_id === goldCut.id &&
          goldInventory.num_lingotes === goldInventory.lingotes.length &&
          goldInventory.lingotes.length === goldTree.num_lingotes &&
          barsWeight === toUnits(goldTree.total_lingotes_mg) &&
          inventoryHash(goldInventory.lingotes) === goldTree.hash_inventario &&
          goldInventory.hash_inventario === goldTree.hash_inventario,
        `the new cut has a gold tree: ${goldTree?.num_hojas} leaves, ${goldTree?.total_pasivo_mg} mg owed, the same in trust, under ${goldTree?.num_lingotes} bars of ${goldTree?.total_lingotes_mg} mg whose published list hashes to the cut's inventory hash`,
      );
      await openTab(page, "Reserve");
      const auditorGold = page.getByTestId("auditor-gold");
      await auditorGold.waitFor();
      check(
        (await auditorGold.innerText()).includes(`Gold: ${showMg(ugAfterPayment)} at the snapshot`),
        `the leaf auditor shows this client's ${showMg(ugAfterPayment)} of gold at the snapshot`,
      );
      await page.getByTestId("verify-inclusion").click();
      await page.getByTestId("proof-verdict").and(page.locator("[data-status=verified]")).waitFor({ timeout: 15_000 });
      await page.getByTestId("trace-tab").and(page.locator('[data-key="gold"]')).click();
      await page.getByTestId("match-seal").and(page.locator("[data-status=match]")).waitFor();
      check(
        (await page.getByTestId("computed-root").innerText()).trim() === goldTree.merkle_root,
        "the browser hashes the gold leaf up to the published gold root",
      );
      const goldCustody = page.getByTestId("gold-custody");
      await goldCustody.and(page.locator("[data-status=verified]")).waitFor({ timeout: 15_000 });
      const trusts = goldCustody.getByTestId("gold-trust");
      const barSerials = await goldCustody
        .getByTestId("gold-bar")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-serial")));
      check(
        (await goldCustody.getByTestId("gold-inventory-verdict").getAttribute("data-status")) === "verified" &&
          (await trusts.count()) === goldInventory.fideicomisos.length &&
          (await trusts.first().getAttribute("data-folio")) === goldInventory.fideicomisos[0].folio_fideicomiso &&
          JSON.stringify(barSerials) ===
            JSON.stringify(goldInventory.lingotes.slice(0, 50).map((b) => b.numero_serie)) &&
          (await goldCustody.getByText("Demo trust", { exact: true }).count()) ===
            (goldInventory.lingotes.some((b) => b.es_demostracion) ? 1 : 0),
        `the browser checks the list of bars against the cut: ${goldInventory.fideicomisos.length} trust (folio ${goldInventory.fideicomisos[0]?.folio_fideicomiso}), ${barSerials.length} numbered bars listed, demo bars called so`,
      );
      await shot(page, "reserve-gold");

      // The Tax Center: the year's gold from its tax lots (the purchase, the sale and the payment, at the
      // weighted-average cost the test worked out), and the CSV's gold rows reconciled before it is saved.
      await openTab(page, "Taxes");
      const goldTaxes = (await asFxClient("/api/v1/wealth/impuestos")).summary.gold;
      const goldProceeds = (centsFromSale + payProceeds) * 1_000_000n;
      const goldBasis = releasedBySale + releasedByPayment;
      const goldNet = goldProceeds - goldBasis;
      const ugHeld = ugAfterPayment;
      check(
        goldTaxes.method === "weighted_average" &&
          goldTaxes.acquisitions === 1 &&
          toUnits(goldTaxes.acquired_mg) === ugBought * 100_000n &&
          toUnits(goldTaxes.acquisition_cost) === goldCost &&
          goldTaxes.dispositions === 2 &&
          toUnits(goldTaxes.disposed_mg) === (ugSold + ugToPay) * 100_000n &&
          toUnits(goldTaxes.proceeds) === goldProceeds &&
          toUnits(goldTaxes.cost_basis) === goldBasis &&
          toUnits(goldTaxes.net_result) === goldNet &&
          JSON.stringify(goldTaxes.by_reason.map((line) => line.reason)) ===
            JSON.stringify(["purchase", "sale", "spei_payment"]) &&
          toUnits(goldTaxes.by_reason[2].cost_basis) === releasedByPayment &&
          toUnits(goldTaxes.holding_mg) === ugHeld * 100_000n &&
          toUnits(goldTaxes.holding_cost) === goldCost - goldBasis,
        `the year's gold for the SAT: 1 purchase, 2 dispositions (the sale and the SPEI payment) bringing ${formatMoney(goldProceeds)} against ${formatMoneyExact(goldBasis)} of cost released, ${showMg(ugHeld)} carried at ${formatMoneyExact(goldCost - goldBasis)}`,
      );
      const goldSection = page.getByTestId("tax-gold");
      await goldSection.getByTestId("tax-gold-reason").nth(2).waitFor();
      const goldNetText =
        goldNet === 0n
          ? formatMoney(0n)
          : `${goldNet < 0n ? "−" : "+"}${formatMoney(goldNet < 0n ? -goldNet : goldNet)}`;
      check(
        (await goldSection.getByTestId("tax-gold-proceeds").innerText()).includes(formatMoney(goldProceeds)) &&
          (await goldSection.getByTestId("tax-gold-cost-basis").innerText()).includes(formatMoney(goldBasis)) &&
          (await goldSection.getByTestId("tax-gold-net").innerText()).includes(goldNetText) &&
          JSON.stringify(
            await goldSection
              .getByTestId("tax-gold-reason")
              .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-reason"))),
          ) === JSON.stringify(["purchase", "sale", "spei_payment"]) &&
          flat(await goldSection.getByTestId("tax-gold-holding").innerText()).includes(
            `${formatGrams(mgText(ugHeld))} at a cost of ${formatMoney(goldCost - goldBasis)}`,
          ),
        `the Tax Center shows the gold: ${formatMoney(goldProceeds)} from 2 dispositions, ${formatMoney(goldBasis)} of cost basis, ${goldNetText} net, each movement and the ${formatGrams(mgText(ugHeld))} carried into next year`,
      );
      await shot(page, "taxes-gold");
      // The CSV: the purchase and both dispositions on their movements in pesos, reconciled before it is saved.
      const [goldCsvFile] = await Promise.all([page.waitForEvent("download"), page.getByTestId("tax-csv").click()]);
      await page.getByTestId("tax-csv-verified").filter({ hasText: "in gold" }).waitFor();
      const goldCsvPath = `${OUT}/gold-${goldCsvFile.suggestedFilename()}`;
      await goldCsvFile.saveAs(goldCsvPath);
      const csvColumn = (name) => CSV_HEADER.indexOf(name);
      const goldCsvRows = parseCsv(readFileSync(goldCsvPath, "utf8"))
        .slice(1)
        .filter((row) => row[csvColumn("type")].startsWith("gold_"));
      const goldBuyRows = goldCsvRows.filter((row) => row[csvColumn("type")] === "gold_buy");
      const goldSellRows = goldCsvRows
        .filter((row) => row[csvColumn("type")] === "gold_sell")
        .map((row) => ({
          amount: toUnits(row[csvColumn("amount")]),
          grams: toUnits(row[csvColumn("quantity")]),
          cost: toUnits(row[csvColumn("cost_basis")]),
          result: toUnits(row[csvColumn("realized_result")]),
        }))
        .sort((a, b) => (a.grams < b.grams ? -1 : 1));
      const csvSale = { cents: centsFromSale, ug: ugSold, released: releasedBySale };
      const csvPayment = { cents: payProceeds, ug: ugToPay, released: releasedByPayment };
      const expectedSells = [csvSale, csvPayment].sort((a, b) => (a.ug < b.ug ? -1 : 1));
      check(
        (await page.getByTestId("tax-csv-verified").innerText()).includes("(3 in gold)") &&
          goldCsvRows.length === 3 &&
          goldCsvRows.every(
            (row) => row[csvColumn("ticker")] === "XAU" && /^XAU-\d{8}$/.test(row[csvColumn("reference")]),
          ) &&
          goldBuyRows.length === 1 &&
          toUnits(goldBuyRows[0][csvColumn("amount")]) === -goldCost &&
          toUnits(goldBuyRows[0][csvColumn("quantity")]) === ugBought * 100n &&
          goldSellRows.length === 2 &&
          goldSellRows.every(
            (row, i) =>
              row.amount === expectedSells[i].cents * 1_000_000n &&
              row.grams === expectedSells[i].ug * 100n &&
              row.cost === expectedSells[i].released &&
              row.result === expectedSells[i].cents * 1_000_000n - expectedSells[i].released,
          ),
        "the CSV reconciles its 3 gold rows before it is saved: the purchase and both dispositions in grams, with the cost released and the result of each",
      );
      await openTab(page, "Account");

      // ---------------------------------------------------------------------
      // Business Treasury (persona moral, migration 0036): a company signs up
      // on a device of its own and files its record (acta constitutiva, folio
      // mercantil, power of attorney) naming this verified client as its
      // legal representative; the client accepts from their own account (the
      // dashboard's notice, then Treasury); the KYC desk verifies the record
      // and the company's dashboard unlocks; its Treasury lists the
      // representative, and it invites a registered individual as external
      // auditor and withdraws the invitation, each behind "Confirm it's you".
      // ---------------------------------------------------------------------
      const devicePage = async (label) => {
        const other = await context.newPage();
        other.on("console", (m) => {
          if (m.type() === "error")
            errors.push(`[${colorScheme}:${label}] ${m.text()} (${m.location().url || "no url"})`);
        });
        other.on("pageerror", (e) => errors.push(`[${colorScheme}:${label}] ${e.message}`));
        return other;
      };
      const companyPage = await devicePage("company");
      const companyEmail = `e2e-${runId}-company@example.mx`;
      const razonSocial = "Tesorería Soberana Austral, S.A. de C.V.";
      // A company's RFC: 3 letters, its incorporation date (2015-03-02), a homoclave of this run and the check digit.
      const rfcBase = `TSA150302${(runId % 1296).toString(36).toUpperCase().padStart(2, "0")}`;
      const companyRfc = `${rfcBase}${rfcCheckDigit(rfcBase)}`;
      await companyPage.goto(`${BASE}/auth/register`);
      await companyPage.getByTestId("register-holder-type").getByText("Business Treasury").click();
      await companyPage.locator("#rfc").waitFor();
      check(
        (await companyPage.locator("label[for=nombre]").innerText()).includes("Razón social") &&
          (await companyPage.locator("#paterno").count()) === 0,
        "sign-up offers Business Treasury (persona moral): the razón social and the company's RFC, no surnames",
      );
      await companyPage.fill("#nombre", razonSocial);
      await companyPage.fill("#rfc", companyRfc);
      await companyPage.fill("#email", companyEmail);
      await companyPage.fill("#password", password);
      await companyPage.fill("#confirm", password);
      await companyPage.click("button[type=submit]");
      await companyPage.waitForURL("**/dashboard/verify");
      const companyVerification = companyPage.getByTestId("company-verification");
      await companyVerification.and(companyPage.locator("[data-stage=file]")).waitFor();
      // The form is there before the account's own details, which arrive with the dashboard's summary.
      await companyPage
        .waitForFunction(
          ([rfc, name]) =>
            document.querySelector("#company-rfc")?.value === rfc && document.querySelector("#company-name")?.value === name,
          [companyRfc, razonSocial],
          { timeout: 15_000 },
        )
        .catch(() => undefined); // The check below says what is missing.
      check(
        (await companyPage.locator("#company-rfc").inputValue()) === companyRfc &&
          (await companyPage.locator("#company-name").inputValue()) === razonSocial &&
          (await companyPage.getByTestId("onboarding-step-1").count()) === 0,
        "a company lands on its record, not on the identity wizard: the razón social and RFC it signed up with",
      );
      await companyPage.fill("#company-incorporated", "2015-03-02");
      await companyPage.fill("#company-deed", "45678");
      await companyPage.fill("#company-notary-number", "151");
      await companyPage.fill("#company-notary", "Lic. Ana Notaria Pública");
      await companyPage.fill("#company-notary-state", "Ciudad de México");
      await companyPage.fill("#company-folio", "N-2015045678");
      await companyPage.fill("#company-representative", email);
      await companyPage.fill("#company-power-deed", "45678/2");
      await companyPage.fill("#company-power-date", "2016-01-10");
      await companyPage.getByTestId("company-submit").click();
      await companyVerification.and(companyPage.locator("[data-stage=representative]")).waitFor();
      const companyStatus = companyPage.getByTestId("company-status");
      check(
        (await companyPage.locator("#company-status-title").innerText()) === "Waiting for your legal representative" &&
          flat(await companyPage.getByTestId("company-status-body").innerText()).includes(`We asked ${email}`) &&
          (await companyPage.getByTestId("company-record-rfc").innerText()) === companyRfc,
        "the record is filed: it waits for the legal representative, named by the email of their own account",
      );
      await shot(companyPage, "company-record-filed");

      // Migration 0037: the KYC desk verifies a company with at least one beneficial owner. The company
      // declares its own on the same page, behind "Confirm it's you".
      const owners = companyPage.getByTestId("beneficial-owners");
      await owners.getByTestId("beneficial-owners-empty").waitFor();
      await owners.getByTestId("beneficial-owner-add").click();
      const ownerCurpBase = "PUSM800101MDFRCC0";
      await companyPage.fill("#ubo-nombre", "Socia Mayoritaria Prueba");
      await companyPage.fill("#ubo-curp", `${ownerCurpBase}${curpCheckDigit(ownerCurpBase)}`);
      await companyPage.fill("#ubo-porcentaje", "100");
      await companyPage.fill("#ubo-numero", "IDMEX-E2E-1");
      expectFailure("/api/v1/kyc/empresa/beneficiarios-controladores");
      await owners.getByTestId("beneficial-owner-submit").click();
      const ownerCheck = companyPage.getByTestId("step-up-modal");
      await ownerCheck.getByTestId("step-up-password").waitFor();
      check(
        flat(await ownerCheck.getByTestId("step-up-action").innerText()).includes(
          "Register Socia Mayoritaria Prueba as a beneficial owner",
        ),
        "declaring a beneficial owner first asks to confirm it's you, naming the person",
      );
      await ownerCheck.getByTestId("step-up-password").fill(password);
      await ownerCheck.getByTestId("step-up-submit").click();
      await ownerCheck.waitFor({ state: "detached" });
      await owners.getByTestId("beneficial-owner").waitFor();
      check(
        flat(await owners.getByTestId("beneficial-owners-total").innerText()) === "100.00% declared" &&
          flat(await owners.getByTestId("beneficial-owner").innerText()).includes("Socia Mayoritaria Prueba"),
        "the beneficial owner is registered: 100.00% declared",
      );

      // The representative accepts from their own account: a notice on their dashboard leads to Treasury.
      const representativePage = await devicePage("representative");
      await representativePage.goto(`${BASE}/auth/login`);
      await representativePage.fill("#email", email);
      await representativePage.fill("#password", password);
      await representativePage.click("button[type=submit]");
      await representativePage.waitForURL("**/dashboard");
      const invitationNotice = representativePage.getByTestId("treasury-invitations-notice");
      await invitationNotice.waitFor();
      check(
        flat(await invitationNotice.innerText()).includes(`${razonSocial} named you its legal representative.`),
        "the representative's dashboard says the company named them its legal representative",
      );
      await invitationNotice.getByRole("link", { name: "Review" }).click();
      await representativePage.waitForURL("**/dashboard/treasury");
      const invitation = representativePage
        .getByTestId("company-invitation")
        .and(representativePage.locator(`[data-rfc="${companyRfc}"]`));
      await invitation.waitFor();
      check(
        flat(await invitation.innerText()).includes(razonSocial) &&
          // Case-blind: the badge is set in capitals by CSS, which innerText reports.
          /legal representative/i.test(await invitation.innerText()) &&
          (await invitation.getByTestId("company-invitation-accept").isEnabled()),
        "Treasury lists the invitation, as legal representative, ready to accept (the client's identity is verified)",
      );
      await invitation.getByTestId("company-invitation-accept").click();
      const activeRole = representativePage.getByTestId("company-active-role").filter({ hasText: razonSocial });
      await activeRole.waitFor();
      check(
        (await representativePage.getByTestId("company-invitation").count()) === 0 &&
          /legal representative/i.test(await activeRole.innerText()),
        "accepted: the role moves to Your roles, as legal representative",
      );
      await shot(representativePage, "treasury-representative");
      await representativePage.close();

      // The company sees the answer; the KYC desk reviews the record. The operations console verifies it as
      // the KYC desk's role, naming the operator for the staff trail; the test does the same in SQL, so that
      // it does not enroll the operator's authenticator (e2e/aml.mjs drives the console).
      await companyStatus.getByRole("button", { name: "Check now" }).click();
      await companyVerification.and(companyPage.locator("[data-stage=review]")).waitFor();
      check(
        (await companyPage.locator("#company-status-title").innerText()) === "Our KYC desk is reviewing your record",
        "the company sees the representative's acceptance: the record is with the KYC desk",
      );
      const companyId = sql(`SELECT id FROM kyc.clientes WHERE email = '${companyEmail}'`).trim();
      sql(
        `SELECT set_config('sc.operador_id', c.cliente_id::text, true) FROM kyc.credenciales c JOIN kyc.clientes k ON k.id = c.cliente_id WHERE c.rol = 'OPERADOR' AND k.email = 'operador@synthetic.mx'; SET ROLE sc_kyc_verificador; UPDATE kyc.empresas_perfil SET estado = 'VERIFICADA' WHERE cliente_id = '${companyId}'`,
      );
      await companyStatus.getByRole("button", { name: "Check now" }).click();
      await companyVerification.and(companyPage.locator("[data-stage=verified]")).waitFor();
      await companyPage.getByTestId("kyc-header-badge").and(companyPage.locator("[data-status=VERIFICADO]")).waitFor();
      check(
        (await companyPage.locator("#company-status-title").innerText()) === "Your company is verified",
        "verified by the KYC desk: the company's dashboard unlocks without a reload",
      );

      // Treasury: the representative's role, and an invitation sent and withdrawn, each behind the check.
      await openTab(companyPage, "Treasury");
      const companyToken = await pageToken(companyPage);
      const asCompany = async (path) =>
        (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${companyToken}` } })).json();
      const closeCompanyStepUp = () =>
        sql(`UPDATE kyc.sesiones SET step_up_valido_hasta = NULL WHERE id = '${sidOf(companyToken)}'`);
      const treasuryCompany = companyPage.getByTestId("treasury-company");
      await treasuryCompany.waitFor();
      const representativeRow = companyPage
        .getByTestId("treasury-role")
        .and(companyPage.locator(`[data-email="${email}"]`));
      await representativeRow.waitFor();
      check(
        (await treasuryCompany.getAttribute("data-status")) === "VERIFICADA" &&
          flat(await treasuryCompany.innerText()).includes(companyRfc) &&
          (await representativeRow.getAttribute("data-status")) === "ACTIVO" &&
          /legal representative/i.test(await representativeRow.innerText()) &&
          (await representativeRow.getByTestId("treasury-revoke").count()) === 0,
        "the company's Treasury: verified, with its legal representative active (not revocable from here)",
      );
      const auditorEmail = `e2e-${runId}-auditor@example.mx`;
      check((await apiRegister(auditorEmail, password)) === 201, "an individual registers through the API");
      const invite = companyPage.getByTestId("treasury-invite");
      await invite.locator("#treasury-email").fill(auditorEmail);
      await invite.locator("input[name=treasury-role][value=AUDITOR_EXTERNO]").check();
      closeCompanyStepUp();
      expectFailure("/api/v1/empresa/usuarios");
      await invite.getByTestId("treasury-invite-submit").click();
      const inviteCheck = companyPage.getByTestId("step-up-modal");
      await inviteCheck.getByTestId("step-up-password").waitFor();
      const inviteWaiting = flat(await inviteCheck.getByTestId("step-up-action").innerText());
      check(
        inviteWaiting.includes(`Invite ${auditorEmail} as External auditor`) &&
          inviteWaiting.includes("They accept the role from their own account"),
        `Send invitation first asks to confirm it's you, naming the person and the role (${inviteWaiting})`,
      );
      await inviteCheck.getByTestId("step-up-password").fill(password);
      await inviteCheck.getByTestId("step-up-submit").click();
      await inviteCheck.waitFor({ state: "detached" });
      const auditorRow = companyPage
        .getByTestId("treasury-role")
        .and(companyPage.locator(`[data-email="${auditorEmail}"]`));
      await auditorRow.waitFor();
      const auditorRole = (await asCompany("/api/v1/empresa/usuarios")).usuarios.find(
        (u) => u.persona.email === auditorEmail,
      );
      check(
        (await auditorRow.getAttribute("data-status")) === "PENDIENTE" &&
          // Case-blind: the role badge is set in capitals by CSS, which innerText reports.
          /external auditor/i.test(await auditorRow.innerText()) &&
          auditorRole?.rol === "AUDITOR_EXTERNO" &&
          auditorRole.estado === "PENDIENTE" &&
          !auditorRole.es_representante,
        "the invitation waits for the auditor's answer, listed as Invited",
      );
      await shot(companyPage, "treasury-company");
      await auditorRow.getByTestId("treasury-revoke").click();
      closeCompanyStepUp();
      expectFailure(`/api/v1/empresa/usuarios/${auditorRole.id}/revocar`);
      await auditorRow.getByTestId("treasury-revoke-confirm").click();
      const revokeCheck = companyPage.getByTestId("step-up-modal");
      await revokeCheck.getByTestId("step-up-password").waitFor();
      const revokeWaiting = flat(await revokeCheck.getByTestId("step-up-action").innerText());
      check(
        revokeWaiting.includes(`Revoke ${auditorEmail}'s role`) && revokeWaiting.includes("External auditor"),
        `withdrawing it asks to confirm it's you too (${revokeWaiting})`,
      );
      await revokeCheck.getByTestId("step-up-password").fill(password);
      await revokeCheck.getByTestId("step-up-submit").click();
      await revokeCheck.waitFor({ state: "detached" });
      await auditorRow.waitFor({ state: "detached" });
      const rolesAfter = (await asCompany("/api/v1/empresa/usuarios")).usuarios;
      const roleHistory = companyPage.getByTestId("role-history");
      await roleHistory.locator("summary").click();
      const revokedRow = roleHistory.locator("li").filter({ hasText: auditorEmail });
      await revokedRow.waitFor();
      check(
        rolesAfter.find((u) => u.id === auditorRole.id)?.estado === "REVOCADO" &&
          rolesAfter.find((u) => u.persona.email === email)?.estado === "ACTIVO" &&
          (await companyPage.getByTestId("treasury-role").count()) === 1 &&
          flat(await roleHistory.locator("summary").innerText()) === "History (1)" &&
          /revoked/i.test(await revokedRow.innerText()),
        "withdrawn: the invitation leaves the current roles for the history, and the representative's stays",
      );
      // The company's Treasury also lists its beneficial owners and its delegated activity (none yet).
      await companyPage.getByTestId("beneficial-owners").getByTestId("beneficial-owner").first().waitFor();
      await companyPage.getByTestId("delegated-activity").waitFor();
      check(
        (await companyPage.getByTestId("beneficial-owners").getByTestId("beneficial-owner").count()) === 1 &&
          (await companyPage.getByTestId("delegated-activity").count()) === 1,
        "the company's Treasury shows its beneficial owners and its delegated activity",
      );

      // Migration 0039: a document is registered by its fingerprint, computed in the browser; the file never leaves it.
      await companyPage.getByTestId("treasury-tab-records").click();
      const records = companyPage.getByTestId("company-records");
      await records.waitFor();
      const powerText = `poder notarial ${runId}`;
      await records.locator("#document-file").setInputFiles({ name: "poder.pdf", mimeType: "application/pdf", buffer: Buffer.from(powerText) });
      closeCompanyStepUp();
      expectFailure("/api/v1/kyc/empresa/documentos");
      const registering = companyPage.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/kyc/empresa/documentos"));
      await records.getByTestId("company-document-register").click();
      const registered = (await registering).postData() ?? "";
      const documentCheck = companyPage.getByTestId("step-up-modal");
      await documentCheck.getByTestId("step-up-password").fill(password);
      await documentCheck.getByTestId("step-up-submit").click();
      await documentCheck.waitFor({ state: "detached" });
      await records.getByTestId("company-document").waitFor();
      const fingerprint = createHash("sha256").update(powerText).digest("hex");
      check(
        registered.includes(fingerprint) &&
          !registered.includes(powerText) &&
          (await records.getByTestId("company-document").innerText()).includes(fingerprint) &&
          (await records.getByTestId("representative-current").innerText()) === email,
        "a power of attorney is registered by its SHA-256, without uploading the file, beside the current representative",
      );
      await records.getByTestId("representative-form").waitFor();
      await shot(companyPage, "treasury-records");
      await companyPage.getByTestId("treasury-tab-treasury").click();
      await companyPage.getByTestId("beneficial-owners").waitFor();

      // Migration 0038: the company's own sign-in sends no payments. It can buy gold (nothing leaves), but every
      // screen that would send money says who does it, and the server refuses it on its own.
      const companyCash = async () => (await asCompany("/api/v1/ifpe/cuenta")).saldo_disponible;
      const confirmOn = async (somePage) => {
        const modal = somePage.getByTestId("step-up-modal");
        await modal.getByTestId("step-up-password").waitFor();
        const action = flat(await modal.getByTestId("step-up-action").innerText());
        await modal.getByTestId("step-up-password").fill(password);
        await modal.getByTestId("step-up-submit").click();
        await modal.waitFor({ state: "detached" });
        return action;
      };
      const post = async (token, path, body, headers = {}) => {
        const response = await fetch(`${API}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };
      check((await apiDeposit(companyToken, "5000.00")) === 201, "the company receives a deposit of 5,000.00");
      const companyQuote = await asCompany("/api/v1/ifpe/oro/cotizacion");
      const companyUg = (200_000n * 100_000_000n) / BigInt(companyQuote.ask.replace(".", ""));
      const companyGold = await post(companyToken, "/api/v1/ifpe/oro/convertir", {
        quote_id: companyQuote.quote_id,
        direction: "MXN_TO_GOLD",
        amount: "2000.00",
        expected_credit: `${companyUg / 1000n}.${String(companyUg % 1000n).padStart(3, "0")}`,
        idempotency_key: crypto.randomUUID(),
      });
      check(companyGold.status === 201, `the company buys gold on its own: a conversion takes nothing out (${companyGold.status})`);
      const blockedScreens = [];
      for (const [path, button] of [
        ["/dashboard", "gold-pay"],
        ["/dashboard/account", "withdraw-locked"],
        ["/dashboard/transfers", null],
        ["/dashboard/treasury", null],
      ]) {
        await companyPage.goto(`${BASE}${path}`);
        const notice = companyPage.getByTestId("company-sign-in-notice");
        await notice.waitFor();
        const says = flat(await notice.innerText()).includes("This sign-in cannot send payments");
        const off = button === null || (await companyPage.getByTestId(button).isDisabled());
        if (says && off) blockedScreens.push(path);
        if (path === "/dashboard/account") await shot(companyPage, "company-sign-in-cannot-pay");
      }
      check(
        blockedScreens.length === 4 && (await companyPage.getByTestId("withdraw-open").count()) === 0,
        `signed in as the company, the Vault, Account, Transfers and Treasury say it cannot send payments (${blockedScreens.join(", ")})`,
      );
      await post(companyToken, "/api/v1/auth/step-up", { password });
      const companyAccounts = (await asCompany("/api/v1/wealth/linked-accounts")).accounts;
      const refusedPayment = await post(companyToken, "/api/v1/wealth/withdraw", {
        linked_account_id: companyAccounts[0].id,
        amount: "250.50",
        idempotency_key: crypto.randomUUID(),
      });
      check(
        refusedPayment.status === 403 &&
          refusedPayment.body.error?.codigo === "EMPRESA_NO_PIDE_PAGOS" &&
          (await asCompany("/api/v1/empresa/aprobaciones")).length === 0,
        `the server refuses it too, even after confirming its identity (${refusedPayment.status} ${refusedPayment.body.error?.codigo})`,
      );

      // Migration 0037: the legal representative (a treasury admin) acts for the company from their own
      // sign-in: "Operate as this company" opens the company's vault with a banner naming the company and
      // the role; on Agreements, they accept the account agreement for the company (behind the check) and
      // download the signed copy; "Back to my own vault" ends it.
      const actingPage = await devicePage("acting");
      // While the tab acts for the company, every signed-in API call carries X-Empresa-Id but the person's own
      // session (/yo, /auth/*): a call the backend does not make for a company is refused, never made as the
      // person (CORS preflights carry no headers of their own). It starts with the navigation that "Operate as
      // this company" makes, not at the click: until then the tab is still the person's own, and the watchlist
      // and the price alerts may reload at any moment without the header.
      const actingCalls = [];
      let openingCompany = false;
      let recordingActing = false;
      actingPage.on("request", (r) => {
        const url = new URL(r.url());
        if (openingCompany && r.isNavigationRequest() && url.pathname === "/dashboard") {
          openingCompany = false;
          recordingActing = true;
        }
        if (!recordingActing || r.method() === "OPTIONS" || !r.url().startsWith(`${API}/api/v1/`)) return;
        const headers = r.headers();
        actingCalls.push({
          route: url.pathname.slice("/api/v1".length),
          company: headers["x-empresa-id"] ?? null,
          signedIn: Boolean(headers["x-sesion-id"]),
        });
      });
      await actingPage.goto(`${BASE}/auth/login`);
      await actingPage.fill("#email", email);
      await actingPage.fill("#password", password);
      await actingPage.click("button[type=submit]");
      await actingPage.waitForURL("**/dashboard");
      await actingPage.goto(`${BASE}/dashboard/treasury`);
      const actRole = actingPage.getByTestId("company-active-role").filter({ hasText: razonSocial });
      await actRole.waitFor();
      check(
        (await actRole.getByTestId("role-badge").getAttribute("data-role")) === "ADMIN_TESORERIA",
        "the representative's role shows its badge: Treasury admin",
      );
      openingCompany = true;
      await actRole.getByTestId("company-act-as").click();
      await actingPage.waitForURL("**/dashboard");
      const banner = actingPage.getByTestId("acting-for-banner");
      await banner.and(actingPage.locator("[data-role=ADMIN_TESORERIA]")).waitFor();
      check(
        flat(await banner.innerText()).includes(`Acting for ${razonSocial}`) &&
          flat(await banner.innerText()).includes("Everything: payments, conversions, roles"),
        "acting for the company: the banner names it and what the treasury admin's role allows",
      );
      await shot(actingPage, "acting-for-company");
      await actingPage.goto(`${BASE}/dashboard/agreements`);
      const accountAgreement = actingPage.getByTestId("agreement").and(actingPage.locator("[data-code=IFPE_CUENTA]"));
      await accountAgreement.waitFor();
      await accountAgreement.getByTestId("contract-text").locator("summary").click();
      await accountAgreement.getByTestId("contract-digest-ok").waitFor();
      check(
        flat(await accountAgreement.getByTestId("contract-full-text").innerText()).includes("NO ES UN CONTRATO"),
        "the agreement's full text shows, checked against its SHA-256 in the browser",
      );
      await accountAgreement.getByTestId("agreement-read-IFPE_CUENTA").check();
      expectFailure("/api/v1/legal/contratos/IFPE_CUENTA/aceptar");
      await accountAgreement.getByTestId("agreement-accept-IFPE_CUENTA").click();
      const acceptCheck = actingPage.getByTestId("step-up-modal");
      await acceptCheck.getByTestId("step-up-password").waitFor();
      await acceptCheck.getByTestId("step-up-password").fill(password);
      await acceptCheck.getByTestId("step-up-submit").click();
      await acceptCheck.waitFor({ state: "detached" });
      await accountAgreement.and(actingPage.locator("[data-status=accepted]")).waitFor();
      const [signedPdf] = await Promise.all([
        actingPage.waitForEvent("download"),
        actingPage.getByTestId("agreement-pdf-IFPE_CUENTA").click(),
      ]);
      const companySigned = await (
        await fetch(`${API}/api/v1/wealth/contratos`, { headers: { authorization: `Bearer ${companyToken}` } })
      ).json();
      check(
        signedPdf.suggestedFilename().startsWith("AC-IFPE_CUENTA-") &&
          companySigned[0]?.code === "IFPE_CUENTA" &&
          companySigned[0]?.accepted_by?.kind === "TREASURY_ADMIN" &&
          companySigned[0]?.accepted_by?.email === email,
        `the company's agreement is accepted by its treasury admin, with a signed PDF (${signedPdf.suggestedFilename()})`,
      );
      const actingToken = await pageToken(actingPage);
      let rolesRead = 0;
      const countRoles = (r) => {
        if (r.method() === "GET" && r.url() === `${API}/api/v1/empresa/usuarios`) rolesRead += 1;
      };
      actingPage.on("request", countRoles);
      await actingPage.goto(`${BASE}/dashboard/treasury`);
      await actingPage.getByTestId("treasury-users").waitFor();
      await actingPage.waitForTimeout(3000);
      actingPage.off("request", countRoles);
      check(rolesRead <= 2, `acting for a company, Treasury reads its data once, not in a loop (${rolesRead} reads in 3 s)`);

      // The representative submits a withdrawal, a payment with gold and another withdrawal. Alone, they cannot:
      // no one else could approve them. With a second treasury admin, they wait.
      const submitWithdrawal = async (amount) => {
        await actingPage.goto(`${BASE}/dashboard/account`);
        await actingPage.getByTestId("withdraw-open").click();
        const drawer = actingPage.getByTestId("withdrawal-drawer");
        await drawer.getByTestId("withdraw-account").first().waitFor();
        await drawer.getByTestId("withdraw-continue").click();
        await drawer.getByTestId("withdraw-amount").fill(amount);
        await drawer.getByTestId("withdraw-continue").click();
        await drawer.getByTestId("second-approval-note").waitFor();
        await drawer.getByTestId("withdraw-confirm").click();
        return drawer;
      };
      expectFailure("/api/v1/wealth/withdraw");
      const lonelyDrawer = await submitWithdrawal("10.00");
      await lonelyDrawer.getByRole("alert").filter({ hasText: "This payment needs a second person" }).waitFor();
      check(true, "the only treasury admin cannot submit a payment that no one else could approve");
      await lonelyDrawer.getByRole("button", { name: "Close" }).click();
      await lonelyDrawer.waitFor({ state: "detached" });

      const treasurerEmail = `e2e-${runId}-treasurer@example.mx`;
      const treasurerToken = await apiOnboard(actingPage, seed + 7, treasurerEmail, password);
      const invited = await post(companyToken, "/api/v1/empresa/usuarios", {
        email: treasurerEmail,
        rol: "ADMIN_TESORERIA",
      });
      const accepted = await post(treasurerToken, `/api/v1/empresa/usuarios/${invited.body.id}/aceptar`, {});
      check(
        invited.status === 201 && accepted.status === 200,
        `a second verified individual becomes treasury admin (${invited.status}, ${accepted.status})`,
      );

      sql(`UPDATE kyc.sesiones SET step_up_valido_hasta = NULL WHERE id = '${sidOf(actingToken)}'`);
      expectFailure("/api/v1/wealth/withdraw");
      const firstDrawer = await submitWithdrawal("250.50");
      await confirmOn(actingPage);
      const submitted = firstDrawer.getByTestId("approval-submitted");
      await submitted.waitFor();
      check(
        flat(await submitted.innerText()).includes("Submitted for second approval") &&
          flat(await submitted.innerText()).includes("$250.50 MXN") &&
          Number(await companyCash()) === 3000,
        "a company's withdrawal says Submitted for second approval, and nothing leaves its vault",
      );
      await shot(actingPage, "company-withdrawal-submitted", { fullPage: false });
      await submitted.getByTestId("approval-submitted-done").click();
      await firstDrawer.waitFor({ state: "detached" });
      await actingPage.goto(`${BASE}/dashboard`);
      await actingPage.getByTestId("gold-pay").click();
      const companyPay = actingPage.getByTestId("gold-pay-drawer");
      await companyPay.getByTestId("gold-quote").waitFor();
      await companyPay.getByTestId("gold-pay-amount").fill("100");
      const capBefore = companyPay.getByTestId("gold-cap-note");
      await capBefore.waitFor();
      await companyPay.getByTestId("gold-pay-confirm").scrollIntoViewIfNeeded();
      check(
        /submit for approval/i.test(await companyPay.getByTestId("gold-pay-confirm").innerText()) &&
          /never more than [\d.]+ mg \(0\.5% above\).*submitted again at the current quote/.test(flat(await capBefore.innerText())),
        `before submitting a payment with gold, the drawer shows the 0.5% cap (${flat(await capBefore.innerText())})`,
      );
      await shot(actingPage, "company-gold-cap", { fullPage: false });
      await companyPay.getByTestId("gold-pay-confirm").click();
      const goldSubmitted = companyPay.getByTestId("approval-submitted");
      await goldSubmitted.waitFor();
      const goldRequest = (await asCompany("/api/v1/empresa/aprobaciones")).find((r) => r.tipo === "PAGO_ORO_SPEI");
      const [shown, most] = [goldRequest.carga.oro_esperado_mg, goldRequest.carga.oro_maximo_mg].map((mg) => BigInt(mg.replace(".", "")));
      check(
        most === (shown * 10_050n) / 10_000n && flat(await goldSubmitted.innerText()).includes(`never more than ${goldRequest.carga.oro_maximo_mg} mg`),
        `the server keeps the same cap (${goldRequest.carga.oro_esperado_mg} to ${goldRequest.carga.oro_maximo_mg} mg)`,
      );
      await goldSubmitted.getByTestId("approval-submitted-done").click();
      await companyPay.waitFor({ state: "detached" });
      await (await submitWithdrawal("75.00")).getByTestId("approval-submitted-done").click();

      await actingPage.goto(`${BASE}/dashboard/treasury`);
      const waitingPayment = (queue, amount) => queue.getByTestId("payment-approval").filter({ hasText: amount });
      const ownQueue = actingPage.getByTestId("payment-approvals");
      const own = waitingPayment(ownQueue, "$250.50 MXN");
      await own.waitFor();
      check(
        (await ownQueue.getByTestId("payment-approval").count()) === 3 &&
          (await own.getByTestId("approval-approve").isDisabled()) &&
          (await own.getByTestId("approval-reject").count()) === 0 &&
          (await own.getByTestId("approval-block").innerText()).includes("someone else has to approve it"),
        "the three payments wait in Treasury; whoever submitted one cannot approve it, only cancel it",
      );
      await shot(actingPage, "treasury-approvals-own");
      const requests = await asCompany("/api/v1/empresa/aprobaciones");
      const selfApproval = await post(
        actingToken,
        `/api/v1/empresa/aprobaciones/${requests[0].id}/aprobar`,
        { huella: requests[0].huella },
        { "x-empresa-id": companyId },
      );
      check(
        selfApproval.status === 403 && selfApproval.body.error?.codigo === "CUATRO_OJOS",
        `the server refuses it too, without the page (${selfApproval.status} ${selfApproval.body.error?.codigo})`,
      );

      // The second treasury admin learns of them in the app, with no email set up, and decides from their own sign-in.
      const treasurerPage = await devicePage("treasurer");
      await treasurerPage.goto(`${BASE}/auth/login`);
      await treasurerPage.fill("#email", treasurerEmail);
      await treasurerPage.fill("#password", password);
      await treasurerPage.click("button[type=submit]");
      await treasurerPage.waitForURL("**/dashboard");
      await treasurerPage.waitForFunction(
        () => Number(document.querySelector("[data-testid=notification-bell]")?.getAttribute("data-unread")) >= 3,
      );
      await treasurerPage.goto(`${BASE}/dashboard/notifications`);
      const waitingNotices = treasurerPage
        .getByTestId("notification-row")
        .filter({ hasText: "A payment was submitted for your approval" });
      await waitingNotices.first().waitFor();
      check(
        (await waitingNotices.count()) === 3 &&
          flat(await waitingNotices.filter({ hasText: "$250.50" }).innerText()).includes(razonSocial) &&
          (await waitingNotices.first().getByRole("link").getAttribute("href")) === "/dashboard/treasury",
        "the other treasury admin has a notification for each payment, with the company, the amount and the way to Treasury",
      );
      await shot(treasurerPage, "approval-notifications");
      await treasurerPage.goto(`${BASE}/dashboard/treasury`);
      const treasurerRole = treasurerPage.getByTestId("company-active-role").filter({ hasText: razonSocial });
      await treasurerRole.getByTestId("company-act-as").click();
      await treasurerPage.waitForURL("**/dashboard");
      await treasurerPage.getByTestId("acting-for-banner").waitFor();
      await treasurerPage.goto(`${BASE}/dashboard/treasury`);
      const queue = treasurerPage.getByTestId("payment-approvals");
      const toApprove = waitingPayment(queue, "$250.50 MXN");
      await toApprove.waitFor();
      const facts = flat(await toApprove.innerText());
      check(
        /CLABE \d{3} \d{3} \d{11} \d/.test(facts) &&
          /Expires in 2[34] h/.test(facts) &&
          (await toApprove.getByTestId("approval-approve").isEnabled()),
        `the queue shows the exact amount, the full CLABE, who submitted it and when it expires (${facts.slice(0, 120)}…)`,
      );
      const goldToApprove = waitingPayment(queue, "$100.00 MXN");
      await goldToApprove.getByTestId("approval-approve").click();
      check(
        flat(await goldToApprove.getByTestId("approval-amount-note").innerText()).includes(`never more than ${goldRequest.carga.oro_maximo_mg} mg (0.5% above)`),
        "when approving a payment with gold, its card shows the 0.5% cap",
      );
      await shot(treasurerPage, "treasury-approvals");
      await goldToApprove.getByRole("button", { name: "Go back" }).click();
      const treasurerSession = await pageToken(treasurerPage);
      const approving = requests.find((r) => Number(r.carga.monto) === 250.5).id;
      expectFailure(`/api/v1/empresa/aprobaciones/${approving}/aprobar`);
      await toApprove.getByTestId("approval-approve").click();
      await toApprove.getByTestId("approval-approve-confirm").click();
      const approvalAction = await confirmOn(treasurerPage);
      await queue.getByTestId("approval-outcome").filter({ hasText: "Approved and paid" }).waitFor();
      await toApprove.waitFor({ state: "detached" });
      const paidOrder = sql(
        `SELECT o.monto::numeric(18,2) || '|' || s.estado || '|' || (o.sesion_id = '${sidOf(treasurerSession)}') || '|' ||
                (s.sesion_creacion_id = '${sidOf(actingToken)}')
           FROM kyc.solicitudes_pago_empresa s JOIN ifpe.spei_outbound o ON o.id = s.spei_outbound_id
          WHERE s.id = '${approving}'`,
      ).trim();
      check(
        approvalAction.includes("Approve and pay $250.50 MXN") &&
          paidOrder === "250.50|EJECUTADA|true|true" &&
          Number(await companyCash()) === 5000 - 2000 - 250.5,
        `approving asks to confirm it's you, pays it once, and records both sessions (${paidOrder})`,
      );
      const toReject = waitingPayment(queue, "$75.00 MXN");
      await toReject.getByTestId("approval-reject").click();
      await toReject.getByTestId("approval-reject-confirm").click();
      check(
        flat(await toReject.innerText()).includes("Say why, in 3 to 300 characters."),
        "a rejection needs its reason",
      );
      await toReject.getByTestId("approval-reason").fill("We do not need this one");
      await toReject.getByTestId("approval-reject-confirm").click();
      await toReject.waitFor({ state: "detached" });
      await actingPage.reload();
      const payWithGoldRow = waitingPayment(ownQueue, "$100.00 MXN");
      await payWithGoldRow.getByTestId("approval-cancel").click();
      await payWithGoldRow.getByTestId("approval-cancel-confirm").click();
      await payWithGoldRow.waitFor({ state: "detached" });
      const history = ownQueue.getByTestId("payment-approvals-history");
      await history.locator("summary").click();
      const decidedStates = await history
        .getByTestId("payment-decided")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-status")).sort());
      check(
        decidedStates.join() === "CANCELADA,EJECUTADA,RECHAZADA" &&
          flat(await history.innerText()).includes("Reason: We do not need this one") &&
          Number(await companyCash()) === 2749.5,
        `each decision stays in the history, and only the approved one was paid (${decidedStates.join(", ")})`,
      );
      await shot(actingPage, "treasury-approvals-decided");
      const makerNotices = (
        await (await fetch(`${API}/api/v1/wealth/notifications`, { headers: { authorization: `Bearer ${actingToken}` } })).json()
      ).notifications.filter((n) => n.name === razonSocial);
      check(
        makerNotices.map((n) => n.kind).join() === "COMPANY_PAYMENT_REJECTED,COMPANY_PAYMENT_APPROVED",
        `whoever submitted them is told what happened: approved, then rejected (${makerNotices.map((n) => n.kind).join(", ")})`,
      );
      await treasurerPage.close();
      await companyPage.close();

      recordingActing = false;
      const ownSession = (route) => route === "/yo" || route.startsWith("/auth/");
      const wrongHeader = actingCalls.filter(
        (c) => c.company !== (c.signedIn && !ownSession(c.route) ? companyId : null),
      );
      check(
        actingCalls.some((c) => c.route === "/tablero" && c.company === companyId) &&
          actingCalls.some((c) => c.route === "/legal/contratos/IFPE_CUENTA/aceptar" && c.company === companyId) &&
          actingCalls.some((c) => c.route === "/legal/contratos" && !c.signedIn && c.company === null) &&
          wrongHeader.length === 0,
        `acting for the company, each of the tab's ${actingCalls.length} API calls carries X-Empresa-Id except the person's own session and the public texts${wrongHeader.length ? `: ${JSON.stringify(wrongHeader.slice(0, 3))}` : ""}`,
      );
      await actingPage.getByTestId("acting-for-stop").click();
      await actingPage.waitForURL("**/dashboard/treasury");
      await actingPage.getByTestId("company-active-role").first().waitFor();
      check((await actingPage.getByTestId("acting-for-banner").count()) === 0, "back to their own vault: no banner");
      await actingPage.close();

      // A new Proof of Reserve cut still rebuilds every balance from the
      // ledger, the orders' legs included: a new account's first proof makes
      // the server cut again, over every account.
      const newcomer = `e2e-${runId}-cut@example.mx`;
      check((await apiRegister(newcomer, password)) === 201, "a new client registers through the API");
      const cutAfterTrading = await fetch(`${API}/api/v1/reserva/prueba`, {
        headers: { authorization: `Bearer ${await apiLogin(newcomer, password)}` },
      });
      check(
        cutAfterTrading.status === 200,
        `after trading, a new reserve cut covers every account (proof answered ${cutAfterTrading.status})`,
      );

      // The server ends the session (4001: expired or revoked): back to sign-in, no reconnection.
      await vaultSockets.at(-1).close({ code: 4001, reason: "sesión revocada" });
      await page.waitForURL("**/auth/login?expired=1");
      await page.waitForTimeout(1500);
      check(vaultSockets.length === 2, "a session the server ends (4001) signs out instead of reconnecting");
      await context.close();
      continue;
    }

    // Landing page with live reserve.
    await page.goto(BASE);
    await page.getByText("Reserve ratio").waitFor();
    await shot(page, "landing");
    check(await page.getByText("100%").first().isVisible(), "landing shows the live 100% reserve ratio");
    // LIC art. 105: only a credit institution may call itself a bank. The
    // landing and its metadata say what this is: a custody vault and treasury.
    const landingText = await page.locator("body").innerText();
    const description = (await page.locator('meta[name="description"]').getAttribute("content")) ?? "";
    check(
      !/\b(bank|banking|banco|banca)\b/i.test(`${landingText}\n${description}`) &&
        landingText.includes("Custody Vault & Treasury".toUpperCase()) &&
        landingText.includes("Bóveda de Custodia Patrimonial y Tesorería") &&
        description.includes("Custody Vault & Treasury"),
      "the landing and its metadata present a custody vault and treasury, never a bank",
    );

    // Protected route redirects to login.
    await page.goto(`${BASE}/dashboard`);
    await page.waitForURL("**/auth/login");
    check(true, "dashboard redirects unauthenticated visitors to login");

    // Registration: every new client starts with a PENDIENTE KYC file.
    await page.goto(`${BASE}/auth/register`);
    await page.fill("#nombre", "Murray");
    await page.fill("#paterno", "Rothbard");
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.fill("#confirm", password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/dashboard/verify");
    await page.getByTestId("onboarding-step-1").waitFor();
    check(true, "sign-up lands on the verification wizard (/dashboard/verify, step 1)");
    // The wizard lives in the dashboard: its header, not the banner that leads to it.
    await page.getByTestId("kyc-header-badge").and(page.locator("[data-status=PENDIENTE]")).waitFor();
    check(
      (await page.getByTestId("kyc-banner").count()) === 0,
      "the wizard does not repeat the KYC banner that leads to it",
    );
    // Old links (e-mails, bookmarks) still reach it.
    await page.goto(`${BASE}/auth/onboarding`);
    await page.waitForURL("**/dashboard/verify");
    await page.getByTestId("onboarding-step-1").waitFor();
    check(true, "the old /auth/onboarding address redirects to /dashboard/verify");

    // The dashboard is reachable but money movements are locked.
    await page.goto(`${BASE}/dashboard`);
    const banner = page.getByTestId("kyc-banner");
    await banner.waitFor();
    check((await banner.getAttribute("data-status")) === "PENDIENTE", "dashboard shows the KYC banner (pending)");
    const headerBadge = page.getByTestId("kyc-header-badge");
    await headerBadge.waitFor();
    check(
      (await headerBadge.getAttribute("data-status")) === "PENDIENTE" && (await headerBadge.innerText()).includes("Pending"),
      "header badge reads Pending",
    );
    // The vault stream is live for a brand-new account: its snapshot carries version 0.
    await streamStatus(page, "live");
    check(true, "the vault stream is live for a new account (snapshot at version 0)");
    // The Vault home offers no CLABE to deposit to: the bank would return the transfer.
    check(
      (await mainNav(page).getByRole("link", { name: "Vault", exact: true }).getAttribute("aria-current")) === "page",
      "the dashboard opens on the Vault tab",
    );
    await page.getByTestId("vault-deposit-locked").waitFor();
    check((await page.getByTestId("spei-copy").count()) === 0, "the vault offers no CLABE to copy until verified");
    await shot(page, "dashboard-kyc-pending");

    await openTab(page, "Account");
    await page.getByTestId("vault-available").filter({ hasText: "0.00" }).waitFor();
    check(await page.getByText("100% Fully Backed in Custody").isVisible(), "vault shows the 100% backed badge");
    check(
      (await page.getByTestId("deposit-locked").getAttribute("aria-disabled")) === "true",
      "deposit control is disabled until verified",
    );
    // Playwright treats aria-disabled as disabled, so force the click to prove it does nothing.
    await page.getByTestId("deposit-locked").click({ force: true });
    check((await page.locator("#demo-amount").count()) === 0, "clicking the locked deposit control opens no deposit form");
    await openTab(page, "Invest");
    check(await page.locator("#bridge-amount").isDisabled(), "investment amount is disabled until verified");
    check(
      await page.getByRole("button", { name: /Lock funds/ }).isDisabled(),
      "investment submit is disabled until verified",
    );

    // ---------------------------------------------------------------------
    // Onboarding step 1: personal data (a unique, valid identity).
    // ---------------------------------------------------------------------
    await page.getByTestId("kyc-banner-cta").click();
    await page.waitForURL("**/dashboard/verify");
    const step1 = page.getByTestId("onboarding-step-1");
    await step1.waitFor();
    check(true, "Complete verification opens the wizard");
    // A gold progress bar of four square segments; the first is current.
    const progress = await page.getByTestId("verify-progress").evaluate((nav) =>
      [...nav.querySelectorAll("li")].map((li) => {
        const bar = getComputedStyle(li.querySelector("span[aria-hidden]"));
        return { current: li.getAttribute("aria-current"), color: bar.backgroundColor, radius: bar.borderRadius };
      }),
    );
    check(
      progress.length === 4 &&
        progress[0].current === "step" &&
        progress[0].color === "rgb(234, 179, 8)" &&
        progress.slice(1).every((s) => s.current === null && s.color !== "rgb(234, 179, 8)") &&
        progress.every((s) => s.radius === "0px"),
      "a four-step progress bar fills step 1 in gold, with square segments",
    );
    const p = identity.profile;
    const d = p.domicilio;
    await page.fill("#nombres", p.nombres);
    await page.fill("#apellido-paterno", p.apellido_paterno);
    await page.fill("#apellido-materno", p.apellido_materno ?? "");
    await page.fill("#curp", p.curp);
    await page.fill("#rfc", p.rfc);
    await page.fill("#calle", d.calle);
    await page.fill("#numero-exterior", d.numero_exterior);
    await page.fill("#colonia", d.colonia);
    await page.fill("#municipio", d.municipio);
    await page.fill("#estado", d.estado);
    await page.fill("#codigo-postal", d.codigo_postal);
    await step1.getByText("Check digit OK").waitFor();
    check(
      (await step1.locator("[aria-invalid=true]").count()) === 0,
      `step 1 accepts the identity ${p.curp} / ${p.rfc} with no field errors`,
    );
    const born = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(`${identity.fechaNacimiento}T00:00:00Z`));
    check(
      (await step1.getByTestId("identity-birth-date").innerText()) === born &&
        (await step1.getByTestId("identity-nationality").innerText()) === "Mexican",
      `step 1 reads the date of birth (${born}) and the nationality from the CURP`,
    );
    await shot(page, "onboarding-1-personal");
    await page.getByRole("button", { name: "Save and continue" }).click();

    // ---------------------------------------------------------------------
    // Step 2: both sides of the INE (two different JPEGs) and its details.
    // ---------------------------------------------------------------------
    const step2 = page.getByTestId("onboarding-step-2");
    await step2.waitFor();
    check(true, "step 1 saves without warnings and advances to the INE step");
    check(
      (await step2.locator("input[name=documento][value=INE]").isChecked()) &&
        (await step2.locator("input[name=documento][value=PASAPORTE]").isDisabled()) &&
        (await step2.getByTestId("passport-note").isVisible()),
      "the INE is the document; the passport is shown as not yet available",
    );
    // Camera privacy: hiding the page turns the INE camera off, and closing it hands focus back.
    await step2.locator("#ine-frente-camera").click();
    const ineVideo = step2.locator("video[aria-label='Camera preview for the INE front']");
    await ineVideo.waitFor();
    await page.waitForFunction(
      () => {
        const v = document.querySelector("video[aria-label='Camera preview for the INE front']");
        return v instanceof HTMLVideoElement && v.srcObject instanceof MediaStream && v.videoWidth > 0;
      },
      undefined,
      { timeout: 15_000 },
    );
    const liveTracks = await page.evaluate(() => {
      const v = document.querySelector("video[aria-label='Camera preview for the INE front']");
      // Keep a handle on the stream to check its tracks after the page hides.
      window.__ineStream = v.srcObject;
      return window.__ineStream.getTracks().filter((t) => t.readyState === "live").length;
    });
    check(liveTracks > 0, "the INE camera preview is live");
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await step2.getByText("The camera was turned off").waitFor();
    const afterHide = await page.evaluate(() => {
      const v = document.querySelector("video[aria-label='Camera preview for the INE front']");
      const stillLive = window.__ineStream.getTracks().filter((t) => t.readyState === "live").length;
      delete window.__ineStream;
      delete document.visibilityState;
      delete document.hidden;
      return { srcObject: v?.srcObject ?? null, stillLive };
    });
    check(afterHide.srcObject === null && afterHide.stillLive === 0, "hiding the page stops the INE camera (no live tracks)");
    await step2.getByRole("button", { name: "Cancel" }).click();
    await page.waitForFunction(() => document.activeElement?.id === "ine-frente-camera");
    check(true, "closing the INE camera returns keyboard focus to the Use camera button");

    const front = await renderJpeg(page, "INE FRENTE", 200);
    const back = await renderJpeg(page, "INE REVERSO", 20);
    check(!front.equals(back) && front.length > 1024 && back.length > 1024, "generated two different JPEGs > 1 KB");
    await page.setInputFiles("#ine-frente-file", { name: "ine-frente.jpg", mimeType: "image/jpeg", buffer: front });
    // The back is dragged onto its card: the same path as an upload.
    const dropped = await page.evaluateHandle((b64) => {
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "ine-reverso.jpg", { type: "image/jpeg" }));
      return transfer;
    }, back.toString("base64"));
    await step2.getByTestId("ine-reverso-dropzone").dispatchEvent("drop", { dataTransfer: dropped });
    await step2.getByAltText("Captured front of your INE").waitFor();
    await step2.getByAltText("Captured back of your INE").waitFor();
    check(
      (await step2.getByTestId("ine-frente-dropzone").getAttribute("data-captured")) === "true" &&
        (await step2.getByTestId("ine-reverso-dropzone").getAttribute("data-captured")) === "true",
      "the front is uploaded and the back dropped onto its card, both previewed at once",
    );
    const thumbs = await step2.locator("img[alt^='Captured']").evaluateAll((imgs) => imgs.map((i) => i.src));
    check(
      thumbs.length === 2 && thumbs.every((s) => s.startsWith("data:image/jpeg;base64,")) && thumbs[0] !== thumbs[1],
      "both INE photos are re-encoded in the browser as distinct JPEGs",
    );
    const c = identity.credential;
    await page.fill("#clave-elector", c.clave_elector);
    await page.fill("#cic", c.cic);
    await page.fill("#identificador", c.identificador_ciudadano);
    await page.fill("#emision", String(c.emision));
    await page.fill("#vigencia", String(c.vigencia));
    await step2.getByText("Birth date and sex match your CURP").waitFor();
    check(
      (await step2.locator("[aria-invalid=true]").count()) === 0 && (await step2.getByText("Please double-check").count()) === 0,
      `INE details (voter key ${c.clave_elector}, ${c.emision}-${c.vigencia}) match the CURP with no warnings`,
    );
    await shot(page, "onboarding-2-ine");
    await step2.getByRole("button", { name: "Continue" }).click();

    // ---------------------------------------------------------------------
    // Step 3: biometric consent, the liveness check with the fake camera, and
    // the declarations. Nothing is submitted yet: the frames wait in the page.
    // ---------------------------------------------------------------------
    const step3 = page.getByTestId("onboarding-step-3");
    await step3.waitFor();
    const start = step3.getByRole("button", { name: "Start liveness check" });
    check(await start.isDisabled(), "liveness check cannot start without biometric consent");
    await page.check("#consentimiento");
    check(await start.isEnabled(), "biometric consent enables the liveness check");
    await shot(page, "onboarding-3-consent");
    let verifySent = false;
    page.on("request", (r) => {
      if (r.url().includes("/kyc/verificar") && r.method() === "POST") verifySent = true;
    });
    await start.click();
    // The countdown runs while the camera preview is live; then a random challenge.
    await step3.locator("video").and(page.locator("[aria-label='Camera preview (mirrored)']")).waitFor();
    await page.waitForFunction(
      () => {
        const v = document.querySelector("[data-testid=onboarding-step-3] video");
        return v instanceof HTMLVideoElement && v.videoWidth > 0 && !v.paused;
      },
      undefined,
      { timeout: 15_000 },
    );
    await shot(page, "onboarding-3-liveness-camera");
    await step3.getByTestId("liveness-captured").waitFor({ timeout: 45_000 });
    check(!verifySent, "the liveness check captures the frames without submitting them (that happens at the review)");
    // Camera released and nothing biometric persisted in the browser.
    const privacy = await page.evaluate(() => {
      const live = [...document.querySelectorAll("video")].some(
        (v) => v.srcObject instanceof MediaStream && v.srcObject.getTracks().some((t) => t.readyState === "live"),
      );
      const dump = (store) => Object.keys(store).map((k) => `${k}=${store.getItem(k)}`).join("\n");
      return {
        live,
        sessionKeys: Object.keys(sessionStorage),
        localKeys: Object.keys(localStorage),
        images: /data:image/.test(dump(sessionStorage) + dump(localStorage)),
      };
    });
    check(!privacy.live, "the camera is released once the frames are captured (no live track)");
    check(
      privacy.sessionKeys.length === 1 &&
        privacy.sessionKeys[0] === "synthetic-capital-session" &&
        privacy.localKeys.length === 0 &&
        !privacy.images,
      `browser storage holds only the session and no image data (session: ${privacy.sessionKeys.join(",")}; local: ${privacy.localKeys.join(",")})`,
    );
    // The three declarations have no defaults: Continue says what is missing.
    await step3.getByTestId("step3-continue").click();
    await step3.locator("#ocupacion[aria-invalid=true]").waitFor();
    check(
      (await step3.locator("#origen-recursos[aria-invalid=true]").count()) === 1 &&
        (await step3.locator("#declara-pep-error").count()) === 1 &&
        (await page.evaluate(() => document.activeElement?.id)) === "ocupacion",
      "occupation, source of funds and PEP must be answered: Continue flags all three and focuses the first",
    );
    await page.fill("#ocupacion", "Economist");
    await page.selectOption("#origen-recursos", "SALARIO");
    await page.check("#declara-pep-si");
    await step3.getByTestId("pep-note").waitFor();
    check(true, "a yes to PEP explains that a person on the team approves the file");
    await page.check("#declara-pep-no");
    check(
      (await step3.getByTestId("pep-note").count()) === 0 && (await step3.locator("[aria-invalid=true]").count()) === 0,
      "the declarations are complete (occupation, salary, not a PEP)",
    );
    await shot(page, "onboarding-3-declarations");
    await step3.getByTestId("step3-continue").click();

    // ---------------------------------------------------------------------
    // Step 4: review, the three agreements, and Submit for Verification.
    // ---------------------------------------------------------------------
    const step4 = page.getByTestId("onboarding-step-4");
    await step4.waitFor();
    const sections = step4.getByTestId("review-section");
    check(
      (await sections.count()) === 3 &&
        (await sections.nth(0).innerText()).includes(p.curp) &&
        (await sections.nth(1).innerText()).includes(c.clave_elector) &&
        (await sections.nth(2).getByText("Economist").isVisible()) &&
        (await sections.nth(2).getByText("Salary or wages").isVisible()),
      "the review shows identity, ID and liveness/funds as entered, each with Edit",
    );
    const submit = step4.getByTestId("submit-verification");
    check(await submit.isDisabled(), "Submit for Verification stays disabled until the three agreements are accepted");
    check(
      (await step4.getByTestId("agreement").count()) === 3 &&
        (await step4.getByTestId("agreements-version").innerText()).includes("2026-11"),
      "the three agreements in force (version 2026-11) are listed, each to accept on its own",
    );
    await page.check("#acuerdo-contrato-cuenta");
    await page.check("#acuerdo-aviso-privacidad");
    check(await submit.isDisabled(), "two of three agreements are not enough");
    await page.check("#acuerdo-declaracion-veracidad");
    check(await submit.isEnabled(), "accepting the three agreements enables Submit for Verification");
    await page.mouse.move(0, 0);
    const submitStyle = await submit.evaluate((el) => ({
      color: getComputedStyle(el).backgroundColor,
      radius: getComputedStyle(el).borderRadius,
    }));
    check(
      submitStyle.color === "rgb(234, 179, 8)" && submitStyle.radius === "0px",
      "Submit for Verification is a square, solid gold button",
    );
    await shot(page, "onboarding-4-review");
    const verify = page.waitForResponse((r) => r.url().includes("/kyc/verificar") && r.request().method() === "POST", {
      timeout: 45_000,
    });
    // The file the page reloads right after the verification (GET /kyc/expediente).
    const reloaded = page.waitForResponse(
      (r) => verifySent && r.url().includes("/kyc/expediente") && r.request().method() === "GET",
      { timeout: 60_000 },
    );
    // Gone if anything reloads the page from here on: the unlock must not need one.
    await page.evaluate(() => {
      window.__sameDocument = true;
    });
    await submit.click();
    const response = await verify;
    const sent = JSON.parse(response.request().postData() ?? "{}");
    const frames = sent.selfie?.frames ?? [];
    check(
      sent.consentimiento_biometrico === true && frames.length >= 3 && frames.length <= 8 && new Set(frames).size === frames.length,
      `POST /kyc/verificar carries consent and ${frames.length} distinct camera frames`,
    );
    check(
      sent.ine?.frente !== sent.ine?.reverso && !frames.includes(sent.ine?.frente) && !frames.includes(sent.ine?.reverso),
      "INE front, back and selfie frames are all different images",
    );
    check(
      sent.declaraciones?.ocupacion === "Economist" &&
        sent.declaraciones?.origen_recursos === "SALARIO" &&
        sent.declaraciones?.declara_pep === false,
      "POST /kyc/verificar carries the declarations (occupation, source of funds, not a PEP)",
    );
    check(
      sent.contratos?.version === "2026-11" &&
        [...(sent.contratos?.documentos ?? [])].sort().join() ===
          "AVISO_PRIVACIDAD,CONTRATO_CUENTA,DECLARACION_VERACIDAD",
      "POST /kyc/verificar carries the three agreements accepted at version 2026-11",
    );
    const verdict = await response.json();
    check(
      response.status() === 200 && verdict.resultado?.resultado === "APROBADO",
      `verification answered ${response.status()} ${
        verdict.resultado?.resultado ?? [verdict.error?.codigo, verdict.error?.mensaje].filter(Boolean).join(": ")
      }`.trim(),
    );
    const file = await (await reloaded).json();
    // Score or threshold as a decimal ("0.6512") inside any finding would leak them too.
    const findings = [
      ...(verdict.resultado.detalles ?? []),
      ...(file.ultimo_resultado?.detalles_fallo ?? []),
      ...(file.motivo_rechazo ? [{ mensaje: file.motivo_rechazo }] : []),
    ];
    check(
      verdict.resultado.score_similitud === null &&
        file.estado_kyc === "VERIFICADO" &&
        file.ultimo_resultado?.score_similitud === null &&
        file.ultimo_resultado?.umbral_aplicado === null &&
        findings.every((d) => !/\b0\.\d{2,}/.test(d.mensaje)),
      "the face-match score and threshold are not disclosed to the client (fields or findings)",
    );
    check(
      file.ocupacion === "Economist" &&
        file.origen_recursos === "SALARIO" &&
        file.declara_pep === false &&
        file.contratos_version === "2026-11" &&
        typeof file.contratos_aceptados_en === "string",
      `the file keeps the declarations and the agreements' version and time (${file.contratos_aceptados_en})`,
    );

    // ---------------------------------------------------------------------
    // Status: verified at once in demo mode, and unlocked in place.
    // ---------------------------------------------------------------------
    const status = page.getByTestId("onboarding-status");
    await status.waitFor();
    const statusBadge = status.getByTestId("kyc-status-badge");
    await statusBadge.and(page.locator("[data-status=VERIFICADO]")).waitFor();
    check(true, "status badge reads VERIFICADO");
    await status.getByText("Your identity is verified").waitFor();
    check(await status.getByText("Approved", { exact: true }).isVisible(), "last verification shows Approved");
    check(
      (await status.getByText(/^Face match/).count()) === 0,
      "status page shows no face-match score or row (the API withholds it)",
    );
    // The dashboard reloads its summary by itself: the header follows without a page reload.
    await page.getByTestId("kyc-header-badge").and(page.locator("[data-status=VERIFICADO]")).waitFor();
    check(
      await page.evaluate(() => window.__sameDocument === true),
      "the header reads Verified as soon as the file is approved, with no page reload",
    );
    check(
      (await status.getByTestId("verified-add-funds").getAttribute("href")) === "/dashboard/account",
      "the verified status offers to add funds (Account tab)",
    );
    await shot(page, "onboarding-5-status");
    await status.getByRole("button", { name: "Go to dashboard" }).click();
    await page.waitForURL("**/dashboard");

    // ---------------------------------------------------------------------
    // Dashboard, unlocked.
    // ---------------------------------------------------------------------
    await page.getByTestId("kyc-header-badge").and(page.locator("[data-status=VERIFICADO]")).waitFor();
    check((await page.getByTestId("kyc-banner").count()) === 0, "KYC banner is gone once verified");

    // The Vault offers the CLABE: one tap copies it, on a solid yellow button.
    // (The pointer moves away first: a hover would brighten the yellow.)
    await page.mouse.move(0, 0);
    const copy = page.getByTestId("spei-copy");
    await copy.waitFor();
    check(
      (await copy.evaluate((el) => getComputedStyle(el).backgroundColor)) === "rgb(234, 179, 8)",
      "Copy CLABE is solid Synthetic Capital Yellow",
    );
    await copy.click();
    await copy.filter({ hasText: "Copied!" }).waitFor();
    check(true, "Copy CLABE confirms the copy");
    check((await page.getByTestId("asset-list-empty").count()) === 1, "the asset list shows its empty state");
    check(
      (await page.getByTestId("asset-list-discover").getAttribute("href")) === "/dashboard/discover",
      "with nothing held, the asset list points to Discover",
    );

    await openTab(page, "Account");
    check((await page.getByTestId("deposit-locked").count()) === 0, "deposit control is unlocked");
    check(
      (await page.getByTestId("withdraw-locked").count()) === 0 &&
        (await page.getByTestId("withdraw-open").count()) === 1,
      "the Withdraw button is unlocked",
    );
    check(
      await page.evaluate(() => window.__sameDocument === true),
      "deposits and withdrawals unlocked in the same document the verification ran in (no reload)",
    );

    // Demo SPEI deposit.
    await page.getByRole("button", { name: /Add funds/ }).click();
    await page.fill("#demo-amount", "25,000");
    await page.getByRole("button", { name: "Deposit", exact: true }).click();
    await page.getByTestId("vault-available").filter({ hasText: "25,000.00" }).waitFor();
    check(true, "simulated deposit credits the vault");

    // IFPE -> SOFOM bridge.
    await openTab(page, "Invest");
    check(await page.locator("#bridge-amount").isEnabled(), "investment form is enabled once verified");
    check(
      await page.evaluate(() => window.__sameDocument === true),
      "the investment form unlocked with no page reload either",
    );
    await page.fill("#bridge-amount", "10000");
    await page.getByText("182d").click();
    await page.getByText("You receive").waitFor();
    check(await page.getByText("366.53").first().isVisible(), "bridge preview shows ACT/360 interest (366.53)");
    await page.getByLabel(/no early withdrawal/).check();
    await page.getByRole("button", { name: /Lock funds/ }).click();
    await page.getByText(/Contract #\d+ created/).waitFor();
    // The receipt adds the ISR the SOFOM will withhold from that interest when it pays (LISR art. 54,
    // migration 0033): the server's projection, exact, as the position reports it for the contract.
    const bridgeToken = await pageToken(page);
    const bridgePosition = await (
      await fetch(`${API}/api/v1/sofom/posicion`, { headers: { authorization: `Bearer ${bridgeToken}` } })
    ).json();
    const bridgeIsr = bridgePosition.isr_contratos.find((i) => i.proyectado);
    const receiptIsr = flat(await page.getByTestId("bridge-receipt-isr").innerText());
    check(
      bridgeIsr !== undefined &&
        formatMoney(bridgeIsr.interes) === "$366.53" &&
        toUnits(bridgeIsr.isr) > 0n &&
        toUnits(bridgeIsr.interes_neto) === toUnits(bridgeIsr.interes) - toUnits(bridgeIsr.isr) &&
        toUnits(bridgePosition.isr_al_vencimiento) === toUnits(bridgeIsr.isr) &&
        receiptIsr.includes(formatMoneyExact(bridgeIsr.interes)) &&
        receiptIsr.includes(formatMoneyExact(bridgeIsr.isr)) &&
        receiptIsr.includes(formatMoneyExact(bridgeIsr.interes_neto)),
      `the receipt shows the gross interest, the ISR withheld at maturity (${formatMoneyExact(bridgeIsr?.isr ?? "0")}, projected) and the net, as the position projects them`,
    );
    await page.getByTestId("sofom-locked").filter({ hasText: "10,000.00" }).waitFor();
    await openTab(page, "Account");
    await page.getByTestId("vault-available").filter({ hasText: "15,000.00" }).waitFor();
    check(true, "bridge moves 10,000 from the vault into a mutuum contract");

    // The mocked yield and debit card are off (SHOW_MOCK_PRODUCTS, lib/config.ts): no yield, no
    // card, and Withdraw beside the cash it can draw on.
    await page.getByTestId("withdraw-available").filter({ hasText: "$15,000.00" }).waitFor();
    check(
      (await page.getByTestId("cash-yield").count()) === 0 &&
        (await page.getByTestId("card-management").count()) === 0 &&
        !/sovereign yield|saveback|7\.25%/i.test(await page.locator("main").innerText()),
      "the Account tab shows no yield and no card, and offers Withdraw beside the 15,000.00 available",
    );
    await shot(page, "account-wealth-desktop");

    // Proof of Reserve: the Solvency Explorer, on a fresh snapshot that holds
    // the deposit and the transfer to fixed term (15,000 cash, no positions).
    const snapshot = await freshCut(`e2e-${runId}-por1@example.mx`, password);
    await openTab(page, "Reserve");
    await page.getByTestId("solvency-header").and(page.locator("[data-status=loaded]")).waitFor();
    check(
      (await page.getByTestId("reserve-root").innerText()).trim() === snapshot.merkle_root,
      "the solvency header shows the latest published reserve root",
    );
    check(
      (await page.getByTestId("reserve-ratio").innerText()).trim() === "100.00%",
      "the reserve ratio reads 100.00%",
    );
    const custody = await page.getByTestId("custody-total").getAttribute("data-amount");
    const owed = await page.getByTestId("liabilities-total").getAttribute("data-amount");
    check(
      custody === snapshot.total_reserva && owed === snapshot.total_pasivo && custody === owed,
      `custody assets equal client liabilities (${owed})`,
    );
    const headerText = await page.getByTestId("solvency-header").innerText();
    check(
      snapshot.secuencia_mercado !== null &&
        headerText.includes(`#${snapshot.secuencia_ledger}`) &&
        headerText.includes(`#${snapshot.secuencia_mercado}`),
      `the snapshot is anchored to the cash and market ledgers (#${snapshot.secuencia_ledger}, #${snapshot.secuencia_mercado})`,
    );
    // What Copy root puts on the clipboard is the root.
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = (text) => {
        window.__copiedRoot = text;
        return write(text);
      };
    });
    await page.getByTestId("copy-root").click();
    await page.getByTestId("copy-root").filter({ hasText: "Copied" }).waitFor();
    check(
      (await page.evaluate(() => window.__copiedRoot)) === snapshot.merkle_root,
      "Copy root copies the published root",
    );
    // The leaf auditor: the leaf as published and what it commits to.
    const leafAuditor = page.getByTestId("leaf-auditor");
    await leafAuditor.getByTestId("leaf-hash").waitFor();
    const publishedLeaf = (await leafAuditor.getByTestId("leaf-hash").innerText()).trim();
    check(
      /^[0-9a-f]{64}$/.test(publishedLeaf) && /as published/i.test(await leafAuditor.getByTestId("leaf-hash-source").innerText()),
      "the leaf auditor shows the leaf hash as published",
    );
    check(
      (await leafAuditor.getByTestId("leaf-total").innerText()).includes("15,000.00") &&
        (await leafAuditor.getByTestId("balance-line").count()) === 1,
      "the leaf commits to 15,000.00, all of it available cash",
    );
    check(
      (await page.getByTestId("position-row").count()) === 0,
      "no asset positions yet: nothing else in the snapshot is this client's",
    );
    await page.getByTestId("trace-idle").waitFor();
    const verifyButton = page.getByTestId("verify-inclusion");
    await page.mouse.move(0, 0);
    const verifyStyle = await verifyButton.evaluate((el) => ({
      color: getComputedStyle(el).backgroundColor,
      radius: getComputedStyle(el).borderRadius,
    }));
    check(
      verifyStyle.color === "rgb(234, 179, 8)" && verifyStyle.radius === "0px",
      "Verify My Inclusion is a square, solid gold button",
    );
    await shot(page, "reserve-before");
    await verifyButton.click();
    const proof = page.getByTestId("proof-verdict");
    await proof.and(page.locator("[data-status=verified]")).waitFor({ timeout: 15_000 });
    check((await proof.innerText()).includes("Verified"), "browser verifies the Merkle proof against the published root");
    await page.getByTestId("match-seal").and(page.locator("[data-status=match]")).waitFor();
    check(
      (await page.getByTestId("computed-root").innerText()).trim() === snapshot.merkle_root &&
        (await page.getByTestId("published-root").innerText()).trim() === snapshot.merkle_root,
      "the trace ends on the published root, under the cryptographic match seal",
    );
    check(
      (await leafAuditor.getByTestId("leaf-hash").innerText()).trim() === publishedLeaf &&
        /recomputed in your browser/i.test(await leafAuditor.getByTestId("leaf-hash-source").innerText()),
      "the browser recomputes the same leaf hash",
    );
    const levels = await page.getByTestId("trace-level").count();
    check(
      levels >= 1 && levels <= Math.ceil(Math.log2(snapshot.num_hojas)),
      `the trace shows each level from the leaf to the root (${levels} for ${snapshot.num_hojas} leaves)`,
    );
    await page.getByText("Server check: agrees").waitFor();
    check(true, "server-side verification agrees");
    await shot(page, "reserve-verified");

    // Immutable ledger feed.
    await openTab(page, "Account");
    const rows = page.locator("tbody tr");
    await rows.nth(1).waitFor();
    check((await rows.count()) === 2, "ledger feed lists the deposit and the transfer to fixed term");
    check(await page.getByText("To fixed term").isVisible(), "ledger labels the bridge movement");
    await rows.first().click();
    await page.getByText("Previous hash (chain link)").waitFor();
    check(true, "ledger row expands to show the hash chain");
    await shot(page, "dashboard-account");

    // The Vault home after it all: 15,000 cash and 10,000 invested, and the cash line drawn in yellow.
    await openTab(page, "Vault");
    await page.getByRole("button", { name: "Refresh balances" }).click();
    await page.getByTestId("vault-total").filter({ hasText: "25,000" }).waitFor();
    const line = page.getByTestId("portfolio-line");
    await line.waitFor();
    check(
      (await line.evaluate((el) => getComputedStyle(el).stroke)) === "rgb(234, 179, 8)",
      "the balance line is drawn in Synthetic Capital Yellow",
    );
    check(
      (await page.getByTestId("portfolio-chart").innerText()).includes("15,000.00"),
      "the chart reads the current cash balance",
    );
    await shot(page, "vault-desktop-first-pass");

    // A dishonest server: a private root (differs from the public copy of the
    // cut) or a leaf for another account must both fail in the browser.
    await openTab(page, "Reserve");
    await page.getByTestId("verify-inclusion").click();
    await page.getByTestId("proof-verdict").waitFor({ timeout: 15_000 });
    const tamper = async (pattern, edit) => {
      await page.route(pattern, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: edit(await response.json()) });
      });
      await page.getByRole("button", { name: "Verify again" }).click();
      await page.getByTestId("proof-verdict").filter({ hasText: "Verification failed" }).waitFor({ timeout: 15_000 });
      const issues = await page.getByTestId("proof-issues").innerText();
      await page.unroute(pattern);
      return issues;
    };
    let issues = await tamper("**/api/v1/reserva/cortes/*", (cut) => ({ ...cut, merkle_root: "00".repeat(32) }));
    check(issues.includes("public copy"), "a root that differs from the public cut fails verification");
    check(
      (await page.getByTestId("match-seal").getAttribute("data-status")) === "mismatch",
      "against a private root the trace ends without the match seal",
    );
    issues = await tamper("**/api/v1/reserva/prueba", (pr) => ({
      ...pr,
      hoja: { ...pr.hoja, cuenta_id: "00000000-0000-4000-8000-000000000000" },
    }));
    check(issues.includes("different account"), "a proof for another account fails verification");

    // Overdraft attempt through the bridge is blocked client-side. Back on the
    // Invest tab the form starts fresh (the receipt stayed with the old page).
    await openTab(page, "Invest");
    await page.fill("#bridge-amount", "15000.01");
    check(await page.getByText("More than your available vault balance.").isVisible(), "bridge blocks amounts above the balance");

    // ---------------------------------------------------------------------
    // Asset pages, by their address (/dashboard/asset/{ticker}).
    // ---------------------------------------------------------------------
    const quoteCalls = [];
    page.on("request", (r) => {
      if (r.method() === "GET" && r.url().includes("/api/v1/market/quote/")) quoteCalls.push(r);
    });
    await page.goto(`${BASE}/dashboard/asset/AUG1`);
    const assetDetail = page.getByTestId("asset-detail");
    await assetDetail.waitFor();
    check(
      quoteCalls.length === 1 &&
        quoteCalls[0].url().endsWith("/api/v1/market/quote/AUG1") &&
        (await quoteCalls[0].allHeaders())["x-sesion-id"] === sidOf(await pageToken(page)) &&
        (await quoteCalls[0].allHeaders()).authorization === undefined,
      "the asset's page loads its quote naming its session, with the token only in the cookie",
    );
    check(
      (await assetDetail.innerText()).includes("$1,612.40 MXN, +0.84% in 24 hours") &&
        (await page.getByTestId("asset-simulated").isVisible()),
      "AUG1 shows its quote ($1,612.40, +0.84%) and says the prices are simulated",
    );
    check(
      (await mainNav(page).getByRole("link", { name: "Vault", exact: true }).getAttribute("aria-current")) === "page" &&
        (await page.getByRole("heading", { level: 1 }).innerText()) === "Vault",
      "an asset's page belongs to the Vault (current tab and title)",
    );
    check(await page.getByRole("button", { name: "Sell", exact: true }).isDisabled(), "Sell is disabled without a position");
    await shot(page, "asset-desktop");

    // The pro chart: a gold line over the month by default; candles on demand, over the same window and axes.
    const chart = page.getByTestId("pro-chart");
    const legend = page.getByTestId("chart-legend");
    check(
      (await chart.getAttribute("data-mode")) === "line" &&
        (await page.getByTestId("asset-line").count()) === 1 &&
        (await page.getByTestId("chart-volume").isVisible()) &&
        (await page.getByTestId("chart-last-price").innerText()) === "$1,612.40" &&
        /^High \$[\d,.]+ Low \$[\d,.]+ Range [+−]?[\d.]+%$/.test(flat(await legend.innerText())),
      "the chart opens as a gold line over the month: high, low and change above, volume below, $1,612.40 tagged",
    );
    await page.getByTestId("chart-mode").getByRole("button", { name: "Candles" }).click();
    await chart.and(page.locator("[data-mode=candles]")).waitFor();
    const days = await page.getByTestId("candle").count();
    check(
      (await chart.getAttribute("data-interval")) === "1d" &&
        days >= 30 &&
        days <= 32 &&
        (await page.getByTestId("asset-line").count()) === 0 &&
        /^DAILY O \$[\d,.]+ H \$[\d,.]+ L \$[\d,.]+ C \$1,612\.40 /.test(flat(await legend.innerText())),
      `Candles draws the month as ${days} daily candles; the legend reads the forming one, closing at $1,612.40`,
    );
    const plot = page.getByTestId("chart-plot");
    const plotBox = await plot.boundingBox();
    await page.mouse.move(plotBox.x + plotBox.width * 0.5, plotBox.y + plotBox.height * 0.4);
    await page.getByTestId("chart-crosshair").waitFor();
    const tagged = await page.getByTestId("chart-price-tag").innerText();
    check(
      /^\$[\d,]+\.\d{2}$/.test(tagged) &&
        tagged === (await page.getByTestId("asset-price").innerText()) &&
        (await page.getByTestId("chart-time-tag").innerText()) === (await page.getByTestId("asset-focus-date").innerText()) &&
        flat(await legend.innerText()).includes(`C ${tagged} `),
      `the crosshair snaps to a candle: its close (${tagged}) on the price axis and in the headline, its day on both, its prices in the legend`,
    );
    await shot(page, "asset-candles-desktop");
    await page.mouse.move(0, 0);
    await page.getByTestId("chart-crosshair").waitFor({ state: "detached" });
    await plot.focus();
    await page.keyboard.press("End");
    await chart.locator("p[aria-live]").filter({ hasText: "daily candle: opened" }).filter({ hasText: "closed $1,612.40" }).waitFor();
    await page.keyboard.press("Escape");
    check(true, "the keyboard reads the candles too: End announces the forming one, which closes at $1,612.40");
    for (const [range, interval, low, high, chip] of [
      ["the last day", "30m", 48, 49, "30 MIN"],
      ["the last week", "4h", 42, 43, "4 HOURS"],
      ["the last year", "1w", 52, 54, "WEEKLY"],
    ]) {
      await page.getByRole("button", { name: `Show ${range}` }).click();
      await chart.and(page.locator(`[data-interval="${interval}"]`)).waitFor();
      const count = await page.getByTestId("candle").count();
      check(
        count >= low && count <= high && flat(await legend.innerText()).startsWith(`${chip} O `),
        `over ${range} the candles last ${chip.toLowerCase()} (${count} of them)`,
      );
    }
    await page.getByRole("button", { name: "Show the last month" }).click();
    await page.getByTestId("asset-back").click();
    await page.waitForURL("**/dashboard");
    check(true, "Back to vault returns to the Vault");

    expectFailure("/api/v1/market/quote/ZZZ9");
    await page.goto(`${BASE}/dashboard/asset/ZZZ9`);
    await page.getByTestId("asset-notice").filter({ hasText: "There is no asset with the ticker ZZZ9." }).waitFor();
    check(quoteCalls.length === 2, "an unknown ticker shows No such asset (the API answers 404)");
    await page.goto(`${BASE}/dashboard/asset/gold`);
    await page.getByTestId("asset-notice").filter({ hasText: "This address does not name an asset." }).waitFor();
    check(quoteCalls.length === 2, "an address that is not a ticker shows No such asset without calling the API");
    await page.route("**/api/v1/market/quote/AUG1", (route) =>
      route.request().method() === "GET" ? route.fulfill(apiRefusal(503, "MERCADO_NO_DISPONIBLE")) : route.continue(),
    );
    expectFailure("/api/v1/market/quote/AUG1");
    await page.goto(`${BASE}/dashboard/asset/AUG1`);
    await page.getByTestId("asset-notice").filter({ hasText: "The market is not open yet" }).waitFor();
    await page.unroute("**/api/v1/market/quote/AUG1");
    check(true, "without live prices (503) the asset's page says the market is not open yet");
    await page.getByRole("link", { name: "Go to your vault" }).click();
    await page.waitForURL("**/dashboard");

    // ---------------------------------------------------------------------
    // Discover: the catalog, its search, and a first buy from it.
    // ---------------------------------------------------------------------
    await openTab(page, "Discover");
    const marketRows = page.getByTestId("market-row");
    await marketRows.first().waitFor();
    /** Waits until the list shows exactly these tickers, in this order. */
    const listing = (tickers) =>
      page.waitForFunction(
        (expected) =>
          JSON.stringify(
            [...document.querySelectorAll("[data-testid=market-row]")].map((r) => r.getAttribute("data-ticker")),
          ) === expected,
        JSON.stringify(tickers),
      );
    const TRENDING = ["STSLA", "AUG1", "CETES28", "AGT1", "SCT28"];
    await listing(TRENDING);
    check(true, "Discover lists the whole catalog, most traded first (STSLA, AUG1, CETES28, AGT1, SCT28)");
    check(
      (await page.getByRole("heading", { level: 1 }).innerText()) === "Discover" &&
        (await page.getByTestId("market-list").getByRole("heading", { name: "Trending" }).count()) === 1 &&
        (await page.getByTestId("discover-simulated").isVisible()),
      "the Discover tab is titled, its list is Trending, and it says the prices are simulated",
    );
    // The day's top movers and the collections, from the catalog alone.
    const quotesBefore = quoteCalls.length;
    const mover = (kind) => page.getByTestId("top-mover").and(page.locator(`[data-kind=${kind}]`));
    check(
      (await mover("gainer").getAttribute("data-ticker")) === "AUG1" &&
        (await mover("gainer").getByTestId("top-mover-change").innerText()) === "+0.84%" &&
        (await mover("gainer").getAttribute("href")) === "/dashboard/asset/AUG1" &&
        (await mover("loser").getAttribute("data-ticker")) === "STSLA" &&
        (await mover("loser").getByTestId("top-mover-change").innerText()) === "−2.40%",
      "Top movers: gold leads the day (+0.84%), the synthetic Tesla trails it (−2.40%); each opens its asset",
    );
    const collection = (id) => page.getByTestId("collection").and(page.locator(`[data-collection=${id}]`));
    check(
      (await collection("hard-assets").getByTestId("collection-tickers").innerText()) === "AUG1 · AGT1" &&
        (await collection("hard-assets").getByTestId("collection-change").innerText()) === "+0.16%" &&
        (await collection("synthetic-equities").getByTestId("collection-tickers").innerText()) === "STSLA" &&
        (await collection("fixed-income").getByTestId("collection-tickers").innerText()) === "CETES28 · SCT28" &&
        (await collection("fixed-income").getByTestId("collection-change").innerText()) === "+0.01%",
      "Collections list their assets, most traded first, and their equal-weight change (Hard Assets +0.16%, Fixed Income +0.01%)",
    );
    await page.mouse.move(0, 0);
    await shot(page, "discover-desktop");

    const search = page.getByTestId("market-search");
    for (const [query, tickers] of [
      ["gold", ["AUG1"]],
      ["CETES", ["CETES28"]],
      ["fixed income", ["CETES28", "SCT28"]],
      ["tsla", ["STSLA"]],
    ]) {
      await search.fill(query);
      await listing(tickers);
    }
    check(
      (await page.getByTestId("top-movers").count()) === 0 && (await page.getByTestId("collections").count()) === 0,
      "the search finds assets by name, ticker or class, whatever the case; the highlights step aside meanwhile",
    );
    await search.fill("bitcoin");
    await page.getByTestId("discover-no-match").waitFor();
    check(
      (await page.getByTestId("discover-status").textContent()) === "No assets match bitcoin",
      "a search with no match says so, on screen and to screen readers",
    );
    await page.getByTestId("discover-no-match").getByRole("button", { name: "Clear search" }).click();
    await listing(TRENDING);
    check(
      await search.evaluate((field) => field === document.activeElement && field.value === ""),
      "Clear search empties the field and leaves the focus in it",
    );

    // The screener: a collection presets the asset class, the toggles narrow further,
    // and each toggle shows what it would leave (the search and the other row included).
    const option = (value) => page.getByTestId("screener-option").and(page.locator(`[data-value="${value}"]`));
    const leaves = (value) => option(value).getByTestId("screener-option-count").innerText();
    const shownOf = async () => flat(await page.getByTestId("screener-count").innerText());
    await collection("hard-assets").click();
    await listing(["AUG1", "AGT1"]);
    check(
      (await collection("hard-assets").getAttribute("aria-pressed")) === "true" &&
        (await option("Commodity").getAttribute("aria-pressed")) === "true" &&
        (await shownOf()) === "2 of 5 assets" &&
        (await page.getByTestId("market-list").getByRole("heading", { name: "Screener" }).count()) === 1 &&
        (await leaves("up")) === "1" &&
        (await leaves("down")) === "1",
      "Hard Assets sets the screener to Commodities: gold and silver, one rising and one falling",
    );
    await option("up").click();
    await listing(["AUG1"]);
    await page.getByTestId("discover-status").filter({ hasText: "1 asset matches these filters" }).waitFor();
    check(
      (await shownOf()) === "1 of 5 assets" &&
        flat(await page.getByTestId("market-list-summary").innerText()) ===
          "Commodities · Positive 24h · most traded first" &&
        (await option("Equity").isDisabled()) &&
        (await leaves("Equity")) === "0",
      "Positive narrows Hard Assets to gold; Equities, all falling, would leave nothing and waits disabled",
    );
    await page.mouse.move(0, 0);
    await shot(page, "discover-screener-desktop");
    await collection("fixed-income").click();
    await listing(["CETES28"]);
    check(
      (await collection("hard-assets").getAttribute("aria-pressed")) === "false" &&
        (await collection("fixed-income").getAttribute("aria-pressed")) === "true" &&
        (await option("up").getAttribute("aria-pressed")) === "true",
      "Fixed Income replaces Hard Assets and keeps Positive: CETES rose; the flat T-bill (0.00%) stays out",
    );
    await search.fill("tesla");
    await page.getByTestId("discover-no-match").waitFor();
    check(
      (await page.getByTestId("discover-status").textContent()) === "No assets match tesla with these filters",
      "a search the filters exclude says so, on screen and to screen readers",
    );
    await page.getByTestId("discover-no-match").getByRole("button", { name: "Clear filters" }).click();
    await listing(["STSLA"]);
    check(
      (await page.getByTestId("market-list").getByRole("heading", { name: "Results" }).count()) === 1 &&
        (await page.getByTestId("screener-clear").count()) === 0,
      "Clear filters keeps the search: the Tesla share",
    );
    await option("Equity").click();
    await listing(["STSLA"]);
    check(quoteCalls.length === quotesBefore, "movers, collections and the screener need no request beyond the catalog");

    // A first buy, from Discover: a fraction of a synthetic Tesla share.
    await search.fill("tesla");
    await listing(["STSLA"]);
    await marketRows.first().click();
    await page.waitForURL("**/dashboard/asset/STSLA");
    const assetBack = page.getByTestId("asset-back");
    await page.getByTestId("asset-detail").waitFor();
    check(
      (await mainNav(page).getByRole("link", { name: "Discover", exact: true }).getAttribute("aria-current")) === "page" &&
        (await page.getByRole("heading", { level: 1 }).innerText()) === "Discover" &&
        (await assetBack.getAttribute("href")) === "/dashboard/discover" &&
        /back to discover/i.test(await assetBack.innerText()),
      "an asset opened from Discover stays under Discover, and its Back link returns there",
    );
    // AUG1's page was left in candles: this device remembers it.
    await page.getByTestId("pro-chart").and(page.locator("[data-mode=candles]")).waitFor();
    check(true, "the chart type is remembered on this device: STSLA opens as candles, as AUG1 was left");
    await page.getByTestId("chart-mode").getByRole("button", { name: "Line" }).click();
    await page.getByTestId("asset-line").waitFor();
    // The order types first. A limit or a stop takes its price on the same
    // numpad, a savings plan its frequency. Every type is live; this order
    // ends as a limit buy (savings plans have their own section, later).
    let ordersSent = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/v1/market/order")) ordersSent += 1;
    });
    await page.getByTestId("asset-buy").click();
    const drawer = page.getByTestId("order-checkout");
    const orderTypes = drawer.getByTestId("order-type");
    const chooseType = (label) => orderTypes.getByText(label, { exact: true }).click();
    const typeKeys = async (keys) => {
      for (const key of keys) await drawer.getByRole("button", { name: key, exact: true }).click();
    };
    const confirmButton = drawer.getByTestId("order-confirm");
    const summary = drawer.getByTestId("order-summary");
    const footnote = drawer.getByTestId("order-footnote");
    const buttonText = async () => (await confirmButton.innerText()).toLowerCase();
    check(
      JSON.stringify(await orderTypes.getByRole("radio").evaluateAll((radios) => radios.map((r) => r.value))) ===
        JSON.stringify(["market", "limit", "stop", "savings_plan"]) &&
        (await orderTypes.getByRole("radio", { name: "Market" }).isChecked()),
      "the buy drawer offers Market, Limit, Stop and Savings plan, Market first",
    );

    await chooseType("Limit");
    const priceField = drawer.getByTestId("order-price");
    await priceField.waitFor();
    await typeKeys(["4", "2", "0", "0"]);
    await drawer.getByTestId("order-amount").click();
    await typeKeys(["1", "0", "0", "0"]);
    const limitState = {
      price: await priceField.inputValue(),
      amount: await drawer.getByTestId("order-amount").inputValue(),
      summary: (await summary.innerText()).replace(/\s+/g, " "),
    };
    const limitOk =
      limitState.price === "4,200" &&
      limitState.amount === "1,000" &&
      limitState.summary.includes("$4,200.00") &&
      limitState.summary.includes("0.238 STSLA");
    check(
      limitOk,
      `a limit takes its price on the numpad, then the amount: 1,000.00 at 4,200.00 buys 0.238 STSLA${
        limitOk ? "" : ` (${JSON.stringify(limitState)})`
      }`,
    );
    check(
      (await buttonText()) === "place limit order" &&
        (await confirmButton.isEnabled()) &&
        (await drawer.getByTestId("order-not-live").count()) === 0 &&
        (await drawer.getByTestId("order-held").innerText()).includes("$1,000.00") &&
        (await footnote.innerText()).includes("only at $4,200.00 or lower") &&
        (await footnote.innerText()).includes("held from your cash until it fills or you cancel it"),
      "Place Limit Order is live, and the summary says the 1,000.00 stays held until it fills",
    );

    await chooseType("Stop");
    await drawer.getByText("To buy, a stop must be above the current price.").waitFor();
    check(await confirmButton.isDisabled(), "a stop to buy below the current price (4,200 < 4,415.30) is refused");
    for (let i = 0; i < 4; i++) await drawer.getByRole("button", { name: "Delete last digit" }).click();
    await typeKeys(["4", "6", "0", "0"]);
    check(
      (await footnote.innerText()).includes("when the price rises to $4,600.00") &&
        (await buttonText()) === "place stop order" &&
        (await confirmButton.isEnabled()),
      "a stop to buy above the price says when it triggers, and can be placed",
    );

    await chooseType("Savings plan");
    await drawer.getByTestId("order-frequency").getByText("Every 2 weeks", { exact: true }).click();
    check(
      (await priceField.count()) === 0 &&
        (await buttonText()) === "create savings plan" &&
        (await confirmButton.isEnabled()) &&
        (await drawer.getByTestId("order-not-live").count()) === 0 &&
        (await summary.innerText()).includes("$2,166.67"),
      "a savings plan asks how often (1,000.00 every 2 weeks is about $2,166.67 a month), and can be created",
    );
    await shot(page, "checkout-plan-desktop");

    // A limit buy below the price waits, its 1,000.00 held.
    await chooseType("Limit");
    for (let i = 0; i < 4; i++) await drawer.getByRole("button", { name: "Delete last digit" }).click();
    await typeKeys(["4", "2", "0", "0"]);
    check(ordersSent === 0, "nothing is sent while the order is set up");
    await confirmButton.click();
    const firstReceipt = drawer.getByTestId("order-receipt");
    await firstReceipt.waitFor();
    const placedLimit = await firstReceipt.innerText();
    check(
      (await firstReceipt.getAttribute("data-outcome")) === "pending" &&
        placedLimit.includes("Limit buy placed") &&
        placedLimit.includes("Buys STSLA at $4,200.00 or lower.") &&
        (await drawer.getByTestId("receipt-held").innerText()).includes("$1,000.00") &&
        placedLimit.includes("Open orders on your Vault") &&
        ordersSent === 1,
      "Place Limit Order: the limit buy waits below the price with its 1,000.00 held",
    );
    await shot(page, "checkout-limit-placed-desktop");
    await drawer.getByRole("button", { name: "Done" }).click();
    await drawer.waitFor({ state: "detached" });

    // Then a market buy of 1,000.00, from the 14,000.00 left available (the
    // vault's WebSocket brings the new available cash).
    await page.getByTestId("asset-buy").click();
    await drawer.getByText("Available: $14,000.00").waitFor({ timeout: 5_000 });
    await typeKeys(["1", "0", "0", "0"]);
    check(
      (await buttonText()) === "confirm order" && (await drawer.getByTestId("order-amount").inputValue()) === "1,000",
      "a new order starts as a market order, and the cash held by the limit is not available",
    );
    await confirmButton.click();
    await firstReceipt.waitFor();
    check(
      (await firstReceipt.innerText()).includes("Bought 0.2264 STSLA at $4,415.30."),
      "a first buy from Discover: 1,000.00 buys 0.2264 STSLA",
    );
    await drawer.getByRole("button", { name: "Done" }).click();
    await drawer.waitFor({ state: "detached" });
    await page.getByTestId("asset-detail").getByText("0.2264 STSLA", { exact: true }).waitFor({ timeout: 5_000 });
    await assetBack.click();
    await page.waitForURL("**/dashboard/discover");
    await listing(["STSLA"]);
    check(
      (await search.inputValue()) === "tesla" && (await option("Equity").getAttribute("aria-pressed")) === "true",
      "back on Discover, the search, the screener and their results are as they were left",
    );
    await page.getByTestId("screener-clear").click();
    await page.getByTestId("market-search-clear").click();
    await listing(TRENDING);

    // The Vault: the open limit buy sits above the assets, with the cash it holds.
    await openTab(page, "Vault");
    const openOrders = page.getByTestId("open-orders");
    const openRows = openOrders.getByTestId("open-order");
    const limitRow = openRows.filter({ hasText: "Limit buy" });
    await limitRow.waitFor({ timeout: 5_000 });
    check(
      (await openRows.count()) === 1 &&
        (await limitRow.getAttribute("data-ticker")) === "STSLA" &&
        (await limitRow.getByTestId("open-order-trigger").innerText()) === "at $4,200.00 or lower" &&
        (await limitRow.innerText()).includes("≈ 0.238 STSLA") &&
        (await limitRow.getByTestId("open-order-held").innerText()).includes("$1,000.00"),
      "the Vault lists the open limit buy: STSLA, at $4,200.00 or lower, about 0.238 STSLA, 1,000.00 held",
    );
    const assetList = page.getByTestId("asset-list");
    check(
      (await openOrders.boundingBox()).y < (await assetList.boundingBox()).y &&
        (await openOrders.getByTestId("open-orders-held").innerText()).includes("$1,000.00") &&
        (await page.getByTestId("vault-held-cash").innerText()).includes("1,000.00 MXN held for open orders"),
      "open orders come before the assets, and the balance says what they hold",
    );

    // A stop-loss placed on another device appears live, newest first, with the units it holds.
    const elsewhere = await apiLogin(email, password);
    const stopLoss = await apiOrder(elsewhere, {
      ticker: "STSLA",
      side: "sell",
      amount: "500.00",
      order_type: "stop",
      stop_price: "4000.0000",
    });
    check(
      stopLoss.status === 201 && stopLoss.receipt.status === "pending" && stopLoss.receipt.held_quantity === "0.12500000",
      `a stop-loss of 500.00 at 4,000.00 placed on another device holds 0.125 STSLA (${stopLoss.status})`,
    );
    const stopRow = openOrders.locator(`[data-order-id="${stopLoss.receipt.order_id}"]`);
    await stopRow.waitFor({ timeout: 5_000 });
    check(
      (await openRows.count()) === 2 &&
        (await openRows.first().getAttribute("data-order-id")) === stopLoss.receipt.order_id &&
        (await stopRow.innerText()).includes("Stop-loss") &&
        (await stopRow.getByTestId("open-order-trigger").innerText()) === "when the price falls to $4,000.00" &&
        (await stopRow.getByTestId("open-order-held").innerText()).includes("0.125 STSLA"),
      "the stop-loss appears live, newest first, holding 0.125 STSLA",
    );
    await page.mouse.move(0, 0);
    await shot(page, "open-orders-desktop");

    // On a phone the rows fit the screen: the amount and what is held move under the order.
    await page.setViewportSize({ width: 390, height: 844 });
    await openOrders.scrollIntoViewIfNeeded();
    check(
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)) &&
        (await stopRow.getByTestId("open-order-cancel").isVisible()) &&
        (await stopRow.innerText()).includes("Held 0.125 STSLA"),
      "on a phone the open orders fit the width, Cancel included, and still say what each one holds",
    );
    await shot(page, "open-orders-mobile");
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Cancel: the row leaves at once, and the WebSocket brings back what it held.
    const notice = openOrders.getByTestId("open-orders-notice");
    await stopRow.getByTestId("open-order-cancel").click();
    await stopRow.waitFor({ state: "detached", timeout: 2_000 });
    await notice.filter({ hasText: "Stop-loss of STSLA cancelled" }).waitFor();
    check(
      (await notice.innerText()).includes("Your 0.125 STSLA are free to sell again.") && (await openRows.count()) === 1,
      "Cancel removes the stop-loss at once and says its units are free again",
    );
    await limitRow.getByTestId("open-order-cancel").click();
    await limitRow.waitFor({ state: "detached", timeout: 2_000 });
    await notice.filter({ hasText: "Limit buy of STSLA cancelled. $1,000.00 is back in your cash." }).waitFor();
    await page.getByTestId("vault-held-cash").waitFor({ state: "detached", timeout: 5_000 });
    check(true, "cancelling the limit buy returns its 1,000.00: the balance no longer shows cash held for orders");
    await openOrders.waitFor({ state: "detached", timeout: 10_000 });
    check(true, "with nothing open, the Open orders section leaves the Vault once its notice is read");

    // The Vault lists STSLA; opened from there, the page is the Vault's, and Max sells it all.
    const teslaRow = page.getByTestId("asset-row").and(page.locator("[data-ticker=STSLA]"));
    await teslaRow.getByTestId("asset-row-link").click();
    await page.waitForURL("**/dashboard/asset/STSLA");
    await page.getByTestId("asset-detail").getByText("0.2264 STSLA", { exact: true }).waitFor();
    check(
      (await assetBack.getAttribute("href")) === "/dashboard" && /back to vault/i.test(await assetBack.innerText()),
      "opened from the Vault's holdings, the asset's Back link returns to the Vault",
    );
    await page.getByRole("button", { name: "Sell", exact: true }).click();
    check(
      JSON.stringify(await orderTypes.getByRole("radio").evaluateAll((radios) => radios.map((r) => r.value))) ===
        JSON.stringify(["market", "limit", "stop"]),
      "the sell drawer offers Market, Limit and Stop (a savings plan only buys)",
    );
    await chooseType("Stop");
    await typeKeys(["4", "0", "0", "0"]);
    await drawer.getByRole("button", { name: "Max" }).click();
    check(
      (await drawer.getByTestId("order-amount").inputValue()) === "905.6" &&
        (await buttonText()) === "place stop-loss" &&
        (await confirmButton.isEnabled()) &&
        (await drawer.getByTestId("order-held").innerText()).includes("0.2264 STSLA"),
      "a stop-loss at 4,000.00 sells at most what the position is worth there (905.60), and would hold all 0.2264 STSLA",
    );
    await chooseType("Market");
    await drawer.getByRole("button", { name: "Max" }).click();
    await drawer.getByTestId("order-confirm").click();
    await firstReceipt.waitFor();
    check((await firstReceipt.innerText()).includes("Sold 0.2264 STSLA at $4,415.30."), "Max sells the whole STSLA position");
    await drawer.getByRole("button", { name: "Done" }).click();
    await drawer.waitFor({ state: "detached" });
    await assetBack.click();
    await page.waitForURL("**/dashboard");
    await page.getByTestId("asset-list-empty").waitFor();
    await openTab(page, "Account");
    await page.getByTestId("vault-available").filter({ hasText: "15,000.00" }).waitFor();
    check(true, "buying and selling all of it at the same price returns exactly the cash paid (15,000.00)");

    // ---------------------------------------------------------------------
    // Documents (roadmap item 24): a trade confirmation for every executed
    // order and the month's statement, derived from the ledgers
    // ---------------------------------------------------------------------
    const accountToken = await pageToken(page);
    /** An API call with this browser's session, from outside the page. */
    const asClient = async (path, init = {}) => {
      const response = await fetch(`${API}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${accountToken}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    const inbox = (await asClient("/api/v1/wealth/documentos")).body;
    const cashLedger = (await asClient("/api/v1/ifpe/movimientos?limite=200")).body;
    const settlements = cashLedger.filter((m) => m.tipo === "COMPRA_MERCADO" || m.tipo === "VENTA_MERCADO");
    const confirmations = inbox.documents.filter((d) => d.kind === "trade_confirmation");
    const statements = inbox.documents.filter((d) => d.kind === "account_statement");
    const mexicoMonth = (iso) => new Date(Date.parse(iso) - 6 * 3_600_000).toISOString().slice(0, 7);
    const activeMonths = new Set(cashLedger.map((m) => mexicoMonth(m.creado_en)));
    check(
      settlements.length >= 2 &&
        confirmations.length === settlements.length &&
        statements.length === activeMonths.size &&
        statements[0].provisional &&
        !inbox.truncated,
      `the inbox holds a trade confirmation for each of the ${settlements.length} executed orders (one per settlement in the cash ledger) and a statement per active month, this one in progress`,
    );

    await openTab(page, "Documents");
    check(
      JSON.stringify(await mainNav(page).locator("ul").nth(1).getByRole("link").allInnerTexts()) ===
        JSON.stringify([
          "Transfers",
          "Documents",
          "Agreements",
          "Taxes",
          "Beneficiaries",
          "Investor profile",
          "Security",
          "Notifications",
        ]),
      "the sidebar's Account group lists Transfers, Documents, Agreements, Taxes, Beneficiaries, Investor profile, Security and Notifications",
    );
    const docRows = page.getByTestId("document-row");
    await docRows.nth(inbox.documents.length - 1).waitFor();
    const newestRow = flat(await docRows.first().innerText());
    check(
      (await docRows.count()) === inbox.documents.length &&
        JSON.stringify(await docRows.evaluateAll((rows) => rows.map((r) => r.getAttribute("data-id")))) ===
          JSON.stringify(inbox.documents.map((d) => d.id)) &&
        newestRow.includes(inbox.documents[0].folio) &&
        newestRow.includes(inbox.documents[0].reference.slice(0, 8)),
      "the inbox lists every document the API serves, newest first, each with its folio and reference hash",
    );
    const inboxFilter = page.getByTestId("documents-filter");
    await inboxFilter.getByText(`Confirmations · ${confirmations.length}`).click();
    await page.waitForFunction(
      (n) => document.querySelectorAll("[data-testid=document-row]").length === n,
      confirmations.length,
    );
    check(
      await docRows.evaluateAll((rows) => rows.every((r) => r.getAttribute("data-kind") === "trade_confirmation")),
      "the Confirmations filter keeps only the trade confirmations",
    );
    await shot(page, "documents-inbox");

    // The newest confirmation: the sale of the whole STSLA position.
    const latest = confirmations[0];
    const sale = (await asClient(`/api/v1/wealth/documentos/${latest.id}`)).body;
    check(
      sale.side === "sell" &&
        sale.ticker === "STSLA" &&
        toUnits(sale.quantity) === toUnits("0.2264") &&
        isZero(sale.commission) &&
        sale.net_amount === sale.gross_amount &&
        sale.reference === latest.reference &&
        sale.settlement_sequence === settlements.find((m) => m.tipo === "VENTA_MERCADO")?.secuencia,
      "the newest confirmation is the sale of all 0.2264 STSLA, settled by the latest sale in the cash ledger, with zero commission: net equals gross",
    );
    const viewer = page.getByTestId("document-viewer");
    await docRows.first().click();
    await viewer.getByTestId("document-screen").waitFor();
    await page.waitForURL(`**/dashboard/documents?id=${latest.id}`);
    const headline = flat(await viewer.getByTestId("confirmation-headline").innerText());
    check(headline === "Sold 0.2264 STSLA at $4,415.30 MXN", `the confirmation reads "${headline}"`);
    check(
      (await viewer.getByTestId("document-folio").innerText()) === sale.folio &&
        (await viewer.getByTestId("document-reference").getAttribute("data-value")) === sale.reference &&
        (await viewer.getByTestId("confirmation-commission").innerText()).includes("$0.00") &&
        (await viewer.getByTestId("commission-breakdown").getByText("Zero commission").isVisible()) &&
        (await viewer.getByTestId("confirmation-net").innerText()).includes(formatMoney(sale.net_amount)),
      "the viewer shows the folio, the reference hash, a $0.00 commission marked Zero commission and the net credited",
    );
    check(
      (await viewer.getByTestId("reserve-seal").getAttribute("data-status")) === sale.reserve_seal.status,
      `before a new Proof of Reserve snapshot covers it, the seal reads ${sale.reserve_seal.status}`,
    );
    await viewer.getByRole("button", { name: "Close" }).click();
    await viewer.waitFor({ state: "detached" });
    await page.waitForURL((url) => url.pathname === "/dashboard/documents" && url.search === "");

    // A new snapshot seals it: the first one whose anchors reach its entries.
    await freshCut(`e2e-${runId}-docs@example.mx`, password);
    const seal = (await asClient(`/api/v1/wealth/documentos/${latest.id}`)).body.reserve_seal;
    const sealingCut = await (await fetch(`${API}/api/v1/reserva/cortes/${seal.snapshot_id}`)).json();
    check(
      seal.status === "sealed" &&
        seal.reserve_ratio === "100.00" &&
        seal.root === sealingCut.merkle_root &&
        seal.ledger_anchor === sealingCut.secuencia_ledger &&
        sealingCut.secuencia_ledger >= sale.settlement_sequence &&
        (sealingCut.secuencia_mercado ?? 0) >= sale.market_sequence,
      "after a new Proof of Reserve snapshot the confirmation is sealed by it: its Merkle root, its anchors past the trade, 100.00% backed",
    );
    await docRows.first().click();
    await viewer.getByTestId("reserve-seal").and(page.locator("[data-status=sealed]")).waitFor();
    check(
      (await viewer.getByTestId("seal-root").getAttribute("data-value")) === seal.root &&
        flat(await viewer.getByTestId("reserve-seal").textContent()).includes("Reserve verified · 100.00% backed"),
      "the viewer shows the seal: Reserve verified · 100.00% backed, with the snapshot's Merkle root",
    );
    await shot(page, "document-confirmation", { fullPage: false });

    // Download (.json): the document exactly as the API serves it.
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      viewer.getByTestId("document-download").click(),
    ]);
    const downloadPath = `${OUT}/${download.suggestedFilename()}`;
    await download.saveAs(downloadPath);
    const served = (await asClient(`/api/v1/wealth/documentos/${latest.id}`)).body;
    check(
      download.suggestedFilename() === `synthetic-capital-${served.folio}.json` &&
        isDeepStrictEqual(JSON.parse(readFileSync(downloadPath, "utf8")), served),
      `Download (.json) saves ${download.suggestedFilename()}: the confirmation exactly as the API serves it`,
    );

    // Download PDF: the server's own PDF of the same confirmation (pure Rust, no browser), the same bytes
    // on every request, its digest the SHA-256 of the JSON document, the seal's Merkle root printed on it.
    const [pdfFile] = await Promise.all([page.waitForEvent("download"), viewer.getByTestId("document-pdf").click()]);
    const pdfPath = `${OUT}/${pdfFile.suggestedFilename()}`;
    await pdfFile.saveAs(pdfPath);
    await viewer.getByTestId("document-pdf-saved").waitFor();
    const savedPdf = readFileSync(pdfPath);
    const servedPdf = await fetch(`${API}/api/v1/wealth/documentos/${latest.id}/pdf`, {
      headers: { authorization: `Bearer ${accountToken}` },
    });
    const servedPdfBytes = Buffer.from(await servedPdf.arrayBuffer());
    const servedJsonBytes = Buffer.from(
      await (
        await fetch(`${API}/api/v1/wealth/documentos/${latest.id}`, {
          headers: { authorization: `Bearer ${accountToken}` },
        })
      ).arrayBuffer(),
    );
    const confirmationDigest = createHash("sha256").update(servedJsonBytes).digest("hex");
    const confirmationText = pdfText(savedPdf);
    check(
      pdfFile.suggestedFilename() === `synthetic-capital-${served.folio}.pdf` &&
        savedPdf.subarray(0, 8).toString() === "%PDF-1.7" &&
        servedPdf.headers.get("content-type") === "application/pdf" &&
        servedPdf.headers.get("x-document-digest") === confirmationDigest &&
        Buffer.compare(savedPdf, servedPdfBytes) === 0 &&
        (await viewer.getByTestId("document-pdf-saved").getAttribute("data-digest")) === confirmationDigest &&
        confirmationText.includes(`SHA-256 ${confirmationDigest}`) &&
        confirmationText.includes(served.folio) &&
        confirmationText.includes("Sealed: a published reserve cut covers this document") &&
        confirmationText.includes(seal.root),
      `Download PDF saves ${pdfFile.suggestedFilename()}: the server's PDF, byte for byte on every request, printed with the SHA-256 of the JSON document (${confirmationDigest.slice(0, 12)}…) and the seal's Merkle root`,
    );

    // Printed: the document alone, black on white, every hash in full.
    await page.emulateMedia({ media: "print" });
    const paper = await page.evaluate(() => {
      const copy = document.querySelector("body > .document-print-copy");
      return {
        copy: copy ? getComputedStyle(copy).display : null,
        rest: [...document.body.children]
          .filter((el) => el !== copy)
          .every((el) => getComputedStyle(el).display === "none"),
        dialog: getComputedStyle(document.querySelector("dialog")).display,
        paper: copy ? getComputedStyle(copy.querySelector(".print-document")).backgroundColor : null,
        ink: copy ? getComputedStyle(copy.querySelector("[data-testid=confirmation-headline]")).color : null,
        hash: copy?.querySelector("[data-testid=document-reference]")?.textContent ?? null,
      };
    });
    check(
      paper.copy === "block" &&
        paper.rest &&
        paper.dialog === "none" &&
        paper.paper === "rgb(255, 255, 255)" &&
        paper.ink === "rgb(0, 0, 0)" &&
        paper.hash === served.reference,
      "printed, the page is the document alone, black on white, with the reference hash in full",
    );
    const confirmationPdf = await page.pdf({ path: `${OUT}/trade-confirmation.pdf`, format: "A4" });
    await page.emulateMedia({ media: null });
    check(
      confirmationPdf.subarray(0, 5).toString() === "%PDF-" && confirmationPdf.length > 10_000,
      `Print / Save as PDF renders the confirmation (${Math.round(confirmationPdf.length / 1024)} KB)`,
    );
    await viewer.getByRole("button", { name: "Close" }).click();
    await viewer.waitFor({ state: "detached" });

    // The month's statement: the account's balance, every movement, zero commissions.
    await inboxFilter.getByText(`Statements · ${statements.length}`).click();
    await page.waitForFunction(
      (n) => document.querySelectorAll("[data-testid=document-row]").length === n,
      statements.length,
    );
    const statement = (await asClient(`/api/v1/wealth/documentos/${statements[0].id}`)).body;
    const account = (await asClient("/api/v1/tablero")).body.boveda;
    // Holds and order commitments move cash inside the account: the statement lists what changes its balance.
    const BALANCE_MOVEMENTS = [
      "DEPOSITO",
      "RETIRO",
      "TRANSFERENCIA",
      "TRASPASO_A_SOFOM",
      "RETORNO_DE_SOFOM",
      "COMPRA_MERCADO",
      "VENTA_MERCADO",
    ];
    const monthLedger = cashLedger.filter(
      (m) => mexicoMonth(m.creado_en) === statement.period && BALANCE_MOVEMENTS.includes(m.tipo),
    );
    const tradesThisMonth = settlements.filter((m) => mexicoMonth(m.creado_en) === statement.period).length;
    check(
      toUnits(statement.closing_balance) ===
        toUnits(account.saldo_disponible) +
          toUnits(account.saldo_bloqueado) +
          toUnits(account.saldo_comprometido ?? "0") &&
        toUnits(statement.closing_breakdown.available) === toUnits(account.saldo_disponible) &&
        toUnits(statement.opening_balance) + toUnits(statement.credits) - toUnits(statement.debits) ===
          toUnits(statement.closing_balance) &&
        statement.entries.length === monthLedger.length &&
        statement.trades.buys + statement.trades.sells === tradesThisMonth &&
        isZero(statement.trades.commission),
      `the statement closes at the account's balance (opening + credits − debits), lists all ${monthLedger.length} movements of the month and its ${tradesThisMonth} trades, with zero commissions`,
    );
    await docRows.first().click();
    await viewer.getByTestId("statement-closing").waitFor();
    check(
      (await viewer.getByTestId("document-folio").innerText()) === statement.folio &&
        (await viewer.getByTestId("statement-closing").innerText()).includes(formatMoney(statement.closing_balance)) &&
        (await viewer.getByTestId("statement-commission").innerText()).includes("$0.00") &&
        (await viewer.getByTestId("statement-entries").locator("tbody tr").count()) === statement.entries.length,
      "the viewer shows the statement's folio, closing balance, every movement and $0.00 in commissions",
    );
    await page.emulateMedia({ media: "print" });
    const statementPdf = await page.pdf({ path: `${OUT}/account-statement.pdf`, format: "A4" });
    await page.emulateMedia({ media: null });
    check(
      statementPdf.subarray(0, 5).toString() === "%PDF-" && statementPdf.length > 10_000,
      `Print / Save as PDF renders the statement (${Math.round(statementPdf.length / 1024)} KB)`,
    );
    await viewer.getByRole("button", { name: "Close" }).click();
    await viewer.waitFor({ state: "detached" });

    // A document's address opens it; Escape closes it and the address returns to the inbox.
    await page.goto(`${BASE}/dashboard/documents?id=${statement.id}`);
    await viewer.getByTestId("statement-closing").waitFor();
    check(true, "a document's address (?id=) opens it in the viewer");
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "detached" });
    await page.waitForURL((url) => url.pathname === "/dashboard/documents" && url.search === "");
    check(true, "Escape closes the viewer, and the address returns to the inbox");

    // On a phone: the account pages as a strip of links, the viewer full screen.
    await page.setViewportSize({ width: 390, height: 844 });
    const accountPages = page.getByRole("navigation", { name: "Account pages" });
    const documentsLink = accountPages.getByRole("link", { name: "Documents" });
    await documentsLink.waitFor();
    check(
      JSON.stringify(await accountPages.getByRole("link").allInnerTexts()) ===
        JSON.stringify([
          "Transfers",
          "Documents",
          "Agreements",
          "Taxes",
          "Beneficiaries",
          "Investor profile",
          "Security",
          "Notifications",
        ]) &&
        (await documentsLink.getAttribute("aria-current")) === "page" &&
        (await settledStyle(documentsLink, "backgroundColor")) === "rgb(234, 179, 8)" &&
        (await mainNav(page).getByRole("link").count()) === 5,
      "on a phone the account pages are a strip of links, Documents gold while current; the tab bar keeps its five tabs",
    );
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "the inbox fits a phone's width",
    );
    await shot(page, "documents-phone");
    await docRows.and(page.locator("[data-kind=trade_confirmation]")).first().click();
    await viewer.getByTestId("document-screen").waitFor();
    // Measured once the sheet has slid into place.
    await viewer.evaluate((d) => Promise.all(d.getAnimations().map((a) => a.finished.catch(() => undefined))));
    const sheet = await viewer.boundingBox();
    check(
      sheet.x === 0 &&
        sheet.y === 0 &&
        sheet.width === 390 &&
        sheet.height === 844 &&
        (await viewer.evaluate((d) => d.scrollWidth <= d.clientWidth)),
      "on a phone the viewer takes the whole screen, without sideways scrolling",
    );
    await shot(page, "document-confirmation-phone", { fullPage: false });
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // ---------------------------------------------------------------------
    // Legal beneficiaries (roadmap item 25): shares that add up to exactly
    // 100%, saved as immutable, hash-chained versions
    // ---------------------------------------------------------------------
    const spouseCurp = `LORJ900101HDFPJS0${curpCheckDigit("LORJ900101HDFPJS0")}`;
    await openTab(page, "Beneficiaries");
    const allocationText = page.getByTestId("allocation-label");
    const allocationMeter = page.getByTestId("allocation-bar");
    const saveDesignation = page.getByTestId("save-beneficiaries");
    const designationStatus = page.getByTestId("designation-status");
    const beneficiaryCards = page.getByTestId("beneficiary-card");
    const addBeneficiary = page.getByRole("button", { name: "Add beneficiary" });
    const shares = () =>
      beneficiaryCards.getByTestId("beneficiary-percent").evaluateAll((inputs) => inputs.map((i) => i.value));
    await page.getByText("No beneficiaries yet.", { exact: false }).waitFor();
    check(
      (await allocationText.innerText()) === "No beneficiaries" && !(await saveDesignation.isEnabled()),
      "with no beneficiaries yet the allocation is empty and there is nothing to save",
    );
    await addBeneficiary.click();
    const firstHeir = beneficiaryCards.nth(0);
    check(
      (await firstHeir.getByTestId("beneficiary-percent").inputValue()) === "100" &&
        (await firstHeir.getByLabel("Full legal name").evaluate((el) => el === document.activeElement)) &&
        (await allocationText.innerText()) === "100% allocated",
      "the first beneficiary takes 100%, and the cursor waits in their name",
    );
    await firstHeir.getByLabel("Full legal name").fill("María López Rojas");
    await firstHeir.getByLabel("Relationship").selectOption("HIJO");
    await firstHeir.getByLabel("Date of birth").fill("2005-06-07");
    await firstHeir.getByTestId("beneficiary-percent").fill("60");
    await addBeneficiary.click();
    const secondHeir = beneficiaryCards.nth(1);
    check(
      (await secondHeir.getByTestId("beneficiary-percent").inputValue()) === "40",
      "a second beneficiary takes what is left: 40%",
    );
    await secondHeir.getByLabel("Full legal name").fill("José López Rojas");
    await secondHeir.getByLabel("Relationship").selectOption("CONYUGE");
    await secondHeir.getByLabel("CURP").fill(spouseCurp);
    check(
      (await secondHeir.getByLabel("Date of birth").inputValue()) === "1990-01-01",
      "a valid CURP fills in the date of birth it carries",
    );
    await secondHeir.getByTestId("beneficiary-percent").fill("30");
    check(
      (await allocationText.innerText()) === "90% allocated · 10% left" &&
        (await allocationMeter.getAttribute("aria-valuetext")) === "90% allocated · 10% left" &&
        (await allocationMeter.getAttribute("data-status")) === "under" &&
        !(await saveDesignation.isEnabled()) &&
        (await designationStatus.innerText()) === "The percentages must add up to exactly 100%.",
      "60% + 30% reads 90% allocated · 10% left, and Save stays off until the shares add up to exactly 100%",
    );
    await secondHeir.getByTestId("beneficiary-percent").fill("40");
    check(
      (await allocationText.innerText()) === "100% allocated" &&
        (await settledStyle(allocationMeter, "borderTopColor")) === "rgb(234, 179, 8)" &&
        (await saveDesignation.isEnabled()) &&
        (await designationStatus.innerText()) === "Ready to save.",
      "60% + 40%: 100% allocated, the bar outlined in gold, and Save turns on",
    );
    await shot(page, "beneficiaries-draft");
    // Saving needs a fresh check (step-up, roadmap item 22): this session has none yet, so the
    // server saves nothing (403) and "Confirm it's you" names who is being designated.
    expectFailure("/api/v1/kyc/beneficiarios");
    await saveDesignation.click();
    const designationCheck = page.getByTestId("step-up-modal");
    await designationCheck.getByTestId("step-up-password").waitFor();
    const designationWaiting = await designationCheck.getByTestId("step-up-action").innerText();
    check(
      designationWaiting.includes("Save 2 beneficiaries") &&
        designationWaiting.includes("María López Rojas 60% · José López Rojas 40%") &&
        (await page.getByText("Saved as version 1").count()) === 0,
      "Save first asks to confirm it's you, naming the two beneficiaries and their shares; nothing is saved yet",
    );
    await shot(page, "step-up-beneficiaries", { fullPage: false });
    await designationCheck.getByTestId("step-up-password").fill(password);
    await designationCheck.getByTestId("step-up-submit").click();
    await designationCheck.waitFor({ state: "detached" });
    await page.getByText("Saved as version 1").waitFor();
    check(true, "confirmed: the same save goes on, as version 1");
    const firstVersion = (await asClient("/api/v1/kyc/beneficiarios")).body;
    check(
      firstVersion.version === 1 &&
        JSON.stringify(
          firstVersion.vigente.beneficiarios.map((b) => [
            b.nombre_completo,
            b.parentesco,
            b.curp,
            b.fecha_nacimiento,
            b.porcentaje,
          ]),
        ) ===
          JSON.stringify([
            ["MARÍA LÓPEZ ROJAS", "HIJO", null, "2005-06-07", "60.00"],
            ["JOSÉ LÓPEZ ROJAS", "CONYUGE", spouseCurp, "1990-01-01", "40.00"],
          ]) &&
        firstVersion.cadena_verificada,
      "saved as version 1: legal names in capitals, 60.00% and 40.00%, the chain verified by the server",
    );
    check(
      (await page.getByTestId("designation-version").innerText()) === "Version 1" &&
        (await page.getByTestId("chain-seal").getAttribute("data-verified")) === "true" &&
        (await page.getByTestId("history-row").count()) === 1 &&
        (await designationStatus.innerText()) === "No unsaved changes.",
      "the record shows version 1 with its chain verified, and its history",
    );
    await page.reload();
    await beneficiaryCards.nth(1).waitFor();
    check(
      JSON.stringify(await shares()) === JSON.stringify(["60", "40"]) &&
        (await allocationText.innerText()) === "100% allocated",
      "after a reload the editor holds what is on record: 60% and 40%",
    );

    // A third beneficiary, and the shares split evenly to the cent.
    await addBeneficiary.click();
    const thirdHeir = beneficiaryCards.nth(2);
    check(
      (await thirdHeir.getByTestId("beneficiary-percent").inputValue()) === "",
      "with nothing left, a third beneficiary starts without a share",
    );
    await thirdHeir.getByLabel("Full legal name").fill("Ana López Rojas");
    await thirdHeir.getByLabel("Relationship").selectOption("NIETO");
    await thirdHeir.getByLabel("Date of birth").fill("2015-03-04");
    await page.getByRole("button", { name: "Split evenly" }).click();
    check(
      JSON.stringify(await shares()) === JSON.stringify(["33.34", "33.33", "33.33"]) &&
        (await allocationText.innerText()) === "100% allocated",
      "Split evenly gives 33.34%, 33.33% and 33.33%: exactly 100%",
    );
    await saveDesignation.click();
    await page.getByText("Saved as version 2").waitFor();
    check(
      (await page.getByTestId("step-up-modal").count()) === 0,
      "within the five minutes the next save goes straight through: no second check",
    );

    // Another device saves first: this page's save is refused (409); the newer
    // version shows and the edits stay, to be saved again on top of it.
    await thirdHeir.getByRole("button", { name: "Remove beneficiary 3" }).click();
    await page.getByRole("button", { name: "Split evenly" }).click();
    const otherDevice = await apiLogin(email, password, WINDOWS_UA);
    const otherDeviceHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${otherDevice}`,
      "user-agent": WINDOWS_UA,
    };
    const saveElsewhere = () =>
      fetch(`${API}/api/v1/kyc/beneficiarios`, {
        method: "POST",
        headers: otherDeviceHeaders,
        body: JSON.stringify({
          beneficiarios: [
            {
              nombre_completo: "María López Rojas",
              parentesco: "HIJO",
              fecha_nacimiento: "2005-06-07",
              porcentaje: "100",
            },
          ],
          version_base: 2,
        }),
      });
    // A window belongs to the session that opened it: the other device has to confirm too.
    const unconfirmedElsewhere = await saveElsewhere();
    const unconfirmedBody = await unconfirmedElsewhere.json();
    const confirmedElsewhere = await fetch(`${API}/api/v1/auth/step-up`, {
      method: "POST",
      headers: otherDeviceHeaders,
      body: JSON.stringify({ password }),
    });
    check(
      unconfirmedElsewhere.status === 403 &&
        unconfirmedBody.error.codigo === "STEP_UP_REQUERIDO" &&
        confirmedElsewhere.status === 200,
      "another device's session cannot save without its own check (403 STEP_UP_REQUERIDO), and confirms with the password",
    );
    const savedElsewhere = await saveElsewhere();
    check(savedElsewhere.status === 201, "meanwhile another device saves version 3");
    expectFailure("/api/v1/kyc/beneficiarios");
    await saveDesignation.click();
    await page.getByText("Your beneficiaries were changed from another session.", { exact: false }).waitFor();
    check(
      (await page.getByTestId("designation-version").innerText()) === "Version 3" &&
        JSON.stringify(await shares()) === JSON.stringify(["50", "50"]) &&
        (await saveDesignation.isEnabled()),
      "this page's save on top of version 2 is refused (409): version 3 shows on record, the 50/50 edits stay",
    );
    await saveDesignation.click();
    await page.getByText("Saved as version 4").waitFor();
    check(
      (await page.getByTestId("history-row").count()) === 4,
      "saved again, as version 4: four versions in the history",
    );
    const refusedSum = await asClient("/api/v1/kyc/beneficiarios", {
      method: "POST",
      body: JSON.stringify({
        beneficiarios: [
          {
            nombre_completo: "María López Rojas",
            parentesco: "HIJO",
            fecha_nacimiento: "2005-06-07",
            porcentaje: "60",
          },
          { nombre_completo: "José López Rojas", parentesco: "CONYUGE", curp: spouseCurp, porcentaje: "39" },
        ],
        version_base: 4,
      }),
    });
    const afterRefusal = (await asClient("/api/v1/kyc/beneficiarios")).body;
    check(
      refusedSum.status === 422 &&
        refusedSum.body.error.codigo === "BENEFICIARIOS_PORCENTAJE" &&
        afterRefusal.version === 4 &&
        afterRefusal.cadena_verificada,
      "the API refuses shares that add up to 99% (422 BENEFICIARIOS_PORCENTAJE): still version 4, the chain intact",
    );
    const designationEvents = (await asClient("/api/v1/auth/security/events")).body.eventos.filter(
      (e) => e.evento === "BENEFICIARIOS_DESIGNADOS",
    );
    check(
      JSON.stringify(designationEvents.map((e) => [e.detalle, e.dispositivo])) ===
        JSON.stringify([
          ["4", designationEvents[0]?.dispositivo ?? null],
          ["3", "Edge on Windows"],
          ["2", designationEvents[0]?.dispositivo ?? null],
          ["1", designationEvents[0]?.dispositivo ?? null],
        ]) && designationEvents[0].sesion_actual,
      "every version is in the security log, with the device that saved it (version 3 from the other device)",
    );
    await fetch(`${API}/api/v1/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${otherDevice}` } });

    await page.setViewportSize({ width: 390, height: 844 });
    const beneficiariesLink = page
      .getByRole("navigation", { name: "Account pages" })
      .getByRole("link", { name: "Beneficiaries" });
    await beneficiariesLink.waitFor();
    check(
      (await beneficiariesLink.getAttribute("aria-current")) === "page" &&
        (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
      "on a phone the Beneficiaries page fits the width, gold in the account pages' strip",
    );
    await shot(page, "beneficiaries-phone");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await shot(page, "beneficiaries-saved");

    // ---------------------------------------------------------------------
    // Tax Center (roadmap item 26): the fiscal year from the ledgers, the
    // W-8BEN, the reconciled accounting CSV and the Constancia preview
    // ---------------------------------------------------------------------
    // ISR on fixed-term interest (LISR art. 54, migration 0033): a second, 28-day contract, aged in the
    // database past its maturity and collected to the vault from its card. The SOFOM withholds the ISR
    // from the interest when it pays it; the Tax Center, the CSV and the Constancia show what it withheld.
    // $7,300.00 at 4.5 % for 28 days earns 25.55 (ACT/360), and 0.90 % a year on it for 28 days of 365 is
    // 5.04: every figure is whole cents, so the second pass's vault reads 20.51 more cash, exactly. A year
    // loaded with another rate changes the 20.51 and those figures (DEPLOYMENT.md §10.8).
    const isrInvest = await asClient("/api/v1/sofom/mutuos", {
      method: "POST",
      body: JSON.stringify({ monto: "7300.00", plazo_dias: 28, clave_idempotencia: `e2e-isr-${runId}` }),
    });
    const isrContract = isrInvest.body?.contrato;
    check(
      isrInvest.status === 201 && isrContract?.estado === "VIGENTE" && toUnits(isrInvest.body.isr_al_vencimiento) > 0n,
      `a second contract, $7,300.00 for 28 days (#${isrContract?.folio}), projects the ISR to withhold at maturity`,
    );
    // As the backend's tests age one (tests/comun::envejecer_mutuo): the start moves back a day more than the
    // term, so it matured yesterday, and the hash of the terms the client accepted (SC-MUTUO-v1) follows the
    // dates; otherwise the bank would, rightly, refuse to pay a contract whose dates no longer match it.
    sql(`BEGIN;
      ALTER TABLE sofom.contratos_mutuo DISABLE TRIGGER trg_mutuo_proteger;
      UPDATE sofom.contratos_mutuo SET fecha_inicio = fecha_inicio - (plazo_dias + 1) WHERE id = '${isrContract.id}';
      UPDATE sofom.contratos_mutuo c
         SET hash_terminos = encode(sha256(convert_to(
               (SELECT string_agg(length(v) || ':' || v, '|' ORDER BY n)
                  FROM unnest(ARRAY['SC-MUTUO-v1', c.cliente_id::text, c.cuenta_sofom_id::text,
                                    c.cuenta_ifpe_origen_id::text, c.tx_aportacion_ifpe_id::text,
                                    c.principal::numeric(18, 8)::text, c.tasa_anual::numeric(9, 6)::text,
                                    c.plazo_dias::text, c.fecha_inicio::text, c.fecha_vencimiento::text,
                                    'ACT/360', 'SIN_RETIRO_ANTICIPADO']) WITH ORDINALITY AS f(v, n)),
               'UTF8')), 'hex')
       WHERE c.id = '${isrContract.id}';
      SET CONSTRAINTS ALL IMMEDIATE;
      ALTER TABLE sofom.contratos_mutuo ENABLE TRIGGER trg_mutuo_proteger;
      COMMIT;`);
    // A year of the term with no published rate stops the payment (ISR_TASA_NO_PUBLICADA: the rate is never
    // assumed). Should the aged term reach one, this test database alone borrows the latest published rate,
    // labelled as such, as the backend's tests do (tests/comun::tasas_para_el_plazo).
    sql(`INSERT INTO kyc.parametros_fiscales
           (ejercicio, tasa_retencion_intereses, fundamento_intereses, tasa_ganancia_acciones, fundamento_acciones,
            tasa_dividendos_eua_tratado, tasa_dividendos_eua_sin_w8ben, fundamento_dividendos_eua)
         SELECT a.ejercicio, p.tasa_retencion_intereses, 'PRUEBA: la tasa de ' || p.ejercicio || ' en ' || a.ejercicio,
                p.tasa_ganancia_acciones, p.fundamento_acciones, p.tasa_dividendos_eua_tratado,
                p.tasa_dividendos_eua_sin_w8ben, p.fundamento_dividendos_eua
           FROM (SELECT DISTINCT extract(year FROM d)::smallint AS ejercicio
                   FROM sofom.contratos_mutuo c,
                        generate_series(c.fecha_inicio, c.fecha_inicio + c.plazo_dias - 1, interval '1 day') d
                  WHERE c.id = '${isrContract.id}') a
           CROSS JOIN LATERAL (SELECT * FROM kyc.parametros_fiscales p
                                ORDER BY (p.ejercicio > a.ejercicio), abs(p.ejercicio - a.ejercicio) LIMIT 1) p
         ON CONFLICT (ejercicio) DO NOTHING`);
    // The ISR, computed here from the published rates: the capital times each year's annual rate times
    // the days of the term in that year, over 365, to 10^-8 (half up), never more than the interest.
    const isrSlices = sql(
      `WITH dias AS (
         SELECT extract(year FROM d)::smallint AS anio
           FROM sofom.contratos_mutuo c,
                generate_series(c.fecha_inicio, c.fecha_inicio + c.plazo_dias - 1, interval '1 day') d
          WHERE c.id = '${isrContract.id}')
       SELECT dias.anio, count(*), p.tasa_retencion_intereses
         FROM dias JOIN kyc.parametros_fiscales p ON p.ejercicio = dias.anio
        GROUP BY dias.anio, p.tasa_retencion_intereses ORDER BY dias.anio`,
    )
      .trim()
      .split("\n")
      .map((line) => line.split("|"));
    const isrUnits = isrSlices.reduce(
      (sum, [, days, rate]) => sum + toUnits(isrContract.principal) * (toUnits(rate) / 10_000n) * BigInt(days),
      0n,
    );

    // The SOFOM pays the interest from its own capital, never from the investors' money it holds
    // (sofom.requerido_liquidez): this stack starts with none, so a stand-in for the SOFOM operator contributes
    // it, as POST /api/v1/operaciones/capital does (credito::aportar_capital), under the same database role.
    sql(`BEGIN;
      SET LOCAL ROLE sc_sofom;
      UPDATE sofom.caja SET saldo = saldo + 1000 WHERE id = (SELECT id FROM sofom.caja);
      INSERT INTO sofom.transacciones (tipo, caja_id, monto, concepto, clave_idempotencia)
        SELECT 'APORTACION_CAPITAL', id, 1000, 'Capital inicial (e2e)', 'e2e-capital-${runId}' FROM sofom.caja;
      COMMIT;`);

    await openTab(page, "Invest");
    const isrRow = page.locator("li", { hasText: `#${String(isrContract.folio).padStart(6, "0")}` });
    await isrRow.getByRole("button", { name: "Collect to vault" }).click();
    await isrRow.getByText("Settled", { exact: true }).waitFor();
    const isrPosition = (await asClient("/api/v1/sofom/posicion")).body;
    const isrSettled = isrPosition.isr_contratos.find((i) => i.contrato_id === isrContract.id);
    const isrInterest = toUnits(isrPosition.contratos.find((c) => c.id === isrContract.id)?.interes_pagado ?? "0");
    const isrExpected = isrUnits === 0n ? 0n : (isrUnits + 182_500_000n) / 365_000_000n;
    const isrWithheld = fromUnits(isrExpected < isrInterest ? isrExpected : isrInterest);
    const isrLedger = (await asClient("/api/v1/ifpe/movimientos?limite=200")).body;
    const isrReturn = isrLedger.find((m) => m.tipo === "RETORNO_DE_SOFOM");
    const isrBooked = sql(
      `SELECT monto FROM sofom.isr_retenido WHERE contrato_id = '${isrContract.id}' AND tipo = 'RETENCION'`,
    ).trim();
    check(
      isrSlices.length > 0 &&
        isrSettled !== undefined &&
        !isrSettled.proyectado &&
        isrInterest > 0n &&
        toUnits(isrSettled.interes) === isrInterest &&
        toUnits(isrSettled.isr) === toUnits(isrWithheld) &&
        toUnits(isrSettled.interes_neto) === isrInterest - toUnits(isrWithheld) &&
        toUnits(isrBooked) === toUnits(isrWithheld) &&
        toUnits(isrReturn?.monto ?? "0") === toUnits(isrContract.principal) + isrInterest - toUnits(isrWithheld) &&
        // What the second pass's vault figures add to the first pass's cash.
        isrInterest - toUnits(isrWithheld) === toUnits("20.51"),
      `collected at maturity, #${isrContract.folio} paid ${formatMoneyExact(fromUnits(isrInterest))} of interest and the SOFOM withheld ${formatMoneyExact(isrWithheld)} of ISR (${isrSlices.map(([y, d, r]) => `${d} days of ${y} at ${r}%`).join(", ")}): booked in its ledger, the vault credited principal + interest − ISR (20.51 net)`,
    );
    const isrRowText = await isrRow.getByTestId("sofom-settled-interest").innerText();
    check(
      isrRowText.includes(formatMoneyExact(isrWithheld)) &&
        isrRowText.includes(formatMoneyExact(fromUnits(isrInterest - toUnits(isrWithheld)))),
      "the settled contract's card shows the interest paid, the ISR withheld and the net, exact",
    );
    await shot(page, "sofom-isr-withheld", { fullPage: false });

    const fiscalYear = Number(mexicoMonth(new Date().toISOString()).slice(0, 4));
    const taxes = (await asClient("/api/v1/wealth/impuestos")).body;
    const taxLedger = isrLedger;
    const sales = taxLedger.filter(
      (m) => m.tipo === "VENTA_MERCADO" && mexicoMonth(m.creado_en).startsWith(`${fiscalYear}-`),
    );
    const purchases = taxLedger.filter(
      (m) => m.tipo === "COMPRA_MERCADO" && mexicoMonth(m.creado_en).startsWith(`${fiscalYear}-`),
    );
    const units = (rows) => rows.reduce((sum, m) => sum + toUnits(m.monto), 0n);
    check(
      taxes.summary.year === fiscalYear &&
        taxes.summary.in_progress &&
        taxes.summary.market.sells === sales.length &&
        taxes.summary.market.buys === purchases.length &&
        toUnits(taxes.summary.market.proceeds) === units(sales) &&
        toUnits(taxes.summary.market.bought) === units(purchases) &&
        isZero(taxes.summary.market.commissions) &&
        taxes.summary.fixed_term.contracts_open === 1 &&
        taxes.summary.fixed_term.contracts_paid === 1 &&
        toUnits(taxes.summary.fixed_term.interest_paid) === isrInterest &&
        toUnits(taxes.summary.isr.withheld) === toUnits(isrWithheld) &&
        toUnits(taxes.summary.fixed_term.interest_net) === isrInterest - toUnits(isrWithheld) &&
        isZero(taxes.summary.isr.estimated.interest_withholding),
      `the ${fiscalYear} summary matches the cash ledger: ${sales.length} sale(s), ${purchases.length} purchase(s), zero commissions, the 182-day contract still open and the 28-day one paid, with ${formatMoneyExact(isrWithheld)} of ISR withheld (nothing left to estimate on interest)`,
    );
    await openTab(page, "Taxes");
    const taxSummary = page.getByTestId("tax-summary");
    await taxSummary.waitFor();
    check(
      (await page.getByTestId("tax-proceeds").innerText()).includes(formatMoney(taxes.summary.market.proceeds)) &&
        (await page.getByTestId("tax-cost-basis").innerText()).includes(formatMoney(taxes.summary.market.cost_basis)) &&
        (await page.getByTestId("tax-withheld").innerText()).includes(formatMoneyExact(isrWithheld)) &&
        (await page.getByTestId("tax-estimated").innerText()).includes(formatMoney(taxes.summary.isr.estimated.total)) &&
        (await page.getByTestId("tax-year").inputValue()) === String(fiscalYear) &&
        (await page.getByTestId("tax-asset-row").count()) === taxes.summary.market.by_asset.length,
      `the summary shows the year's gross sales, cost basis, the ISR withheld (${formatMoneyExact(isrWithheld)}, exact), the estimate and each asset`,
    );
    check(
      (await page.getByTestId("fiscal-rfc").innerText()) === taxes.profile.rfc &&
        (await page.getByTestId("fiscal-residence").innerText()) === "México" &&
        (await page.getByTestId("w8ben-panel").getAttribute("data-status")) === "pending" &&
        (await page.getByTestId("w8ben-status").textContent()) === "Not certified" &&
        (await page.getByTestId("w8ben-us-rate").innerText()) === "30%",
      "fiscal status: the RFC on file, residence in México, no W-8BEN yet (US dividends at 30%)",
    );
    await shot(page, "taxes");

    // Certify the W-8BEN: Part I from the file, the three statements, the signature.
    await page.getByTestId("w8ben-certify").click();
    const w8Dialog = page.getByTestId("w8ben-dialog");
    const details = w8Dialog.getByTestId("w8ben-step-details");
    await details.waitFor();
    const detailsText = await details.innerText();
    check(
      detailsText.includes(taxes.profile.name) && detailsText.includes(taxes.profile.rfc) && detailsText.includes(taxes.profile.address),
      "the W-8BEN's Part I is the verified file: legal name, RFC as the foreign tax number, permanent address",
    );
    const continueButton = w8Dialog.getByTestId("w8ben-continue");
    await continueButton.click();
    await w8Dialog.getByTestId("w8ben-step-statements").waitFor();
    check(!(await continueButton.isEnabled()), "the statements must all be confirmed to continue");
    for (const box of ["w8ben-check-beneficial-owner", "w8ben-check-not-us-person", "w8ben-check-treaty-resident"]) {
      await w8Dialog.getByTestId(box).check();
    }
    await continueButton.click();
    const signatureInput = w8Dialog.getByTestId("w8ben-signature");
    const signButton = w8Dialog.getByTestId("w8ben-sign");
    await signatureInput.fill("Somebody Else");
    check(
      (await w8Dialog.getByTestId("w8ben-signature-match").getAttribute("data-matches")) === "false" &&
        !(await signButton.isEnabled()),
      "a signature that is not the legal name cannot sign",
    );
    await signatureInput.fill(`  ${taxes.profile.name.toLowerCase()} `);
    check(
      (await w8Dialog.getByTestId("w8ben-signature-match").getAttribute("data-matches")) === "true" &&
        (await signButton.isEnabled()),
      "the legal name, typed in lower case with spaces, matches as the server compares it",
    );
    await shot(page, "w8ben-sign", { fullPage: false });
    await signButton.click();
    const done = w8Dialog.getByTestId("w8ben-step-done");
    await done.waitFor();
    const validUntil = `Dec 31, ${fiscalYear + 3}`;
    check(
      (await done.innerText()).includes("Version 1") && (await done.innerText()).includes(`valid through ${validUntil}`),
      `certified: version 1, valid through ${validUntil} (the end of the third year after signing)`,
    );
    await w8Dialog.getByTestId("w8ben-done").click();
    await w8Dialog.waitFor({ state: "detached" });
    check(
      (await page.getByTestId("w8ben-panel").getAttribute("data-status")) === "active" &&
        (await page.getByTestId("w8ben-us-rate").innerText()) === "10%" &&
        (await page.getByTestId("w8ben-validity").innerText()).includes(`Valid through ${validUntil}`) &&
        (await page.getByTestId("w8ben-chain").getAttribute("data-verified")) === "true",
      "the W-8BEN is active: US dividends at the treaty's 10%, valid through the date, its chain verified",
    );
    const renewal = await asClient("/api/v1/wealth/impuestos/w8ben", {
      method: "POST",
      body: JSON.stringify({ beneficial_owner: true, not_us_person: true, treaty_resident: true, signature: taxes.profile.name }),
    });
    const w8Events = (await asClient("/api/v1/auth/security/events")).body.eventos.filter((e) => e.evento === "W8BEN_CERTIFICADO");
    check(
      renewal.status === 201 &&
        renewal.body.current.version === 2 &&
        renewal.body.chain_verified &&
        JSON.stringify(w8Events.map((e) => e.detalle)) === JSON.stringify(["2", "1"]),
      "a renewal is version 2, chained; both certifications are in the security log",
    );

    // The accounting CSV: reconciled with the summary, then saved.
    const [csvFile] = await Promise.all([page.waitForEvent("download"), page.getByTestId("tax-csv").click()]);
    await page.getByTestId("tax-csv-verified").waitFor();
    const csvPath = `${OUT}/${csvFile.suggestedFilename()}`;
    await csvFile.saveAs(csvPath);
    const csvText = readFileSync(csvPath, "utf8");
    const csvRows = parseCsv(csvText);
    const servedCsv = await (
      await fetch(`${API}/api/v1/wealth/impuestos/export.csv?year=${fiscalYear}`, {
        headers: { authorization: `Bearer ${accountToken}` },
      })
    ).text();
    const yearMovements = taxLedger.filter(
      (m) => mexicoMonth(m.creado_en).startsWith(`${fiscalYear}-`) && BALANCE_MOVEMENTS.includes(m.tipo),
    );
    check(
      csvFile.suggestedFilename() === `synthetic-capital-taxes-${fiscalYear}.csv` &&
        csvText === servedCsv &&
        JSON.stringify(csvRows[0]) === JSON.stringify(CSV_HEADER) &&
        csvRows.length - 1 === yearMovements.length &&
        (await page.getByTestId("tax-csv-verified").innerText()).includes(`${yearMovements.length} movement`),
      `the accounting CSV is saved only after it reconciles: ${yearMovements.length} movements, RFC 4180, exactly what the API serves`,
    );
    const isrCol = (name) => CSV_HEADER.indexOf(name);
    const isrCsvRow = csvRows.find(
      (r) => r[isrCol("type")] === "from_fixed_term" && r[isrCol("reference")] === `MUTUO-${isrContract.folio}`,
    );
    check(
      isrCsvRow !== undefined &&
        toUnits(isrCsvRow[isrCol("interest")]) === isrInterest &&
        toUnits(isrCsvRow[isrCol("isr_withheld")]) === toUnits(isrWithheld) &&
        toUnits(isrCsvRow[isrCol("amount")]) === toUnits(isrContract.principal) + isrInterest - toUnits(isrWithheld),
      `the CSV's maturity row (MUTUO-${isrContract.folio}) has the interest, the ISR withheld and principal + interest − ISR credited`,
    );

    // The Constancia de Retenciones preview, printed like the Document Inbox.
    await page.getByTestId("tax-constancia").click();
    const constancia = page.getByTestId("constancia-viewer");
    await constancia.getByTestId("constancia-screen").waitFor();
    check(
      (await constancia.getByTestId("constancia-year").innerText()) === String(fiscalYear) &&
        (await constancia.getByTestId("constancia-withheld").innerText()).includes(formatMoneyExact(isrWithheld)) &&
        (await constancia.getByTestId("constancia-net-interest").innerText()).includes(
          formatMoneyExact(fromUnits(isrInterest - toUnits(isrWithheld))),
        ) &&
        /^[0-9a-f]{64}$/.test((await constancia.getByTestId("constancia-reference").getAttribute("data-value")) ?? "") &&
        (await constancia.innerText()).includes("It is not a CFDI"),
      "the Constancia preview shows the fiscal year, the ISR withheld at payment and the net interest, the summary's hash, and says it is not a CFDI",
    );
    await shot(page, "constancia", { fullPage: false });
    await page.emulateMedia({ media: "print" });
    const taxPaper = await page.evaluate(() => {
      const copy = document.querySelector("body > .document-print-copy");
      return {
        copy: copy ? getComputedStyle(copy).display : null,
        dialog: getComputedStyle(document.querySelector("dialog")).display,
        paper: copy ? getComputedStyle(copy.querySelector(".print-document")).backgroundColor : null,
        hash: copy?.querySelector("[data-testid=constancia-reference]")?.textContent ?? "",
      };
    });
    const constanciaPdf = await page.pdf({ path: `${OUT}/constancia-de-retenciones.pdf`, format: "A4" });
    await page.emulateMedia({ media: null });
    check(
      taxPaper.copy === "block" &&
        taxPaper.dialog === "none" &&
        taxPaper.paper === "rgb(255, 255, 255)" &&
        /^[0-9a-f]{64}$/.test(taxPaper.hash) &&
        constanciaPdf.subarray(0, 5).toString() === "%PDF-",
      "printed, the Constancia is the paper copy alone, its hash in full, and saves as PDF",
    );
    // Download PDF: the server's Constancia (pure Rust), the contract with its slices and its ISR, the
    // SHA-256 of the JSON constancia it renders and the reserve seal printed on it. The year is in
    // progress, so the JSON (and its digest) moves with every read: the PDF names the one it rendered.
    const [constanciaFile] = await Promise.all([
      page.waitForEvent("download"),
      constancia.getByTestId("constancia-pdf").click(),
    ]);
    const constanciaPath = `${OUT}/${constanciaFile.suggestedFilename()}`;
    await constanciaFile.saveAs(constanciaPath);
    await constancia.getByTestId("constancia-pdf-saved").waitFor();
    const constanciaDigest = await constancia.getByTestId("constancia-pdf-saved").getAttribute("data-digest");
    const constanciaBytes = readFileSync(constanciaPath);
    const constanciaText = pdfText(constanciaBytes);
    const constanciaJson = (await asClient(`/api/v1/wealth/impuestos/constancia?year=${fiscalYear}`)).body;
    check(
      constanciaFile.suggestedFilename() === `synthetic-capital-constancia-${fiscalYear}.pdf` &&
        constanciaBytes.subarray(0, 8).toString() === "%PDF-1.7" &&
        /^[0-9a-f]{64}$/.test(constanciaDigest ?? "") &&
        constanciaText.includes(`SHA-256 ${constanciaDigest}`) &&
        constanciaText.includes(constanciaJson.folio) &&
        constanciaJson.contracts.some(
          (c) =>
            c.folio === isrContract.folio && c.withheld_at_payment && toUnits(c.isr_withheld) === toUnits(isrWithheld),
        ) &&
        toUnits(constanciaJson.isr_withheld) === toUnits(isrWithheld) &&
        constanciaText.includes(formatMoneyExact(isrWithheld).slice(1)) &&
        constanciaText.includes("LISR art. 54") &&
        constanciaText.includes("PROOF OF RESERVE SEAL"),
      `Download PDF saves ${constanciaFile.suggestedFilename()}: the server's Constancia ${constanciaJson.folio}, the ISR withheld at payment (${formatMoneyExact(isrWithheld)}) and its contract, its SHA-256 and the reserve seal printed on it`,
    );
    await shot(page, "constancia-pdf-saved", { fullPage: false });
    await page.keyboard.press("Escape");
    await constancia.waitFor({ state: "detached" });

    // On a phone: the account pages as a strip two wide (the fifth across the row), Taxes gold; the page fits.
    await page.setViewportSize({ width: 390, height: 844 });
    const taxesLink = page.getByRole("navigation", { name: "Account pages" }).getByRole("link", { name: "Taxes" });
    await taxesLink.waitFor();
    check(
      (await taxesLink.getAttribute("aria-current")) === "page" &&
        (await settledStyle(taxesLink, "backgroundColor")) === "rgb(234, 179, 8)" &&
        (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
      "on a phone the Tax Center fits the width, Taxes gold in the account pages' strip",
    );
    await shot(page, "taxes-phone");
    await page.setViewportSize({ width: 1440, height: 1000 });

    // ---------------------------------------------------------------------
    // Savings plans (roadmap item 4): the same purchase every week, two weeks
    // or month, the first at once; listed on the Vault with Pause, Resume and
    // Cancel, live over the vault's WebSocket
    // ---------------------------------------------------------------------
    await page.goto(`${BASE}/dashboard/asset/AUG1`);
    await page.getByTestId("asset-detail").waitFor();
    const cashBeforePlan = (await asClient("/api/v1/tablero")).body.boveda.saldo_disponible;
    await page.getByTestId("asset-buy").click();
    await chooseType("Savings plan");
    await drawer.getByTestId("order-frequency").getByText("Weekly", { exact: true }).click();
    // More than the cash: the first purchase, due now, would be skipped; the drawer says so before anything is sent.
    await typeKeys(["9", "9", "9", "9", "9", "9", "9"]);
    const planCashNote = drawer.getByTestId("order-plan-cash");
    await planCashNote.waitFor();
    check(
      flat(await planCashNote.innerText()) ===
        `The first purchase is due now: with ${formatMoney(cashBeforePlan)} available, it would be skipped.` &&
        (await confirmButton.isEnabled()),
      "a plan larger than the cash can still be created, but the drawer warns that its first purchase would be skipped",
    );
    for (let i = 0; i < 7; i++) await drawer.getByRole("button", { name: "Delete last digit" }).click();
    await typeKeys(["5", "0", "0"]);
    const planSummary = flat(await summary.innerText());
    check(
      (await planCashNote.count()) === 0 &&
        planSummary.includes("Each purchase $500.00") &&
        planSummary.includes("Frequency Weekly") &&
        planSummary.includes("First purchase Now") &&
        planSummary.includes("Then Every week · 9:00 AM") &&
        planSummary.includes("About a month $2,166.67") &&
        (await footnote.innerText()).includes("9:00 a.m. Mexico City time"),
      "a weekly 500.00 plan of gold: the first purchase now, then every week at 9:00 AM, about $2,166.67 a month",
    );
    const sentBeforePlan = ordersSent;
    await confirmButton.click();
    const planReceipt = drawer.getByTestId("order-receipt");
    await planReceipt.waitFor();
    const planCreated = (await asClient("/api/v1/market/savings-plans")).body.plans[0];
    check(
      (await planReceipt.getAttribute("data-outcome")) === "plan" &&
        (await planReceipt.innerText()).includes("Savings plan created") &&
        (await planReceipt.innerText()).includes("Buys $500.00 of AUG1 every week.") &&
        flat(await drawer.getByTestId("receipt-first-purchase").innerText()) === "First purchase 0.31 AUG1 at $1,612.40" &&
        flat(await drawer.getByTestId("receipt-next-purchase").innerText()) ===
          `Next purchase ${formatPlanDate(planCreated.next_execution_at)}` &&
        (await planReceipt.innerText()).includes("$499.84") &&
        ordersSent === sentBeforePlan + 1,
      `Create Savings Plan: the first purchase at once (0.31 AUG1 for $499.84), the next one ${formatPlanDate(planCreated.next_execution_at)}`,
    );
    check(
      planCreated.status === "active" &&
        planCreated.frequency === "weekly" &&
        Date.parse(planCreated.next_execution_at) > Date.now() &&
        new Date(planCreated.next_execution_at).getUTCHours() === 15 &&
        Date.parse(planCreated.upcoming[1]) - Date.parse(planCreated.upcoming[0]) === 7 * 86_400_000,
      "the backend owns the calendar: the next purchase a week from today at 9:00 AM Mexico City (15:00 UTC), then weekly",
    );
    await shot(page, "checkout-plan-receipt");
    await drawer.getByRole("button", { name: "Done" }).click();
    await drawer.waitFor({ state: "detached" });
    await page.getByTestId("asset-detail").getByText("0.31 AUG1", { exact: true }).waitFor({ timeout: 5_000 });
    check(true, "the first purchase reaches the asset's page through the vault's WebSocket: 0.31 AUG1");

    // The Vault: the plan after the open orders and before the assets.
    await openTab(page, "Vault");
    const plansPanel = page.getByTestId("savings-plans");
    const planRows = plansPanel.getByTestId("savings-plan");
    const goldPlan = planRows.and(page.locator(`[data-plan-id="${planCreated.plan_id}"]`));
    await goldPlan.waitFor({ timeout: 5_000 });
    check(
      (await planRows.count()) === 1 &&
        (await goldPlan.getAttribute("data-status")) === "active" &&
        (await goldPlan.getByTestId("savings-plan-cadence").innerText()) === "$500.00 weekly" &&
        (await goldPlan.getByTestId("savings-plan-next-column").innerText()) ===
          formatPlanDate(planCreated.next_execution_at) &&
        (await goldPlan.getByTestId("savings-plan-last").innerText()) ===
          `Bought 0.31 AUG1 at $1,612.40 on ${formatPlanDay(planCreated.last_purchase.executed_at)}` &&
        (await goldPlan.getByTestId("savings-plan-invested").innerText()) === "$499.84" &&
        (await plansPanel.getByTestId("savings-plans-count").innerText()) === "1 active" &&
        (await plansPanel.getByTestId("savings-plans-monthly").innerText()) === "$2,166.67" &&
        (await plansPanel.boundingBox()).y < (await page.getByTestId("asset-list").boundingBox()).y,
      "the Vault lists the plan before the assets: $500.00 weekly, its next date, the purchase made, $499.84 invested",
    );

    // A plan created on another device appears live, newest first: CETES, 100.00 a month (10 titles for 99.44).
    const planDevice = await apiLogin(email, password);
    const cetesPlan = await apiOrder(planDevice, {
      ticker: "CETES28",
      side: "buy",
      amount: "100.00",
      order_type: "savings_plan",
      frequency: "monthly",
    });
    check(
      cetesPlan.status === 201 &&
        cetesPlan.receipt.last_result === "executed" &&
        cetesPlan.receipt.last_purchase.quantity === "10.00000000" &&
        cetesPlan.receipt.last_purchase.amount === "99.44000000",
      `a monthly 100.00 CETES plan from another device buys 10 titles for 99.44 at once (${cetesPlan.status})`,
    );
    const cetesRow = planRows.and(page.locator(`[data-plan-id="${cetesPlan.receipt.plan_id}"]`));
    await cetesRow.waitFor({ timeout: 5_000 });
    check(
      (await planRows.count()) === 2 &&
        (await planRows.first().getAttribute("data-plan-id")) === cetesPlan.receipt.plan_id &&
        (await cetesRow.getByTestId("savings-plan-cadence").innerText()) === "$100.00 monthly" &&
        (await plansPanel.getByTestId("savings-plans-count").innerText()) === "2 active" &&
        (await plansPanel.getByTestId("savings-plans-monthly").innerText()) === "$2,266.67",
      "it appears live, newest first, and the month's total becomes $2,266.67",
    );
    await page.mouse.move(0, 0);
    await shot(page, "savings-plans-desktop");

    // Pause: instant, no next date; Resume: the next date of its calendar.
    const plansNotice = plansPanel.getByTestId("savings-plans-notice");
    await goldPlan.getByTestId("savings-plan-pause").click();
    await goldPlan.and(page.locator("[data-status=paused]")).waitFor({ timeout: 1_000 });
    await plansNotice.filter({ hasText: "Savings plan for AUG1 paused: no purchases until you resume it." }).waitFor();
    check(
      (await goldPlan.getByTestId("savings-plan-next-column").innerText()) === "Paused" &&
        (await goldPlan.getByTestId("savings-plan-resume").isVisible()) &&
        (await plansPanel.getByTestId("savings-plans-count").innerText()) === "1 active · 1 paused" &&
        (await plansPanel.getByTestId("savings-plans-monthly").innerText()) === "$100.00",
      "Pause shows at once: Paused, Resume offered, and the month's total counts only the active plan",
    );
    await goldPlan.getByTestId("savings-plan-resume").click();
    await plansNotice
      .filter({ hasText: `Savings plan for AUG1 resumed. Next purchase: ${formatPlanDate(planCreated.next_execution_at)}.` })
      .waitFor();
    check(
      (await goldPlan.getAttribute("data-status")) === "active" &&
        (await goldPlan.getByTestId("savings-plan-next-column").innerText()) ===
          formatPlanDate(planCreated.next_execution_at),
      "Resume brings back the next date of its calendar (it had not come yet)",
    );

    // On a phone the rows fit the screen, the actions included.
    await page.setViewportSize({ width: 390, height: 844 });
    await plansPanel.scrollIntoViewIfNeeded();
    check(
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)) &&
        (await goldPlan.getByTestId("savings-plan-pause").isVisible()) &&
        (await goldPlan.getByTestId("savings-plan-cancel").isVisible()) &&
        (await goldPlan.getByTestId("savings-plan-next").innerText()).startsWith("Next "),
      "on a phone the savings plans fit the width, Pause and Cancel included, the next date under the plan",
    );
    await shot(page, "savings-plans-mobile");
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Cancel is final: it asks once more, in place. Keep keeps it.
    await cetesRow.getByTestId("savings-plan-cancel").click();
    const keep = cetesRow.getByTestId("savings-plan-cancel-keep");
    await keep.waitFor();
    check(
      (await cetesRow.innerText()).includes("Cancel for good?") &&
        (await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "savings-plan-cancel-keep",
      "Cancel asks once more in place, the focus on Keep",
    );
    await keep.click();
    await cetesRow.getByTestId("savings-plan-cancel").click();
    await cetesRow.getByTestId("savings-plan-cancel-confirm").click();
    await cetesRow.waitFor({ state: "detached", timeout: 2_000 });
    await plansNotice
      .filter({ hasText: "Savings plan for CETES28 cancelled. What it bought stays in your vault." })
      .waitFor();
    const cancelledCetes = await fetch(`${API}/api/v1/market/savings-plans/${cetesPlan.receipt.plan_id}/resume`, {
      method: "POST",
      headers: { authorization: `Bearer ${planDevice}` },
    });
    check(
      (await planRows.count()) === 1 &&
        cancelledCetes.status === 409 &&
        (await cancelledCetes.json()).error.codigo === "PLAN_CANCELADO",
      "Yes, cancel removes it at once, for good: resuming it from another device is refused (409)",
    );
    await goldPlan.getByTestId("savings-plan-cancel").click();
    await goldPlan.getByTestId("savings-plan-cancel-confirm").click();
    await goldPlan.waitFor({ state: "detached", timeout: 2_000 });
    await plansPanel.waitFor({ state: "detached", timeout: 10_000 });
    check(true, "with no plans left, the Savings plans section leaves the Vault once its notice is read");
    const afterPlans = (await asClient("/api/v1/tablero")).body.boveda.saldo_disponible;
    check(
      toUnits(afterPlans) === toUnits(cashBeforePlan) - toUnits("499.84") - toUnits("99.44"),
      "the two first purchases (499.84 and 99.44) are all the plans charged; cancelling moves no money",
    );
    // What the plans bought is the client's like any purchase: sold back at the same prices, the cash is
    // exactly what it was (and the second pass starts, as before, with nothing in the market).
    const goldBack = await apiOrder(planDevice, { ticker: "AUG1", side: "sell", amount: "499.84" });
    const cetesBack = await apiOrder(planDevice, { ticker: "CETES28", side: "sell", amount: "99.44" });
    const cashAfterSales = (await asClient("/api/v1/tablero")).body.boveda.saldo_disponible;
    check(
      goldBack.status === 201 &&
        goldBack.receipt.quantity === "0.31000000" &&
        cetesBack.status === 201 &&
        cetesBack.receipt.quantity === "10.00000000" &&
        toUnits(cashAfterSales) === toUnits(cashBeforePlan),
      "the plans' 0.31 AUG1 and 10 CETES28 sell like any position: the cash is back to the cent",
    );

    // ---------------------------------------------------------------------
    // Watchlist, price alerts and the order history: the stars on Discover
    // and an asset's page, price targets the market worker reaches (the
    // notice on any page), the Vault's Watchlist and the Orders page
    // ---------------------------------------------------------------------
    const TIP_OFF =
      /\b(compliance hold|compliance review|frozen|freeze|restrict\w*|AML|PLD|suspicious|alert|congel\w*|preventiv\w*|UIF|investigat\w*|risk)\b/i;
    /** Polls `probe` until it returns something truthy (or `timeout` ms pass); returns its last value. */
    const eventually = async (probe, timeout = 5_000) => {
      const end = Date.now() + timeout;
      let value = await probe();
      while (!value && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        value = await probe();
      }
      return value;
    };
    const watchedTickers = async () =>
      (await asClient("/api/v1/market/watchlist")).body.items.map((item) => item.ticker).join(",");
    check((await watchedTickers()) === "", "the watchlist starts empty");

    // Discover: the star on a row follows the asset without opening it.
    await openTab(page, "Discover");
    const silverRow = page.getByTestId("market-row").and(page.locator("[data-ticker=AGT1]"));
    const silverStar = silverRow.getByTestId("watch-toggle");
    await silverStar.and(page.locator(":enabled")).waitFor();
    check(
      (await silverStar.getAttribute("aria-pressed")) === "false" &&
        (await silverStar.getAttribute("aria-label")) === "Add AGT1 to your watchlist",
      "each Discover row ends with an outlined star: Add AGT1 to your watchlist",
    );
    await silverStar.click();
    await silverStar.and(page.locator("[aria-pressed=true]")).waitFor({ timeout: 1_000 });
    await page.mouse.move(0, 0);
    check(
      new URL(page.url()).pathname === "/dashboard/discover" &&
        (await silverStar.getAttribute("aria-label")) === "Remove AGT1 from your watchlist" &&
        (await settledStyle(silverStar, "color")) === "rgb(234, 179, 8)" &&
        (await eventually(async () => (await watchedTickers()) === "AGT1")),
      "pressed, the star turns solid gold at once and stays on Discover; the server follows AGT1",
    );
    await silverRow.scrollIntoViewIfNeeded();
    await shot(page, "discover-watch-star", { fullPage: false });

    // AGT1's page: its header says so; the Price alerts card sets targets on either side of the price.
    await silverRow.getByTestId("market-row-link").click();
    await page.waitForURL("**/dashboard/asset/AGT1");
    const headerStar = page.getByTestId("asset-detail").getByTestId("watch-toggle");
    await headerStar.and(page.locator("[aria-pressed=true]")).waitFor();
    check(
      flat(await headerStar.innerText()).toLowerCase() === "watching",
      "the asset's header star reads Watching for an asset followed from Discover",
    );
    const alertsCard = page.getByTestId("price-alerts");
    const targetField = alertsCard.getByTestId("price-alert-target");
    const targetHint = alertsCard.getByTestId("price-alert-hint");
    const notifyMe = alertsCard.getByTestId("price-alert-submit");
    const targetRows = alertsCard.getByTestId("price-alert");
    check(
      (await alertsCard.getByTestId("price-alerts-count").innerText()) === "NONE SET" &&
        (await targetRows.count()) === 0 &&
        !(await notifyMe.isEnabled()),
      "the Price alerts card starts with none set, Notify me disabled",
    );
    await targetField.fill("548.20");
    check(
      (await targetHint.innerText()) === "AGT1 is at $548.20 now: choose a price above or below it." &&
        (await targetField.getAttribute("aria-invalid")) === "true" &&
        !(await notifyMe.isEnabled()),
      "a target at the current price cannot be set, and the card says why",
    );
    await targetField.fill("560");
    check(
      (await targetHint.innerText()) === "Notify me when AGT1 rises to $560.00" && (await notifyMe.isEnabled()),
      "above the price, it waits for a rise: Notify me when AGT1 rises to $560.00",
    );
    await notifyMe.click();
    await alertsCard.getByTestId("price-alert-made").waitFor();
    await targetField.fill("540");
    check(
      (await targetHint.innerText()) === "Notify me when AGT1 falls to $540.00",
      "below it, for a fall: Notify me when AGT1 falls to $540.00",
    );
    await notifyMe.press("Enter");
    await eventually(async () => (await targetRows.count()) === 2);
    const targetsSet = (await asClient("/api/v1/market/alerts")).body.alerts;
    check(
      targetsSet.length === 2 &&
        targetsSet.every((a) => a.ticker === "AGT1" && a.status === "active" && a.reference_price === "548.20000000") &&
        JSON.stringify(targetsSet.map((a) => [a.direction, a.target_price]).sort()) ===
          JSON.stringify([
            ["above", "560.00000000"],
            ["below", "540.00000000"],
          ]) &&
        (await targetField.inputValue()) === "",
      "two targets set, once each: rises to 560.00 and falls to 540.00, both against 548.20",
    );
    check(
      JSON.stringify(await targetRows.evaluateAll((rows) => rows.map((r) => r.querySelector("p")?.textContent))) ===
        JSON.stringify(["Falls to $540.00", "Rises to $560.00"]) &&
        (await alertsCard.getByTestId("price-alerts-count").innerText()) === "2 ACTIVE" &&
        (await targetRows.first().innerText()).includes("Set at $548.20"),
      "the card lists them nearest first (540.00 is 8.20 away, 560.00 is 11.80), each with the price it was set at",
    );
    check(!TIP_OFF.test(await alertsCard.innerText()), "the card never says the singular word an AML hold would use");
    await alertsCard.scrollIntoViewIfNeeded();
    await shot(page, "asset-price-alerts");

    // The market worker reaches the 560.00 target when silver trades above it (the price moves in the
    // database, as the price oracle will move it); the notice shows wherever the client is.
    await openTab(page, "Vault");
    sql("UPDATE mercado.activos SET precio = 560.35 WHERE ticker = 'AGT1'");
    const reachedNotice = page.getByTestId("price-target-notices");
    try {
      await reachedNotice.waitFor({ timeout: 15_000 });
    } finally {
      sql("UPDATE mercado.activos SET precio = 548.20 WHERE ticker = 'AGT1'");
    }
    const reachedTargets = (await asClient("/api/v1/market/alerts")).body.alerts;
    const reachedOne = reachedTargets.find((a) => a.status === "triggered");
    check(
      flat(await reachedNotice.innerText()).startsWith(
        "PRICE TARGET REACHED AGT1 rose to $560.35, past your $560.00 target.",
      ) &&
        reachedOne?.target_price === "560.00000000" &&
        reachedOne.triggered_price === "560.35000000" &&
        reachedTargets.filter((a) => a.status === "active").length === 1 &&
        !TIP_OFF.test(await reachedNotice.innerText()),
      "silver at 560.35: the worker marks the target reached at that price, and the Vault says Price target reached",
    );
    await shot(page, "price-target-reached", { fullPage: false });
    await reachedNotice.getByRole("link", { name: "View AGT1" }).click();
    await page.waitForURL("**/dashboard/asset/AGT1");
    const reachedRow = targetRows.and(page.locator("[data-status=triggered]"));
    await reachedRow.waitFor();
    check(
      (await reachedRow.innerText()).includes("AGT1 rose to $560.35, past your $560.00 target.") &&
        (await reachedRow.getByTestId("price-alert-cancel").count()) === 0 &&
        (await alertsCard.getByTestId("price-alerts-count").innerText()) === "1 ACTIVE · 1 REACHED",
      "View AGT1 opens the asset: the target shows Reached with the price that reached it, nothing to cancel",
    );
    await reachedNotice.getByTestId("price-target-dismiss").click();
    await reachedNotice.waitFor({ state: "detached" });
    await page.goto(`${BASE}/dashboard`);
    await page.getByTestId("vault-total").waitFor();
    await page.waitForTimeout(500);
    check((await reachedNotice.count()) === 0, "dismissed, the notice stays gone on this device after a reload");

    // -----------------------------------------------------------------------
    // The Notification Center (roadmap 30): the bell, its drawer and its page
    // -----------------------------------------------------------------------
    const bell = page.getByTestId("notification-bell");
    const bellBadge = page.getByTestId("notification-badge");
    await bell.waitFor();
    // Dismissing the notice marks that target read in the center; the mark is
    // on its way, so wait for the account to have it before counting.
    let centroAvisos = (await asClient("/api/v1/wealth/notifications")).body;
    for (let intento = 0; intento < 20; intento += 1) {
      if (centroAvisos.notifications.find((n) => n.kind === "PRICE_TARGET_REACHED")?.read === true) break;
      await page.waitForTimeout(500);
      centroAvisos = (await asClient("/api/v1/wealth/notifications")).body;
    }
    // And the bell shows the same count the API answers.
    await page.waitForFunction(
      (total) => Number(document.querySelector("[data-testid=notification-bell]")?.getAttribute("data-unread")) === total,
      centroAvisos.unread.total,
    );
    const targetNotification = centroAvisos.notifications.find((n) => n.kind === "PRICE_TARGET_REACHED");
    check(
      centroAvisos.unread.total ===
        centroAvisos.unread.market + centroAvisos.unread.transfers + centroAvisos.unread.security &&
        targetNotification?.read === true &&
        targetNotification.id === `pt-${reachedOne.alert_id}` &&
        targetNotification.ticker === "AGT1" &&
        targetNotification.price === "560.35000000",
      "the bell counts what is unread, and dismissing the notice marked the reached target read in the center",
    );
    check(
      !TIP_OFF.test(JSON.stringify(centroAvisos)) &&
        !/\b(aml|pld|uif|nivel_riesgo|es_pep|retenido)\b/i.test(JSON.stringify(centroAvisos)),
      "no notification carries a word a client may not read",
    );

    await bell.click();
    const bellDrawer = page.getByTestId("notification-drawer");
    await bellDrawer.waitFor();
    const bellRows = bellDrawer.getByTestId("notification-row");
    await bellRows.first().waitFor();
    const avisoKinds = await bellRows.evaluateAll((els) => els.map((el) => el.dataset.kind));
    const avisoIds = await bellRows.evaluateAll((els) => els.map((el) => el.dataset.notificationId));
    check(
      avisoKinds.length > 0 &&
        avisoKinds.length <= 8 &&
        JSON.stringify(avisoIds) === JSON.stringify(centroAvisos.notifications.slice(0, avisoIds.length).map((n) => n.id)) &&
        (await bellDrawer.getByTestId("notification-mark-all").isEnabled()),
      `the drawer lists the latest few, newest first (${avisoKinds.slice(0, 3).join(", ")})`,
    );
    await shot(page, "notification-drawer", { fullPage: false });

    // A filter asks the API for its own category, and its chip counts its unread.
    await bellDrawer.getByTestId("notification-filter").and(page.locator("[data-category=SECURITY]")).click();
    await page.waitForTimeout(400);
    const securityKinds = await bellRows.evaluateAll((els) => els.map((el) => el.dataset.category));
    check(
      securityKinds.length > 0 && securityKinds.every((c) => c === "SECURITY"),
      "the Security filter shows only the account's own changes",
    );
    await bellDrawer.getByTestId("notification-filter").and(page.locator("[data-category=ALL]")).click();
    await page.waitForTimeout(400);

    // One row marked read: the badge drops at once, and it stays read.
    const unreadRow = bellRows.and(page.locator("[data-read=false]")).first();
    const unreadId = await unreadRow.getAttribute("data-notification-id");
    const antesDeMarcar = Number(await bell.getAttribute("data-unread"));
    await unreadRow.getByTestId("notification-mark-read").click();
    // The badge drops as soon as it is clicked (the mark is on its way)...
    await page.waitForFunction(
      (n) => Number(document.querySelector("[data-testid=notification-bell]")?.getAttribute("data-unread")) === n,
      antesDeMarcar - 1,
    );
    // ...and the account keeps it, which is what the next session will read.
    let afterOne = (await asClient("/api/v1/wealth/notifications")).body;
    for (let intento = 0; intento < 20; intento += 1) {
      if (afterOne.notifications.find((n) => n.id === unreadId)?.read === true) break;
      await page.waitForTimeout(500);
      afterOne = (await asClient("/api/v1/wealth/notifications")).body;
    }
    check(
      afterOne.unread.total === antesDeMarcar - 1 &&
        afterOne.notifications.find((n) => n.id === unreadId)?.read === true,
      "marking one read drops the badge and is remembered by the account",
    );
    // Marking it again marks nothing: it was already read.
    const again = await asClient("/api/v1/wealth/notifications/read", {
      method: "POST",
      body: JSON.stringify({ id: unreadId }),
    });
    check(again.status === 200 && again.body.marked === 0, "marking a read notification again marks nothing (200)");

    // Mark all as read: the badge goes, and so does what the account has unread.
    await bellDrawer.getByTestId("notification-mark-all").click();
    await page.waitForFunction(() => document.querySelector("[data-testid=notification-badge]") === null);
    let sinPendientes = (await asClient("/api/v1/wealth/notifications")).body;
    for (let intento = 0; intento < 20; intento += 1) {
      if (sinPendientes.unread.total === 0) break;
      await page.waitForTimeout(500);
      sinPendientes = (await asClient("/api/v1/wealth/notifications")).body;
    }
    check(
      sinPendientes.unread.total === 0 &&
        sinPendientes.notifications.every((n) => n.read) &&
        (await bell.getAttribute("data-unread")) === "0" &&
        (await bellBadge.count()) === 0,
      "Mark all as read empties the badge and every row",
    );

    // The full page, from the bellDrawer's See all.
    await bellDrawer.getByTestId("notification-see-all").click();
    await page.waitForURL("**/dashboard/notifications");
    const fullList = page.getByTestId("notification-center");
    await fullList.getByTestId("notification-row").first().waitFor();
    check(
      (await fullList.getByTestId("notification-filter").count()) === 4 &&
        (await page.getByRole("heading", { name: "Today" }).count()) === 1 &&
        !TIP_OFF.test(await page.locator("main").innerText()),
      "the notifications page groups by day, filters by category and says nothing it should not",
    );
    await shot(page, "notifications-page");

    // A deep link leads where the notification is about.
    const transferRow = fullList
      .getByTestId("notification-row")
      .and(page.locator("[data-category=TRANSFERS]"))
      .first();
    await transferRow.getByTestId("notification-link").click();
    await page.waitForURL("**/dashboard/transfers**");
    await page.getByTestId("transfer-row").first().waitFor();
    check(true, "a transfer notification opens its transfer in Transfers");

    // A security event arrives while the page is open: the badge follows the
    // WebSocket, with no reload (the database announces it, 0028).
    await page.goto(`${BASE}/dashboard`);
    await page.getByTestId("vault-total").waitFor();
    await bell.waitFor();
    check((await bellBadge.count()) === 0, "nothing unread when the page opens");
    const otraSesion = await fetch(`${API}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0" },
      body: JSON.stringify({ email, password }),
    });
    check(otraSesion.status === 200, "a sign-in from another browser");
    await bellBadge.waitFor({ timeout: 15_000 });
    check(
      (await bellBadge.innerText()) === "1" && Number(await bell.getAttribute("data-unread")) === 1,
      "the badge appears by itself: the WebSocket brought the new sign-in",
    );
    await bell.click();
    await bellDrawer.waitFor();
    // The badge moved first, so opening the drawer reloads its list (NotificationBell): wait for that page
    // rather than read the rows it showed a moment before.
    await page
      .waitForFunction(
        () =>
          document
            .querySelector('[data-testid="notification-drawer"] [data-testid="notification-row"]')
            ?.getAttribute("data-kind") === "NEW_DEVICE_SIGN_IN",
        null,
        { timeout: 15_000 },
      )
      .catch(() => {});
    const avisoReciente = bellRows.first();
    check(
      (await avisoReciente.getAttribute("data-kind")) === "NEW_DEVICE_SIGN_IN" &&
        (await avisoReciente.innerText()).includes("Firefox on Linux"),
      "the drawer names the device that signed in",
    );
    await bellDrawer.getByTestId("notification-mark-all").click();
    await page.waitForFunction(() => document.querySelector("[data-testid=notification-badge]") === null);
    await bellDrawer.getByTestId("notification-drawer-close").click();
    await bellDrawer.waitFor({ state: "detached" });
    const lateCancel = await asClient(`/api/v1/market/alerts/${reachedOne.alert_id}/cancel`, { method: "POST" });
    check(
      lateCancel.status === 409 && lateCancel.body.error.codigo === "AVISO_DISPARADO",
      "a reached target cannot be cancelled (409 AVISO_DISPARADO)",
    );

    // The Vault's Watchlist: followed and not held, with its nearest target; its star unfollows.
    const watchlist = page.getByTestId("vault-watchlist");
    const silverWatch = watchlist.getByTestId("watchlist-row").and(page.locator("[data-ticker=AGT1]"));
    await silverWatch.waitFor();
    check(
      (await watchlist.getByTestId("vault-watchlist-count").innerText()) === "1 asset you're watching" &&
        (await silverWatch.innerText()).includes("Tokenized silver, 1 oz") &&
        (await silverWatch.innerText()).includes("$548.20") &&
        (await silverWatch.getByTestId("watchlist-row-target").innerText()) === "Falls to $540.00" &&
        (await watchlist.boundingBox()).y > (await page.getByTestId("asset-list").boundingBox()).y &&
        !TIP_OFF.test(await watchlist.innerText()),
      "the Vault's Watchlist, after the assets: AGT1 at $548.20, its active target Falls to $540.00",
    );
    await watchlist.scrollIntoViewIfNeeded();
    await shot(page, "vault-watchlist", { fullPage: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await watchlist.scrollIntoViewIfNeeded();
    check(
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)) &&
        (await silverWatch.getByTestId("watch-toggle").isVisible()),
      "on a phone the Watchlist fits the width, its star included",
    );
    await shot(page, "vault-watchlist-mobile", { fullPage: false });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // The last target cancelled from the asset's card: the row goes at once.
    await page.goto(`${BASE}/dashboard/asset/AGT1`);
    const fallTarget = targetRows.and(page.locator("[data-status=active]"));
    await fallTarget.waitFor();
    await fallTarget.getByTestId("price-alert-cancel").click();
    await fallTarget.waitFor({ state: "detached", timeout: 1_000 });
    check(
      (await alertsCard.getByTestId("price-alerts-count").innerText()) === "1 REACHED" &&
        (await eventually(async () =>
          (await asClient("/api/v1/market/alerts")).body.alerts.every((a) => a.status === "triggered"),
        )),
      "Cancel takes the active target off at once; the server keeps only the reached one",
    );
    // Unfollowed from the header, the Vault has no Watchlist left.
    await headerStar.click();
    await headerStar.and(page.locator("[aria-pressed=false]")).waitFor({ timeout: 1_000 });
    check(
      flat(await headerStar.innerText()).toLowerCase() === "watch" &&
        (await eventually(async () => (await watchedTickers()) === "")),
      "the header star unfollows AGT1: Watch again, and the server agrees",
    );
    await openTab(page, "Vault");
    await page.getByTestId("asset-list").waitFor();
    await page.waitForTimeout(300);
    check((await watchlist.count()) === 0, "with nothing followed, the Watchlist is not on the Vault");

    // Orders: from the Vault's assets, the history, page by page, exactly as the API has it.
    const historyAll = [];
    for (let cursor = null, first = true; first || cursor !== null; first = false) {
      const path = `/api/v1/market/orders/history?limit=100${cursor ? `&cursor=${cursor}` : ""}`;
      const page100 = (await asClient(path)).body;
      historyAll.push(...page100.orders);
      cursor = page100.next_cursor;
    }
    const pendingNow = (await asClient("/api/v1/market/orders/pending")).body.orders;
    // Pages of 3 here (the page's request rewritten on its way out), so this client's few orders take several.
    const HISTORY_PAGE = 3;
    const historyRoute = "**/api/v1/market/orders/history?*";
    await page.route(historyRoute, (route) => {
      const url = route.request().url();
      return route.continue({ url: url.replace(/limit=\d+/, `limit=${HISTORY_PAGE}`) });
    });
    await page.getByTestId("vault-order-history").click();
    await page.waitForURL("**/dashboard/orders?tab=history");
    const ordersTabs = page.getByTestId("orders-tabs");
    const historyRows = page.getByTestId("history-row");
    await historyRows.first().waitFor();
    const vaultTab = mainNav(page).getByRole("link", { name: "Vault", exact: true });
    check(
      (await ordersTabs.getByRole("radio", { name: "History" }).isChecked()) &&
        (await vaultTab.getAttribute("aria-current")) === "page" &&
        (await page.getByTestId("orders-back").innerText()).toLowerCase() === "back to vault",
      "Order history opens the Orders page on History; the Vault stays the current tab, and Back returns to it",
    );
    const more = page.getByTestId("order-history-more");
    const firstPage = await historyRows.count();
    let loadMoreClicks = 0;
    while ((await more.count()) > 0) {
      const shown = await historyRows.count();
      await more.click();
      loadMoreClicks += 1;
      await eventually(async () => (await historyRows.count()) > shown);
    }
    const shownIds = await historyRows.evaluateAll((rows) => rows.map((r) => r.getAttribute("data-order-id")));
    const apiIds = historyAll.map((o) => o.order_id);
    check(
      historyAll.length > HISTORY_PAGE &&
        firstPage === HISTORY_PAGE &&
        loadMoreClicks === Math.ceil(historyAll.length / HISTORY_PAGE) - 1 &&
        isDeepStrictEqual(shownIds, apiIds) &&
        (await page.getByTestId("order-history-shown").innerText()) ===
          `${historyAll.length} orders: that's all of them`,
      `the history shows all ${historyAll.length} orders, newest first, a page at a time (Load more ${loadMoreClicks}×), as the API lists them`,
    );
    await page.unroute(historyRoute);
    const kinds = new Set(historyAll.map((o) => `${o.status}:${o.order_type}`));
    check(
      ["filled:market", "filled:savings_plan", "cancelled:limit"].every((kind) => kinds.has(kind)),
      `it holds every kind this client placed: ${[...kinds].sort().join(", ")}`,
    );
    const newest = historyRows.first();
    check(
      (await newest.getByTestId("history-kind").innerText()) === "Market sale" &&
        (await newest.getAttribute("data-ticker")) === "CETES28" &&
        (await newest.getByTestId("history-status").last().innerText()) === "FILLED" &&
        (await newest.getByTestId("history-amount").innerText()) === "$99.44" &&
        (await newest.innerText()).includes("10 CETES28"),
      "the newest is the CETES28 sale that closed the plans: Market sale, Filled, $99.44 for 10 CETES28",
    );
    const planBuy = historyRows.and(page.locator("[data-order-type=savings_plan]")).first();
    check(
      (await planBuy.getByTestId("history-kind").innerText()) === "Savings plan purchase" &&
        (await planBuy.innerText()).includes("at $"),
      "a savings plan's purchase is labelled as such, with its price",
    );
    const cancelledRow = historyRows.and(page.locator("[data-status=cancelled]")).first();
    check(
      (await cancelledRow.getByTestId("history-status").last().innerText()) === "CANCELLED" &&
        (await cancelledRow.innerText()).includes("Not filled") &&
        /\b(Limit|Stop) \$/.test(await cancelledRow.innerText()),
      "a cancelled limit or stop order shows its price and Not filled",
    );
    for (const rejected of historyAll.filter((o) => o.status === "rejected")) {
      const row = historyRows.and(page.locator(`[data-order-id="${rejected.order_id}"]`));
      check(
        (await row.getByTestId("history-reason").innerText()) === rejectReasonText(rejected.reject_reason),
        `a rejected ${rejected.order_type} order says why in plain English (${rejected.reject_reason})`,
      );
    }
    check(!TIP_OFF.test(await page.getByTestId("order-history").innerText()), "the history never tips anything off");
    await page.mouse.move(0, 0);
    await shot(page, "orders-history-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    check(
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)) &&
        (await newest.getByTestId("history-status").first().isVisible()),
      "on a phone the history fits the width, each status badge beside its order",
    );
    await shot(page, "orders-history-mobile", { fullPage: false });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // Open: the same list as the Vault's, here even when there are none; the address follows the tab.
    await ordersTabs.getByText("Open", { exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/dashboard/orders" && url.search === "");
    if (pendingNow.length === 0) {
      await page.getByTestId("open-orders-empty").waitFor();
      check(
        (await page.getByTestId("open-orders-count").innerText()) === "No open orders",
        "Open, with nothing waiting: the card says so and points to Discover",
      );
    } else {
      await page.getByTestId("open-order").first().waitFor();
      check(
        (await page.getByTestId("open-order").count()) === pendingNow.length,
        `Open lists the ${pendingNow.length} order(s) still waiting for their price`,
      );
    }
    await page.reload();
    const openContent = page.getByTestId(pendingNow.length === 0 ? "open-orders-empty" : "open-order");
    await openContent.first().waitFor();
    check(
      await ordersTabs.getByRole("radio", { name: "Open" }).isChecked(),
      "a reload keeps the tab the address names (Open)",
    );
    await shot(page, "orders-open");
    await page.getByTestId("orders-back").click();
    await page.waitForURL("**/dashboard");

    // ---------------------------------------------------------------------
    // Activity (roadmap item 23): every money movement of the vault in one
    // ledger, from the Vault's last line, against the API's own figures
    // ---------------------------------------------------------------------
    await page.getByTestId("vault-activity").click();
    await page.waitForURL("**/dashboard/activity");
    const activityRows = page.getByTestId("activity-row");
    await activityRows.first().waitFor();
    const ledgerToken = await pageToken(page);
    const asLedgerClient = async (path) =>
      (await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${ledgerToken}` } })).json();
    const activityApi = (query = "") => asLedgerClient(`/api/v1/wealth/activity${query}`);
    const fullActivity = await activityApi("?limit=200");
    const firstActivity = fullActivity.entries.slice(0, 50);
    check(
      JSON.stringify(await activityRows.evaluateAll((rows) => rows.map((r) => r.getAttribute("data-id")))) ===
        JSON.stringify(firstActivity.map((e) => e.id)),
      `the ledger lists the API's ${firstActivity.length} newest movements in the ledger's order, a heading per day`,
    );
    const activityKinds = new Set(fullActivity.entries.map((e) => e.kind));
    check(
      ["DEPOSIT", "BUY", "SELL", "FIXED_TERM_INVESTMENT", "FIXED_TERM_MATURITY"].every((k) => activityKinds.has(k)),
      `the deposits, the buys, the sale, the fixed-term investments and the maturity are all there (${[...activityKinds].join(", ")})`,
    );
    const isrMaturity = fullActivity.entries.find(
      (e) => e.kind === "FIXED_TERM_MATURITY" && e.contract_folio === isrContract.folio,
    );
    check(
      isrMaturity !== undefined &&
        toUnits(isrMaturity.isr_withheld) === toUnits(isrWithheld) &&
        toUnits(isrMaturity.interest) === isrInterest &&
        toUnits(isrMaturity.amount) ===
          toUnits(isrMaturity.principal) + toUnits(isrMaturity.interest) - toUnits(isrMaturity.isr_withheld) &&
        (await activityRows.and(page.locator(`[data-id="${isrMaturity.id}"]`)).innerText()).includes("ISR withheld"),
      `the maturity of #${isrContract.folio} carries the ISR withheld from its interest: principal + interest − ISR`,
    );
    const shownAmounts = await page.getByTestId("activity-amount").allInnerTexts();
    check(
      shownAmounts.length === firstActivity.length &&
        shownAmounts.every((text, i) => text.replace(/\s+/g, "") === `${signedAmount(firstActivity[i])}MXN`),
      "every amount is the API's to the cent, signed by the way the money went",
    );
    const activityAccount = (await asLedgerClient("/api/v1/tablero")).boveda;
    const activityNet = addUnits(fullActivity.totals.all.inflow, `-${fullActivity.totals.all.outflow}`);
    check(
      toUnits(activityNet) ===
        toUnits(activityAccount.saldo_disponible) +
          toUnits(activityAccount.saldo_bloqueado) +
          toUnits(activityAccount.saldo_comprometido ?? "0") &&
        (await page.getByTestId("activity-net").innerText()) === signedNet(activityNet),
      `the ledger adds up to the vault's cash: in minus out is the balance (${signedNet(activityNet)}), as the Net figure says`,
    );
    const activityText = await page.getByTestId("activity-ledger").innerText();
    check(
      !/\b(hold|holds|retained|frozen|alert|compliance|risk)\b/i.test(activityText),
      "no hold, no commitment and no wording that could tip anyone off",
    );
    await shot(page, "activity");

    // The filters: each its own category, the counts of the same snapshot on the pills.
    const filterPill = (f) => page.locator(`[data-testid=activity-filter][data-filter=${f}]`);
    await filterPill("TRADES").click();
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll("[data-testid=activity-row]")];
      return rows.length > 0 && rows.every((r) => r.dataset.kind === "BUY" || r.dataset.kind === "SELL");
    });
    check(
      (await activityRows.count()) === Math.min(50, fullActivity.totals.trades.count) &&
        (await filterPill("TRADES").getAttribute("aria-pressed")) === "true" &&
        (await filterPill("TRADES").innerText()).replace(/\s+/g, " ").endsWith(` ${fullActivity.totals.trades.count}`),
      `Trades shows only buys and sells, ${fullActivity.totals.trades.count} of them, as its pill says`,
    );
    // A trade leads to its confirmation.
    const tradeRow = activityRows.first();
    const tradeId = await tradeRow.getAttribute("data-id");
    const tradeOrder = (await activityApi("?category=TRADES&limit=200")).entries.find((e) => e.id === tradeId).order_id;
    await tradeRow.getByTestId("activity-link").filter({ hasText: "Confirmation" }).click();
    await page.waitForURL(`**/dashboard/documents?id=co_${tradeOrder}`);
    await page.getByTestId("document-viewer").getByTestId("document-screen").waitFor();
    check(true, "a trade's Confirmation opens its trade confirmation in the document viewer");
    await page.goBack();
    await page.waitForURL("**/dashboard/activity");
    // A deposit leads to its SPEI in the transfers tracker.
    await filterPill("DEPOSITS").click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("[data-testid=activity-row]")].every((r) => r.dataset.kind === "DEPOSIT"),
    );
    const depositEntry = (await activityApi("?category=DEPOSITS&limit=200")).entries.find(
      (e) => e.transfer_id !== undefined,
    );
    const depositRow = activityRows.and(page.locator(`[data-id="${depositEntry.id}"]`));
    check(
      (await depositRow.innerText()).includes(depositEntry.counterparty),
      `a deposit names who sent it (${depositEntry.counterparty}), with its bank and the last digits of their account`,
    );
    await depositRow.getByTestId("activity-link").filter({ hasText: "View transfer" }).click();
    await page.waitForURL(`**/dashboard/transfers?transfer=${depositEntry.transfer_id}`);
    const activityInspector = page.getByTestId("transfer-inspector");
    await activityInspector.and(page.locator("[data-status=ready]")).waitFor();
    check(
      (await activityInspector.getAttribute("data-transfer-id")) === depositEntry.transfer_id,
      "a deposit's View transfer opens that SPEI in the transfers tracker",
    );
    await page.keyboard.press("Escape");
    await page.goto(`${BASE}/dashboard/activity`);
    await activityRows.first().waitFor();

    // On a phone: the ledger fits, amounts whole on their line.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    check(
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)) &&
        (await page
          .getByTestId("activity-amount")
          .first()
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1)),
      "on a phone the ledger fits the width, each amount whole",
    );
    await shot(page, "activity-phone", { fullPage: false });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // From the Account page too: its ledger card's last line, and Back returns there.
    await openTab(page, "Account");
    await page.getByTestId("ledger-activity").click();
    await page.waitForURL("**/dashboard/activity");
    const activityBack = page.getByTestId("activity-back");
    check(
      (await activityBack.innerText()).toLowerCase().includes("back to account"),
      "opened from the Account page, the ledger belongs to it: Back to account",
    );
    await activityBack.click();
    await page.waitForURL("**/dashboard/account");

    // ---------------------------------------------------------------------
    // Corporate calendar (roadmap item 12): from Discover, the market's dates
    // and this client's fixed-term maturity in date order, against the API;
    // My portfolio & watchlist kept in the address; a ticker to its asset,
    // whose page lists its own next dates
    // ---------------------------------------------------------------------
    await openTab(page, "Discover");
    await page.getByTestId("discover-calendar").click();
    await page.waitForURL("**/dashboard/calendar");
    const calendarEvents = page.getByTestId("calendar-event");
    await calendarEvents.first().waitFor();
    const calendarToken = await pageToken(page);
    const calendarApi = async (scope) =>
      (
        await fetch(`${API}/api/v1/market/corporate-events?scope=${scope}`, {
          headers: { authorization: `Bearer ${calendarToken}` },
        })
      ).json();
    const shownCalendar = async () => calendarEvents.evaluateAll((rows) => rows.map((r) => r.dataset.id));
    const marketCalendar = await calendarApi("ALL");
    check(
      JSON.stringify(await shownCalendar()) === JSON.stringify(marketCalendar.events.map((e) => e.id)) &&
        marketCalendar.events.every((e, i, all) => i === 0 || all[i - 1].date <= e.date),
      `the calendar lists the API's ${marketCalendar.events.length} upcoming events, in date order`,
    );
    check(
      marketCalendar.events.some((e) => e.ticker === "STSLA" && e.type === "QUARTERLY_REPORT" && !e.confirmed) &&
        marketCalendar.events.some((e) => e.ticker === "CETES28" && e.type === "MATURITY" && e.confirmed) &&
        marketCalendar.events.some((e) => e.ticker === "AUG1"),
      "STSLA's next earnings (estimated), CETES28's weekly maturities (confirmed) and the gold attestations are on it",
    );
    check(
      JSON.stringify(await page.getByTestId("calendar-type").evaluateAll((b) => b.map((x) => x.dataset.type))) ===
        JSON.stringify([
          ...["DIVIDEND", "QUARTERLY_REPORT", "MATURITY", "COUPON"],
          ...marketCalendar.events.map((e) => e.type),
        ]),
      "each event carries its type's badge, after the legend's four",
    );
    const countOf = (type) => marketCalendar.events.filter((e) => e.type === type).length;
    const legendCounts = await page
      .getByTestId("calendar-legend")
      .locator("li")
      .evaluateAll((items) =>
        items.map(
          (li) => `${li.querySelector("[data-testid=calendar-type]").dataset.type}:${li.lastElementChild.textContent}`,
        ),
      );
    check(
      JSON.stringify(legendCounts) ===
        JSON.stringify(["DIVIDEND", "QUARTERLY_REPORT", "MATURITY", "COUPON"].map((t) => `${t}:${countOf(t)}`)),
      `the legend counts the events by type (${legendCounts.join(", ")})`,
    );
    // This client's fixed term: the contract's own maturity and what it returns.
    const [termFolio, termMaturity, termPrincipal] = sql(
      `SELECT c.folio, c.fecha_vencimiento, c.principal FROM sofom.contratos_mutuo c
         JOIN kyc.clientes k ON k.id = c.cliente_id
        WHERE lower(k.email) = lower('${email}') AND c.estado = 'VIGENTE'`,
    )
      .trim()
      .split("|");
    const ownTerm = marketCalendar.events.find((e) => e.source === "fixed_term");
    const ownTermRow = calendarEvents.and(page.locator(`[data-id="${ownTerm?.id}"]`));
    check(
      ownTerm !== undefined &&
        ownTerm.contract_folio === Number(termFolio) &&
        ownTerm.date === termMaturity &&
        toUnits(ownTerm.estimated_amount_mxn) > toUnits(termPrincipal) &&
        (await ownTermRow.innerText()).includes(`Fixed term #${termFolio}`) &&
        (await ownTermRow.getByTestId("calendar-estimate").innerText()) ===
          `Returns $${formatAmount(ownTerm.estimated_amount_mxn, 2)} MXN`,
      `the fixed term #${termFolio} matures on ${termMaturity} with its principal and interest ($${formatAmount(ownTerm?.estimated_amount_mxn ?? "0", 2)} MXN)`,
    );
    const calendarText = await page.getByTestId("calendar-page").innerText();
    check(
      (await page.getByTestId("calendar-back").innerText()).toLowerCase().includes("back to discover") &&
        (await mainNav(page).getByRole("link", { name: "Discover", exact: true }).getAttribute("aria-current")) ===
          "page",
      "opened from Discover, the calendar belongs to it: Discover stays current and Back returns there",
    );
    check(
      !/\b(hold|frozen|alert|compliance|risk)\b/i.test(calendarText),
      "the calendar's wording tells nothing about holds or reviews",
    );
    await shot(page, "calendar");

    // My portfolio & watchlist: what this client holds or watches, and the fixed term.
    await page.getByTestId("calendar-scope").getByText("My portfolio & watchlist", { exact: true }).click();
    await page.waitForURL("**/dashboard/calendar?scope=MY_PORTFOLIO");
    const mineCalendar = await calendarApi("MY_PORTFOLIO");
    await page.waitForFunction(
      (ids) =>
        JSON.stringify([...document.querySelectorAll("[data-testid=calendar-event]")].map((r) => r.dataset.id)) ===
        JSON.stringify(ids),
      mineCalendar.events.map((e) => e.id),
    );
    check(
      mineCalendar.scope === "MY_PORTFOLIO" &&
        mineCalendar.events.some((e) => e.id === ownTerm.id) &&
        mineCalendar.events.every((e) => e.source === "fixed_term" || e.held || e.watched) &&
        mineCalendar.events.every((e) => marketCalendar.events.some((m) => m.id === e.id)),
      `My portfolio & watchlist: ${mineCalendar.events.length} of the ${marketCalendar.events.length} events, only what this client holds or watches, and the fixed term`,
    );
    // The address keeps the choice: a reload (or a link) opens the same view.
    await page.reload();
    await calendarEvents.first().waitFor();
    check(
      (await page.getByTestId("calendar-scope").locator("input[value=MY_PORTFOLIO]").isChecked()) &&
        JSON.stringify(await shownCalendar()) === JSON.stringify(mineCalendar.events.map((e) => e.id)),
      "reloaded, the calendar opens on My portfolio & watchlist again",
    );
    await page.getByTestId("calendar-scope").getByText("All market", { exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/dashboard/calendar" && url.search === "");
    await page.waitForFunction(
      (n) => document.querySelectorAll("[data-testid=calendar-event]").length === n,
      marketCalendar.events.length,
    );

    // A ticker opens its asset; the asset's page lists its own next dates and leads back to the calendar.
    await calendarEvents.and(page.locator("[data-ticker=STSLA]")).first().getByTestId("calendar-ticker").click();
    await page.waitForURL("**/dashboard/asset/STSLA");
    const assetEvents = page.getByTestId("asset-event");
    await assetEvents.first().waitFor();
    const teslaDates = marketCalendar.events.filter((e) => e.ticker === "STSLA").slice(0, 3);
    check(
      JSON.stringify(await assetEvents.evaluateAll((rows) => rows.map((r) => r.dataset.date))) ===
        JSON.stringify(teslaDates.map((e) => e.date)) &&
        (await page.getByTestId("asset-events").innerText()).includes(teslaDates[0].title),
      `STSLA's page lists its next dates (${teslaDates.map((e) => e.date).join(", ")})`,
    );
    await shot(page, "asset-events");
    await page.getByTestId("asset-calendar-link").click();
    await page.waitForURL("**/dashboard/calendar");
    await calendarEvents.first().waitFor();

    // On a phone: the calendar fits, each event on its line.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "on a phone the calendar fits the width",
    );
    await shot(page, "calendar-phone", { fullPage: false });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // ---------------------------------------------------------------------
    // Investor profile (roadmap item 19): five questions, the profile the
    // database computes, the guidance and the version seal
    // ---------------------------------------------------------------------
    await mainNav(page).getByRole("link", { name: "Investor profile", exact: true }).click();
    await page.waitForURL("**/dashboard/investor-profile");
    const profileStatus = page.getByTestId("profile-status");
    const profileSave = page.getByTestId("profile-save");
    await page.getByTestId("profile-question").first().waitFor();
    check(
      (await profileStatus.innerText()) === "0 of 5 answered." && (await profileSave.isDisabled()),
      "nothing answered yet: 0 of 5, and Save is off",
    );
    const answerWith = (key, label) =>
      page.locator(`[data-testid=profile-question][data-key=${key}]`).getByText(label, { exact: true }).click();
    await answerWith("horizon", "In more than 5 years");
    await answerWith("objective", "Growth over the long term");
    await answerWith("liquidity", "None of it");
    await answerWith("experience", "A lot: I follow markets closely");
    check(
      (await profileStatus.innerText()) === "4 of 5 answered." && (await profileSave.isDisabled()),
      "four answers are not a profile: Save stays off",
    );
    await answerWith("drawdown", "Buy more");
    const preview = page.getByTestId("profile-preview");
    await preview.waitFor();
    check(
      (await preview.getByTestId("profile-tier").getAttribute("data-tier")) === "GROWTH" &&
        (await preview.getByTestId("profile-score").innerText()) === "15",
      "five answers preview the profile they add up to: Growth, 15 of 15",
    );
    // The horizon caps it: money needed within a year is Conservative, whatever the score.
    await answerWith("horizon", "Within a year");
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-testid=profile-preview] [data-testid=profile-tier]")
          ?.getAttribute("data-tier") === "CONSERVATIVE",
    );
    check(
      (await preview.getByTestId("profile-score").innerText()) === "12" &&
        (await preview.getByTestId("profile-caps").innerText()).includes("You need most of this money within a year."),
      "money needed within a year caps the profile at Conservative (12 points), and the page says why",
    );
    await profileSave.click();
    await page.getByText("Saved as version 1").waitFor();
    const profileSeal = page.getByTestId("profile-seal");
    await page.waitForFunction(
      () => document.querySelector("[data-testid=profile-seal]")?.getAttribute("data-status") === "verified",
    );
    const savedProfile = await asLedgerClient("/api/v1/kyc/investor-profile");
    check(
      savedProfile.current.version === 1 &&
        savedProfile.current.risk_profile === "CONSERVATIVE" &&
        savedProfile.current.score === 12 &&
        savedProfile.chain_verified &&
        (await page.getByTestId("profile-result").getByTestId("profile-tier").getAttribute("data-tier")) ===
          "CONSERVATIVE" &&
        (await profileSeal.innerText()).includes("Version 1 verified in your browser") &&
        (await profileSeal.innerText()).includes(savedProfile.current.hash),
      "saved as version 1: the database computed Conservative (12), and this browser verified its seal",
    );
    const guidanceRows = page.getByTestId("profile-guidance-row");
    const guidance = await guidanceRows.evaluateAll((rows) =>
      rows.map((r) => `${r.dataset.class}:${r.dataset.suitability}`),
    );
    check(
      guidance.includes("FIXED_INCOME:SUITABLE") &&
        guidance.includes("EQUITIES:NOT_SUITABLE") &&
        guidance.includes("FIXED_TERM:LIMITED") &&
        JSON.stringify(guidance) ===
          JSON.stringify(savedProfile.guidance.map((g) => `${g.asset_class}:${g.suitability}`)),
      `the guidance for a conservative profile: fixed income suits, equities do not (${guidance.join(", ")})`,
    );
    const profileEvents = (await asLedgerClient("/api/v1/auth/security/events")).eventos.filter(
      (e) => e.evento === "PERFIL_INVERSIONISTA_ACTUALIZADO",
    );
    const profileNotices = (
      await asLedgerClient("/api/v1/wealth/notifications?category=SECURITY")
    ).notifications.filter((n) => n.kind === "INVESTOR_PROFILE_UPDATED");
    check(
      profileEvents.length === 1 &&
        profileEvents[0].detalle === "1" &&
        profileEvents[0].sesion_actual &&
        profileNotices.length === 1 &&
        profileNotices[0].count === 1,
      "the version is in the security log (this session) and in the Notification Center",
    );
    await shot(page, "investor-profile");

    // New answers: version 2, chained to the first; the history lists both.
    await answerWith("horizon", "In 3 to 5 years");
    await answerWith("objective", "A balance of income and growth");
    await answerWith("liquidity", "Less than half");
    await answerWith("experience", "Some: savings and fixed income");
    await answerWith("drawdown", "Sell some");
    await page.waitForFunction(
      () =>
        document
          .querySelector("[data-testid=profile-preview] [data-testid=profile-tier]")
          ?.getAttribute("data-tier") === "MODERATE",
    );
    await profileSave.click();
    await page.getByText("Saved as version 2").waitFor();
    await page.waitForFunction(
      () => document.querySelector("[data-testid=profile-seal]")?.getAttribute("data-status") === "verified",
    );
    const secondProfile = await asLedgerClient("/api/v1/kyc/investor-profile");
    check(
      secondProfile.current.version === 2 &&
        secondProfile.current.risk_profile === "MODERATE" &&
        secondProfile.current.score === 8 &&
        secondProfile.current.previous_hash === savedProfile.current.hash &&
        (await page.getByTestId("profile-history-row").count()) === 2 &&
        (await profileSave.isDisabled()) &&
        (await profileStatus.innerText()) === "These are the answers on record.",
      "version 2 (Moderate, 8) chains to version 1; the history lists both; the same answers cannot be saved again",
    );

    // The seal is the browser's own: a field changed in transit and it no longer verifies.
    await page.route("**/api/v1/kyc/investor-profile", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.history[1].device = "Another device";
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector("[data-testid=profile-seal]")?.getAttribute("data-status") === "unverified",
    );
    check(
      (await profileSeal.innerText()).includes("This record could not be verified") &&
        (await profileSeal.innerText()).includes("Version 1 does not match its seal"),
      "a version altered on its way to the browser fails the seal: version 1 does not match its hash",
    );
    await page.unroute("**/api/v1/kyc/investor-profile");
    await page.reload();
    await page.waitForFunction(
      () => document.querySelector("[data-testid=profile-seal]")?.getAttribute("data-status") === "verified",
    );
    check(
      !/\b(risk|alert|frozen|compliance)\b/i.test(await page.locator("main").innerText()),
      "as received, the seal verifies again; and the page never says risk, alert, frozen or compliance",
    );

    // On a phone: the questions fit, Investor profile gold in the account pages' strip.
    await page.setViewportSize({ width: 390, height: 844 });
    const profileLink = page.getByRole("navigation", { name: "Account pages" }).getByRole("link", {
      name: "Investor profile",
    });
    await profileLink.waitFor();
    check(
      (await profileLink.getAttribute("aria-current")) === "page" &&
        (await settledStyle(profileLink, "backgroundColor")) === "rgb(234, 179, 8)" &&
        (await page.getByRole("navigation", { name: "Account pages" }).count()) === 1 &&
        (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
      "on a phone the profile fits the width, gold in the one account pages' strip",
    );
    await shot(page, "investor-profile-phone", { fullPage: false });
    await page.setViewportSize({ width: 1440, height: 1000 });

    // ---------------------------------------------------------------------
    // Security (roadmap items 20 and 21): devices, the password, the log
    // ---------------------------------------------------------------------
    // A phone and a work laptop sign in through the API: sessions of their own.
    const phoneToken = await apiLogin(email, password, IPHONE_UA);
    const laptopToken = await apiLogin(email, password, WINDOWS_UA);
    await openTab(page, "Security");
    const securityLink = mainNav(page).getByRole("link", { name: "Security", exact: true });
    check(
      (await settledStyle(securityLink, "color")) === "rgb(234, 179, 8)",
      "Security sits in the sidebar's Account group, Sovereign Gold while current",
    );
    const sessionRows = page.getByTestId("session-row");
    const listed = await (
      await fetch(`${API}/api/v1/auth/sessions`, { headers: { authorization: `Bearer ${laptopToken}` } })
    ).json();
    await sessionRows.nth(listed.sesiones.length - 1).waitFor();
    const devices = await sessionRows.getByTestId("session-device").allInnerTexts();
    const badge = await page
      .getByTestId("current-device-badge")
      .evaluate((el) => ({ background: getComputedStyle(el).backgroundColor, radius: getComputedStyle(el).borderRadius }));
    check(
      (await sessionRows.count()) === listed.sesiones.length &&
        (await sessionRows.first().getAttribute("data-session-id")) === sidOf(await pageToken(page)) &&
        (await page.getByTestId("current-device-badge").count()) === 1 &&
        (await sessionRows.first().getByTestId("current-device-badge").isVisible()) &&
        badge.background === "rgb(234, 179, 8)" &&
        badge.radius === "0px" &&
        devices.includes("Safari on iPhone") &&
        devices.includes("Edge on Windows"),
      `Security lists all ${listed.sesiones.length} sessions: this browser first, with the only gold, square "Current device" badge; the phone and the laptop by name`,
    );
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "the Security page fits the desktop width",
    );
    await page.mouse.move(0, 0);
    await shot(page, "security-desktop");

    // Revoke: the phone is out at once, the laptop stays.
    await sessionRows.filter({ hasText: "Safari on iPhone" }).getByTestId("revoke-session").click();
    await page.getByTestId("sessions-status").filter({ hasText: "Safari on iPhone was signed out." }).waitFor();
    check(
      (await apiStatus("/api/v1/yo", phoneToken)) === 401 &&
        (await apiStatus("/api/v1/yo", laptopToken)) === 200 &&
        !(await sessionRows.getByTestId("session-device").allInnerTexts()).includes("Safari on iPhone"),
      "Revoke signs the phone out at once (its token answers 401) and leaves the laptop signed in",
    );

    // The panic button: one confirmation, with the count, then every other device is out.
    const others = (await sessionRows.count()) - 1;
    const othersText = others === 1 ? "1 other device" : `${others} other devices`;
    await page.getByTestId("panic-button").click();
    check(
      (await page.getByTestId("panic-confirm-text").innerText()) === `Sign out ${othersText} now?`,
      `"Sign out all other devices" asks once before acting: "Sign out ${othersText} now?"`,
    );
    await page.getByTestId("panic-zone").scrollIntoViewIfNeeded();
    await shot(page, "security-panic-confirm", { fullPage: false });
    await page.getByTestId("panic-confirm").click();
    await page.getByTestId("no-other-devices").waitFor();
    check(
      (await sessionRows.count()) === 1 &&
        (await page.getByTestId("sessions-status").innerText()).startsWith(
          others === 1 ? "1 other device was signed out." : `${others} other devices were signed out.`,
        ) &&
        (await apiStatus("/api/v1/yo", laptopToken)) === 401 &&
        (await page.getByTestId("panic-button").isDisabled()),
      `the other ${othersText} are signed out (the laptop's token answers 401); only this browser remains`,
    );

    // The inactivity timeout: saved on the server as soon as it is picked.
    const timeoutControl = page.getByTestId("timeout-control");
    const chosenTimeout = () => timeoutControl.locator("input:checked").getAttribute("value");
    check((await chosenTimeout()) === "30", "the inactivity timeout starts at 30 minutes");
    await timeoutControl.getByText("15 min", { exact: true }).click();
    await page
      .getByTestId("timeout-status")
      .filter({ hasText: "Saved: sessions now end after 15 min without activity." })
      .waitFor();
    await page.reload();
    await timeoutControl.waitFor();
    check((await chosenTimeout()) === "15", "15 minutes is saved on the server: it survives a reload");
    await timeoutControl.getByText("30 min", { exact: true }).click();
    await page.getByTestId("timeout-status").filter({ hasText: "after 30 min" }).waitFor();

    // The password: a wrong current one is refused (and counted); then the change.
    const newPassword = "hayek-road-to-serfdom-1944";
    expectFailure("/api/v1/auth/password/change");
    await page.fill("#current-password", "not-my-password-1926");
    await page.fill("#new-password", newPassword);
    await page.fill("#confirm-password", newPassword);
    check(
      JSON.stringify(await page.getByTestId("password-rule").evaluateAll((rules) => rules.map((r) => r.dataset.met))) ===
        JSON.stringify(["true", "true", "true"]),
      "the checklist shows the new password meets the rules: length, different, confirmed",
    );
    await page.getByTestId("password-submit").click();
    await page.getByTestId("password-error").filter({ hasText: "Your current password is not correct." }).waitFor();
    check(
      (await page.inputValue("#current-password")) === "" && (await page.inputValue("#new-password")) === newPassword,
      "a wrong current password is refused, and only that field clears",
    );
    await page.fill("#current-password", password);
    await page.getByTestId("password-submit").click();
    await page
      .getByTestId("password-status")
      .filter({ hasText: "Password changed. No other device was signed in." })
      .waitFor();
    const formerPassword = password;
    password = newPassword;
    const oldSignIn = await fetch(`${API}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: formerPassword }),
    });
    check(
      oldSignIn.status === 401 && (await apiStatus("/api/v1/yo", await apiLogin(email, password))) === 200,
      "after the change the old password no longer signs in, and the new one does",
    );

    // The log: what just happened, newest first, from this device.
    const logTitles = await page.getByTestId("security-event-title").allInnerTexts();
    check(
      [
        "Password changed",
        "Password change refused",
        "Inactivity timeout changed",
        "Signed out all other devices",
        "Device signed out",
        "Signed in",
        "Beneficiaries updated",
        "Identity confirmed",
        "W-8BEN certified",
      ].every((title) => logTitles.includes(title)) && logTitles[0] === "Password changed",
      "the security log shows the change, the refused try, the timeout, both sign-outs, the sign-ins, the new beneficiaries, the identity check and the W-8BEN, newest first",
    );
    await page.mouse.move(0, 0);
    await shot(page, "security-after-changes");

    // ---------------------------------------------------------------------
    // Passkeys and recovery codes (roadmap item 19), with Chromium's virtual
    // authenticator standing in for Touch ID. A fresh sign-in first, so the
    // security check is due when the passkey is added.
    // ---------------------------------------------------------------------
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL("**/auth/login");
    const passkeySignIn = page.getByTestId("passkey-sign-in-button");
    await passkeySignIn.waitFor();
    check(
      (await passkeySignIn.innerText()).includes("Sign in with a passkey") &&
        (await page.locator("button[type=submit]").count()) === 1,
      'the sign-in page offers "Sign in with a passkey" below the password form (one submit button)',
    );
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/dashboard");
    const webauthn = await context.newCDPSession(page);
    await webauthn.send("WebAuthn.enable");
    const { authenticatorId } = await webauthn.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    await openTab(page, "Security");
    await page.getByTestId("passkeys-empty").waitFor();
    await page.getByTestId("recovery-generate").waitFor();
    check(
      (await page.getByTestId("passkeys-count").textContent()) === "0 of 10" &&
        (await page.getByTestId("recovery-remaining").textContent()) === "None yet" &&
        (await page.getByTestId("passkey-readiness").getAttribute("data-readiness")) === "ready",
      "Security starts with no passkey (0 of 10) and no recovery codes, and sees this device's authenticator",
    );

    // Adding a passkey confirms it's you first: without a passkey or two-step verification, the password.
    await page.getByTestId("passkey-name").fill("Work MacBook");
    expectFailure("/api/v1/auth/mfa/email-code");
    await page.getByTestId("passkey-add").click();
    const addCheck = page.getByTestId("step-up-modal");
    await addCheck.and(page.locator("[data-method=password]")).waitFor();
    const addWaiting = await addCheck.getByTestId("step-up-action").innerText();
    check(
      addWaiting.includes("Add a passkey") && addWaiting.includes("“Work MacBook”"),
      "adding a passkey first asks to confirm it's you, with the password (no passkey or two-step yet), naming it",
    );
    await addCheck.getByTestId("step-up-password").fill(password);
    await addCheck.getByTestId("step-up-submit").click();
    // The first one also takes the code sent to the account's email (shown on screen in a demo).
    const emailCode = page.getByTestId("email-code-form");
    await emailCode.waitFor();
    const emailedTo = await emailCode.innerText();
    await emailCode.getByTestId("email-code-input").fill("0000-0000");
    expectFailure("/api/v1/auth/passkeys/register/start");
    await emailCode.getByRole("button", { name: "Continue" }).click();
    await emailCode.getByText("That code is not valid or has expired.").waitFor();
    check(
      emailedTo.includes("e•••@example.mx") &&
        !emailedTo.includes(email) &&
        (await webauthn.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length === 0,
      "the first passkey also asks for a code sent to the account's email; a wrong one creates nothing",
    );
    await page.getByTestId("passkeys-card").scrollIntoViewIfNeeded();
    await shot(page, "security-email-code", { fullPage: false });
    await emailCode.getByTestId("email-code-input").fill(await emailCode.getByTestId("email-code-demo").innerText());
    await emailCode.getByRole("button", { name: "Continue" }).click();
    await page.getByTestId("passkeys-status").filter({ hasText: "“Work MacBook” was added." }).waitFor();
    const passkeyRow = page.getByTestId("passkey-row");
    const held = (await webauthn.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
    check(
      (await passkeyRow.count()) === 1 &&
        (await passkeyRow.getByTestId("passkey-row-name").innerText()) === "Work MacBook" &&
        (await passkeyRow.getByTestId("passkey-last-used").innerText()) === "Not used yet" &&
        (await page.getByTestId("passkeys-count").textContent()) === "1 of 10" &&
        (await page.getByTestId("passkeys-suggest-codes").isVisible()) &&
        held.length === 1 &&
        held[0].isResidentCredential,
      "the device keeps a discoverable passkey; it is listed as Work MacBook, not used yet (1 of 10), and the panel suggests recovery codes",
    );
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "the Security page with a passkey fits the desktop width",
    );
    await page.getByTestId("passkeys-card").scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await shot(page, "security-passkey-added", { fullPage: false });

    // Recovery codes, in the same window (no second check): shown once, downloadable, then gone.
    await page.getByTestId("recovery-generate").click();
    await page.getByTestId("recovery-fresh").waitFor();
    const firstCodes = await page.getByTestId("recovery-code-value").allInnerTexts();
    const [codesFile] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("recovery-download").click(),
    ]);
    const savedCodes = readFileSync(await codesFile.path(), "utf8");
    check(
      firstCodes.length === 8 &&
        new Set(firstCodes).size === 8 &&
        firstCodes.every((c) => /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/.test(c)) &&
        /^synthetic-capital-recovery-codes-\d{4}-\d{2}-\d{2}\.txt$/.test(codesFile.suggestedFilename()) &&
        firstCodes.every((c) => savedCodes.includes(c)),
      "eight distinct recovery codes (XXXX-XXXX-XXXX-XXXX), shown once, with a text file to keep",
    );
    await page.getByTestId("recovery-codes-card").scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await shot(page, "security-recovery-codes", { fullPage: false });
    await page.getByTestId("recovery-done").click();
    await page.getByTestId("recovery-remaining").filter({ hasText: "8 of 8 left" }).waitFor();
    check(
      (await page.getByTestId("recovery-code").count()) === 0,
      "once saved, the codes leave the page: 8 of 8 left",
    );

    // Sign in with the passkey: no email, no password. As Safari would judge it: the prompt opens
    // inside the tap itself, never after waiting for the server.
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL("**/auth/login");
    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let tapping = false;
      window.promptsInTap = [];
      document.addEventListener("click", () => {
        tapping = true;
        // Runs once the click has been handled: anything awaited comes later.
        setTimeout(() => (tapping = false), 0);
      }, true);
      navigator.credentials.get = (options) => {
        window.promptsInTap.push(tapping);
        return get(options);
      };
    });
    const signInOptions = page.waitForResponse("**/api/v1/auth/passkeys/login/start");
    await page.getByTestId("passkey-sign-in-button").hover();
    await (await signInOptions).finished();
    await page.getByTestId("passkey-sign-in-button").click();
    await page.waitForURL("**/dashboard");
    check(
      isDeepStrictEqual(await page.evaluate(() => window.promptsInTap), [true]),
      "the sign-in options are ready before the tap, which opens the passkey prompt directly (Safari's rule)",
    );
    const passkeyToken = await pageToken(page);
    const asPasskeySession = { authorization: `Bearer ${passkeyToken}` };
    const passkeySessions = await (await fetch(`${API}/api/v1/auth/sessions`, { headers: asPasskeySession })).json();
    const passkeyMethods = await (await fetch(`${API}/api/v1/auth/step-up`, { headers: asPasskeySession })).json();
    const passwordAlone = await fetch(`${API}/api/v1/auth/step-up`, {
      method: "POST",
      headers: { ...asPasskeySession, "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    check(
      passkeySessions.sesiones[0].actual === true &&
        passkeySessions.sesiones[0].mfa === true &&
        isDeepStrictEqual(passkeyMethods.metodos, ["PASSKEY", "CODIGO_RECUPERACION"]) &&
        passwordAlone.status === 422 &&
        (await passwordAlone.json()).error.codigo === "PASSKEY_REQUERIDA",
      "the passkey signs in without email or password (a normal session, verified as two-step); the security check is now the passkey, recovery codes the fallback, and the password alone is refused",
    );

    // New recovery codes need a fresh check, and the check asks for the passkey.
    await openTab(page, "Security");
    await page.getByTestId("recovery-generate").click();
    expectFailure("/api/v1/auth/recovery-codes/generate");
    await page.getByTestId("recovery-confirm").click();
    const passkeyCheck = page.getByTestId("step-up-modal");
    await passkeyCheck.and(page.locator("[data-method=passkey]")).waitFor();
    await passkeyCheck.getByTestId("step-up-passkey").waitFor();
    const otherWays = await passkeyCheck.getByTestId("step-up-alternatives").innerText();
    check(
      otherWays.includes("Use a recovery code") &&
        !otherWays.includes("Use your password") &&
        (await passkeyCheck.getByTestId("step-up-action").innerText()).includes("Generate new recovery codes") &&
        (await passkeyCheck.evaluate((el) => getComputedStyle(el).borderRadius)) === "0px",
      "the check offers the passkey first and a recovery code as the other way, never the password",
    );
    await page.mouse.move(0, 0);
    await shot(page, "step-up-passkey-desktop", { fullPage: false });
    await passkeyCheck.getByTestId("step-up-passkey").click();
    await page.getByTestId("recovery-fresh").waitFor();
    const secondCodes = await page.getByTestId("recovery-code-value").allInnerTexts();
    await page.getByTestId("recovery-done").click();
    await page.getByTestId("recovery-remaining").filter({ hasText: "8 of 8 left" }).waitFor();

    // A code of the replaced set no longer works; a current one confirms once, typed any way.
    const viaApi = await apiLogin(email, password);
    const codeCheck = async (code) => {
      const response = await fetch(`${API}/api/v1/auth/step-up`, {
        method: "POST",
        headers: { authorization: `Bearer ${viaApi}`, "content-type": "application/json" },
        body: JSON.stringify({ codigo_recuperacion: code }),
      });
      return { status: response.status, body: await response.json() };
    };
    const replacedCode = await codeCheck(firstCodes[0]);
    const currentCode = await codeCheck(secondCodes[0].toLowerCase().replaceAll("-", " "));
    const reusedCode = await codeCheck(secondCodes[0]);
    check(
      replacedCode.status === 422 &&
        replacedCode.body.error.codigo === "CODIGO_RECUPERACION_INVALIDO" &&
        currentCode.status === 200 &&
        currentCode.body.metodo === "CODIGO_RECUPERACION" &&
        reusedCode.status === 422 &&
        reusedCode.body.error.codigo === "CODIGO_RECUPERACION_INVALIDO" &&
        secondCodes.every((c) => !firstCodes.includes(c)),
      "a new set replaces the last: an old code is refused, a current one confirms once (typed in lower case with spaces), never twice",
    );

    // The passkey shows both uses; removing it (the window is open: no second check) brings the password back.
    await page.reload();
    await passkeyRow.first().waitFor();
    check(
      /^Last used .+ · 2 uses$/.test(await passkeyRow.getByTestId("passkey-last-used").innerText()) &&
        (await page.getByTestId("recovery-remaining").textContent()) === "7 of 8 left",
      "the passkey shows its two uses (the sign-in and the check), and the codes 7 of 8 left",
    );
    await passkeyRow.getByTestId("passkey-remove").click();
    await passkeyRow.getByTestId("passkey-remove-confirm").click();
    await page.getByTestId("passkeys-empty").waitFor();
    const afterRemoval = await (await fetch(`${API}/api/v1/auth/step-up`, { headers: asPasskeySession })).json();
    const passkeyLog = await page.getByTestId("security-event-title").allInnerTexts();
    check(
      isDeepStrictEqual(afterRemoval.metodos, ["CONTRASENA"]) &&
        [
          "Passkey added",
          "Recovery codes generated",
          "Signed in with a passkey",
          "Recovery code used",
          "Passkey removed",
        ].every((title) => passkeyLog.includes(title)) &&
        passkeyLog[0] === "Passkey removed" &&
        (await webauthn.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length === 1,
      "removed: the password is the check again (the device still holds a passkey the bank no longer accepts), and the log tells the passkey's story, newest first",
    );
    await webauthn.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    await webauthn.detach();

    // Two-step verification from Security, and the inactivity sign-out, on a
    // phone, for a client of its own. A clock the test can move: the timeout
    // passes without waiting for it.
    const guarded = `e2e-${runId}-2fa@example.mx`;
    check((await apiRegister(guarded, password)) === 201, "another client registers through the API");
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme });
    const phonePage = await phoneContext.newPage();
    // After the inactivity sign-out, a request already on its way may still meet the ended session (401).
    let idleSignedOut = false;
    phonePage.on("console", (m) => {
      if (m.type() !== "error" || (idleSignedOut && /status of 401/.test(m.text()))) return;
      // The server's "confirm it's you first" when two-step verification is turned on.
      if (/status of 403/.test(m.text()) && m.location().url.endsWith("/api/v1/auth/mfa/email-code")) return;
      errors.push(`[${colorScheme} phone] ${m.text()} (${m.location().url || "no url"})`);
    });
    phonePage.on("pageerror", (e) => errors.push(`[${colorScheme} phone] ${e.message}`));
    await phonePage.clock.install();
    await phonePage.goto(`${BASE}/auth/login`);
    await phonePage.fill("#email", guarded);
    await phonePage.fill("#password", password);
    await phonePage.click("button[type=submit]");
    await phonePage.waitForURL("**/dashboard/verify");
    const lockButton = phonePage.getByTestId("header-security");
    await lockButton.click();
    await phonePage.waitForURL("**/dashboard/security");
    await phonePage.getByTestId("session-row").first().waitFor();
    check(
      (await lockButton.getAttribute("aria-current")) === "page" &&
        (await settledStyle(lockButton, "backgroundColor")) === "rgb(234, 179, 8)" &&
        (await mainNav(phonePage).getByRole("link").count()) === 5 &&
        (await mainNav(phonePage).getByRole("link", { name: "Security" }).count()) === 0,
      "on a phone, Security opens from the header's lock (gold while current); the tab bar keeps its five tabs",
    );
    check(
      await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "the Security page fits a phone's width",
    );
    await shot(phonePage, "security-mobile");

    await phonePage.getByTestId("two-step-setup").click();
    await phonePage.waitForURL("**/auth/mfa-setup");
    const phoneCheck = phonePage.getByTestId("step-up-modal");
    await phoneCheck.and(phonePage.locator("[data-method=password]")).waitFor();
    check(
      (await phonePage.getByTestId("mfa-secret").count()) === 0,
      "turning on two-step verification first asks to confirm it's you: no key is shown yet",
    );
    await phoneCheck.getByTestId("step-up-password").fill(password);
    await phoneCheck.getByTestId("step-up-submit").click();
    await phonePage.getByTestId("email-code-form").waitFor();
    check(
      (await phonePage.getByTestId("mfa-secret").count()) === 0 &&
        (await phonePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
      "then for the code sent to the account's email, on a phone's width",
    );
    await shot(phonePage, "mfa-email-code-mobile");
    await phonePage.getByTestId("email-code-input").fill(await phonePage.getByTestId("email-code-demo").innerText());
    await phonePage.getByRole("button", { name: "Continue" }).click();
    const authenticatorKey = base32Decode(await phonePage.getByTestId("mfa-secret").innerText());
    const enrolledStep = Math.floor(Date.now() / 30_000);
    await phonePage.fill("#totp-code", totpCode(authenticatorKey, enrolledStep));
    await phonePage.getByRole("button", { name: "Turn on two-step verification" }).click();
    await phonePage.waitForURL("**/dashboard/security");
    await phonePage.getByText("Every sign-in now asks for a code from your authenticator app.").waitFor();
    await phonePage.locator("#password-code").waitFor();
    check(
      (await phonePage.getByTestId("two-step-status").getByText("On", { exact: true }).isVisible()) &&
        /two-step/i.test(await phonePage.getByTestId("session-row").first().innerText()) &&
        (await phonePage.getByTestId("session-row").count()) === 1,
      "two-step verification turned on from Security: back there, On, a new session that verified the code, and the password form asks for it",
    );

    await phonePage.getByTestId("timeout-control").getByText("5 min", { exact: true }).click();
    await phonePage.getByTestId("timeout-status").filter({ hasText: "after 5 min" }).waitFor();
    const guardedToken = await pageToken(phonePage);
    // With two-step verification on, the security check before a sensitive action asks for the
    // authenticator code, not the password (step-up, roadmap item 22), and a code counts once.
    const guardedStepUp = async (body) => {
      const response = await fetch(`${API}/api/v1/auth/step-up`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${guardedToken}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    const twoStepCheck = await guardedStepUp();
    const passwordOnly = await guardedStepUp({ password });
    const freshStep = Math.max(Math.floor(Date.now() / 30_000), enrolledStep + 1);
    const byCode = await guardedStepUp({ codigo: totpCode(authenticatorKey, freshStep) });
    const codeAgain = await guardedStepUp({ codigo: totpCode(authenticatorKey, freshStep) });
    check(
      twoStepCheck.body.metodo === "TOTP" &&
        twoStepCheck.body.valido_hasta === null &&
        passwordOnly.status === 422 &&
        passwordOnly.body.error.codigo === "CODIGO_MFA_REQUERIDO" &&
        byCode.status === 200 &&
        byCode.body.metodo === "TOTP" &&
        byCode.body.segundos === 300 &&
        codeAgain.status === 422 &&
        codeAgain.body.error.codigo === "CODIGO_MFA_INVALIDO" &&
        codeAgain.body.error.intentos_restantes === 4,
      "two-step on: the check asks for the app's code (the password alone is refused, uncounted), a code works once, a reused one is a counted miss",
    );
    await phonePage.clock.fastForward("04:00");
    check(
      new URL(phonePage.url()).pathname === "/dashboard/security",
      "four minutes without a tap: still signed in",
    );
    idleSignedOut = true;
    await phonePage.clock.fastForward("02:00");
    await phonePage.waitForURL("**/auth/login?expired=idle");
    await phonePage.getByText("Signed out after inactivity").waitFor();
    let guardedStatus = 0;
    for (let i = 0; i < 20 && guardedStatus !== 401; i++) {
      guardedStatus = await apiStatus("/api/v1/yo", guardedToken);
      if (guardedStatus !== 401) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    check(
      guardedStatus === 401,
      "six minutes without a tap at a 5-minute timeout: signed out here and on the server, and the sign-in page says why",
    );
    await shot(phonePage, "security-idle-signed-out", { fullPage: false });
    await phoneContext.close();

    // Sign out.
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL("**/auth/login");
    check(true, "sign out returns to login");
    await context.close();
  }
} finally {
  await browser.close();
}

// No console error is tolerated except the browser's own request for a
// favicon the app does not ship (a 404 on /favicon.ico, not app code) and one
// "Failed to load resource" line per API call the test failed on purpose.
const benign = (e) => /Failed to load resource: .*404/.test(e) && /\/favicon\.ico\)$/.test(e);
const excused = [...deliberateFailures];
const deliberate = (e) => {
  const i = excused.findIndex((path) => /Failed to load resource/.test(e) && e.endsWith(`${path})`));
  if (i !== -1) excused.splice(i, 1);
  return i !== -1;
};
const favicons = errors.filter(benign).length;
const relevant = errors.filter((e) => !benign(e) && !deliberate(e));
const excusedCount = deliberateFailures.length - excused.length;
if (favicons + excusedCount > 0) {
  console.log(`(ignored ${favicons} favicon 404 and ${excusedCount} deliberate API failure message(s))`);
}
if (relevant.length) {
  console.error("Console errors:\n" + relevant.join("\n"));
  process.exit(1);
}
console.log("All end-to-end checks passed.");
