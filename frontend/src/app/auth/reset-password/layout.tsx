import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.reset.choose") };

export default function ResetPasswordLayout({ children }: { children: React.ReactNode }) {
  return children;
}
