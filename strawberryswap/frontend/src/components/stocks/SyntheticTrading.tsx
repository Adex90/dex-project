"use client";

import { useRef, useState } from "react";
import { formatUnits } from "viem";
import { SimulatedTag } from "@/components/markets/MarketStrip";
import { IconInfo, IconStocks, IconWallet } from "@/components/ui/icons";
import { Flash, TransientNote } from "@/components/ui/motion";
import { Card, CardHeader, Notice, Row, Segmented, Skeleton, SurfaceNote, Tag, TokenIcon } from "@/components/ui/primitives";
import { useListPresence } from "@/hooks/useMotion";
import { pulse } from "@/lib/motion";
import { parseAmount } from "@/lib/format";
import {
  exposureUnits,
  fmtIndex,
  fmtSigned,
  indexPrice,
  MAX_COLLATERAL,
  payoffBounds,
  positionValue,
  SYNTH_FEE_BPS,
  synthMarket,
  type Side,
  type SynthMarket,
  type SynthPosition,
} from "@/lib/synthetic";

const COLLATERAL = "USDB";
const SIDES: readonly { value: Side; label: string }[] = [
  { value: "long", label: "Long" },
  { value: "short", label: "Short" },
];
const QUICK_AMOUNTS = [100, 500, 1_000, 5_000] as const;
const SIDE_HINT: Record<Side, string> = {
  long: "Bullish: gains when the index rises.",
  short: "Bearish: gains when the index falls.",
};

/**
 * Synthetic Position Card: long or short a simulated index with USDB collateral. Everything a position commits to is
 * shown before it opens: the oracle index, the retail fee, the size, and the capped payoff (a side is worth between 0
 * and twice its collateral). Execution is simulated: no synthetic-market contract is deployed in this build.
 */
