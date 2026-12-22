"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Polls an async loader: at once, then every `intervalMs` while the tab is visible, unless a load is still running.
 * `refresh` loads now, and only the newest load counts: a slow one never overwrites what was asked for after it.
 * `key` names what the data is about (an account, say): when it changes, the old data is gone and the new is loaded.
 */
export function usePolling<T>(load: () => Promise<T>, intervalMs: number, enabled = true, key?: string) {
  const [result, setResult] = useState<{ key: string | undefined; data: T }>();
  const [error, setError] = useState<string>();
  const now = useRef({ load, key });
  now.current = { load, key };
  const started = useRef(0);
  const finished = useRef(0);

  const refresh = useCallback(async () => {
    const turn = ++started.current;
    const about = now.current;
    try {
      const data = await about.load();
      if (turn !== started.current) return;
      setResult({ key: about.key, data });
      setError(undefined);
    } catch (e) {
      if (turn !== started.current) return;
      const m = (e as { shortMessage?: string } | undefined)?.shortMessage ?? (e instanceof Error ? e.message : "load failed");
      setError(m.split("\n")[0]!.slice(0, 140)); // one short line: raw RPC dumps are noise in a trading UI
    } finally {
      if (turn === started.current) finished.current = turn;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const t = setInterval(() => {
      if (document.visibilityState === "visible" && finished.current === started.current) void refresh();
    }, intervalMs);
    return () => clearInterval(t);
  }, [enabled, intervalMs, key, refresh]);

  return { data: result && result.key === key ? result.data : undefined, error, refresh };
}
