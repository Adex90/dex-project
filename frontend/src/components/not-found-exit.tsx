"use client";

import Link from "next/link";

import { DASHBOARD_PATH, homeForStaff } from "@/hooks/use-client-home";
import { useSession } from "@/hooks/use-session";
import { t } from "@/lib/i18n";

/** Where to go from a page that does not exist: the reader's own home. */
export function NotFoundExit() {
  const { valid, role } = useSession();
  const staff = valid && role ? homeForStaff(role) : null;
  const [href, label] = !valid
    ? ["/", t("shell.not_found.home")]
    : staff
      ? [staff, t("shell.not_found.console")]
      : [DASHBOARD_PATH, t("shell.not_found.vault", { section: t("shell.nav.vault") })];
  return (
    <Link
      href={href}
      className="inline-flex h-11 items-center bg-action px-5 text-sm font-semibold text-action-ink hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 focus-visible:ring-offset-bg focus-visible:outline-none"
      data-testid="not-found-exit"
    >
      {label}
    </Link>
  );
}
