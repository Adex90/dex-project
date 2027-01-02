/**
 * New rows of a polled queue wait to be asked for, so nothing slides in under
 * what an operator is reading. Rows already shown keep updating and leaving as
 * the server says.
 */

/** `rows` split into those already shown and the new ones; with nothing shown yet, or nothing left on screen, all show. */
export function splitHeld<R>(rows: readonly R[], shown: ReadonlySet<string> | null, id: (row: R) => string): { visible: R[]; held: R[] } {
  if (shown === null) return { visible: [...rows], held: [] };
  const visible = rows.filter((row) => shown.has(id(row)));
  if (visible.length === 0) return { visible: [...rows], held: [] };
  return { visible, held: rows.filter((row) => !shown.has(id(row))) };
}
