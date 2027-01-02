import type { Metadata } from "next";

import { PublicHeading, PublicShell } from "@/components/public/public-shell";
import { PublishedContracts } from "@/components/public/published-contracts";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("public.privacy.title") };

export default function PrivacyPage() {
  return (
    <PublicShell>
      <PublicHeading title={t("public.privacy.title")} intro={t("public.privacy.intro")} />
      <PublishedContracts codes={["AVISO_PRIVACIDAD"]} />
    </PublicShell>
  );
}
