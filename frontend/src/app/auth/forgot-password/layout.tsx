import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.forgot.title") };

export default function ForgotPasswordLayout({ children }: { children: React.ReactNode }) {
  return children;
}
