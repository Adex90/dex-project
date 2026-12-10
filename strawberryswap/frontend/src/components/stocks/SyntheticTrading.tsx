"use client";

import { useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import { useApp } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconClock, IconLock, IconStocks, IconWallet } from "@/components/ui/icons";
import { CopyButton } from "@/components/ui/motion";
import { Addr, Card, CardHeader, Loading, Notice, Row, Segmented, Skeleton, Tag, TokenIcon } from "@/components/ui/primitives";
import type { OnChainSeries } from "@/hooks/useSyntheticRwa";
import { useSecond } from "@/hooks/useUi";
import { fmt } from "@/lib/format";
import { fmtIndex, type SynthMarket } from "@/lib/synthetic";

const WAD = 10n ** 18n;
const TERM_OPTIONS = [1, 7, 30, 90] as const;
const QTY_PRESETS = [1, 10, 50, 100] as const;

const fmtUtc = (unix: bigint): string => new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function parsePositiveInt(raw: string): bigint | undefined {
  const clean = raw.trim();
  if (!/^[1-9]\d{0,8}$/.test(clean)) return undefined;
  return BigInt(clean);
}

export function PositionCard({
  market,
  onConnect,
  className = "",
}: {
  market: SynthMarket;
  now?: number | undefined;
  account?: string | undefined;
  onConnect: () => void;
  onOpen?: unknown;
  className?: string;
}) {
  const { rwa, ready, wallet } = useApp();
  const { t } = useSettings();
  const now = useSecond();
  const s = rwa.state;

  const [mode, setMode] = useState<"mint" | "create">("mint");
  const [selectedId, setSelectedId] = useState<Hex | undefined>(undefined);
  const [qtyInput, setQtyInput] = useState("10");
  const [splitMode, setSplitMode] = useState<"self" | "split">("self");
  const [longToInput, setLongToInput] = useState("");
  const [shortToInput, setShortToInput] = useState("");
  const [termDays, setTermDays] = useState<number>(30);

  const nowBig = now !== undefined ? BigInt(now) : 0n;
  const matchingSeries = (s?.seriesList ?? []).filter((item) => item.symbol === market.symbol);
  const openSeries = matchingSeries.filter((item) => nowBig === 0n || item.expiry > nowBig);
  const activeSeries: OnChainSeries | undefined =
    openSeries.find((item) => item.id === selectedId) ?? openSeries[0];

  const effectiveMode = openSeries.length === 0 ? "create" : mode;
  const busy = rwa.tx.kind === "pending";
  const loading = rwa.configured && !s && !rwa.error;

  const qty = parsePositiveInt(qtyInput);
  const requiredCollateral = activeSeries && qty ? qty * activeSeries.collateralPerContract : 0n;
  const insufficientCol = !!(s && requiredCollateral > 0n && requiredCollateral > s.myCollateralBalance);

  const longTrim = longToInput.trim();
  const shortTrim = shortToInput.trim();
  const longValid = splitMode === "self" || longTrim === "" || isAddress(longTrim);
  const shortValid = splitMode === "self" || shortTrim === "" || isAddress(shortTrim);
  const targetLong: Address | undefined =
    splitMode === "split" && longTrim !== "" && isAddress(longTrim) ? longTrim : undefined;
  const targetShort: Address | undefined =
    splitMode === "split" && shortTrim !== "" && isAddress(shortTrim) ? shortTrim : undefined;

  const colSym = s?.collateralSymbol ?? "USDB";
  const capDisplay = Math.max(1, Math.round(market.base * 2));

  return (
    <Card className={className} aria-labelledby="rwa-trade-title">
      <CardHeader
        icon={<IconStocks />}
        title={<span id="rwa-trade-title">{market.symbol} · {market.name}</span>}
        subtitle={t("rwa.unitCollateral") + ": 1 " + colSym}
        right={s ? <Addr value={s.rwaAddress} className="text-xs text-lavender" /> : undefined}
      />

      {loading ? (
        <Loading label={t("rwa.loading")} className="space-y-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-40 w-full" />
        </Loading>
      ) : s ? (
        <div className="space-y-4">
          <div className="border-b border-line pb-3 text-xs">
            <Row label={t("rwa.oracleLabel")}><Addr value={s.oracleAddress} /></Row>
            <Row label={t("rwa.notaryLabel")}><Addr value={s.oracleNotary} /></Row>
          </div>

          {openSeries.length > 0 ? (
            <Segmented
              idPrefix="rwa-mode"
              label={t("rwa.activeSeries")}
              value={effectiveMode}
              onChange={setMode}
              options={[
                { value: "mint", label: t("rwa.modeMint") },
                { value: "create", label: t("rwa.modeNewSeries") },
              ]}
              className="w-full [&>button]:flex-1"
            />
          ) : (
            <Notice tone="info">{t("rwa.noSeriesForMarket", { symbol: market.symbol })}</Notice>
          )}

          {effectiveMode === "mint" && activeSeries ? (
            <div className="space-y-3">
              {openSeries.length > 1 ? (
                <div className="flex flex-wrap gap-1.5">
                  {openSeries.map((sr) => (
                    <button
                      key={sr.id}
                      type="button"
                      onClick={() => setSelectedId(sr.id)}
                      className={`chip num !h-7 !px-2.5 text-xs ${sr.id === activeSeries.id ? "!border-strawberry/60 !bg-plum-700 text-ink" : ""}`}
                    >
                      {sr.id.slice(0, 8)} · Cap ${fmtIndex(Number(sr.cap / WAD), 0)}
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="card-inset space-y-1 text-xs">
                <Row label={t("rwa.activeSeries")}><Addr value={activeSeries.id} /></Row>
                <Row label={t("rwa.capLabel")}>
                  <span className="num font-semibold text-ink">${fmtIndex(Number(activeSeries.cap / WAD), 0)}</span>
                </Row>
                <Row label={t("rwa.expiryUtc")}>
                  <span className="num text-lavender">{fmtUtc(activeSeries.expiry)}</span>
                </Row>
              </div>

              <div className="input-well space-y-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <label htmlFor="rwa-qty" className="font-semibold text-ink">{t("rwa.qtyLabel")}</label>
                  <span className="num text-haze">
                    {t("rwa.walletCollateral", { symbol: colSym })}: {fmt(s.myCollateralBalance)}
                  </span>
                </div>

                <input
                  id="rwa-qty"
                  className="field"
                  inputMode="numeric"
                  placeholder="10"
                  value={qtyInput}
                  onChange={(e) => setQtyInput(e.target.value)}
                />

                <div className="flex flex-wrap gap-1.5">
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

                <Segmented
                  idPrefix="rwa-split"
                  label={t("rwa.splitModeLabel")}
                  value={splitMode}
                  onChange={setSplitMode}
                  options={[
                    { value: "self", label: t("rwa.splitSelf") },
                    { value: "split", label: t("rwa.splitCounterparty") },
                  ]}
                  className="w-full [&>button]:flex-1"
                />

                {splitMode === "split" ? (
                  <div className="space-y-2">
                    <input
                      className="field-sm !w-full font-mono text-xs"
                      placeholder={t("rwa.longRecipient")}
                      value={longToInput}
                      onChange={(e) => setLongToInput(e.target.value)}
                    />
                    <input
                      className="field-sm !w-full font-mono text-xs"
                      placeholder={t("rwa.shortRecipient")}
                      value={shortToInput}
                      onChange={(e) => setShortToInput(e.target.value)}
                    />
                  </div>
                ) : null}

                <div className="flex items-center justify-between text-xs text-lavender">
                  <span>{t("rwa.requiredCollateral")}</span>
                  <span className="num font-semibold text-ink">
                    {qty ? `${qty.toString()} ${colSym}` : `0 ${colSym}`}
                  </span>
                </div>

                {!wallet.account ? (
                  <button type="button" className="btn-primary w-full rounded-xl" onClick={onConnect}>
                    <IconWallet className="h-4 w-4" />
                    {t("header.connect")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary w-full rounded-xl"
                    disabled={!ready || !qty || busy || insufficientCol || !longValid || !shortValid}
                    onClick={() => {
                      if (!qty || !longValid || !shortValid) return;
                      void rwa.mintPair(activeSeries, qty, targetLong, targetShort);
                    }}
                  >
                    {!longValid || !shortValid
                      ? t("rwa.invalidAddr")
                      : insufficientCol
                        ? t("rwa.insufficientCollateral", { symbol: colSym })
                        : t("rwa.mintPairBtn", { qty: qty ? qty.toString() : "0", symbol: market.symbol })}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="input-well space-y-3">
              <div className="text-sm font-semibold">{t("rwa.createSeriesTitle", { symbol: market.symbol })}</div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-haze">{t("rwa.termLabel")}</span>
                <div className="flex gap-1.5">
                  {TERM_OPTIONS.map((d) => (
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

              <div className="card-inset space-y-1 text-xs">
                <Row label={t("rwa.capLabel")}>
                  <span className="num font-semibold text-ink">${fmtIndex(capDisplay, 0)}</span>
                </Row>
                <Row label={t("rwa.unitCollateral")}>
                  <span className="num font-semibold text-ink">1 {colSym}</span>
                </Row>
              </div>

              {!wallet.account ? (
                <button type="button" className="btn-primary w-full rounded-xl" onClick={onConnect}>
                  <IconWallet className="h-4 w-4" />
                  {t("header.connect")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary w-full rounded-xl"
                  disabled={!ready || busy || !s.collateralAddress}
                  onClick={() => void rwa.createMarketSeries(market.symbol, market.base, termDays)}
                >
                  <IconLock className="h-4 w-4" />
                  {t("rwa.createSeriesBtn", { symbol: market.symbol })}
                </button>
              )}
            </div>
          )}

          {rwa.tx.kind === "pending" ? (
            <Notice tone="warn">{t("common.confirmWallet", { label: rwa.tx.label })}</Notice>
          ) : null}
          {rwa.tx.kind === "done" ? (
            <Notice tone="ok">
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {t("common.txConfirmed", { label: rwa.tx.label })} · <Addr value={rwa.tx.hash} />
                <CopyButton value={rwa.tx.hash} label={t("common.copyTx")} iconOnly className="icon-btn h-6 w-6 text-zinc-400" />
              </span>
            </Notice>
          ) : null}
          {rwa.tx.kind === "error" ? <Notice tone="err">{rwa.tx.message}</Notice> : null}
        </div>
      ) : null}

      {rwa.error ? <Notice tone="err" className="mt-3">{rwa.error}</Notice> : null}
    </Card>
  );
}

function SeriesPositionRow({ sr, nowBig, busy }: { sr: OnChainSeries; nowBig: bigint; busy: boolean }) {
  const { rwa, ready } = useApp();
  const { t } = useSettings();
  const [legSide, setLegSide] = useState<"long" | "short">(sr.myLong > 0n ? "long" : "short");
  const [transferTo, setTransferTo] = useState("");
  const [transferQty, setTransferQty] = useState("1");

  const expired = nowBig > 0n && nowBig >= sr.expiry;
  const finalSettled = sr.settled && nowBig >= sr.expiry + 600n;
  const fallbackFinal = !sr.settled && nowBig >= sr.expiry + 600n + 604_800n;
  const isFinal = finalSettled || fallbackFinal;

  const statusLabel = finalSettled
    ? t("rwa.statusSettled")
    : fallbackFinal
      ? t("rwa.statusFallback")
      : expired
        ? t("rwa.statusWindow")
        : t("rwa.statusActive");
  const statusTone = isFinal ? "mint" : expired ? "blush" : "neutral";

  const pairedQty = sr.myLong < sr.myShort ? sr.myLong : sr.myShort;
  const maxHeld = sr.myLong > sr.myShort ? sr.myLong : sr.myShort;
  const lockedCol = maxHeld * sr.collateralPerContract;

  const tQty = parsePositiveInt(transferQty);
  const availLeg = legSide === "long" ? sr.myLong : sr.myShort;
  const trimTo = transferTo.trim();
  const validTo = isAddress(trimTo);
  const canTransfer = !expired && validTo && !!tQty && tQty <= availLeg && !busy && ready;

  return (
    <li className="card-inset space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <TokenIcon symbol={sr.symbol} size={26} />
          <div>
            <div className="flex items-center gap-2">
              <span className="font-semibold text-ink">{sr.symbol}</span>
              <Addr value={sr.id} className="text-xs text-haze" />
            </div>
            <div className="num text-xs text-haze">
              {t("rwa.expiryUtc")}: {fmtUtc(sr.expiry)} · Cap ${fmtIndex(Number(sr.cap / WAD), 0)}
            </div>
          </div>
        </div>
        <Tag tone={statusTone}>{statusLabel}</Tag>
      </div>

      <div className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("rwa.longLeg")}</div>
          <div className="num mt-0.5 text-sm font-semibold text-mint">{sr.myLong.toString()}</div>
        </div>
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("rwa.shortLeg")}</div>
          <div className="num mt-0.5 text-sm font-semibold text-strawberry">{sr.myShort.toString()}</div>
        </div>
        <div className="rounded-lg border border-line/60 bg-plum-900/50 p-2">
          <div className="eyebrow">{t("rwa.lockedValue")}</div>
          <div className="num mt-0.5 text-sm font-semibold text-ink">{fmt(lockedCol)} {sr.collateralSymbol}</div>
        </div>
      </div>

      {!expired && pairedQty > 0n ? (
        <button
          type="button"
          className="btn-secondary w-full rounded-xl !py-2 text-xs"
          disabled={!ready || busy}
          onClick={() => void rwa.redeemPair(sr, pairedQty)}
        >
          {t("rwa.redeemPairBtn", { qty: pairedQty.toString(), symbol: sr.collateralSymbol })}
        </button>
      ) : null}

      {!expired && (sr.myLong > 0n || sr.myShort > 0n) ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-2.5 text-xs">
          <span className="text-haze">{t("rwa.transferTitle")}:</span>
          <div className="flex gap-1">
            <button
              type="button"
              disabled={sr.myLong === 0n}
              onClick={() => setLegSide("long")}
              className={`chip !h-7 !px-2 text-[11px] ${legSide === "long" ? "!border-mint/60 text-mint" : ""}`}
            >
              {t("rwa.longLeg")} ({sr.myLong.toString()})
            </button>
            <button
              type="button"
              disabled={sr.myShort === 0n}
              onClick={() => setLegSide("short")}
              className={`chip !h-7 !px-2 text-[11px] ${legSide === "short" ? "!border-strawberry/60 text-strawberry" : ""}`}
            >
              {t("rwa.shortLeg")} ({sr.myShort.toString()})
            </button>
          </div>
          <input
            className="field-sm !w-16 text-right"
            inputMode="numeric"
            value={transferQty}
            onChange={(e) => setTransferQty(e.target.value)}
          />
          <input
            className="field-sm min-w-[10rem] flex-1 font-mono text-xs"
            placeholder={t("rwa.transferTo")}
            value={transferTo}
            onChange={(e) => setTransferTo(e.target.value)}
          />
          <button
            type="button"
            className="btn-primary !px-3 !py-1.5 text-xs"
            disabled={!canTransfer}
            onClick={() => {
              if (!tQty || !isAddress(trimTo)) return;
              void rwa.transferLeg(sr, legSide === "long", trimTo, tQty);
              setTransferTo("");
            }}
          >
            {t("rwa.transferBtn")}
          </button>
        </div>
      ) : null}

      {isFinal ? (
        <div className="flex flex-wrap gap-2">
          {sr.myLong > 0n ? (
            <button
              type="button"
              className="btn-primary flex-1 rounded-xl !py-2 text-xs"
              disabled={!ready || busy}
              onClick={() => void rwa.redeemFinal(sr, true, sr.myLong)}
            >
              {t("rwa.claimLongBtn")} ({sr.myLong.toString()})
            </button>
          ) : null}
          {sr.myShort > 0n ? (
            <button
              type="button"
              className="btn-primary flex-1 rounded-xl !py-2 text-xs"
              disabled={!ready || busy}
              onClick={() => void rwa.redeemFinal(sr, false, sr.myShort)}
            >
              {t("rwa.claimShortBtn")} ({sr.myShort.toString()})
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function PositionsCard({
  className = "",
}: {
  positions?: unknown;
  now?: number | undefined;
  account?: string | undefined;
  persisted?: boolean;
  onClose?: unknown;
  className?: string;
}) {
  const { rwa } = useApp();
  const { t } = useSettings();
  const now = useSecond();
  const nowBig = now !== undefined ? BigInt(now) : 0n;
  const busy = rwa.tx.kind === "pending";

  const mySeries = (rwa.state?.seriesList ?? []).filter((sr) => sr.myLong > 0n || sr.myShort > 0n);

  return (
    <Card className={className} aria-labelledby="rwa-positions-title">
      <CardHeader
        icon={<IconClock />}
        title={<span id="rwa-positions-title">{t("rwa.yourPositionsTitle")}</span>}
        subtitle={t("rwa.yourPositionsSub")}
      />

      {mySeries.length === 0 ? (
        <p className="card-inset text-sm text-haze">{t("rwa.noPositions")}</p>
      ) : (
        <ul className="space-y-3">
          {mySeries.map((sr) => (
            <SeriesPositionRow key={sr.id} sr={sr} nowBig={nowBig} busy={busy} />
          ))}
        </ul>
      )}
    </Card>
  );
}
