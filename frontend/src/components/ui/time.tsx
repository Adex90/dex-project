import { cx } from "@/components/ui/primitives";
import { formatMexicoCity, MEXICO_CITY_LABEL, utcTitle, type MexicoCityStyle } from "@/lib/time";

/**
 * An instant, in Mexico City (lib/time.ts): what a person reads is CDMX time
 * with a quiet label saying so; the `dateTime` stays the API's ISO 8601 UTC
 * and the `title` gives the same instant in UTC, for whoever audits it.
 */
export function Time({
  at,
  format = "exact",
  label = true,
  className,
}: {
  at: string;
  format?: MexicoCityStyle;
  /** "CDMX" after the time; off where the column or the sentence already says it. */
  label?: boolean;
  className?: string;
}) {
  return (
    <time dateTime={at} title={utcTitle(at)} className={cx("whitespace-nowrap tabular-nums", className)}>
      {formatMexicoCity(at, format, { label: false })}
      {label ? <span className="ml-1 text-[0.8em] tracking-wide text-muted">{MEXICO_CITY_LABEL}</span> : null}
    </time>
  );
}
