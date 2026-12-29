"use client";

import { useEffect } from "react";
import { BadgeCheck, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { StepUpProvider } from "@/components/security/step-up-provider";
import { GuardMessage, StaffHeader } from "@/components/admin/staff-header";
import { ADMIN_OPS_PATH, homeForStaff, resolveClientHome } from "@/hooks/use-client-home";
import { useSession } from "@/hooks/use-session";
import { EXPIRED_LOGIN_PATH, LOCKED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";

/**
 * Client-side guard of the operations console: operators (OPERADOR) only,
 * who signed in with their authenticator (the API refuses a staff session
 * without it, MFA_REQUERIDO). Anyone else is sent where they belong before
 * anything of the console loads: an account holder to their dashboard (or the
 * verification wizard), a compliance officer or auditor to the compliance
 * console. A convenience only: every /api/v1/operaciones route checks the role
 * and answers 403 to any other.
 */
export default function OperationsLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { hydrated, valid, token, role, email, logout } = useSession({ redirect: true });

  const signOut = () => {
    logout();
    router.replace("/auth/login");
  };

  // Approving asks to confirm it's you: a lockout there ends the session, and the sign-in page says why.
  const endStepUpSession = (reason: "locked" | "expired") => {
    if (reason === "locked") useAuthStore.getState().expireLocked();
    else useAuthStore.getState().expire();
    router.replace(reason === "locked" ? LOCKED_LOGIN_PATH : EXPIRED_LOGIN_PATH);
  };

  // Account holders and compliance staff go to their own home.
  useEffect(() => {
    if (!valid || !token || !role || role === "OPERADOR") return;
    const staffHome = homeForStaff(role);
    if (staffHome) {
      router.replace(staffHome);
      return;
    }
    if (role !== "CLIENTE") return;
    const controller = new AbortController();
    resolveClientHome(token, controller.signal).then(
      (path) => {
        if (!controller.signal.aborted) router.replace(path);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [valid, token, role, router]);

  if (!hydrated || !valid || !token) {
    return (
      <GuardMessage>
        <span className="flex items-center text-muted">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> Checking your session…
        </span>
      </GuardMessage>
    );
  }
  if (role !== "OPERADOR") {
    const elsewhere = role === "CLIENTE" || (role !== null && homeForStaff(role) !== null);
    return (
      <GuardMessage>
        <p className="text-ink-2">This console is for operators.</p>
        {elsewhere ? (
          <p className="flex items-center text-muted" role="status">
            <Loader2 className="mr-2 size-4 animate-spin" aria-hidden />
            {role === "CLIENTE" ? "Taking you to your account…" : "Taking you to the compliance console…"}
          </p>
        ) : (
          <Link href="/auth/login" onClick={logout} className="font-medium text-accent hover:underline">
            Sign out
          </Link>
        )}
      </GuardMessage>
    );
  }
  return (
    <div className="min-h-dvh">
      <StaffHeader
        home={ADMIN_OPS_PATH}
        title="Operations console"
        roleLabel="Operator"
        roleTone="accent"
        roleIcon={<BadgeCheck className="size-3" aria-hidden />}
        email={email}
        onSignOut={signOut}
      />
      <StepUpProvider token={token} onSessionEnded={endStepUpSession}>
        {children}
      </StepUpProvider>
    </div>
  );
}
