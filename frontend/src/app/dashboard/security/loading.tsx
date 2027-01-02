import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function SecurityLoading() {
  return (
    <PageLoading label={t("security.loading")}>
      <PageHeading title={t("security.your_devices_and_credentials")} body={t("security.see_every_device_signed_in_to")} />
      <CardSlot rows={3} />
      <CardSlot height="h-48" />
    </PageLoading>
  );
}
