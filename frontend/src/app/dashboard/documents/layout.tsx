import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.documents") };

export default function DocumentsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
