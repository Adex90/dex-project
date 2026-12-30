import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.security") };

export default function SecurityLayout({ children }: { children: React.ReactNode }) {
  return children;
}
