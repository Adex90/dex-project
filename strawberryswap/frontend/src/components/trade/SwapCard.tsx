"use client";

import { useEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { useElapsed } from "@/hooks/useProver";
import { config } from "@/lib/config";
import { bpsToPct, duration, fmt, parseAmount } from "@/lib/format";
import { compareToOracle, edgePct, signedEdgePct } from "@/lib/oracleCheck";
import { proofsAvailable, zkeyBytes } from "@/zk/availability";
import { useApp, useShieldedBalances, useSymbols } from "@/components/AppState";
import { useSettings } from "@/components/settings/Settings";
import { IconClock, IconFlip, IconSettings, IconShield, IconStocks, IconZap } from "@/components/ui/icons";
import { Card, Notice, Row, Segmented, Skeleton, StatusDot, TabPanel, Tag, TokenSelect } from "@/components/ui/primitives";
import { useWalletModal } from "@/components/wallet/WalletModal";
import { useGlider, usePresence } from "@/hooks/useMotion";
import { pulse } from "@/lib/motion";

const SLIPPAGE_PRESETS = [10, 50, 100] as const;

type OrderType = "swap" | "twap" | "limit";

function ComingSoon({ icon, title, body, onBack }: { icon: React.ReactNode; title: string; body: string; onBack: () => void }) {
  const { t } = useSettings();
  return (
    <div className="card-inset flex flex-col items-center gap-3 py-8 text-center">
      <span className="icon-tile h-11 w-11">{icon}</span>
      <div className="flex flex-col items-center gap-1.5">
        <h3 className="text-base font-semibold">{title}</h3>
        <Tag>{t("common.notInBuild")}</Tag>
      </div>
      <p className="max-w-sm text-sm text-lavender">{body}</p>
      <button type="button" className="btn-secondary mt-1" onClick={onBack}>
        {t("swap.backToSwap")}
      </button>
    </div>
  );
}

export function SwapCard({ className = "" }: { className?: string }) {
  const { wallet, pool, shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const sym = useSymbols();
  const balances = useShieldedBalances();
  const ps = pool.state;
  const { openWallet } = useWalletModal();

  const orderTypes: readonly { value: OrderType; label: string; soon: boolean; subtitle: string }[] = [
    { value: "swap", label: t("swap.swap"), soon: false, subtitle: t("swap.swapSub") },
    { value: "twap", label: "TWAP", soon: true, subtitle: t("swap.twapSub") },
    { value: "limit", label: "Limit", soon: true, subtitle: t("swap.limitSub") },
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
  const unlocked = w.phase === "ready" || w.phase === "syncing";
  const other: 0 | 1 = dir === 0 ? 1 : 0;
  const tokenOptions = [
    { value: 0 as const, symbol: sym(0) },
    { value: 1 as const, symbol: sym(1) },
  ];
  const minOut = swapAmt && pool.quote !== undefined ? (pool.quote * (10_000n - slipBps)) / 10_000n : undefined;

  const oracle = ps?.oracle;
  const quoted = swapAmt && answered?.amount && answered.dir === dir ? answered.amount : undefined;
  const check = quoted && pool.quote !== undefined && oracle?.fresh ? compareToOracle(dir, quoted, pool.quote, oracle.price) : undefined;
  const deadlineMin = Math.round(validity / 60);
  let oracleNote: React.ReactNode = null;
  if (swapAmt && oracle && !oracle.fresh) {
    oracleNote =
      oracle.updatedAt === 0
        ? t("swap.oracleUnpublished", { min: String(deadlineMin) })
        : t("swap.oracleStale", { age: duration(oracle.age), maxAge: String(oracle.maxAge), min: String(deadlineMin) });
  } else if (check?.leaks) {
    oracleNote = t("swap.oracleLeak", { edge: edgePct(check), min: String(deadlineMin) });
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
  else if (swapper.busy) cta = { label: t("swap.ctaProving"), disabled: true };
  else if (!swapAmt) cta = { label: t("common.enterAmount"), disabled: true };
  else if (swapAmt > balances[dir]) cta = { label: t("swap.ctaInsufficient", { sym: sym(dir) }), disabled: true };
  else if (!config.automatorUrl) cta = { label: t("swap.ctaNoRelay"), disabled: true };
  else cta = { label: t("swap.ctaSubmit"), isSwap: true, onClick: () => void swapper.swap({ dir, amount: swapAmt, slippageBps: slipBps, validitySec: validity }) };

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
          <span className="num hidden text-sm text-haze sm:inline">{t("swap.fee", { fee: ps ? bpsToPct(ps.feeBps) : "0.00%" })}</span>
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

      <TabPanel idPrefix="order" value="swap" active={orderType === "swap"}>
      {settingsPanel.mounted ? (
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
          {slipBps > 100n ? (
            <Notice tone="warn">{t("swap.highSlippage", { pct: bpsToPct(slipBps) })}</Notice>
          ) : null}
        </div>
      ) : null}

      <div className="relative">
        <div className="input-well">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="font-semibold text-lavender">{t("swap.youSell")}</span>
            <span className="text-haze">
              {t("swap.shielded")}{" "}
              {unlocked && !w.wallet ? (
                <Skeleton className="inline-block h-4 w-16 align-middle" />
              ) : (
                <span className="num text-lavender">{unlocked ? fmt(balances[dir]) : "—"}</span>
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
            <span className="text-haze">{t("swap.indicativeQuote")}</span>
          </div>
          <div ref={buyRow} className="flex items-center gap-3">
            <TokenSelect value={other} options={tokenOptions} onChange={(v) => setDir(v === 0 ? 1 : 0)} ariaLabel={t("swap.assetBuy")} />
            <div className="flex h-9 min-w-0 flex-1 items-center justify-end">
              {quoting ? (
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

      <div className="mt-3 px-1">
        <Row label={t("swap.rate")}>
          {ps ? (
            <span className="num">1 {ps.symbol0} ≈ {fmt(ps.spot, 18, 6)} {ps.symbol1}</span>
          ) : poolLoading ? (
            <Skeleton className="ml-auto h-4 w-36" />
          ) : (
            "—"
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
            "—"
          )}
        </Row>
        <Row label={<span title={t("swap.execTip")}>{t("swap.execVsOracle")}</span>}>
          {(swapAmt && poolLoading) || (quoting && oracle?.fresh) ? (
            <Skeleton className="ml-auto h-4 w-14" />
          ) : check ? (
            <span className={check.leaks ? "text-blush" : ""}>{signedEdgePct(check)}</span>
          ) : (
            "—"
          )}
        </Row>
        <Row label={t("swap.minReceived")}>
          <span className="num">{minOut !== undefined ? `${fmt(minOut)} ${sym(other)}` : "—"}</span>
        </Row>
        <Row label={t("swap.slippageAndValid")}>
          <span className={slipBps > 100n ? "text-blush" : ""}>{bpsToPct(slipBps)} · {Math.round(validity / 60)} {t("swap.min")}</span>
        </Row>
      </div>
      </TabPanel>

      <TabPanel idPrefix="order" value="twap" active={orderType === "twap"}>
        <ComingSoon icon={<IconClock />} title={t("swap.twapTitle")} body={t("swap.twapBody")} onBack={() => setOrderType("swap")} />
      </TabPanel>
      <TabPanel idPrefix="order" value="limit" active={orderType === "limit"}>
        <ComingSoon icon={<IconStocks />} title={t("swap.limitTitle")} body={t("swap.limitBody")} onBack={() => setOrderType("swap")} />
      </TabPanel>

      <ZkStatus />

      {orderType === "swap" ? (
        <>
          {oracleNote ? (
            <div id="swap-oracle-note" className="mt-4">
              <Notice tone="warn">{oracleNote}</Notice>
            </div>
          ) : null}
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
          <p className="mt-3 text-center text-xs leading-relaxed text-haze">{t("swap.footerNote")}</p>
        </>
      ) : null}
    </Card>
  );
}

function ZkStatus() {
  const { shielded: w, swapper } = useApp();
  const { t } = useSettings();
  const status = w.prover.status;
  const proving = swapper.busy && swapper.steps.some((s) => s.state === "active" && s.label.startsWith("Generating"));
  const elapsed = useElapsed(proving);
  const pct = status.phase === "loading" && status.total > 1 ? Math.min(100, Math.round((status.loaded / status.total) * 100)) : 0;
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

      {status.phase === "loading" ? (
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-xs text-lavender">
            <span>{status.label}</span>
            <span className="num">
              {Math.round(status.loaded / 1e5) / 10} / {Math.round(status.total / 1e5) / 10} MB
            </span>
          </div>
          <div role="progressbar" aria-label={t("swap.zkDownloading")} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="progress-track">
            {status.total > 1 ? <div className="progress-fill transition-[width] duration-300" style={{ width: `${pct}%` }} /> : <div className="progress-fill w-1/3 animate-indeterminate" />}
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
              <li key={s.id} className="flex items-baseline justify-between gap-3 text-sm">
                <span className={s.state === "error" ? "text-berry-soft" : s.state === "done" ? "text-mint" : "text-ink"}>
                  {s.state === "done" ? "✓" : s.state === "error" ? "✗" : "…"} {s.label}
                </span>
                <span className="num shrink-0 text-xs text-haze">{s.state === "active" && s.label.startsWith("Generating") ? `${elapsed} s` : s.detail ?? ""}</span>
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
