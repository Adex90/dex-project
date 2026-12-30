import type { Metadata } from "next";

import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("inbox.activity") };

export default function ActivityLayout({ children }: { children: React.ReactNode }) {
  return children;
}
