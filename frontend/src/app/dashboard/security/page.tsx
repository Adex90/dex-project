"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { useDashboard } from "@/components/layout/dashboard-shell";
import { DataAndAccountCard } from "@/components/security/data-and-account-card";
import { PasskeysCard } from "@/components/security/passkeys-card";
import { PasswordCard } from "@/components/security/password-card";
import { PreferencesCard } from "@/components/security/preferences-card";
import { RecoveryCodesCard } from "@/components/security/recovery-codes-card";
import { SecurityLog } from "@/components/security/security-log";
import { SessionsPanel } from "@/components/security/sessions-panel";
import { useStepUp } from "@/components/security/step-up-provider";
import { Alert, Button } from "@/components/ui/primitives";
import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { emailProof, parseEmailCodeSent, type EmailCodeSent, type EmailProof } from "@/lib/first-factor";
import { CeremonyStore, PasskeyTapNeeded, closePasskeyPrompt, promptPasskey } from "@/lib/passkey-prompt";
import { parseRecoveryCodes, parseRecoveryStatus } from "@/lib/recovery-codes";
import {
  DEFAULT_INACTIVITY_MINUTES,
  SECURITY_PATH,
  parseDeviceSessions,
  parseRevokedCount,
  parseSecurityEvents,
  parseSecurityPreferences,
} from "@/lib/security";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { StepUpCancelled } from "@/lib/step-up";
import {
  parseCeremony,
  parseCreationOptions,
  parseNewPasskey,
  parsePasskeyList,
  passkeyErrorMessage,
  registrationToJSON,
  type CredentialLike,
} from "@/lib/webauthn";
import { useAuthStore } from "@/store/auth";
import { useSecurityStore } from "@/store/security";
import type { Passkey, PasskeyList, RecoveryCodes, RecoveryStatus } from "@/types/passkeys";
import type {
  DeviceSession,
  DeviceSessions,
  InactivityMinutes,
  PasswordChange,
  SecurityEvent,
  SecurityPreferences,
} from "@/types/security";
import { t } from "@/lib/i18n";

const UNREADABLE = t("security.your_security_settings_could_not_be");

/*
 * Security: the client's devices and credentials (roadmap items 19, 20 and 21).
 *
 * - Active devices (components/security/sessions-panel.tsx): every session,
 *   this one marked "Current device"; revoke one, or sign out all the others.
 * - Passkeys (passkeys-card.tsx): add one with a name, see where each was
 *   added and when it was last used, remove one. Adding and removing confirm
 *   it's you first (step-up); the account's first one, with a code sent to its
 *   email too.
 * - Change password (password-card.tsx): the current password, and the
 *   authenticator code with two-step verification on; with only a passkey, the
 *   passkey confirms it.
 * - Recovery codes (recovery-codes-card.tsx): generate eight single-use codes,
 *   shown once, with how many are left. Generating confirms it's you first.
 * - Session security (preferences-card.tsx): the inactivity timeout and
 *   two-step verification.
 * - Recent security activity (security-log.tsx): the append-only log.
 *
 * Every action reloads the devices, the credentials and the log, so what the
 * page shows is what the server holds. A 401 means this session itself ended
 * (signed out from another device, the password changed elsewhere): sign in
 * again.
 *
 * Layout: one column on phones (devices, passkeys, password, recovery codes,
 * preferences, activity); from xl, devices, passkeys and activity in two
 * thirds, password, recovery codes and preferences in the third beside them.
 */
