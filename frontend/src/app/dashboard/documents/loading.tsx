import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { t } from "@/lib/i18n";

export default function DocumentsLoading() {
  return (
    <PageLoading label={t("ui.loading_page")}>
      <PageHeading
        eyebrow={t("documents.document_inbox")}
        title={t("documents.statements_and_trade_confirmations")}
        body={t("documents.a_confirmation_for_every_executed_order")}
      />
      <CardSlot title={t("documents.inbox")} rows={3} />
    </PageLoading>
  );
}
