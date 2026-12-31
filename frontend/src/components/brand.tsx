import Link from "next/link";

/**
 * What Synthetic Capital is: a custody vault and treasury. Never a "bank": in
 * Mexico only a credit institution may call itself one (Ley de Instituciones
 * de Crédito, art. 105).
 */
export const BRAND_DESCRIPTOR = "Bóveda de Custodia Patrimonial y Tesorería";

/** The mark and the name. With `tagline`, what it is underneath; `compact` is the mark alone. */
export function Brand({
  href = "/",
  compact = false,
  tagline = false,
}: {
  href?: string;
  compact?: boolean;
  tagline?: boolean;
}) {
  return (
    <Link
      href={href}
      // The compact mark is only an icon: the link still needs a name.
      aria-label={compact ? "Synthetic Capital" : undefined}
      className="inline-flex items-center gap-2.5 text-ink focus-visible:ring-2 focus-visible:ring-action focus-visible:outline-none"
    >
      {/* Whole multiples of its 10-unit grid, so every edge lands on a pixel. */}
      <BrandMark className={tagline ? "size-[30px] shrink-0 max-md:size-5" : "size-5 shrink-0"} />
      {compact ? null : (
        <span className="flex flex-col leading-tight">
          <span className="text-[15px] font-semibold tracking-tight">Synthetic Capital</span>
          {tagline ? (
            // Narrow headers have room for the name only, on every page alike.
            <span className="text-[9px] font-medium tracking-[0.12em] text-muted uppercase max-md:hidden" data-testid="brand-tagline">
              {BRAND_DESCRIPTOR}
            </span>
          ) : null}
        </span>
      )}
    </Link>
  );
}

/**
 * The mark: two slabs and the boundary between them. The upper one is hollow
 * (the noumenon, what is only claimed), the lower one solid (the phenomenon,
 * what can be seen and counted). In the current color, with no ground of its
 * own: ink on "hueso", light ink on "grafito".
 *
 * The browser's icons are the same drawing on the ink ground
 * (app/icon.svg, app/favicon.ico and the rest, from scripts/brand-icons.mjs).
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="3 3 10 10" className={className} shapeRendering="crispEdges" aria-hidden data-testid="brand-mark">
      <rect x="3.5" y="3.5" width="9" height="3" fill="none" stroke="currentColor" strokeWidth="1" />
      <rect x="3" y="9" width="10" height="4" fill="currentColor" />
    </svg>
  );
}
