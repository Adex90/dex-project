"use client";

import { useState } from "react";
import { RefreshCw } from "lucide-react";

import { companyHeaderFor } from "@/lib/acting-for";
import { t } from "@/lib/i18n";
import { useAuthStore } from "@/store/auth";
import { useUnresolvedStore, type Held } from "@/store/unresolved";

/**
 * One money flow's held request (store/unresolved.ts), for the signed-in person
 * and the company they act for: `path` is the endpoint, which decides that.
 */
export function useUnresolved<T>(flow: string, path: string) {
  const clientId = useAuthStore((s) => s.clientId);
  const key = `${clientId ?? ""}|${companyHeaderFor("POST", path) ?? ""}|${flow}`;
  const pending = useUnresolvedStore((s) => s.held[key] as Held<T> | undefined) ?? null;
  return {
    pending,
    /** True: the request is held, and is the only thing that can be sent. */
    failed: (error: unknown, attempt: Held<T>) => useUnresolvedStore.getState().failed(key, error, attempt),
    release: () => useUnresolvedStore.getState().release(key),
  };
}

export interface UnresolvedOperationProps {
  summary: string;
  busy: boolean;
  /** Why the last attempt got no receipt. */
  message: string | null;
  onRetry: () => void;
  /** The person asks for a different operation, knowing this one may have run. */
  onStartOver: () => void;
}

/** In place of a drawer's form while a request of that kind is unsettled. */
const SECONDARY =
  "inline-flex min-h-11 w-full items-center justify-center border border-control px-4 py-2 text-sm font-semibold text-ink-2 transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none disabled:cursor-not-allowed disabled:text-muted";

export function UnresolvedOperation({ summary, busy, message, onRetry, onStartOver }: UnresolvedOperationProps) {
  const [leaving, setLeaving] = useState(false);
  return (
    <div className="space-y-4 px-5 py-5" data-testid="unresolved">
      <div role="status" className="border border-control bg-surface-2 px-3.5 py-3">
        <p className="text-sm font-semibold text-ink">{t("ui.unresolved_title")}</p>
        <p className="mt-1.5 font-mono text-sm text-ink tabular-nums" data-testid="unresolved-summary">
          {summary}
        </p>
        <p className="mt-2 text-xs leading-relaxed text-muted">{t("ui.unresolved_body")}</p>
      </div>
      {message !== null ? (
        <p role="alert" className="border border-danger bg-danger-soft px-3 py-2 text-sm text-danger">
          {message}
        </p>
      ) : null}
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className="inline-flex h-12 w-full items-center justify-center gap-2 border border-synthetic-yellow bg-synthetic-yellow px-4 text-sm font-semibold text-black transition-colors hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:outline-none disabled:cursor-not-allowed disabled:border-border disabled:bg-surface-2 disabled:text-muted"
        data-testid="unresolved-retry"
      >
        <RefreshCw className={busy ? "size-4 motion-safe:animate-spin" : "size-4"} aria-hidden />
        {busy ? t("ui.unresolved_retrying") : t("ui.unresolved_retry")}
      </button>
      {leaving ? (
        <div className="space-y-2 border-t border-border pt-4">
          <p className="text-xs leading-relaxed text-ink-2" data-testid="unresolved-warning">
            {t("ui.unresolved_other_warning")}
          </p>
          <button type="button" onClick={onStartOver} disabled={busy} className={SECONDARY} data-testid="unresolved-discard">
            {t("ui.unresolved_other_confirm")}
          </button>
          <button type="button" onClick={() => setLeaving(false)} disabled={busy} className={SECONDARY}>
            {t("ui.unresolved_other_back")}
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => setLeaving(true)} disabled={busy} className={SECONDARY} data-testid="unresolved-other">
          {t("ui.unresolved_other")}
        </button>
      )}
    </div>
  );
}
