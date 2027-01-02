"use client";

import { useEffect, useId, useRef } from "react";

import { Button } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";
import { formatMexicoCity } from "@/lib/time";

/** The warning before an idle sign-out (hooks/use-idle-sign-out.ts): a modal, answered or left to run out. */
export function IdleWarning({ endsAt, onStay, onSignOut }: { endsAt: number; onStay: () => void; onSignOut: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Above any drawer already open: showModal stacks on top of it.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onStay();
      }}
      className="m-auto w-full max-w-sm border border-border bg-surface p-5 text-ink backdrop:bg-black/75"
      data-testid="idle-warning"
    >
      <h2 id={titleId} className="text-lg font-semibold">
        {t("shell.idle.title")}
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-ink-2">{t("shell.idle.body", { time: formatMexicoCity(endsAt, "time") })}</p>
      <div className="mt-5 grid gap-2 sm:grid-cols-2">
        <Button onClick={onStay} data-testid="idle-stay">
          {t("shell.idle.stay")}
        </Button>
        <Button variant="secondary" onClick={onSignOut} data-testid="idle-sign-out">
          {t("shell.header.sign_out")}
        </Button>
      </div>
    </dialog>
  );
}
