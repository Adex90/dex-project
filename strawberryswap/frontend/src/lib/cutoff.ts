/**
 * Settlement cutoffs, every 15 minutes on the UTC clock: :00, :15, :30 and :45. Unix time counts UTC seconds and an hour
 * is four quarter-hours, so the cutoffs are exactly the multiples of 900 s (and fall on a quarter-hour in every zone
 * whose offset is a whole number of quarter-hours).
 *
 * This is the schedule the orders list counts down to. The Automator in this repository closes a batch every
 * `intervalSeconds` (± `jitterSeconds`) counted from its own start, not on the quarter-hour, so the countdown is exact
 * only for a relay run on this schedule.
 */
export const CUTOFF_SEC = 900;

/** The next cutoff at or after `nowSec`, in unix seconds. A cutoff falling on this very second is the next one. */
export const nextCutoff = (nowSec: number, period = CUTOFF_SEC): number => Math.ceil(nowSec / period) * period;

/** Whole seconds until that cutoff: 0 on the cutoff itself, otherwise 1 to 899. */
export const toCutoff = (nowSec: number, period = CUTOFF_SEC): number => nextCutoff(nowSec, period) - nowSec;

/** A countdown as mm:ss ("07:42"). Minutes run past 59 instead of wrapping; anything below zero reads 00:00. */
export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Whether an order's time is over: from then on it can only be refunded. By the chain's clock (the latest block's time), which
 * is the one that counts; undefined while that is not known.
 */
export const isExpired = (order: { state: string; deadline: bigint }, chainTime: number | undefined): boolean =>
  order.state === "created" && chainTime !== undefined && order.deadline < BigInt(chainTime);

/** A unix time as a UTC clock time: "14:30 UTC". */
export const utcClock = (unixSec: number): string => `${new Date(unixSec * 1000).toISOString().slice(11, 16)} UTC`;
