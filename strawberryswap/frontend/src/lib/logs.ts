import type { AbiEvent, Address, GetLogsReturnType } from "viem";
import { oneTryClient, publicClient } from "./clients";
import { config } from "./config";

/** A node that refuses even this many blocks is not refusing the range. */
const MIN_STEP = 2_000n;
const TRIES = 5;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Every log of one event of one contract in the blocks [from, to], in chain order. `onLogs` gets them a range at a time,
 * with the last block read so far: if a later range fails, what came before is complete and the scan can resume there.
 *
 * The first request asks for all of it. With a filter this narrow, a node that does not cap the range answers millions
 * of blocks as fast as one, where asking `logChunk` blocks at a time took the Options page over a hundred requests. A
 * node that refuses is asked for `logChunk` blocks at a time, and for half as many each time it refuses again.
 */
export async function scanLogs<const E extends AbiEvent>(
  address: Address,
  event: E,
  from: bigint,
  to: bigint,
  onLogs: (logs: GetLogsReturnType<E>, scannedTo: bigint) => void,
): Promise<void> {
  if (to - from >= config.logChunk) {
    const all = await oneTryClient.getLogs({ address, event, fromBlock: from, toBlock: to }).catch(() => undefined);
    if (all) return onLogs(all, to);
  }
  let step = config.logChunk;
  let failures = 0;
  for (let next = from; next <= to; ) {
    const end = next + step - 1n < to ? next + step - 1n : to;
    let logs: GetLogsReturnType<E>;
    try {
      logs = await publicClient.getLogs({ address, event, fromBlock: next, toBlock: end });
    } catch (e) {
      if (step > MIN_STEP) step /= 2n;
      else if (++failures === TRIES) throw e;
      else await sleep(200 * 2 ** failures);
      continue;
    }
    failures = 0;
    onLogs(logs, end);
    next = end + 1n;
    if (next <= to) await sleep(60);
  }
}
