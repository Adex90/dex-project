import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function AgreementsLoading() {
  return (
    <PageLoading label={t("accept.loading")}>
      <PageHeading title={t("accept.agreements")} body={t("accept.the_full_text_of_each_agreement")} />
      <CardSlot rows={3} />
    </PageLoading>
  );
}
