import { ConsoleLoading } from "@/components/admin/console-loading";
import { t } from "@/lib/i18n";

export default function AmlLoading() {
  return (
    <ConsoleLoading
      label={t("ops.loading")}
      title={t("aml.aml_pld_monitoring")}
      body={t("aml.alerts_restrictions_and_four_eyes_approvals")}
      figures={[
        t("aml.pending_2_count"),
        t("aml.in_review"),
        t("aml.critical_open"),
        t("aml.frozen_clients"),
        t("aml.awaiting_second_approval"),
        t("aml.freeze_review_overdue"),
        t("aml.uif_reports_overdue"),
      ]}
    />
  );
}
