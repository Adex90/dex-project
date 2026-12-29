"use client";

import { useCallback } from "react";
import type { Address } from "viem";
import { testTokenAbi } from "@/lib/abi";
import { oncePerAddress, publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { faucetsOf, type Faucet, type TestSymbol } from "@/lib/faucet";
import { usePolling } from "./usePolling";
import { useTx } from "./useTx";

export interface TestToken extends Faucet {
  symbol: TestSymbol;
  address: Address;
  /** The account's public balance. */
  balance: bigint;
}

export interface FaucetsState {
  /** The chain's clock: the timestamp of the polled block. */
  now: number;
  tokens: TestToken[];
}

export const FAUCETS = faucetsOf(config);

/** What the contract can never change. */
const terms = oncePerAddress(async (address) => {
  const read = (functionName: "faucetAmount" | "faucetCap") => publicClient.readContract({ address, abi: testTokenAbi, functionName });
  const [amount, cap] = await Promise.all([read("faucetAmount"), read("faucetCap")]);
  return { amount, cap };
});

async function loadFaucets(account: Address): Promise<FaucetsState> {
  const [block, ...tokens] = await Promise.all([
    publicClient.getBlock({ blockTag: "latest" }),
    ...FAUCETS.map(async ({ symbol, address }): Promise<TestToken> => {
      const token = { address, abi: testTokenAbi } as const;
      const [{ amount, cap }, minted, nextAt, balance] = await Promise.all([
        terms(address),
        publicClient.readContract({ ...token, functionName: "faucetMinted" }),
        publicClient.readContract({ ...token, functionName: "nextFaucetAt", args: [account] }),
        publicClient.readContract({ ...token, functionName: "balanceOf", args: [account] }),
      ]);
      return { symbol, address, amount, left: cap - minted, nextAt: Number(nextAt), balance };
    }),
  ]);
  return { now: Number(block.timestamp), tokens };
}

/** The test tokens that the connected account can get for free, once a day each. `state` is undefined while it loads. */
export function useFaucets(account: Address | undefined) {
  const configured = FAUCETS.length > 0;
  const { data: state, error, refresh } = usePolling(() => loadFaucets(account!), 5 * config.pollMs, configured && !!account, account);
  const { tx, run } = useTx(account, refresh);

  const take = useCallback(
    (address: Address, label: string) => run(label, (w, a) => w.writeContract({ account: a, address, abi: testTokenAbi, functionName: "faucet" })),
    [run],
  );

  return { configured, state, error, tx, take };
}
