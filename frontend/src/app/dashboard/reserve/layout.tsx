import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.reserve") };

export default function ReserveLayout({ children }: { children: React.ReactNode }) {
  return children;
}
