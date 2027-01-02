import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function NotificationsLoading() {
  return (
    <PageLoading label={t("inbox.loading")}>
      <PageHeading title={t("inbox.notifications")} />
      <CardSlot rows={5} />
    </PageLoading>
  );
}
