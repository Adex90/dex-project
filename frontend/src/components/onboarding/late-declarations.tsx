"use client";

import { useState } from "react";

import { Alert, Button, Card } from "@/components/ui/primitives";
import { describeError } from "@/lib/api/client";
import { api } from "@/lib/api/endpoints";
import type { VistaExpediente } from "@/lib/api/types";

import { EMPTY_DECLARATIONS, checkDeclarations } from "./logic";
import { StepDeclarations } from "./step-declarations";

/**
 * The declarations of a client verified before they were asked for (risk 24,
 * migration 0040): the same three questions as the onboarding, sent once,
 * without reopening the file. Nothing in the account waits for them.
 */
export function LateDeclarations({ token, onSaved }: { token: string; onSaved: (file: VistaExpediente) => void }) {
  const [draft, setDraft] = useState(EMPTY_DECLARATIONS);
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { input, errors } = checkDeclarations(draft);
  // The late ones go in a shorter field than the file's.
  const length = [...draft.ocupacion.trim()].length;
  const occupation = errors.ocupacion ?? (length < 3 || length > 80 ? "Use 3 to 80 characters." : undefined);

  const send = async () => {
    setShowErrors(true);
    if (!input || occupation) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.kycDeclare(token, input));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-4 p-5" data-testid="late-declarations">
      <Alert tone="info" title="Three answers are missing from your file">
        Your account was verified before we asked for them. It keeps working as always; please answer once.
      </Alert>
      <StepDeclarations
        draft={draft}
        errors={showErrors ? { ...errors, ...(occupation ? { ocupacion: occupation } : {}) } : {}}
        onChange={setDraft}
      />
      {error ? <Alert tone="error">{error}</Alert> : null}
      <Button onClick={() => void send()} loading={busy} data-testid="late-declarations-send">
        Send my answers
      </Button>
    </Card>
  );
}
