"use client";

import { useEffect } from "react";
import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";

import { PasswordCard } from "@/components/security/password-card";
import { Alert, Button } from "@/components/ui/primitives";
import { ADMIN_OPS_PATH } from "@/hooks/use-client-home";
import { useSession } from "@/hooks/use-session";
import { api } from "@/lib/api/endpoints";
import { parseRevokedCount } from "@/lib/security";
import { LOGIN_PATH } from "@/lib/session";
import type { PasswordChange } from "@/types/security";
import { t } from "@/lib/i18n";

/**
 * An operator replaces the password their account was provisioned with (risk
 * 15), before the console lets them change anything. They signed in with their
 * authenticator, so the change asks for a code from it too.
 */
export default function ChangePasswordPage() {
  const router = useRouter();
  const { hydrated, valid, token, role, logout } = useSession({ redirect: true });

  // Only operators are asked to; anyone else goes to sign in, which sends them home.
  useEffect(() => {
    if (valid && role && role !== "OPERADOR") router.replace(LOGIN_PATH);
  }, [valid, role, router]);

  if (!hydrated || !valid || !token || role !== "OPERADOR") {
    return (
      <p className="flex items-center justify-center text-sm text-muted">
        <Loader2 className="mr-2 size-4 animate-spin" aria-hidden /> {t("auth.change.checking")}
      </p>
    );
  }

  const change = async (next: PasswordChange) => {
    const body = await api.changePassword(token, next);
    router.replace(ADMIN_OPS_PATH);
    return parseRevokedCount(body) ?? 0;
  };

  return (
    <div className="space-y-4" data-testid="initial-password">
      <h1 className="sr-only">{t("auth.change.page_title")}</h1>
      <Alert tone="info" title={t("auth.change.choose")}>
        {t("auth.change.set_by_other")}
      </Alert>
      <PasswordCard twoStepEnabled onSubmit={change} />
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          logout();
          router.replace(LOGIN_PATH);
        }}
      >
        {t("auth.change.sign_out")}
      </Button>
    </div>
  );
}
