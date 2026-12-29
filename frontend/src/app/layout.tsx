import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";

import { LOCALE } from "@/lib/i18n/format";

import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Synthetic Capital", template: "%s · Synthetic Capital" },
  description:
    "Custody Vault & Treasury (Bóveda de Custodia Patrimonial y Tesorería). Every peso and every gram of gold in your vault is held 1:1 in custody, and you can verify it cryptographically.",
};

/** Rendered per request: each page's scripts carry that response's nonce (src/middleware.ts). */
export const dynamic = "force-dynamic";

export const viewport: Viewport = {
  // "Sovereign Gold" is dark only (globals.css): the browser chrome matches the black ground.
  themeColor: "#000000",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={LOCALE} className={`dark ${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="min-h-dvh font-sans antialiased">{children}</body>
    </html>
  );
}
