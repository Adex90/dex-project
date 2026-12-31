/**
 * Route A: the app as it is by default, without the prototype modules
 * (MODULOS_PROTOTIPO and NEXT_PUBLIC_MODULOS_PROTOTIPO off; lib/prototype.ts).
 * A verified client opens the Vault, the Account tab and the other pages that
 * stay: nothing fails, nothing asks for a module that is not there, and the
 * modules' pages lead to the Vault and their routes are not found.
 *
 * Then the gold price goes stale and then away, under an open drawer: nothing
 * trades on it and no screen shows a price or a value it cannot stand behind.
 * The suite moves the price with psql, as smoke.mjs does (PG* and DB).
 *
 * And the session (risk 17): the token is in an HttpOnly cookie that no script
 * reads, the cookie alone authenticates nothing, and the policy runs no
 * injected script.
 *
 * Needs the stack started and built without them:
 *
 *   MODULOS_PROTOTIPO=false e2e/aml-stack.sh start
 *   node e2e/ruta-a.mjs [screenshot-dir]
 *
 * Playwright is loaded as in smoke.mjs.
 */
import { execFileSync } from "node:child_process";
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

/** Moves the stack's gold price as the owner of its database. */
function setGoldPrice(assignments) {
  const env = {
    ...process.env,
    PGHOST: process.env.PGHOST ?? "localhost",
    PGUSER: process.env.PGUSER ?? "synthetic",
    PGPASSWORD: process.env.PGPASSWORD ?? "synthetic",
  };
  const statement = `UPDATE ifpe.precios_oro SET ${assignments} WHERE metal = 'XAU'`;
  execFileSync("psql", ["-d", process.env.DB ?? "sc_e2e_aml", "-v", "ON_ERROR_STOP=1", "-qc", statement], { env });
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
  const nav = await page.getByRole("navigation", { name: "Principal" }).first().innerText();
  check(
    nav.includes("Bóveda") && nav.includes("Reserva") && !/Discover|Invest/.test(nav),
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
  await page.getByRole("button", { name: /Agregar fondos/ }).click();
  await page.fill("#demo-amount", "1000");
  await page.getByRole("button", { name: "Depositar", exact: true }).click();
  await page.getByTestId("vault-available").filter({ hasText: "1,000.00" }).waitFor();
  check(true, "the demo deposit still credits the account");
  await page.getByTestId("withdraw-open").click();
  await page.getByRole("dialog").waitFor();
  check(true, "Retirar opens");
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

  // The session's token stays out of reach of the page's scripts, and an injected script does not run.
  watching = false;
  const cookie = (await context.cookies(API)).find((c) => c.name.startsWith("sc_sesion_"));
  const seen = await page.evaluate(() => document.cookie + JSON.stringify({ ...sessionStorage, ...localStorage }));
  check(
    cookie?.httpOnly === true && cookie.sameSite === "Strict" && !seen.includes(cookie.value) && !/\beyJ/.test(seen),
    "the session's token is in an HttpOnly, SameSite=Strict cookie and nowhere a script can read",
  );
  const alone = await page.evaluate(
    async (api) => (await fetch(`${api}/api/v1/yo`, { credentials: "include" })).status,
    API,
  );
  check(alone === 401, `the cookie without its session's id authenticates nothing (answered ${alone})`);
  const policies = [];
  for (const path of ["/", "/dashboard", "/not-a-page"]) {
    const policy = (await fetch(`${BASE}${path}`)).headers.get("content-security-policy") ?? "";
    const scripts = policy.split("; ").find((d) => d.startsWith("script-src")) ?? "";
    check(/'nonce-[\w+/=]{24}'/.test(scripts) && !/unsafe/.test(scripts), `${path} runs scripts by nonce only`);
    policies.push(scripts);
  }
  check(new Set(policies).size === policies.length, "each response has its own nonce");
  const ran = await page.evaluate(async () => {
    const inline = document.createElement("div");
    inline.innerHTML = '<img src="x:" onerror="window.injected = 1">';
    document.body.append(inline);
    document.body.insertAdjacentHTML("beforeend", "<iframe srcdoc='<script>parent.injected = 2</script>'></iframe>");
    await new Promise((done) => setTimeout(done, 500));
    return window.injected ?? null;
  });
  check(ran === null, `an injected event handler or script does not run (${ran})`);

  // The gold price goes stale, then away. While it is off, a quote answers 503 and nothing else fails.
  watching = false;
  const failures = [];
  page.on("response", (r) => {
    const quoteRefused = r.status() === 503 && r.url().endsWith("/ifpe/oro/cotizacion");
    if (r.url().startsWith(API) && r.status() >= 400 && !quoteRefused) failures.push(`${r.status()} ${r.url()}`);
  });
  page.on("pageerror", (e) => failures.push(`page: ${e.message}`));

  await visit("/dashboard", page.getByTestId("gold-card"));
  const card = page.getByTestId("gold-card");
  const text = (testId) => card.getByTestId(testId).innerText();
  const disabled = async (...ids) => (await Promise.all(ids.map((id) => page.getByTestId(id).isDisabled()))).every(Boolean);
  await page.getByTestId("gold-buy").click();
  await page.getByTestId("gold-amount").fill("500.00");
  await page.getByTestId("gold-confirm").click();
  await page.getByRole("dialog").getByText("Oro comprado").waitFor();
  await page.keyboard.press("Escape");
  await card.getByTestId("gold-value-mxn").filter({ hasNotText: /^(\$0\.00|—)$/ }).waitFor();
  await page.getByTestId("gold-sell").and(page.locator(":enabled")).waitFor();
  check(true, "gold bought at a live price");

  // What the gold has not earned: its value at the mid price against the ledger's cost, signed, with its basis.
  const { balance: worth } = (await apiCall("GET", "/vault", { token })).body;
  const pnl = await page.getByTestId("vault-pnl").innerText();
  check(
    worth.cost_basis_mxn === "500.00000000" &&
      Number(worth.unrealized_pnl_mxn) < 0 &&
      pnl.includes(`−$${Math.abs(Number(worth.unrealized_pnl_mxn)).toFixed(2)} MXN`) &&
      pnl.includes("Sobre el costo de tu oro, $500.00 MXN"),
    `the loss on the gold is signed and says what it is measured on: ${pnl.replaceAll("\n", " ")}`,
  );
  // One convention in both cards: gold is its own figure, and nothing is at fixed term.
  const split = await page.getByTestId("allocation-split").innerText();
  const main = await page.locator("main").innerText();
  check(
    (await page.getByTestId("vault-fixed-term").count()) === 0 &&
      /oro asignado/i.test(split) &&
      !/a plazo|mutuum/i.test(split) &&
      !/invertido|invertir/i.test(main),
    "gold is never called invested, and the switched-off fixed term is not listed",
  );

  // The month's statement, still open, with a gold purchase in it: it opens, and its PDF downloads.
  await visit("/dashboard/documents", page.getByTestId("document-row").first());
  await page.getByTestId("document-row").filter({ hasText: "Estado de cuenta" }).first().click();
  const viewer = page.getByTestId("document-viewer");
  await viewer.getByText("Compra de oro").first().waitFor();
  const [pdf] = await Promise.all([page.waitForEvent("download"), viewer.getByTestId("document-pdf").click()]);
  check(
    /\.pdf$/.test(pdf.suggestedFilename()) && (await viewer.getByTestId("document-download").isEnabled()),
    "the statement in progress opens with its gold purchase, and downloads as PDF and JSON",
  );
  await page.keyboard.press("Escape");

  // The client's side is bone paper with ink; the browser finds its icon.
  const icon = await fetch(`${BASE}/favicon.ico`);
  check(
    (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === "rgb(246, 243, 236)" && icon.status === 200,
    `the vault wears the "hueso" theme, and /favicon.ico answers ${icon.status}`,
  );

  // The purchase is in the activity, and nothing there promises a module that is off.
  await visit("/dashboard/activity", page.getByTestId("activity-row").first());
  check(
    (await page.getByTestId("activity-row").first().getAttribute("data-kind")) === "GOLD_BUY",
    "the activity lists the gold purchase",
  );
  check((await page.locator("[data-testid=activity-filter][data-filter=YIELD]").count()) === 0, "with no yield filter");
  for (const path of ["activity", "notifications", "agreements", "verify"]) {
    await visit(`/dashboard/${path}`, page.locator("main h1, main h2, main h3").first());
    const words = await page.locator("main").innerText();
    check(
      !/\b(invest(ments?)?|trading|fixed-term|brokerage|mutuum|precios? objetivo|compras? programadas?)\b/i.test(words),
      `${path} promises no module that is off`,
    );
  }
  await visit("/dashboard", page.getByTestId("gold-card"));

  // A drawer already open, with a quote and a figure typed, when the price goes stale.
  await page.getByTestId("gold-buy").click();
  await page.getByTestId("gold-quote").waitFor();
  await page.getByTestId("gold-amount").fill("100.00");
  await page.getByTestId("gold-preview").waitFor();
  setGoldPrice("fuente = 'ORACULO', precio_en = now() - interval '1 hour'");
  await page.getByTestId("gold-quote-error").waitFor({ timeout: 45_000 });
  check(
    (await count("gold-quote")) + (await count("gold-preview")) === 0 && (await disabled("gold-confirm")),
    "once a new quote is refused, the open drawer shows no figures and cannot trade",
  );
  await page.screenshot({ path: join(OUT, "ruta-a-drawer-stale.png") });
  await page.keyboard.press("Escape");

  await card.getByTestId("gold-price").filter({ hasText: "Último precio" }).waitFor({ timeout: 25_000 });
  check(
    (await text("gold-price")).includes("No es para operar") &&
      (await count("gold-liquidation")) === 0 &&
      (await text("gold-not-trading")).includes("El oro no se está operando") &&
      (await disabled("gold-buy", "gold-sell", "gold-pay")) &&
      (await count("vault-gold-price-note")) === 1,
    "a stale price is named as the last one, with its time, and nothing trades on it",
  );
  await page.screenshot({ path: join(OUT, "ruta-a-vault-stale.png"), fullPage: true });

  // Halted on a simulated price, as a database before the oracle's first price: no price at all.
  setGoldPrice("fuente = 'SIMULADO', precio_en = now(), operable = false");
  await card.getByTestId("gold-price").filter({ hasText: "Sin precio del oro por ahora." }).waitFor({ timeout: 25_000 });
  check(
    (await text("gold-value-mxn")) === "—" &&
      (await disabled("gold-buy", "gold-sell", "gold-pay")) &&
      !(await page.getByTestId("portfolio-analytics").innerText()).includes("precio medio"),
    "without a price the gold has no value on screen and nothing trades",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  check(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    "on a phone the Vault still fits the width",
  );
  await page.screenshot({ path: join(OUT, "ruta-a-vault-no-price-phone.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await visit("/dashboard/reserve", page.locator("main h1, main h2, main h3").first());

  setGoldPrice("operable = true, precio_en = now()");
  await visit("/dashboard", page.getByTestId("gold-card"));
  await card.getByTestId("gold-price").filter({ hasText: "Medio " }).waitFor();
  await page.getByTestId("gold-buy").and(page.locator(":enabled")).waitFor();
  check(failures.length === 0, `trading returns with the price, and nothing else failed: ${JSON.stringify(failures)}`);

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
