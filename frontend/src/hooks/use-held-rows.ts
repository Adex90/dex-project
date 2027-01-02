"use client";

import { useMemo, useState } from "react";

import { splitHeld } from "@/lib/held-rows";

/**
 * One queue's rows with the new ones held back until `show()` (lib/held-rows.ts).
 * `view` names the server-side filter the rows answer: when it changes nothing
 * is held, neither from the old list nor from the first answer of the new one.
 */
export function useHeldRows<R>(
  rows: R[] | null,
  id: (row: R) => string,
  view = "",
): { visible: R[] | null; held: number; show: () => void; release: () => void } {
  const [memo, setMemo] = useState<{ view: string; shown: ReadonlySet<string> | null; previous: R[] | null }>({
    view,
    shown: null,
    previous: null,
  });
  if (memo.view !== view) setMemo({ view, shown: null, previous: rows });
  // Just after a change of view, the list on hand is still the old filter's.
  const outdated = memo.previous !== null && rows === memo.previous;
  const split = useMemo(
    () => (rows === null ? null : splitHeld(rows, outdated ? null : memo.shown, id)),
    [rows, outdated, memo.shown, id],
  );
  // What is on screen is what has been seen: remembered during the render that shows it.
  if (split && !outdated && memo.view === view && (memo.shown === null || split.visible.some((row) => !memo.shown!.has(id(row))))) {
    setMemo({ view, shown: new Set(split.visible.map(id)), previous: null });
  }
  return {
    visible: split?.visible ?? null,
    held: split?.held.length ?? 0,
    show: () => setMemo({ view, shown: rows === null ? null : new Set(rows.map(id)), previous: null }),
    /** After the person's own addition: the next answer is shown whole. */
    release: () => setMemo({ view, shown: null, previous: rows }),
  };
}
