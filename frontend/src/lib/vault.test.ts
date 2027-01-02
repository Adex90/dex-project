/** Run with: npm test */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { VaultSnapshot } from "../types/vault.ts";
import {
  formatShares,
  isDecimalString,
  moneyParts,
  parseRealtimeMessage,
  parseVaultBalance,
  parseVaultSnapshot,
  shortHash,
  signedMoney,
  signedPercent,
  unrealizedPnl,
} from "./vault.ts";

const ROOT = "0x9f4c2a7be81d03c5a6f0e2b4d7c91a3e5f60b8d2c4e6a8b0c1d3e5f7a9b2c4d6";

function snapshot(): VaultSnapshot {
  return {
    user_id: "7f3c9a52-1d4e-4b8a-9c6f-2e5d8a1b3c4d",
    clabe: "032180000118359719",
    bank_name: "Synthetic Capital IFPE",
    balance: {
      total_mxn: "128450.75",
      available_cash: "18450.75",
      held_cash: "0",
      invested_assets: "110000.00",
      unrealized_pnl_percentage: "4.25",
      unrealized_pnl_mxn: "4484.41",
      cost_basis_mxn: "105515.59",
      usd_cash: "0",
      usd_cash_mxn: "0",
      usd_mxn_rate: "18.4500",
      gold_mg: "0.000",
      gold_mxn: "0.00",
      gold_price_per_gram: "2350.0000",
    },
    reserve_proof: { status: "verified", zk_root_hash: ROOT },
    holdings: [
      {
        ticker: "NVDA",
        name: "NVIDIA Corp.",
        shares: "12.5",
        held_shares: "0",
        current_price: "3200.00",
        total_value: "40000.00",
        daily_change_pct: "-1.40",
      },
      {
        ticker: "CETES28",
        name: "CETES 28 días",
        shares: "7000",
        held_shares: "0",
        current_price: "10.00",
        total_value: "70000.00",
        daily_change_pct: "0.03",
      },
    ],
  };
}

/* Formatting */

test("percentages carry an explicit sign and a matching trend", () => {
  assert.deepEqual(signedPercent("4.256"), { text: "+4.26%", trend: "up" });
  assert.deepEqual(signedPercent("-1.4"), { text: "−1.40%", trend: "down" });
  assert.deepEqual(signedPercent("0"), { text: "0.00%", trend: "flat" });
});

test("the sign follows the rounded figure, rounded half-even", () => {
  // Rounds to 0.00: shown as flat, never as "−0.00%" in red.
  assert.deepEqual(signedPercent("-0.001"), { text: "0.00%", trend: "flat" });
  assert.deepEqual(signedPercent("0.005"), { text: "0.00%", trend: "flat" });
  assert.deepEqual(signedPercent("0.015"), { text: "+0.02%", trend: "up" });
  assert.deepEqual(signedPercent("-0.025"), { text: "−0.02%", trend: "down" });
});

test("money splits into grouped integer and cents, exactly", () => {
  assert.deepEqual(moneyParts("128450.75"), { negative: false, integer: "128,450", fraction: "75" });
  assert.deepEqual(moneyParts("9999999999.99999999"), {
    negative: false,
    integer: "10,000,000,000",
    fraction: "00",
  });
  assert.deepEqual(moneyParts("-5"), { negative: true, integer: "5", fraction: "00" });
  assert.deepEqual(moneyParts("1234.5", 0), { negative: false, integer: "1,234", fraction: "" });
});

test("share quantities: up to 4 places, half-even, without trailing zeros", () => {
  assert.equal(formatShares("12.50000000"), "12.5");
  assert.equal(formatShares("7000"), "7,000");
  assert.equal(formatShares("0.123456"), "0.1235");
  assert.equal(formatShares("1.00005"), "1", "a tie rounds to even");
  assert.equal(formatShares("0.5", 0), "0", "half-even to zero places");
});

