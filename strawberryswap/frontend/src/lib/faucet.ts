import type { Address } from "viem";

export type TestSymbol = "tWETH" | "tUSD";

/**
 * The faucets of a testnet build. Never of any other: a build for a mainnet has the pair's real tokens under the same names
 * (scripts/env-from-manifest.mjs), and those have no faucet.
 */
export function faucetsOf(build: { testnet: boolean; faucets: Readonly<Record<TestSymbol, Address | undefined>> }): { symbol: TestSymbol; address: Address }[] {
  if (!build.testnet) return [];
  return (["tWETH", "tUSD"] as const).flatMap((symbol) => {
    const address = build.faucets[symbol];
    return address ? [{ symbol, address }] : [];
  });
}

/** A test token's faucet (contracts/src/testnet/TestToken.sol), as it stands for one account. */
export interface Faucet {
  /** What it pays at a time. */
  amount: bigint;
  /** What it has left, for everybody. */
  left: bigint;
  /** When it pays this account again, in unix seconds: 0 before its first time. */
  nextAt: number;
}

/** Whether the faucet pays at `now`, the chain's clock. It is the contract's own rule: anything else would revert. */
export function pays(f: Faucet, now: number): "yes" | "empty" | { inSeconds: number } {
  if (now < f.nextAt) return { inSeconds: f.nextAt - now };
  return f.amount > f.left ? "empty" : "yes";
}

/** "23 h", or "12 min" in the last hour. Rounded up, so it never says less than what is left. */
export function waitText(seconds: number): string {
  return seconds > 3_600 ? `${Math.ceil(seconds / 3_600)} h` : `${Math.ceil(seconds / 60)} min`;
}
