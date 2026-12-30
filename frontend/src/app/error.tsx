"use client";

import { PageError } from "@/components/page-error";

/** A page failed to render: inside the root layout. */
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return <PageError retry={reset} />;
}
