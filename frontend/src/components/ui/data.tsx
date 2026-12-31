"use client";

import { Grouped } from "@/components/ui/grouped";
import { LOCALE } from "@/lib/i18n/format";
import { formatMexicoCity } from "@/lib/time";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

import { formatMoney, formatMoneyExact } from "@/lib/decimal";
import { cx } from "./primitives";
import { t } from "@/lib/i18n";

/** Amount with currency suffix; exact (BigInt-based) formatting. */
export function Money({
  value,
  decimals = 2,
  sign,
  className,
  currencyClassName,
}: {
  value: string;
  /** Places to round to; "exact" shows every significant decimal (10^-8). */
  decimals?: number | "exact";
  /** Prefix "+" or "−" explicitly (ledger rows). */
  sign?: "+" | "-";
  className?: string;
  currencyClassName?: string;
}) {
  return (
    <span className={cx("tabular-nums lining-nums", className)}>
      {sign === "-" ? "−" : sign === "+" ? "+" : ""}
      {decimals === "exact" ? formatMoneyExact(value) : formatMoney(value, decimals)}
      <span className={cx("ml-1 text-[0.7em] font-medium text-muted", currencyClassName)}>MXN</span>
    </span>
  );
}

export function truncateHash(hash: string, head = 10, tail = 6): string {
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/** Monospace hash, truncated, with the full value on hover and a copy button. */
export function HashText({
  value,
  head = 10,
  tail = 6,
  label = "hash",
  className,
}: {
  value: string;
  head?: number;
  tail?: number;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard unavailable (insecure context) */
    }
  };
  return (
    <span className={cx("inline-flex max-w-full items-center gap-1 font-mono text-xs", className)}>
      <span className="truncate" title={value} aria-label={value} role="group">
        {value.length <= head + tail + 1 ? (
          <Grouped value={value} />
        ) : (
          <>
            <Grouped value={value.slice(0, head)} />…<Grouped value={value.slice(-tail)} fromEnd />
          </>
        )}
      </span>
      <button
        type="button"
        onClick={copy}
        className="shrink-0 p-0.5 text-muted transition hover:bg-surface-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        aria-label={copied ? t("ui.copied", { label }) : t("ui.copy", { label })}
        title={copied ? t("ui.copied_2") : t("ui.copy", { label })}
      >
        {copied ? <Check className="size-3 text-verified" aria-hidden /> : <Copy className="size-3" aria-hidden />}
      </button>
    </span>
  );
}

const dateOnly = new Intl.DateTimeFormat(LOCALE, { year: "numeric", month: "short", day: "2-digit", timeZone: "UTC" });

/** An instant in Mexico City, to the second: "30 dic 2026, 19:19:04". With its label and UTC title: ui/time.tsx. */
export function formatDateTime(iso: string): string {
  return formatMexicoCity(iso, "exact");
}

/** "YYYY-MM-DD" (a calendar date, no time zone shift). */
export function formatDate(isoDate: string): string {
  return dateOnly.format(new Date(`${isoDate}T00:00:00Z`));
}

/*
 * The one table for money and records. Hairlines between rows and nothing
 * else: no vertical rules, no box around it. Figures are tabular and aligned
 * right, their unit said once in the column's header, their direction by an
 * explicit sign (color only repeats it); references, CLABEs, tracking keys
 * and hashes are monospaced.
 *
 * Under 640 px each row stacks into two lines (globals.css, `.fin-table`):
 * what it is and how much, then the rest. It is one DOM either way, with the
 * table's roles written out, since a restyled table loses them in some
 * browsers.
 */

export interface Column<R> {
  key: string;
  header: string;
  /** A column of controls: its name is for screen readers only. */
  quiet?: boolean;
  /** Said once, in the header: "Monto (MXN)". */
  unit?: string;
  /** The column's width on wide screens; columns without one share the rest. */
  width?: string;
  /** Figures: right-aligned and tabular. */
  numeric?: boolean;
  mono?: boolean;
  /** Its place in the stacked row: line one holds `primary` and `amount`, line two `meta`. */
  /** "tail" takes a line of its own, under the others. */
  stack?: "primary" | "amount" | "meta" | "tail" | "hidden";
  /** Null reads as a dash, and takes no room in a stacked row. */
  cell: (row: R) => ReactNode;
  /** A later read may change it: what is written crossfades when it does. */
  live?: boolean;
}

/** What a click on a row must leave alone. */
const INTERACTIVE = "a, button, input, label, select, textarea, summary";

