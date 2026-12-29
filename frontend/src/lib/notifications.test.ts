/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BADGE_MAX,
  CATEGORY_LABELS,
  badgeText,
  bellLabel,
  groupByDay,
  notificationDetail,
  notificationLink,
  notificationTitle,
  notificationWhen,
  parseMarkReadResult,
  parseNotification,
  parseNotifications,
  parseUnreadCounts,
  parseUnreadFrame,
  priceTargetNotificationId,
  unreadIn,
} from "./notifications.ts";
import type { Notification } from "../types/notifications.ts";

/** What the backend answers for a price target reached (backend/tests/notificaciones.rs). */
function reached(overrides: Record<string, unknown> = {}) {
  return {
    id: "pt-7a000000-0000-0000-0000-000000000001",
    category: "MARKET",
    kind: "PRICE_TARGET_REACHED",
    occurred_at: "2026-11-30T18:04:05.123Z",
    read: false,
    ticker: "AUG1",
    price: "1701.20000000",
    target_price: "1700.00000000",
    detail: "above",
    reference_id: "7a000000-0000-0000-0000-000000000001",
    ...overrides,
  };
}

function counts(overrides: Partial<Record<string, number>> = {}) {
  const base = { total: 3, market: 1, transfers: 1, security: 1 };
  return { ...base, ...overrides };
}

