"use client";

import { useState, type InputHTMLAttributes, type KeyboardEvent, type Ref } from "react";

import { Input } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";

/** A password field with its own show/hide control, which says when Caps Lock is on. */
export function PasswordInput({
  id,
  onKeyDown,
  onKeyUp,
  onBlur,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { id: string; invalid?: boolean; ref?: Ref<HTMLInputElement> }) {
  const [shown, setShown] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  // Only a key event knows the state of the lock; autofill sends events without it.
  const read = (event: KeyboardEvent<HTMLInputElement>) => setCapsLock(event.getModifierState?.("CapsLock") ?? false);

  return (
    <>
      <div className="flex">
        <Input
          {...rest}
          id={id}
          type={shown ? "text" : "password"}
          className="min-w-0 flex-1"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            read(event);
            onKeyDown?.(event);
          }}
          onKeyUp={(event) => {
            read(event);
            onKeyUp?.(event);
          }}
          onBlur={(event) => {
            setCapsLock(false);
            onBlur?.(event);
          }}
        />
        <button
          type="button"
          onClick={() => setShown((value) => !value)}
          aria-pressed={shown}
          aria-controls={id}
          aria-label={t("auth.password.show_label")}
          className="h-10 w-20 shrink-0 border border-l-0 border-control bg-surface text-xs font-medium text-ink-2 hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
          data-testid={`${id}-toggle`}
        >
          {shown ? t("auth.password.hide") : t("auth.password.show")}
        </button>
      </div>
      {capsLock ? (
        <p role="status" className="text-xs font-medium text-warning" data-testid={`${id}-caps-lock`}>
          {t("auth.password.caps_lock")}
        </p>
      ) : null}
    </>
  );
}
