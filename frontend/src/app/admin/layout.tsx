import type { Metadata } from "next";

import { t } from "@/lib/i18n";

/**
 * The staff consoles: /admin/aml (compliance officers and auditors) and
 * /admin/operaciones (operators). Each guards its own role in its layout;
 * neither is ever indexed.
 */
export const metadata: Metadata = { title: t("shell.staff_consoles") };

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <meta name="robots" content="noindex" />
      {children}
    </>
  );
}
