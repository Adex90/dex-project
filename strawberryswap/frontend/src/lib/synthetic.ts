/**
 * Synthetic markets (Stocks & RWAs): the simulated testnet index feeds and the capped payoff of a position.
 *
 * No contract in this build publishes prices for these underlyings, so the testnet runs a deterministic simulator: the
 * index at any instant is a pure function of the market and the time. Every browser shows the same index at the same
 * moment, the chart's history and its live ticks agree, and nothing is fetched. The figures are labelled "simulated"
 * wherever they appear: they are not market data and say nothing about the real NVIDIA, Apple, S&P 500, Nasdaq 100,
 * gold or oil prices.
 *
 * A position is one side of a fully collateralised pair on a capped index (the design on the Stocks & RWAs page): the
 * collateral C buys exposure at the entry index E, and the side's value is bounded to [0, 2C]. A long is worth
 * C·P/E up to an index of 2E; a short is worth C·(2 − P/E) down to 0 at 2E. One unit of exposure per C/E: no leverage.
 */

export type SynthCategory = "stock" | "etf" | "commodity";
export type Side = "long" | "short";

export interface SynthMarket {
  symbol: string;
  name: string;
  category: SynthCategory;
  /** The level the simulated index oscillates around. */
  base: number;
  /** Typical daily move, as a fraction (0.02 = 2 %). */
  vol: number;
  /** What one unit of exposure is. */
  unit: string;
}

export const SYNTH_MARKETS: readonly SynthMarket[] = [
  { symbol: "NVDA", name: "NVIDIA", category: "stock", base: 132, vol: 0.03, unit: "share" },
  { symbol: "AAPL", name: "Apple", category: "stock", base: 228, vol: 0.018, unit: "share" },
  { symbol: "SPY", name: "S&P 500 ETF", category: "etf", base: 571, vol: 0.01, unit: "share" },
  { symbol: "QQQ", name: "Nasdaq 100 ETF", category: "etf", base: 493, vol: 0.013, unit: "share" },
  { symbol: "XAU", name: "Gold", category: "commodity", base: 2_640, vol: 0.011, unit: "oz" },
  { symbol: "WTI", name: "Crude Oil", category: "commodity", base: 71, vol: 0.024, unit: "bbl" },
];

export const SYNTH_CATEGORIES: readonly { value: "all" | SynthCategory; label: string }[] = [
  { value: "all", label: "All" },
  { value: "stock", label: "Stocks" },
  { value: "etf", label: "ETFs" },
  { value: "commodity", label: "Commodities" },
];

export function synthMarket(symbol: string | undefined): SynthMarket | undefined {
  return SYNTH_MARKETS.find((m) => m.symbol === symbol);
}

/** Index precision on screen (two decimals: USD-quoted indices). */
export const INDEX_DECIMALS = 2;
/** The retail fee on synthetic positions. */
export const SYNTH_FEE_BPS = 0;
/** Simulated positions are capped per position, so a stray keystroke cannot open an absurd one. */
export const MAX_COLLATERAL = 1_000_000;

// ------------------------------------------------------------------------------------------------- the simulator

// Waves of the simulated index: period (s) and amplitude (in daily moves). Incommensurate periods, so the curve never
// visibly repeats; the sum is bounded (≈ ±3.7 daily moves), so the index stays near its base.
const WAVES: readonly (readonly [number, number])[] = [
  [86_400 * 11.3, 1.5],
  [86_400 * 3.1, 0.9],
  [3_600 * 17.7, 0.6],
  [3_600 * 5.3, 0.35],
  [3_600 * 1.4, 0.18],
  [60 * 23, 0.08],
  [60 * 4.7, 0.04],
];
const NOISE_STEP = 20; // s between noise knots
const NOISE_AMP = 0.05; // in daily moves

