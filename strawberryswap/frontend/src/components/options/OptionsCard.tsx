"use client";

import { useState } from "react";
import { isAddress, parseUnits, type Address } from "viem";
import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconClock, IconLock, IconStocks, IconWallet } from "@/components/ui/icons";
import { CopyButton } from "@/components/ui/motion";
import { Addr, Card, CardHeader, Loading, Notice, Row, Segmented, Skeleton, Tag } from "@/components/ui/primitives";
import { useWalletModal } from "@/components/wallet/WalletModal";
import type { OnChainOptionSeries } from "@/hooks/useOptionsMarket";
import { useSecond } from "@/hooks/useUi";
import { fmt } from "@/lib/format";

const TERM_DAYS = [1, 7, 30, 90] as const;
const QTY_PRESETS = [1, 5, 10, 25] as const;

const fmtUtc = (unix: bigint): string =>
  new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function parsePosInt(raw: string): bigint | undefined {
  const c = raw.trim();
  if (!/^[1-9]\d{0,8}$/.test(c)) return undefined;
  return BigInt(c);
}

function parseDec18(raw: string): bigint | undefined {
  const c = raw.trim();
  if (!/^\d+(\.\d{1,18})?$/.test(c)) return undefined;
  try {
    const v = parseUnits(c, 18);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

function OptionSeriesRow({ sr, nowBig, windowSec, busy }: {
  sr: OnChainOptionSeries;
  nowBig: bigint;
  windowSec: bigint;
  busy: boolean;
}) {
  const { options, ready, wallet } = useApp();
  const { t } = useSettings();
  const [transferTo, setTransferTo] = useState("");
  const [transferQty, setTransferQty] = useState("1");

  const expired = nowBig > 0n && nowBig >= sr.expiry;
  const inWindow = expired && nowBig < sr.expiry + windowSec;
  const pastWindow = nowBig > 0n && nowBig >= sr.expiry + windowSec;

  const statusLabel = pastWindow
    ? t("options.statusSettled")
    : inWindow
      ? t("options.statusExercise")
      : t("options.statusOpen");
  const statusTone = inWindow ? "mint" : pastWindow ? "blush" : "neutral";

  const closeableQty = sr.myWritten < sr.myLong ? sr.myWritten : sr.myLong;
  const strikeDisplay = `${fmt(sr.quotePerContract)} ${sr.quoteSymbol} / ${fmt(sr.underlyingPerContract)} ${sr.underlyingSymbol}`;
  const exercisePay = sr.isCall
    ? `${fmt(sr.quotePerContract)} ${sr.quoteSymbol}`
    : `${fmt(sr.underlyingPerContract)} ${sr.underlyingSymbol}`;

  const tQty = parsePosInt(transferQty);
  const trimTo = transferTo.trim();
  const canTransfer = !expired && isAddress(trimTo) && !!tQty && tQty <= sr.myLong && !busy && ready;

  return (
    <li className="card-inset space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Tag tone={sr.isCall ? "mint" : "blush"}>{sr.isCall ? "CALL" : "PUT"}</Tag>
          <span className="font-semibold text-ink">{sr.underlyingSymbol}/{sr.quoteSymbol}</span>
          <span className="num text-xs text-haze">#{sr.id.toString(16).slice(0, 8)}</span>
        </div>
        <Tag tone={statusTone}>{statusLabel}</Tag>
      </div>

      <div className="space-y-1 text-xs">
        <Row label={t("options.strikeRow")}><span className="num font-semibold text-ink">{strikeDisplay}</span></Row>
        <Row label={t("options.expiryRow")}><span className="num text-lavender">{fmtUtc(sr.expiry)}</span></Row>
      </div>

      <div className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("options.myLong")}</div>
          <div className="num mt-0.5 text-sm font-semibold text-mint">{sr.myLong.toString()}</div>
        </div>
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("options.myWritten")}</div>
          <div className="num mt-0.5 text-sm font-semibold text-strawberry">{sr.myWritten.toString()}</div>
        </div>
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("options.poolLocked")}</div>
          <div className="num mt-0.5 truncate text-sm font-semibold text-ink">
            {fmt(sr.collateralHeld)} {sr.isCall ? sr.underlyingSymbol : sr.quoteSymbol}
          </div>
        </div>
      </div>

      {!expired && closeableQty > 0n ? (
        <button
          type="button"
          className="btn-secondary w-full rounded-xl !py-2 text-xs"
          disabled={!ready || busy}
          onClick={() => void options.closeWritten(sr, closeableQty)}
        >
          {t("options.closeBtn", { qty: closeableQty.toString() })}
        </button>
      ) : null}

      {inWindow && sr.myLong > 0n ? (
        <button
          type="button"
          className="btn-primary w-full rounded-xl !py-2 text-xs"
          disabled={!ready || busy}
          onClick={() => void options.exerciseOption(sr, 1n)}
        >
          {t("options.exerciseBtn", { qty: "1", pay: exercisePay })}
        </button>
      ) : null}

      {pastWindow && sr.myWritten > 0n && (sr.collateralHeld > 0n || sr.proceedsHeld > 0n) ? (
        <button
          type="button"
          className="btn-primary w-full rounded-xl !py-2 text-xs"
          disabled={!ready || busy}
          onClick={() => void options.claimWriter(sr)}
        >
          {t("options.claimBtn")}
        </button>
      ) : null}

      {wallet.account && !expired && sr.myLong > 0n ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-2.5 text-xs">
          <input
            className="field-sm !w-16 text-right"
            inputMode="numeric"
            value={transferQty}
            onChange={(e) => setTransferQty(e.target.value)}
          />
          <input
            className="field-sm min-w-[10rem] flex-1 font-mono text-xs"
            placeholder={t("options.transferTo")}
            value={transferTo}
            onChange={(e) => setTransferTo(e.target.value)}
          />
          <button
            type="button"
            className="btn-primary !px-3 !py-1.5 text-xs"
            disabled={!canTransfer}
            onClick={() => {
              if (!tQty || !isAddress(trimTo)) return;
              void options.transferOption(sr, trimTo, tQty);
              setTransferTo("");
            }}
          >
            {t("options.transferBtn")}
          </button>
        </div>
      ) : null}
    </li>
  );
}

