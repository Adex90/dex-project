import { ComplianceContact } from "@/components/compliance-contact";
import { Card, CardHeader } from "@/components/ui/primitives";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Personal data and closing the account. There is no endpoint for either, nor
 * for changing the email address: these go to the compliance team by mail, and
 * the card says so instead of showing a form that would save nothing.
 */
export function DataAndAccountCard() {
  const contact = <ComplianceContact className="font-medium text-accent underline underline-offset-2" />;
  return (
    <Card data-testid="data-and-account-card">
      <CardHeader title={t("security.data.title")} />
      <div className="space-y-4 px-5 py-4 text-sm leading-relaxed text-ink-2">
        <p>{tx("security.data.rights", { contact })}</p>
        <div className="space-y-1 border-t border-rule pt-4">
          <h3 className="font-semibold text-ink">{t("security.data.close_title")}</h3>
          <p>{tx("security.data.close_body", { contact })}</p>
        </div>
      </div>
    </Card>
  );
}
