import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function TransfersLoading() {
  return (
    <PageLoading label={t("transfers.loading_your_transfers")}>
      <PageHeading title={t("transfers.transfers")} body={t("transfers.every_spei_transfer_in_and_out")} />
      <CardSlot rows={5} />
    </PageLoading>
  );
}
