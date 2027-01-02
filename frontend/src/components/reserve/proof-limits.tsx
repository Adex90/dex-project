import { t, type MessageKey } from "@/lib/i18n";

/*
 * What a Proof of Reserve can and cannot show, said beside it. Keep this in
 * step with docs/proof-of-reserve.md.
 */

const SHOWS = ["reserve.shows_inclusion", "reserve.shows_coverage", "reserve.shows_inventory"] as const satisfies readonly MessageKey[];
const DOES_NOT = [
  "reserve.not_independent",
  "reserve.not_omissions",
  "reserve.not_existence",
] as const satisfies readonly MessageKey[];

export function ProofLimits() {
  return (
    <section aria-labelledby="proof-limits-title" className="border-t border-rule pt-8" data-testid="proof-limits">
      <h2 id="proof-limits-title" className="text-xl font-semibold tracking-tight text-ink">
        {t("reserve.what_it_shows_title")}
      </h2>
      <div className="mt-5 grid gap-8 md:grid-cols-2">
        <Column title={t("reserve.it_shows")} items={SHOWS} mark="bg-ink" />
        <Column title={t("reserve.it_does_not_show")} items={DOES_NOT} mark="border border-ink" />
      </div>
    </section>
  );
}

/** A solid square for what the math enforces, a hollow one for what it cannot. */
function Column({ title, items, mark }: { title: string; items: readonly MessageKey[]; mark: string }) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <ul className="mt-3 space-y-3">
        {items.map((key) => (
          <li key={key} className="flex gap-3 text-sm leading-relaxed text-ink-2">
            <span aria-hidden className={`mt-1.5 size-2.5 shrink-0 ${mark}`} />
            {t(key)}
          </li>
        ))}
      </ul>
    </div>
  );
}
