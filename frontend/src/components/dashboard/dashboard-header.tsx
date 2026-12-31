"use client";

import Link from "next/link";
import { LockKeyhole, LogOut, RefreshCw } from "lucide-react";

import { Brand } from "@/components/brand";
import { KycHeaderBadge } from "@/components/dashboard/kyc-status";
import { NotificationBell } from "@/components/notifications/notification-center";
import { Button, cx } from "@/components/ui/primitives";
import { SECURITY_PATH } from "@/lib/security";
import type { Cliente } from "@/lib/api/types";
import { useVaultStore, type RealtimeStatus } from "@/store/vault";
import { formatMexicoCity, MEXICO_CITY_LABEL } from "@/lib/time";
import { t } from "@/lib/i18n";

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
  // The vault's own reading moves with its socket, between the dashboard's refreshes.
  const vaultUpdated = useVaultStore((s) => s.updatedAt);
  const updatedAt = Math.max(lastUpdated ?? 0, vaultUpdated ?? 0) || null;
  const name = client
    ? [client.nombre, client.apellido_paterno].filter(Boolean).join(" ")
    : null;

  return (
    <header className="sticky top-0 z-20 border-b border-border bg-bg">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* From lg up the sidebar carries the brand: the header names the section. */}
          <span className="shrink-0 lg:hidden">
            <Brand href="/dashboard" compact />
          </span>
          <h1 className="text-base leading-tight font-semibold tracking-tight text-ink max-sm:line-clamp-2 sm:truncate sm:text-lg">{title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          <LiveStatus realtime={realtime} updatedAt={updatedAt} />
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
 * changes, "Reconnecting…" while it comes back, and always when the figures
 * on screen were read. The dot is still: the time is the proof of life.
 */
function LiveStatus({ realtime, updatedAt }: { realtime: RealtimeStatus; updatedAt: number | null }) {
  const live = realtime === "live";
  const words = live
    ? t("shell.header.live")
    : realtime === "connecting"
      ? t("shell.header.connecting")
      : realtime === "reconnecting"
        ? t("shell.header.reconnecting")
        : null;
  return (
    <span
      className="hidden items-center gap-1.5 text-xs text-muted sm:inline-flex"
      data-testid="realtime-status"
      data-status={realtime}
    >
      <span className={cx("inline-flex size-2 rounded-full", live ? "bg-verified" : "bg-control")} aria-hidden />
      {/* The state is announced when it changes; the time of each reading is not. */}
      <span aria-live="polite">{words}</span>
      {updatedAt !== null ? (
        <span className="tabular-nums" title={MEXICO_CITY_LABEL} data-testid="updated-at">
          {words ? "· " : null}
          {t("shell.header.updated", { time: formatMexicoCity(updatedAt, "time") })}
        </span>
      ) : null}
    </span>
  );
}
