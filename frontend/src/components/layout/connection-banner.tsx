"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/primitives";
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

  if (!trouble) return null;
  return (
    <div
      role="status"
      data-print="hide"
      data-testid="connection-banner"
      data-trouble={trouble}
      className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-y border-warning bg-warning-soft px-4 py-2 text-sm text-ink lg:bottom-0"
    >
      <p>{MESSAGES[trouble]}</p>
      <Button size="sm" variant="secondary" onClick={() => void retry()} loading={checking} data-testid="connection-retry">
        {t("ui.retry_now")}
      </Button>
    </div>
  );
}
