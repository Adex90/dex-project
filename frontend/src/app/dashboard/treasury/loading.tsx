import { CardSlot, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

/** A company sees its people here, a person their roles: which one is known only with the data, so the title is the page's. */
export default function TreasuryLoading() {
  return (
    <PageLoading label={t("treasury.loading_your_treasury")}>
      <div className="grid gap-6 xl:grid-cols-3">
        <CardSlot title={t("treasury.people_and_roles")} rows={6} className="xl:col-span-2" />
        <CardSlot height="h-64" />
      </div>
    </PageLoading>
  );
}
