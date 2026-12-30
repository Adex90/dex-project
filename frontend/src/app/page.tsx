import Link from "next/link";
import { ArrowRight, CalendarClock, Fingerprint, Gem, Vault } from "lucide-react";

import { BRAND_DESCRIPTOR_ES, Brand } from "@/components/brand";
import { ReserveTicker } from "@/components/reserve-ticker";
import { t } from "@/lib/i18n";

const PRINCIPLES = [
  {
    icon: Vault,
    title: t("shell.landing.vault_title"),
    body: t("shell.landing.vault_body"),
  },
  {
    icon: Gem,
    title: t("shell.landing.gold_title"),
    body: t("shell.landing.gold_body"),
  },
  {
    icon: CalendarClock,
    title: t("shell.landing.lending_title"),
    body: t("shell.landing.lending_body"),
  },
  {
    icon: Fingerprint,
    title: t("shell.landing.proof_title"),
    body: t("shell.landing.proof_body"),
  },
];

export default function Home() {
  return (
    <div className="mx-auto flex min-h-dvh max-w-6xl flex-col px-5 sm:px-8">
      <header className="flex items-center justify-between py-6">
        <Brand tagline />
        <nav className="flex items-center gap-2 text-sm">
          <Link href="/auth/login" className="rounded-lg px-3 py-2 text-ink-2 hover:bg-surface-2 hover:text-ink">
            {t("shell.landing.sign_in")}
          </Link>
          <Link
            href="/auth/register"
            className="rounded-lg bg-accent px-3.5 py-2 font-medium text-accent-ink shadow-sm hover:brightness-110"
          >
            {t("shell.landing.open_account")}
          </Link>
        </nav>
      </header>

      <main className="flex flex-1 flex-col justify-center gap-14 py-12">
        <section className="max-w-3xl space-y-6">
          <p className="text-xs font-semibold tracking-[0.18em] text-accent uppercase">
            {t("shell.landing.eyebrow")}
          </p>
          <h1 className="text-4xl font-semibold tracking-tight text-balance text-ink sm:text-5xl">
            {t("shell.landing.headline")}
            <span className="text-muted"> {t("shell.landing.headline_accent")}</span>
          </h1>
          <p className="max-w-2xl text-lg leading-relaxed text-ink-2">
            {t("shell.landing.description")}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/auth/register"
              className="inline-flex h-11 items-center gap-2 rounded-lg bg-accent px-5 text-sm font-medium text-accent-ink shadow-sm hover:brightness-110"
            >
              {t("shell.landing.open_account")} <ArrowRight className="size-4" aria-hidden />
            </Link>
            <Link
              href="/auth/login"
              className="inline-flex h-11 items-center rounded-lg border border-border-strong bg-surface px-5 text-sm font-medium hover:bg-surface-2"
            >
              {t("shell.landing.sign_in")}
            </Link>
          </div>
          <ReserveTicker />
        </section>

        <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {PRINCIPLES.map(({ icon: Icon, title, body }) => (
            <article key={title} className="rounded-xl border border-border bg-surface p-5 shadow-sm">
              <Icon className="size-5 text-accent" aria-hidden />
              <h2 className="mt-3 text-sm font-semibold text-ink">{title}</h2>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-2">{body}</p>
            </article>
          ))}
        </section>
      </main>

      <footer className="space-y-1.5 border-t border-border py-6 text-xs text-muted">
        <p className="font-medium text-ink-2">Synthetic Capital · {BRAND_DESCRIPTOR_ES}</p>
        <p>
          {t("shell.landing.footer")}
        </p>
      </footer>
    </div>
  );
}
