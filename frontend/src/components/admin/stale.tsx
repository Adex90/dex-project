"use client";

import { createContext, useContext, type ComponentProps, type ReactNode } from "react";

import { Alert, Button } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";
import { formatMexicoCity } from "@/lib/time";

/*
 * A console whose last poll failed still shows what it had, for reading. What
 * it must not do is let someone approve or resolve on figures that may have
 * changed: every action button under this provider turns off, and each dialog
 * says why (Dialog shows StaleNotice). The database has the final word anyway;
 * this keeps a person from deciding blind.
 */

const StaleContext = createContext<string | null>(null);

/** `since`: the last good read (epoch ms) while the polls fail; null while they answer. */
export function StaleProvider({ since, children }: { since: number | null; children: ReactNode }) {
  const reason = since === null ? null : t("ui.stale_actions", { time: formatMexicoCity(since, "time") });
  return <StaleContext value={reason}>{children}</StaleContext>;
}

export function useStaleReason(): string | null {
  return useContext(StaleContext);
}

export function StaleNotice({ className }: { className?: string }) {
  const reason = useStaleReason();
  if (reason === null) return null;
  return (
    <div className={className} data-testid="stale-notice">
      <Alert band tone="warning">{reason}</Alert>
    </div>
  );
}

/** A button that changes something: off while the data on screen is stale. */
export function ActionButton({ disabled, title, ...rest }: ComponentProps<typeof Button>) {
  const reason = useStaleReason();
  return <Button {...rest} disabled={disabled || reason !== null} title={reason ?? title} />;
}
