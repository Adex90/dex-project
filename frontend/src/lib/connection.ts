/*
 * What stands between the app and its server right now, as the last answers
 * showed: no network, too many requests, or a server that does not answer
 * (restart, maintenance). The banner says it once, whatever page is open
 * (components/layout/connection-banner.tsx); the next good answer clears it.
 */

export type Trouble = "offline" | "limited" | "unavailable";

let current: Trouble | null = null;
const listeners = new Set<() => void>();

export function connectionTrouble(): Trouble | null {
  return current;
}

export function onConnectionChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setConnectionTrouble(next: Trouble | null): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/**
 * What one answer says about the connection: a trouble, null when the server
 * plainly answered, or undefined when it says nothing either way. A 503 the
 * API itself explains (the market is closed, gold is not trading) is an
 * answer, not maintenance.
 */
export function troubleOf(status: number, explained: boolean, online: boolean): Trouble | null | undefined {
  if (status === 0) return online ? "unavailable" : "offline";
  if (status === 429) return "limited";
  if (status === 502 || status === 503 || status === 504) return explained ? null : "unavailable";
  if (status >= 500) return undefined;
  return null;
}
