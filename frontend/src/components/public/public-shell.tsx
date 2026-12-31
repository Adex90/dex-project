import type { ReactNode } from "react";
import Link from "next/link";

import { BRAND_DESCRIPTOR, Brand } from "@/components/brand";
import { SkipLink } from "@/components/skip-link";
import { t } from "@/lib/i18n";

/** The frame of the public pages: the name and the way in above, the public pages' links below. */
export function PublicShell({ children, signIn = true }: { children: ReactNode; signIn?: boolean }) {
  return (
    <div className="mx-auto flex min-h-dvh max-w-5xl flex-col px-5 sm:px-8">
      <SkipLink />
      <header className="flex items-center justify-between gap-3 border-b border-rule py-5">
        <Brand tagline />
        <nav className="flex items-center gap-1 text-sm" aria-label={t("public.nav.links")}>
          {[
            ["/reserva", t("public.nav.reserve")],
            ["/estado", t("public.nav.status")],
            ["/ayuda", t("public.nav.help")],
          ].map(([href, label]) => (
            <Link key={href} href={href!} className="hidden px-3 py-2 text-ink-2 hover:bg-surface-2 hover:text-ink sm:block">
              {label}
            </Link>
          ))}
          {signIn ? (
            <Link href="/auth/login" className="px-3 py-2 font-medium whitespace-nowrap text-ink hover:bg-surface-2">
              {t("shell.landing.sign_in")}
            </Link>
          ) : null}
        </nav>
      </header>
      <main id="contenido" tabIndex={-1} className="flex-1 py-10">
        {children}
      </main>
      <PublicFooter />
    </div>
  );
}

/** The public pages' links and who publishes them. */
export function PublicFooter({ children }: { children?: ReactNode }) {
  return (
    <footer className="space-y-3 border-t border-rule py-6 text-xs text-muted">
      <nav aria-label={t("public.nav.links")} className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        {[
          ["/reserva", t("public.reserve.title")],
          ["/estado", t("public.status.title")],
          ["/ayuda", t("public.help.title")],
          ["/privacidad", t("public.footer.privacy")],
          ["/terminos", t("public.footer.terms")],
        ].map(([href, label]) => (
          <Link key={href} href={href!} className="py-1 text-ink-2 underline-offset-4 hover:text-ink hover:underline">
            {label}
          </Link>
        ))}
      </nav>
      <p className="font-medium text-ink-2">Synthetic Capital · {BRAND_DESCRIPTOR}</p>
      {children}
    </footer>
  );
}

/** A public page's title and the sentence under it. */
export function PublicHeading({ title, intro }: { title: string; intro?: string }) {
  return (
    <div className="max-w-2xl space-y-3 pb-8">
      <h1 className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl">{title}</h1>
      {intro ? <p className="leading-relaxed text-ink-2">{intro}</p> : null}
    </div>
  );
}
