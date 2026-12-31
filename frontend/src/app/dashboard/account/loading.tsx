import { CardSlot, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

/** The page has no heading of its own (the header names it): its cards' titles stand in. */
export default function AccountLoading() {
  return (
    <PageLoading label={t("ui.loading_page")}>
      <div className="grid gap-4 sm:gap-6 xl:grid-cols-3">
        <CardSlot title={t("account.vault.title")} height="h-56" className="xl:col-span-2" />
        <CardSlot height="h-32" className="xl:self-start" />
        <CardSlot title={t("account.linked.title")} rows={2} className="xl:col-span-2" />
      </div>
      <CardSlot title={t("account.ledger.title")} rows={5} />
    </PageLoading>
  );
}