test("hashes shorten around an ellipsis and keep the 0x prefix", () => {
  assert.equal(shortHash(ROOT), "0x9f4c2a…c4d6");
  assert.equal(shortHash("abcdef0123456789"), "abcdef…6789");
  assert.equal(shortHash("0xabc"), "0xabc");
});

test("decimal strings: digits, an optional sign and point, at most 8 decimals", () => {
  for (const ok of ["0", "15000.00", "-1.25", "0.00000001"]) assert.equal(isDecimalString(ok), true, ok);
  for (const bad of [1500, "1e3", "1.", ".5", " 1", "1,000", "0.000000001", "", null]) {
    assert.equal(isDecimalString(bad), false, String(bad));
  }
});

/* Snapshot validation */

test("a well-formed snapshot is accepted as is", () => {
  assert.deepEqual(parseVaultSnapshot(snapshot()), snapshot());
});

test("unknown fields are dropped, at every level", () => {
  const raw = {
    ...snapshot(),
    debug: true,
    balance: { ...snapshot().balance, overdraft: "999" },
  };
  const parsed = parseVaultSnapshot(raw);
  assert.ok(parsed);
  assert.equal("debug" in parsed, false);
  assert.equal("overdraft" in parsed.balance, false);
});

test("a new account's snapshot carries seq 0; a negative or fractional seq is refused", () => {
  const message = (seq: number) => JSON.stringify({ type: "vault.snapshot", seq, vault: snapshot() });
  assert.equal(parseRealtimeMessage(message(0))?.seq, 0);
  assert.equal(parseRealtimeMessage(message(-1)), null);
  assert.equal(parseRealtimeMessage(message(1.5)), null);
});

test("money sent as a JSON number is refused: floats never reach the store", () => {
  const raw = { ...snapshot(), balance: { ...snapshot().balance, total_mxn: 128450.75 } };
  assert.equal(parseVaultSnapshot(raw), null);
});

test("more than 8 decimals is refused", () => {
  const raw = { ...snapshot(), balance: { ...snapshot().balance, available_cash: "1.123456789" } };
  assert.equal(parseVaultSnapshot(raw), null);
});

test("an unknown reserve status or a non-hex root is refused", () => {
  assert.equal(parseVaultSnapshot({ ...snapshot(), reserve_proof: { status: "ok", zk_root_hash: ROOT } }), null);
  assert.equal(
    parseVaultSnapshot({ ...snapshot(), reserve_proof: { status: "verified", zk_root_hash: "<script>" } }),
    null,
  );
});

test("one malformed holding rejects the whole snapshot", () => {
  const holdings = [...snapshot().holdings, { ticker: "AAPL", name: "Apple", shares: "-1" }];
  assert.equal(parseVaultSnapshot({ ...snapshot(), holdings }), null);
});

test("held cash and held shares (0015): absent means 0, present must be sound", () => {
  // A backend before 0015 sends neither: nothing is held.
  const antiguo: Record<string, unknown> = { ...snapshot(), balance: { ...snapshot().balance } };
  delete (antiguo.balance as Record<string, unknown>).held_cash;
  antiguo.holdings = snapshot().holdings.map((h) => {
    const sinRetenidos: Record<string, unknown> = { ...h };
    delete sinRetenidos.held_shares;
    return sinRetenidos;
  });
  assert.deepEqual(parseVaultSnapshot(antiguo), snapshot());
  // Cash held for a limit buy, units held for a limit sell.
  const con = {
    ...snapshot(),
    balance: { ...snapshot().balance, held_cash: "1250.00" },
    holdings: snapshot().holdings.map((h) => (h.ticker === "NVDA" ? { ...h, held_shares: "2.5" } : h)),
  };
  assert.deepEqual(parseVaultSnapshot(con), con);
  // Negative, or more units held than the holding has: refused.
  assert.equal(parseVaultSnapshot({ ...snapshot(), balance: { ...snapshot().balance, held_cash: "-1" } }), null);
  const demasiados = snapshot().holdings.map((h) => (h.ticker === "NVDA" ? { ...h, held_shares: "12.50000001" } : h));
  assert.equal(parseVaultSnapshot({ ...snapshot(), holdings: demasiados }), null);
});

