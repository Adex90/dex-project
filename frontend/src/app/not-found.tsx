import type { Metadata } from "next";

import Link from "next/link";

import { Brand } from "@/components/brand";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.not_found.title") };

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-5 px-5" data-testid="not-found">
      <Brand href="/" />
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{t("shell.not_found.title")}</h1>
        <p className="text-sm text-ink-2">{t("shell.not_found.body")}</p>
      </div>
      <Link
        href="/"
        className="text-sm font-semibold text-synthetic-yellow underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
      >
        {t("shell.not_found.home")}
      </Link>
    </main>
  );
}
