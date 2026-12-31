/*
 * The app's dictionary. es-MX is the default: an entry with `es` shows it, an
 * entry without it falls back to English. Entries that carry regulated wording
 * (vault, custody, trust, IFPE, SOFOM, deposit, savings, credit, yield) have
 * no `es` on purpose and a [LEGAL_REVIEW] comment: their Spanish is for legal
 * to approve (art. 105 LIC, risk 70), not for us to write.
 * An entry that names a prototype module says it without the module in `routeA`.
 */

import { MODULOS_PROTOTIPO } from "../config.ts";
import { AGREEMENTS } from "./agreements.ts";
import { ERRORS } from "./errors.ts";
import { SHELL } from "./shell.ts";
import { AUTH } from "./auth.ts";
import { DASHBOARD } from "./dashboard.ts";
import { ACCOUNT } from "./account.ts";
import { SECURITY } from "./security.ts";
import { INBOX } from "./inbox.ts";
import { VERIFY } from "./verify.ts";
import { ACCEPT } from "./accept.ts";
import { AML } from "./aml.ts";
import { OPS } from "./ops.ts";
import { OWNERS } from "./owners.ts";
import { STEPUP } from "./stepup.ts";
import { GOLD } from "./gold.ts";
import { RESERVE } from "./reserve.ts";
import { TRANSFERS } from "./transfers.ts";
import { DOCUMENTS } from "./documents.ts";
import { TAXES } from "./taxes.ts";
import { TREASURY } from "./treasury.ts";
import { BENEFICIARIES } from "./beneficiaries.ts";
import { UI } from "./ui.ts";
import { KYC } from "./kyc.ts";
import { PUBLIC } from "./public.ts";
import { FX } from "./fx.ts";

export interface Message {
  en: string;
  es?: string;
  /**
   * The message without the prototype modules (lib/config.ts): the same text
   * minus what they add. Only for entries that name them.
   */
  routeA?: { en: string; es?: string };
}

export const CATALOG = { ...SHELL, ...AUTH, ...DASHBOARD, ...ACCOUNT, ...ERRORS, ...AGREEMENTS, ...STEPUP, ...GOLD, ...RESERVE, ...TRANSFERS, ...DOCUMENTS, ...TAXES, ...TREASURY, ...BENEFICIARIES, ...UI, ...KYC, ...OWNERS, ...SECURITY, ...INBOX, ...VERIFY, ...ACCEPT, ...AML, ...OPS, ...PUBLIC, ...FX } satisfies Record<string, Message>;

export type MessageKey = keyof typeof CATALOG;

/** The message for `key`, with each `{name}` replaced by `params.name`. */
export function t(key: MessageKey, params?: Readonly<Record<string, string | number>>): string {
  const message: Message = CATALOG[key];
  const shown = MODULOS_PROTOTIPO ? message : (message.routeA ?? message);
  const text = shown.es ?? shown.en;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

export function isMessageKey(key: string): key is MessageKey {
  return Object.hasOwn(CATALOG, key);
}
