import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";

import { t } from "@/lib/i18n";
import { LOCALE } from "@/lib/i18n/format";
import { siteOrigin } from "@/lib/site";

import "./globals.css";
import { ConnectionBanner } from "@/components/layout/connection-banner";

export async function generateMetadata(): Promise<Metadata> {
  const description = t("shell.metadata.description");
  return {
    metadataBase: new URL(await siteOrigin()),
    title: { default: "Synthetic Capital", template: "%s · Synthetic Capital" },
    description,
    openGraph: { siteName: "Synthetic Capital", locale: "es_MX", type: "website", description },
  };
}

/** Rendered per request: each page's scripts carry that response's nonce (src/middleware.ts). */
export const dynamic = "force-dynamic";

/** The browser's own chrome wears the "hueso" ground; app/admin/layout.tsx has the consoles' graphite. */
export const viewport: Viewport = { themeColor: "#f6f3ec" };

/*
 * Fonts: Geist, self-hosted by its package (the CSP allows `font-src 'self'`
 * only, so no Google Fonts and no CDN).
 *
 * To change them once the license (SIL OFL 1.1) of the chosen family is
 * confirmed and its .woff2 files are here:
 *   1. put the files and their OFL.txt in src/app/fonts/;
 *   2. import localFont from "next/font/local" and declare, for each family:
 *        const sans = localFont({
 *          src: [{ path: "./fonts/<Family>-Variable.woff2", weight: "100 900", style: "normal" }],
 *          variable: "--font-sans-local", display: "swap",
 *        });
 *   3. put the two variables on <html> in place of Geist's, and point
 *      --font-sans and --font-mono at them in globals.css;
 *   4. remove the `geist` package.
 */

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={LOCALE} data-theme="hueso" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="min-h-dvh font-sans antialiased">
        {children}
        <ConnectionBanner />
      </body>
    </html>
  );
}
