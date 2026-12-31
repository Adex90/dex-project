import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function ReserveLoading() {
  return (
    <PageLoading label={t("reserve.loading_the_published_snapshot")}>
      <PageHeading
        eyebrow={t("reserve.proof_of_reserve_public_snapshot")}
        title={t("reserve.solvency_explorer")}
        body={t("reserve.every_peso_we_owe_a_client")}
      />
      <CardSlot height="h-56" />
      <CardSlot title={t("reserve.the_bars_behind_the_gold")} rows={3} />
    </PageLoading>
  );
}
