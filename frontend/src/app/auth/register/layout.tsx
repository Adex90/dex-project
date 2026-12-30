import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.register.open") };

export default function RegisterLayout({ children }: { children: React.ReactNode }) {
  return children;
}
