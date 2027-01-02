import type { Metadata } from "next";

import { PublicReserve } from "@/components/public/public-reserve";
import { PublicHeading, PublicShell } from "@/components/public/public-shell";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("public.reserve.title") };

export default function PublicReservePage() {
  return (
    <PublicShell>
      <PublicHeading title={t("public.reserve.title")} intro={t("public.reserve.intro")} />
      <PublicReserve />
    </PublicShell>
  );
}
