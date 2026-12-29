"use client";

import { Loader2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { GuardMessage, StaffHeader } from "@/components/admin/staff-header";
import { StepUpProvider } from "@/components/security/step-up-provider";
import { ADMIN_AML_PATH, ADMIN_OPS_PATH } from "@/hooks/use-client-home";
import { useSession } from "@/hooks/use-session";
import { isComplianceRole } from "@/lib/aml";
import { EXPIRED_LOGIN_PATH, LOCKED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";

/**
 * Client-side guard of the compliance console: compliance officers
 * (CUMPLIMIENTO) and auditors (AUDITOR, read-only). A convenience only: the
 * API enforces the role on every route, so a forged request from another role
 * gets 403. Operators are pointed to their own console; nothing here loads
 * for them.
 */
export default function AmlLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { hydrated, valid, token, role, email, logout } = useSession({ redirect: true });

  const signOut = () => {
    logout();
    router.replace("/auth/login");
  };

  // Approving a text for clients asks to confirm it's you: a lockout there ends the session.
  const endStepUpSession = (reason: "locked" | "expired") => {
    if (reason === "locked") useAuthStore.getState().expireLocked();
    else useAuthStore.getState().expire();
    router.replace(reason === "locked" ? LOCKED_LOGIN_PATH : EXPIRED_LOGIN_PATH);
  };

  if (!hydrated || !valid || !token) {
    return (
      <GuardMessage>
        <span className="flex items-center text-muted">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> Checking your session…
        </span>
      </GuardMessage>
    );
  }
  if (!isComplianceRole(role)) {
    return (
      <GuardMessage>
        <p className="text-ink-2">This console is for compliance officers and auditors.</p>
        {role === "OPERADOR" ? (
          <Link href={ADMIN_OPS_PATH} className="font-medium text-accent hover:underline">
            Open the operations console
          </Link>
        ) : (
          <Link href="/auth/login" onClick={logout} className="font-medium text-accent hover:underline">
            Sign out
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
        title="Compliance console"
        roleLabel={auditor ? "Auditor · read-only" : "Compliance officer"}
        roleTone={auditor ? "info" : "accent"}
        roleIcon={<ShieldCheck className="size-3" aria-hidden />}
        email={email}
        onSignOut={signOut}
      />
      <StepUpProvider token={token} onSessionEnded={endStepUpSession}>
        {children}
      </StepUpProvider>
    </div>
  );
}
