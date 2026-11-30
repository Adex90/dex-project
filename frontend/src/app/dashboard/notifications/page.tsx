"use client";

import { useEffect } from "react";

import { AccountLinks } from "@/components/layout/navigation";
import { NotificationCenter } from "@/components/notifications/notification-center";
import { useVaultStore } from "@/store/vault";
import { useNotificationsStore } from "@/store/notifications";

/*
 * Notifications: /dashboard/notifications, in the Account group (roadmap item
 * 30). Everything that happened in the account, newest first, with a heading
 * per day:
 *
 * - The same list the header's bell opens in its drawer
 *   (components/notifications/notification-center.tsx), here with every page
 *   ("Load more"), the category filters and "Mark all as read".
 * - Each notification links to what it is about: the asset of a price target
 *   reached, the Orders page of a scheduled purchase, the transfer of a SPEI
 *   or a clarification, the Security page of a sign-in or a change.
 * - It reloads when the vault moves and whenever the WebSocket says the
 *   counts changed, so an open page keeps up with what arrives.
 */

export default function NotificationsPage() {
  const vaultMoved = useVaultStore((s) => s.updatedAt);

  // A vault move (a target reached, a purchase, a SPEI step) may bring one.
  useEffect(() => {
    if (vaultMoved !== null) useNotificationsStore.setState({ stale: true });
  }, [vaultMoved]);

  return (
    <div className="space-y-6">
      <AccountLinks />
      <header className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-ink">Notifications</h2>
        <p className="max-w-2xl text-sm leading-relaxed text-ink-2">
          Price targets reached, scheduled purchases, transfers and the changes to your account, all in one place. The
          last 90 days; your full history stays in Orders, Transfers and the security log.
        </p>
      </header>
      <NotificationCenter />
    </div>
  );
}
