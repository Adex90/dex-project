"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Alert } from "@/components/ui/primitives";
import { ONBOARDING_PATH } from "@/hooks/use-client-home";
import { api } from "@/lib/api/endpoints";

/** Tells a client verified before 0017 that their file misses three answers (risk 24). Nothing is blocked. */
export function LateDeclarationsNotice({ token }: { token: string }) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api.kycFile(token, controller.signal).then(
      (file) => setMissing(file.declaraciones === "FALTANTES"),
      () => undefined, // Only a reminder: the page's own data says when something is wrong.
    );
    return () => controller.abort();
  }, [token]);
  if (!missing) return null;
  return (
    <Alert tone="info" title="Three answers are missing from your file">
      Your account keeps working.{" "}
      <Link href={ONBOARDING_PATH} className="font-medium underline">
        Answer them once
      </Link>
      .
    </Alert>
  );
}
