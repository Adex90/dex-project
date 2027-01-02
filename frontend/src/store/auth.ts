"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { stopActingFor } from "@/lib/acting-for";
import { api } from "@/lib/api/endpoints";
import type { ConfiguracionMfa, RegistroInput, RegistroRespuesta, ResultadoLogin, Rol, Sesion } from "@/lib/api/types";
import type { EmailProof } from "@/lib/first-factor";
import { dropAllDrafts } from "@/lib/drafts";
import { CeremonyStore, promptPasskey } from "@/lib/passkey-prompt";
import { isSessionUsable } from "@/lib/session";
import { assertionToJSON, parseCeremony, parseRequestOptions, type CredentialLike } from "@/lib/webauthn";
import { t } from "../lib/i18n/index.ts";

/** The options for signing in with a passkey, ready before the tap when the page warms them. */
export const passkeySignIn = new CeremonyStore(async () => {
  const ceremony = parseCeremony(await api.passkeySignInStart(), parseRequestOptions);
  if (!ceremony) throw new Error(t("auth.login.passkey_start_failed"));
  return ceremony;
});

/**
 * A sign-in that still needs its second step: the authenticator code
 * ("verify"), or setting up two-step verification first ("enroll", staff
 * only). Kept in memory, never in sessionStorage: a reload starts over.
 */
export interface PendingSignIn {
  kind: "verify" | "enroll";
  token: string;
  expiresAt: string;
  email: string;
}

/**
 * Session state. The JWT is not here: it travels in an HttpOnly cookie that no
 * script can read. `token` is the session's id, which every request must name
 * for that cookie to count (lib/api/client.ts). Kept in sessionStorage, so a
 * tab signs in for itself and forgets on closing.
 */
interface AuthState {
  /** The session's id; not a secret. */
  token: string | null;
  expiresAt: string | null;
  clientId: string | null;
  role: Rol | null;
  email: string | null;
  /** The last session ended by expiry or by a 401, not by signing out (see `guardRedirect`). Not persisted. */
  expired: boolean;
  /** ...by the inactivity timeout in particular. Not persisted. */
  idle: boolean;
  /** ...by a lockout after too many failed security checks (the server closed it). Not persisted. */
  locked: boolean;
  /** Not persisted. */
  pending: PendingSignIn | null;
  /** First step: a session, or the second step still to complete (see `pending`). */
  login: (email: string, password: string) => Promise<Sesion | PendingSignIn>;
  /** Second step: the code from the authenticator app, or a recovery code when the app is out of reach. */
  verifyMfa: (second: { code: string } | { recoveryCode: string }) => Promise<Sesion>;
  /**
   * Signs in with a passkey (migration 0027): no email or password, the
   * device offers the passkeys it holds for this site. Rejects with the
   * browser's error when the person cancels. Call it straight from the tap:
   * with `passkeySignIn` warm, the prompt opens before anything is awaited.
   */
  loginWithPasskey: () => Promise<Sesion>;
  /** Emails the code a first factor needs; validate with `parseEmailCodeSent`. */
  sendEmailCode: () => Promise<unknown>;
  /** Generates the secret for the authenticator app (with the enrollment token, or the session). */
  setupMfa: (proof?: EmailProof) => Promise<ConfiguracionMfa>;
  /** Confirms the first code: two-step verification is on and the session starts. */
  enableMfa: (code: string) => Promise<Sesion>;
  clearPending: () => void;
  register: (input: RegistroInput) => Promise<RegistroRespuesta>;
  /** Signing out: this tab forgets the session and the server ends it (its token stops working). */
  logout: () => void;
  /** The session expired or the API answered 401: same as logout, but the sign-in page says why. */
  expire: () => void;
  /** No activity for the client's inactivity timeout: ends the session on the server too, with the notice. */
  expireIdle: () => void;
  /** A security check locked the account and the server already closed this session: the notice says so. */
  expireLocked: () => void;
}

/**
 * Signing out in one tab signs out the same person's other tabs (a duplicated
 * tab shares the session; another may hold its own). Only in a browser: the
 * unit tests would otherwise hang on an open channel.
 */
const tabs =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("synthetic-capital.auth") : null;

/** Ends a session on the server; best effort: a session the server already ended needs nothing more. */
function endOnServer(token: string | null): void {
  if (token) void api.logout(token).catch(() => undefined);
}

const EMPTY = { token: null, expiresAt: null, clientId: null, role: null, email: null } as const;

