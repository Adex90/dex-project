import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.reset.change") };

export default function ChangePasswordLayout({ children }: { children: React.ReactNode }) {
  return children;
}
