"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";

import { Button, cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { connectionTrouble, onConnectionChange, setConnectionTrouble } from "@/lib/connection";
import { t } from "@/lib/i18n";

const MESSAGES = {
  offline: t("ui.connection.offline"),
  limited: t("ui.connection.limited"),
  unavailable: t("ui.connection.unavailable"),
} as const;

/** A quiet band above the tab bar while the server cannot be used, with a way to try again. */
export function ConnectionBanner() {
  const trouble = useSyncExternalStore(onConnectionChange, connectionTrouble, () => null);
  const [checking, setChecking] = useState(false);
  const pathname = usePathname() ?? "";

  useEffect(() => {
    const lost = () => setConnectionTrouble("offline");
    const found = () => setConnectionTrouble(null);
    window.addEventListener("offline", lost);
    window.addEventListener("online", found);
    return () => {
      window.removeEventListener("offline", lost);
      window.removeEventListener("online", found);
    };
  }, []);

  // Asks only the server's health: nothing on screen is reloaded, so nothing typed is lost.
  const retry = async () => {
    setChecking(true);
    try {
      if (await api.health()) setConnectionTrouble(null);
    } catch {
      // Still unreachable: the band stays.
    } finally {
      setChecking(false);
    }
  };

  // The staff consoles say it themselves, beside the actions they hold back (components/admin/stale.tsx).
  if (!trouble || pathname.startsWith("/admin")) return null;
  // Only the client's dashboard has a tab bar under the band.
  const overTabBar = pathname.startsWith("/dashboard");
  return (
    <div
      role="status"
      data-print="hide"
      data-testid="connection-banner"
      data-trouble={trouble}
      className={cx(
        "fixed inset-x-0 z-40 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-y border-warning bg-warning-soft px-4 py-2 text-sm text-ink lg:bottom-0",
        overTabBar ? "bottom-[calc(4rem+env(safe-area-inset-bottom))]" : "bottom-0",
      )}
    >
      <p>{MESSAGES[trouble]}</p>
      <Button size="sm" variant="secondary" onClick={() => void retry()} loading={checking} data-testid="connection-retry">
        {t("ui.retry_now")}
      </Button>
    </div>
  );
}
