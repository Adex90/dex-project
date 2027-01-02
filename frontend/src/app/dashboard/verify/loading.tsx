import { CardSlot, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

/* Which heading applies (a person or a company) is not known yet: the card's room only. */
export default function VerifyLoading() {
  return (
    <PageLoading label={t("verify.loading")}>
      <CardSlot height="h-64" />
    </PageLoading>
  );
}
