"use client";

import { PageError } from "@/components/page-error";

/** This section failed to render: the header and navigation around it stay. */
export default function DashboardError({ reset }: { error: Error; reset: () => void }) {
  return <PageError retry={reset} inline />;
}
