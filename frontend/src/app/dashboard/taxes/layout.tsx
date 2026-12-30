import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.taxes") };

export default function TaxesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
