"use client";

import { useApp } from "@/components/AppState";
import { OptionsCard } from "@/components/options/OptionsCard";
import { useSettings } from "@/components/settings/Settings";
import { IconInfo } from "@/components/ui/icons";
import { PageHeader, SurfaceNote } from "@/components/ui/primitives";
import { chain } from "@/lib/config";

export default function OptionsPage() {
  const { options } = useApp();
  const { t } = useSettings();
  return (
    <>
      <PageHeader title={t("page.options.title")} subtitle={t("page.options.subtitle", { chain: chain.name })} />
      {options.configured ? (
        <SurfaceNote icon={<IconInfo />} className="mb-6">
          {t("options.banner")}
        </SurfaceNote>
      ) : null}
      <OptionsCard />
    </>
  );
}