export function OptionsCard() {
  const { options, ready, wallet } = useApp();
  const { t } = useSettings();
  const { openWallet } = useWalletModal();
  const now = useSecond();
  const nowBig = now !== undefined ? BigInt(now) : 0n;

  const [optType, setOptType] = useState<"call" | "put">("call");
  const [sizeInput, setSizeInput] = useState("1");
  const [strikeInput, setStrikeInput] = useState("1");
  const [qtyInput, setQtyInput] = useState("5");
  const [termDays, setTermDays] = useState<number>(7);
  const [recipientInput, setRecipientInput] = useState("");

  const s = options.state;
  const busy = options.tx.kind === "pending";
  const loading = options.configured && !s && !options.error;

  const isCall = optType === "call";
  const uAmount = parseDec18(sizeInput);
  const qAmount = parseDec18(strikeInput);
  const qty = parsePosInt(qtyInput);

  const colUnit = isCall ? uAmount : qAmount;
  const colRequired = colUnit && qty ? colUnit * qty : 0n;
  const colSym = isCall ? (s?.underlyingSymbol ?? "BERRY") : (s?.quoteSymbol ?? "USDB");
  const walletColBal = isCall ? (s?.myUnderlyingBalance ?? 0n) : (s?.myQuoteBalance ?? 0n);
  const insufficient = !!(s && colRequired > 0n && colRequired > walletColBal);

  const recTrim = recipientInput.trim();
  const recValid = recTrim === "" || isAddress(recTrim);
  const targetRecipient: Address | undefined = recTrim !== "" && isAddress(recTrim) ? recTrim : undefined;

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[24rem_minmax(0,1fr)]">
      <Card aria-labelledby="opt-write-title">
        <CardHeader
          icon={<IconStocks />}
          title={<span id="opt-write-title">{t("options.writeTitle")}</span>}
          subtitle={`${s?.underlyingSymbol ?? "BERRY"}/${s?.quoteSymbol ?? "USDB"}`}
          right={s ? <Addr value={s.optionsAddress} className="text-xs text-lavender" /> : undefined}
        />

        {loading ? (
          <Loading label={t("options.loading")} className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-44 w-full" />
          </Loading>
        ) : s ? (
          <div className="space-y-3">
            <Segmented
              idPrefix="opt-type"
              label={t("options.typeLabel")}
              value={optType}
              onChange={setOptType}
              options={[
                { value: "call", label: t("options.call") },
                { value: "put", label: t("options.put") },
              ]}
              className="w-full [&>button]:flex-1"
            />

            <div className="input-well space-y-3">
              <div>
                <label htmlFor="opt-size" className="block text-xs font-semibold text-ink">
                  {t("options.sizeLabel", { underlying: s.underlyingSymbol })}
                </label>
                <input
                  id="opt-size"
                  className="field mt-1"
                  inputMode="decimal"
                  value={sizeInput}
                  onChange={(e) => setSizeInput(e.target.value)}
                />
              </div>

              <div>
                <label htmlFor="opt-strike" className="block text-xs font-semibold text-ink">
                  {t("options.strikeLabel", { quote: s.quoteSymbol, underlying: s.underlyingSymbol })}
                </label>
                <input
                  id="opt-strike"
                  className="field mt-1"
                  inputMode="decimal"
                  value={strikeInput}
                  onChange={(e) => setStrikeInput(e.target.value)}
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="opt-qty" className="font-semibold text-ink">{t("options.qtyLabel")}</label>
                  <span className="num text-haze">
                    {t("options.walletBal", { symbol: colSym })}: {fmt(walletColBal)}
                  </span>
                </div>
                <input
                  id="opt-qty"
                  className="field mt-1"
                  inputMode="numeric"
                  value={qtyInput}
                  onChange={(e) => setQtyInput(e.target.value)}
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {QTY_PRESETS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => setQtyInput(String(q))}
                      className={`chip num !h-7 !px-2.5 text-xs ${qtyInput === String(q) ? "!border-strawberry/60 !bg-plum-700 text-ink" : ""}`}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-haze">{t("options.termLabel")}</span>
                <div className="flex gap-1.5">
                  {TERM_DAYS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setTermDays(d)}
                      className={`chip num !h-7 !px-2.5 text-xs ${termDays === d ? "!border-strawberry/60 !bg-plum-700 text-ink" : ""}`}
                    >
                      {d}d
                    </button>
                  ))}
                </div>
              </div>

              <input
                className="field-sm !w-full font-mono text-xs"
                placeholder={t("options.recipientLabel")}
                value={recipientInput}
                onChange={(e) => setRecipientInput(e.target.value)}
              />

              <div className="flex items-center justify-between text-xs text-lavender">
                <span>{t("options.collateralReq")}</span>
                <span className="num font-semibold text-ink">{fmt(colRequired)} {colSym}</span>
              </div>

              {!wallet.account ? (
                <button type="button" className="btn-primary w-full rounded-xl" onClick={openWallet}>
                  <IconWallet className="h-4 w-4" />
                  {t("header.connect")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary w-full rounded-xl"
                  disabled={!ready || busy || !uAmount || !qAmount || !qty || insufficient || !recValid || !s.underlyingAddress || !s.quoteAddress}
                  onClick={() => {
                    if (!uAmount || !qAmount || !qty || !recValid || !s.underlyingAddress || !s.quoteAddress) return;
                    const expiry = BigInt(Math.floor(Date.now() / 1000)) + BigInt(termDays) * 86_400n;
                    void options.writeOption(
                      {
                        underlying: s.underlyingAddress,
                        quote: s.quoteAddress,
                        underlyingPerContract: uAmount,
                        quotePerContract: qAmount,
                        expiry,
                        isCall,
                      },
                      qty,
                      targetRecipient,
                    );
                  }}
                >
                  <IconLock className="h-4 w-4" />
                  {!recValid
                    ? t("options.invalidAddr")
                    : insufficient
                      ? t("options.insufficientBal", { symbol: colSym })
                      : t("options.writeBtn", { qty: qty ? qty.toString() : "0", type: isCall ? "CALL" : "PUT" })}
                </button>
              )}
            </div>

            {options.tx.kind === "pending" ? (
              <Notice tone="warn">{t("common.confirmWallet", { label: options.tx.label })}</Notice>
            ) : null}
            {options.tx.kind === "done" ? (
              <Notice tone="ok">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  {t("common.txConfirmed", { label: options.tx.label })} · <Addr value={options.tx.hash} />
                  <CopyButton value={options.tx.hash} label={t("common.copyTx")} iconOnly className="icon-btn h-6 w-6 text-zinc-400" />
                </span>
              </Notice>
            ) : null}
            {options.tx.kind === "error" ? <Notice tone="err">{options.tx.message}</Notice> : null}
          </div>
        ) : null}

        {options.error ? <Notice tone="err" className="mt-3">{options.error}</Notice> : null}
      </Card>

      <Card aria-labelledby="opt-list-title">
        <CardHeader
          icon={<IconClock />}
          title={<span id="opt-list-title">{t("options.positionsTitle")}</span>}
          subtitle={t("options.positionsSub")}
        />

        {(s?.seriesList.length ?? 0) === 0 ? (
          <p className="card-inset text-sm text-haze">{t("options.empty")}</p>
        ) : (
          <ul className="space-y-3">
            {s!.seriesList.map((sr) => (
              <OptionSeriesRow
                key={sr.id.toString()}
                sr={sr}
                nowBig={nowBig}
                windowSec={s!.exerciseWindow}
                busy={busy}
              />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
