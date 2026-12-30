import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("shell.nav.beneficiaries") };

export default function BeneficiariesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
