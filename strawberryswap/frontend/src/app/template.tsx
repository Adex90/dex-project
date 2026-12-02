"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

const APP_ROUTE = /^\/(trade|stocks|earn|portfolio)(\/|$)/;

/**
 * Route entrance for the pages outside the app shell (the landing page, Terms): a 220 ms fade-and-rise each time one
 * is entered. App routes animate in their own template, inside the shell, so the header and ticker stay put.
 */
export default function RootTemplate({ children }: { children: ReactNode }) {
  const path = usePathname() ?? "/";
  if (APP_ROUTE.test(path)) return <>{children}</>;
  return <div className="route-enter">{children}</div>;
}
