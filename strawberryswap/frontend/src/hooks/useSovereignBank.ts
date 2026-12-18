"use client";

import { useCallback, useState } from "react";
import { zeroAddress, type Address } from "viem";
import { demandDepositsAbi, erc20Abi, sovereignBankAbi, timeDepositsAbi } from "@/lib/abi";
import { getWalletClient, publicClient } from "@/lib/clients";
import { config } from "@/lib/config";
import { errMsg } from "@/lib/format";
import type { PoolState } from "./useDarkPool";
import { usePolling } from "./usePolling";
import type { TxStatus } from "./useStrategyVault";

const BERRYCOIN_TESTNET: Address = "0xa2ab60cda487ca80813e1d9f18cd5547c063b077";

export interface BankTokenInfo {
  address: Address;
  symbol: string;
  walletBalance: bigint;
  demandBalance: bigint;
  demandTotal: bigint;
  timeHeldTotal: bigint;
  demandAllowance: bigint;
  timeAllowance: bigint;
}

export interface TimeDepositItem {
  id: bigint;
  token: Address;
  symbol: string;
  adapter: Address;
  principal: bigint;
  maturity: bigint;
  closed: boolean;
}

export interface BankState {
  bankAddress: Address;
  demandAddress: Address;
  timeAddress: Address;
  tokens: BankTokenInfo[];
  timeDeposits: TimeDepositItem[];
}

async function loadBank(bankAddress: Address, account: Address | undefined, pool: PoolState | undefined): Promise<BankState> {
  const [demandAddress, timeAddress] = await Promise.all([
    publicClient.readContract({ address: bankAddress, abi: sovereignBankAbi, functionName: "demand" }),
    publicClient.readContract({ address: bankAddress, abi: sovereignBankAbi, functionName: "time" }),
  ]);

  const rawAddrs: Address[] = [];
  if (pool?.token0) rawAddrs.push(pool.token0);
  if (pool?.token1) rawAddrs.push(pool.token1);
  const berryAddr = config.berry ?? (config.testnet ? BERRYCOIN_TESTNET : undefined);
  if (berryAddr) rawAddrs.push(berryAddr);

  const uniqueAddrs: Address[] = [];
  const seen = new Set<string>();
  for (const a of rawAddrs) {
    const low = a.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      uniqueAddrs.push(a);
    }
  }

  const symbolMap = new Map<string, string>();
  const tokens: BankTokenInfo[] = await Promise.all(
    uniqueAddrs.map(async (token) => {
      const [symbol, demandTotal, timeHeldTotal, walletBalance, demandBalance, demandAllowance, timeAllowance] = await Promise.all([
        publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => token.slice(0, 6)),
        publicClient.readContract({ address: demandAddress, abi: demandDepositsAbi, functionName: "totalDeposits", args: [token] }),
        publicClient.readContract({ address: timeAddress, abi: timeDepositsAbi, functionName: "heldInContract", args: [token] }),
        account ? publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }) : Promise.resolve(0n),
        account ? publicClient.readContract({ address: demandAddress, abi: demandDepositsAbi, functionName: "balanceOf", args: [token, account] }) : Promise.resolve(0n),
        account ? publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, demandAddress] }) : Promise.resolve(0n),
        account ? publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [account, timeAddress] }) : Promise.resolve(0n),
      ]);
      symbolMap.set(token.toLowerCase(), symbol);
      return { address: token, symbol, walletBalance, demandBalance, demandTotal, timeHeldTotal, demandAllowance, timeAllowance };
    }),
  );

  const timeDeposits: TimeDepositItem[] = [];
  if (account) {
    const count = await publicClient.readContract({ address: timeAddress, abi: timeDepositsAbi, functionName: "depositCount" });
    const maxScan = count > 60n ? 60n : count;
    const ids: bigint[] = [];
    for (let i = 0n; i < maxScan; i++) {
      ids.push(count - 1n - i);
    }
    const rows = await Promise.all(
      ids.map(async (id) => {
        const d = await publicClient.readContract({ address: timeAddress, abi: timeDepositsAbi, functionName: "deposits", args: [id] });
        return { id, owner: d[0], token: d[1], adapter: d[2], principal: d[3], maturity: d[4], closed: d[5] };
      }),
    );
    for (const r of rows) {
      if (r.owner.toLowerCase() === account.toLowerCase()) {
        let sym = symbolMap.get(r.token.toLowerCase());
        if (!sym) {
          sym = await publicClient.readContract({ address: r.token, abi: erc20Abi, functionName: "symbol" }).catch(() => r.token.slice(0, 6));
          symbolMap.set(r.token.toLowerCase(), sym);
        }
        timeDeposits.push({
          id: r.id,
          token: r.token,
          symbol: sym,
          adapter: r.adapter,
          principal: r.principal,
          maturity: r.maturity,
          closed: r.closed,
        });
      }
    }
  }

  return { bankAddress, demandAddress, timeAddress, tokens, timeDeposits };
}