export function DataTable<R>({
  caption,
  columns,
  rows,
  rowKey,
  rowProps,
  onRowClick,
  detail,
  fits = "lg",
  minWidth,
  placeholders = 5,
  empty,
  testId,
}: {
  caption: string;
  columns: readonly Column<R>[];
  /** Null while the first answer is awaited. */
  rows: readonly R[] | null;
  rowKey: (row: R) => string;
  /** Test hooks, state attributes and classes of a row. */
  rowProps?: (row: R) => HTMLAttributes<HTMLTableRowElement> & { [data: `data-${string}`]: string | undefined };
  onRowClick?: (row: R) => void;
  /** A second row under one that is open. */
  detail?: (row: R) => ReactNode;
  /** From this width the table fits without scrolling, and its header sticks to the page. */
  fits?: "lg" | "xl";
  /** Below this it scrolls inside its own box (from 640 px; narrower, rows stack). It must fit at `fits`. */
  minWidth?: string;
  placeholders?: number;
  empty?: ReactNode;
  testId?: string;
}) {
  const loading = rows === null;
  // Rows that waited long enough to show placeholders arrive over them.
  const waiting = useRef<number | null>(null);
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    if (loading) {
      waiting.current = performance.now();
      return;
    }
    if (waiting.current === null || performance.now() - waiting.current < 150) return;
    waiting.current = null;
    setArrived(true);
    const timer = setTimeout(() => setArrived(false), 300);
    return () => clearTimeout(timer);
  }, [loading]);
  if (rows !== null && rows.length === 0) return <>{empty}</>;
  return (
    <div className="fin-wrap" data-fits={fits} aria-busy={loading || undefined}>
      <table
        role="table"
        className="fin-table"
        data-testid={testId}
        data-arrived={arrived ? "" : undefined}
        style={minWidth ? ({ "--fin-min": minWidth } as CSSProperties) : undefined}
      >
        <caption className="sr-only">{caption}</caption>
        <colgroup>
          {columns.map((c) => (
            <col key={c.key} style={c.width ? { width: c.width } : undefined} />
          ))}
        </colgroup>
        <thead role="rowgroup">
          <tr role="row">
            {columns.map((c) => (
              <th key={c.key} role="columnheader" scope="col" data-numeric={c.numeric || undefined}>
                {c.quiet ? <span className="sr-only">{c.header}</span> : c.unit ? `${c.header} (${c.unit})` : c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {loading
            ? Array.from({ length: placeholders }, (_, i) => (
                <tr key={i} role="row" className="fin-row" aria-hidden>
                  {columns.map((c) => (
                    <td key={c.key} role="cell" data-numeric={c.numeric || undefined} data-stack={c.stack ?? "meta"}>
                      {/* The cell and its height are already the row's: only the dashes wait 150 ms. */}
                      <span className="skeleton text-muted">--</span>
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((row) => {
                const props = rowProps?.(row) ?? {};
                const open = detail?.(row);
                return (
                  <Fragment key={rowKey(row)}>
                    <tr
                      role="row"
                      {...props}
                      className={cx("fin-row", onRowClick && "fin-clickable", props.className)}
                      tabIndex={onRowClick ? 0 : undefined}
                      onClick={(event) => {
                        if (!(event.target as Element).closest(INTERACTIVE)) onRowClick?.(row);
                      }}
                      onKeyDown={(event) => {
                        if (!onRowClick || event.target !== event.currentTarget) return;
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        onRowClick(row);
                      }}
                    >
                      {columns.map((c) => {
                        const content = c.cell(row);
                        const none = content === null || content === undefined || content === false;
                        return (
                          <td
                            key={c.key}
                            role="cell"
                            data-numeric={c.numeric || undefined}
                            data-stack={c.stack ?? "meta"}
                            data-empty={none || undefined}
                            className={c.mono ? "font-mono" : undefined}
                          >
                            {none ? (
                              <span className="text-muted">—</span>
                            ) : c.live ? (
                              <Changing>{content}</Changing>
                            ) : (
                              content
                            )}
                          </td>
                        );
                      })}
                    </tr>
                    {open ? (
                      <tr role="row" className="fin-detail">
                        <td role="cell" colSpan={columns.length}>
                          {open}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A figure that may change under the reader (a poll, the vault's socket): when
 * what is written changes, the old text fades out over the new one fading in.
 * The same value written again moves nothing.
 */
export function Changing({ children, inline = false }: { children: ReactNode; inline?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const written = useRef<string | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const text = node.innerText;
    const previous = written.current;
    written.current = text;
    if (previous === null || previous === text) return;
    // Hiding or showing balances (discreet mode) is not a change to fade: the old figure must not stay in the page.
    if (text.includes("••") || previous.includes("••")) {
      delete node.dataset.previous;
      node.classList.remove("cell-changed");
      return;
    }
    node.dataset.previous = previous;
    node.classList.remove("cell-changed");
    void node.offsetWidth; // restart the fade
    node.classList.add("cell-changed");
  });
  return (
    <span ref={ref} className="changing" data-inline={inline ? "" : undefined}>
      <span>{children}</span>
    </span>
  );
}

/** "+$4,800,000.00" or "−$1,000.00": the sign says which way; green only repeats "in". */
export function Flow({ value, direction, className }: { value: string; direction: "in" | "out" | "none"; className?: string }) {
  return (
    <span className={cx("font-semibold whitespace-nowrap tabular-nums", direction === "in" ? "text-verified" : "text-ink", className)}>
      {direction === "in" ? "+" : direction === "out" ? "−" : ""}
      {formatMoney(value)}
    </span>
  );
}
