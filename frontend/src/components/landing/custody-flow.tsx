import { t } from "@/lib/i18n";

/**
 * The money's path in four steps, on one hairline: down the page on a phone,
 * across it on a wide screen. Each step is a square node on the line.
 */
export function CustodyFlow() {
  const steps = [
    t("shell.landing.flow_client"),
    t("shell.landing.flow_clabe"),
    t("shell.landing.flow_custody"),
    t("shell.landing.flow_root"),
  ];
  return (
    <section aria-labelledby="custody-flow-title" className="border-t border-rule py-12">
      <h2 id="custody-flow-title" className="text-xl font-semibold tracking-tight text-ink">
        {t("shell.landing.flow_title")}
      </h2>
      <ol className="mt-8 grid gap-0 md:grid-cols-4">
        {steps.map((step, i) => (
          <li
            key={step}
            className="relative border-l border-control pb-6 pl-6 last:pb-0 md:border-t md:border-l-0 md:pt-6 md:pr-4 md:pb-0 md:pl-0"
          >
            <span aria-hidden className="absolute top-0 -left-[5px] size-[9px] bg-ink md:-top-[5px] md:left-0" />
            <p className="text-xs text-muted tabular-nums">{String(i + 1).padStart(2, "0")}</p>
            <p className="mt-1 text-sm font-semibold text-ink">{step}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
