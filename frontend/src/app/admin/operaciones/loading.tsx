import { ConsoleLoading } from "@/components/admin/console-loading";
import { t } from "@/lib/i18n";

export default function OperationsLoading() {
  return (
    <ConsoleLoading
      label={t("ops.loading")}
      title={t("ops.operations")}
      body={t("ops.kyc_reviews_of_individuals_and_companies")}
      figures={[
        t("ops.files_in_review"),
        t("ops.declared_pep"),
        t("ops.company_records"),
        t("ops.clarifications_open"),
        t("ops.in_review"),
        t("ops.due_within_7_days"),
        t("ops.overdue"),
      ]}
    />
  );
}