export function useSovereignBank(account: Address | undefined, pool: PoolState | undefined) {
  const bankAddr = config.bank;
  const { data: state, error, refresh } = usePolling(() => loadBank(bankAddr!, account, pool), config.pollMs, !!bankAddr);
  const [tx, setTx] = useState<TxStatus>({ kind: "idle" });

  const run = useCallback(
    async (label: string, send: (w: NonNullable<ReturnType<typeof getWalletClient>>, a: Address) => Promise<`0x${string}`>) => {
      try {
        const wallet = getWalletClient();
        if (!wallet || !account || !bankAddr) throw new Error("Connect a wallet first");
        setTx({ kind: "pending", label });
        const hash = await send(wallet, account);
        await publicClient.waitForTransactionReceipt({ hash });
        setTx({ kind: "done", label, hash });
        await refresh();
      } catch (e) {
        setTx({ kind: "error", message: errMsg(e) });
      }
    },
    [account, bankAddr, refresh],
  );

  const depositDemand = useCallback(
    (token: Address, amount: bigint) =>
      run("demand deposit", async (w, a) => {
        if (!state) throw new Error("Bank not loaded");
        const info = state.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase());
        if (!info || info.demandAllowance < amount) {
          setTx({ kind: "pending", label: `approve ${info?.symbol ?? "token"}` });
          const h = await w.writeContract({ account: a, address: token, abi: erc20Abi, functionName: "approve", args: [state.demandAddress, amount] });
          await publicClient.waitForTransactionReceipt({ hash: h });
          setTx({ kind: "pending", label: "demand deposit" });
        }
        return w.writeContract({ account: a, address: state.demandAddress, abi: demandDepositsAbi, functionName: "deposit", args: [token, amount] });
      }),
    [run, state],
  );

  const withdrawDemand = useCallback(
    (token: Address, amount: bigint, to?: Address) =>
      run("demand withdrawal", async (w, a) => {
        if (!state) throw new Error("Bank not loaded");
        return w.writeContract({ account: a, address: state.demandAddress, abi: demandDepositsAbi, functionName: "withdraw", args: [token, amount, to ?? a] });
      }),
    [run, state],
  );

  const openTimeHold = useCallback(
    (token: Address, amount: bigint, termSeconds: bigint) =>
      run("time deposit", async (w, a) => {
        if (!state) throw new Error("Bank not loaded");
        const info = state.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase());
        if (!info || info.timeAllowance < amount) {
          setTx({ kind: "pending", label: `approve ${info?.symbol ?? "token"}` });
          const h = await w.writeContract({ account: a, address: token, abi: erc20Abi, functionName: "approve", args: [state.timeAddress, amount] });
          await publicClient.waitForTransactionReceipt({ hash: h });
          setTx({ kind: "pending", label: "time deposit" });
        }
        return w.writeContract({ account: a, address: state.timeAddress, abi: timeDepositsAbi, functionName: "open", args: [token, amount, termSeconds, zeroAddress, "0x"] });
      }),
    [run, state],
  );

  const settleTime = useCallback(
    (id: bigint, to?: Address) =>
      run("settle time deposit", async (w, a) => {
        if (!state) throw new Error("Bank not loaded");
        return w.writeContract({ account: a, address: state.timeAddress, abi: timeDepositsAbi, functionName: "settle", args: [id, to ?? a] });
      }),
    [run, state],
  );

  return { configured: !!bankAddr, state, error, refresh, tx, depositDemand, withdrawDemand, openTimeHold, settleTime };
}
