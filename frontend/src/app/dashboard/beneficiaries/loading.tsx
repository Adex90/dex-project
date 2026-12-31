import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function BeneficiariesLoading() {
  return (
    <PageLoading label={t("beneficiaries.loading")}>
      <PageHeading title={t("beneficiaries.who_receives_your_account")} />
      <CardSlot rows={3} />
    </PageLoading>
  );
}
