import Link from "next/link";

/**
 * What Synthetic Capital is, in English and in Spanish: a custody vault and
 * treasury. Never a "bank": in Mexico only a credit institution may call
 * itself one (Ley de Instituciones de Crédito, art. 105).
 */
export const BRAND_DESCRIPTOR = "Custody Vault & Treasury";
export const BRAND_DESCRIPTOR_ES = "Bóveda de Custodia Patrimonial y Tesorería";

/** Wordmark: a vault door reduced to a square and a full circle (100%). With `tagline`, what it is underneath. */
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
      className="inline-flex items-center gap-2.5 rounded-md focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
    >
      <BrandMark className="size-7 text-accent" />
      {compact ? null : (
        <span className="flex flex-col leading-tight">
          <span className="text-[15px] font-semibold tracking-tight text-ink">
            Synthetic <span className="text-accent">Capital</span>
          </span>
          {tagline ? (
            <span className="text-[9px] font-medium tracking-[0.18em] text-muted uppercase" data-testid="brand-tagline">
              {BRAND_DESCRIPTOR}
            </span>
          ) : null}
        </span>
      )}
    </Link>
  );
}

/** The mark alone, in the current color: a vault door reduced to a square and a full circle. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden>
      <rect x="2" y="2" width="28" height="28" fill="currentColor" opacity="0.14" />
      <rect x="2" y="2" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="2" />
      <circle cx="16" cy="16" r="7" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <circle cx="16" cy="16" r="2" fill="currentColor" />
    </svg>
  );
}
