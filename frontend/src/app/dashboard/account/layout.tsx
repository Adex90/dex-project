import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.account") };

export default function AccountLayout({ children }: { children: React.ReactNode }) {
  return children;
}
