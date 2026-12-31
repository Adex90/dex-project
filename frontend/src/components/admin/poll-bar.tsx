"use client";

import { ArrowDown, RefreshCw } from "lucide-react";

import { Button, cx } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";
import { formatMexicoCity, MEXICO_CITY_LABEL } from "@/lib/time";

/**
 * A console's polling, in one line of fixed height, so nothing below it ever
 * moves: when the data was last read, or since when it could not be; and new
 * rows waiting, which are shown only when asked, never slid in under what is
 * being read. A tick is silent to screen readers; a failure and new rows are
 * announced.
 */
export function PollBar({
  lastUpdated,
  failed,
  refreshing,
  onRefresh,
  newLabel,
  onShowNew,
  testId,
}: {
  lastUpdated: number | null;
  failed: boolean;
  /** A read the person asked for is under way (a scheduled poll shows nothing). */
  refreshing: boolean;
  onRefresh: () => void;
  /** "3 alertas nuevas", or null with none waiting. */
  newLabel: string | null;
  onShowNew: () => void;
  testId: string;
}) {
  const time = lastUpdated === null ? null : formatMexicoCity(lastUpdated, "time");
  const announced = failed && time ? t("ui.not_updated_since", { time }) : (newLabel ?? "");
  return (
    <div className="relative flex h-10 items-center justify-between gap-2 text-xs whitespace-nowrap" data-testid={testId}>
      <span className="sr-only" role="status">
        {announced}
      </span>
      {failed && time ? (
        <span className="flex min-w-0 items-center gap-2 text-warning">
          <span className="size-2 shrink-0 bg-warning" aria-hidden />
          {/* Two lines on a phone rather than a cut time zone. */}
          <span className="min-w-0 leading-tight whitespace-normal tabular-nums" data-testid={`${testId}-failed`}>
            {t("ui.not_updated_since", { time })}
          </span>
          <Button variant="secondary" size="sm" onClick={onRefresh} disabled={refreshing}>
            {t("ui.retry")}
          </Button>
        </span>
      ) : (
        <span className="flex min-w-0 items-center gap-2 text-muted">
          <span className={cx("size-2 shrink-0 rounded-full", time ? "bg-verified" : "bg-control")} aria-hidden />
          <span className="truncate tabular-nums" title={MEXICO_CITY_LABEL} data-testid={`${testId}-updated`}>
            {time ? t("shell.header.updated", { time }) : "--"}
          </span>
        </span>
      )}
      {/* Out of the flow: it arrives in the line's empty middle and moves nothing. */}
      {newLabel ? (
        <button
          type="button"
          onClick={onShowNew}
          className={cx(
            "absolute top-1 right-10 inline-flex h-8 items-center gap-1.5 bg-action px-2 font-semibold text-action-ink sm:px-3",
            "focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none",
            // With the warning on a phone there is no room for both; the rows stay held.
            failed && "max-sm:hidden",
          )}
          data-testid={`${testId}-new`}
        >
          <ArrowDown className="size-3.5 max-sm:hidden" aria-hidden />
          {newLabel} · {t("ui.show")}
        </button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={onRefresh} disabled={refreshing} aria-label={t("aml.refresh")} data-testid={`${testId}-refresh`}>
        <RefreshCw className={cx("size-3.5", refreshing && "animate-spin")} aria-hidden />
      </Button>
    </div>
  );
}
