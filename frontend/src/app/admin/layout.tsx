import type { Metadata, Viewport } from "next";

import { SkipLink } from "@/components/skip-link";
import { t } from "@/lib/i18n";

/**
 * The staff consoles: /admin/aml (compliance officers and auditors) and
 * /admin/operaciones (operators). Each guards its own role in its layout;
 * neither is ever indexed.
 *
 * Both wear the "grafito" theme, and only they do: globals.css reads the
 * attribute from here for the whole page, dialogs included.
 */
export const metadata: Metadata = { title: t("shell.staff_consoles") };

/** The browser's own chrome, on the graphite ground. */
export const viewport: Viewport = { themeColor: "#141516" };

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <div data-theme="grafito" className="min-h-dvh bg-bg text-ink">
      <meta name="robots" content="noindex" />
      <SkipLink />
      {children}
    </div>
  );
}
