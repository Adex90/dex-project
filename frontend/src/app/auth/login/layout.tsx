import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("auth.login.sign_in") };

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