/** FNV-1a over the symbol: the seed of its index. */
function seedOf(symbol: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < symbol.length; i++) {
    h ^= symbol.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** A uniform value in [0, 1) for (seed, n): a 32-bit integer mix (no state, so any instant can be computed). */
function unit(seed: number, n: number): number {
  let x = (seed ^ Math.imul(n | 0, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x / 4_294_967_296;
}

/** Smooth value noise in [-1, 1]: random knots every NOISE_STEP seconds, cosine-interpolated in between. */
function noise(seed: number, tSec: number): number {
  const u = tSec / NOISE_STEP;
  const k = Math.floor(u);
  const f = u - k;
  const w = (1 - Math.cos(Math.PI * f)) / 2;
  const a = unit(seed, k) * 2 - 1;
  const b = unit(seed, k + 1) * 2 - 1;
  return a + (b - a) * w;
}

/** The simulated index of `market` at unix time `tSec` (seconds). Deterministic and continuous in time. */
export function indexPrice(market: SynthMarket, tSec: number): number {
  const seed = seedOf(market.symbol);
  let x = 0;
  for (let i = 0; i < WAVES.length; i++) {
    const [period, amp] = WAVES[i]!;
    const phase = unit(seed, 1_000_003 + i) * 2 * Math.PI;
    x += amp * Math.sin((2 * Math.PI * tSec) / period + phase);
  }
  x += NOISE_AMP * noise(seed, tSec);
  return market.base * Math.exp(market.vol * x);
}

export interface IndexPoint {
  time: number;
  price: number;
}

/**
 * The index history a chart needs at `nowSec`: 30 days every 15 minutes, the last 2 days every minute, the last 6 hours
 * every 15 seconds, and the index now. Points are exact values of the simulator, not interpolations.
 */
export function indexHistory(market: SynthMarket, nowSec: number): IndexPoint[] {
  const out: IndexPoint[] = [];
  const now = Math.floor(nowSec);
  const push = (from: number, to: number, step: number) => {
    for (let t = Math.ceil(from / step) * step; t < to; t += step) out.push({ time: t, price: indexPrice(market, t) });
  };
  const d30 = now - 30 * 86_400;
  const d2 = now - 2 * 86_400;
  const h6 = now - 6 * 3_600;
  push(d30, d2, 900);
  push(d2, h6, 60);
  push(h6, now, 15);
  out.push({ time: now, price: indexPrice(market, now) });
  return out;
}

/** The last `hours` of the index at `points` evenly spaced instants, oldest first (for sparklines). */
export function indexTrail(market: SynthMarket, nowSec: number, hours = 24, points = 48): number[] {
  const span = hours * 3_600;
  return Array.from({ length: points }, (_, i) => indexPrice(market, nowSec - span + (span * i) / (points - 1)));
}

/** Percent change of the index over the last 24 hours. */
export function change24h(market: SynthMarket, nowSec: number): number {
  const then = indexPrice(market, nowSec - 86_400);
  return ((indexPrice(market, nowSec) - then) / then) * 100;
}

// ------------------------------------------------------------------------------------------------- positions

export interface SynthPosition {
  id: string;
  symbol: string;
  side: Side;
  /** USDB collateral, as entered (a decimal string). */
  collateral: string;
  /** The index at entry. */
  entry: number;
  /** Unix seconds. */
  openedAt: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

/** What one side of the pair is worth at index `price`: bounded to [0, 2·collateral]. */
export function positionValue(side: Side, collateral: number, entry: number, price: number): number {
  if (!(entry > 0) || !(collateral >= 0) || !Number.isFinite(price)) return 0;
  const r = price / entry;
  return collateral * (side === "long" ? clamp(r, 0, 2) : clamp(2 - r, 0, 2));
}

/** The payoff bounds of a position opened now: its value range and the index range over which it moves. */
export function payoffBounds(collateral: number, entry: number) {
  return { minValue: 0, maxValue: 2 * collateral, indexLow: 0, indexCap: 2 * entry };
}

/** Units of the underlying a position tracks: collateral / entry (1×, no leverage). */
export function exposureUnits(collateral: number, entry: number): number {
  return entry > 0 ? collateral / entry : 0;
}

/** Index and USDB formatting with grouping (tabular figures come from the font). */
export function fmtIndex(x: number, decimals = INDEX_DECIMALS): string {
  return Number.isFinite(x) ? x.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : "—";
}

export function fmtSigned(x: number, decimals = 2): string {
  const s = fmtIndex(Math.abs(x), decimals);
  // Anything that rounds to zero is shown as zero, unsigned (never "+0.00").
  if (!(Math.abs(x) >= 0.5 * 10 ** -decimals)) return s;
  return x > 0 ? `+${s}` : `−${s}`;
}
