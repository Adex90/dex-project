import { CardSlot, PageHeading, PageLoading } from "@/components/layout/page-loading";
import { MODULOS_PROTOTIPO } from "@/lib/config";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

export default function TaxesLoading() {
  return (
    <PageLoading label={t("ui.loading_page")}>
      <PageHeading
        eyebrow={t("taxes.tax_center")}
        title={t("taxes.your_taxes_from_the_ledgers")}
        body={tx("taxes.your_fiscal_status_what_you_realized", { choice: MODULOS_PROTOTIPO ? t("taxes.and_w_8ben") : "" })}
      />
      <div className="grid gap-6 xl:grid-cols-3">
        <CardSlot height="h-96" className="xl:col-span-2" />
        <CardSlot height="h-96" />
      </div>
    </PageLoading>
  );
}
