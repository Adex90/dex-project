import type { Metadata } from "next";

import { PublicHeading, PublicShell } from "@/components/public/public-shell";
import { ServiceStatus } from "@/components/public/service-status";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("public.status.title") };

export default function StatusPage() {
  return (
    <PublicShell>
      <PublicHeading title={t("public.status.title")} intro={t("public.status.intro")} />
      <ServiceStatus />
    </PublicShell>
  );
}