test("dollars (0030): absent means none and no rate, present must be sound", () => {
  // A backend before 0030 sends no dollars.
  const antiguo: Record<string, unknown> = { ...snapshot(), balance: { ...snapshot().balance } };
  for (const k of ["usd_cash", "usd_cash_mxn", "usd_mxn_rate"]) delete (antiguo.balance as Record<string, unknown>)[k];
  assert.deepEqual(parseVaultSnapshot(antiguo)?.balance, { ...snapshot().balance, usd_mxn_rate: null });
  // 54.03 USD at 18.45 are 996.8535 MXN; a null rate is "no rate".
  const con = {
    ...snapshot(),
    balance: { ...snapshot().balance, usd_cash: "54.03000000", usd_cash_mxn: "996.85350000" },
  };
  assert.deepEqual(parseVaultSnapshot(con), con);
  assert.equal(
    parseVaultSnapshot({ ...snapshot(), balance: { ...snapshot().balance, usd_mxn_rate: null } })?.balance.usd_mxn_rate,
    null,
  );
  for (const mal of [{ usd_cash: "-1" }, { usd_cash_mxn: 5 }, { usd_mxn_rate: "0" }, { usd_mxn_rate: "rate" }]) {
    assert.equal(
      parseVaultSnapshot({ ...snapshot(), balance: { ...snapshot().balance, ...mal } }),
      null,
      JSON.stringify(mal),
    );
  }
});

test("gold (0036): absent means none and no price, present must be sound", () => {
  // A backend before 0036 sends no gold.
  const antiguo: Record<string, unknown> = { ...snapshot(), balance: { ...snapshot().balance } };
  for (const k of ["gold_mg", "gold_mxn", "gold_price_per_gram"]) delete (antiguo.balance as Record<string, unknown>)[k];
  assert.deepEqual(parseVaultSnapshot(antiguo)?.balance, {
    ...snapshot().balance,
    gold_mg: "0",
    gold_mxn: "0",
    gold_price_per_gram: null,
  });
  // 423.414 mg at 2350 MXN a gram are 995.02 MXN, rounded down.
  const con = { ...snapshot(), balance: { ...snapshot().balance, gold_mg: "423.414", gold_mxn: "995.02" } };
  assert.deepEqual(parseVaultSnapshot(con), con);
  for (const mal of [{ gold_mg: "-1" }, { gold_mxn: 5 }, { gold_price_per_gram: "0" }, { gold_price_per_gram: "x" }]) {
    assert.equal(
      parseVaultSnapshot({ ...snapshot(), balance: { ...snapshot().balance, ...mal } }),
      null,
      JSON.stringify(mal),
    );
  }
});

test("a ticker listed twice is refused: it would be double-counted", () => {
  const first = snapshot().holdings[0];
  assert.ok(first);
  assert.equal(parseVaultSnapshot({ ...snapshot(), holdings: [first, first] }), null);
});

test("a malformed CLABE is kept as sent, for the deposit card to flag", () => {
  const parsed = parseVaultSnapshot({ ...snapshot(), clabe: "032180000118359710" });
  assert.equal(parsed?.clabe, "032180000118359710");
});

/* Real-time messages */

const transfer = {
  tracking_key: "BNET01002611080000123",
  direction: "inbound",
  status: "settled",
  amount: "2500.00",
  counterparty_name: "Ana López",
  counterparty_bank: "BBVA México",
  occurred_at: "2026-11-08T17:04:05Z",
};

test("a SPEI transfer frame parses from JSON text", () => {
  const frame = JSON.stringify({ type: "spei.transfer", seq: 7, transfer, balance: snapshot().balance });
  const message = parseRealtimeMessage(frame);
  assert.ok(message);
  assert.equal(message.type, "spei.transfer");
  assert.equal(message.seq, 7);
});

