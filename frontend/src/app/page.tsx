import Link from "next/link";

import { CustodyFlow } from "@/components/landing/custody-flow";
import { ExplorerExcerpt } from "@/components/landing/explorer-excerpt";
import { Brand } from "@/components/brand";
import { PublicFooter } from "@/components/public/public-shell";
import { ReserveTicker } from "@/components/reserve-ticker";
import { SkipLink } from "@/components/skip-link";
import { t } from "@/lib/i18n";

/*
 * The public page: what the product does, in three parts (cash, gold,
 * mutuum), beside an excerpt of the reserve explorer. The claims are legal
 * text, verbatim from the dictionary (art. 105 LIC, Legal approves their
 * Spanish together).
 */
const PARTS = [
  { id: "cash", eyebrow: t("shell.landing.cash_eyebrow"), title: t("shell.landing.vault_title"), body: t("shell.landing.vault_body") },
  { id: "gold", eyebrow: t("shell.landing.gold_eyebrow"), title: t("shell.landing.gold_title"), body: t("shell.landing.gold_body") },
  { id: "mutuum", eyebrow: t("shell.landing.mutuum_eyebrow"), title: t("shell.landing.lending_title"), body: t("shell.landing.lending_body") },
];

export default function Home() {
  return (
    <div className="mx-auto flex min-h-dvh max-w-6xl flex-col px-5 sm:px-8">
      <SkipLink />
      <header className="flex items-center justify-between gap-3 border-b border-rule py-5">
        <Brand tagline />
        <nav className="flex items-center gap-1 text-sm">
          <Link href="/auth/login" className="px-3 py-2 whitespace-nowrap text-ink-2 hover:bg-surface-2 hover:text-ink">
            {t("shell.landing.sign_in")}
          </Link>
          <Link href="/auth/register" className="hidden bg-action px-3.5 py-2 font-medium text-action-ink hover:bg-action-hover sm:block">
            {t("shell.landing.open_account")}
          </Link>
        </nav>
      </header>

      <main id="contenido" tabIndex={-1} className="flex-1">
        <div className="grid gap-10 py-12 md:grid-cols-[minmax(0,1fr)_22rem] md:gap-14 md:py-16">
          <section className="max-w-2xl space-y-6">
            <p className="text-xs font-semibold tracking-[0.18em] text-muted uppercase">{t("shell.landing.eyebrow")}</p>
            <h1 className="text-4xl font-semibold tracking-tight text-balance text-ink sm:text-5xl">
              {t("shell.landing.headline")}
              <span className="text-muted"> {t("shell.landing.headline_accent")}</span>
            </h1>
            <p className="text-lg leading-relaxed text-ink-2">{t("shell.landing.description")}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href="/auth/register"
                className="inline-flex h-11 items-center bg-action px-5 text-sm font-medium text-action-ink hover:bg-action-hover"
              >
                {t("shell.landing.open_account")}
              </Link>
              <Link
                href="/auth/login"
                className="inline-flex h-11 items-center border border-control px-5 text-sm font-medium text-ink hover:bg-surface-2"
              >
                {t("shell.landing.sign_in")}
              </Link>
            </div>
          </section>
          <ExplorerExcerpt title={t("shell.landing.proof_title")} body={t("shell.landing.proof_body")} />
        </div>

        <ol>
          {PARTS.map((part, i) => (
            <li key={part.id} aria-labelledby={`landing-${part.id}`} className="grid gap-3 border-t border-rule py-10 sm:grid-cols-[5rem_minmax(0,1fr)] md:grid-cols-[7rem_14rem_minmax(0,1fr)] md:gap-10">
              <p aria-hidden className="text-4xl font-light tracking-[-0.03em] text-muted tabular-nums">
                {String(i + 1).padStart(2, "0")}
              </p>
              <p className="text-sm font-semibold text-muted sm:col-start-2 md:pt-2">{part.eyebrow}</p>
              <div className="max-w-2xl space-y-3 sm:col-start-2 md:col-start-3">
                <h2 id={`landing-${part.id}`} className="text-2xl font-semibold tracking-tight text-ink">
                  {part.title}
                </h2>
                <p className="leading-relaxed text-ink-2">{part.body}</p>
                {part.id === "cash" ? <ReserveTicker /> : null}
              </div>
            </li>
          ))}
        </ol>
        <CustodyFlow />
      </main>

      <PublicFooter>
        <p>{t("shell.landing.footer")}</p>
      </PublicFooter>
    </div>
  );
}
