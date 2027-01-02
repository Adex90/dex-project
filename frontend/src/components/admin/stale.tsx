"use client";

import { createContext, useContext, type ComponentProps, type ReactNode } from "react";

import { Button } from "@/components/ui/primitives";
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
      {/* One compact band in the dialog's own flow: it covers nothing and takes little. */}
      <div role="status" className="flex items-center gap-3 border-t border-l-4 border-t-rule border-l-warning bg-warning-soft px-3 py-1.5 text-xs text-warning">
        <span className="min-w-0 flex-1">{stale.reason}</span>
        {stale.retry ? (
          <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={stale.retry} data-testid="stale-retry">
            {t("ui.retry")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** A button that changes something: off while the data on screen is stale. */
export function ActionButton({ disabled, title, ...rest }: ComponentProps<typeof Button>) {
  const reason = useStaleReason();
  return <Button {...rest} disabled={disabled || reason !== null} title={reason ?? title} />;
}
