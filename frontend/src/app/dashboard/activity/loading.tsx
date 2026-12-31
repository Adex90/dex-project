import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function ActivityLoading() {
  return (
    <PageLoading label={t("ui.loading_page")}>
      <PageHeading
        eyebrow={t("inbox.activity")}
        title={t("inbox.every_movement_of_your_money")}
        body={t("inbox.deposits_withdrawals_trades_and_fixed_term")}
      />
      <CardSlot rows={6} />
    </PageLoading>
  );
}
