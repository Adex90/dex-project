import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.agreements") };

export default function AgreementsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