test("every message type parses", () => {
  const { holdings, balance, reserve_proof } = snapshot();
  const frames = [
    { type: "vault.snapshot", seq: 1, vault: snapshot() },
    { type: "holding.updated", seq: 2, holding: holdings[0], balance },
    { type: "reserve.updated", seq: 3, reserve_proof: { ...reserve_proof, status: "pending" } },
  ];
  for (const frame of frames) assert.equal(parseRealtimeMessage(frame)?.type, frame.type);
});

test("broken JSON, binary frames and unknown types give null", () => {
  assert.equal(parseRealtimeMessage("{not json"), null);
  assert.equal(parseRealtimeMessage(new ArrayBuffer(8)), null);
  assert.equal(parseRealtimeMessage({ type: "account.deleted", seq: 1 }), null);
  assert.equal(parseRealtimeMessage(null), null);
});

test("seq must be a non-negative safe integer", () => {
  for (const seq of [-1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1, undefined]) {
    const frame = { type: "reserve.updated", seq, reserve_proof: snapshot().reserve_proof };
    assert.equal(parseRealtimeMessage(frame), null, String(seq));
  }
});

test("a transfer needs a positive amount, a known direction and a real date", () => {
  const balance = snapshot().balance;
  for (const broken of [
    { ...transfer, amount: "0" },
    { ...transfer, amount: "-10.00" },
    { ...transfer, direction: "sideways" },
    { ...transfer, occurred_at: "yesterday" },
    { ...transfer, tracking_key: "" },
  ]) {
    assert.equal(parseRealtimeMessage({ type: "spei.transfer", seq: 4, transfer: broken, balance }), null);
  }
});

test("a delta without its authoritative balance is refused", () => {
  assert.equal(parseRealtimeMessage({ type: "spei.transfer", seq: 4, transfer }), null);
});

test("unrealized P&L: the ledger's cost against the mid price, signed, with what it is measured on (SC-03)", () => {
  // 116.439081 g bought for 275,000.00 at 2,361.7500, worth 273,631.84 at the mid of 2,350.0000.
  const balance = {
    ...snapshot().balance,
    total_mxn: "4925052.49000000",
    available_cash: "4651420.65000000",
    invested_assets: "0.00000000",
    unrealized_pnl_percentage: "-0.50",
    unrealized_pnl_mxn: "-1368.16000000",
    cost_basis_mxn: "275000.00000000",
    gold_mg: "116439.081",
    gold_mxn: "273631.84000000",
  };
  const pnl = unrealizedPnl(balance, true)!;
  assert.deepEqual(signedMoney(pnl.amount), { text: "−$1,368.16", trend: "down" });
  assert.equal(signedPercent(pnl.onCost).text, "−0.50%");
  assert.equal(signedPercent(pnl.onTotal!).text, "−0.03%");
  assert.equal(pnl.cost, "275000.00000000");
  assert.equal(pnl.goldOnly, true);
  // Without a price the gold has no value to compare; without a cost there is nothing to say.
  assert.equal(unrealizedPnl(balance, false), null);
  assert.equal(unrealizedPnl({ ...balance, cost_basis_mxn: "0.00000000" }, true), null);
  assert.equal(unrealizedPnl({ ...balance, unrealized_pnl_mxn: null, cost_basis_mxn: null }, true), null);
});

test("signedMoney: the sign follows the cents shown", () => {
  assert.deepEqual(signedMoney("4651420.65"), { text: "+$4,651,420.65", trend: "up" });
  assert.deepEqual(signedMoney("0"), { text: "$0.00", trend: "flat" });
  assert.deepEqual(signedMoney("-0.001"), { text: "$0.00", trend: "flat" });
});

test("the profit or loss in pesos: absent from an older backend, refused when malformed", () => {
  const older: Record<string, unknown> = { ...snapshot().balance };
  delete older.unrealized_pnl_mxn;
  delete older.cost_basis_mxn;
  assert.equal(parseVaultBalance(older)?.unrealized_pnl_mxn, null);
  assert.equal(parseVaultBalance({ ...snapshot().balance, unrealized_pnl_mxn: "x" }), null);
  assert.equal(parseVaultBalance({ ...snapshot().balance, cost_basis_mxn: "-1" }), null);
});
