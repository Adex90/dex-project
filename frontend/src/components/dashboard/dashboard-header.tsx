"use client";

import Link from "next/link";
import { LockKeyhole, LogOut, RefreshCw } from "lucide-react";

import { Brand } from "@/components/brand";
import { KycHeaderBadge } from "@/components/dashboard/kyc-status";
import { NotificationBell } from "@/components/notifications/notification-center";
import { DiscreetToggle } from "@/components/ui/discreet";
import { Button, cx } from "@/components/ui/primitives";
import { SECURITY_PATH } from "@/lib/security";
import type { Cliente } from "@/lib/api/types";
import { useVaultStore, type RealtimeStatus } from "@/store/vault";
import { formatMexicoCity } from "@/lib/time";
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
    <header data-print="hide" className="sticky top-0 z-20 border-b border-border bg-bg">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-1 pr-2 pl-4 sm:gap-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* From lg up the sidebar carries the brand: the header names the section. */}
          {/* A narrow phone gives the section's name the mark's room: the tab bar leads home. */}
          <span className="shrink-0 max-[419px]:hidden lg:hidden">
            <Brand href="/dashboard" compact />
          </span>
          <h1 className="text-[15px] leading-tight font-semibold tracking-tight text-ink max-sm:line-clamp-2 sm:truncate sm:text-lg">{title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-3">
          <LiveStatus realtime={realtime} updatedAt={updatedAt} />
          <DiscreetToggle />
          {/* The bell: on every screen, with its gold badge when something is unread. */}
          <NotificationBell />
          <Button variant="ghost" size="sm" onClick={onRefresh} aria-label={t("shell.header.refresh")} disabled={refreshing} className="max-sm:w-8 max-sm:px-0">
            <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
          </Button>
          {/* From xl only: any narrower and it squeezes the section's name out. */}
          {name ? (
            <div className="hidden text-right xl:block">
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
          <Button variant="secondary" size="sm" onClick={onLogout} aria-label={t("shell.header.sign_out")} className="max-sm:w-8 max-sm:px-0">
            <LogOut className="size-3.5" aria-hidden />
            <span className="hidden sm:inline">{t("shell.header.sign_out")}</span>
          </Button>
        </div>
      </div>
    </header>
  );
}

/**
 * When the figures on screen were read. While the vault's WebSocket streams
 * changes that is all it says; connecting or reconnecting, it says so.
 */
function LiveStatus({ realtime, updatedAt }: { realtime: RealtimeStatus; updatedAt: number | null }) {
  const words =
    realtime === "connecting" ? t("shell.header.connecting") : realtime === "reconnecting" ? t("shell.header.reconnecting") : null;
  return (
    <span
      // While live, the time only where there is room for it beside the title; a lost connection shows from sm up.
      className={cx("hidden items-center gap-1.5 text-xs text-muted", words ? "sm:inline-flex" : "xl:inline-flex")}
      data-testid="realtime-status"
      data-status={realtime}
    >
      {words ? <span className="inline-flex size-2 rounded-full bg-control" aria-hidden /> : null}
      {/* The state is announced when it changes; the time of each reading is not. */}
      <span aria-live="polite">{words}</span>
      {updatedAt !== null ? (
        <span className="tabular-nums" data-testid="updated-at">
          {words ? "· " : null}
          {t("shell.header.updated", { time: formatMexicoCity(updatedAt, "time") })}
        </span>
      ) : null}
    </span>
  );
}
