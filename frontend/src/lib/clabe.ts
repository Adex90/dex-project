/**
 * CLABE (Clave Bancaria Estandarizada): the 18-digit account number SPEI
 * routes to. Bank (3) · plaza (3) · account (11) · check digit (1).
 *
 * The check digit follows Banxico's rule, the same one the backend applies
 * (backend/src/spei/clabe.rs): multiply each of the first 17 digits by the
 * weights 3, 7, 1, 3, 7, 1, …, keep each product mod 10, add them up, and
 * the check digit is (10 − sum mod 10) mod 10.
 */

import { institutionName } from "./banks.ts";

const CLABE_RE = /^\d{18}$/;
const WEIGHTS = [3, 7, 1];
/** What people type or paste between the groups: spaces, dashes and dots. */
const SEPARATORS_RE = /[\s.-]/g;

/** Digit at `index` of a string already known to be all digits. */
function digitAt(value: string, index: number): number {
  return value.charCodeAt(index) - 48;
}

/** True for an 18-digit CLABE whose check digit is correct. */
export function isValidClabe(clabe: string): boolean {
  if (!CLABE_RE.test(clabe)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (digitAt(clabe, i) * (WEIGHTS[i % 3] ?? 0)) % 10;
  return (10 - (sum % 10)) % 10 === digitAt(clabe, 17);
}

/**
 * Groups a CLABE the way banks print it: "032180000118359719" becomes
 * "032 180 00011835971 9". Anything that is not 18 digits comes back
 * unchanged, so a bad value is never disguised as a well-formed one.
 */
export function formatClabe(clabe: string): string {
  if (!CLABE_RE.test(clabe)) return clabe;
  return `${clabe.slice(0, 3)} ${clabe.slice(3, 6)} ${clabe.slice(6, 17)} ${clabe.slice(17)}`;
}

/**
 * What a person typed or pasted into a CLABE field, as its digits: the
 * separators banks print ("012 180 01234567891 5", "012-180-…") are dropped.
 * Null when anything else is in it (a letter) or when it is longer than 18
 * digits: the field then keeps what it had, rather than cutting a pasted
 * number short into another, possibly valid, CLABE.
 */
export function clabeDigits(value: string): string | null {
  const digits = value.replace(SEPARATORS_RE, "");
  return /^\d{0,18}$/.test(digits) ? digits : null;
}

/** Why the digits typed so far cannot be sent yet, or null when they are a valid CLABE. */
export type ClabeEntryProblem = "empty" | "incomplete" | "check_digit";

export function clabeEntryProblem(digits: string): ClabeEntryProblem | null {
  if (digits === "") return "empty";
  if (digits.length < 18) return "incomplete";
  return isValidClabe(digits) ? null : "check_digit";
}

/** The institution, recognized from the first three digits as soon as they are typed. */
export interface ClabeInstitution {
  code: string;
  /** Null when the code is not in the catalog (lib/banks.ts). */
  name: string | null;
}

export function clabeInstitution(digits: string): ClabeInstitution | null {
  if (!/^\d{3}/.test(digits)) return null;
  const code = digits.slice(0, 3);
  return { code, name: institutionName(code) };
}
