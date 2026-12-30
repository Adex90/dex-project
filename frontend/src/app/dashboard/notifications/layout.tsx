import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.notifications") };

export default function NotificationsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
