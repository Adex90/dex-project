import { cx } from "@/components/ui/primitives";
import { CHART_RANGES, type ChartRangeId } from "@/lib/portfolio";

/**
 * The time ranges of a chart, as a square segmented control: a block in the
 * action color slides under the chosen one. Each button says in full what it
 * shows ("Show the last month") and reports its state with aria-pressed.
 */
export function RangePicker({
  ranges,
  value,
  onChange,
  words,
}: {
  ranges: readonly ChartRangeId[];
  value: ChartRangeId;
  onChange: (id: ChartRangeId) => void;
  /** The picker's words in the caller's language; English without them. */
  words?: {
    group: string;
    show: (range: string) => string;
    ranges: Readonly<Record<ChartRangeId, { label: string; name: string }>>;
  };
}) {
  return (
    <div role="group" aria-label={words?.group ?? "Time range"} className="relative grid auto-cols-fr grid-flow-col border border-control bg-bg p-0.5">
      <span
        aria-hidden
        className="slider pointer-events-none absolute inset-y-0.5 left-0.5 bg-action"
        style={{ width: `calc((100% - 0.25rem) / ${ranges.length})`, transform: `translateX(${Math.max(0, ranges.indexOf(value)) * 100}%)` }}
      />
      {ranges.map((id) => {
        const range = words?.ranges[id] ?? CHART_RANGES.find((r) => r.id === id)!;
        const selected = id === value;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={selected}
            aria-label={words ? words.show(range.name) : `Show ${range.name}`}
            onClick={() => onChange(id)}
            className={cx(
              "relative min-h-8 min-w-10 px-2.5 font-mono text-xs font-semibold transition-colors",
              "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
              selected ? "text-action-ink" : "text-muted hover:bg-surface-2 hover:text-ink",
            )}
          >
            {range.label}
          </button>
        );
      })}
    </div>
  );
}