function page(overrides: Record<string, unknown> = {}) {
  return {
    notifications: [reached()],
    unread: { total: 1, market: 1, transfers: 0, security: 0 },
    next_cursor: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("the counts add up, or the payload is rejected", () => {
  assert.deepEqual(parseUnreadCounts(counts()), { total: 3, market: 1, transfers: 1, security: 1 });
  assert.deepEqual(parseUnreadCounts({ total: 0, market: 0, transfers: 0, security: 0 }), {
    total: 0,
    market: 0,
    transfers: 0,
    security: 0,
  });
  // A total that is not the three categories is a payload we do not understand.
  assert.equal(parseUnreadCounts(counts({ total: 4 })), null);
  assert.equal(parseUnreadCounts(counts({ market: -1 })), null);
  assert.equal(parseUnreadCounts(counts({ security: 1.5 })), null);
  assert.equal(parseUnreadCounts({ total: 3, market: 1, transfers: 1 }), null);
  assert.equal(parseUnreadCounts({ total: "3", market: 1, transfers: 1, security: 1 }), null);
  assert.equal(parseUnreadCounts(null), null);
});

test("a notification is validated whole", () => {
  const n = parseNotification(reached());
  assert.equal(n?.id, "pt-7a000000-0000-0000-0000-000000000001");
  assert.equal(n?.kind, "PRICE_TARGET_REACHED");
  assert.equal(n?.read, false);
  assert.equal(n?.detail, "above");
  // Absent and null fields simply do not come.
  const simple = parseNotification({
    id: "ev-12",
    category: "SECURITY",
    kind: "TWO_STEP_ENABLED",
    occurred_at: "2026-11-30T18:04:05Z",
    read: true,
    ticker: null,
    amount: null,
  });
  assert.equal(simple?.ticker, undefined);
  assert.equal(simple?.amount, undefined);
  assert.equal(simple?.read, true);
});

test("a notification that does not hold together is rejected, not half rendered", () => {
  for (const [why, overrides] of [
    ["an unknown kind", { kind: "COMPLIANCE_HOLD" }],
    ["an unknown category", { category: "AML" }],
    ["the kind and the category disagree", { category: "SECURITY" }],
    ["no id", { id: "" }],
    ["a time that is not a time", { occurred_at: "the other day" }],
    ["read is not a boolean", { read: "false" }],
    ["a market notification without its asset", { ticker: null }],
    ["a target reached without the price that did it", { price: null }],
    ["a price that is not a decimal", { price: "about 1700" }],
    ["a negative amount", { amount: "-10.00" }],
    ["a detail outside the vocabulary", { detail: "ARRIBA" }],
    ["four digits that are not digits", { account_last4: "last" }],
    ["a count that is not whole", { count: 2.5 }],
    ["a reason on something that is not a skipped purchase", { reason: "INSUFFICIENT_CASH" }],
  ] as [string, Record<string, unknown>][]) {
    assert.equal(parseNotification(reached(overrides)), null, why);
  }
  // A skipped purchase must say why.
  assert.equal(
    parseNotification({
      id: "sp-12",
      category: "MARKET",
      kind: "SAVINGS_PLAN_SKIPPED",
      occurred_at: "2026-11-30T18:04:05Z",
      read: false,
      ticker: "AUG1",
    }),
    null,
  );
});

test("a page brings its list, its counts and its cursor", () => {
  const parsed = parseNotifications(page());
  assert.equal(parsed?.notifications.length, 1);
  assert.equal(parsed?.unread.total, 1);
  assert.equal(parsed?.next_cursor, null);
  assert.equal(
    parseNotifications(page({ next_cursor: "1764532800000000_pt-1" }))?.next_cursor,
    "1764532800000000_pt-1",
  );
  // One bad row rejects the page: nothing is half shown.
  assert.equal(parseNotifications(page({ notifications: [reached(), reached({ kind: "nope" })] })), null);
  // The same id twice would make "mark as read" ambiguous.
  assert.equal(parseNotifications(page({ notifications: [reached(), reached()] })), null);
  assert.equal(parseNotifications(page({ unread: counts({ total: 9 }) })), null);
  assert.equal(parseNotifications(page({ next_cursor: 7 })), null);
  assert.equal(parseNotifications({ notifications: [] }), null);
});

test("the answer to marking read, and the counts the socket pushes", () => {
  assert.deepEqual(parseMarkReadResult({ marked: 2, unread: counts() }), {
    marked: 2,
    unread: { total: 3, market: 1, transfers: 1, security: 1 },
  });
  assert.equal(parseMarkReadResult({ marked: -1, unread: counts() }), null);
  assert.equal(parseMarkReadResult({ unread: counts() }), null);

  const frame = { type: "notifications.changed", unread: counts({ total: 0, market: 0, transfers: 0, security: 0 }) };
  assert.deepEqual(parseUnreadFrame(frame), { total: 0, market: 0, transfers: 0, security: 0 });
  // As a text frame, too.
  assert.deepEqual(parseUnreadFrame(JSON.stringify(frame)), { total: 0, market: 0, transfers: 0, security: 0 });
  // Anything else is not ours: the vault's own frames go on untouched.
  assert.equal(parseUnreadFrame({ type: "vault.snapshot", seq: 3 }), null);
  assert.equal(parseUnreadFrame("{"), null);
  assert.equal(parseUnreadFrame({ type: "notifications.changed" }), null);
});

// ---------------------------------------------------------------------------
// The bell and the filters
// ---------------------------------------------------------------------------

test("the badge counts up to 9, then says 9+", () => {
  assert.equal(badgeText(0), "");
  assert.equal(badgeText(1), "1");
  assert.equal(badgeText(BADGE_MAX), "9");
  assert.equal(badgeText(BADGE_MAX + 1), "9+");
  assert.equal(badgeText(120), "9+");
  assert.equal(bellLabel(0), "Notifications");
  assert.equal(bellLabel(1), "Notifications: 1 unread");
  assert.equal(bellLabel(4), "Notifications: 4 unread");
});

test("each filter knows how many of its own are unread", () => {
  const c = counts({ total: 6, market: 1, transfers: 2, security: 3 });
  assert.equal(unreadIn(c, "ALL"), 6);
  assert.equal(unreadIn(c, "MARKET"), 1);
  assert.equal(unreadIn(c, "TRANSFERS"), 2);
  assert.equal(unreadIn(c, "SECURITY"), 3);
  assert.deepEqual(Object.values(CATEGORY_LABELS), ["All", "Market", "Transfers", "Security"]);
});

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const say = (overrides: Record<string, unknown>): Notification => {
  const n = parseNotification({ ...reached(), ...overrides });
  assert.ok(n, `invalid fixture: ${JSON.stringify(overrides)}`);
  return n;
};

test("a price target reached says what it reached", () => {
  const n = say({});
  assert.equal(notificationTitle(n), "AUG1 reached your price target");
  assert.equal(notificationDetail(n), "$1,701.20 · at or above your $1,700.00 target");
  const down = say({ detail: "below", price: "1499.00000000", target_price: "1500.00000000" });
  assert.equal(notificationDetail(down), "$1,499.00 · at or below your $1,500.00 target");
});

test("a scheduled purchase, made or not", () => {
  const hecha = say({
    id: "sp-3",
    kind: "SAVINGS_PLAN_PURCHASE",
    detail: "weekly",
    quantity: "0.29390000",
    price: "1701.20000000",
    amount: "499.98000000",
    target_price: null,
    reference_id: "9a000000-0000-0000-0000-000000000001",
  });
  assert.equal(notificationTitle(hecha), "Scheduled purchase of AUG1");
  assert.equal(notificationDetail(hecha), "0.2939 AUG1 for $499.98 at $1,701.20 · Weekly");

  const omitida = say({
    id: "sp-4",
    kind: "SAVINGS_PLAN_SKIPPED",
    price: null,
    target_price: null,
    amount: "500.00000000",
    reason: "INSUFFICIENT_CASH",
  });
  assert.equal(notificationTitle(omitida), "Scheduled purchase of AUG1 did not happen");
  assert.equal(notificationDetail(omitida), "$500.00 · there was not enough available cash");

  // An internal rule never says which: only that it was not available.
  const callada = say({
    id: "sp-5",
    kind: "SAVINGS_PLAN_SKIPPED",
    price: null,
    target_price: null,
    amount: "500.00000000",
    reason: "UNAVAILABLE",
  });
  assert.equal(notificationDetail(callada), "$500.00 · the purchase was not available at that time");
});

test("the transfers, with their counterparty and no cause", () => {
  const base = { category: "TRANSFERS", ticker: null, price: null, target_price: null, reference_id: "0a1" };
  const liquidada = say({
    ...base,
    id: "ts-0a1",
    kind: "TRANSFER_SETTLED",
    detail: "withdrawal",
    amount: "1000.00000000",
    name: "Ana Prueba",
    bank: "012 · BBVA México",
    account_last4: "7899",
  });
  assert.equal(notificationTitle(liquidada), "Withdrawal completed");
  assert.equal(notificationDetail(liquidada), "$1,000.00 to Ana Prueba · 012 · BBVA México ···7899");

  const devuelta = say({
    ...base,
    id: "tr-0a1",
    kind: "TRANSFER_RETURNED",
    detail: "withdrawal",
    amount: "1000.00000000",
  });
  assert.equal(notificationTitle(devuelta), "Withdrawal came back");
  assert.equal(notificationDetail(devuelta), "$1,000.00 · the money is back in your vault");

  const deposito = say({
    ...base,
    id: "td-d1",
    kind: "DEPOSIT_RECEIVED",
    detail: "deposit",
    amount: "20000.00000000",
    name: "Carlos Remitente",
  });
  assert.equal(notificationTitle(deposito), "Deposit received");
  assert.equal(notificationDetail(deposito), "$20,000.00 from Carlos Remitente");

  const regresado = say({ ...base, id: "tb-d2", kind: "DEPOSIT_RETURNED", detail: "deposit", amount: "3000.00000000" });
  assert.equal(notificationTitle(regresado), "A deposit went back to the sender");
  assert.equal(notificationDetail(regresado), "$3,000.00 · your account could not receive it");

  const aclaracion = say({ ...base, id: "ev-9", kind: "CLARIFICATION_RESOLVED", count: 1 });
  assert.equal(notificationTitle(aclaracion), "Clarification #1 resolved");
});

test("a company's payment says the amount and the company, and leads to Treasury", () => {
  const base = {
    id: "pe-1",
    category: "TRANSFERS",
    occurred_at: "2026-12-23T18:00:00Z",
    read: false,
    amount: "250.50",
    name: "Dorado Comercial, S.A. de C.V.",
    reference_id: "7a000000-0000-4000-8000-000000000001",
  };
  const waiting = say({ ...base, kind: "PAYMENT_NEEDS_APPROVAL" });
  assert.equal(notificationTitle(waiting), "A payment was submitted for your approval");
  assert.equal(notificationDetail(waiting), "$250.50 · Dorado Comercial, S.A. de C.V.");
  for (const kind of ["COMPANY_PAYMENT_REJECTED", "COMPANY_PAYMENT_EXPIRED", "COMPANY_PAYMENT_FAILED"]) {
    assert.match(notificationDetail(say({ ...base, kind })), /nothing was paid$/);
  }
  for (const kind of ["PAYMENT_NEEDS_APPROVAL", "COMPANY_PAYMENT_APPROVED", "COMPANY_PAYMENT_FAILED"]) {
    assert.deepEqual(notificationLink(say({ ...base, kind })), { href: "/dashboard/treasury", label: "Open Treasury" });
    assert.equal(parseNotification({ ...base, kind, name: null }), null, "without its company it is not shown");
  }
});

test("the security changes say the device, the IP and what is left", () => {
  const base = { category: "SECURITY", ticker: null, price: null, target_price: null, reference_id: null };
  const dispositivo = say({
    ...base,
    id: "ev-20",
    kind: "NEW_DEVICE_SIGN_IN",
    name: "Chrome on macOS",
    ip: "203.0.113.7",
  });
  assert.equal(notificationTitle(dispositivo), "New sign-in to your account");
  assert.equal(notificationDetail(dispositivo), "Chrome on macOS · 203.0.113.7");

  const codigo = say({ ...base, id: "ev-21", kind: "RECOVERY_CODE_USED", count: 7, name: "Chrome on macOS" });
  assert.equal(notificationDetail(codigo), "7 codes left · Chrome on macOS");

  const sesiones = say({ ...base, id: "ev-22", kind: "SESSIONS_SIGNED_OUT", count: 1 });
  assert.equal(notificationDetail(sesiones), "1 session");

  const inactividad = say({ ...base, id: "ev-23", kind: "IDLE_TIMEOUT_UPDATED", count: 15 });
  assert.equal(notificationDetail(inactividad), "After 15 minutes without activity");

  const w8 = say({ ...base, id: "ev-24", kind: "W8BEN_CERTIFIED", count: 1 });
  assert.equal(notificationDetail(w8), "Version 1");

  const bloqueo = say({ ...base, id: "ev-25", kind: "SIGN_IN_PAUSED", name: "Opera on Linux" });
  assert.equal(notificationTitle(bloqueo), "Sign-in paused for 15 minutes");
});

test("no word a client reads could tip anyone off", () => {
  const prohibidas = [
    "aml",
    "pld",
    "uif",
    "compliance hold",
    "suspicious",
    "frozen",
    "freeze",
    "restricted",
    "investigation",
    "risk",
    " alert",
    "alert ",
  ];
  const kinds: Record<string, unknown>[] = [
    {},
    {
      id: "sp-1",
      kind: "SAVINGS_PLAN_PURCHASE",
      detail: "monthly",
      quantity: "1.00000000",
      price: "10.00000000",
      amount: "10.00000000",
      target_price: null,
    },
    {
      id: "sp-2",
      kind: "SAVINGS_PLAN_SKIPPED",
      price: null,
      target_price: null,
      amount: "10.00000000",
      reason: "UNAVAILABLE",
    },
    {
      id: "tb-1",
      category: "TRANSFERS",
      kind: "DEPOSIT_RETURNED",
      ticker: null,
      price: null,
      target_price: null,
      amount: "10.00000000",
      detail: "deposit",
    },
    {
      id: "tr-1",
      category: "TRANSFERS",
      kind: "TRANSFER_REJECTED",
      ticker: null,
      price: null,
      target_price: null,
      amount: "10.00000000",
      detail: "payment",
    },
    {
      id: "ev-1",
      category: "TRANSFERS",
      kind: "CLARIFICATION_IN_REVIEW",
      ticker: null,
      price: null,
      target_price: null,
      count: 2,
    },
    { id: "ev-2", category: "SECURITY", kind: "SIGN_IN_PAUSED", ticker: null, price: null, target_price: null },
    ...["FACTOR_REMOVAL_REQUESTED", "FACTOR_REMOVAL_CANCELLED", "FACTORS_REMOVED"].map((kind) => ({
      id: "ev-3",
      category: "SECURITY",
      kind,
      ticker: null,
      price: null,
      target_price: null,
    })),
  ];
  for (const overrides of kinds) {
    const n = say(overrides);
    const texto = `${notificationTitle(n)} ${notificationDetail(n)}`.toLowerCase();
    for (const palabra of prohibidas) {
      assert.ok(!texto.includes(palabra), `"${texto}" says "${palabra}"`);
    }
  }
});

// ---------------------------------------------------------------------------
// Where they lead, and when they happened
// ---------------------------------------------------------------------------

test("each notification leads where it is about", () => {
  assert.deepEqual(notificationLink(say({})), { href: "/dashboard/asset/AUG1", label: "View AUG1" });
  const plan = say({
    id: "sp-1",
    kind: "SAVINGS_PLAN_SKIPPED",
    price: null,
    target_price: null,
    amount: "10.00000000",
    reason: "MARKET_CLOSED",
  });
  assert.deepEqual(notificationLink(plan), { href: "/dashboard/orders", label: "View orders" });
  const spei = say({
    id: "ts-1",
    category: "TRANSFERS",
    kind: "TRANSFER_SETTLED",
    ticker: null,
    price: null,
    target_price: null,
    amount: "1.00000000",
    reference_id: "0a000000-0000-0000-0000-000000000001",
  });
  assert.deepEqual(notificationLink(spei), {
    href: "/dashboard/transfers?transfer=0a000000-0000-0000-0000-000000000001",
    label: "View transfer",
  });
  const seguridad = say({
    id: "ev-1",
    category: "SECURITY",
    kind: "PASSKEY_ADDED",
    ticker: null,
    price: null,
    target_price: null,
    reference_id: null,
  });
  assert.deepEqual(notificationLink(seguridad), { href: "/dashboard/security", label: "Review security" });
});

test("when it happened, in words that age", () => {
  const now = Date.parse("2026-11-30T18:00:00Z");
  assert.equal(notificationWhen("2026-11-30T17:59:40Z", now), "just now");
  assert.equal(notificationWhen("2026-11-30T17:57:00Z", now), "3 min ago");
  assert.equal(notificationWhen("2026-11-30T14:00:00Z", now), "4 h ago");
  // Older than a day: a date, not a count.
  assert.match(notificationWhen("2026-11-20T14:00:00Z", now), /Nov 20/);
});

test("the page groups by day, newest first", () => {
  const now = Date.parse("2026-11-30T18:00:00Z");
  const notificaciones = [
    say({ id: "pt-1", occurred_at: "2026-11-30T17:00:00Z" }),
    say({ id: "pt-2", occurred_at: "2026-11-30T09:00:00Z" }),
    say({ id: "pt-3", occurred_at: "2026-11-29T22:00:00Z" }),
    say({ id: "pt-4", occurred_at: "2026-11-02T10:00:00Z" }),
  ];
  const groups = groupByDay(notificaciones, now);
  assert.deepEqual(
    groups.map(([day, items]) => [day, items.length]),
    [
      ["Today", 2],
      ["Yesterday", 1],
      ["November 2, 2026", 1],
    ],
  );
});

test("a price target's notification id is the one the center uses", () => {
  assert.equal(
    priceTargetNotificationId("7a000000-0000-0000-0000-000000000001"),
    "pt-7a000000-0000-0000-0000-000000000001",
  );
  // And it round-trips with what the API sends.
  assert.equal(parseNotification(reached())?.id, priceTargetNotificationId("7a000000-0000-0000-0000-000000000001"));
});
