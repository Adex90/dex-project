"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";

import { GuardMessage, StaffHeader } from "@/components/admin/staff-header";
import { PasskeysCard } from "@/components/security/passkeys-card";
import { StepUpProvider, useStepUp } from "@/components/security/step-up-provider";
import { Alert } from "@/components/ui/primitives";
import { homeForStaff } from "@/hooks/use-client-home";
import { usePasskeys } from "@/hooks/use-passkeys";
import { useSession } from "@/hooks/use-session";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { EXPIRED_LOGIN_PATH, LOCKED_LOGIN_PATH, LOGIN_PATH } from "@/lib/session";
import { StepUpCancelled } from "@/lib/step-up";
import { parsePasskeyList } from "@/lib/webauthn";
import { useAuthStore } from "@/store/auth";
import type { PasskeyList } from "@/types/passkeys";
import type { StepUpRequest } from "@/types/step-up";

/** The passkeys of a staff member: only the approved models, on top of their authenticator app. */
function StaffPasskeys({ token, onEnd }: { token: string; onEnd: () => void }) {
  const guard = useStepUp();
  const [list, setList] = useState<PasskeyList | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const parsed = parsePasskeyList(await api.passkeys(token));
      if (!parsed) throw new Error("Your passkeys could not be read. Reload the page.");
      setList(parsed);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.isUnauthorized) onEnd();
      else setError(describeError(e));
    }
  }, [token, onEnd]);
  useEffect(() => void load(), [load]);

  const guarded = useCallback(
    async <T,>(run: () => Promise<T>, check: StepUpRequest): Promise<T> => {
      try {
        return await guard(run, check);
      } catch (e) {
        if (e instanceof StepUpCancelled) throw e;
        if (e instanceof ApiError && e.isUnauthorized) onEnd();
        throw new Error(describeError(e));
      }
    },
    [guard, onEnd],
  );
  // Staff always have two-step verification: no emailed code.
  const keys = usePasskeys({
    token,
    guarded,
    strongFactor: true,
    afterChange: load,
    use: "your second step and sensitive actions",
    staff: true,
  });

  return (
    <main className="mx-auto max-w-3xl space-y-5 px-4 py-6 sm:px-6" data-testid="staff-security">
      <h1 className="text-lg font-semibold tracking-tight text-ink">Your sign-in</h1>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <PasskeysCard list={list} hasRecoveryCodes onSendCode={keys.sendCode} onCreate={keys.create} onRemove={keys.remove} />
    </main>
  );
}

/**
 * /admin/security: any staff member's own passkeys (risks 2 and 47, migration
 * 0040). A convenience only: the API and the database refuse a model that is
 * not approved, or one its maker did not attest.
 */
export default function StaffSecurityPage() {
  const router = useRouter();
  const { hydrated, valid, token, role, email, logout } = useSession({ redirect: true });
  const home = role ? homeForStaff(role) : null;

  useEffect(() => {
    if (valid && role === "CLIENTE") router.replace("/dashboard/security");
  }, [valid, role, router]);

  const end = useCallback(
    (reason: "locked" | "expired" = "expired") => {
      if (reason === "locked") useAuthStore.getState().expireLocked();
      else useAuthStore.getState().expire();
      router.replace(reason === "locked" ? LOCKED_LOGIN_PATH : EXPIRED_LOGIN_PATH);
    },
    [router],
  );
  const expire = useCallback(() => end(), [end]);

  if (!hydrated || !valid || !token || home === null) {
    return (
      <GuardMessage>
        <span className="flex items-center text-muted">
          <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> Checking your session…
        </span>
      </GuardMessage>
    );
  }
  return (
    <div className="min-h-dvh">
      <StaffHeader
        home={home}
        title="Your sign-in"
        roleLabel="Staff"
        roleTone="accent"
        roleIcon={<ShieldCheck className="size-3" aria-hidden />}
        email={email}
        onSignOut={() => {
          logout();
          router.replace(LOGIN_PATH);
        }}
      />
      <StepUpProvider token={token} onSessionEnded={end}>
        <StaffPasskeys token={token} onEnd={expire} />
      </StepUpProvider>
    </div>
  );
}
