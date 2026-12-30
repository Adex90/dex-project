"use client";

import { useState } from "react";
import { HelpCircle, Laptop, LogOut, MonitorSmartphone, RefreshCw, Smartphone, Tablet } from "lucide-react";

import { Alert, Button, Card, CardHeader, Skeleton, cx } from "@/components/ui/primitives";
import { deviceKind, formatWhen, inactivityLabel, timeAgo } from "@/lib/security";
import type { DeviceSession, InactivityMinutes } from "@/types/security";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/*
 * Active devices (roadmap item 21): every signed-in session, this one first
 * with its gold "Current device" badge. Each other device can be signed out
 * on its own ("Revoke"), or all of them at once with the panic button, which
 * asks once before acting. A revoked device's token stops working at once:
 * its next request, or its live connection within a minute, ends there.
 */

const ICONS = { phone: Smartphone, tablet: Tablet, computer: Laptop, unknown: HelpCircle } as const;

export function SessionsPanel({
  sessions,
  inactivityMinutes,
  refreshing,
  onRefresh,
  onRevoke,
  onRevokeOthers,
}: {
  /** Null while loading. */
  sessions: DeviceSession[] | null;
  inactivityMinutes: InactivityMinutes;
  refreshing: boolean;
  onRefresh: () => void;
  /** Signs one device out; rejects with the API's error. */
  onRevoke: (session: DeviceSession) => Promise<void>;
  /** Signs every other device out: how many were. */
  onRevokeOthers: () => Promise<number>;
}) {
  const [revoking, setRevoking] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [panicking, setPanicking] = useState(false);
  const [status, setStatus] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const others = sessions?.filter((s) => !s.current) ?? [];

  const revoke = async (session: DeviceSession) => {
    setRevoking(session.id);
    setStatus(null);
    try {
      await onRevoke(session);
      setStatus({ tone: "success", text: t("security.was_signed_out", { device: session.device }) });
    } catch (error) {
      setStatus({
        tone: "error",
        text: error instanceof Error ? error.message : t("security.that_device_could_not_be_signed"),
      });
    } finally {
      setRevoking(null);
    }
  };

  const revokeOthers = async () => {
    setPanicking(true);
    setStatus(null);
    try {
      const n = await onRevokeOthers();
      setConfirming(false);
      setStatus({
        tone: "success",
        text:
          n === 0
            ? t("security.no_other_device_was_signed_in")
            : t("security.signed_out_they_need_your_password", { choice: n === 1 ? t("security.1_other_device_was") : t("security.other_devices_were_2", { n }) }),
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: error instanceof Error ? error.message : t("security.the_other_devices_could_not_be"),
      });
    } finally {
      setPanicking(false);
    }
  };

  return (
    <Card data-testid="sessions-panel">
      <CardHeader
        icon={<MonitorSmartphone className="size-[18px]" aria-hidden />}
        eyebrow={t("security.active_devices")}
        title={t("security.where_you_re_signed_in")}
        action={
          <Button variant="ghost" size="sm" onClick={onRefresh} disabled={refreshing} aria-label={t("security.refresh_devices")}>
            <RefreshCw className={cx("size-4", refreshing && "animate-spin")} aria-hidden />
          </Button>
        }
      />

      {sessions === null ? (
        <div className="space-y-3 p-5" aria-busy="true" aria-label={t("security.loading_your_devices")}>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <ul className="divide-y divide-border" aria-label={t("security.signed_in_devices")}>
          {sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              revoking={revoking === session.id}
              disabled={revoking !== null || panicking}
              onRevoke={() => void revoke(session)}
            />
          ))}
        </ul>
      )}

      <div className="space-y-4 border-t border-border px-5 py-4">
        {status ? (
          <Alert tone={status.tone} className="text-left">
            <span data-testid="sessions-status">{status.text}</span>
          </Alert>
        ) : null}

        {/* The panic button: high contrast, one confirmation, then every other device is out. */}
        <div className="space-y-3 border border-synthetic-yellow/40 bg-synthetic-yellow/5 p-4" data-testid="panic-zone">
          <div className="space-y-1">
            <p className="text-sm font-semibold text-ink">{t("security.lost_a_device_or_see_one")}</p>
            <p className="text-xs leading-relaxed text-muted">
              {t("security.sign_out_everywhere_except_here_then")}
            </p>
          </div>
          {confirming ? (
            <div className="space-y-3" role="group" aria-label={t("security.confirm_signing_out_the_other_devices")}>
              <p className="text-sm font-medium text-ink" data-testid="panic-confirm-text">
                {tx("security.sign_out_now", { choice: others.length === 1 ? t("security.1_other_device") : t("security.other_devices", { length: others.length }) })}
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                <Button
                  size="lg"
                  onClick={() => void revokeOthers()}
                  loading={panicking}
                  data-testid="panic-confirm"
                  className="bg-synthetic-yellow font-semibold text-black hover:bg-synthetic-yellow-hover"
                >
                  {t("security.yes_sign_them_out")}
                </Button>
                <Button size="lg" variant="secondary" onClick={() => setConfirming(false)} disabled={panicking}>
                  {t("security.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="lg"
              className="w-full bg-synthetic-yellow font-semibold tracking-wide text-black uppercase hover:bg-synthetic-yellow-hover"
              disabled={sessions === null || others.length === 0 || revoking !== null}
              onClick={() => {
                setStatus(null);
                setConfirming(true);
              }}
              data-testid="panic-button"
            >
              <LogOut className="size-4" aria-hidden />
              {t("security.sign_out_all_other_devices")}
            </Button>
          )}
          {sessions !== null && others.length === 0 && !confirming ? (
            <p className="text-xs text-muted" data-testid="no-other-devices">
              {t("security.no_other_device_is_signed_in")}
            </p>
          ) : null}
        </div>

        <p className="text-xs leading-relaxed text-muted">
          {tx("security.a_session_ends_after_without_activity", { inactivityMinutes: inactivityLabel(inactivityMinutes) })}
        </p>
      </div>
    </Card>
  );
}

