"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { LockKeyhole, LogOut, RefreshCw } from "lucide-react";

import { Brand } from "@/components/brand";
import { KycHeaderBadge } from "@/components/dashboard/kyc-status";
import { NotificationBell } from "@/components/notifications/notification-center";
import { Button, cx } from "@/components/ui/primitives";
import { SECURITY_PATH } from "@/lib/security";
import type { Cliente } from "@/lib/api/types";
import type { RealtimeStatus } from "@/store/vault";
import { t } from "@/lib/i18n";

function useSecondsSince(timestamp: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return timestamp === null ? null : Math.max(0, Math.round((now - timestamp) / 1000));
}

export function DashboardHeader({
  title,
  client,
  realtime,
  lastUpdated,
  refreshing,
  onRefresh,
  onLogout,
  securityActive = false,
}: {
  /** The section on screen (the page's heading). */
  title: string;
  client: Cliente | null;
  /** The vault's WebSocket: "live" when changes arrive as they happen. */
  realtime: RealtimeStatus;
  lastUpdated: number | null;
  refreshing: boolean;
  onRefresh: () => void;
  onLogout: () => void;
  /** The Security page is on screen: its shortcut is current. */
  securityActive?: boolean;
}) {
  const seconds = useSecondsSince(lastUpdated);
  const name = client
    ? [client.nombre, client.apellido_paterno].filter(Boolean).join(" ")
    : null;

  return (
    <header className="sticky top-0 z-20 border-b border-border bg-bg/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* From lg up the sidebar carries the brand: the header names the section. */}
          <span className="shrink-0 lg:hidden">
            <Brand href="/dashboard" compact />
          </span>
          <h1 className="text-base leading-tight font-semibold tracking-tight text-ink max-sm:line-clamp-2 sm:truncate sm:text-lg">{title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          <LiveStatus realtime={realtime} seconds={seconds} />
          {/* The bell: on every screen, with its gold badge when something is unread. */}
          <NotificationBell />
          <Button variant="ghost" size="sm" onClick={onRefresh} aria-label={t("shell.header.refresh")} disabled={refreshing}>
            <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
          </Button>
          {name ? (
            <div className="hidden text-right md:block">
              <p className="text-sm leading-tight font-medium">{name}</p>
              <p className="text-[11px] leading-tight text-muted">{client?.email}</p>
            </div>
          ) : null}
          {client ? <KycHeaderBadge status={client.estatus_kyc} /> : null}
          {/* Below lg the sidebar is gone: Security is one tap away here, gold when current. */}
          <Link
            href={SECURITY_PATH}
            aria-label={t("shell.header.security")}
            aria-current={securityActive ? "page" : undefined}
            data-testid="header-security"
            className={cx(
              "inline-flex size-8 items-center justify-center transition-colors lg:hidden",
              "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none",
              securityActive
                ? "bg-synthetic-yellow text-black"
                : "border border-border-strong text-ink-2 hover:bg-surface-2 hover:text-ink",
            )}
          >
            <LockKeyhole className="size-4" strokeWidth={securityActive ? 2.25 : 1.75} aria-hidden />
          </Link>
          {/* Named for screen readers on phones too, where only the icon shows. */}
          <Button variant="secondary" size="sm" onClick={onLogout} aria-label={t("shell.header.sign_out")}>
            <LogOut className="size-3.5" aria-hidden />
            <span className="hidden sm:inline">{t("shell.header.sign_out")}</span>
          </Button>
        </div>
      </div>
    </header>
  );
}

/**
 * The vault's connection, in words: "Live" while its WebSocket streams
 * changes, "Reconnecting…" while it comes back, and the age of the last
 * refresh while the dashboard falls back to polling.
 */
function LiveStatus({ realtime, seconds }: { realtime: RealtimeStatus; seconds: number | null }) {
  const live = realtime === "live";
  const words = live
    ? t("shell.header.live")
    : realtime === "connecting"
      ? t("shell.header.connecting")
      : realtime === "reconnecting"
        ? t("shell.header.reconnecting")
        : t("shell.header.updated");
  return (
    <span
      className="hidden items-center gap-1.5 text-xs text-muted sm:inline-flex"
      data-testid="realtime-status"
      data-status={realtime}
    >
      <span className="relative flex size-2" aria-hidden>
        {live ? (
          <span className="absolute inline-flex size-full rounded-full bg-synthetic-yellow opacity-60 motion-safe:animate-ping" />
        ) : null}
        <span className={cx("relative inline-flex size-2 rounded-full", live ? "bg-synthetic-yellow" : "bg-muted")} />
      </span>
      {/* The state is announced when it changes; the ticking age is not, every second. */}
      <span aria-live="polite">{words}</span>
      {realtime === "offline" && seconds !== null ? <span aria-hidden>{t("shell.header.seconds_ago", { seconds })}</span> : null}
    </span>
  );
}
