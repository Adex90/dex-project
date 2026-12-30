"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiError, describeError } from "@/lib/api/client";
import { isStaleOpsError, opsErrorMessage } from "@/lib/operations";
import { EXPIRED_LOGIN_PATH } from "@/lib/session";
import { useAuthStore } from "@/store/auth";
import { t } from "@/lib/i18n";

/** The console's English message for an operator-route failure. */
export function opsMessage(error: unknown): string {
  const message = (error instanceof ApiError ? opsErrorMessage(error.code) : undefined) ?? describeError(error);
  // The API ends this one with the serial numbers.
  if (error instanceof ApiError && error.code === "LINGOTE_DUPLICADO") {
    return t("ops.serial_numbers", { message, pop: error.message.split(": ").pop() ?? "" });
  }
  return message;
}

/**
 * State of one action of the operations console: the busy flag and the
 * English error. No idempotency key is needed: every action is a state
 * transition the database allows once (a repeated one answers 409 or a
 * transition error, never a second effect).
 *
 * A refused session ends it. When the record changed under the operator (the
 * file was decided or resubmitted, the clarification moved on: see
 * `isStaleOpsError`), `onStale` gets the message so the caller reloads the
 * record instead of offering the same doomed action again.
 */
export function useOpsSubmit({ onStale }: { onStale?: (message: string) => void } = {}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async <T>(action: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError(null);
      try {
        return await action();
      } catch (e) {
        if (e instanceof ApiError && e.isUnauthorized) {
          useAuthStore.getState().expire();
          router.replace(EXPIRED_LOGIN_PATH);
          return null;
        }
        const message = opsMessage(e);
        setError(message);
        if (onStale && e instanceof ApiError && isStaleOpsError(e.status, e.code)) onStale(message);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [router, onStale],
  );

  return { busy, error, setError, run };
}
