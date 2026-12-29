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
  onSendCode,
  onCreate,
  onRemove,
}: {
  /** Null while loading. */
  list: PasskeyList | null;
  /** The client saved recovery codes: no need to suggest them after the first passkey. */
  hasRecoveryCodes: boolean;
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

  // Staff (migration 0040): only the models the bank approved, and always after the password.
  const models = list?.approvedModels;
  const noModels = models !== undefined && models.length === 0;
  const count = list?.passkeys.length ?? 0;
  const max = list?.max ?? MAX_PASSKEYS;
  const atLimit = count >= max;
  const problem = passkeyNameProblem(name);
  const canAdd = list !== null && readiness !== "unsupported" && !atLimit && problem === null && !adding;

  const explain = (error: unknown) => (error instanceof Error ? error.message : "The passkey could not be added.");

  const create = async (code?: { sent: EmailCodeSent; typed: string }) => {
    setAdding(true);
    setStatus(null);
    setCodeError(null);
    try {
      const passkey = await onCreate(name.trim(), code);
      setSent(null);
      setTapNeeded(false);
      setStatus({
        tone: "success",
        text: `“${passkey.name}” was added. Next time, ${models ? "use it after your password" : "sign in with it"}.`,
      });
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
    setStatus({ tone: "info", text: "No passkey was added." });
  };

  const remove = async (passkey: Passkey) => {
    setRemoving(passkey.id);
    setStatus(null);
    try {
      await onRemove(passkey);
      setConfirming(null);
      setStatus({
        tone: "success",
        text: `“${passkey.name}” was removed. It no longer signs in or approves anything.`,
      });
    } catch (error) {
      setStatus({ tone: "error", text: error instanceof Error ? error.message : "The passkey could not be removed." });
    } finally {
      setRemoving(null);
    }
  };

  const readinessWords = passkeyStatus(readiness);

  return (
    <Card data-testid="passkeys-card">
      <CardHeader
        icon={<Fingerprint className="size-[18px]" aria-hidden />}
        eyebrow="Passkeys"
        title="Sign in with a touch"
        action={
          list === null ? null : (
            <span
              className={cx(
                "inline-flex items-center px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] uppercase tabular-nums",
                count > 0 ? "bg-synthetic-yellow text-black" : "border border-border text-muted",
              )}
              data-testid="passkeys-count"
            >
              {count} of {max}
            </span>
          )
        }
      />

      <div className="space-y-4 px-5 py-4">
        <p className="text-sm leading-relaxed text-ink-2">
          {models
            ? "An approved security key confirms it's you after your password, and before sensitive actions. Unlike a code, it cannot be used on a fake site. Your authenticator app stays on as well."
            : "A passkey lives on your phone, computer or security key and opens with Face ID, Touch ID, Windows Hello or the device's PIN. Use it to sign in without a password and to approve withdrawals. Your face or fingerprint never leaves the device."}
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
        <div className="space-y-3 border-t border-border p-5" aria-busy="true" aria-label="Loading your passkeys">
          <Skeleton className="h-16 w-full" />
        </div>
      ) : list.passkeys.length === 0 ? (
        <p className="border-t border-border px-5 py-4 text-sm text-muted" data-testid="passkeys-empty">
          {models
            ? "No passkeys yet. You confirm it's you with your authenticator app."
            : "No passkeys yet. Add one below: signing in and approving withdrawals then take a touch."}
        </p>
      ) : (
        <ul className="divide-y divide-border border-t border-border" aria-label="Your passkeys">
          {list.passkeys.map((passkey) => (
            <PasskeyRow
              key={passkey.id}
              passkey={passkey}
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
            className="flex flex-col gap-2 border border-synthetic-yellow/40 bg-synthetic-yellow/5 p-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="passkeys-suggest-codes"
          >
            <p className="text-xs leading-relaxed text-ink-2">
              Save recovery codes too: if this device is ever lost, a code still lets you confirm it&apos;s you.
            </p>
            <a
              href="#recovery-codes"
              className="shrink-0 text-xs font-semibold tracking-[0.14em] text-synthetic-yellow uppercase hover:underline focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none"
            >
              Get codes
            </a>
          </div>
        ) : null}

        {models && !noModels ? (
          <p className="text-xs text-muted" data-testid="passkeys-models">
            Approved models: {models.join(", ")}.
          </p>
        ) : null}
        {noModels ? (
          <p className="text-sm text-muted" data-testid="passkeys-no-models">
            No security key model has been approved for staff yet, so none can be added.
          </p>
        ) : sent ? (
          <div className="space-y-3 border border-border bg-black/40 p-4">
            <EmailCodeForm
              sent={sent}
              busy={adding}
              error={codeError}
              onSubmit={(typed) => void create({ sent, typed })}
              onResend={() => void sendCode()}
            />
            <Button variant="secondary" className="w-full" onClick={stop} disabled={adding}>
              Cancel
            </Button>
          </div>
        ) : tapNeeded ? (
          <div className="space-y-3 border border-synthetic-yellow/40 bg-synthetic-yellow/5 p-4">
            <p className="text-sm text-ink">You&apos;re confirmed. One more tap opens your device&apos;s prompt.</p>
            <Button
              size="lg"
              className="w-full"
              loading={adding}
              onClick={() => void create()}
              data-testid="passkey-continue"
            >
              {adding ? null : <Fingerprint className="size-4" aria-hidden />}
              Create the passkey
            </Button>
            <Button variant="secondary" className="w-full" onClick={stop} disabled={adding}>
              Cancel
            </Button>
          </div>
        ) : (
          <form onSubmit={add} className="space-y-2" noValidate>
            <label htmlFor={nameId} className="block text-xs font-medium text-ink-2">
              Name for the new passkey
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={nameId}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={PASSKEY_NAME_MAX}
                autoComplete="off"
                disabled={adding || atLimit}
                placeholder="iPhone, MacBook, YubiKey…"
                aria-invalid={name !== "" && problem !== null ? true : undefined}
                className="h-11 min-w-0 flex-1 border border-border-strong bg-black px-3 text-sm text-ink placeholder:text-muted/50 focus:border-synthetic-yellow focus:ring-1 focus:ring-synthetic-yellow focus:outline-none disabled:opacity-60"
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
                {adding ? "Waiting for your device…" : "Add a passkey"}
              </Button>
            </div>
            <p className="text-xs text-muted">
              {atLimit
                ? `You have ${max} passkeys, the most an account can hold. Remove one to add another.`
                : "You'll confirm it's you first, then your device asks for your face, fingerprint or PIN."}
            </p>
          </form>
        )}
      </div>
    </Card>
  );
}

function PasskeyRow({
  passkey,
  confirming,
  removing,
  disabled,
  onAsk,
  onKeep,
  onRemove,
}: {
  passkey: Passkey;
  confirming: boolean;
  removing: boolean;
  disabled: boolean;
  onAsk: () => void;
  onKeep: () => void;
  onRemove: () => void;
}) {
  const kind = passkeyKind(passkey);
  const Icon = kind === "Security key" ? Usb : passkey.synced ? Fingerprint : KeyRound;
  return (
    <li className="space-y-3 px-5 py-4" data-testid="passkey-row" data-passkey-id={passkey.id}>
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center border border-synthetic-yellow/40 bg-synthetic-yellow/10 text-synthetic-yellow">
          <Icon className="size-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 truncate text-sm font-semibold text-ink" data-testid="passkey-row-name">
              {passkey.name}
            </p>
            <span className="text-[10px] font-semibold tracking-[0.12em] text-muted uppercase">{kind}</span>
          </div>
          <p className="text-xs text-muted tabular-nums">
            Added {formatWhen(passkey.createdAt)} from {passkey.registeredFrom}
          </p>
          <p className="text-xs text-ink-2 tabular-nums" data-testid="passkey-last-used">
            {passkey.lastUsedAt ? (
              <>
                Last used {timeAgo(passkey.lastUsedAt)}
                <span className="text-muted">
                  {" "}
                  · {passkey.uses} {passkey.uses === 1 ? "use" : "uses"}
                </span>
              </>
            ) : (
              "Not used yet"
            )}
          </p>
        </div>
        {confirming ? null : (
          <Button
            variant="secondary"
            size="sm"
            onClick={onAsk}
            disabled={disabled}
            aria-label={`Remove ${passkey.name}`}
            data-testid="passkey-remove"
            className="shrink-0 hover:border-danger hover:text-danger"
          >
            Remove
          </Button>
        )}
      </div>
      {confirming ? (
        <div
          className="space-y-3 border border-danger/40 bg-danger-soft/40 p-3"
          role="group"
          aria-label={`Confirm removing ${passkey.name}`}
        >
          <p className="text-sm text-ink">
            Remove “{passkey.name}”? It stops signing in and approving withdrawals at once, on every device.
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="danger" onClick={onRemove} loading={removing} data-testid="passkey-remove-confirm">
              Remove passkey
            </Button>
            <Button variant="secondary" onClick={onKeep} disabled={removing}>
              Keep it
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