export default function SecurityPage() {
  const router = useRouter();
  const { token, client } = useDashboard();
  const guard = useStepUp();
  const [sessions, setSessions] = useState<DeviceSessions | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyList | null>(null);
  const [recovery, setRecovery] = useState<RecoveryStatus | null>(null);
  const [events, setEvents] = useState<SecurityEvent[] | null>(null);
  const [preferences, setPreferences] = useState<SecurityPreferences | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [twoStepOn, setTwoStepOn] = useState(false);

  const endSession = useCallback(() => {
    useAuthStore.getState().expire();
    router.replace(EXPIRED_LOGIN_PATH);
  }, [router]);

  /** Rethrows the API's error in English, after ending the session on a 401. */
  const fail = useCallback(
    (error: unknown): never => {
      if (error instanceof ApiError && error.isUnauthorized) endSession();
      throw new Error(describeError(error));
    },
    [endSession],
  );

  const loadSessionsAndLog = useCallback(
    async (signal?: AbortSignal) => {
      const [rawSessions, rawEvents, rawPasskeys, rawRecovery] = await Promise.all([
        api.sessions(token, signal),
        api.securityEvents(token, signal),
        api.passkeys(token, signal),
        api.recoveryCodes(token, signal),
      ]);
      const parsedSessions = parseDeviceSessions(rawSessions);
      const parsedEvents = parseSecurityEvents(rawEvents);
      const parsedPasskeys = parsePasskeyList(rawPasskeys);
      const parsedRecovery = parseRecoveryStatus(rawRecovery);
      if (!parsedSessions || !parsedEvents || !parsedPasskeys || !parsedRecovery) throw new Error(UNREADABLE);
      setSessions(parsedSessions);
      setEvents(parsedEvents);
      setPasskeys(parsedPasskeys);
      setRecovery(parsedRecovery);
    },
    [token],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setRefreshing(true);
      try {
        const [rawPreferences] = await Promise.all([
          api.securityPreferences(token, signal),
          loadSessionsAndLog(signal),
        ]);
        const parsed = parseSecurityPreferences(rawPreferences);
        if (!parsed) throw new Error(UNREADABLE);
        setPreferences(parsed);
        useSecurityStore.getState().setInactivityMinutes(parsed.inactivityMinutes);
        setLoadError(null);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof ApiError && error.isUnauthorized) {
          endSession();
          return;
        }
        setLoadError(describeError(error));
      } finally {
        setRefreshing(false);
      }
    },
    [token, loadSessionsAndLog, endSession],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Back from turning two-step verification on: say so once, then tidy the URL.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("two-step") !== "on") return;
    setTwoStepOn(true);
    router.replace(SECURITY_PATH);
  }, [router]);

  const afterChange = useCallback(async () => {
    try {
      await loadSessionsAndLog();
    } catch (error) {
      if (error instanceof ApiError && error.isUnauthorized) endSession();
      // The action itself succeeded; the next refresh shows the rest.
    }
  }, [loadSessionsAndLog, endSession]);

  const revoke = useCallback(
    async (session: DeviceSession) => {
      try {
        await api.revokeSession(token, session.id);
      } catch (error) {
        // Already ended elsewhere (404): the list is out of date, not wrong.
        if (error instanceof ApiError && error.status === 404) {
          await afterChange();
          throw new Error(t("security.had_already_signed_out", { device: session.device }));
        }
        fail(error);
      }
      await afterChange();
    },
    [token, afterChange, fail],
  );

  const revokeOthers = useCallback(async () => {
    let body: unknown;
    try {
      body = await api.revokeOtherSessions(token);
    } catch (error) {
      fail(error);
    }
    await afterChange();
    return parseRevokedCount(body) ?? 0;
  }, [token, afterChange, fail]);

  /**
   * A step-up-guarded request: a 401 ends the session, closing the check
   * says nothing was done, and any other refusal comes back in English.
   */
  const guarded = useCallback(
    async <T,>(run: () => Promise<T>, check: { action: string; detail?: string; cancelled: string }): Promise<T> => {
      try {
        return await guard(run, check);
      } catch (error) {
        if (error instanceof StepUpCancelled) throw error;
        return fail(error);
      }
    },
    [guard, fail],
  );

  const changePassword = useCallback(
    async (change: PasswordChange) => {
      let body: unknown;
      try {
        body = await guarded(() => api.changePassword(token, change), {
          action: t("security.change_your_password"),
          detail: t("security.every_other_device_is_signed_out"),
          cancelled: t("security.not_confirmed_your_password_did_not"),
        });
      } finally {
        await afterChange(); // a refused try is in the log too
      }
      return parseRevokedCount(body) ?? 0;
    },
    [token, afterChange, guarded],
  );

  // Adding a passkey: with neither a passkey nor two-step verification yet, a
  // code sent to the account's email first; then the device creates it.
  const adding = useRef<{ name: string; proof?: EmailProof }>({ name: "" });
  const addCheck = useCallback(
    () => ({
      action: t("security.add_a_passkey"),
      detail: t("security.for_signing_in_and_approving_withdrawals", { name: adding.current.name }),
      cancelled: t("security.not_confirmed_no_passkey_was_added"),
    }),
    [],
  );
  const registrations = useMemo(
    () =>
      new CeremonyStore(async () => {
        const body = await guarded(() => api.passkeyRegisterStart(token, adding.current.proof), addCheck());
        const ceremony = parseCeremony(body, parseCreationOptions);
        if (!ceremony) throw new Error(t("security.adding_a_passkey_could_not_start"));
        return ceremony;
      }),
    [token, guarded, addCheck],
  );
  useEffect(() => closePasskeyPrompt, []);

  const strongFactor = (passkeys?.passkeys.length ?? 0) > 0 || (preferences?.twoStepEnabled ?? false);

  const sendPasskeyCode = useCallback(
    async (name: string): Promise<EmailCodeSent | null> => {
      adding.current = { name };
      if (strongFactor) return null;
      const sent = parseEmailCodeSent(await guarded(() => api.sendEmailCode({ token }), addCheck()));
      if (!sent) throw new Error(t("security.adding_a_passkey_could_not_start"));
      return sent === "not-needed" ? null : sent;
    },
    [token, guarded, addCheck, strongFactor],
  );

  const createPasskey = useCallback(
    async (name: string, code?: { sent: EmailCodeSent; typed: string }): Promise<Passkey> => {
      if (code) adding.current = { name, proof: emailProof(code.sent, code.typed) };
      let created;
      try {
        created = await promptPasskey(registrations, (publicKey, signal) =>
          navigator.credentials.create({ publicKey, signal }),
        );
      } catch (error) {
        if (error instanceof PasskeyTapNeeded || error instanceof StepUpCancelled) throw error;
        throw new Error(passkeyErrorMessage(error) ?? describeError(error));
      }
      const body = await guarded(
        () =>
          api.passkeyRegisterFinish(
            token,
            created.ceremonyId,
            name,
            registrationToJSON(created.answer as unknown as CredentialLike),
          ),
        addCheck(),
      );
      await afterChange();
      const passkey = parseNewPasskey(body);
      if (!passkey) throw new Error(t("security.the_passkey_was_added_but_its"));
      return passkey;
    },
    [token, guarded, addCheck, registrations, afterChange],
  );

  const removePasskey = useCallback(
    async (passkey: Passkey) => {
      try {
        await guard(() => api.revokePasskey(token, passkey.id), {
          action: t("security.remove_the_passkey", { name: passkey.name }),
          detail: t("security.it_stops_signing_in_and_approving"),
          cancelled: t("security.not_confirmed_the_passkey_was_kept"),
        });
      } catch (error) {
        if (error instanceof StepUpCancelled) throw error;
        // Already removed elsewhere (404): the list is out of date, not wrong.
        if (error instanceof ApiError && error.status === 404) {
          await afterChange();
          throw new Error(t("security.had_already_been_removed", { name: passkey.name }));
        }
        fail(error);
      }
      await afterChange();
    },
    [token, guard, afterChange, fail],
  );

  const generateCodes = useCallback(async (): Promise<RecoveryCodes> => {
    const replacing = recovery !== null && recovery.generatedAt !== null;
    const body = await guarded(() => api.generateRecoveryCodes(token), {
      action: replacing ? t("security.generate_new_recovery_codes") : t("security.generate_recovery_codes"),
      detail: replacing ? t("security.your_current_codes_stop_working") : t("security.eight_single_use_codes_shown_once"),
      cancelled: t("security.not_confirmed_your_recovery_codes_did"),
    });
    const codes = parseRecoveryCodes(body);
    await afterChange();
    if (!codes) throw new Error(t("security.new_codes_were_generated_but_could"));
    return codes;
  }, [token, guarded, afterChange, recovery]);

  const saveTimeout = useCallback(
    async (minutes: InactivityMinutes) => {
      let body: unknown;
      try {
        body = await api.saveSecurityPreferences(token, minutes);
      } catch (error) {
        fail(error);
      }
      const parsed = parseSecurityPreferences(body);
      if (!parsed) throw new Error(UNREADABLE);
      setPreferences(parsed);
      useSecurityStore.getState().setInactivityMinutes(parsed.inactivityMinutes);
      await afterChange();
    },
    [token, afterChange, fail],
  );

  return (
    <div className="space-y-10 sm:space-y-14" data-testid="security-page">
      <div className="space-y-1">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">{t("security.security_center")}</p>
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{t("security.your_devices_and_credentials")}</h2>
        <p className="max-w-2xl text-sm text-muted">
          {t("security.see_every_device_signed_in_to")}
        </p>
      </div>

      {twoStepOn ? (
        <Alert tone="success" title={t("security.two_step_verification_is_on")}>
          {t("security.every_sign_in_now_asks_for")}
        </Alert>
      ) : null}
      {loadError ? (
        <Alert tone="error" title={t("security.could_not_load_your_security_settings")}>
          {loadError}{" "}
          <Button variant="ghost" size="sm" onClick={() => void load()}>
            {t("security.retry")}
          </Button>
        </Alert>
      ) : null}

      {/* One column on phones in this order; from xl the controls take the third column, beside the rest. */}
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
        <div className="min-w-0 xl:col-span-2">
          <SessionsPanel
            sessions={sessions?.sessions ?? null}
            inactivityMinutes={
              sessions?.inactivityMinutes ?? preferences?.inactivityMinutes ?? DEFAULT_INACTIVITY_MINUTES
            }
            refreshing={refreshing}
            onRefresh={() => void load()}
            onRevoke={revoke}
            onRevokeOthers={revokeOthers}
          />
        </div>
        <div className="min-w-0 xl:col-span-2">
          <PasskeysCard
            list={passkeys}
            hasRecoveryCodes={recovery !== null && recovery.remaining > 0}
            twoStepEnabled={preferences?.twoStepEnabled ?? false}
            onSendCode={sendPasskeyCode}
            onCreate={createPasskey}
            onRemove={removePasskey}
          />
        </div>
        <div className="min-w-0 space-y-6 xl:col-start-3 xl:row-span-3 xl:row-start-1">
          <PasswordCard twoStepEnabled={preferences?.twoStepEnabled ?? false} onSubmit={changePassword} />
          <RecoveryCodesCard
            status={recovery}
            strongFactor={strongFactor}
            account={client?.email ?? null}
            onGenerate={generateCodes}
          />
          <PreferencesCard preferences={preferences} onSaveTimeout={saveTimeout} />
          <DataAndAccountCard />
        </div>
        <div className="min-w-0 xl:col-span-2">
          <SecurityLog events={events} />
        </div>
      </div>
    </div>
  );
}
