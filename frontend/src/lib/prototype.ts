/*
 * The prototype modules outside Route A (fixed term, the markets, dollars and
 * the W-8BEN). Off unless NEXT_PUBLIC_MODULOS_PROTOTIPO is exactly "true" when
 * the app is built. The backend has its own switch, MODULOS_PROTOTIPO: set
 * both alike, or the screens shown here call routes that are not there.
 */

export function prototypeEnabled(value: string | undefined): boolean {
  return value === "true";
}

/** The pages that exist only with the prototype modules, their sub-pages included. */
export const PROTOTYPE_PATHS: readonly string[] = [
  "/dashboard/invest",
  "/dashboard/discover",
  "/dashboard/asset",
  "/dashboard/orders",
  "/dashboard/calendar",
  "/dashboard/investor-profile",
];

export function isPrototypePath(pathname: string): boolean {
  return PROTOTYPE_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}
