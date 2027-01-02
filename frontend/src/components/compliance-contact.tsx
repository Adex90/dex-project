import { COMPLIANCE_EMAIL } from "@/lib/config";
import { t } from "@/lib/i18n";

/**
 * The compliance team's address, as a mail link. With no address configured
 * (NEXT_PUBLIC_COMPLIANCE_EMAIL) the sentence names the team instead: no
 * placeholder mailbox is ever shown.
 */
export function ComplianceContact({ className }: { className?: string }) {
  if (!COMPLIANCE_EMAIL) return <span>{t("kyc.our_compliance_team")}</span>;
  return (
    <a href={`mailto:${COMPLIANCE_EMAIL}`} className={className}>
      {COMPLIANCE_EMAIL}
    </a>
  );
}
