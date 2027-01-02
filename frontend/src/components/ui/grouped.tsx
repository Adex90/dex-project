import { cx } from "@/components/ui/primitives";

/**
 * A long code in groups of four, spaced for the eye only: the text itself stays
 * unbroken, so copying, searching and selecting give the whole value.
 * `fromEnd` groups a tail so its last group is whole.
 */
export function Grouped({ value, size = 4, fromEnd = false }: { value: string; size?: number; fromEnd?: boolean }) {
  const lead = fromEnd ? value.length % size : 0;
  const groups = [...(lead ? [value.slice(0, lead)] : []), ...(value.slice(lead).match(new RegExp(`.{1,${size}}`, "g")) ?? [])];
  return groups.map((group, i) => (
    <span key={i} className={cx("inline-block", i < groups.length - 1 && "mr-[0.45em]")}>
      {group}
    </span>
  ));
}

/** A whole hash, root or digest, grouped, with the plain value for hover and assistive technology. */
export function HexCode({ value, className, testId }: { value: string; className?: string; testId?: string }) {
  return (
    <span role="group" aria-label={value} title={value} className={cx("font-mono", className)} data-testid={testId}>
      <Grouped value={value} />
    </span>
  );
}