function SessionRow({
  session,
  revoking,
  disabled,
  onRevoke,
}: {
  session: DeviceSession;
  revoking: boolean;
  disabled: boolean;
  onRevoke: () => void;
}) {
  const Icon = ICONS[deviceKind(session.device)];
  return (
    <li
      className={cx("flex items-start gap-3 px-5 py-4", session.current && "bg-synthetic-yellow/[0.04]")}
      data-testid="session-row"
      data-current={session.current ? "true" : "false"}
      data-session-id={session.id}
    >
      <div
        className={cx(
          "flex size-10 shrink-0 items-center justify-center border",
          session.current
            ? "border-synthetic-yellow/50 bg-synthetic-yellow/10 text-synthetic-yellow"
            : "border-border bg-surface-2 text-ink-2",
        )}
      >
        <Icon className="size-5" aria-hidden />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate text-sm font-semibold text-ink" data-testid="session-device">
            {session.device}
          </p>
          {session.current ? (
            <span
              className="inline-flex items-center bg-synthetic-yellow px-2 py-0.5 text-[10px] font-bold tracking-[0.12em] text-black uppercase"
              data-testid="current-device-badge"
            >
              {t("security.current_device")}
            </span>
          ) : null}
          {session.twoStep ? (
            <span className="text-[10px] font-semibold tracking-[0.12em] text-muted uppercase">{t("security.two_step")}</span>
          ) : null}
        </div>
        <p className="text-xs text-muted tabular-nums">
          {session.ip ? <span data-testid="session-ip">{tx("security.ip_2", { ip: session.ip })}{" "}</span> : null}
          {tx("security.signed_in", { signedInAt: formatWhen(session.signedInAt) })}
        </p>
        <p className="text-xs text-ink-2 tabular-nums">
          {session.current ? (
            <span className="font-medium text-synthetic-yellow">{t("security.active_now")}</span>
          ) : (
            <>{tx("security.active", { lastActiveAt: timeAgo(session.lastActiveAt) })}</>
          )}
          <span className="text-muted">{" "}{tx("security.ends_by", { expiresAt: formatWhen(session.expiresAt) })}</span>
        </p>
      </div>
      {session.current ? null : (
        <Button
          variant="secondary"
          size="sm"
          onClick={onRevoke}
          loading={revoking}
          disabled={disabled && !revoking}
          aria-label={t("security.revoke", { device: session.device })}
          data-testid="revoke-session"
          className="shrink-0 hover:border-danger hover:text-danger"
        >
          {t("security.revoke_2")}
        </Button>
      )}
    </li>
  );
}