export function PositionCard({
  market,
  now,
  account,
  onConnect,
  onOpen,
  className = "",
}: {
  market: SynthMarket;
  now: number | undefined;
  account: string | undefined;
  onConnect: () => void;
  onOpen: (p: { symbol: string; side: Side; collateral: string; entry: number }) => SynthPosition | undefined;
  className?: string;
}) {
  const [side, setSide] = useState<Side>("long");
  const [amount, setAmount] = useState("");
  const [opened, setOpened] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  const amt = parseAmount(amount);
  const collateral = amt === undefined ? undefined : Number(formatUnits(amt, 18));
  const price = now === undefined ? undefined : indexPrice(market, now);
  const typed = amount.trim() !== "";
  const tooBig = collateral !== undefined && collateral > MAX_COLLATERAL;
  const bounds = collateral !== undefined && price !== undefined ? payoffBounds(collateral, price) : undefined;
  const units = collateral !== undefined && price !== undefined ? exposureUnits(collateral, price) : undefined;

  let cta: { label: string; onClick?: () => void };
  if (!account) cta = { label: "Connect Wallet", onClick: onConnect };
  else if (price === undefined) cta = { label: "Loading the index…" };
  else if (!typed) cta = { label: "Enter an amount" };
  else if (amt === undefined || amt <= 0n || !collateral || collateral <= 0) cta = { label: "Enter a valid amount" };
  else if (tooBig) cta = { label: `At most ${fmtIndex(MAX_COLLATERAL, 0)} ${COLLATERAL} per position` };
  else
    cta = {
      label: side === "long" ? "Buy Long" : "Buy Short",
      onClick: () => {
        const p = onOpen({ symbol: market.symbol, side, collateral: amount.trim(), entry: price });
        if (!p) return;
        setOpened(`${side === "long" ? "Long" : "Short"} ${market.symbol} opened: ${fmtIndex(collateral!)} ${COLLATERAL} at ${fmtIndex(price)} (simulated).`);
        setAmount("");
      },
    };

  return (
    <Card className={className} aria-labelledby="position-title">
      <CardHeader
        icon={<IconStocks />}
        title={<span id="position-title">Synthetic position</span>}
        subtitle={`${market.symbol} · ${market.name}`}
        right={<SimulatedTag />}
      />

      <Segmented label="Position side" value={side} onChange={(v) => setSide(v)} options={SIDES} className="w-full [&>button]:flex-1" />
      <p className="mt-2 px-1 text-xs text-haze">{SIDE_HINT[side]}</p>

      <div className="input-well mt-3">
        <div className="mb-2 flex items-center justify-between text-sm">
          <span className="font-semibold text-lavender">Collateral</span>
          <span className="text-haze">fully collateralised · 1×</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="flex shrink-0 items-center gap-2 rounded-xl border border-line bg-plum-800 py-1.5 pl-1.5 pr-3 font-semibold">
            <TokenIcon symbol={COLLATERAL} size={26} />
            {COLLATERAL}
          </span>
          <input
            ref={input}
            className="field text-right"
            inputMode="decimal"
            placeholder="0.0"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setOpened(undefined);
            }}
            aria-label={`Collateral in ${COLLATERAL}`}
          />
        </div>
        <div role="group" aria-label="Quick amounts" className="mt-3 flex flex-wrap gap-1.5">
          {QUICK_AMOUNTS.map((q) => (
            <button
              key={q}
              type="button"
              className="chip num !h-7 !px-2.5 text-xs"
              onClick={() => {
                setAmount(String(q));
                setOpened(undefined);
                pulse(input.current);
              }}
            >
              {q.toLocaleString("en-US")}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-3 px-1">
        <Row label="Index price">
          {price === undefined ? <Skeleton className="ml-auto h-4 w-24" /> : <span>{fmtIndex(price)} <span className="text-haze">simulated</span></span>}
        </Row>
        <Row label="Retail fee">{(SYNTH_FEE_BPS / 100).toFixed(2)}%</Row>
        <Row label="Position size">{units !== undefined ? `≈ ${units.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${market.symbol}` : "—"}</Row>
        <Row label="Payoff bounds">{bounds ? `${fmtIndex(bounds.minValue)} – ${fmtIndex(bounds.maxValue)} ${COLLATERAL}` : "0 – 2× collateral"}</Row>
        <Row label={side === "long" ? "Gain capped at index" : "Value is 0 at index"}>
          {price === undefined ? <Skeleton className="ml-auto h-4 w-20" /> : fmtIndex(payoffBounds(0, price).indexCap)}
        </Row>
      </div>

      <button type="button" className="btn-primary mt-4 w-full rounded-xl py-3.5 text-base" disabled={!cta.onClick} onClick={cta.onClick}>
        {!account ? <IconWallet className="h-5 w-5" /> : null}
        {cta.label}
      </button>
      <TransientNote message={opened} onClear={() => setOpened(undefined)} className="pt-3" />
      <SurfaceNote icon={<IconInfo />} className="mt-3">
        Simulated execution: no synthetic-market contract is deployed in this build, so the position is recorded in this browser and no funds move.
      </SurfaceNote>
    </Card>
  );
}

/** Open synthetic positions, valued live at the simulated index, each closable. */
export function PositionsCard({
  positions,
  now,
  account,
  persisted,
  onClose,
  className = "",
}: {
  positions: SynthPosition[];
  now: number | undefined;
  account: string | undefined;
  persisted: boolean;
  onClose: (id: string) => SynthPosition | undefined;
  className?: string;
}) {
  const [closed, setClosed] = useState<string>();
  const rows = useListPresence(positions, (p) => p.id);
  const close = (p: SynthPosition, value: number | undefined) => {
    const c = Number(p.collateral);
    onClose(p.id);
    setClosed(
      value === undefined
        ? `${p.side === "long" ? "Long" : "Short"} ${p.symbol} closed (simulated).`
        : `${p.side === "long" ? "Long" : "Short"} ${p.symbol} closed: ${fmtSigned(value - c)} ${COLLATERAL} (simulated).`,
    );
  };

  return (
    <Card className={className} aria-labelledby="positions-title">
      <CardHeader
        title={<span id="positions-title">Open positions</span>}
        subtitle="Valued live at the simulated index"
        right={positions.length ? <Tag>{positions.length}</Tag> : undefined}
      />
      <TransientNote message={closed} onClear={() => setClosed(undefined)} className="pb-3" />
      {!persisted ? <Notice tone="warn" className="mb-3">This browser blocks storage: these positions last until the page is reloaded.</Notice> : null}

      {!account ? (
        <p className="card-inset text-sm text-lavender">Connect a wallet to open and see synthetic positions.</p>
      ) : rows.length === 0 ? (
        <p className="card-inset text-sm text-lavender">No open positions. A position you open above appears here, valued at the index as it moves.</p>
      ) : (
        <ul>
          <li aria-hidden className="mb-2 hidden grid-cols-[1.3fr_1fr_1.3fr_1fr_1.1fr_auto] gap-3 px-4 text-[11px] font-medium uppercase tracking-[0.08em] text-haze md:grid">
            <span>Market</span>
            <span className="text-right">Collateral</span>
            <span className="text-right">Entry → index</span>
            <span className="text-right">Value</span>
            <span className="text-right">P&amp;L</span>
            <span className="w-[4.5rem]" />
          </li>
          {rows.map(({ key, item: p, state }) => {
            const m = synthMarket(p.symbol);
            const c = Number(p.collateral);
            const price = m && now !== undefined ? indexPrice(m, now) : undefined;
            const value = price === undefined ? undefined : positionValue(p.side, c, p.entry, price);
            const pnl = value === undefined ? undefined : value - c;
            const pct = pnl === undefined || c <= 0 ? undefined : (pnl / c) * 100;
            const tone = pnl === undefined || Math.abs(pnl) < 0.005 ? "text-lavender" : pnl > 0 ? "text-mint" : "text-berry-soft";
            return (
              <li key={key} className="collapse-y" data-state={state}>
                <div>
                  <div className="pb-2">
              <div className="card-inset grid grid-cols-2 items-center gap-x-3 gap-y-2 text-sm md:grid-cols-[1.3fr_1fr_1.3fr_1fr_1.1fr_auto]">
                <span className="col-span-2 flex min-w-0 items-center gap-2 md:col-span-1">
                  <TokenIcon symbol={p.symbol} size={24} />
                  <span className="font-semibold">{p.symbol}</span>
                  <Tag tone={p.side === "long" ? "mint" : "berry"}>{p.side === "long" ? "Long" : "Short"}</Tag>
                </span>
                <span className="num md:text-right">
                  <span className="text-xs text-haze md:hidden">Collateral </span>
                  {fmtIndex(c)}
                </span>
                <span className="num col-span-2 flex items-center justify-between md:col-span-1 md:block md:text-right">
                  <span className="text-xs text-haze md:hidden">Entry → index</span>
                  <span>{fmtIndex(p.entry)} → {price === undefined ? <Skeleton className="inline-block h-4 w-14 align-middle" /> : fmtIndex(price)}</span>
                </span>
                <span className="num md:text-right">
                  <span className="text-xs text-haze md:hidden">Value </span>
                  {value === undefined ? <Skeleton className="inline-block h-4 w-16 align-middle" /> : <Flash value={value}>{fmtIndex(value)}</Flash>}
                </span>
                <span className={`num text-right font-medium ${tone}`}>
                  <span className="text-xs font-normal text-haze md:hidden">P&amp;L </span>
                  {pnl === undefined ? <Skeleton className="ml-auto inline-block h-4 w-20 align-middle" /> : <Flash value={pnl}>{`${fmtSigned(pnl)} (${fmtSigned(pct ?? 0)}%)`}</Flash>}
                </span>
                <button
                  type="button"
                  className="btn-secondary col-span-2 !py-1.5 md:col-span-1 md:w-[4.5rem]"
                  disabled={state === "closed"}
                  onClick={() => close(p, value)}
                  aria-label={`Close ${p.side} ${p.symbol}`}
                >
                  Close
                </button>
              </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
