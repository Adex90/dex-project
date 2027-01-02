"use client";

import { useId } from "react";

import { cx } from "@/components/ui/primitives";

/*
 * Segmented Control: one choice among a few, as square segments; a solid block
 * in the action color slides under the chosen one, like the chart's range
 * picker.
 *
 * Native radio buttons underneath: Tab enters the group, the arrow keys move
 * the choice, and screen readers announce "radio, 2 of 4" under the legend.
 */

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  /** A shorter wording for phones, where the full one would take three lines. */
  shortLabel?: string;
}

export function SegmentedControl<T extends string>({
  legend,
  options,
  value,
  onChange,
  disabled = false,
  className,
  testId,
}: {
  /** What is being chosen, for screen readers ("Order type"). */
  legend: string;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  testId?: string;
}) {
  const name = useId();
  return (
    <fieldset className={cx("min-w-0", className)} disabled={disabled} data-testid={testId}>
      <legend className="sr-only">{legend}</legend>
      <div
        className="relative grid border border-control bg-bg p-0.5"
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {/* Equal columns, so the block moves a whole column at a time: transform only. */}
        <span
          aria-hidden
          className="slider pointer-events-none absolute inset-y-0.5 left-0.5 bg-action"
          style={{
            width: `calc((100% - 0.25rem) / ${options.length})`,
            transform: `translateX(${Math.max(0, options.findIndex((o) => o.value === value)) * 100}%)`,
          }}
        />
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <label key={option.value} className="relative min-w-0 cursor-pointer has-[:disabled]:cursor-not-allowed">
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={selected}
                onChange={() => onChange(option.value)}
                className="peer sr-only"
              />
              <span
                className={cx(
                  "relative flex min-h-10 items-center justify-center px-1 text-center text-[11px] leading-tight font-semibold tracking-[0.08em] uppercase max-sm:tracking-normal max-sm:normal-case transition-colors",
                  "peer-focus-visible:ring-2 peer-focus-visible:ring-synthetic-yellow peer-focus-visible:ring-inset",
                  "peer-disabled:opacity-50",
                  selected ? "text-action-ink" : "text-muted hover:bg-surface-2 hover:text-ink",
                )}
              >
                {option.shortLabel ? (
                  <>
                    <span className="max-sm:hidden">
                      <SegmentLabel label={option.label} />
                    </span>
                    <span className="sm:hidden">
                      <SegmentLabel label={option.shortLabel} />
                    </span>
                  </>
                ) : (
                  <SegmentLabel label={option.label} />
                )}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** "Confirmations · 3": on a phone the count takes a second line, so that no word is broken. */
function SegmentLabel({ label }: { label: string }) {
  const at = label.lastIndexOf(" · ");
  if (at < 0) return label;
  return (
    <span>
      <span className="max-sm:block">{label.slice(0, at)}</span>
      <span className="max-sm:block">
        <span className="max-sm:hidden"> · </span>
        {label.slice(at + 3)}
      </span>
    </span>
  );
}
