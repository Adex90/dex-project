/**
 * Where a guarded page sends a visitor whose session is not usable, kept out
 * of the React hooks so `node --test` can check it.
 *
 * A session can end three ways: it reaches its local expiry, the API
 * answers 401 before that (secret rotated, sessions revoked, backend restarted
 * with a new secret), or the person signs out. The first two must land on the
 * sign-in page with the "Your session expired" notice; a sign-out, or no
 * session at all, on the plain sign-in page. Every redirect after a 401 and the
 * layout guard compute the same path, so they never race to different URLs.
 */

export const LOGIN_PATH = "/auth/login";
/** Where an operator replaces the password their account was provisioned with (risk 15). */
export const CHANGE_PASSWORD_PATH = "/auth/change-password";
export const EXPIRED_LOGIN_PATH = "/auth/login?expired=1";
/** Signed out by the inactivity timeout the client chose (Security page): the sign-in page says so. */
export const IDLE_LOGIN_PATH = "/auth/login?expired=idle";
/** Signed out because a security check locked the account (step-up, 0022): the sign-in page says so. */
export const LOCKED_LOGIN_PATH = "/auth/login?expired=locked";

export interface SessionSnapshot {
  token: string | null;
  expiresAt: string | null;
  /** The last session ended by expiry or by a 401 (not by signing out). */
  expired: boolean;
  /** ...and by the inactivity timeout in particular: the notice says so. */
  idle?: boolean;
  /** ...or by a lockout after too many failed security checks. */
  locked?: boolean;
}

/** A token whose local expiry is still ahead. */
export function isSessionUsable(s: Pick<SessionSnapshot, "token" | "expiresAt">, now = Date.now()): boolean {
  return Boolean(s.token && s.expiresAt && new Date(s.expiresAt).getTime() > now);
}

/** The sign-in URL for a session that cannot be used, or null while it can. */
export function guardRedirect(s: SessionSnapshot, now = Date.now()): string | null {
  if (isSessionUsable(s, now)) return null;
  if (s.locked) return LOCKED_LOGIN_PATH;
  if (s.idle) return IDLE_LOGIN_PATH;
  return s.expired || s.token ? EXPIRED_LOGIN_PATH : LOGIN_PATH;
}
