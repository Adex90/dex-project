"use client";

import { Loader2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { GuardMessage, StaffHeader } from "@/components/admin/staff-header";
import { ADMIN_AML_PATH, ADMIN_OPS_PATH } from "@/hooks/use-client-home";
import { useSession } from "@/hooks/use-session";
import { isComplianceRole } from "@/lib/aml";
import { t } from "@/lib/i18n";

/**
 * Client-side guard of the compliance console: compliance officers
 * (CUMPLIMIENTO) and auditors (AUDITOR, read-only). A convenience only: the
 * API enforces the role on every route, so a forged request from another role
 * gets 403. Operators are pointed to their own console; nothing here loads
 * for them.
 */
export default function AmlLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { hydrated, valid, role, email, logout } = useSession({ redirect: true });

  const signOut = () => {
    logout();
    router.replace("/auth/login");
  };

  if (!hydrated || !valid) {
    return (
      <GuardMessage>
        <span className="flex items-center text-muted">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />{" "}{t("aml.checking_your_session")}
        </span>
      </GuardMessage>
    );
  }
  if (!isComplianceRole(role)) {
    return (
      <GuardMessage>
        <p className="text-ink-2">{t("aml.this_console_is_for_compliance_officers")}</p>
        {role === "OPERADOR" ? (
          <Link href={ADMIN_OPS_PATH} className="font-medium text-accent hover:underline">
            {t("aml.open_the_operations_console")}
          </Link>
        ) : (
          <Link href="/auth/login" onClick={logout} className="font-medium text-accent hover:underline">
            {t("aml.sign_out")}
          </Link>
        )}
      </GuardMessage>
    );
  }
  const auditor = role === "AUDITOR";
  return (
    <div className="min-h-dvh">
      <StaffHeader
        home={ADMIN_AML_PATH}
        title={t("aml.compliance_console")}
        roleLabel={auditor ? t("aml.auditor_read_only") : t("aml.compliance_officer")}
        roleTone={auditor ? "info" : "accent"}
        roleIcon={<ShieldCheck className="size-3" aria-hidden />}
        email={email}
        onSignOut={signOut}
      />
      {children}
    </div>
  );
}
