"use client";

import { useEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { useElapsed } from "@/hooks/useProver";
import { config } from "@/lib/config";
import { bpsToPct, duration, fmt, parseAmount } from "@/lib/format";
import { compareToOracle, edgePct, oracleBound, signedEdgePct, withinBound } from "@/lib/oracleCheck";
import { proofsAvailable, zkeyBytes } from "@/zk/availability";
import { useApp, useShieldedBalances, useSymbols } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconFlip, IconSettings, IconShield, IconZap } from "@/components/ui/icons";
import { IssuerNote } from "@/components/ui/IssuerNote";
import { Card, Notice, Row, Segmented, Skeleton, StatusDot, TabPanel, Tag, TokenSelect } from "@/components/ui/primitives";
import { useWalletModal } from "@/components/wallet/WalletModal";
import { useGlider, usePresence } from "@/hooks/useMotion";
import { pulse } from "@/lib/motion";

const SLIPPAGE_PRESETS = [10, 50, 100] as const;
const LIMIT_EXPIRY_PRESETS = [
  { label: "1h", sec: 3600 },
  { label: "6h", sec: 21600 },
  { label: "24h", sec: 86400 },
  { label: "7d", sec: 604800 },
] as const;
const TWAP_SLICE_PRESETS = [2, 3, 4, 6, 8] as const;
const TWAP_INTERVAL_PRESETS = [5, 15, 30, 60] as const;
const WAD = 10n ** 18n;

type OrderType = "swap" | "twap" | "limit";

