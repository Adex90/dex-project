"use client";

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { useSession } from "@/hooks/use-session";
import { request } from "@/lib/api/client";
import type { Cliente, EstatusKyc, Rol, Sesion } from "@/lib/api/types";

export const DASHBOARD_PATH = "/dashboard";
export const ONBOARDING_PATH = "/dashboard/verify";
export const ADMIN_AML_PATH = "/admin/aml";
export const ADMIN_OPS_PATH = "/admin/operaciones";
export const MFA_SETUP_PATH = "/auth/mfa-setup";

/** For a signed-in role this app has no console for (none today; a role added to the API later). */
export const NO_CONSOLE_MESSAGE = "This app has no console for this account. Sign in with a client or staff account.";

/**
 * Where staff belong: operators go to the operations console, compliance
 * officers and auditors to the compliance console. Null for account holders
 * (and any other role).
 */
export function homeForStaff(role: Rol): string | null {
  if (role === "OPERADOR") return ADMIN_OPS_PATH;
  return role === "CUMPLIMIENTO" || role === "AUDITOR" ? ADMIN_AML_PATH : null;
}

/** The name of a staff role's console, for links ("Open the operations console"). */
export function consoleNameForStaff(role: Rol): string | null {
  if (role === "OPERADOR") return "operations console";
  return role === "CUMPLIMIENTO" || role === "AUDITOR" ? "compliance console" : null;
}

/**
 * Where an account holder belongs: the dashboard once their identity is
 * VERIFICADO, the verification wizard (/dashboard/verify) otherwise
 * (pending, in review, rejected or suspended: the wizard shows the state of
 * their KYC file).
 */
export function homeForKycStatus(status: EstatusKyc): string {
  return status === "VERIFICADO" ? DASHBOARD_PATH : ONBOARDING_PATH;
}

/**
 * Reads the client's current KYC status (GET /api/v1/yo) and returns their
 * home. If the status cannot be read, the dashboard: it reads the status
 * again on its own and keeps money movements locked until it is VERIFICADO.
 */
export async function resolveClientHome(token: string, signal?: AbortSignal): Promise<string> {
  try {
    const me = await request<Cliente>("/api/v1/yo", { token, signal });
    return homeForKycStatus(me.estatus_kyc);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return DASHBOARD_PATH;
  }
}

/**
 * Where a session that just started belongs: the operations console for
 * operators, the compliance console for officers and auditors, the dashboard
 * or onboarding for account holders (by KYC status), and null for a role
 * without a console here.
 */
export async function homeAfterSignIn(session: Sesion): Promise<string | null> {
  const staff = homeForStaff(session.rol);
  if (staff) return staff;
  if (session.rol !== "CLIENTE") return null;
  return resolveClientHome(session.sesion_id);
}

/**
 * For the sign-in and sign-up pages: sends a visitor who already holds a
 * valid client session to their home, and a staff session to its console.
 * A form that signs in calls `claim()` before it starts and navigates by
 * itself afterwards, so the form and this redirect never race; `release()`
 * hands control back if signing in fails.
 */
export function useClientHomeRedirect() {
  const router = useRouter();
  const { valid, role, token } = useSession();
  const claimed = useRef(false);

  useEffect(() => {
    if (claimed.current || !valid || !role || !token) return;
    const staffHome = homeForStaff(role);
    if (staffHome) {
      router.replace(staffHome);
      return;
    }
    if (role !== "CLIENTE") return;
    const controller = new AbortController();
    resolveClientHome(token, controller.signal).then(
      (path) => {
        if (!controller.signal.aborted && !claimed.current) router.replace(path);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [valid, role, token, router]);

  const claim = useCallback(() => {
    claimed.current = true;
  }, []);
  const release = useCallback(() => {
    claimed.current = false;
  }, []);

  return { claim, release };
}
