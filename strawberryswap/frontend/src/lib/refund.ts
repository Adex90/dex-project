import type { BatchCall } from "../zk/batch";
import type { IntentView } from "../zk/engine";
import { isExpired } from "./cutoff";

/** What taking orders back needs from the wallet and the chain (hooks/usePrivateSwap). */
export interface RefundPort {
  /** The wallet's orders, after reading the chain up to now. */
  sync(): Promise<IntentView[]>;
  /** The latest block's time. */
  now(): Promise<bigint>;
  /** Proves a batch with the orders that have expired by then, but for those in `closed`. Undefined if there is none. */
  prove(now: bigint, closed: bigint[]): Promise<{ batch: BatchCall; orders: bigint[] } | undefined>;
  /** Which of these the pool has spent already. */
  spent(nullifiers: bigint[]): Promise<bigint[]>;
  /** Sends the batch and waits until it is on the chain. */
  send(batch: BatchCall): Promise<void>;
}

/**
 * Takes back every expired order, in as many batches as it needs. A relay may close one of them while its batch is proven, and
 * the pool then refuses the whole batch: so the pool is asked before anything is sent, and the others go without that one.
 * Every round sends a batch or leaves an order out, so it ends. Returns how many orders the pool has closed without this wallet
 * finding what came of them.
 */
export async function takeBack(port: RefundPort): Promise<number> {
  const closed: bigint[] = [];
  for (;;) {
    const orders = await port.sync();
    const now = await port.now();
    const due = orders.filter((o) => isExpired(o, Number(now)));
    if (due.every((o) => closed.includes(o.commitment))) return due.length;
    const bundle = await port.prove(now, closed);
    if (!bundle) return 0;
    const nullifiers = bundle.batch.nullifiers.map(BigInt);
    const spent = await port.spent(nullifiers);
    if (spent.length === 0) await port.send(bundle.batch);
    else closed.push(...bundle.orders.filter((_, i) => spent.includes(nullifiers[i] as bigint)));
  }
}