export function SwapCard({ className = "" }: { className?: string }) {
  const { wallet, pool, shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const sym = useSymbols();
  const balances = useShieldedBalances();
  const ps = pool.state;
  const { openWallet } = useWalletModal();

  const orderTypes: readonly { value: OrderType; label: string; soon: boolean; subtitle: string }[] = [
    { value: "swap", label: t("swap.swap"), soon: false, subtitle: t("swap.swapSub") },
    { value: "twap", label: "TWAP", soon: false, subtitle: t("swap.twapSub") },
    { value: "limit", label: "Limit", soon: false, subtitle: t("swap.limitSub") },
  ];

  const [dir, setDir] = useState<0 | 1>(0);
  const [amount, setAmount] = useState("");
  const [turns, setTurns] = useState(0);
  const sellRow = useRef<HTMLDivElement>(null);
  const buyRow = useRef<HTMLDivElement>(null);
  const shownDir = useRef(dir);
  useEffect(() => {
    if (shownDir.current === dir) return;
    shownDir.current = dir;
    if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timing = { duration: 240, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
    sellRow.current?.animate?.([{ opacity: 0.35, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], timing);
    buyRow.current?.animate?.([{ opacity: 0.35, transform: "translateY(-10px)" }, { opacity: 1, transform: "none" }], timing);
  }, [dir]);

  const [slippage, setSlippage] = useState("50");
  const [minutes, setMinutes] = useState("30");
  const [showSettings, setShowSettings] = useState(false);
  const settingsPanel = usePresence(showSettings, 180);
  const amountInput = useRef<HTMLInputElement>(null);
  const slipInput = useRef<HTMLInputElement>(null);
  const presetHost = useRef<HTMLSpanElement>(null);
  const presetGlider = useRef<HTMLSpanElement>(null);
  useGlider(presetHost, presetGlider, [slippage, settingsPanel.mounted]);
  const [orderType, setOrderType] = useState<OrderType>("swap");
  const [answered, setAnswered] = useState<{ key: string; amount: bigint | undefined; dir: 0 | 1 }>();

  // Limit order state
  const [limitPrice, setLimitPrice] = useState("");
  const [limitExpirySec, setLimitExpirySec] = useState<number>(86400);

  // TWAP order state
  const [twapSlices, setTwapSlices] = useState<number>(4);
  const [twapIntervalMin, setTwapIntervalMin] = useState<number>(15);

  const swapAmt = parseAmount(amount);
  const slipBps = BigInt(Math.min(Math.max(Number.parseInt(slippage, 10) || 0, 0), 1000));
  const validity = Math.max(Number.parseInt(minutes, 10) || 0, 0) * 60;

  const { requestQuote } = pool;
  const quoteKey = `${swapAmt ?? ""}|${dir}`;
  useEffect(() => {
    const req = { key: `${swapAmt ?? ""}|${dir}`, amount: swapAmt, dir };
    const timer = setTimeout(() => void requestQuote(swapAmt, dir === 0).finally(() => setAnswered(req)), 250);
    return () => clearTimeout(timer);
  }, [swapAmt, dir, requestQuote]);
  const quoting = !!swapAmt && !!ps && answered?.key !== quoteKey;
  const poolLoading = !ps && pool.configured && !pool.error;

  const unavailable = !config.darkPool || !proofsAvailable;
  const oldPool = !!ps && !ps.rules; // of another batch version: notes can be withdrawn from it, orders are for the new pool
  const unlocked = w.phase === "ready" || w.phase === "syncing";
  const other: 0 | 1 = dir === 0 ? 1 : 0;
  const tokenOptions = [
    { value: 0 as const, symbol: sym(0) },
    { value: 1 as const, symbol: sym(1) },
  ];
  const minOut = swapAmt && pool.quote !== undefined ? (pool.quote * (10_000n - slipBps)) / 10_000n : undefined;

  // Limit computations (limitPrice is token1 per token0, 1e18-scaled)
  const limitPriceWad = parseAmount(limitPrice);
  const limitOut =
    swapAmt && limitPriceWad && limitPriceWad > 0n
      ? dir === 0
        ? (swapAmt * limitPriceWad) / WAD
        : (swapAmt * WAD) / limitPriceWad
      : undefined;

  const applySpotOffset = (bpsDelta: bigint) => {
    if (!ps?.spot) return;
    const adjusted = (ps.spot * (10_000n + bpsDelta)) / 10_000n;
    const formatted = Number(formatUnits(adjusted, 18)).toFixed(6).replace(/\.?0+$/, "");
    setLimitPrice(formatted);
  };

  // TWAP computations
  const twapSliceAmt = swapAmt ? swapAmt / BigInt(twapSlices) : undefined;
  const twapSliceQuote = pool.quote !== undefined ? pool.quote / BigInt(twapSlices) : undefined;
  const twapSliceMinOut = twapSliceQuote !== undefined ? (twapSliceQuote * (10_000n - slipBps)) / 10_000n : undefined;
  const twapTotalDurationMin = (twapSlices - 1) * twapIntervalMin;

  const oracle = ps?.oracle;
  const quoted = swapAmt && answered?.amount && answered.dir === dir ? answered.amount : undefined;
  const check = quoted && pool.quote !== undefined && oracle?.fresh ? compareToOracle(dir, quoted, pool.quote, oracle.price, ps?.rules) : undefined;
  // The pool is further below the oracle than this order accepts: it would wait for the pool to come closer.
  const tooFar =
    !!check && !!quoted && !!ps && pool.quote !== undefined && !!oracle &&
    !withinBound(dir, quoted, pool.quote, oracle.price, oracleBound(dir, quoted, pool.quote, ps.spot, slipBps));
  const deadlineMin = Math.round(validity / 60);
  let oracleNote: React.ReactNode = null;
  if (orderType === "swap") {
    if (swapAmt && oracle && !oracle.fresh) {
      oracleNote =
        oracle.quoteOff === "unknown"
          ? t("swap.quoteUnknown", { sym: ps.symbol1, min: String(deadlineMin) })
          : oracle.quoteOff !== undefined
            ? t("swap.quoteOff", { sym: ps.symbol1, usd: fmt(oracle.quoteOff, 8), min: String(deadlineMin) })
            : oracle.updatedAt === 0
              ? t("swap.oracleUnpublished", { min: String(deadlineMin) })
              : t("swap.oracleStale", { age: duration(oracle.age), maxAge: String(oracle.maxAge), min: String(deadlineMin) });
    } else if (check?.leaks) {
      oracleNote = t("swap.oracleLeak", { edge: edgePct(check), min: String(deadlineMin) });
    } else if (check && tooFar) {
      oracleNote = t("swap.oracleFar", { edge: edgePct(check), slip: bpsToPct(slipBps), min: String(deadlineMin) });
    }
  } else if (orderType === "limit" && swapAmt && limitOut && limitOut > 0n) {
    oracleNote = t("swap.limitInfo");
  } else if (orderType === "twap" && swapAmt && twapSliceAmt && twapSliceAmt > 0n) {
    oracleNote = t("swap.twapNote", { slices: String(twapSlices), interval: `${twapIntervalMin} ${t("swap.min")}` });
  }

  type Cta = { label: string; onClick?: () => void; disabled?: boolean; isSwap?: boolean };
  let cta: Cta;
  if (!wallet.account) cta = { label: t("header.connect"), onClick: openWallet };
  else if (!wallet.chainOk) cta = { label: t("header.switch"), onClick: () => void wallet.switchChain() };
  else if (!config.darkPool) cta = { label: t("swap.ctaMainnet"), disabled: true };
  else if (unavailable) cta = { label: t("swap.ctaUnavailable"), disabled: true };
  else if (w.phase === "locked" || w.phase === "error") cta = { label: t("modal.account.unlock"), onClick: () => void w.unlock() };
  else if (w.phase === "unlocking") cta = { label: t("swap.ctaUnlocking"), disabled: true };
  else if (w.phase === "syncing") cta = { label: t("swap.ctaSyncing"), disabled: true };
  else if (w.inSync === false) cta = { label: t("swap.ctaResync"), onClick: () => void w.sync() };
  else if (oldPool) cta = { label: t("swap.ctaOldPool"), disabled: true };
  else if (swapper.busy) cta = { label: t("swap.ctaProving"), disabled: true };
  else if (!swapAmt) cta = { label: t("common.enterAmount"), disabled: true };
  else if (swapAmt > balances[dir]) cta = { label: t("swap.ctaInsufficient", { sym: sym(dir) }), disabled: true };
  else if (!config.relay) cta = { label: t(config.relayKeyMissing ? "swap.ctaRelayKeyMissing" : "swap.ctaNoRelay"), disabled: true };
  else if (orderType === "limit") {
    if (!limitOut || limitOut <= 0n) cta = { label: t("swap.invalidLimitPrice"), disabled: true };
    else {
      cta = {
        label: t("swap.ctaLimit"),
        isSwap: true,
        onClick: () => void swapper.limit({ dir, amount: swapAmt, minOut: limitOut, validitySec: limitExpirySec }),
      };
    }
  } else if (orderType === "twap") {
    if (!twapSliceAmt || twapSliceAmt <= 0n) cta = { label: t("common.enterValidAmount"), disabled: true };
    else {
      cta = {
        label: t("swap.ctaTwap", { slices: String(twapSlices) }),
        isSwap: true,
        onClick: () =>
          void swapper.twap({
            dir,
            totalAmount: swapAmt,
            slices: twapSlices,
            intervalSec: twapIntervalMin * 60,
            slippageBps: slipBps,
          }),
      };
    }
  } else {
    cta = { label: t("swap.ctaSubmit"), isSwap: true, onClick: () => void swapper.swap({ dir, amount: swapAmt, slippageBps: slipBps, validitySec: validity }) };
  }

  return (
    <Card className={className} aria-labelledby="swap-title">
      <h2 id="swap-title" className="sr-only">{t("swap.orderEntry")}</h2>
      <header className="mb-2 flex items-center justify-between gap-3">
        <Segmented
          idPrefix="order"
          label={t("swap.orderType")}
          value={orderType}
          onChange={setOrderType}
          options={orderTypes.map((o) => ({
            value: o.value,
            label: o.soon ? (
              <span className="flex items-center gap-1.5">
                {o.label}
                <span className="tag bg-plum-950/25 !px-1 !py-0 text-[10px] uppercase tracking-wide">{t("swap.soon")}</span>
              </span>
            ) : (
              o.label
            ),
          }))}
        />
        <div className="flex items-center gap-2">
          {ps?.rules ? (
            <span className="num hidden text-sm text-haze sm:inline" title={t("swap.feeTip")}>{t("swap.fee", { fee: bpsToPct(ps.rules.feeBps) })}</span>
          ) : null}
          {orderType === "swap" ? (
            <button
              type="button"
              className={`icon-btn h-9 w-9 ${showSettings ? "is-on" : ""}`}
              aria-expanded={showSettings}
              aria-controls="swap-settings"
              aria-label={t("swap.settings")}
              onClick={() => setShowSettings((s) => !s)}
            >
              <IconSettings />
            </button>
          ) : null}
        </div>
      </header>
      <p className="mb-4 px-1 text-sm text-lavender">{orderTypes.find((o) => o.value === orderType)?.subtitle}</p>
      {config.relayKeyMissing ? <Notice tone="warn" className="mb-4">{t("swap.relayKeyMissing")}</Notice> : null}
      {oldPool ? <Notice tone="warn" className="mb-4">{t("swap.oldPool")}</Notice> : null}

      {orderType === "swap" && settingsPanel.mounted ? (
        <div id="swap-settings" data-state={settingsPanel.state} className="reveal card-inset mb-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.maxSlippage")}</span>
            <div className="flex items-center gap-1.5">
              <span ref={presetHost} role="group" aria-label={t("swap.slippagePresets")} className="tabs glide-host">
                <span ref={presetGlider} aria-hidden className="glider glider-strawberry" />
                {SLIPPAGE_PRESETS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={slippage === String(p)}
                    onClick={() => {
                      setSlippage(String(p));
                      pulse(slipInput.current);
                    }}
                    className={`tab num !px-2.5 !py-1 ${slippage === String(p) ? "tab-on glide-on" : "tab-off"}`}
                  >
                    {p / 100}%
                  </button>
                ))}
              </span>
              <label className="flex items-center gap-1.5">
                <input ref={slipInput} className="field-sm !w-20 text-right" inputMode="numeric" value={slippage} onChange={(e) => setSlippage(e.target.value)} aria-label={t("swap.slippageBps")} />
                <span className="text-xs text-haze">bps</span>
              </label>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.validFor")}</span>
            <label className="flex items-center gap-1.5">
              <input className="field-sm !w-20 text-right" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} aria-label={t("swap.validityMin")} />
              <span className="text-xs text-haze">{t("swap.min")}</span>
            </label>
          </div>
          <p className="text-xs text-haze">{t("swap.slippageTip")}</p>
          {slipBps > 100n ? (
            <Notice tone="warn">{t("swap.highSlippage", { pct: bpsToPct(slipBps) })}</Notice>
          ) : null}
        </div>
      ) : null}

      {/* Shared Sell / Flip / Receive inputs across Swap, Limit and TWAP */}
      <div className="relative">
        <div className="input-well">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="font-semibold text-lavender">{t("swap.youSell")}</span>
            <span className="text-haze">
              {t("swap.shielded")}{" "}
              {unlocked && !w.wallet ? (
                <Skeleton className="inline-block h-4 w-16 align-middle" />
              ) : (
                <span className="num text-lavender">{unlocked ? fmt(balances[dir]) : "-"}</span>
              )}
              {unlocked && balances[dir] > 0n ? (
                <button
                  type="button"
                  className="btn-accent ml-2 !px-2 !py-0.5 text-xs"
                  onClick={() => {
                    setAmount(formatUnits(balances[dir], 18));
                    pulse(amountInput.current);
                  }}
                >
                  MAX
                </button>
              ) : null}
            </span>
          </div>
          <div ref={sellRow} className="flex items-center gap-3">
            <TokenSelect value={dir} options={tokenOptions} onChange={(v) => setDir(v)} ariaLabel={t("swap.assetSell")} />
            <input ref={amountInput} className="field text-right" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={t("swap.amountSell")} />
          </div>
        </div>

        <div className="relative z-10 -my-3 flex justify-center">
          <button
            type="button"
            onClick={() => {
              setDir((d) => (d === 0 ? 1 : 0));
              setTurns((x) => x + 1);
            }}
            aria-label={t("swap.flip")}
            className="focus-ring grid h-10 w-10 place-items-center rounded-xl border-4 border-plum-850 bg-plum-500 text-ink shadow-accent transition-[background-color,box-shadow] duration-150 hover:bg-plum-400 hover:shadow-accent-hover"
          >
            <IconFlip className="transition-transform duration-300 ease-out motion-reduce:transition-none" style={{ transform: `rotate(${turns * 180}deg)` }} />
          </button>
        </div>

        <div className="card-inset">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="font-semibold text-lavender">{t("swap.youReceive")}</span>
            <span className="text-haze">{orderType === "limit" ? t("swap.limitPrice") : t("swap.indicativeQuote")}</span>
          </div>
          <div ref={buyRow} className="flex items-center gap-3">
            <TokenSelect value={other} options={tokenOptions} onChange={(v) => setDir(v === 0 ? 1 : 0)} ariaLabel={t("swap.assetBuy")} />
            <div className="flex h-9 min-w-0 flex-1 items-center justify-end">
              {orderType === "limit" ? (
                <output aria-label={t("swap.indicativeOut")} className="num block truncate text-right text-2xl font-medium text-ink animate-fade-in">
                  {limitOut !== undefined ? fmt(limitOut) : <span className="text-haze">0.0</span>}
                </output>
              ) : quoting ? (
                <Skeleton className="h-7 w-32" />
              ) : (
                <output aria-label={t("swap.indicativeOut")} className="num block truncate text-right text-2xl font-medium text-ink animate-fade-in">
                  {swapAmt ? fmt(pool.quote) : <span className="text-haze">0.0</span>}
                </output>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Mode-specific controls: Limit */}
      <TabPanel idPrefix="order" value="limit" active={orderType === "limit"}>
        <div className="card-inset mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">
              {t("swap.limitPrice")} ({ps?.symbol1 ?? sym(1)} / {ps?.symbol0 ?? sym(0)})
            </span>
            <div className="flex items-center gap-1.5">
              <button type="button" className="btn-ghost !px-2 !py-1 text-xs" onClick={() => applySpotOffset(0n)} disabled={!ps?.spot}>
                {t("swap.useSpot")}
              </button>
              <button
                type="button"
                className="btn-ghost !px-2 !py-1 text-xs"
                onClick={() => applySpotOffset(dir === 0 ? 100n : -100n)}
                disabled={!ps?.spot}
              >
                {dir === 0 ? "+1%" : "-1%"}
              </button>
              <button
                type="button"
                className="btn-ghost !px-2 !py-1 text-xs"
                onClick={() => applySpotOffset(dir === 0 ? 250n : -250n)}
                disabled={!ps?.spot}
              >
                {dir === 0 ? "+2.5%" : "-2.5%"}
              </button>
              <input
                className="field-sm !w-28 text-right"
                inputMode="decimal"
                placeholder={ps ? fmt(ps.spot, 18, 4) : "0.0"}
                value={limitPrice}
                onChange={(e) => setLimitPrice(e.target.value)}
                aria-label={t("swap.limitPrice")}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.expiry")}</span>
            <div className="flex items-center gap-1.5">
              {LIMIT_EXPIRY_PRESETS.map((p) => (
                <button
                  key={p.sec}
                  type="button"
                  onClick={() => setLimitExpirySec(p.sec)}
                  className={`tab num !px-2.5 !py-1 ${limitExpirySec === p.sec ? "tab-on" : "tab-off"}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </TabPanel>

      {/* Mode-specific controls: TWAP */}
      <TabPanel idPrefix="order" value="twap" active={orderType === "twap"}>
        <div className="card-inset mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.twapSlices")}</span>
            <div className="flex items-center gap-1.5">
              {TWAP_SLICE_PRESETS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setTwapSlices(n)}
                  className={`tab num !px-2.5 !py-1 ${twapSlices === n ? "tab-on" : "tab-off"}`}
                >
                  {n}×
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.twapInterval")}</span>
            <div className="flex items-center gap-1.5">
              {TWAP_INTERVAL_PRESETS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setTwapIntervalMin(m)}
                  className={`tab num !px-2.5 !py-1 ${twapIntervalMin === m ? "tab-on" : "tab-off"}`}
                >
                  {m} {t("swap.min")}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{t("swap.maxSlippage")}</span>
            <div className="flex items-center gap-1.5">
              {SLIPPAGE_PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setSlippage(String(p))}
                  className={`tab num !px-2.5 !py-1 ${slippage === String(p) ? "tab-on" : "tab-off"}`}
                >
                  {p / 100}%
                </button>
              ))}
            </div>
          </div>
        </div>
      </TabPanel>

      {/* Pricing & execution details */}
      <div className="mt-3 px-1">
        <Row label={t("swap.rate")}>
          {ps ? (
            <span className="num">1 {ps.symbol0} ≈ {fmt(ps.spot, 18, 6)} {ps.symbol1}</span>
          ) : poolLoading ? (
            <Skeleton className="ml-auto h-4 w-36" />
          ) : (
            "-"
          )}
        </Row>
        <Row label={t("swap.oraclePrice")}>
          {oracle && oracle.updatedAt > 0 ? (
            <span className="num">
              {oracle.fresh ? null : <span className="text-blush">{t("swap.stale")}</span>}1 {ps?.symbol0} ≈ {fmt(oracle.price, 18, 6)} {ps?.symbol1}
            </span>
          ) : oracle ? (
            <span className="text-blush">{t("swap.notPublished")}</span>
          ) : poolLoading ? (
            <Skeleton className="ml-auto h-4 w-36" />
          ) : (
            "-"
          )}
        </Row>

        {orderType === "swap" ? (
          <>
            <Row label={<span title={t("swap.execTip")}>{t("swap.execVsOracle")}</span>}>
              {(swapAmt && poolLoading) || (quoting && oracle?.fresh) ? (
                <Skeleton className="ml-auto h-4 w-14" />
              ) : check ? (
                <span className={check.leaks ? "text-blush" : ""}>{signedEdgePct(check)}</span>
              ) : (
                "-"
              )}
            </Row>
            <Row label={t("swap.minReceived")}>
              <span className="num">{minOut !== undefined ? `${fmt(minOut)} ${sym(other)}` : "-"}</span>
            </Row>
            <Row label={t("swap.slippageAndValid")}>
              <span className={slipBps > 100n ? "text-blush" : ""}>{bpsToPct(slipBps)} · {Math.round(validity / 60)} {t("swap.min")}</span>
            </Row>
          </>
        ) : null}

        {orderType === "limit" ? (
          <>
            <Row label={t("swap.minReceived")}>
              <span className="num">{limitOut !== undefined && limitOut > 0n ? `${fmt(limitOut)} ${sym(other)}` : "-"}</span>
            </Row>
            <Row label={t("swap.expiry")}>
              <span className="num">{LIMIT_EXPIRY_PRESETS.find((p) => p.sec === limitExpirySec)?.label ?? `${Math.round(limitExpirySec / 60)} min`}</span>
            </Row>
          </>
        ) : null}

        {orderType === "twap" ? (
          <>
            <Row label={t("swap.twapPerSlice")}>
              <span className="num">{twapSliceAmt && twapSliceAmt > 0n ? `${fmt(twapSliceAmt)} ${sym(dir)}` : "-"}</span>
            </Row>
            <Row label={t("swap.twapMinSlice")}>
              <span className="num">{twapSliceMinOut && twapSliceMinOut > 0n ? `${fmt(twapSliceMinOut)} ${sym(other)}` : "-"}</span>
            </Row>
            <Row label={t("swap.twapDuration")}>
              <span className="num">{twapSlices} × {twapIntervalMin} {t("swap.min")} ({twapTotalDurationMin} {t("swap.min")})</span>
            </Row>
          </>
        ) : null}
      </div>

      <ZkStatus />

      {oracleNote ? (
        <div id="swap-oracle-note" className="mt-4">
          <Notice tone="warn">{oracleNote}</Notice>
        </div>
      ) : null}
      <IssuerNote asset={other} className="mt-4" />
      <button
        type="button"
        className="btn-primary mt-4 w-full rounded-xl py-3.5 text-base"
        onClick={cta.onClick}
        disabled={cta.disabled || !cta.onClick}
        aria-describedby={oracleNote ? "swap-oracle-note" : undefined}
      >
        {cta.isSwap ? <IconZap className="h-5 w-5" /> : null}
        {cta.label}
      </button>
      <p className="mt-3 text-center text-xs leading-relaxed text-haze">
        {t("swap.footerNote")} {ps?.rules ? t("swap.floorNote", { n: String(ps.rules.minSwaps) }) : null}
      </p>
    </Card>
  );
}

function ZkStatus() {
  const { shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const status = w.prover.status;
  const proving = swapper.busy && swapper.steps.some((s) => s.state === "active" && s.label.toLowerCase().includes("proof"));
  const elapsed = useElapsed(proving);
  // The first load; or the batch circuit's key, which comes the first time that an order is taken back without a relay.
  const p = w.prover.progress;
  const loading = status.phase === "loading" ? status : swapper.busy && (p?.phase === "download" || p?.phase === "verify") ? p : undefined;
  const pct = loading && loading.total > 1 ? Math.min(100, Math.round((loading.loaded / loading.total) * 100)) : 0;
  const last = swapper.steps.at(-1);

  return (
    <div className="card-inset mt-4">
      <p className="sr-only" aria-live="polite">
        {last ? `${last.state === "done" ? "OK" : last.state === "error" ? "Error" : "..."}: ${last.label}` : ""}
      </p>
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <IconShield className="h-4 w-4 text-lavender" />
          {t("swap.zkProver")}
        </span>
        <span className="text-xs">
          {status.phase === "idle" ? <StatusDot tone="idle" className="!text-xs">{t("swap.zkIdle")}</StatusDot> : null}
          {status.phase === "loading" ? <StatusDot tone="warn" className="!text-xs">{t("swap.zkLoading")}</StatusDot> : null}
          {status.phase === "ready" ? <StatusDot tone="ok" className="!text-xs">{t("swap.zkReady")}</StatusDot> : null}
          {status.phase === "error" ? <StatusDot tone="err" className="!text-xs">{t("swap.zkError")}</StatusDot> : null}
        </span>
      </div>

      {status.phase === "idle" && proofsAvailable ? (
        <p className="mt-2 text-xs text-haze">{t("swap.zkIdleDesc", { mb: (zkeyBytes / 1e6 + 3).toFixed(0) })}</p>
      ) : null}
      {status.phase === "error" ? <p className="mt-2 text-xs text-berry-soft">{status.message}</p> : null}

      {loading ? (
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-xs text-lavender">
            <span>{loading.label}</span>
            <span className="num">
              {Math.round(loading.loaded / 1e5) / 10} / {Math.round(loading.total / 1e5) / 10} MB
            </span>
          </div>
          <div role="progressbar" aria-label={t("swap.zkDownloading")} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="progress-track">
            {loading.total > 1 ? <div className="progress-fill transition-[width] duration-300" style={{ width: `${pct}%` }} /> : <div className="progress-fill w-1/3 animate-indeterminate" />}
          </div>
        </div>
      ) : null}

      {proving ? (
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-xs text-lavender">
            <span>{t("swap.zkGenerating")}</span>
            <span className="num">{elapsed} s</span>
          </div>
          <div role="progressbar" aria-label={t("swap.zkGenerating")} aria-valuetext={`${elapsed} s`} className="progress-track">
            <div className="progress-fill w-1/3 animate-indeterminate" />
          </div>
        </div>
      ) : null}

      {swapper.steps.length > 0 ? (
        <div className="mt-3 border-t border-line pt-2">
          <ol className="space-y-0.5">
            {swapper.steps.map((s) => (
              <li key={s.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className={s.state === "error" ? "text-berry-soft" : s.state === "done" ? "text-mint" : "text-ink"}>
                  {s.state === "done" ? "✓" : s.state === "error" ? "X" : "..."} {s.label}
                </span>
                <span className="num min-w-0 break-words text-xs text-haze">{s.state === "active" && s.label.toLowerCase().includes("proof") ? `${elapsed} s` : s.detail ?? ""}</span>
              </li>
            ))}
          </ol>
          <button type="button" className="btn-ghost -ml-3 mt-1 !py-1 text-xs" onClick={swapper.clearSteps} disabled={swapper.busy}>
            {t("swap.zkClear")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
