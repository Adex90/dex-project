/*
 * es-MX formatting. Amounts are formatted from exact decimal strings
 * (lib/decimal.ts, which groups with this locale); these helpers never turn
 * money into a floating-point number. Canonical hash inputs (SC-POR, SC-EDC,
 * SC-BENEF) are built from the raw strings and never pass through here.
 */

export const LOCALE = "es-MX";
export const CURRENCY = "MXN";

export function dateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(LOCALE, options);
}

/** Integers and BigInts, grouped as in Mexico: "1,234,567". */
export const integerFormat = new Intl.NumberFormat(LOCALE);
