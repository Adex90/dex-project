"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import { ApiError, describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { emailProof, parseEmailCodeSent, type EmailCodeSent, type EmailProof } from "@/lib/first-factor";
import { CeremonyStore, PasskeyTapNeeded, closePasskeyPrompt, promptPasskey } from "@/lib/passkey-prompt";
import { StepUpCancelled } from "@/lib/step-up";
import {
  parseCeremony,
  parseCreationOptions,
  parseNewPasskey,
  passkeyErrorMessage,
  registrationToJSON,
  type CredentialLike,
} from "@/lib/webauthn";
import type { Passkey } from "@/types/passkeys";
import type { StepUpRequest } from "@/types/step-up";

type Guarded = <T>(run: () => Promise<T>, check: StepUpRequest) => Promise<T>;

/**
 * Adding and removing the passkeys of whoever is signed in: a client in
 * Security, staff in their sign-in page (migration 0040). Both confirm it's
 * them first (`guarded`); an account's first factor also takes a code sent to
 * its email.
 */
export function usePasskeys({
  token,
  guarded,
  strongFactor,
  afterChange,
  use,
  staff = false,
}: {
  token: string;
  /** Runs a request behind the step-up; rejects with a message in English. */
  guarded: Guarded;
  /** The account already has a passkey or two-step verification. */
  strongFactor: boolean;
  /** Reloads the list. */
  afterChange: () => Promise<void>;
  /** What a passkey is for, in the confirmation. */
  use: string;
  /** Staff show which maker built the authenticator; clients never do. */
  staff?: boolean;
}) {
  const adding = useRef<{ name: string; proof?: EmailProof }>({ name: "" });
  const addCheck = useCallback(
    () => ({
      action: "Add a passkey",
      detail: `“${adding.current.name}”, for ${use}`,
      cancelled: "Not confirmed: no passkey was added.",
    }),
    [use],
  );
  const registrations = useMemo(
    () =>
      new CeremonyStore(async () => {
        const body = await guarded(() => api.passkeyRegisterStart(token, adding.current.proof), addCheck());
        const ceremony = parseCeremony(body, (options) => parseCreationOptions(options, staff ? "direct" : "none"));
        if (!ceremony) throw new Error("Adding a passkey could not start. Please try again.");
        return ceremony;
      }),
    [token, guarded, addCheck, staff],
  );
  useEffect(() => closePasskeyPrompt, []);

  const sendCode = useCallback(
    async (name: string): Promise<EmailCodeSent | null> => {
      adding.current = { name };
      if (strongFactor) return null;
      const sent = parseEmailCodeSent(await guarded(() => api.sendEmailCode({ token }), addCheck()));
      if (!sent) throw new Error("Adding a passkey could not start. Please try again.");
      return sent === "not-needed" ? null : sent;
    },
    [token, guarded, addCheck, strongFactor],
  );

  const create = useCallback(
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
      if (!passkey) throw new Error("The passkey was added, but its details could not be read. Reload the page.");
      return passkey;
    },
    [token, guarded, addCheck, registrations, afterChange],
  );

  const remove = useCallback(
    async (passkey: Passkey) => {
      let gone = false;
      await guarded(
        () =>
          api.revokePasskey(token, passkey.id).catch((error: unknown) => {
            // Already removed elsewhere (404): the list is out of date, not wrong.
            if (!(error instanceof ApiError && error.status === 404)) throw error;
            gone = true;
            return null;
          }),
        {
          action: `Remove the passkey “${passkey.name}”`,
          detail: `It stops working for ${use} at once`,
          cancelled: "Not confirmed: the passkey was kept.",
        },
      );
      await afterChange();
      if (gone) throw new Error(`“${passkey.name}” had already been removed.`);
    },
    [token, guarded, afterChange, use],
  );

  return { sendCode, create, remove };
}
