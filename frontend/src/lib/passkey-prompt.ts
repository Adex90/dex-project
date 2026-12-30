/**
 * Opening the browser's passkey prompt from a tap (risk 49).
 *
 * Safari only opens it as the direct result of a tap or a key press: a request
 * to the server in between can spend that permission, and the prompt is then
 * refused at once, with the same error as when the person cancels. So:
 *
 * - `CeremonyStore` keeps the server's options ready before the tap, for up to
 *   four of their five minutes, and until they are used: trying again after a
 *   cancelled prompt needs no request either.
 * - With them ready, the tap opens the prompt directly. Otherwise they are
 *   fetched first and the prompt is tried; if the browser wants a new tap
 *   (`PasskeyTapNeeded`), the options stay ready and the next one works.
 * - One prompt at a time: a second one makes browsers fail the first.
 *
 * Relative `.ts` imports, so `node --test` runs it.
 */

import type { Ceremony } from "../types/passkeys.ts";
import { t } from "./i18n/index.ts";

/** How long options are offered for: the server ends a ceremony after five minutes. */
export const CEREMONY_FRESH_MS = 4 * 60_000;
/** Nobody dismisses a prompt this fast: a refusal within it is the browser's. */
const INSTANT_REFUSAL_MS = 400;

/** The browser wants another tap before it opens the prompt; everything is ready for it. */
export class PasskeyTapNeeded extends Error {
  constructor() {
    super(t("security.tap_once_more_to_open_your"));
    this.name = "PasskeyTapNeeded";
  }
}

/** A passkey prompt is already open. */
export class PasskeyPromptOpen extends Error {
  constructor() {
    super(t("security.your_device_is_already_asking_for"));
    this.name = "PasskeyPromptOpen";
  }
}

export class CeremonyStore<Options> {
  readonly #fetch: () => Promise<Ceremony<Options>>;
  readonly #now: () => number;
  #held: { ceremony: Ceremony<Options>; until: number } | null = null;
  #loading: Promise<Ceremony<Options>> | null = null;

  constructor(fetch: () => Promise<Ceremony<Options>>, now: () => number = Date.now) {
    this.#fetch = fetch;
    this.#now = now;
  }

  /** The options to use in this very tap, if they are here and still good. */
  ready(): Ceremony<Options> | null {
    // Timed from their arrival: this device's clock need not agree with the server's.
    return this.#held && this.#held.until > this.#now() ? this.#held.ceremony : null;
  }

  /** The options, asking the server if needed (once, however many callers wait). */
  load(): Promise<Ceremony<Options>> {
    const ready = this.ready();
    if (ready) return Promise.resolve(ready);
    this.#loading ??= this.#fetch()
      .then((ceremony) => {
        this.#held = { ceremony, until: this.#now() + CEREMONY_FRESH_MS };
        return ceremony;
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }

  /** Gets them ready ahead of the tap. A failure is not shown: the tap asks again and says why. */
  warm(): void {
    void this.load().catch(() => undefined);
  }

  /** The device answered them: the server takes each one once. */
  spend(): void {
    this.#held = null;
  }
}

/** Whether the page may open a prompt now; null when the browser doesn't say. */
function tapIsRecent(): boolean | null {
  const activation = typeof navigator === "undefined" ? undefined : navigator.userActivation;
  return activation ? activation.isActive : null;
}

let current: AbortController | null = null;

/** Closes the prompt that is open, if any (its screen went away). */
export function closePasskeyPrompt(): void {
  current?.abort();
}

/**
 * Opens the prompt with the options in `store`. Call it straight from the
 * event handler, with nothing awaited before: with the options ready, `ask`
 * (`navigator.credentials.get` or `.create`) runs before this returns.
 */
export async function promptPasskey<Options, Answer>(
  store: CeremonyStore<Options>,
  ask: (options: Options, signal: AbortSignal) => Promise<Answer | null>,
  env: { recent?: () => boolean | null; now?: () => number } = {},
): Promise<{ ceremonyId: string; answer: Answer }> {
  const { recent = tapIsRecent, now = Date.now } = env;
  const ready = store.ready();
  // Getting the options may itself open a prompt (adding a passkey first
  // confirms it's you with another one), so this one is not open yet.
  const ceremony = ready ?? (await store.load());
  if (current) throw new PasskeyPromptOpen();
  if (!ready && recent() === false) throw new PasskeyTapNeeded();
  const controller = new AbortController();
  current = controller;
  try {
    const opened = now();
    let answer: Answer | null;
    try {
      answer = await ask(ceremony.options, controller.signal);
    } catch (error) {
      const refused = (error as { name?: unknown } | null)?.name === "NotAllowedError";
      if (!ready && refused && now() - opened < INSTANT_REFUSAL_MS) throw new PasskeyTapNeeded();
      throw error;
    }
    if (!answer) throw new DOMException(t("security.no_passkey_was_chosen"), "NotAllowedError");
    store.spend();
    return { ceremonyId: ceremony.ceremonyId, answer };
  } finally {
    current = null;
  }
}
