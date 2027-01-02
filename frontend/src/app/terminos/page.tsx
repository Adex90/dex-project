import type { Metadata } from "next";

import { PublicHeading, PublicShell } from "@/components/public/public-shell";
import { PublishedContracts } from "@/components/public/published-contracts";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("public.terms.title") };

export default function TermsPage() {
  return (
    <PublicShell>
      <PublicHeading title={t("public.terms.title")} intro={t("public.terms.intro")} />
      <PublishedContracts codes={["IFPE_CUENTA", "FIDEICOMISO_ORO", "BROKER_MERCADO", "SOFOM_MUTUO"]} />
    </PublicShell>
  );
}
