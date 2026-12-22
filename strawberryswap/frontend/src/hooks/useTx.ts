"use client";

import { useCallback, useEffect, useState } from "react";
import type { Address, Hex } from "viem";
import { getWalletClient, publicClient } from "@/lib/clients";
import { errMsg } from "@/lib/format";

/** The transaction a card is sending, as the card shows it (components/ui/TxNote.tsx). */
export type TxStatus =
  | { kind: "idle" }
  | { kind: "pending"; label: string }
  | { kind: "done"; label: string; hash: Hex }
  | { kind: "error"; message: string };

export type WalletClient = NonNullable<ReturnType<typeof getWalletClient>>;

/**
 * Sends a card's transactions from the connected wallet: confirm, wait for inclusion, then `refresh` what it changed. A
 * transaction that reverts in its block is an error, not a confirmation. `setTx` relabels the steps of a send that needs
 * more than one transaction (an approval first).
 */
export function useTx(account: Address | undefined, refresh: () => Promise<void>) {
  const [tx, setTx] = useState<TxStatus>({ kind: "idle" });
  useEffect(() => setTx({ kind: "idle" }), [account]); // the last note was about the previous account's transaction

  const run = useCallback(
    async (label: string, send: (w: WalletClient, a: Address) => Promise<Hex>) => {
      try {
        const wallet = getWalletClient();
        if (!wallet || !account) throw new Error("Connect a wallet first");
        setTx({ kind: "pending", label });
        const hash = await send(wallet, account);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`${label}: the transaction reverted (${hash})`);
        setTx({ kind: "done", label, hash });
        await refresh();
      } catch (e) {
        setTx({ kind: "error", message: errMsg(e) });
      }
    },
    [account, refresh],
  );

  return { tx, setTx, run };
}