function sessionOf(result: ResultadoLogin): Sesion {
  if (result.estado !== "OK") throw new Error(`Unexpected sign-in state: ${result.estado}`);
  const { sesion_id, expira_en, cliente_id, rol } = result;
  return { sesion_id, expira_en, cliente_id, rol };
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => {
      const start = (session: Sesion, email: string) => {
        // A new sign-in starts as the person: acting for a company is chosen again.
        stopActingFor();
        set({
          token: session.sesion_id,
          expiresAt: session.expira_en,
          clientId: session.cliente_id,
          role: session.rol,
          email,
          expired: false,
          idle: false,
          locked: false,
          pending: null,
        });
      };
      /** Who the enrollment endpoints act for: the pending enrollment, or the current session. */
      const enrolling = (): { challenge: string } | { token: string } => {
        const { pending, token } = get();
        if (pending?.kind === "enroll") return { challenge: pending.token };
        if (!token) throw new Error(t("auth.login.again_for_two_step"));
        return { token };
      };

      return {
        ...EMPTY,
        expired: false,
        idle: false,
        locked: false,
        pending: null,

        login: async (email, password) => {
          const normalized = email.trim().toLowerCase();
          const result = await api.login(email.trim(), password);
          if (result.estado === "OK") {
            const session = sessionOf(result);
            start(session, normalized);
            return session;
          }
          const pending: PendingSignIn =
            result.estado === "2FA_REQUIRED"
              ? { kind: "verify", token: result.token_mfa, expiresAt: result.expira_en, email: normalized }
              : { kind: "enroll", token: result.token_inscripcion, expiresAt: result.expira_en, email: normalized };
          set({ ...EMPTY, expired: false, idle: false, locked: false, pending });
          return pending;
        },

        verifyMfa: async (second) => {
          const pending = get().pending;
          if (pending?.kind !== "verify") throw new Error(t("auth.login.again_for_code"));
          const session = sessionOf(await api.verifyMfa(pending.token, second));
          start(session, pending.email);
          return session;
        },

        loginWithPasskey: async () => {
          const { ceremonyId, answer } = await promptPasskey(passkeySignIn, (publicKey, signal) =>
            navigator.credentials.get({ publicKey, signal }),
          );
          const result = await api.passkeySignInFinish(
            ceremonyId,
            assertionToJSON(answer as unknown as CredentialLike),
          );
          const session = sessionOf(result);
          // A passkey sign-in names no email: the profile does.
          let email = "";
          try {
            email = (await api.me(session.sesion_id)).email.trim().toLowerCase();
          } catch {
            // The dashboard loads the profile anyway; the header fills in then.
          }
          start(session, email);
          return session;
        },

        sendEmailCode: () => api.sendEmailCode(enrolling()),
        setupMfa: (proof) => api.mfaSetup(enrolling(), proof),

        enableMfa: async (code) => {
          const email = get().pending?.email ?? get().email ?? "";
          const session = sessionOf(await api.mfaEnable(enrolling(), code));
          start(session, email);
          return session;
        },

        clearPending: () => set({ pending: null }),

        register: async (input) => {
          const result = await api.register(input);
          set({
            token: result.sesion.sesion_id,
            expiresAt: result.sesion.expira_en,
            clientId: result.sesion.cliente_id,
            role: result.sesion.rol,
            email: result.cliente.email,
            expired: false,
            idle: false,
            locked: false,
            pending: null,
          });
          return result;
        },

        logout: () => {
          const { token, clientId } = get();
          if (clientId) tabs?.postMessage({ signedOut: clientId });
          dropAllDrafts();
          stopActingFor();
          set({ ...EMPTY, expired: false, idle: false, locked: false, pending: null });
          endOnServer(token);
        },
        expire: () => {
          stopActingFor();
          set({ ...EMPTY, expired: true, idle: false, locked: false, pending: null });
        },
        expireIdle: () => {
          const token = get().token;
          stopActingFor();
          set({ ...EMPTY, expired: true, idle: true, locked: false, pending: null });
          endOnServer(token);
        },
        expireLocked: () => {
          stopActingFor();
          set({ ...EMPTY, expired: true, idle: false, locked: true, pending: null });
        },
      };
    },
    {
      name: "synthetic-capital-session",
      storage: createJSONStorage(() => sessionStorage),
      // Version 0 kept the JWT itself: forget it and sign in again.
      version: 1,
      migrate: () => EMPTY,
      // No personal data in storage: the email stays in memory, asked again of the server after a reload
      // (the staff consoles show it).
      partialize: ({ token, expiresAt, clientId, role }) => ({ token, expiresAt, clientId, role }),
      onRehydrateStorage: () => (state) => {
        const token = state?.token;
        if (!token || !isSessionUsable(state)) return;
        api.me(token).then(
          (me) => {
            if (useAuthStore.getState().token === token) useAuthStore.setState({ email: me.email.trim().toLowerCase() });
          },
          () => undefined,
        );
      },
    },
  ),
);

tabs?.addEventListener("message", (event: MessageEvent<{ signedOut?: unknown }>) => {
  const { token, clientId } = useAuthStore.getState();
  if (!token || event.data?.signedOut !== clientId) return;
  dropAllDrafts();
  stopActingFor();
  useAuthStore.setState({ ...EMPTY, expired: false, idle: false, locked: false, pending: null });
  endOnServer(token);
});

export function isSessionValid(state: Pick<AuthState, "token" | "expiresAt">, now = Date.now()): boolean {
  return isSessionUsable(state, now);
}

/** A pending second step whose token has not expired yet. */
export function isPendingUsable(pending: PendingSignIn | null, now = Date.now()): pending is PendingSignIn {
  return Boolean(pending && new Date(pending.expiresAt).getTime() > now);
}
