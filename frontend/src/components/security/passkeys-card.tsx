"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { Fingerprint, KeyRound, Plus, Usb } from "lucide-react";

import { EmailCodeForm } from "@/components/security/email-code-form";
import { Alert, Button, Card, CardHeader, Skeleton, cx } from "@/components/ui/primitives";
import type { EmailCodeSent } from "@/lib/first-factor";
import { PasskeyTapNeeded } from "@/lib/passkey-prompt";
import { formatWhen, passkeyStatus, timeAgo, type PasskeyReadiness } from "@/lib/security";
import { MAX_PASSKEYS, PASSKEY_NAME_MAX, passkeyKind, passkeyNameProblem, suggestPasskeyName } from "@/lib/webauthn";
import type { Passkey, PasskeyList } from "@/types/passkeys";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Passkeys (roadmap item 19, migration 0027): sign in without a password and
 * approve withdrawals with Face ID, Touch ID, Windows Hello or a security key.
 *
 * - "Add a passkey" asks to confirm it's you first (step-up) and, for the
 *   account's first one, for a code sent to its email; then the device creates
 *   the passkey, saved under the name given here. When the browser wants a new
 *   tap after those checks (Safari), one more button opens the device's prompt.
 * - Each passkey shows where it was added, when it was last used and whether
 *   its provider syncs it (it survives losing the device) or it lives on this
 *   device or key only. Removing one asks once, and confirms it's you.
 * - With a passkey, confirming a withdrawal asks for it: the password alone no
 *   longer does.
 */

