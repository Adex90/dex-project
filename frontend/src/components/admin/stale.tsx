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

const StaleContext = createContext<{ reason: string; retry: (() => void) | null } | null>(null);

/**
 * `since`: the last good read (epoch ms) while the polls fail; null while they
 * answer. `onRetry` reads again now, offered where the notice shows.
 */
export function StaleProvider({ since, onRetry, children }: { since: number | null; onRetry?: () => void; children: ReactNode }) {
  const reason = since === null ? null : t("ui.stale_actions", { time: formatMexicoCity(since, "time") });
  return <StaleContext value={reason === null ? null : { reason, retry: onRetry ?? null }}>{children}</StaleContext>;
}

export function useStaleReason(): string | null {
  return useContext(StaleContext)?.reason ?? null;
}

export function StaleNotice({ className }: { className?: string }) {
  const stale = useContext(StaleContext);
  if (stale === null) return null;
  return (
    <div className={className} data-testid="stale-notice">
      <Alert band tone="warning">
        {stale.reason}{" "}
        {stale.retry ? (
          <Button type="button" variant="secondary" size="sm" className="ml-1" onClick={stale.retry} data-testid="stale-retry">
            {t("ui.retry_now")}
          </Button>
        ) : null}
      </Alert>
    </div>
  );
}

/** A button that changes something: off while the data on screen is stale. */
export function ActionButton({ disabled, title, ...rest }: ComponentProps<typeof Button>) {
  const reason = useStaleReason();
  return <Button {...rest} disabled={disabled || reason !== null} title={reason ?? title} />;
}
