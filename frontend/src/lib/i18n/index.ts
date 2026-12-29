/*
 * The app's dictionary. es-MX is the default: an entry with `es` shows it, an
 * entry without it falls back to English. Entries that carry regulated wording
 * (vault, custody, trust, IFPE, SOFOM, deposit, savings, credit, yield) have
 * no `es` on purpose and a [LEGAL_REVIEW] comment: their Spanish is for legal
 * to approve (art. 105 LIC, risk 70), not for us to write.
 */

import { AGREEMENTS } from "./agreements.ts";
import { ERRORS } from "./errors.ts";
import { SHELL } from "./shell.ts";
import { AUTH } from "./auth.ts";
import { DASHBOARD } from "./dashboard.ts";
import { ACCOUNT } from "./account.ts";

export interface Message {
  en: string;
  es?: string;
}

export const CATALOG = { ...SHELL, ...AUTH, ...DASHBOARD, ...ACCOUNT, ...ERRORS, ...AGREEMENTS } satisfies Record<string, Message>;

export type MessageKey = keyof typeof CATALOG;

/** The message for `key`, with each `{name}` replaced by `params.name`. */
export function t(key: MessageKey, params?: Readonly<Record<string, string | number>>): string {
  const message: Message = CATALOG[key];
  const text = message.es ?? message.en;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

export function isMessageKey(key: string): key is MessageKey {
  return Object.hasOwn(CATALOG, key);
}
