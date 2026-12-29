"use client";

import { useEffect, useState } from "react";

import { Alert, Button } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import { formatWhen, parseFactorRecovery, type FactorRecovery } from "@/lib/security";

/**
 * Support is removing this client's lost sign-in factors (risk 48, migration
 * 0040): what, when, and one button to stop it. Without a step-up: whoever
 * truly lost their factors could not pass one, and stopping it changes
 * nothing in the account.
 */
export function FactorRecoveryNotice({ token, onChanged }: { token: string; onChanged: () => void }) {
  const [recovery, setRecovery] = useState<FactorRecovery | null>(null);
  const [stopped, setStopped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.factorRecovery(token, controller.signal).then(
      (body) => setRecovery(parseFactorRecovery(body)),
      () => undefined, // The page's own load says when something is wrong.
    );
    return () => controller.abort();
  }, [token]);

  if (stopped) return <Alert tone="success">Cancelled. Your sign-in verification stays as it is.</Alert>;
  if (!recovery) return null;

  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.cancelFactorRecovery(token, recovery.id);
      setStopped(true);
      onChanged();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Alert
      tone="warning"
      title={recovery.effectiveAt ? "Your sign-in verification will be removed" : "Support was asked to remove your sign-in verification"}
    >
      <div className="space-y-2" data-testid="factor-recovery-notice">
        <p>
          {recovery.effectiveAt
            ? `Your passkeys, authenticator app or recovery codes stop working on ${formatWhen(recovery.effectiveAt)}, and every device is signed out.`
            : "Nothing changes until we review it, and then not for 24 hours."}{" "}
          If you did not ask for this, cancel it and change your password.
        </p>
        {error ? <p className="text-danger">{error}</p> : null}
        <Button variant="secondary" size="sm" loading={busy} onClick={() => void stop()} data-testid="factor-recovery-cancel">
          Cancel it
        </Button>
      </div>
    </Alert>
  );
}
