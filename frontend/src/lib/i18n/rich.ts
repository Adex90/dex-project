/*
 * A sentence whose placeholders are elements (a styled figure, a link): the
 * sentence stays one dictionary entry, so it is never half translated.
 */

import { createElement, Fragment, type ReactNode } from "react";

import { t, type MessageKey } from "./index.ts";

export function tx(key: MessageKey, params: Readonly<Record<string, ReactNode>>): ReactNode {
  return t(key)
    .split(/(\{\w+\})/)
    .map((part, i) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      return createElement(Fragment, { key: i }, name && name in params ? params[name] : part);
    });
}
