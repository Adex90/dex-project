/**
 * Following the chain while an order is open. An order settles, or is refunded, when a batch lands, and every batch
 * appends leaves to the note tree, so the pool's root moves. An unlocked wallet with an open order reads that root every
 * FOLLOW_MS (one eth_call) and rescans when it differs from the wallet's own: the closed order and its output note come
 * in, and with them the balances and the Withdraw buttons. This works without the relay: for orders it never reported,
 * after it pruned or lost them, or when this browser's RPC caught up later than the rescans that follow its report.
 *
 * A rescan can end still behind the chain (the RPC may lag the head), so the same root is retried on the next checks,
 * FOLLOW_TRIES times at most. A root still unmatched after that is an event the incremental scan missed, which another
 * incremental scan cannot fix; the wallet's chain-consistency row reports it. A new root starts the count over.
 */
export const FOLLOW_MS = 5_000;
export const FOLLOW_TRIES = 3;

/** The root the last rescans were started for, and how many there were. */
export interface FollowMark {
  root: bigint;
  tries: number;
}

/** One check: rescan or not, and the mark to keep for the next check. */
export function followStep(chainRoot: bigint, localRoot: bigint, mark: FollowMark | undefined): { rescan: boolean; mark: FollowMark | undefined } {
  if (chainRoot === localRoot) return { rescan: false, mark: undefined };
  const tries = mark?.root === chainRoot ? mark.tries : 0;
  if (tries >= FOLLOW_TRIES) return { rescan: false, mark };
  return { rescan: true, mark: { root: chainRoot, tries: tries + 1 } };
}