export function PasskeysCard({
  list,
  hasRecoveryCodes,
  twoStepEnabled,
  onSendCode,
  onCreate,
  onRemove,
}: {
  /** Null while loading. */
  list: PasskeyList | null;
  /** The client saved recovery codes: no need to suggest them after the first passkey. */
  hasRecoveryCodes: boolean;
  /** Without it, the only passkey is the only second factor. */
  twoStepEnabled: boolean;
  /** Emails the code the first passkey needs; null when none is. Rejects with a message in English. */
  onSendCode: (name: string) => Promise<EmailCodeSent | null>;
  /**
   * Creates and saves a passkey; rejects with `PasskeyTapNeeded`, or with a
   * message in English. Call it straight from a tap.
   */
  onCreate: (name: string, code?: { sent: EmailCodeSent; typed: string }) => Promise<Passkey>;
  /** Removes a passkey; rejects with a message in English. */
  onRemove: (passkey: Passkey) => Promise<void>;
}) {
  const readiness = usePasskeyReadiness();
  const nameId = useId();
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "success" | "error" | "info"; text: string } | null>(null);
  const [suggestCodes, setSuggestCodes] = useState(false);
  const [sent, setSent] = useState<EmailCodeSent | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [tapNeeded, setTapNeeded] = useState(false);

  // The first name to offer: the kind of device this browser runs on.
  useEffect(() => setName((current) => current || suggestPasskeyName(navigator.userAgent)), []);

  const count = list?.passkeys.length ?? 0;
  const max = list?.max ?? MAX_PASSKEYS;
  const atLimit = count >= max;
  const problem = passkeyNameProblem(name);
  const canAdd = list !== null && readiness !== "unsupported" && !atLimit && problem === null && !adding;

  const explain = (error: unknown) => (error instanceof Error ? error.message : t("security.the_passkey_could_not_be_added"));

  const create = async (code?: { sent: EmailCodeSent; typed: string }) => {
    setAdding(true);
    setStatus(null);
    setCodeError(null);
    try {
      const passkey = await onCreate(name.trim(), code);
      setSent(null);
      setTapNeeded(false);
      setStatus({ tone: "success", text: t("security.was_added_next_time_sign_in", { name: passkey.name }) });
      setSuggestCodes(!hasRecoveryCodes);
      setName(suggestPasskeyName(navigator.userAgent));
    } catch (error) {
      if (error instanceof PasskeyTapNeeded) {
        setSent(null);
        setTapNeeded(true);
      } else if (code) setCodeError(explain(error));
      else setStatus({ tone: "error", text: explain(error) });
    } finally {
      setAdding(false);
    }
  };

  const sendCode = async () => {
    setAdding(true);
    setStatus(null);
    setCodeError(null);
    let needed: EmailCodeSent | null;
    try {
      needed = await onSendCode(name.trim());
    } catch (error) {
      setStatus({ tone: "error", text: explain(error) });
      setAdding(false);
      return;
    }
    if (needed) {
      setSent(needed);
      setAdding(false);
    } else {
      await create();
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (canAdd) void sendCode();
  };

  const stop = () => {
    setSent(null);
    setTapNeeded(false);
    setCodeError(null);
    setStatus({ tone: "info", text: t("security.no_passkey_was_added") });
  };

  const remove = async (passkey: Passkey) => {
    setRemoving(passkey.id);
    setStatus(null);
    try {
      await onRemove(passkey);
      setConfirming(null);
      setStatus({
        tone: "success",
        text: t("security.was_removed_it_no_longer_signs", { name: passkey.name }),
      });
    } catch (error) {
      setStatus({ tone: "error", text: error instanceof Error ? error.message : t("security.the_passkey_could_not_be_removed") });
    } finally {
      setRemoving(null);
    }
  };

  const readinessWords = passkeyStatus(readiness);

  return (
    <Card data-testid="passkeys-card">
      <CardHeader
        title={t("security.sign_in_with_a_touch")}
        action={
          list === null ? null : (
            <span
              className={cx(
                "inline-flex items-center px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] uppercase tabular-nums",
                count > 0 ? "bg-synthetic-yellow text-black" : "border border-border text-muted",
              )}
              data-testid="passkeys-count"
            >
              {tx("security.of", { count, max })}
            </span>
          )
        }
      />

      <div className="space-y-4 px-5 py-4">
        <p className="text-sm leading-relaxed text-ink-2">
          {t("security.a_passkey_lives_on_your_phone")}
        </p>
        <p
          className={cx("text-xs", readiness === "unsupported" ? "text-warning" : "text-muted")}
          data-testid="passkey-readiness"
          data-readiness={readiness}
        >
          <span className="font-medium text-ink-2">{readinessWords.label}.</span> {readinessWords.detail}
        </p>
      </div>

      {list === null ? (
        <div className="space-y-3 border-t border-border p-5" aria-busy="true" aria-label={t("security.loading_your_passkeys")}>
          <Skeleton className="h-16 w-full" />
        </div>
      ) : list.passkeys.length === 0 ? (
        <p className="border-t border-border px-5 py-4 text-sm text-muted" data-testid="passkeys-empty">
          {t("security.no_passkeys_yet_add_one_below")}
        </p>
      ) : (
        <ul className="divide-y divide-border border-t border-border" aria-label={t("security.your_passkeys")}>
          {list.passkeys.map((passkey) => (
            <PasskeyRow
              key={passkey.id}
              passkey={passkey}
              lastFactor={count === 1 && !twoStepEnabled}
              confirming={confirming === passkey.id}
              removing={removing === passkey.id}
              disabled={(removing !== null && removing !== passkey.id) || adding}
              onAsk={() => {
                setStatus(null);
                setConfirming(passkey.id);
              }}
              onKeep={() => setConfirming(null)}
              onRemove={() => void remove(passkey)}
            />
          ))}
        </ul>
      )}

      <div className="space-y-3 border-t border-border px-5 py-4">
        {status ? (
          <Alert tone={status.tone} className="text-left">
            <span data-testid="passkeys-status">{status.text}</span>
          </Alert>
        ) : null}
        {suggestCodes ? (
          <div
            className="flex flex-col gap-2 border-y border-rule py-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="passkeys-suggest-codes"
          >
            <p className="text-xs leading-relaxed text-ink-2">
              {t("security.save_recovery_codes_too_if_this")}
            </p>
            <a
              href="#recovery-codes"
              className="shrink-0 text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            >
              {t("security.get_codes")}
            </a>
          </div>
        ) : null}

        {sent ? (
          <div className="space-y-3 border-y border-rule py-4">
            <EmailCodeForm
              sent={sent}
              busy={adding}
              error={codeError}
              onSubmit={(typed) => void create({ sent, typed })}
              onResend={() => void sendCode()}
            />
            <Button variant="secondary" className="w-full" onClick={stop} disabled={adding}>
              {t("security.cancel")}
            </Button>
          </div>
        ) : tapNeeded ? (
          <div className="space-y-3 border-y border-action py-4">
            <p className="text-sm text-ink">{t("security.you_re_confirmed_one_more_tap")}</p>
            <Button
              size="lg"
              className="w-full"
              loading={adding}
              onClick={() => void create()}
              data-testid="passkey-continue"
            >
              {adding ? null : <Fingerprint className="size-4" aria-hidden />}
              {t("security.create_the_passkey")}
            </Button>
            <Button variant="secondary" className="w-full" onClick={stop} disabled={adding}>
              {t("security.cancel")}
            </Button>
          </div>
        ) : (
          <form onSubmit={add} className="space-y-2" noValidate>
            <label htmlFor={nameId} className="block text-xs font-medium text-ink-2">
              {t("security.name_for_the_new_passkey")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={nameId}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={PASSKEY_NAME_MAX}
                autoComplete="off"
                disabled={adding || atLimit}
                placeholder={t("security.iphone_macbook_yubikey")}
                aria-invalid={name !== "" && problem !== null ? true : undefined}
                className="h-11 min-w-0 flex-1 border border-border-strong bg-bg px-3 text-sm text-ink placeholder:text-muted focus:border-synthetic-yellow focus:ring-1 focus:ring-synthetic-yellow focus:outline-none disabled:opacity-60"
                data-testid="passkey-name"
              />
              <Button
                type="submit"
                size="lg"
                loading={adding}
                disabled={!canAdd}
                className="shrink-0 bg-synthetic-yellow font-semibold tracking-wide text-black uppercase hover:bg-synthetic-yellow-hover"
                data-testid="passkey-add"
              >
                {adding ? null : <Plus className="size-4" aria-hidden />}
                {adding ? t("security.waiting_for_your_device") : t("security.add_a_passkey")}
              </Button>
            </div>
            <p className="text-xs text-muted">
              {atLimit
                ? t("security.you_have_passkeys_the_most_an", { max })
                : t("security.you_ll_confirm_it_s_you")}
            </p>
          </form>
        )}
      </div>
    </Card>
  );
}

function PasskeyRow({
  passkey,
  lastFactor,
  confirming,
  removing,
  disabled,
  onAsk,
  onKeep,
  onRemove,
}: {
  passkey: Passkey;
  /** Removing it leaves the account with its password alone. */
  lastFactor: boolean;
  confirming: boolean;
  removing: boolean;
  disabled: boolean;
  onAsk: () => void;
  onKeep: () => void;
  onRemove: () => void;
}) {
  const kind = passkeyKind(passkey);
  const [accepted, setAccepted] = useState(false);
  const Icon = kind === "Security key" ? Usb : passkey.synced ? Fingerprint : KeyRound;
  return (
    <li className="space-y-3 px-5 py-4" data-testid="passkey-row" data-passkey-id={passkey.id}>
      <div className="flex items-start gap-3">
        <Icon className="mt-0.5 size-5 shrink-0 text-ink" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 truncate text-sm font-semibold text-ink" data-testid="passkey-row-name">
              {passkey.name}
            </p>
            <span className="text-[10px] font-semibold tracking-[0.12em] text-muted uppercase">{kind}</span>
          </div>
          <p className="text-xs text-muted tabular-nums">
            {tx("security.added_from", { createdAt: formatWhen(passkey.createdAt), registeredFrom: passkey.registeredFrom })}
          </p>
          <p className="text-xs text-ink-2 tabular-nums" data-testid="passkey-last-used">
            {passkey.lastUsedAt ? (
              <>
                {tx("security.last_used", { lastUsedAt: timeAgo(passkey.lastUsedAt), mark: <span className="text-muted">
                  {" "}
                  · {passkey.uses === 1 ? t("security.uses_one") : t("security.uses_many", { n: passkey.uses })}
                </span> })}
              </>
            ) : (
              t("security.not_used_yet")
            )}
          </p>
        </div>
        {confirming ? null : (
          <Button
            variant="secondary"
            size="sm"
            onClick={onAsk}
            disabled={disabled}
            aria-label={t("security.remove", { name: passkey.name })}
            data-testid="passkey-remove"
            className="shrink-0 hover:border-danger hover:text-danger"
          >
            {t("security.remove_2")}
          </Button>
        )}
      </div>
      {confirming ? (
        <div
          className="space-y-3 border border-danger bg-danger-soft p-3"
          role="group"
          aria-label={t("security.confirm_removing", { name: passkey.name })}
        >
          <p className="text-sm text-ink">
            {tx("security.remove_it_stops_signing_in_and", { name: passkey.name })}
          </p>
          {lastFactor ? (
            <div className="space-y-2 border-t border-danger pt-3" data-testid="passkey-last-factor">
              <p className="text-sm font-medium text-ink">{t("security.only_second_factor")}</p>
              <label className="flex items-start gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-action"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                  data-testid="passkey-last-factor-accept"
                />
                <span>{t("security.only_password_accepted")}</span>
              </label>
            </div>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="danger" onClick={onRemove} loading={removing} disabled={lastFactor && !accepted} data-testid="passkey-remove-confirm">
              {t("security.remove_passkey")}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setAccepted(false);
                onKeep();
              }}
              disabled={removing}
            >
              {t("security.keep_it")}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** Whether this browser and device can create a passkey (a WebAuthn platform authenticator). */
function usePasskeyReadiness(): PasskeyReadiness {
  const [readiness, setReadiness] = useState<PasskeyReadiness>("checking");
  useEffect(() => {
    let alive = true;
    const credential = typeof window === "undefined" ? undefined : window.PublicKeyCredential;
    if (!credential || typeof credential.isUserVerifyingPlatformAuthenticatorAvailable !== "function") {
      setReadiness("unsupported");
      return;
    }
    credential.isUserVerifyingPlatformAuthenticatorAvailable().then(
      (available) => alive && setReadiness(available ? "ready" : "no-authenticator"),
      () => alive && setReadiness("unsupported"),
    );
    return () => {
      alive = false;
    };
  }, []);
  return readiness;
}
