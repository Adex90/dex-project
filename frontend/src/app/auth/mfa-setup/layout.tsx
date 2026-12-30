import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.mfa.title") };

export default function MfaSetupLayout({ children }: { children: React.ReactNode }) {
  return children;
}
