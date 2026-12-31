"use client";

import { Button, cx } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";

/** What a page that failed to render shows: never the error itself, which may name internals. */
export function PageError({ retry, inline = false }: { retry: () => void; inline?: boolean }) {
  // Inside a section the layout already has the <main> and the height.
  const Frame = inline ? "div" : "main";
  return (
    <Frame
      className={cx("mx-auto flex max-w-md flex-col items-start justify-center gap-5 px-5", inline ? "py-16" : "min-h-dvh")}
      data-testid="page-error"
    >
      <div className="space-y-2" role="alert">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{t("shell.error.title")}</h1>
        <p className="text-sm text-ink-2">{t("shell.error.body")}</p>
      </div>
      <Button onClick={retry}>{t("shell.error.retry")}</Button>
    </Frame>
  );
}
