import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.treasury") };

export default function TreasuryLayout({ children }: { children: React.ReactNode }) {
  return children;
}
