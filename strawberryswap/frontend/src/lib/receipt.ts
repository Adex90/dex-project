import type { Hex, PublicClient, ReplacementReason, TransactionReceipt } from "viem";

/**
 * Waits until a sent transaction is in a block and did what it was sent for, and throws if it did not. viem's own wait
 * does not tell: it also returns for a transaction that reverted, and for one that the user cancelled or replaced in the
 * wallet, with the receipt of the other one. Raising the fee ("repriced") sends the same transaction under a new hash,
 * which is the one in the receipt.
 */
export async function confirmed(client: Pick<PublicClient, "waitForTransactionReceipt">, hash: Hex, label?: string): Promise<TransactionReceipt> {
  let replaced: ReplacementReason | undefined;
  const receipt = await client.waitForTransactionReceipt({ hash, onReplaced: (r) => (replaced = r.reason) });
  const failure =
    replaced === "cancelled" ? "was cancelled in the wallet"
    : replaced === "replaced" ? "was replaced by another one in the wallet"
    : receipt.status !== "success" ? "reverted"
    : undefined;
  if (failure) throw new Error(`${label ? `${label}: ` : ""}the transaction ${failure} (${receipt.transactionHash})`);
  return receipt;
}
