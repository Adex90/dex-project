"use client";

import { PageError } from "@/components/page-error";
import { t } from "@/lib/i18n";
import { LOCALE } from "@/lib/i18n/format";

import "./globals.css";

/** The root layout itself failed: this replaces it, so it brings its own document. */
export default function GlobalError({ reset }: { error: Error; reset: () => void }) {
  return (
    <html lang={LOCALE} data-theme="hueso">
      <head>
        <title>{t("shell.error.title")}</title>
      </head>
      <body className="min-h-dvh font-sans antialiased">
        <PageError retry={reset} />
      </body>
    </html>
  );
}
