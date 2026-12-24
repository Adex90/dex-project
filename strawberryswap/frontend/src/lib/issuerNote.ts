import type { Address } from "viem";

/**
 * Tokens that their issuer can take from whoever holds them, this pool included, and what a form says before somebody comes
 * to hold one here (docs/FAIRLAUNCH_SPEC.md, 4.3). By chain and address: the address is the pool's own, read from the
 * chain, so no build can forget it, and a test token called DAI does not get it.
 */
const NOTES = {
  "42161:0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": "issuer.dai", // DAI on Arbitrum One, and Sky's votes
} as const;

export function issuerNote(chainId: number, token: Address | undefined): (typeof NOTES)[keyof typeof NOTES] | undefined {
  const key = `${chainId}:${token?.toLowerCase()}`;
  return key in NOTES ? NOTES[key as keyof typeof NOTES] : undefined;
}
