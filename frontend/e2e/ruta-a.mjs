/**
 * Route A: the app as it is by default, without the prototype modules
 * (MODULOS_PROTOTIPO and NEXT_PUBLIC_MODULOS_PROTOTIPO off; lib/prototype.ts).
 * A verified client opens the Vault, the Account tab and the other pages that
 * stay: nothing fails, nothing asks for a module that is not there, and the
 * modules' pages lead to the Vault and their routes are not found.
 *
 * Needs the stack started and built without them:
 *
 *   MODULOS_PROTOTIPO=false e2e/aml-stack.sh start
 *   node e2e/ruta-a.mjs [screenshot-dir]
 *
 * Playwright is loaded as in smoke.mjs.
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SAMPLE_IDENTITY_SPACE, sampleIdentity, todayInMexicoCity } from "../src/lib/kyc.ts";
import { PROTOTYPE_PATHS } from "../src/lib/prototype.ts";

const { chromium } = createRequire(import.meta.url)("playwright");

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.FRONTEND_URL ?? "http://localhost:3000";
const API = process.env.API_URL ?? "http://localhost:8080";
const OUT = process.argv[2] ?? join(HERE, "out");
mkdirSync(OUT, { recursive: true });

/** API calls that belong to the prototype modules: the pages that stay must make none. */
const PROTOTYPE_CALL = /\/api\/v1\/(market|sofom|wealth\/fx|wealth\/impuestos\/w8ben)\b/;

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
}

