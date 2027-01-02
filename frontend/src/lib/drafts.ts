/*
 * What was typed into a form and not yet sent, kept in memory only. It lasts
 * through an idle sign-out and the sign-in that follows in the same tab, never
 * a reload, and is never written to storage: a draft holds CURPs and amounts.
 * Keys name the person, so another sign-in never sees it.
 */

const drafts = new Map<string, unknown>();

export function readDraft<T>(key: string): T | undefined {
  return drafts.get(key) as T | undefined;
}

export function keepDraft(key: string, value: unknown): void {
  drafts.set(key, value);
}

export function dropDraft(key: string): void {
  drafts.delete(key);
}

/** Signing out on purpose forgets everything typed. */
export function dropAllDrafts(): void {
  drafts.clear();
}
