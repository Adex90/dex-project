"use client";

import { OptionsCard } from "@/components/options/OptionsCard";
import { useSettings } from "@/components/settings/Settings";
import { IconInfo } from "@/components/ui/icons";
import { PageHeader, SurfaceNote } from "@/components/ui/primitives";

export default function OptionsPage() {
  const { t } = useSettings();
  return (
    <>
      <PageHeader title={t("page.options.title")} subtitle={t("page.options.subtitle")} />
      <SurfaceNote icon={<IconInfo />} className="mb-6">
        {t("options.banner")}
      </SurfaceNote>
      <OptionsCard />
    </>
  );
}