async function apiCall(method, path, { token, body } = {}) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** A new client, verified through the API by the simulated biometric provider. */
async function verifiedClient(page, email, password) {
  const id = sampleIdentity(Date.now() % SAMPLE_IDENTITY_SPACE, todayInMexicoCity());
  const reg = await apiCall("POST", "/auth/registro", {
    body: {
      tipo_persona: "FISICA",
      nombre: id.profile.nombres,
      apellido_paterno: id.profile.apellido_paterno,
      email,
      password,
    },
  });
  if (reg.status !== 201) throw new Error(`registro: ${reg.status} ${JSON.stringify(reg.body)}`);
  const token = reg.body.sesion.token;
  const profile = await apiCall("POST", "/kyc/perfil", { token, body: id.profile });
  if (profile.status >= 300) throw new Error(`perfil: ${profile.status} ${JSON.stringify(profile.body)}`);
  // Five different pictures: the INE's two sides and three frames of the selfie.
  const images = await page.evaluate(() =>
    [200, 20, 90, 130, 170].map((hue) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1012;
      canvas.height = 638;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = `hsl(${hue} 60% 70%)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < 1500; i++) {
        ctx.fillStyle = `hsla(${Math.floor(Math.random() * 360)} 50% 40% / 0.35)`;
        ctx.fillRect(Math.random() * canvas.width, Math.random() * canvas.height, 6, 6);
      }
      return canvas.toDataURL("image/jpeg", 0.9);
    }),
  );
  const file = await apiCall("GET", "/kyc/expediente", { token });
  const verified = await apiCall("POST", "/kyc/verificar", {
    token,
    body: {
      ine: { ...id.credential, frente: images[0], reverso: images[1] },
      selfie: { frames: images.slice(2) },
      consentimiento_biometrico: true,
      declaraciones: { ocupacion: "Economista", origen_recursos: "SALARIO", declara_pep: false },
      contratos: {
        version: file.body.contratos_vigentes,
        documentos: ["CONTRATO_CUENTA", "AVISO_PRIVACIDAD", "DECLARACION_VERACIDAD"],
      },
    },
  });
  if (verified.body?.resultado?.estado_kyc !== "VERIFICADO") {
    throw new Error(`verificar: ${verified.status} ${JSON.stringify(verified.body).slice(0, 300)}`);
  }
  return token;
}

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const email = `ruta-a-${Date.now()}@example.mx`;
  const password = "austrian-school-1926";
  await page.goto(`${BASE}/auth/login`);
  const token = await verifiedClient(page, email, password);

  // From here on, nothing may fail and nothing may reach for a prototype module.
  const problems = [];
  let watching = true;
  page.on("console", (m) => {
    if (watching && m.type() === "error") problems.push(`console: ${m.text()} (${m.location().url})`);
  });
  page.on("pageerror", (e) => problems.push(`page: ${e.message}`));
  page.on("request", (r) => {
    if (PROTOTYPE_CALL.test(r.url())) problems.push(`prototype call: ${r.method()} ${r.url()}`);
  });
  page.on("response", (r) => {
    if (watching && r.url().startsWith(API) && r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
  });

  const count = (testId) => page.getByTestId(testId).count();
  const visit = async (path, ready) => {
    await page.goto(`${BASE}${path}`);
    await ready.waitFor();
    await page.waitForLoadState("networkidle");
  };

  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL("**/dashboard");
  await page.getByTestId("gold-card").waitFor();
  await page.waitForLoadState("networkidle");
  const nav = await page.getByRole("navigation", { name: "Main" }).first().innerText();
  check(
    nav.includes("Vault") && nav.includes("Reserve") && !/Discover|Invest/.test(nav),
    "the navigation offers the Vault, the Account and the Reserve, not Discover, Invest or the investor profile",
  );
  for (const testId of ["vault-watchlist", "savings-plans", "open-orders", "vault-fx-convert", "vault-usd", "asset-list"]) {
    check((await count(testId)) === 0, `the Vault has no ${testId}`);
  }
  check((await count("vault-activity")) === 1, "the Vault keeps the way to the activity");
  await page.screenshot({ path: join(OUT, "ruta-a-vault.png"), fullPage: true });

  await visit("/dashboard/account", page.getByTestId("vault-available"));
  check((await count("account-currencies")) === 0, "the Account tab has no dollars or conversion");
  check((await count("cash-yield")) + (await count("card-management")) === 0, "nor a yield or a card");
  await page.getByRole("button", { name: /Add funds/ }).click();
  await page.fill("#demo-amount", "1000");
  await page.getByRole("button", { name: "Deposit", exact: true }).click();
  await page.getByTestId("vault-available").filter({ hasText: "1,000.00" }).waitFor();
  check(true, "the demo deposit still credits the account");
  await page.getByTestId("withdraw-open").click();
  await page.getByRole("dialog").waitFor();
  check(true, "Withdraw opens");
  await page.keyboard.press("Escape");
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: join(OUT, "ruta-a-account.png"), fullPage: true });

  await visit("/dashboard/taxes", page.getByTestId("tax-gold"));
  for (const testId of ["w8ben-panel", "tax-interest", "isr-preview"]) {
    check((await count(testId)) === 0, `the Tax Center has no ${testId}`);
  }
  await page.screenshot({ path: join(OUT, "ruta-a-taxes.png"), fullPage: true });

  // A snapshot first (a new database has none): Proof of Reserve covers the account without the modules.
  const proof = await apiCall("GET", "/reserva/prueba", { token });
  check(proof.status === 200, `a reserve snapshot covers the account (proof answered ${proof.status})`);
  for (const path of ["reserve", "transfers", "documents", "activity", "notifications", "beneficiaries", "security"]) {
    await visit(`/dashboard/${path}`, page.locator("main h1, main h2, main h3").first());
  }
  check(true, "the other pages of Route A open");
  check(problems.length === 0, `no failed call, no console error, no prototype call: ${JSON.stringify(problems)}`);

  // The modules' own pages lead to the Vault, and their routes are not found.
  watching = false;
  for (const path of PROTOTYPE_PATHS) {
    const url = path === "/dashboard/asset" ? `${path}/AAPL` : path;
    const answer = await fetch(`${BASE}${url}`, { redirect: "manual" });
    check(
      answer.status === 307 && answer.headers.get("location") === "/dashboard",
      `${url} redirects to the Vault (answered ${answer.status})`,
    );
  }
  await page.goto(`${BASE}/dashboard/invest`);
  await page.getByTestId("gold-card").waitFor();
  check(new URL(page.url()).pathname === "/dashboard", "opening Invest lands on the Vault");
  for (const path of ["/market/assets", "/sofom/tasas", "/wealth/fx/quote", "/operaciones/capital"]) {
    const r = await apiCall("GET", path, { token });
    check(r.status === 404 && r.body?.error?.codigo === "RUTA_INEXISTENTE", `GET ${path} does not exist`);
  }
  console.log("All Route A checks passed.");
} finally {
  await browser.close();
}
